<!--
SPDX-FileCopyrightText: 2026 SAP edge team
SPDX-License-Identifier: Apache-2.0
-->

# ARO with hosted control planes on Tekton

Use [OSSM3 single-EIC validation](#ossm3-single-eic-validation) for restricted access and iFlow tests,
[aro-hcp-edgelm-validation](../.tekton/pipelines/aro-edgelm-validation-pipeline.yaml)
to check Edge LM, or [aro-hcp-cluster-only-validation](../.tekton/pipelines/aro-cluster-only-validation-pipeline.yaml)
for a disposable cluster without Edge LM checks. The [Bicep template](aro-hcp.bicep) creates a VNet with worker
and delegated integration subnets, a network security group, 13 managed identities, scoped role
assignments, a Key Vault with an etcd encryption key, the hosted cluster and one worker pool.
The API, ingress and Key Vault endpoint are public. Key Vault access uses Azure RBAC.

The examples use West Europe and OpenShift 4.22. The single-EIC test registers a
non-HA Edge Node (`sapBrowserHA: "false"`) and uses two `Standard_D8s_v6` workers
(16 vCPUs total). The HA setting does not change the VM count. A 16-vCPU quota
leaves no room for an additional worker during upgrades or replacement.
The other examples use three `Standard_D4s_v6` workers. Change
`workerCount` (minimum two) and `workerVmSize` as needed. Set `aroVersion` to a minor version.
An empty `nodePoolVersion` selects the highest enabled stable patch in that minor and region
on creation and keeps the running patch on reuse. To pin a patch, set the full version
in `nodePoolVersion`.

Keep the classic ARO templates for existing standard architecture clusters and EIC pipelines.
The Azure templates do not migrate clusters, schedule workloads on control plane nodes, configure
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
   temporary admin credentials and merge tags on the HCP cluster. Prefer a dedicated group.
2. Use OpenShift Pipelines with the `ApprovalTask` controller. Check the pipeline's approver
   list and the example's PVC storage class. The runner needs access to Azure, GitHub
   releases for Bicep, the Red Hat and Microsoft registries, and the new cluster API.
   Use one Tekton namespace for all runs of a cluster. Its service account needs a
   mounted API token and permission to create and delete ConfigMaps in that namespace.
3. In the pipeline namespace, create the Secret from a private file outside the repository
   containing one `KEY=value` per line for `CLIENT_ID`, `CLIENT_SECRET`, `TENANT_ID`,
   `SUBSCRIPTION_ID` (Azure subscription UUID) and `ARO_RESOURCE_GROUP` (for example
   `manjun-hcp`). Cluster creation requires no classic ARO domain or pull secret. OSSM3 needs a registry credential as described below.

```bash
oc create secret generic azure-hcp-sp-secret --from-env-file="$HOME/.azure-hcp.env"
oc apply -f .tekton/tasks/git-clone.yaml \
  -f .tekton/tasks/aro-deploy-task.yaml \
  -f .tekton/tasks/aro-edgelm-validate-task.yaml \
  -f .tekton/tasks/aro-teardown-task.yaml \
  -f .tekton/tasks/jira-add-comment-custom-task.yaml \
  -f .tekton/pipelines/aro-edgelm-validation-pipeline.yaml \
  -f .tekton/pipelines/aro-cluster-only-validation-pipeline.yaml
```

## Rerunning the same cluster

All three ARO HCP pipelines use the same deployment script. Rerun a PR with the same
cluster name to repeat testing. A missing cluster is created using Bicep. An existing
cluster must have a successful original deployment, matching resource tags, worker
subnet, minor version, worker size and replica count. Both the cluster and the
`workers` pool must be in `Succeeded` state. An explicit patch must match too.
An OSSM3 run with platform upgrades enabled can also reuse its completed target
when both active versions match. The baseline then runs on that upgraded cluster.
On mismatch the run stops without applying Bicep or changing ownership.

On reuse the script records the original deployment UID in `sapEdgeDeployment`
and updates only the cluster's `sapEdgeRun` to the new PipelineRun UID. Older
clusters from this template use their original `sapEdgeRun` on first reuse. The
dependencies retain their original tags. Each run requests fresh temporary access,
reports the actual worker version and waits for Ready workers. Existing workloads
and data remain in place. The selected validation steps run again.

The ARO HCP PR templates enable
[`cancel-in-progress`](https://pipelinesascode.com/docs/guides/running-pipelines/#cancelling-in-progress-pipelineruns).
On a new push, Pipelines as Code starts the replacement and then cancels the
previous matching run for that PR. The runs can briefly overlap. Manually
created PipelineRuns still need to be stopped separately.

**Only approve teardown on the latest owner.** A prior run can no longer request
access or delete the cluster after handoff. A handoff does not revoke previously issued
credentials or stop tasks already running. Check that superseded runs stop, and
never approve an older teardown during handoff, especially one using the old script.
If the new run fails after handoff, rerun it with the same cluster name.

The script serializes deployment, upgrade checks, credential requests and teardown through a temporary
`sap-edge-hcp-<cluster name>` ConfigMap in the pipeline namespace. On HTTP 409
the script retries creation up to 12 times at 10-second intervals. Other errors
fail immediately. The script never removes another operation's lock and holds
no lock during manual approvals. After a forced cancellation, inspect the ConfigMap's
`data.runId` and confirm that the owning task and its Azure operation have stopped
before removing a stale lock.

## Edge LM validation

The [Edge LM PipelineRun](../.tekton-examples/aro-edgelm-validation-run.yaml) targets pull
requests into `main`. Leave the cluster-only run in `.tekton-examples/` to avoid starting
two Azure clusters. The pipeline provisions `aro-hcp-elm-pr<PR number>` and waits for
the requested workers to become Ready.

Set `skipEdgelmValidation` to `"true"` to go directly to
`manual-approval-teardown` after worker readiness, skipping both Edge LM approvals,
both pod checks and Jira reporting even when `jiraIssueKey` is set. Cluster reuse
works with either value of this switch.

For both Edge LM rounds, use `"false"` (the pipeline and example default).
Each approval allows up to 112 hours.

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

## OSSM3 single-EIC validation

The [pipeline](../.tekton/pipelines/aro-ossm3-single-eic-validation-pipeline.yaml)
provisions a separate `aro-hcp-eic-pr<N>` cluster. Its [run template](../.tekton-examples/aro-ossm3-single-eic-validation-run.yaml)
is opt-in. To start it manually, use the [manual run command](#run-and-connect) with
`.tekton-examples/aro-ossm3-single-eic-validation-run.yaml`. For PR testing, enable
only the desired run in `.tekton/` to avoid paying for both clusters.

The Pipeline defaults both switches to `"false"`. The ARO example sets both
to `"true"` for a cluster-only run. Set both to `"false"` for full EIC validation.
Review the Slack destination and Jira issue before using the example.

- Set `skipEicValidation: "true"` to create or reuse the cluster, verify worker
  readiness and wait for manual teardown approval. This requires Azure access.
  The run skips operator installation, all SAP prerequisites, both ZIP uploads,
  browser automation, upgrades, endpoint tests and Jira. A reused cluster may
  still have workloads and an Edge Node. Review them before approving deletion.
- Set `skipAutomatedTests: "true"` to keep EIC validation and run only
  `/http/test1` and `/http/testelster` in the baseline, optional platform and
  final rounds. This skips IP filtering, Redis and rate limiting. If both
  switches are true, `skipEicValidation` takes precedence.

For full validation, set `pullSecretName` to an existing Secret in the PipelineRun namespace
(`mj-pull-secret` in the examples). Use Docker config JSON in `PULL_SECRET` or
`.dockerconfigjson` with a valid `auths["registry.redhat.io"].auth` entry.
Before installing the operator, `verify-operators` merges only this registry into
[`kube-system/additional-pull-secret`](https://learn.microsoft.com/en-us/azure/openshift/how-to-add-pull-secrets)
on the target cluster and waits up to five minutes for `kube-system/global-pull-secret`
to reflect the credential. The credential remains available to workloads on that
cluster. This is independent of SAP image replication. For a reused cluster with
a failed bundle unpack, check the Subscription and marketplace jobs for a retry.

Complete the Azure setup above. In the pipeline namespace, check that the OBC
`sap-eic-restricted-cluster-config-resources` has its Secret and ConfigMap. When
running endpoint tests, check that `eic-auth-secret` contains the Basic
authentication value in `authKey`. Restrict access
to the namespace, workspace and bucket. Uploaded SAP bundles run with cluster admin
rights. The runner needs to manage Secrets and ConfigMaps and read PipelineRuns and
approval status. Install the additional tasks and pipeline from a reviewed revision.

```bash
oc apply -f hack/sap-browser/hcp-runner-rbac.yaml \
  -f .tekton/tasks/aro-deploy-task.yaml \
  -f .tekton/tasks/aro-upgrade-cluster-task.yaml \
  -f .tekton/tasks/sap-browser-image-task.yaml \
  -f .tekton/tasks/sap-browser-cluster-access-task.yaml \
  -f .tekton/tasks/hcp-sap-browser-task.yaml \
  -f .tekton/tasks/notify-cluster-teardown-task.yaml \
  -f .tekton/tasks/hcp-wait-sap-browser-deploy-task.yaml \
  -f .tekton/tasks/aro-ossm3-access-task.yaml \
  -f .tekton/tasks/aro-ossm3-cleanup-task.yaml \
  -f .tekton/tasks/ossm3-prepare-restricted-resources-prefix-task.yaml \
  -f .tekton/tasks/ossm3-wait-for-restricted-resources-task.yaml \
  -f .tekton/tasks/ossm3-verify-operators-task.yaml \
  -f .tekton/tasks/ossm3-download-and-apply-rbac-task.yaml \
  -f .tekton/tasks/ossm3-prepare-namespaces-task.yaml \
  -f .tekton/tasks/ossm3-configure-mesh-task.yaml \
  -f .tekton/tasks/ossm3-generate-sa-based-kubeconfig-task.yaml \
  -f .tekton/tasks/ossm3-watch-eic-upgrade-resources-task.yaml \
  -f .tekton/tasks/endpoint-tests.yaml -f .tekton/tasks/rate-limit-test-task.yaml \
  -f .tekton/pipelines/aro-ossm3-single-eic-validation-pipeline.yaml
```

### Temporary Solace worker workaround

The ARO HCP single-EIC pipeline runs [the nofile helper](../hack/aro/hcp-solace-nofile.sh)
in `request-eic-access` before applying EIC resources and in
`refresh-platform-configmap` after a platform upgrade. Both use the worker patch
reported by Azure. Starting at 5.1 the pipeline relies on the expected CRI-O
default change and skips all node debugging.

On earlier releases the helper uses temporary privileged `oc debug node` pods on
the target cluster. For each worker where a new container falls below the
[Solace hard limit](https://docs.solace.com/Software-Broker/System-Scaling-Parameters.htm),
it uses `prlimit` to raise the running CRI-O process's hard limit to `1048576`,
preserving its soft limit. It checks a fresh container and attempts to restore
that worker's previous limits if verification fails. Check the task log for the
original values. Workers already prepared stay prepared on a later failure.

This test workaround affects new containers on the worker. It writes no host
configuration and restarts no services. A CRI-O restart or worker replacement
removes the change. Rerun the pipeline if this happens outside the upgrade
window. Only use this on test clusters where node-level changes are permitted.

### SAP browser and platform upgrades

The example enables `sapBrowserMode: "auto"`. Set the iFlow list and runner
repository in the [browser ConfigMap](../hack/sap-browser/PIPELINE.md#browser-configuration).
Configure Secret `sap-elm-url`
(key `url`) or pass `sapElmUrl`. Keep both service account overrides in
`taskRunSpecs`. Use the [CI image build](../hack/sap-browser/PIPELINE.md#one-time-setup)
or supply a prebuilt `sapBrowserImage`. Sign in to OpenShift and SAP through the
Route in the `sap-browser-session` log. The browser handles registration, bundles,
EIC and test iFlows. It selects internal PostgreSQL and Redis, leaves image
replication off and uses `azurefile-csi` for shared storage. Set
`sapSharedFsStorageClass` to `""` to disable shared storage. The browser reads the
restricted kubeconfig by PipelineRun UID. Admin access stays with the OSSM3 tasks.

1. Run five baseline endpoint checks.
2. To repeat the five checks after a platform upgrade, change these example
   parameters. Confirm that Azure supports the path in your region first.

   ```yaml
   - name: platformUpgradeMode
     value: "auto"
   - name: platformUpgradeVersion
     value: "5.0"
   - name: platformUpgradeTimeout
     value: "12h"
   ```

   `disabled` skips this round. In `manual` mode start the upgrade yourself when
   `upgrade-platform` starts. In `auto` mode the task uses the regional stable
   catalog and requests [Azure upgrades](https://learn.microsoft.com/azure/openshift/howto-upgrade-cluster)
   one step at a time, control plane first, then the Bicep-managed `workers` pool.
   `X.Y` matches a stream, and `X.Y.Z` pins only the worker patch. Azure manages
   control plane patches. A region listing `5.0` does not guarantee a direct
   upgrade from `4.22`. If blocked, check Azure and complete the step manually
   within the timeout. The task waits for both resources to report a single
   active target version, refreshes admin access and checks workers, mesh and
   ingress before testing. A timeout fails the run and leaves the cluster in place.
3. The 20-hour EIC upgrade window opens after those tests. Set `sapEicInstallVersion`
   to `"auto"` for a previous-release install followed by the newest EIC release,
   or leave both EIC versions empty for another round without an EIC upgrade.
   `sapBrowserAutoApprove` covers deployment and this upgrade window. Teardown
   always needs human approval. The pipeline waits for browser cleanup before
   deleting Azure resources.

### Manual ELM steps

Use these steps with `sapBrowserMode: "disabled"` or resume at the step indicated
by the browser handover log.

1. At `wait-elm-zip`, add a restricted-access Edge Node in ELM. Follow the log's
   upload plan for `restricted-resources/aro-hcp-eic-pr<N>/elm/`. Wait for the prompt
   before uploading because prefix preparation archives earlier bundles.
2. At `wait-eic-zip`, register with the restricted kubeconfig from the pipeline
   namespace Secret `edgelm-kubeconfig-generated-<PipelineRun UID>`, key `kubeconfig`.
   Select internal data services and leave image replication off. Deploy one EIC
   and upload its original bundle to `edge-icell/` under the same prefix.
3. Wait for `approval-elm-eic-iflow-deployed` before confirming resource application in
   ELM so the mesh labels are in place. Configure `eic.<cluster ingress domain>` and
   deploy the iFlows. Approve once the Istio gateway is reachable from Tekton.
   The tests use the `istio-ingressgateway` load balancer unless `publicDNS` is true.
   Each round checks `/httpbinipfilter`, `/http/test1`, `/http/testelster`, `/slvredis`
   and the HTTP 429 rate limit on `/slvredis`.
4. During `approval-second-test-round`, optionally upgrade the cell. The watcher applies
   new EIC bundles from `edge-icell/`. Approve within 20 hours once the iFlows are ready.
   Both zip waits and the deployment and teardown approvals allow 72 hours each.
5. After round two, remove the EIC and deregister the Edge Node in ELM, then approve
   `approval-teardown` for [Azure cleanup](#teardown-and-recovery).

Each phase requests fresh temporary admin access after its manual wait. The shared OSSM3
tasks read `aro-<PipelineRun UID>-admin-kubeconfig` in the pipeline namespace. The pipeline
deletes it after each phase. A final task also removes the restricted Secret and
`cluster-info-<PipelineRun UID>` ConfigMap. If cancellation prevents final cleanup,
check for those run-specific objects and the run's PVC before leaving the namespace.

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
    .tekton-examples/aro-cluster-only-validation-run.yaml | oc create -f -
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

Approve `manual-approval-teardown` (OSSM3 uses `approval-teardown`) when testing is finished.
The task checks the PipelineRun
UID against the cluster tag and verifies the deployment's resource IDs against live tags.
It waits for [HCP deletion](https://learn.microsoft.com/azure/openshift/delete-hosted-control-planes-cluster)
and removes only the verified dependencies with the original deployment's prefix. It preserves the
customer group and leaves Key Vault soft deletion in effect.

**A failed, cancelled or expired run can leave billable resources.** The cluster-only
approval waits up to 14 days. Set `ARO_CLUSTER_NAME` and `ARO_RESOURCE_GROUP` and inventory
the resources in the correct subscription before manual cleanup. The cluster and
its dependencies can have different run UIDs.

```bash
az resource list --resource-group "$ARO_RESOURCE_GROUP" --tag "sapEdgeCluster=$ARO_CLUSTER_NAME" \
  --query '[].{name:name,run:tags.sapEdgeRun,deployment:tags.sapEdgeDeployment}' -o table
```

If the HCP cluster exists, delete it first and wait for deletion to finish. Then remove
the listed VNet before its NSG, the vault and the run's managed identities. Check the
group for leftovers before reusing a cluster name. Never use the classic teardown for HCP.

## Local checks

```bash
bicep build bicep/aro-hcp.bicep --stdout >/dev/null  # v0.49.2
bash hack/tekton-tests/test_aro_hcp.sh
bash hack/tekton-tests/test_aro_hcp_ossm3.sh
bash hack/tekton-tests/test_aro_hcp_solace.sh
bash hack/tekton-tests/test_two_pass_wiring.sh
bash hack/tekton-tests/test_naming.sh
python3 -I hack/tekton-tests/check_pipeline.py .tekton/pipelines/*.yaml .tekton-examples/*-run.yaml
```
