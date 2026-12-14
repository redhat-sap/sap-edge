<!--
SPDX-FileCopyrightText: 2026 SAP edge team
SPDX-License-Identifier: Apache-2.0
-->

# ARO with hosted control planes on Tekton

Use [aro-hcp-edgelm-validation](../.tekton/pipelines/aro-hcp-edgelm-validation-pipeline.yaml)
to check Edge LM, or [aro-hcp-cluster-only-validation](../.tekton/pipelines/aro-hcp-cluster-only-validation-pipeline.yaml)
for a disposable cluster without Edge LM checks. The [Bicep template](aro-hcp.bicep) creates a VNet with worker
and delegated integration subnets, a network security group, 13 managed identities, scoped role
assignments, a Key Vault with an etcd encryption key, the hosted cluster and one worker pool.
The API, ingress and Key Vault endpoint are public. Key Vault access uses Azure RBAC.

The example uses West Europe, OpenShift 4.22 and three `Standard_D4s_v6` workers. Change
`workerCount` (minimum two) and `workerVmSize` as needed. Set `aroVersion` to a minor version
and leave `nodePoolVersion` empty to select the highest enabled stable patch in that minor
and region. To pin a patch, set the full version in `nodePoolVersion`.

Keep the classic ARO templates for existing standard architecture clusters and EIC pipelines.
This pipeline does not migrate clusters, schedule workloads on control plane nodes, configure
custom DNS, install EIC or deploy PostgreSQL, Redis or Quay. The repository's `hcp-*` pipelines
use KubeVirt.

## Prepare a test environment

1. Select the intended subscription and an **existing resource group** in the requested region.
   Check the [Microsoft HCP prerequisites](https://learn.microsoft.com/azure/openshift/quickstart-create-default-hosted-cluster)
   for resource provider registration, regional availability and quota (at least 20 cores).
   The pipeline service principal needs Contributor and permission to assign the operator
   roles in the template. Scope the RBAC Administrator delegation to the test group and
   restrict it to those roles and service principals. The identity also needs read access
   to HCP versions in the subscription. Confirm it can request
   temporary admin credentials. Prefer a dedicated group.
2. Use OpenShift Pipelines with the `ApprovalTask` controller. Check the pipeline's approver
   list and the example's PVC storage class. The runner needs access to Azure, GitHub
   releases for Bicep, the Red Hat and Microsoft registries, and the new cluster API.
3. In the pipeline namespace, create the Secret from a private file outside the repository
   containing one `KEY=value` per line for `CLIENT_ID`, `CLIENT_SECRET`, `TENANT_ID`,
   `SUBSCRIPTION_ID` (Azure subscription UUID) and `ARO_RESOURCE_GROUP` (for example
   `manjun-hcp`). No classic ARO domain or pull secret parameter is required.

```bash
oc create secret generic azure-hcp-sp-secret --from-env-file="$HOME/.azure-hcp.env"
oc apply -f .tekton/tasks/git-clone.yaml \
  -f .tekton/tasks/aro-hcp-deploy-task.yaml \
  -f .tekton/tasks/aro-hcp-edgelm-validate-task.yaml \
  -f .tekton/tasks/aro-hcp-teardown-task.yaml \
  -f .tekton/tasks/jira-add-comment-custom-task.yaml \
  -f .tekton/pipelines/aro-hcp-edgelm-validation-pipeline.yaml \
  -f .tekton/pipelines/aro-hcp-cluster-only-validation-pipeline.yaml
```

## Edge LM validation

The [Edge LM PipelineRun](../.tekton/aro-hcp-edgelm-validation-run.yaml) targets pull
requests into `main`. Leave the cluster-only run in `.tekton-examples/` to avoid starting
two Azure clusters. The pipeline provisions `aro-hcp-elm-pr<PR number>` and waits for
the requested workers to become Ready. Three separate approvals allow up to 112 hours each.

1. Register the cluster in SAP Edge Lifecycle Management and deploy Edge LM. Use the
   [connection instructions](#run-and-connect) below after setting
   `ARO_CLUSTER_NAME=aro-hcp-elm-pr123` (replace 123 with the PR number).
   The pipeline leaves registration to the operator and does not publish an admin
   credential to the hub. Approve `manual-approval-post-deployment` when the pods are ready.
2. Review the first check, then approve `approval-second-validation-round` to check again.
   Each round verifies cluster ownership, requests fresh temporary HCP access and inspects
   the `edgelm` namespace. At least `expectedPodCount` pods (default 3) must be Ready
   and Running or Succeeded, with at least one Ready and Running. Any other state or
   terminating pod fails the check. The task results show counts for each round.
3. After both checks, approve `manual-approval-teardown` when ready to delete the cluster.
   Jira comments are disabled by default. To enable the success comment before teardown,
   set `jiraIssueKey` and select the correct `jiraSecretName` (default `jira-secret`).
   See [recovery](#teardown-and-recovery) for failed checks or expired approvals.

## Run and connect

**Use only trusted revisions.** The checkout supplies the script executed with Azure
credentials and role assignment permissions. Restrict who can start runs or edit the
workspace. Enforce trusted execution before enabling the PR trigger. The following
manual example starts only the cluster-only pipeline.

For a manual run, use a reviewed commit that the runner can clone. From the repository
root, set `REPO_URL` to its HTTPS clone URL and `RUN_NUMBER` to a fresh numeric suffix.
The following example uses the current commit once it has been pushed. Creating the run
provisions billable Azure resources.

```bash
REPO_URL=$(git remote get-url origin)
RUN_NUMBER=$(date +%s)
sed -e "s|{{ repo_url }}|$REPO_URL|g" \
    -e "s|{{ revision }}|$(git rev-parse HEAD)|g" \
    -e "s|{{ pull_request_number }}|$RUN_NUMBER|g" \
    .tekton-examples/aro-hcp-cluster-only-validation-run.yaml | oc create -f -
```

The deploy task checks both Azure provisioning states and waits for all workers to be
Ready. Its results contain the API URL, console URL and worker patch. The temporary
admin kubeconfig stays in a memory-backed pod volume and is removed after validation.
For interactive testing, use Azure CLI 2.93.0 or newer, signed into the same subscription,
and [request your own credential](https://learn.microsoft.com/azure/openshift/connect-hosted-control-planes-cluster)
(valid for 24 hours).

```bash
(
  set -eu
  umask 077
  access=$(mktemp -d)
  trap 'rm -rf "$access"' EXIT
  export KUBECONFIG="$access/config"
  az aro hcp cluster request-credential --admin --resource-group "$ARO_RESOURCE_GROUP" \
    --name "${ARO_CLUSTER_NAME:-aro-hcp-pr$RUN_NUMBER}" --file "$KUBECONFIG"
  oc get nodes
  echo "Temporary kubeconfig at $KUBECONFIG"
  read -r -p "Press Enter after registration to remove the local file. "
)
```

## Teardown and recovery

Approve `manual-approval-teardown` when testing is finished. The task checks the PipelineRun
UID against the cluster tag and verifies the deployment's resource IDs against live tags.
It waits for [HCP deletion](https://learn.microsoft.com/azure/openshift/delete-hosted-control-planes-cluster)
and removes only the verified dependencies with this run's name prefix. It preserves the
customer group and leaves Key Vault soft deletion in effect.

**A failed, cancelled or expired run can leave billable resources.** The cluster-only
approval waits up to 14 days. Set `PIPELINE_RUN` to the run name and `ARO_RESOURCE_GROUP` to the group in the
Secret. Inventory the resources in the correct subscription before manual cleanup.

```bash
RUN_ID=$(oc get pipelinerun "$PIPELINE_RUN" -o jsonpath='{.metadata.uid}')
az resource list --resource-group "$ARO_RESOURCE_GROUP" --tag "sapEdgeRun=$RUN_ID" -o table
```

If the HCP cluster exists, delete it first and wait for deletion to finish. Then remove
the listed VNet before its NSG, the vault and the run's managed identities. Check the
group for leftovers before reusing a cluster name. Never use the classic teardown for HCP.

## Local checks

```bash
bicep build bicep/aro-hcp.bicep --stdout >/dev/null  # v0.49.2
bash hack/tekton-tests/test_aro_hcp.sh
bash hack/tekton-tests/test_naming.sh
python3 -I hack/tekton-tests/check_pipeline.py .tekton/pipelines/*.yaml .tekton-examples/*-run.yaml
```
