<!--
SPDX-FileCopyrightText: 2026 SAP edge team
SPDX-License-Identifier: Apache-2.0
cspell:words Containerfile portforward
-->

# SAP browser automation in the pipelines

`hcp-ossm3-single-eic-validation-pipeline` (one Edge Node with one EIC on HCP KubeVirt) and
`hcp-ossm3-mixed-edge-node-validation-pipeline` (`platform: hcp-mixed`, two Edge Nodes
`<cluster>-1` / `<cluster>-2` in `edgelm-1` / `edgelm-2` with three EIC cells across them) can
drive the SAP Edge Lifecycle Management (ELM) and Integration Suite steps with
Playwright. Chromium runs on a virtual display in a task pod. You reach it
through a per-run Route behind the OpenShift OAuth proxy, log in to OpenShift and
then to SAP in the browser shown, and Playwright continues in that session. When
`sapBrowserAutoApprove` is `"true"` (default in the single-EIC HCP pipeline),
the session also auto-approves the first three ApprovalTasks once their
automated part finishes; `approval-teardown` always stays manual.

## Browser configuration

For HCP KubeVirt, ARO, ARO HCP, ROSA and ROKS, create a `sap-browser-config`
ConfigMap in each pipeline namespace **before updating the browser Tasks**.
The examples below are fictional. Store your version outside Git, for example
in `.sap-browser/sap-browser-config.yaml`.

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: sap-browser-config
data:
  repository: quay.example.com/example-team/sap-browser
  artifacts: |
    [
      {"pkg":"ExampleApis","artifact":"filterApi"},
      {"pkg":"ExampleApis","artifact":"sampleApi"},
      {"pkg":"ExampleFlows","artifact":"sampleFlow"},
      {"pkg":"ExampleData","artifact":"dataFlow"}
    ]
```

```bash
oc -n "$PIPELINE_NAMESPACE" apply -f .sap-browser/sap-browser-config.yaml
```

- Set `artifacts` to the ordered JSON list of the package IDs and artifact
  names that serve the endpoint tests. Use unique artifact names. Each identifier
  starts with a letter, digit or underscore and can also contain dots and hyphens.
  During automatic deployment the browser reads `SAP_BROWSER_ARTIFACTS` from this
  key and uses the same list for deployment and status checks. Missing or invalid
  configuration triggers manual handover before the browser changes SAP resources.
  Inspect mode and standalone teardown do not need this key.
- Set `repository` to the runner image repository without a tag for automatic
  builds. The image Task's explicit `repository` parameter takes precedence.
  A supplied `sapBrowserImage` bypasses the build entirely. Without a repository
  or a prebuilt image, the build Task leaves the browser on the manual path.
- Keep credentials in the existing Secrets. The ConfigMap is readable by
  namespace users with access to ConfigMaps. Image and artifact names can
  appear in task logs. Keep logs and browser captures private.

For migration, copy the existing runner repository and the ordered `pkg` and
`artifact` pairs from your previous deployment into these keys. Update
`sap-browser-image` and the applicable `hcp-sap-browser` or `roks-sap-browser`
Task together with the checkout. Rebuild any pinned images containing old
tenant-specific files. Start a new PipelineRun to read the updated configuration.

## Slack reminders for SAP browser sessions

The Pipeline parameter defaults to **off**. The ARO HCP and ROSA single-EIC
examples explicitly enable reminders. Even with
`slack-webhook` present, only the exact string `"true"` enables them. For a single
run, set the following entry in the PipelineRun's `spec.params`.

```yaml
- name: sapBrowserSlackNotify
  value: "true"
```

First check the destination of `slack-webhook` (key `webhook-url`) in the
PipelineRun namespace. A copy of the scanner webhook posts to the same channel.
For private reminders, use a dedicated private channel webhook in the pipeline
namespace. An @mention still sends the message to the whole channel.
Use a Slack incoming webhook for a channel whose members
may see cluster names, PR numbers, PipelineRun names and the internal noVNC link.
If you share a webhook, update both copies when rotating it. Keep the URL out of Git and PipelineRun params.

To mention one person, optionally set `slackMemberId` in `sap-browser-config` to
their Slack member ID. This setting applies to runs with reminders enabled.

```bash
oc -n "$PIPELINE_NAMESPACE" patch configmap sap-browser-config --type merge \
  -p '{"data":{"slackMemberId":"U12345678"}}'
```

Start a new run with the updated Task and browser code. The initial notification
arrives after the Route is admitted and Chromium opens the SAP page. Open noVNC
and sign in through OpenShift OAuth. Later prompts cover SAP session expiry,
manual handover and the pending teardown approval. Failures such as a browser
launch error send a notice without a browser link. Teardown stays manual.

For ARO HCP, ARO Classic and ROSA single-EIC runs with `skipEicValidation: "true"`,
the browser never starts. With Slack enabled, [notify-cluster-teardown](../../.tekton/tasks/notify-cluster-teardown-task.yaml)
runs alongside `approval-teardown` and checks the PipelineRun UID and CustomRun
owner. It waits up to two minutes for a pending status, sends one reminder and exits.
Skipped, cancelled, approved and rejected gates produce no message. The reminder
does not approve deletion. Review existing workloads and Edge Nodes before approving.

Install the updated Pipeline and Task together and keep both `taskRunSpecs` from
the example. The reminder uses the existing runner to read the two resources.
No browser image build, SAP login or noVNC link is involved in cluster-only runs.

Without the Secret, notifications are disabled. Delivery failures only log a
warning. If you receive no message, check `sap-browser-session` for the Route and
verify the Secret key and outbound HTTPS access to `hooks.slack.com`.

## SAP runtime names

Tekton passes `pr-<number>` as `deploymentNamePrefix`. The browser derives the
ELM deployment name from the platform so parallel runs in one Integration Suite
tenant can select distinct runtimes. The runtime location ID is the deployment
name without hyphens. Cluster names, Edge Nodes and Kubernetes namespaces stay
unchanged.

| Single-EIC pipeline | ELM deployment for PR 177 |
|---|---|
| ARO with hosted control planes | `aro-pr177-eic` |
| ARO Classic | `aro-classic-pr177-eic` |
| ROSA | `rosa-pr177-eic` |
| HCP | `pr-177-eic` |

Services and gateways use the deployment name with `-services` and `-gateways`.
On ARO and ROSA, the browser hands over if the old `pr-<number>-eic` deployment
or either dependency remains on the target Edge Node. Resolve the old deployment
in ELM before rerunning. The browser does not rename or delete it automatically.
Bundle reuse requires a ZIP matching the new deployment name and installed version.

## ROSA and standard ARO

The [ROSA example](../../.tekton-examples/rosa-ossm3-single-eic-validation-run.yaml)
and [ARO Classic example](../../.tekton-examples/aro-classic-ossm3-single-eic-validation-run.yaml)
enable `sapBrowserMode: "auto"`. Both pipeline definitions default to
`disabled` for existing manual runs. The [ARO HCP example](../../.tekton-examples/aro-ossm3-single-eic-validation-run.yaml)
and ROSA example set both skip flags to `"true"`. Set both to `"false"` to run
the full validation. On ROSA, set `platformUpgradeMode` to `"disabled"` first
unless you intend to request an upgrade to 5.0. ARO HCP uses a run-specific
restricted Secret and temporary admin credentials.
See [ARO HCP setup and upgrades](../../bicep/aro-hcp.md#sap-browser-and-platform-upgrades).

1. Install the updated pipeline and task definitions in the pipeline namespace.
   Apply `hack/sap-browser/hcp-runner-rbac.yaml` and configure `sap-elm-url`
   (key `url`) or pass `sapElmUrl`. Keep the example's `taskRunSpecs` for
   the browser session and the cluster-only reminder.
2. Keep `deployPostgres`, `deployRedis` and `deployQuay` set to `"false"`.
   ELM uses **Internal** for both database and datastore and leaves their
   storage classes blank. **Replicate Container Images** stays off. No target
   Quay robot, database credentials or TLS files are needed by the browser.
   The browser pod itself needs a runner image. Provide `sapBrowserImage` to
   use a prebuilt image or use the existing CI build on eic's Quay described
   in [One-time setup](#one-time-setup).
3. ROSA uses the AWS load balancer provider and turns off **Enable Shared File
   System**. ARO uses Azure and defaults to `sapSharedFsStorageClass: "azurefile-csi"`.
   Set that parameter to your shared storage class or `""` to disable it.
   The Tekton workspace PVC is independent of these EIC settings.
4. Open the Route in the `sap-browser-session` log and sign in to OpenShift and
   SAP. The browser registers the Edge Node, exchanges the ELM and EIC bundles
   through the existing bucket, deploys EIC and the test iFlows, and handles
   any [configured upgrade](#eic-version-selection). With `sapBrowserAutoApprove`
   enabled it can approve deployment and Round 2. Teardown always needs human
   approval. After approval, the cluster teardown waits for the browser to
   [validate shared storage and confirm ELM cleanup](#automatic-teardown).

The optional [platform upgrade round](../../.tekton/README.md#optional-platform-upgrade-and-endpoint-tests)
runs after baseline tests and before the browser can start an EIC upgrade.
It leaves the existing approval names unchanged.

`sap-browser-cluster-access` reads the ingress domain and Edge Node ID from
the target cluster. The per-run Role grants `get` only on the generated
`edgelm-kubeconfig-generated-<cluster>` Secret in the pipeline namespace.
The browser workspace exposes only `hack/sap-browser`. A final task removes the
Role and binding. Both have a PipelineRun owner reference for garbage collection.
On ARO HCP, ARO Classic and ROSA, `skipEicValidation: "true"` checks only
the cluster and workers before manual teardown approval. No browser session,
SAP login, ELM or EIC ZIP upload, or automatic SAP cleanup runs in this mode.

## HCP workflow

**ROKS:** `roks-ossm3-single-eic-validation-pipeline` has its own browser tasks with the same
image; see
[Browser automation (optional)](../../.tekton/README.md#browser-automation-optional)
in `.tekton/README.md`. The rest of this page describes the HCP pipeline.

```text
fetch-repository -> sap-browser-image (runner image; empty when disabled)
wait-cluster-ready -> sap-browser-access (per-run Secret access, proxy check, Edge Node ID)
  -> sap-browser-session (one login): deploy part -> <s3Prefix>.browser/deploy-outcome.json
       -> wait-sap-browser-deploy -> approval-elm-eic-iflow-deployed -> endpoint tests
       -> (optional upgrade during approval-second-test-round) -> approval-teardown
       -> teardown part (same browser session) -> teardown-hosted-cluster (also deletes per-run Role)
```

The pipeline's own tasks do not wait for the session: `wait-elm-zip` and
`wait-eic-zip` wait for the zips whoever uploads them, and `sap-browser-session`
waits for the pipeline (restricted kubeconfig, credentials, mesh) before each
step that needs it. `wait-sap-browser-deploy` runs in parallel and waits for the
session's deploy marker `<s3Prefix>.browser/deploy-outcome.json` (matching the
run UID) or for `sap-browser-session` to finish before opening
`approval-elm-eic-iflow-deployed`.

## Modes

`sapBrowserMode` in the run file:

- `disabled` (default): the browser tasks are skipped, `sap-browser-image` and
  `sap-browser-access` do nothing, and everything is done by hand.
- `inspect`: log in, then Playwright Inspector opens in the browser to record
  screens. Nothing is uploaded or changed in SAP. Recordings can contain entered
  credentials; keep them private.
- `auto` runs Playwright. Deploy and upgrade can hand over to you in the
  browser. Unconfirmed automatic cleanup blocks cluster destruction.

## Phases

The task `hcp-sap-browser` supports single-phase runs (`deploy`, `upgrade`,
`teardown`) and the chained `run` phase used by
`hcp-ossm3-single-eic-validation-pipeline` (`sap-browser-session`):

- `run` (`sap-browser-session`, starts after `sap-browser-access`, so you log in
  once while the cluster is set up): chains the deploy part, optional upgrade
  part (when `sapEicUpgradeVersion` is set, or when `sapEicInstallVersion` uses
  `<major>.<minor>` / `auto`), and teardown part (when `approval-teardown` is
  approved and `skipTeardown` is `"false"`) in a single browser session with no
  second login.
- `deploy` (and the deploy part of `run`): add the Edge Node `<hostedClusterName>` with
  restricted access and the registry of the Secret `<hubClusterName>-quay-robot`
  and record it as created by this run, put the ELM zip into `elm/` (or, when
  rerunning against an already-initialized Edge Node created by this run, reuse
  the archived ELM zip from `<s3Prefix>archive/`), wait for the restricted
  kubeconfig, set up the Embedded Cloud Connector (skipped when already
  initialized), deploy EIC
  (deployment `pr-<number>-eic`, version from `sapEicInstallVersion` — exact
  `X.Y.Z`, automatic 2nd-highest release for `X.Y` / `auto`, or ELM's
  preselected version when empty), put the EIC zip into `edge-icell/`, wait for
  `configure-mesh-eic`, resume the deployment, wait until it is successful, then
  deploy the keystore and the test iFlows in Integration Suite and wait until
  they are started. In `run`, writes `<s3Prefix>.browser/deploy-outcome.json`
  when finished (`deployed` or `handed-over`).
- `upgrade` (and the upgrade part of `run` when `sapEicUpgradeVersion` is set,
  or automatically paired from `sapEicInstallVersion: "<major>.<minor>"` /
  `"auto"`): waits for `approval-second-test-round` to open (after Round 1
  tests), navigates back to ELM, upgrades EIC to the resolved target version
  (or highest matching `X.Y.Z` release when `sapEicUpgradeVersion` is `X.Y` /
  `auto`), uploads the new EIC zip, and waits for `watch-eic-upgrade-resources`
  to write `.applied/<zip>` before resuming. Skipped immediately without waiting
  when both `sapEicUpgradeVersion` is empty and `sapEicInstallVersion` is empty
  or an exact `X.Y.Z` version.
- `teardown` runs [automatic teardown](#automatic-teardown). In the chained
  session it requires manual approval of `approval-teardown`. Setting
  `skipTeardown: "true"` on HCP keeps the cluster and its ELM entries.

## Automatic teardown

1. After approval, the browser checks the Edge Node name and ELM ID against
   the run's ownership record. An already absent node returns `nothing-to-delete`.
2. With a shared file system, the browser opens **Operate → Diagnostics**
   for the exact EIC and creates a uniquely named **Message Processing Log
   (MPL)** task. It enables **Create and collect Message Processing Log**,
   **Access Message Processing Log** and **Database Logging**. It monitors the
   running task for `sapMplDiagnosticSeconds` (default `"5"`, range 1–600,
   use `"300"` for five minutes), clicks **Stop** and waits for `Completed`
   or `Stopped`. No diagnostic logs are downloaded. The task remains in SAP.
   HCP uses shared storage. ARO and ARO HCP skip this check when
   `sapSharedFsStorageClass` is empty. ROSA always skips it.
3. The browser rechecks ownership, deletes the EIC deployment, waits for its
   row to disappear and uses **Remove** on the Edge Node. It confirms the
   node name and verifies absence in **All Edge Nodes** before returning
   `edge-node-deleted`.

A diagnostic error, early stop, unknown state, timeout or unconfirmed removal
blocks cluster teardown. Check the browser log for the task name, inspect
the task in SAP and stop it manually if still active. Verify ELM and cluster
state before manual cleanup. A missing browser image also skips cluster
destruction in auto mode. Retained clusters can incur charges.

This pipeline uses no proxy: the hub's `<hubClusterName>-proxy-config` Secret
(it exists on `eic` for the proxy test runs) is not consulted. A pipeline with
a proxy variant passes `proxySecretName` to `hcp-sap-browser-access`; such a
proxy run hands over at "Add Edge Node": add it by hand with the proxy settings.

## One-time setup

In the pipeline namespace (`sap-elm-eic-validation` on `eic`):

1. **Runner image.** `sap-browser-image` builds `hack/sap-browser/Containerfile`
   and pushes it to the [configured repository](#browser-configuration)
   (tag `sap-browser-<content hash>`) when that tag is missing, then checks that
   the cluster nodes can pull it (see
   [SAP browser runner image](../../.tekton/README.md#sap-browser-runner-image)).
   Before the first run, the configured runner repository must exist and
   be public on eic's Quay (pulls need no pull secret), and the robot account of
   the Secret `eic-quay-robot` needs Write on it (its Creator role does not cover
   a repository someone else created). The nodes must trust the Quay CA. If
   the image cannot be provided (tag check, build, push or pull check fails),
   the task logs why and leaves its result empty. The pipeline skips the
   browser session and retains the cluster in auto mode. To use a prebuilt
   image, set `sapBrowserImage`.
2. **The two Quay Secrets `<hub>-quay-robot`**, one per hub: `eli-quay-robot`
   and `eic-quay-robot`, with the keys `registry` (the "Local Container Registry
   URL" for "Add Edge Node", for example
   `quay.hub.example.com/example-team/examples`), `username`,
   `password` (a robot account with write access to that repository) and
   `ca.crt` (the CA of that Quay's certificate). The deploy session uses the
   Secret of the run's `hubClusterName`, so the hosted cluster pulls the EIC
   images from its own hub. `eic-quay-robot` also pushes the runner image
   (`username`, `password`, `ca.crt`). How to create the robot accounts, the
   runner repository and the Secrets: [Quay setup](#quay-setup).
3. **RBAC:** `oc -n sap-elm-eic-validation apply -f hack/sap-browser/hcp-runner-rbac.yaml`.
   It creates the ServiceAccount `hcp-sap-browser-runner` (gets PipelineRuns,
   TaskRuns, and `customruns` in `tekton.dev` to read ApprovalTask state,
   gets/patches `approvaltasks` in `openshift-pipelines.org` for auto-approval of
   the first three gates, creates and deletes its Route and Service, gets no
   Secrets namespace-wide) and lets
   the `pipeline` ServiceAccount manage Roles and RoleBindings. **Re-apply this
   file** in existing namespaces after upgrading to single-session mode or
   enabling `sapBrowserAutoApprove` so the runner gets `customruns` `get` and
   `approvaltasks` `get, patch`. `sap-browser-access` creates the per-run Role
   and RoleBinding `hcp-sap-browser-<hostedClusterName>`, which grant the runner
   `get` on this run's Secrets only: `edgelm-kubeconfig-generated-<cluster>`,
   `eic-credentials-hcp-<cluster>` and `<hubClusterName>-quay-robot`. Kubernetes
   lets the `pipeline` ServiceAccount grant only what it holds, so it needs `get`
   on these Secrets itself. `teardown-hosted-cluster` deletes the Role and
   RoleBinding. If the OAuth proxy logs 403 on `subjectaccessreviews`, bind
   `system:auth-delegator` to the runner (command in the file).
4. **ELM URL:** the Secret `sap-elm-url` (key `url`, the direct ELM URL
   `https://<tenant>/comsapclmedgelm.comsapclmedgelm/index.html`) keeps the
   tenant out of the repository; `sapElmUrl` in the run file overrides it:

   ```bash
   oc -n sap-elm-eic-validation create secret generic sap-elm-url \
     --from-literal=url="https://<tenant>/comsapclmedgelm.comsapclmedgelm/index.html"
   ```

5. **elm CLI** (optional): the deploy session takes the newest file under
   `tools/elm/` in the OBC bucket (the Linux x86_64 binary, a `.zip` or a
   `.tar.gz`). Without one it downloads the CLI from the SAP Software Download
   Center in the browser and stores it there for later runs.

### Quay setup

Each hub (`eli`, `eic`) has its own Quay. Do steps 1, 3 and 4 for each hub; the
Secrets always go into the pipeline namespace on `eic`, where the pipeline runs.

1. **Robot account.** In the hub's Quay organization (`example-team`): Robot
   accounts → Create robot account, for example `example-robot`, and add it
   to a team with the **Creator** role (or to `owners`). ELM's image replication
   pushes into a new repository per Edge Node below the registry path
   (`examples/<edge node ID>/…`), so Write on existing repositories is not
   enough: the robot must be able to create repositories. Copy its username
   (`example-team+example-robot`) and token (gear menu → View credentials).
2. **Runner repository** (`eic` only). Create the repository
   `example-team/sap-browser`, set it to Public, and give the `eic` robot Write
   on it (repository Settings → User and robot permissions): the Creator role
   only covers repositories the robot created itself.
3. **CA of the hub's Quay**, with `oc` logged in to that hub:

   ```bash
   HUB=eli   # or eic
   oc get configmap -n openshift-config-managed default-ingress-cert \
     -o jsonpath='{.data.ca-bundle\.crt}' > /tmp/$HUB-ca.crt
   curl -fsS --cacert /tmp/$HUB-ca.crt https://<hub Quay host>/health/instance && echo "CA ok"
   ```

   If the check fails, the Quay route uses a certificate from another CA;
   export that CA instead.
4. **Secret `<hub>-quay-robot`**, with `oc` logged in to `eic`. The token is
   read without echo and passed as a file, so it ends up neither in the shell
   history nor in the process list (zsh syntax; in bash use
   `read -r -p 'Robot username: ' QUAY_USER` and
   `read -r -s -p 'Robot token: ' QUAY_TOKEN`):

   ```zsh
   HUB=eli
   REGISTRY=quay.hub.example.com/example-team/examples   # "Local Container Registry URL"
   read "QUAY_USER?Robot username ($HUB): "
   read -s "QUAY_TOKEN?Robot token ($HUB): "; echo
   oc -n sap-elm-eic-validation create secret generic $HUB-quay-robot \
     --from-literal=registry="$REGISTRY" \
     --from-literal=username="$QUAY_USER" \
     --from-file=password=<(printf %s "$QUAY_TOKEN") \
     --from-file=ca.crt=/tmp/$HUB-ca.crt
   unset QUAY_TOKEN
   # check the keys without printing values
   oc -n sap-elm-eic-validation get secret $HUB-quay-robot -o jsonpath='{.data}' | jq 'map_values(length)'
   ```

   Repeat with `HUB=eic` and `eic`'s registry path
   (`quay.example.com/example-team/examples`).
5. **Node trust** (`eic`). The runner pods pull the image from `eic`'s Quay. If
   `eic`'s nodes do not trust that CA yet, add it to the cluster's image
   configuration once (`image.config.openshift.io/cluster`,
   `additionalTrustedCA`); `sap-browser-image` reports a pull that fails on the
   certificate.

### Build the image by hand

For `sapBrowserImage` (and for ROKS), from the repository root:

```bash
podman build --platform linux/amd64 -f hack/sap-browser/Containerfile -t "$SAP_BROWSER_IMAGE" .
podman push "$SAP_BROWSER_IMAGE"
```

Use a new tag after each rebuild. The build needs Docker Hub (the `node` base
image), npm, Debian packages and the Playwright browser download; the running
task installs nothing. The helper code comes from the run's checkout
(`hack/sap-browser`), only its dependencies from the image.

Failures before the browser starts (a `sapBrowserImage` that cannot be pulled,
or no ServiceAccount because `hcp-runner-rbac.yaml` was not applied) fail the
task's pod and stop the run. A pod-level
failure of `sap-browser-session` also blocks `teardown-hosted-cluster`: delete
the hosted cluster by hand then.

## Enable it in the run file

In `.tekton-examples/hcp-ossm3-single-eic-validation-run.yaml` (copied to `.tekton/` on a
pull request):

- set `sapBrowserMode` to `inspect` or `auto`;
- set `sapElmUrl` to the direct ELM URL
  (`https://<tenant>/comsapclmedgelm.comsapclmedgelm/index.html`);
- uncomment `taskRunSpecs`: `sap-browser-session` runs as
  `hcp-sap-browser-runner` (without it the session stops at once with outcome
  `failed`). `sap-browser-image` (buildah needs its SCC) and
  `wait-sap-browser-deploy` keep the default `pipeline` ServiceAccount.

Optional parameters: `sapBrowserHA` (register the Edge Node as highly
available), `sapEicInstallVersion` and `sapEicUpgradeVersion` (exact `X.Y.Z`,
`<major>.<minor>`, or `auto`; a missing or unresolvable version hands over,
naming it), `sapEicSolution` (default `Edge Integration Cell (dev)`),
`sapEicKeyAlias` (default `slv-ic`), `sapBrowserSessionMinutes` (default empty =
no extra cap, inherits the PipelineRun task timeout so multi-day approval gates
stay covered; or set 1-20160 as an explicit upper bound),
`sapBrowserKeepAliveMinutes` (default 10, 1-1440; interval for the background
ELM keep-alive tab while idle) and `sapBrowserLoginMinutes` (default empty = no
extra bound, waits until login finishes, Chromium closes, or the run stops; or
set a positive integer minute limit). The deployment names need the pull request
number (`pr-<number>-eic`), which Pipelines as Code fills in.

### EIC version selection

| `sapEicInstallVersion` | `sapEicUpgradeVersion` | Behavior |
|---|---|---|
| `""` (default) | `""` (default) | Install the version ELM preselects; skip the Round 2 upgrade. |
| `"8.49.18"` (exact `X.Y.Z`) | `""` or `"8.49.19"` | Install the exact version; upgrade in Round 2 only when `sapEicUpgradeVersion` is set. |
| `"8.49"` (`X.Y`) or `"auto"` | `""` | From ELM's offered release versions (`X.Y.Z`; suffixed builds like `-latest-...` are ignored), install the **2nd-highest** matching release and automatically upgrade to the **highest** in Round 2. |
| any | `"8.49"` (`X.Y`) or `"auto"` | Round 2 upgrade picks the **highest** matching `X.Y.Z` release offered in ELM's upgrade list. |

If `<major>.<minor>` or `auto` matches fewer than two release versions during
install, `sap-browser-session` stops and hands over. During Round 2 upgrade,
if the EIC deployment is already at or above the target version, if ELM offers no
enabled `Upgrade` operation, or if `<major>.<minor>` / `auto` finds no newer
matching release, `upgradeEic` skips cleanly and reports `nothing-to-upgrade`
without handing over.

With `sapBrowserAutoApprove` `"true"` (default), after `deploy` finishes as
`deployed`, after `upgrade` finishes as `upgraded` or `nothing-to-upgrade` (or
when no upgrade was requested), and when `approval-route-test-round` opens, the
runner patches its entry on those three ApprovalTasks to `approve` (falling back
to manual approval on any handover or patch error). `approval-teardown` is never
auto-approved.

## Use it

1. Once `wait-cluster-ready` is done, open the `sap-browser-session` log
   (`tkn pipelinerun logs -f <pipelinerun> -t sap-browser-session`) and open the
   Route link it prints (Route `sapb-<hostedClusterName>`).
2. Log in to OpenShift (only users allowed to create `pods/portforward` in the
   pipeline namespace get in), then log in to SAP in the browser shown. This is
   the only login needed for the whole run.
3. While idle between parts (waiting for pipeline tasks or approval gates), a
   separate browser tab checks the ELM URL every `sapBrowserKeepAliveMinutes`
   without reloading your tab and logs an hourly heartbeat. If SAP still ends
   the session (for example after ~1 day), the log prints
   `SAP ended the session: log in to SAP again in the browser shown.` and waits
   without the `sapBrowserLoginMinutes` limit until you log in again or the run
   stops.
4. `wait-sap-browser-deploy` waits for the deploy marker from `sap-browser-session`
   before opening `approval-elm-eic-iflow-deployed`. Approve it once the deploy
   part finishes and the runtime is healthy.
5. If `sapEicUpgradeVersion` is set (or `sapEicInstallVersion` is `<major>.<minor>`
   or `auto`), wait until `sap-browser-session`'s upgrade part finishes before
   approving `approval-second-test-round` (otherwise `watch-eic-upgrade-resources`
   exits before the upgrade zip is applied).
6. Approve `approval-teardown` when tests are done. The browser runs
   [automatic teardown](#automatic-teardown) before cluster destruction.

**Outcomes** (results `outcome`, `deployOutcome`, `upgradeOutcome`,
`teardownOutcome`, e.g. `tkn taskrun describe <taskrun>`):
`deployed`, `upgraded`, `nothing-to-upgrade`, `edge-node-deleted` or
`nothing-to-delete` (done); `inspection-finished` (inspect mode); `handed-over`
(the automation stopped and you finished by hand); `not-run` (part skipped or
not reached); `failed` (setup, login, closed Chromium or session failure). A
chained auto session that requires cleanup fails the Task unless
`teardownOutcome` is `edge-node-deleted` or `nothing-to-delete`.

**Manual fallback during deployment or upgrade**

On a hand-over the browser stays open with the reason in the log. Finish the part
there or in your own browser, then run the
`oc exec ... -c step-browser -- node /opt/sap-browser/control.mjs finish`
command from the log so the session continues to the next part (closing Chromium
ends the session, writes the deploy marker if needed, and leaves the remaining
parts to you). With the browser disabled, do the steps by hand.
Upload the zips to `elm/` and `edge-icell/` (`wait-elm-zip` and `wait-eic-zip`
wait for them either way) and, before approving the teardown, delete the EIC
deployment and the Edge Node in ELM.

## Security

The browser profile, downloads, credentials and the files it uploads live in
memory-backed pod storage (`emptyDir` with `medium: Memory`) for the life of
the session (until teardown completes in single-session mode) and are removed
when the pod exits. Logs show no Playwright messages (they can contain entered
values), only the automation's own messages. The runner reads only this run's
Secrets, and from `eic-credentials-hcp-<cluster>` never the `kubeconfig` key.
Only the helper code (`hack/sap-browser`, workspace `subPath`) reaches the
browser pod, not the rest of the workspace.

## Local checks

```bash
npm ci
npm run sap:browser:install
npm run sap:browser:test
hack/tekton-tests/run.sh
```

The tests use fakes for ELM, Integration Suite, Kubernetes and S3; the OpenShift
startup, the Route and SAP SSO need a real run.

References: [Playwright containers](https://playwright.dev/docs/docker),
[noVNC](https://novnc.com/info.html),
[Tekton task customization](https://tekton.dev/docs/pipelines/pipelineruns/#specifying-taskrunspecs).
