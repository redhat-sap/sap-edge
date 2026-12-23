<!--
SPDX-FileCopyrightText: 2024 SAP edge team
SPDX-License-Identifier: Apache-2.0
-->

# Tekton Pipelines

CI/CD pipelines for deploying and testing SAP Edge Integration Cell on ARO, ROSA, ROKS and HCP clusters.

## Pipelines

**Names.** `.tekton/pipelines/<name>-pipeline.yaml` has its example run in
`.tekton-examples/<name>-run.yaml` (a variant adds a suffix before `-run`, for
example `-proxy`), and the run's `generateName` is `<name>-pr<N>-`. To run a
pipeline on pull requests, copy its example run into `.tekton/`.

**ARO filenames** use `aro-*` for hosted control planes and `aro-classic-*`
for standard architecture. The table below lists installed resource names.
The file rename preserves these names, PipelineRun prefixes, cluster names and S3 paths.

| Tekton file prefix | Architecture | Existing resource prefix |
|---|---|---|
| `aro-` | ARO with hosted control planes | `aro-hcp-` |
| `aro-classic-` | ARO Classic | `aro-` |

When copying an older run, update its Pipelines as Code task paths from the
matching example. Leave `pipelineRef.name` and `taskRef.name` unchanged.

**HCP cluster names** are `hcp-<hubClusterName>-<variant>-pr<N>` (for example
`hcp-eli-multi-pr<N>`; `eic` is also a hub name, so the hub always comes right
after `hcp-`), at most 30 characters with a 4-digit PR number: on the hub, the
kube-apiserver Route gets the default host
`kube-apiserver-external-clusters-<hostedClusterName>`, which must fit in a
63-character DNS label. `s3Prefix` is `restricted-resources/<hostedClusterName>/`.
Change the name together with `hubClusterName`. A second run of the same
pipeline is a variant whose suffix names it, for example
`hcp-ossm3-single-eic-validation-eli-backup-run.yaml` with the cluster
`hcp-eli-backup-pr<N>`. `hack/tekton-tests/test_naming.sh` checks these rules.
ROSA, ROKS and ARO keep their own cluster names (platform length limits).

**`ossm3` in the name means restricted access:** the pipeline installs OpenShift
Service Mesh 3, applies SAP's restricted-resources zips in two passes (see
[Two-pass apply](#two-pass-apply-all-ossm3-pipelines)) and generates the
restricted kubeconfig that ELM registers with ("Restricted Access"). Without
`ossm3`, ELM gets full cluster access and brings its own Istio; there are no
zips to upload.

| Pipeline | ELM access | What it does |
|----------|------------|--------------|
| `aro-ossm3-single-eic-validation` | restricted | ARO Classic with optional SAP browser automation, internal EIC services, endpoint tests, teardown |
| [`aro-hcp-ossm3-single-eic-validation`](../bicep/aro-hcp.md#ossm3-single-eic-validation) | restricted | Azure hosted control planes, SAP browser, internal services, optional platform and EIC upgrade rounds, approved teardown |
| `rosa-ossm3-single-eic-validation` | restricted | ROSA HCP with optional SAP browser automation, internal EIC services, endpoint tests, teardown |
| `roks-ossm3-single-eic-validation` | restricted | ROKS with IBM Cloud Databases and Container Registry, optional ELM browser automation, EIC, endpoint tests, teardown |
| `hcp-ossm3-single-eic-validation` | restricted | HCP KubeVirt, one Edge Node with one EIC on the shared mesh, optional ELM browser automation |
| `hcp-ossm3-multi-eic-validation` | restricted | HCP KubeVirt, one Edge Node with one or two EICs on a dedicated mesh (topology A) |
| `hcp-ossm3-multi-edge-node-validation` | restricted | HCP KubeVirt, two Edge Nodes with one EIC and a dedicated mesh each (topology B) |
| `hcp-ossm3-mixed-edge-node-validation` | restricted | HCP KubeVirt, two Edge Nodes with dedicated meshes and three EICs (two on the first node, one on the second) |
| `hcp-single-eic-validation` | full | HCP KubeVirt with PostgreSQL/Redis, EIC, endpoint tests, teardown |
| `hcp-cloud-connector-validation` | full | as `hcp-single-eic-validation`, plus the SAP Cloud Connector configuration |
| `aro-edgelm-validation`, `rosa-edgelm-validation` | full | cluster with Quay, ELM only (no databases), edgelm validation |
| [`aro-hcp-edgelm-validation`](../bicep/aro-hcp.md#edge-lm-validation) | full | Azure hosted control planes, optional Edge LM registration and two pod checks, approved teardown. |
| `aro-cluster-only-validation`, `rosa-cluster-only-validation` | - | cluster only, for generic testing |
| [`aro-hcp-cluster-only-validation`](../bicep/aro-hcp.md) | - | Azure Red Hat OpenShift with hosted control planes, worker readiness and approved teardown |
| `endpoint-test-pipeline` | - | endpoint tests against an existing EIC |

## Tasks

### ARO Tasks
- Tasks named `aro-hcp-*` use the [Azure HCP setup](../bicep/aro-hcp.md) with a separate `azure-hcp-sp-secret`. The following ARO Classic tasks use standard architecture.
- `aro-deploy-with-eic-services`: Deploy ARO with PostgreSQL/Redis (Bicep)
- `aro-deploy-only`: Deploy ARO without external services
- `aro-validate-and-get-access`, `aro-validate-and-create-configmap`: Validate deployment
- `aro-quay-deploy`: Deploy Quay registry
- `aro-deployment-status-report`: Generate deployment reports
- `aro-upgrade-cluster` monitors or upgrades standard ARO through OpenShift recommended updates.
- `aro-teardown`: Clean up resources

### ROSA Tasks
- `rosa-deploy-with-eic-services`: Deploy ROSA with PostgreSQL/Redis
- `rosa-validate-and-get-access-task`, `rosa-validate-and-create-configmap-task`: Validate deployment
- `rosa-quay-deploy-task`: Deploy Quay registry
- `rosa-deployment-status-report-task`: Generate deployment reports
- `rosa-upgrade-cluster` monitors or upgrades a ROSA hosted control plane and its machine pools.
- `rosa-teardown-task`: Clean up resources

### ROKS Tasks
- `roks-deploy-task`: Deploy ROKS with Terraform (VPC, cluster, ICR namespace and service ID, PostgreSQL/Redis via IBM Cloud Databases) and fetch the admin kubeconfig into the workspace
- `roks-validate-and-get-access-task`: Validate cluster access, switch the workspace to a ServiceAccount token kubeconfig and store it with the database connection data in the Secret `eic-credentials-roks-<cluster>` (on the hub cluster when `hubKubeconfigSecretName` is set)
- `roks-validate-and-create-configmap-task`: Find EIC host and ingress address for tests
- `roks-enable-client-ip-preservation-task`: Client IP preservation on the EIC ingress gateway: EnvoyFilter with the PROXY protocol listener filter, PROXY protocol annotation on the IBM Cloud ALB, confirmed through the IBM Cloud VPC API; prints the pipeline cluster's egress IP for the `httpbinipfilter` allowlist
- `roks-registry-access-task`: Store the ICR access for ELM (server, namespace, user, API key from the Terraform state) in the Secret `eic-registry-roks-<cluster>` (on the hub cluster when `hubKubeconfigSecretName` is set), and the Redis password in `eic-credentials-roks-<cluster>`
- `roks-sap-browser-access-task`: Optional browser automation: let the runner ServiceAccount read this run's three Secrets (per-run Role) and read the cluster's Edge Node ID label; does nothing when the browser is off (`sapBrowserMode` disabled or no `sapBrowserImage`)
- `roks-sap-browser-task`: Optional browser automation: Playwright browser for the ELM steps (deploy or teardown phase) behind a per-run Route with the OpenShift OAuth proxy; the step always exits 0 and reports the result `outcome` (pod-level failures still fail the task)
- `roks-teardown-task`: Destroy infrastructure and clean up artifacts

### HCP Tasks
- `hcp-create-hosted-cluster-task`: Create HCP cluster
- `hcp-wait-cluster-ready-task`: Wait for cluster readiness
- `hcp-deploy-postgres-task`, `hcp-deploy-redis-task`: Deploy external services
- `hcp-get-all-accesses-task`: Retrieve service credentials
- `hcp-sap-browser-access-task`: Optional browser automation: let the runner ServiceAccount read this run's Secrets (per-run Role `hcp-sap-browser-<cluster>`), check for a proxy run and read the cluster's Edge Node ID label; does nothing when `sapBrowserMode` is disabled
- `hcp-sap-browser-task`: Optional browser automation: Playwright browser for the ELM and Integration Suite steps (deploy, upgrade or teardown phase) behind a per-run Route with the OpenShift OAuth proxy; the step always exits 0 and reports the result `outcome` (see [`hack/sap-browser/PIPELINE.md`](../hack/sap-browser/PIPELINE.md))
- `hcp-validate-and-create-configmap-task`: Validate and configure
- `hcp-teardown-task`: Clean up resources

### OSSM3 Tasks
- `ossm3-verify-operators-task`: Verify Service Mesh 3.x operators are installed
- `ossm3-prepare-namespaces-task`: Service Mesh labels and SCC annotations on the namespaces the SAP restricted-resources bundles created (never creates a namespace; one that does not exist yet is skipped until a later bundle creates it)
- `ossm3-configure-mesh-task`: Deploy IstioCNI and Istio control plane, and add the existing application namespaces to the mesh
- `ossm3-apply-rbac-task`: Apply RBAC permissions from SAP Note 3618713 resources
- `ossm3-generate-sa-based-kubeconfig-task`: Generate SA-based restricted kubeconfig for ELM registration
- `ossm3-wait-for-restricted-resources-task`: Wait until every given component folder under the run's S3 prefix holds a restricted-resources `.zip` (every OSSM3 pipeline: `wait-elm-zip` and `wait-eic-zip`, see [Two-pass apply](#two-pass-apply-all-ossm3-pipelines)); prints the instructions with the upload plan once, retries failed listings
- `ossm3-watch-eic-upgrade-resources-task`: Watch the EIC component folders under the run's S3 prefix in parallel with `approval-second-test-round`; whenever an upgrade `.zip` appears, apply it with `apply-restricted-resources.sh --yes`, write `.applied/<zip>` for `sap-browser` automation, move it to `archive/`, and exit cleanly once the gate is approved or rejected

### Common Tasks
- `endpoint-tests`: Test EIC API endpoints
- `rate-limit-test`: Validate API rate limiting
- `jira-add-comment-custom`: Update Jira tickets
- `git-clone`: Clone repository
- `manual-approval-gate`: Manual approval checkpoint
- `sap-browser-cluster-access-task` reads ARO and ROSA ingress and Edge Node metadata and grants access to the generated restricted kubeconfig for one run.
- `sap-browser-image-task`: SAP browser runner image for the browser tasks: builds and pushes it to eic's Quay when its content-hash tag is missing (see [SAP browser runner image](#sap-browser-runner-image)); empty result when `sapBrowserMode` is disabled or the image cannot be provided (the task never fails the run)

## Usage

### 1. Create Required Secrets

**Common secrets:**
```bash
# Red Hat pull secret
oc create secret generic redhat-pull-secret \
  --from-literal=PULL_SECRET='{"auths":{"registry.redhat.io":{"auth":"..."}}}'

# Quay admin credentials
oc create secret generic quay-admin-secret \
  --from-literal=password="quay-admin-password" \
  --from-literal=email="admin@example.com"

# EIC authentication secret
oc create secret generic eic-auth-secret \
  --from-literal=authKey="your-eic-auth-key"
```

**Standard ARO secrets** (for Azure HCP, see [the HCP runbook](../bicep/aro-hcp.md))
```bash
oc create secret generic azure-sp-secret \
  --from-literal=CLIENT_ID="your-client-id" \
  --from-literal=CLIENT_SECRET="your-client-secret" \
  --from-literal=TENANT_ID="your-tenant-id" \
  --from-literal=ARO_RESOURCE_GROUP="aro-sapeic" \
  --from-literal=ARO_DOMAIN="saponrhel.org"

oc create secret generic azure-postgres-admin-password \
  --from-literal=password="your-secure-password"
```

**ROSA-specific secrets:**
```bash
oc create secret generic aws-credentials-secret \
  --from-literal=AWS_ACCESS_KEY_ID="your-access-key" \
  --from-literal=AWS_SECRET_ACCESS_KEY="your-secret-key"

oc create secret generic redhat-token-secret \
  --from-literal=REDHAT_OCM_TOKEN="your-ocm-token"

# Note: AWS RDS PostgreSQL does NOT allow: / @ " (space)
oc create secret generic rosa-postgres-admin-password \
  --from-literal=POSTGRES_ADMIN_PASSWORD="YourSecure-Password123!"
```

**Where the ELM access Secret lives.** The access Secret for ELM,
`eic-credentials-aro-<cluster>` or `eic-credentials-rosa-<cluster>` (database
connection data, Quay endpoint and credentials), is created on the hub cluster
ELM reads it from, in the namespace of that cluster's kubeconfig context, and
deleted by the teardown. Put the hub's kubeconfig into a Secret in the
pipeline namespace (key `kubeconfig`, `config` or `value`) and pass its name
as the pipeline param `hubKubeconfigSecretName`; the ossm3 validation runs
use `eic-kubeconfig`, like the EdgeLM and cluster-only runs. With the default
(empty) the validate tasks snapshot the pod's in-cluster service account
before any `oc login` — which points `~/.kube/config` at the validated
cluster, where an empty `KUBECONFIG` would otherwise store the Secret — so
the Secret lands in the pipeline namespace on the pipeline cluster. When the
named Secret cannot be read, the validate and Quay tasks fail; the teardown
warns and continues.

**ROKS-specific secrets** (one Secret, pipeline param `roksCredentialsSecretName`):
```bash
# IBMCLOUD_API_KEY: IBM Cloud API key (preferably a service ID's key scoped to the resource group)
# AWS_ACCESS_KEY_ID / AWS_SECRET_ACCESS_KEY: COS HMAC credentials of the Terraform state bucket
# POSTGRES_ADMIN_PASSWORD: PostgreSQL admin password for IBM Cloud Databases, only
#   read when deployPostgres is "true" (leave the key out otherwise).
#   IBM provider rule: 15-72 characters of letters, digits, - and _,
#   with ≥1 lowercase, ≥1 uppercase, ≥1 digit, not starting with - or _
oc create secret generic roks-ci-credentials \
  --from-literal=IBMCLOUD_API_KEY="your-ibmcloud-api-key" \
  --from-literal=AWS_ACCESS_KEY_ID="your-hmac-access-key-id" \
  --from-literal=AWS_SECRET_ACCESS_KEY="your-hmac-secret-access-key" \
  --from-literal=POSTGRES_ADMIN_PASSWORD="YourSecure-Password123"
```

**HCP-specific secrets:**
```bash
# Hub cluster kubeconfig (for accessing the management cluster)
oc create secret generic hub-admin-kubeconfig \
  --from-file=kubeconfig=/path/to/hub-kubeconfig
```

**SAP browser automation secrets (HCP, optional):** one Secret per hub's Quay
(`eli-quay-robot`, `eic-quay-robot`), always on the pipeline cluster. Robot
accounts, the runner repository, the CA and the full commands:
[Quay setup](../hack/sap-browser/PIPELINE.md#quay-setup).
```bash
# HUB: eli or eic; REGISTRY: that hub's Quay path for ELM image replication
oc create secret generic ${HUB}-quay-robot \
  --from-literal=registry="${REGISTRY}" \
  --from-literal=username="<robot username>" \
  --from-file=password=/path/to/robot-token \
  --from-file=ca.crt=/tmp/${HUB}-ca.crt
```

**OSSM3 prerequisites:**

The OSSM3 pipelines require:

1. **Service Mesh 3.x operator** installed on the target cluster via OperatorHub before running the pipeline.

2. **RBAC resources ConfigMap** created from SAP Note 3618713 `resources.zip`:
```bash
# Download and extract resources.zip from SAP Note 3618713
unzip resources.zip -d /tmp/rbac-resources/

# Create ConfigMap from extracted YAML files
oc create configmap ossm3-rbac-resources \
  --from-file=/tmp/rbac-resources/
```

The ConfigMap is mounted as a workspace in the pipeline and contains CRDs, ClusterRoles, ClusterRoleBindings, Roles, RoleBindings, and optional webhook YAML files.

### 2. Deploy Pipeline Resources
```bash
oc apply -f .tekton/tasks/
oc apply -f .tekton/pipelines/
```

### 3. Run a Pipeline
```bash
# Apply a PipelineRun (use 'oc create' for generateName-based runs)
oc create -f .tekton-examples/<pipeline-run>.yaml

# Monitor
tkn pipelinerun logs <pipelinerun-name> -f
tkn pipelinerun list
```

**Example PipelineRuns** are in `.tekton-examples/`, named after their pipeline
(see [Pipelines](#pipelines)), for example `hcp-ossm3-single-eic-validation-run.yaml`.

### 4. Manual Approvals
```bash
oc get approvaltasks
oc patch approvaltask <name> --type=merge -p '{"spec":{"approved":true}}'
```

Before approving `approval-teardown` in an EIC pipeline, open the runtime page
in SAP Integration Suite and check that every Edge Integration Cell runtime of
the cluster shows a healthy status, with no errors. For manual cleanup, delete each EIC
deployment in ELM and use **Remove** on the Edge Node before approval.

In `auto` mode the single-EIC HCP, ARO, ARO HCP and ROSA pipelines wait for
approval, then [verify SAP cleanup](../hack/sap-browser/PIPELINE.md#automatic-teardown)
before destroying infrastructure. With shared storage, the session first runs
MPL diagnostics for `sapMplDiagnosticSeconds` (default `"5"`). ROSA skips
diagnostics. Failure to confirm cleanup keeps the cluster for investigation.
ROKS uses its separate `sap-browser-teardown` task after approval.

## Multi-EIC restricted resources

Three pipelines deploy multiple Edge Integration Cells (EICs) on one cluster.

- **Topology A, shared core:** `hcp-ossm3-multi-eic-validation-pipeline`. One
  Edge Node (a shared `edgelm`), one dedicated mesh, N cells (`cellCount`,
  default `2`).
- **Topology B, 1:1:1 stacks:** `hcp-ossm3-multi-edge-node-validation-pipeline`. An
  Edge Node, ELM and mesh per cell, two stacks (KBA 7149262 "Scenario 2:
  Multiple Edge Nodes with Dedicated Meshes"; ELM 1.64 and EIC 8.48 or later).
- **Mixed layout:** `hcp-ossm3-mixed-edge-node-validation-pipeline`. Edge Node 1
  (`edgelm-1`) runs cells 1 and 2. Edge Node 2 (`edgelm-2`) runs cell 3. Each Edge
  Node has its own dedicated mesh and restricted kubeconfig, with the same minimum
  releases as topology B. The PR PipelineRun provisions one hosted cluster.

SAP's restricted-resources bundles create their namespaces with the labels
`edgelm.sap.com/product=edgelm` and `edgelm.sap.com/edge-node-id=<uuid>`, and
their `apply-restricted-resources.sh` refuses a namespace that belongs to
another Edge Node. Cells therefore need distinct namespace names. Cluster-scoped
resources (CRDs, the ELM ClusterRole and ClusterRoleBinding) exist once per
cluster, so the ELM bundle is applied first.

### Namespace names

Cell N appends `-N` to each base name. The names are chosen when the bundle is
generated in ELM and must follow this scheme:

| Role | Cell 1 | Cell 2 | Cell 3 (mixed layout) |
|---|---|---|---|
| main | `edge-icell-1` | `edge-icell-2` | `edge-icell-3` |
| secrets | `edge-icell-secrets-1` | `edge-icell-secrets-2` | `edge-icell-secrets-3` |
| ela | `edge-icell-ela-1` | `edge-icell-ela-2` | `edge-icell-ela-3` |
| services | `edge-icell-services-1` | `edge-icell-services-2` | `edge-icell-services-3` |
| gateways | `istio-gateways-1` | `istio-gateways-2` | `istio-gateways-3` |
| ELM (topology A) | shared `edgelm` | shared `edgelm` | |
| ELM (topology B) | `edgelm-1` | `edgelm-2` | |
| ELM (mixed layout) | `edgelm-1` | `edgelm-1` | `edgelm-2` |

In a multi-stack run, each `edgelm-N` defines a stack. The shared multi-stack
tasks assign SAP namespaces to the stack whose ELM namespace has the same
`edgelm.sap.com/edge-node-id`. The cell suffix identifies the cell across the
cluster, independently of the stack number. For example, `edge-icell-2` joins
`edgelm-1` on mesh `sap-mesh-istio-1` in the mixed layout. The tasks strip the
cell suffix to determine the namespace role for SCC annotations.

### S3 layout

One prefix per cluster deployment (pipeline parameter `s3Prefix`, in the example
run files `restricted-resources/<hostedClusterName>/`), one folder per component:

```text
# Topology A (shared ELM, one mesh, N cells)
restricted-resources/hcp-eli-multi-pr<N>/
  elm/            restricted-resources-Edge_Lifecycle_Management-<ver>.zip
  edge-icell-1/   restricted-resources-Edge_Integration_Cell-<ver>.zip
  edge-icell-2/   restricted-resources-Edge_Integration_Cell-<ver>.zip

# Topology B (an ELM and a mesh per stack)
restricted-resources/hcp-eli-multi-node-pr<N>/
  elm-1/          restricted-resources-Edge_Lifecycle_Management-<ver>.zip
  edge-icell-1/   restricted-resources-Edge_Integration_Cell-<ver>.zip
  elm-2/          restricted-resources-Edge_Lifecycle_Management-<ver>.zip
  edge-icell-2/   restricted-resources-Edge_Integration_Cell-<ver>.zip

# Mixed layout (cells 1 and 2 on Edge Node 1, cell 3 on Edge Node 2)
restricted-resources/hcp-eli-mixed-node-pr<N>/
  elm-1/          restricted-resources-Edge_Lifecycle_Management-<ver>.zip
  edge-icell-1/   restricted-resources-Edge_Integration_Cell-<ver>.zip
  edge-icell-2/   restricted-resources-Edge_Integration_Cell-<ver>.zip
  elm-2/          restricted-resources-Edge_Lifecycle_Management-<ver>.zip
  edge-icell-3/   restricted-resources-Edge_Integration_Cell-<ver>.zip
```

- One bundle zip per folder; the latest version in a folder wins. To add a
  cell to a pipeline that supports it, list its folder in `eicZipFolders`. To
  upgrade a cell, put the newer zip into its folder.
- The pipelines create the folders in `elmZipFolders` and `eicZipFolders` as
  shown above. Topology A with `cellCount: "1"` lists only `edge-icell-1` in
  `eicZipFolders`. The pipelines apply the bundles in
  two passes, because the EIC zips can only be downloaded after the Edge Node
  is registered:
  1. `wait-elm-zip` waits until each ELM folder holds a zip and
     `apply-elm-resources` applies them. Then the mesh, the `edgelm` labels and
     the restricted kubeconfig follow (multi-stack layouts use one mesh and one kubeconfig
     per Edge Node), then PostgreSQL and Redis/Valkey.
  2. Register each Edge Node with its own kubeconfig, deploy its EICs in ELM,
     and upload the EIC zips. `wait-eic-zip` waits for them,
     `apply-eic-resources` applies them, and the EIC namespaces join the mesh
     (topology A: `prepare-namespaces-eic` and `configure-mesh-eic`, multi-stack layouts:
     `prepare-namespaces-multi-stack-eic`). Confirm the EIC resources in ELM
     once `approval-elm-eic-iflow-deployed` is waiting.

  The waits are tasks, not approvals; their logs show the upload plan. Earlier
  zips in the folders are archived into `<s3Prefix>archive/` at pipeline start
  (`archiveExisting: "true"`), so each run starts with empty folders.
- `apply-elm-resources` and `apply-eic-resources`
  (`ossm3-download-and-apply-rbac`, parameter `requiredComponents`) download
  only the listed folders; other folders below the prefix are never applied.
  `apply-eic-resources` also sets `archiveAfterApply: "true"` so the EIC
  folders are empty after Round 1, ready for any Round 2 upgrade bundle.
- `ossm3-download-and-apply-rbac` still supports an empty
  `requiredComponents` (a flat prefix: only the zips directly under `s3Prefix`,
  as one component), but no pipeline uses it any more.

### Two-pass apply (all OSSM3 pipelines)

An EIC restricted-resources zip can only be downloaded after the Edge Node is
registered with the restricted kubeconfig the pipeline generates, so every OSSM3
pipeline applies the bundles in two passes, in the shape of the ROKS pipeline:

```text
prepare-restricted-resources-prefix (archiveExisting: "true")
  -> wait-elm-zip -> apply-elm-resources -> ELM namespace labels, mesh -> restricted kubeconfig
  -> (register the Edge Node, deploy EIC in ELM, upload the EIC zip)
  -> wait-eic-zip -> apply-eic-resources (archiveAfterApply: "true") -> EIC namespace labels, mesh
  -> approval-elm-eic-iflow-deployed (confirm the EIC resources in ELM here)
  -> Round 1 tests
  -> approval-second-test-round || watch-eic-upgrade-resources (optional EIC upgrade zips)
  -> Round 2 tests
```

| Pipeline | S3 folders | Notes |
|---|---|---|
| `roks-ossm3-single-eic-validation` | `restricted-resources/<clusterName>/elm/`, `edge-icell/` | archives earlier zips at start and EIC zips after Round 1; `watch-eic-upgrade-resources` handles Round 2 upgrades |
| `hcp-ossm3-single-eic-validation` | `restricted-resources/<hostedClusterName>/elm/`, `edge-icell/` | EIC wait after PostgreSQL/Redis; one optional `sap-browser-session` covers deploy, upgrade, and teardown; Round 2 upgrades watched in parallel |
| `hcp-ossm3-multi-eic-validation` | `restricted-resources/<hostedClusterName>/elm/`, `edge-icell-N/` | see the topology A notes above |
| `hcp-ossm3-multi-edge-node-validation` | `restricted-resources/<hostedClusterName>/elm-N/`, `edge-icell-N/` | see the topology B notes above |
| `hcp-ossm3-mixed-edge-node-validation` | `restricted-resources/<hostedClusterName>/elm-1/`, `elm-2/`, `edge-icell-1/` through `edge-icell-3/` | Cells 1 and 2 use Edge Node 1. Cell 3 uses Edge Node 2. |
| `aro-ossm3-single-eic-validation`, `rosa-ossm3-single-eic-validation` | `restricted-resources/<cluster name>/elm/`, `edge-icell/` | [Single browser session](../hack/sap-browser/PIPELINE.md#rosa-and-standard-aro) with internal PostgreSQL and Redis and image replication off. |
| `aro-hcp-ossm3-single-eic-validation` | `restricted-resources/aro-hcp-eic-pr<N>/elm/`, `edge-icell/` | [SAP browser](../bicep/aro-hcp.md#sap-browser-and-platform-upgrades) with internal services and a 20-hour EIC upgrade window. |

For cluster-only checks on **ROSA, ARO Classic and ARO HCP**, set
`skipEicValidation: "true"` in the single-EIC PipelineRun. The run creates or
reuses the cluster and waits for manual teardown approval after checking workers.
ARO checks the OpenShift worker Ready condition. ROSA checks the OCM cluster
state and machine pool replica counts. Cloud credentials and provisioning
prerequisites still apply. The image task returns an empty result without a
build. No optional EIC services, OSSM3, SAP session, ZIP handling, upgrades,
tests or Jira updates run. Check for existing SAP registrations and workloads
before approving deletion of a reused cluster. This mode does no SAP cleanup.

The **ROKS** pipeline has two levels: `skipEicValidation: "true"` still runs the
ELM pass (restricted-resources folders, ELM zip wait, Edge Node registration,
Service Mesh setup), `skipElmValidation: "true"` skips that too and goes
straight from the cluster and registry setup to the teardown approval
(`skipEicValidation` and `skipAutomatedTests` are then implied, but set them
anyway). `preflight-check` and `prepare-restricted-resources-prefix` always run:
they validate the credentials Secret and refresh the OBC folders.
To receive one [Slack reminder](../hack/sap-browser/PIPELINE.md#slack-reminders-for-sap-browser-sessions)
when `approval-teardown` is pending, set `sapBrowserSlackNotify` to `"true"`.
The ARO HCP and ROSA examples enable it and set both skip flags to `"true"`. For a
full validation run, set both skip flags to `"false"` and check the Slack and Jira destinations.

During full validation, each OSSM3 pipeline archives earlier zips into `<s3Prefix>archive/` at pipeline
start (`archiveExisting: "true"`) and archives applied EIC zips after Round 1
(`archiveAfterApply: "true"`), keeping the EIC folders empty for any optional EIC
upgrade before Round 2. During `approval-second-test-round`,
`watch-eic-upgrade-resources` polls the EIC folders in parallel: any newly
uploaded zip is applied via `apply-restricted-resources.sh --yes`, marked under
`<s3Prefix>.applied/<zip>` (for `sap-browser` automation), and moved to
`archive/`. If no upgrade zip is uploaded, approving `approval-second-test-round`
exits the watcher cleanly without blocking. The HCP pipelines enable user
workload monitoring after the EIC pass, because its NetworkPolicies go only into
namespaces that exist.

### Apply order

In each component, `apply-rbac` picks the latest bundle per resource type and
applies ELM first, then a standalone gateways bundle if there is one, then the
EIC cells ordered by name. It classifies bundles by the resource type in the zip
name (`Edge_Lifecycle_Management`, `Edge_Integration_Cell`, …). In the current
bundle format, the `istio-gateways` namespace and its RBAC ship inside each EIC
bundle, so there is no separate gateways folder. Each bundle is applied with its
own `apply-restricted-resources.sh --yes`.

### Mesh labels and SCC annotations

The same values apply to every cell:

| Base role             | `istio.io/rev` | `istio-discovery` | SCC `uid-range` | SCC `supplemental-groups` |
|-----------------------|----------------|-------------------|-----------------|---------------------------|
| `edgelm`              | yes            | yes               | -               | `67000/1000`              |
| `edge-icell`          | yes            | yes               | `10000/100`     | `1000/100`                |
| `edge-icell-ela`      | yes            | yes               | `100000/1000`   | `100002/1000`             |
| `edge-icell-services` | yes            | yes               | `1000000/1000`  | `1000002/1000`            |
| `edge-icell-secrets`  | no             | yes               | -               | -                         |
| `istio-gateways`      | yes            | yes               | -               | -                         |

The secrets namespaces are in the mesh's discovery scope but get no sidecars
(KBA 7131840).

- Topology A: `ossm3-prepare-namespaces-dedicated` finds the SAP namespaces by
  `edgelm.sap.com/product=edgelm`, replaces `istio-injection` with
  `istio.io/rev=sap-mesh-istio` and sets the SCC annotations per role. Then
  `ossm3-configure-dedicated-mesh` creates the control plane and labels all SAP
  namespaces `istio-discovery=sap-edge-mesh`. Both run once after the ELM pass
  and again after the EIC pass (`prepare-namespaces-eic`, `configure-mesh-eic`).
- Topology B runs the other way round, because the revision label is read from
  the running control plane: `ossm3-configure-multi-stack-mesh` creates one
  control plane per stack (namespace `istio-system-sap-edge-N`, Istio
  `sap-mesh-istio-N`, selector `istio-discovery=sap-edge-mesh-N`), then
  `ossm3-prepare-namespaces-multi-stack` labels each stack's namespaces with the
  active revision of its mesh: `edgelm-N` after the ELM pass, and again
  (`prepare-namespaces-multi-stack-eic`) the EIC namespaces after the EIC pass.

### Backing services per cell

- Redis/Valkey: one instance per cell (`--instance eic-N`, namespace
  `<default namespace>-eic-N`).
- PostgreSQL: one instance, shared by all cells.
- Each cell's credentials are in the Secret
  `eic-credentials-hcp-<cluster>-eic-N`. Its `kubeconfig` key holds the
  restricted kubeconfig of the cell's Edge Node: `edgelm-kubeconfig` in
  topology A, `edgelm-N-kubeconfig` in topology B.

## Pipeline Features

### Timeouts
- **Pipeline total**: 720h (30 days) - allows for long manual approval windows
- **Individual tasks**: 168h (7 days) - prevents individual task hangs
- **Manual approvals**: 168h (7 days) - reasonable approval window

### Monitoring
- Comprehensive logging throughout all tasks
- Jira integration for status updates
- Detailed status reports with component health
- Machine-readable status files for automation

### Security
- All credentials handled via Kubernetes secrets
- No credentials exposed in logs
- Temporary files cleaned up automatically
- Azure CLI login scoped to specific operations

### Optional platform upgrade and endpoint tests

The [ARO Classic](../.tekton-examples/aro-classic-ossm3-single-eic-validation-run.yaml),
[ARO HCP](../.tekton-examples/aro-ossm3-single-eic-validation-run.yaml)
and [ROSA](../.tekton-examples/rosa-ossm3-single-eic-validation-run.yaml) OSSM3
single-EIC examples support an optional platform upgrade. Both ARO examples leave
it disabled. ROSA sets `platformUpgradeMode` to `"auto"` and targets 5.0, which
only takes effect when `skipEicValidation` is `"false"`. Set the mode to
`"disabled"` before full ROSA validation if you want to keep the current version.
For a provider offering the 4.22 stream, a run on an earlier release can use
the following settings.

```yaml
- name: platformUpgradeMode
  value: "auto"
- name: platformUpgradeVersion
  value: "4.22"
- name: platformUpgradeTimeout
  value: "12h"
```

| Mode | Behavior after baseline endpoint tests |
|---|---|
| `disabled` | Go directly to the existing EIC upgrade window and Round 2. |
| `manual` | Start the upgrade yourself when `upgrade-platform` starts. Tekton observes the cluster without issuing upgrade commands. |
| `auto` | Request recommended updates and check progress. When blocked, inspect the task log and resolve the blocker or complete the upgrade manually. |

Use `X.Y.Z` to request a specific patch. A healthy cluster already on `X.Y`
satisfies a stream target, so the task verifies it and runs the extra tests
without installing a newer patch. Downgrades fail. A major change such as
`4.22` to `5.0` requires a provider-recommended path for that cluster.
The upgrade task does not force an unavailable path.

- [ARO HCP](../bicep/aro-hcp.md#sap-browser-and-platform-upgrades) uses
  `aro-hcp-upgrade-cluster` to update the Azure control plane and `workers`
  pool separately. A patch pin applies to workers. The pipeline refreshes
  temporary admin access and gateway discovery before the additional tests.
- Standard ARO uses stable channels by default. Check `oc adm upgrade` and
  `oc adm upgrade recommend` for blocked paths. The shared `aro-upgrade-cluster`
  Task also serves the ARO cluster-only and EdgeLM pipelines. It no longer
  writes administrator acknowledgements. Review and handle required changes
  and acknowledgements yourself. The existing `upgradeChannel` override on
  that Task applies to the target stream.
- ROSA HCP checks the API identity against the workspace kubeconfig, reads
  `rosa list upgrades` recommendations and reconciles each machine pool with
  the control plane. Check `rosa list upgrades -c <cluster>` and add
  `--machinepool <pool>` for worker updates. Address role or acknowledgement
  prompts in the provider console. The task does not pass `--yes`.
- The task checks progress every minute. It does not resubmit an ambiguous or
  rejected write for the same source version. Complete that step manually.
  Standard ARO and ROSA require two consecutive healthy checks. ARO HCP
  checks both Azure resources for a single active target version before
  checking OpenShift readiness. The timeout accepts positive hours or
  minutes, within the PipelineRun time budget.
  Timeout fails the run and leaves the cluster for investigation. It does
  not cancel an upgrade already accepted by the provider.
- The platform round checks node and mesh readiness, refreshes the endpoint
  ConfigMap and runs the same endpoint and rate-limit tests as the baseline.
  On ARO HCP, standard ARO and ROSA, `skipAutomatedTests` applies to each round and
  `skipEicValidation` skips the entire stage. The EIC watcher and its approval gate
  wait for the extra tests. The browser session can stay open throughout,
  so allow enough time if setting `sapBrowserSessionMinutes`. Teardown
  always requires human approval.

Install the updated tasks and pipelines together. The checked-out revision
must include [the upgrade script](../hack/platform_upgrade.py). Run
`bash hack/tekton-tests/test_platform_upgrade.sh` for local simulations.

### SAP browser runner image

`sap-browser-image` (no `when`) gives the browser tasks their image in the
result `image`:

- `mode` `disabled`: empty result, the steps exit at once (later tasks gate on
  the empty result).
- `image` set: that image as is, nothing is built or checked.
- Otherwise `<repository>:sap-browser-<hash>`, where `<hash>` is the first 12 hex
  digits of a sha256 over the tracked image and runtime files: `package-lock.json`,
  `hack/sap-browser/Containerfile`, `hack/sap-browser/entrypoint.sh`,
  `hack/sap-browser/control.mjs`, `hack/sap-browser/session.mjs`, and
  `hack/sap-browser/inputs.mjs` (a `sha256  path` line per file, sorted by path).
  The same revision of these files always gives the same tag; edits to flow/page
  scripts, tests, docs, or other files in the repository reuse the cached image
  because the browser task runs helper scripts from the bound `source` workspace.
  Set `repository` in the [browser ConfigMap](../hack/sap-browser/PIPELINE.md#browser-configuration).
  The Task also accepts an explicit repository override. The same ConfigMap
  supplies the iFlow list for automatic deployment, even with a prebuilt image.

**Before the first run** the configured repository must exist
and be public on eic's Quay (the runner pods pull without a pull secret), and
the robot account of the Secret `eic-quay-robot` needs Write on it: its Creator
role covers the repositories it creates itself, not one created by a user.

When `skopeo inspect` does not find the tag, buildah builds
`hack/sap-browser/Containerfile` with the repository root as context and pushes
the image. Then a short-lived Pod `sap-browser-pull-check-*` in the pipeline
namespace runs the image with `/bin/true` and is deleted again. If the nodes
cannot pull the image (`ErrImagePull`/`ImagePullBackOff`, typically x509), the
log says "eic cannot pull from its Quay (certificate trust?)". The nodes must
trust the CA of the Quay (`image.config.openshift.io/cluster`,
`additionalTrustedCA`). For an existing tag there is no build and no pull
check. Any other registry error at the check (x509, unauthorized) stops before
the build.

**The task never fails the run.** On any failure (tag check, build, push,
pull check, missing Secret keys) it logs the reason and "No SAP browser runner
image: the browser tasks are skipped and the run continues on the manual
path", leaves the result `image` empty and exits 0, so the optional browser
tasks (`sap-browser-session` / `wait-sap-browser-deploy` on HCP, or
`sap-browser-deploy` and `sap-browser-teardown` on ROKS) are skipped by their
`when` and you do the ELM steps by hand. An empty image also blocks cluster
destruction in the single-EIC HCP, ARO, ARO HCP and ROSA auto flows.
The result is non-empty only for a given image, a tag already
in the registry, or a pushed image that passed the pull check.

**Build method:** a buildah step (`registry.redhat.io/rhel9/buildah`, chroot
isolation, `--storage-driver=vfs`, an `emptyDir` on `/var/lib/containers`,
capability `SETFCAP`), as in Red Hat's buildah task. It needs no privileged
container and no extra SCC: the task must run as the OpenShift Pipelines
`pipeline` ServiceAccount (the PipelineRun default), whose `pipelines-scc`
allows `SETFCAP`. Do not put it under a `taskRunSpecs` ServiceAccount that only
has `restricted-v2`. For the pull check the same ServiceAccount needs `create`,
`get` and `delete` on Pods in the pipeline namespace (the `edit` role, which
OpenShift Pipelines binds to it by default). The build pod needs Docker Hub
(`node` base image), npm, Debian and Playwright downloads; the build step
requests 2 GiB memory (limit 4 GiB) and vfs needs a few GB of node ephemeral
storage. An OpenShift BuildConfig would
need a build strategy role and an output Secret for the external Quay, so it is
not used.

**Secret `eic-quay-robot`** (`pushSecretName`) in the pipeline namespace: keys
`username` and `password` (Quay robot account with write access to the
repository) and `ca.crt` (the CA of the Quay certificate, used for `skopeo` and
`buildah push`). Its `registry` key is not used. The password goes only into a
mode-600 authfile in the task pod and is never printed. The Secret is needed
only when the task builds (not with `mode` `disabled` or a given `image`).

## Configure worker open-file limits before installation

### ROSA HCP and ARO HCP single-EIC validation

The single-EIC pipelines use a [temporary Solace workaround](../hack/hcp-solace-nofile.sh)
for worker versions below 5.1. ROSA runs it during `validate-and-get-access`
and after a verified platform upgrade, only when `skipEicValidation=false`.
The [ROSA helper](../hack/rosa/solace-nofile.sh) checks the guest API against
the ready hosted cluster and checks the actual machine pool versions on reuse.
It stops if pools report different versions. See [ARO HCP](../bicep/aro-hcp.md)
for the Azure flow.

This workaround requires privileged `oc debug node` access. It checks a new
container on each worker. If the hard `nofile` limit is below 1048576, it
raises the running CRI-O process's hard limit for **all new containers** on
that worker and preserves the soft limit. It verifies inheritance in another
container and attempts to restore the previous limit if verification fails.
It does not restart services, modify host files or change existing containers.
A CRI-O restart or worker replacement clears the change. Rerun the pipeline
to check replacement nodes. Existing failing containers need a new start to
inherit the limit.

### Self-managed OpenShift

On a fresh **self-managed OpenShift cluster**, run
[`configure_worker_nofile.sh`](../edge-integration-cell/configure_worker_nofile.sh)
before installing PostgreSQL, Redis and EIC. It checks the actual limits in a new
container on every worker and configures CRI-O only when a worker's limits fall
below `nofile=4096:1048576` (soft:hard). These are the
[Solace-recommended limits](https://docs.solace.com/Software-Broker/System-Scaling-Parameters.htm).

Requirements: Bash, `oc`, `jq`, standard `awk`/`base64` utilities, GNU `timeout`
(or `gtimeout`), and cluster-admin access. On macOS, install Homebrew `coreutils`
for GNU `timeout`. The script has no Python runtime dependency. Log in to the
target cluster first; it uses the current context and honors `KUBECONFIG`.
Run from the repository root:

```bash
# Optional: inspect workers and validate any proposed change with the API server.
bash edge-integration-cell/configure_worker_nofile.sh --dry-run

# Detect, configure if necessary, wait for the rollout, and verify the limits.
bash edge-integration-cell/configure_worker_nofile.sh
```

Inspection creates temporary `oc debug node` pods, including in dry-run mode.
When a change is needed, the script creates or updates
`96-worker-crio-limit-files`, managing
`/etc/crio/crio.conf.d/99-eic-nofile.conf`. It preserves other CRI-O ulimit entries
and higher existing `nofile` values. Changing the MachineConfig can drain and
reboot workers. See Red Hat's
[CRI-O ulimit guidance](https://access.redhat.com/solutions/6243491) for the target
OpenShift release.

The script waits for the requested rendered configuration, every worker to be
Ready and schedulable, and the pool to finish updating. It then checks fresh
container limits and the running CRI-O configuration on every worker. If the
limits are already sufficient, it verifies readiness and skips the change.
Successful execution ends with **`All done`**; PostgreSQL, Redis and EIC can then
be installed. No PDB changes are needed for this fresh-cluster preparation because
the database workloads have not been installed yet.

The default timeout is 30 minutes; use `--timeout 3600` for an hour. A timeout,
degraded or paused pool, conflicting configuration, or failed verification returns
a nonzero exit status without reporting success. An applied MachineConfig remains
in place if the script is interrupted or times out; resolve the reported issue
and rerun it.

`--pool <name>` selects a custom worker pool and its matching MachineConfig role
label. The script requires that label to select only the requested pool; it stops
if the default `worker` label also affects custom pools. Configure each pool with
an exclusive role label separately. Control-plane nodes, ARO/ROSA and hosted
control plane clusters require their own configuration procedures.

## Troubleshooting

### Common Issues
1. **Task timeouts**: Check individual task logs for specific failures
2. **Secret not found**: Verify all required secrets are created
3. **Azure authentication**: Check service principal permissions 
4. **Quay deployment fails**: Verify Azure storage account creation
5. **Pod status check fails**: Check if edgelm namespace exists

### PostgreSQL or Redis PDB blocks a node rollout

For the in-cluster services deployed by the HCP tasks, use
[`fix_pdb_for_node_rollout.sh`](../edge-integration-cell/fix_pdb_for_node_rollout.sh).
It defaults to PostgresCluster `edgedb` in `sap-eic-external-postgres` and
RedisEnterpriseCluster `rec` in `sap-eic-external-redis`. Use `oc` (or `kubectl`)
and `jq`, with `KUBECONFIG` pointing to the cluster running the database pods.
For HCP, this is the hosted cluster, not the management cluster.

**This removes disruption protection and can interrupt PostgreSQL and Redis,
including all replicas of an HA deployment. Changes remain in place after the
rollout; the script does not restore the original budgets.**

```bash
# Preview and validate against the installed APIs without changing resources.
bash edge-integration-cell/fix_pdb_for_node_rollout.sh --dry-run

# Apply once; no confirmation prompt or restore step.
bash edge-integration-cell/fix_pdb_for_node_rollout.sh

# If an operator resets the budgets, reapply during the rollout until Ctrl-C.
bash edge-integration-cell/fix_pdb_for_node_rollout.sh --watch 5
```

Use `--postgres-namespace`, `--postgres-cluster`, `--redis-namespace` and
`--redis-cluster` for custom deployments (for example, a Redis instance namespace).
For services deployed with `--instance eic01` and `--instance eic02`, run:

```bash
bash edge-integration-cell/fix_pdb_for_node_rollout.sh \
  --redis-namespace sap-eic-external-redis-eic01
bash edge-integration-cell/fix_pdb_for_node_rollout.sh \
  --redis-namespace sap-eic-external-redis-eic02
```

Both commands include the shared PostgresCluster `edgedb` in
`sap-eic-external-postgres`, which hosts databases `edgedb-eic01` and `edgedb-eic02`.
The second command skips PostgreSQL settings already applied by the first.
Each command also handles its selected Redis namespace. Add `--dry-run` to preview.

Only PDBs directly owned by these two custom resources are patched. The script
sets `minAvailable: 0` and removes `maxUnavailable` atomically, leaving selectors
and other PDB settings intact. Other PDBs shown in the status output are unchanged.

For Crunchy, it also sets `spec.instances[*].minAvailable` and, when present,
`spec.proxy.pgBouncer.minAvailable` to `0`. The operator then removes those PDBs;
this is the [documented Crunchy setting](https://access.crunchydata.com/documentation/postgres-operator/latest/architecture/high-availability).
The script checks that the installed CRD accepts these fields before changing the
PostgresCluster. Redis is patched directly, so its operator can revert the change.
Watch mode re-applies patches but cannot guarantee a window for eviction if an
operator immediately resets them. Stopping it leaves the latest settings in place.
GitOps or a later manifest apply can also overwrite changes; reflect the intended
PostgreSQL settings in your deployment source if GitOps manages the cluster.

```bash
oc get pdb -n sap-eic-external-postgres
oc get pdb -n sap-eic-external-redis
oc get nodes
# Self-managed OCP with a worker MachineConfigPool:
oc get mcp worker
```

Allow PDB status to catch up. A remaining PDB with healthy matching pods should
show positive `ALLOWED DISRUPTIONS`; a PDB removed by Crunchy no longer blocks
eviction. If draining still fails, inspect the particular PDB named in the drain
error and check for overlapping budgets, unavailable pods or an operator resetting
the policy. This script does not drain nodes, change CRI-O limits or verify the
Solace startup issue. See [Kubernetes PDB guidance](https://kubernetes.io/docs/tasks/run-application/configure-pdb/).

#### Redis pods remain Terminating after eviction

Check the specific instance without changing resources:

```bash
bash edge-integration-cell/fix_pdb_for_node_rollout.sh --status \
  --redis-namespace sap-eic-external-redis-eic01
bash edge-integration-cell/fix_pdb_for_node_rollout.sh --status \
  --redis-namespace sap-eic-external-redis-eic02
```

The script follows Redis pod ownership through its StatefulSet. It exits with
code `2` when a selected Redis pod has been terminating for at least five minutes
(or the termination duration cannot be determined). Apply, dry-run and watch modes
also stop before further patches in this situation. The five-minute threshold is
a diagnostic signal, not a deadline for killing a database process.

A drain can pass the PDB check and still wait for Redis to shut down. In a
single-node Redis cluster, the `preStop` hook can repeatedly fail to move shards
with `Cannot evict shards from node:1`. If the pod has
`terminationGracePeriodSeconds: 31536000`, Kubernetes can wait up to a year for
the shutdown hook. The pod's `deletionTimestamp` includes the remaining grace
period, so it may point into the next year. Zero `ALLOWED DISRUPTIONS` while the
only pod is terminating does not by itself prove the PDB is the current blocker.

```bash
oc exec -n sap-eic-external-redis-eic01 rec-0 -c redis-enterprise-node -- \
  tail -n 30 /var/opt/redislabs/log/prestop_exec_action.log
```

Check effective Redis database persistence and replication before stopping the
pod: a persistent volume does not enable database persistence. A single Redis
node with persistence disabled has no durable copy guaranteed to survive a
restart. PDB/status modes do not delete pods or shorten termination automatically.

After choosing a shutdown policy appropriate for the database, the supported REC
field `spec.redisEnterpriseTerminationGracePeriodSeconds` can bound the grace
period of future pods. It does not shorten an already-pending deletion, which
needs separate recovery. See the [Redis REC API](https://redis.io/docs/latest/operate/kubernetes/reference/api/redis_enterprise_cluster_api/)
and [Kubernetes container lifecycle hooks](https://kubernetes.io/docs/concepts/containers/container-lifecycle-hooks/).

#### Recover disposable single-node Redis after the rollout

For test clusters where Redis data can be discarded, this workflow can recover
single-node Redis. Expect downtime during worker maintenance.
Keep the REC persistent volume: it holds the cluster configuration needed for
recovery even when database persistence is disabled.

After the worker MachineConfigPool finishes updating, a replacement single-node
Redis pod can remain unready with `pod is not yet bootstrapped` and bootstrapper
logs saying `No pod has been labeled as master pod yet`. Use the explicit
disposable-data recovery mode:

```bash
# Inspect and validate the plan first; this makes no changes.
bash edge-integration-cell/fix_pdb_for_node_rollout.sh \
  --recover-disposable-redis --dry-run \
  --redis-namespace sap-eic-external-redis-eic01

# Recover each selected test instance. Databases in recovery restart EMPTY.
bash edge-integration-cell/fix_pdb_for_node_rollout.sh \
  --recover-disposable-redis \
  --redis-namespace sap-eic-external-redis-eic01
bash edge-integration-cell/fix_pdb_for_node_rollout.sh \
  --recover-disposable-redis \
  --redis-namespace sap-eic-external-redis-eic02
```

This mode requires Python 3 in addition to the normal CLI dependencies. It checks
that the `worker` MachineConfigPool is updated and healthy, the REC has exactly
one node and persistent storage, and the Redis pod is running on a ready,
schedulable worker. Use `--machine-config-pool NAME` for another worker pool and
`--recovery-timeout SECONDS` to change the default 600-second recovery timeout.

For the known lost-master bootstrap failure, it requests the operator's
`spec.clusterRecovery: true` procedure, waits for the REC to return to `Running`
and its pod to become Ready, then reads current database state from Redis. Each
database in `recovery` is restored with `rladmin recover db db:<id> only_configuration`.
This discards the data for those databases, including any saved database data.
Existing active databases are left alone; rerunning resumes an incomplete
recovery instead of resetting a healthy instance. The command preserves the
configuration restored by Redis, including endpoints and credentials. See
[Redis cluster recovery](https://redis.io/docs/latest/operate/kubernetes/re-clusters/cluster-recovery/)
and [database configuration recovery](https://redis.io/docs/latest/operate/rs/databases/recover/).

Recovery mode changes only the selected Redis cluster. It does not change
PostgreSQL or PDB settings, delete PVCs, drain nodes, or release a stuck shutdown
hook. If a pod is still terminating or the worker rollout is incomplete, resolve
that first using the diagnosis above. HA clusters and unrelated bootstrap failures
are rejected. Default PDB mode, `--status`, and `--watch` never initiate recovery.

For disposable test data, `replication: false` is also acceptable on a three-node
REC if database downtime and empty recovery are acceptable. Three REC nodes
provide cluster quorum; database `spec.replication: true` adds a replica shard
for availability of each database. It is not required just to restart empty.
Database persistence is another, separate choice. Our `--type ha` option currently
selects three REC nodes but uses the same database manifest, which does not enable
replication. See the [Redis database API](https://redis.io/docs/latest/operate/kubernetes/reference/api/redis_enterprise_database_api/).

Run the offline shutdown and recovery regression tests with:

```bash
python3 -B -m unittest discover \
  -s edge-integration-cell/tests -p 'test_*.py' -v
```

### Debugging Commands
```bash
# Get pipeline run details
tkn pipelinerun describe <pipelinerun-name>

# Get task run logs
tkn taskrun logs <taskrun-name>

# Check pipeline status
oc get pipelineruns

# Check approval tasks
oc get approvaltasks
```

## Infrastructure Configuration

### ARO (Azure - Bicep)

| Parameter | Description | Default |
|-----------|-------------|---------|
| `deployPostgres` | Deploy Azure Database for PostgreSQL | `true` |
| `deployRedis` | Deploy Azure Cache for Redis | `true` |
| `deployQuay` | Deploy Azure Storage Account for Quay | `true` |

```bash
make aro-destroy              # Complete destroy
make aro-resource-group-delete # Fast cleanup
make aro-delete-cluster       # Delete cluster only
```

### ROSA (AWS - Terraform/CloudFormation)

ROSA pipelines deploy AWS RDS PostgreSQL and ElastiCache Redis.

```bash
make rosa-destroy             # Complete destroy
make rosa-delete-cluster      # Delete cluster only
```

### ROKS (IBM Cloud - Terraform)

ROKS pipelines deploy a VPC cluster with IBM Cloud Databases for PostgreSQL and Redis, plus an IBM Cloud Container Registry namespace.

**One-time setup:**

1. **Resource group** `redhat-sap-edge-roks-ci` (exists). Every resource the pipeline creates is named `redhat-<cluster>-*` and, where the resource supports tags, tagged `owner:redhat`, `project:sap-edge`, `pr:<N>`, so IBM colleagues recognize them.

2. **Service ID** (e.g. `redhat-sap-edge-roks-ci`) with an API key and access:
   - **VPC Infrastructure Services** in the resource group
   - **Kubernetes Service** in the resource group, including **Administrator** platform role (to manage the region/resource-group infrastructure API key)
   - **Cloud Object Storage** in the resource group
   - **Databases for PostgreSQL** and **Databases for Redis** in the resource group
   - **Container Registry** in `eu-de`: **Manager** service role (create namespaces) and **Administrator** platform role (create namespace access policies)
   - **IAM Identity Service**: **Operator** role (create service IDs and API keys for the per-run ICR access)

3. **COS bucket** for Terraform state (one state per cluster under `roks/<clusterName>/terraform.tfstate`) with HMAC credentials. Keep the bucket private: the state holds the cluster admin certificate, registry API keys and database passwords.

4. **One credentials Secret** `roks-ci-credentials` in the pipeline namespace (pipeline param `roksCredentialsSecretName`), see [ROKS-specific secrets](#1-create-required-secrets) for the `oc create secret` command:
   - `IBMCLOUD_API_KEY`: the service ID's API key
   - `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`: the HMAC credentials of the state bucket
   - `POSTGRES_ADMIN_PASSWORD`: only read when `deployPostgres` is `"true"` (the key may be left out otherwise), meeting the IBM provider rule: 15–72 characters of letters, digits, `-`, `_`, with at least one lowercase letter, one uppercase letter and one digit, not starting with `-` or `_`, and no trailing newline (`--from-literal` adds none).

5. **Verify IBM Cloud Container Registry plan** in `eu-de` is not Lite (Lite = 500 MB storage, too small for EIC image mirroring):
   ```bash
   ibmcloud cr region-set eu-central
   ibmcloud cr plan
   # Upgrade to standard if needed: ibmcloud cr plan-upgrade standard
   ```

6. **SAP `httpbinipfilter` iFlow allowlist** (one-time addition): add the public egress IP of the pipeline cluster, which `enable-client-ip-preservation` prints, so endpoint tests can reach the iFlow. Before the first run, find it from the pipeline namespace with `oc run egress-ip --rm -i --restart=Never --image=registry.access.redhat.com/ubi9/ubi-minimal -- curl -4 -s https://ifconfig.me` (see [Client IP preservation](#roks-client-ip-preservation)). Keep the VPC range `10.0.0.0/16` out of the allowlist: with it, `test-httpbinipfilter` passes without proving that the client IP is preserved.

7. The existing `eic-auth-secret` (shared with other pipelines). No hub cluster is needed. Only if the credentials and registry Secrets should go to a hub cluster: a Secret in the pipeline namespace with the hub kubeconfig (key `kubeconfig`, `config` or `value`), passed as the optional pipeline param `hubKubeconfigSecretName` (default empty).

**What the pipeline produces for ELM** (the Secrets `eic-registry-roks-<cluster>` and `eic-credentials-roks-<cluster>` are in the pipeline namespace on the pipeline cluster, or on the hub cluster when `hubKubeconfigSecretName` is set; `roks-teardown` deletes them from the same place):

- Restricted kubeconfig Secret `edgelm-kubeconfig-generated-<cluster>` (pipeline namespace, pipeline cluster) for cluster registration
- IBM Cloud Container Registry Secret `eic-registry-roks-<cluster>`: keys `server` (`de.icr.io`), `namespace` (the cluster name), `username` (`iamapikey`) and `password` (API key of the run's ICR service ID). Terraform in `roks-deploy` creates the namespace and the service ID; `roks-registry-access` stores the Secret.
- Secret `eic-credentials-roks-<cluster>`: token kubeconfig, PostgreSQL/Redis connection data and `redis-password`
- PostgreSQL admin password: key `POSTGRES_ADMIN_PASSWORD` of your Secret `<roksCredentialsSecretName>` (default `roks-ci-credentials`; pipeline namespace, pipeline cluster)

<a id="roks-client-ip-preservation"></a>**Client IP preservation:** on ROKS VPC, the IBM Cloud Application Load Balancer (ALB) in front of `istio-ingressgateway` replaces the client IP with its own private address, so the EIC IP Filter policy would only see `10.0.x.x` addresses. After the ELM/EIC approval gate, `enable-client-ip-preservation` (task `roks-enable-client-ip-preservation`) always:

1. applies the EnvoyFilter `istio-gateways/ingressgateway-proxy-protocol`, which puts the PROXY protocol listener filter first on port 8443 of the ingress gateway (connections without the header are still accepted), and checks every ready gateway pod for it;
2. only then sets `service.kubernetes.io/ibm-load-balancer-cloud-provider-enable-features: proxy-protocol` on the Service, so the ALB passes the client IP in a PROXY protocol header;
3. confirms through the IBM Cloud VPC API (API key from `roksCredentialsSecretName`) that the ALB is `active` and sends PROXY protocol from every back-end pool (`proxy_protocol` `v1` or `v2`; the listeners' `accept_proxy_protocol` concerns headers from clients and stays `false`), and fails otherwise;
4. prints the public egress IP of the pipeline cluster for the `httpbinipfilter` allowlist.

The IBM Cloud Kubernetes Service updates the existing ALB in place (same hostname and addresses, about two minutes). Side effect: the status port 15021 no longer answers through the load balancer, because the ALB sends the header on every port; the ALB health checks use the health check node port and are not affected. The task is safe to rerun on the same cluster.

**Running:**

The example PipelineRun lives in `.tekton-examples/` and is not triggered automatically. Its `{{ pull_request_number }}`, `{{ repo_url }}` and `{{ revision }}` placeholders are filled in only by Pipelines-as-Code, so `oc create -f` on the file as it is fails. Either copy it into `.tekton/` on a pull request (Pipelines-as-Code renders and starts it), or replace the placeholders in a copy first (the Pipeline and the Tasks must then already exist in the namespace, see [Deploy Pipeline Resources](#2-deploy-pipeline-resources)):

```bash
sed -e 's/{{ pull_request_number }}/123/g' \
    -e 's|{{ repo_url }}|https://github.com/redhat-sap/sap-edge|g' \
    -e 's/{{ revision }}/<branch or commit>/g' \
    .tekton-examples/roks-ossm3-single-eic-validation-run.yaml | oc create -f -
tkn pipelinerun logs -f <pipelinerun-name>
```

Cluster name: `redhat-roks-eic-pr<N>` (starts with `redhat-`, at most 30 characters).

**Restricted-resources upload:** right after the run starts it creates the folders `restricted-resources/<clusterName>/elm/` and `restricted-resources/<clusterName>/edge-icell/` in the OBC bucket (earlier zips of both components are moved to `restricted-resources/<clusterName>/archive/`) and waits for the zips in two steps, `wait-elm-zip` and `wait-eic-zip` (tasks, not approvals). Upload the ELM zip to `elm/` first (new-format bundle with `apply-restricted-resources.sh`; the logs of `wait-elm-zip` and `wait-eic-zip` show the upload plan of `prepare-restricted-resources-prefix`: the folders, the console steps and the `aws s3 cp` command); once `apply-elm-resources` applies it, register the Edge Node with the generated restricted kubeconfig and deploy EIC, then upload the EIC zip to `edge-icell/`. The SAP bundles create all namespaces; the pipeline only adds the mesh labels and SCC annotations: to `edgelm` (plus the mesh control plane) after the ELM zip, before `elm init` starts the ELM pods, and to the EIC namespaces after the EIC zip (`prepare-namespaces-eic`, `configure-mesh-eic`). In ELM, confirm "downloaded and applied" for the ELM resources only after `generate-sa-based-kubeconfig`, and for the EIC resources only after `configure-mesh-eic`, so the pods start with their sidecars. Each task reads only its own component folder under `restricted-resources/<clusterName>/`, never zips directly under `restricted-resources/`. The folders are named after the cluster (unique per run), and each run needs fresh uploads (earlier zips are moved to the run's `archive/` folder; a zip with the same name replaces the archived copy).

#### Browser automation (optional)

With `sapBrowserMode` other than `disabled`, the run starts a Chromium browser in a task pod for the SAP ELM steps (Edge Node, zips, Embedded Cloud Connector, EIC deployment, and the Edge Node deletion at teardown). You reach it through a per-run Route protected by the OpenShift OAuth proxy: only users allowed to create `pods/portforward` in the pipeline namespace get in. The Route is named `sapb-<clusterName>`, and the router host `<route>-<namespace>.<apps domain>` needs a first label (route name + "-" + namespace) of at most 63 characters: with a cluster name of at most 30 characters that leaves room for namespaces of up to 27 characters. A Route the router does not admit ends the session as `failed` with the reason in the log. Default `disabled` (or an empty `sapBrowserImage`): the browser tasks are skipped and everything is done by hand as described above.

**One-time setup** (pipeline namespace):

1. Configure the [browser artifact list](../hack/sap-browser/PIPELINE.md#browser-configuration). Build and push the runner image as described in [`hack/sap-browser/PIPELINE.md`](../hack/sap-browser/PIPELINE.md#build-the-image-by-hand).
2. `oc -n <pipeline namespace> apply -f hack/sap-browser/roks-runner-rbac.yaml`: the ServiceAccount `roks-sap-browser-runner` (reads PipelineRuns/TaskRuns, creates and deletes its Route and Service, gets no Secrets namespace-wide) and the right of the `pipeline` ServiceAccount to create the per-run Role `roks-sap-browser-<cluster>`. That Role grants `get` on this run's three Secrets only, so the `pipeline` ServiceAccount must hold `get` on them itself. If the OAuth proxy logs 403 on `subjectaccessreviews`, bind `system:auth-delegator` to the runner (command in the file).
3. Download the Linux x86_64 `elm` CLI from the SAP Software Download Center and upload it (the binary, a `.zip` or a `.tar.gz`; not a `.SAR`) to `tools/elm/` in the OBC bucket. The browser takes the newest file there. Upload a new one when ELM needs a newer CLI.

Failures before the browser starts (a wrong or unreachable image, or no ServiceAccount because `roks-runner-rbac.yaml` was not applied) fail the browser task's pod and stop the run, unlike failures inside the browser. Try `sapBrowserMode: inspect` first; a rerun reuses the cluster.

**Enable it** in the run file: set `sapBrowserMode` to `inspect` or `auto`, uncomment `sapBrowserImage` (your image) and `sapElmUrl` (the direct ELM URL), and uncomment `taskRunSpecs` (the browser tasks must run as `roks-sap-browser-runner`; without them the browser stops at once with outcome `failed`). An empty `sapBrowserImage` skips the browser tasks, as `disabled` does. `sapBrowserSessionMinutes` (default 180, at most 240) limits each browser session including login, pipeline waits and the hand-over; `sapBrowserLoginMinutes` (default 30) limits the login. The browser does not support a hub cluster: with `hubKubeconfigSecretName` set it stops at once (outcome `skipped-hub`).

**What you do:**

1. After `registry-access`, open the `sap-browser-deploy` log (`tkn pipelinerun logs -f <pipelinerun> -t sap-browser-deploy`) and open the Route link it prints.
2. Log in to OpenShift, then log in to SAP in the browser shown. Playwright continues in that session.
3. After approving `approval-teardown`, do the same with the `sap-browser-teardown` log: a second login, then the Edge Node is deleted. `teardown-roks` runs after it whatever its outcome.

The approvals stay as they are; iFlows are still deployed by hand.

**Outcomes** (result `outcome` of each browser task, e.g. `tkn taskrun describe <taskrun>`): `deployed`, `edge-node-deleted` or `nothing-to-delete` (done); `inspection-finished` (inspect mode); `handed-over` (the automation stopped and you finished by hand); `failed` (setup, login or session failure); `skipped-hub`. The browser step always exits 0, so check the outcome rather than the task status (only pod-level failures, see the one-time setup, fail the task).

**Manual fallback:** whatever happens in the browser, the run continues. On a hand-over the browser stays open with the reason in the log: finish the steps there or in your own browser, then close Chromium or run the `oc exec ... -c step-browser -- node /opt/sap-browser/control.mjs finish` command from the log. Without the browser (`failed`), do the steps by hand: upload the zips to `elm/` and `edge-icell/` (`wait-elm-zip` and `wait-eic-zip` wait for them either way), and at teardown delete the Edge Node in ELM yourself.

**`auto` is not complete yet:** the ELM screens are not mapped, so `auto` hands over to you right after the login. Use `inspect` to record them: after the login Playwright Inspector opens in the browser; record the walkthrough (Add Edge Node, Prerequisites with the ELM zip, Embedded Cloud Connector, Configuration and EIC deployment, the EIC zip, and at teardown the Edge Node deletion), copy the generated code, then resume Inspector. Recordings can contain entered credentials; keep them private. In `inspect` mode nothing is uploaded: files downloaded in the task's browser stay in the pod, so download the zips again in your own browser and upload them to the folders.

**Failed or rejected runs** leave the cluster for debugging (billable): `teardown-roks` is a `finally` task that runs only after `approval-teardown` is approved (then also when `sap-browser-teardown` failed). Clean up with:

```bash
make roks-destroy CLUSTER=redhat-roks-eic-pr123
```

Requires `ibmcloud` CLI (logged in), `container-service` and `vpc-infrastructure` plugins, `jq`, and the same Secrets/env vars as the pipeline.

**Do not push to the PR while `deploy-roks` or `teardown-roks` runs.** The example run sets `cancel-in-progress: "false"` because cancelling kills `terraform apply` (60–90 minutes) or `terraform destroy` (up to 2 hours) mid-way, which can leave a billable cluster that the state does not record and a stale state lock. A push starts a second run instead, which fails on the state lock without changing anything.

**Recovery hints:**

- **Stale state lock**: `Error acquiring the state lock`. Ensure no other run is using the state, then:
  ```bash
  make roks-init CLUSTER=redhat-roks-eic-pr123
  terraform -chdir=roks/terraform force-unlock <lock ID from error>
  ```

- **Cluster created by IBM Cloud but missing from the state** (a run stopped during apply; `ibmcloud ks cluster get --cluster <name>` finds it, `terraform -chdir=roks/terraform state list` has no `ibm_container_vpc_cluster.cluster`): import it, then destroy:
  ```bash
  ibmcloud ks cluster get --cluster redhat-roks-eic-pr123   # note the cluster ID
  make roks-init CLUSTER=redhat-roks-eic-pr123
  terraform -chdir=roks/terraform import -var cluster_name=redhat-roks-eic-pr123 ibm_container_vpc_cluster.cluster <cluster ID>
  make roks-destroy CLUSTER=redhat-roks-eic-pr123
  ```
  Or delete it with `ibmcloud ks cluster rm --cluster redhat-roks-eic-pr123 --force-delete-storage`, wait until `ibmcloud ks cluster get` no longer finds it, then run `make roks-destroy CLUSTER=redhat-roks-eic-pr123` for the rest of the state.

- **Cluster deleted outside Terraform** (provider 2.8.0 fails on 404):
  ```bash
  make roks-init CLUSTER=redhat-roks-eic-pr123
  terraform -chdir=roks/terraform state rm ibm_container_vpc_cluster.cluster
  make roks-destroy CLUSTER=redhat-roks-eic-pr123
  ```

See `roks/terraform/README.md` for details.
