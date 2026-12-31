#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=hack/tekton-tests/lib.sh
source lib.sh

work=$(tmp_dir)
export PATH="$work:$PATH" LOG="$work/calls"
export CLUSTER_ONLY=false BROWSER_MODE=disabled DOMAIN_RESULT="$work/domain" NODE_RESULT="$work/node"
export CLIENT_ID=test CLIENT_SECRET=private-value TENANT_ID=tenant SUBSCRIPTION_ID=sub
export ARO_RESOURCE_GROUP=test-group ARO_CLUSTER_NAME=test-hcp ARO_LOCATION=westeurope
export RUN_ID=12345678-9abc-4def-8123-456789abcdef
export ARO_VERSION=4.22 NODE_POOL_VERSION="" WORKER_COUNT=3 WORKER_VM_SIZE=Standard_D4s_v6
export KUBECONFIG="$work/config" API_RESULT="$work/api" CONSOLE_RESULT="$work/console" VERSION_RESULT="$work/patch"

export HCP_SERVICE_ACCOUNT_DIR="$work/sa"
mkdir "$HCP_SERVICE_ACCOUNT_DIR"
echo private-token > "$HCP_SERVICE_ACCOUNT_DIR/token"
echo ci > "$HCP_SERVICE_ACCOUNT_DIR/namespace"
export ORIGINAL_UID=$RUN_ID
export STATE_DIR="$work/state"
mkdir "$STATE_DIR"

cat > "$work/curl" <<'STUB'
#!/usr/bin/env bash
set -eu
read -r header
[[ $header == "Authorization: Bearer private-token" ]]
while [[ $# -gt 1 ]]; do
  case $1 in
    --output) output=$2; shift ;;
    --request) method=$2; shift ;;
    --data) body=$2; shift ;;
  esac
  shift
done
url=https://kubernetes.default.svc/api/v1/namespaces/ci/configmaps
name=sap-edge-hcp-test-hcp
case "$method $1" in
  "POST $url")
    [[ $(jq -r '.metadata.name' <<< "$body") == "$name" && $(jq -r '.data.runId' <<< "$body") == "$RUN_ID" ]]
    if [[ -n ${LOCK_ERROR:-} ]]; then echo "$LOCK_ERROR"; exit 0; fi
    if [[ -e $STATE_DIR/lock ]]; then echo 409; exit 0; fi
    echo "$RUN_ID" > "$STATE_DIR/lock"
    echo '{"metadata":{"uid":"lock-uid"}}' > "$output"
    echo 201 ;;
  "DELETE $url/$name")
    [[ $(jq -r '.preconditions.uid' <<< "$body") == lock-uid && $(cat "$STATE_DIR/lock") == "$RUN_ID" ]]
    rm "$STATE_DIR/lock"
    echo 200 ;;
  *) exit 99 ;;
esac
STUB

cat > "$work/az" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == login ]] && exit 0
echo "$*" >> "$LOG"
[[ $1 == account || $(cat "$STATE_DIR/lock") == "$RUN_ID" ]] || exit 98
root=/subscriptions/sub/resourceGroups/test-group/providers
prefix=hcp-123456789abc4def
subnet="$root/Microsoft.Network/virtualNetworks/$prefix-vnet/subnets/workers"
owner=${OWNER-$ORIGINAL_UID}
if [[ -f $STATE_DIR/owner ]]; then owner=$(cat "$STATE_DIR/owner"); fi
stream=4.22
patch=${PATCH_VERSION:-4.22.10}
mixed=""
if [[ -f $STATE_DIR/stream ]]; then stream=$(cat "$STATE_DIR/stream"); fi
if [[ -f $STATE_DIR/patch ]]; then patch=$(cat "$STATE_DIR/patch"); fi
if [[ -f $STATE_DIR/rolling ]]; then mixed=$(cat "$STATE_DIR/rolling"); fi
inventory() {
  echo "$root/Microsoft.Network/virtualNetworks/$prefix-vnet"
  echo "$root/Microsoft.Network/networkSecurityGroups/$prefix-nsg"
  echo "$root/Microsoft.KeyVault/vaults/$prefix-kv"
  for i in {1..13}; do echo "$root/Microsoft.ManagedIdentity/userAssignedIdentities/$prefix-$i"; done
}
case "$*" in
  'account set --subscription sub'|'bicep install '*|'deployment group create '*) ;;
  'group show '*) echo westeurope ;;
  'aro hcp cluster list '*) echo "${EXISTING:-another}"; exit "${LIST_RC:-0}" ;;
  'aro hcp get-versions '*"--control-plane --query [?ChannelGroup=='stable'].Name"*)
    printf '%s\n' 4.21 4.22 5.0 ;;
  'aro hcp cluster update '*|'aro hcp cluster nodepool update '*)
    [[ -z $mixed && $* == *' --version '*' --no-wait -o none' ]] || exit 99
    if [[ -n ${REJECT:-} ]]; then exit 1; fi
    if [[ $4 == update ]]; then component=stream; else component=patch; fi
    while [[ $1 != --version ]]; do shift; done
    echo "$2" > "$STATE_DIR/$component"
    echo "$component" > "$STATE_DIR/rolling" ;;
  'aro hcp get-versions '*"--node-pools --query [?ChannelGroup=='stable'].Name"*)
    printf '%s\n' 4.22.10 4.23.1 4.22.9 4.21.15 5.0.12 5.0.2 ;;
  'aro hcp cluster show '*tags.sapEdgeRun*) echo "${LIVE_OWNER:-$owner}" ;;
  'aro hcp cluster show '*'-o json')
    jq -nc --arg owner "$owner" --arg deployment "${DEPLOYMENT_UID:-}" --arg name "${TAG_NAME:-test-hcp}" \
      --arg subnet "${SUBNET:-$subnet}" --arg state "${CLUSTER_STATE:-Succeeded}" \
      --arg version "$stream" --arg mixed "$mixed" \
      '{location:"westeurope",tags:({sapEdgeRun:$owner,sapEdgeCluster:$name} + (if $deployment=="" then {} else {sapEdgeDeployment:$deployment} end)),
        properties:{platform:{subnetId:$subnet},provisioningState:$state,version:{id:$version},
                    status:{activeVersions:([{version:$version}] + (if $mixed=="stream" then [{version:"old"}] else [] end))},
                    api:{url:"https://api.example"},console:{url:"https://console.example"}}}' ;;
  'aro hcp cluster nodepool show '*'--name workers -o json')
    jq -nc --arg state "${POOL_STATE:-Succeeded}" --arg subnet "$subnet" --arg version "$patch" --arg mixed "$mixed" \
      '{properties:{provisioningState:$state,version:{id:$version},replicas:3,
                    status:{activeVersions:([{version:$version}] + (if $mixed=="patch" then [{version:"old"}] else [] end))},
                    platform:{subnetId:$subnet,vmSize:"Standard_D4s_v6"}}}' ;;
  "tag update --resource-id $root/Microsoft.RedHatOpenShift/hcpOpenShiftClusters/test-hcp --operation Merge --tags sapEdgeDeployment=$ORIGINAL_UID sapEdgeRun=$RUN_ID -o none")
    [[ -z ${TAG_FAILURE:-} ]] || exit 1
    echo "$RUN_ID" > "$STATE_DIR/owner" ;;
  'aro hcp cluster request-credential '*"--admin --file $KUBECONFIG "*) echo private-config > "$KUBECONFIG" ;;
  'aro hcp cluster delete '*) exit "${DELETE_RC:-0}" ;;
  'deployment group show '*"--name $prefix -o json")
    inventory | jq -Rn --arg uid "$ORIGINAL_UID" --arg cluster "${DEPLOYED_CLUSTER:-test-hcp}" \
      '{properties:{provisioningState:"Succeeded",parameters:{clusterName:{value:$cluster},runId:{value:$uid}},
        outputs:{cleanupIds:{value:[inputs]}}}}' ;;
  'resource list '*"tags.sapEdgeRun=='$ORIGINAL_UID' && tags.sapEdgeCluster=='test-hcp'"*)
    echo "$root/Microsoft.Network/virtualNetworks/shared"
    echo "$root/Microsoft.Storage/storageAccounts/$prefix-unrelated"
    if [[ -n ${MISSING_TAG:-} ]]; then exit 0; fi
    inventory ;;
  'resource delete --ids '*) ;;
  *) echo "Unexpected command: $*" >&2; exit 99 ;;
esac
STUB

cat > "$work/oc" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ -s $KUBECONFIG ]]
echo "$*" >> "$LOG"
case "$*" in
  'get nodes'*) printf 'node/%s\n' a b c ;;
  'wait node '*) exit "${WAIT_RC:-0}" ;;
  'get ingress.config.openshift.io cluster '*) echo apps.hcp.example ;;
  'get namespace edgelm '*) exit "${NAMESPACE_RC:-0}" ;;
  'get pods -n edgelm '*'jsonpath='*) printf '%s\n' "$PODS" ;;
  *) exit 99 ;;
esac
STUB
chmod +x "$work/az" "$work/oc" "$work/curl"

python3 -I extract_task_script.py ../../.tekton/tasks/aro-deploy-task.yaml \
  --step check-workers --param aroClusterName="$ARO_CLUSTER_NAME" --param runId="$RUN_ID" > "$work/check"

run_hcp() {
  : > "$LOG"
  TASK_RC=0
  (cd ../.. && bash hack/aro/hcp.sh "$1") > "$work/output" 2>&1 || TASK_RC=$?
  if grep -q 'private-' "$work/output"; then fail "credential in log"; fi
}

run_hcp deploy
assert_rc 0
assert_file_contains "$LOG" 'deployment group create .*--mode Incremental .*aro-hcp.bicep .*clusterVersion=4.22 nodePoolVersion=4.22.10 .*runId='
[[ $(cat "$API_RESULT") == https://api.example && $(cat "$CONSOLE_RESULT") == https://console.example &&
   $(cat "$VERSION_RESULT") == 4.22.10 ]] || fail "unexpected deployment results"
bash "$work/check"
assert_file_contains "$LOG" 'wait node .*--for=condition=Ready'
[[ ! -e $KUBECONFIG ]] || fail "temporary access retained"

[[ ! -s $DOMAIN_RESULT && ! -s $NODE_RESULT ]] || fail "unexpected browser data"
echo private-config > "$KUBECONFIG"
CLUSTER_ONLY=true BROWSER_MODE=auto bash "$work/check"
[[ ! -s $DOMAIN_RESULT && ! -s $NODE_RESULT ]] || fail "queried SAP metadata for cluster-only run"
echo private-config > "$KUBECONFIG"
BROWSER_MODE=auto NAMESPACE_RC=1 bash "$work/check"
[[ $(cat "$DOMAIN_RESULT") == apps.hcp.example && $(cat "$NODE_RESULT") == unknown ]] || fail "missing browser metadata"
[[ ! -e $KUBECONFIG ]] || fail "browser metadata retained admin access"

PATCH_VERSION=4.22.9 NODE_POOL_VERSION=4.22.9 run_hcp deploy
assert_rc 0
[[ $(cat "$VERSION_RESULT") == 4.22.9 ]] || fail "patch pin ignored"
if WAIT_RC=1 bash "$work/check"; then fail "ignored worker readiness failure"; fi
[[ ! -e $KUBECONFIG ]] || fail "temporary access retained on failure"

for setting in ARO_VERSION=4.22.9 NODE_POOL_VERSION=4.23.1 NODE_POOL_VERSION=4.22.99 \
               WORKER_COUNT=0 ARO_LOCATION=northeurope LIST_RC=1; do
  (
    export "${setting?}"
    run_hcp deploy
    assert_rc 1
    if grep -q 'deployment group create' "$LOG"; then fail "deployed with $setting"; fi
  )
done
POOL_STATE=Failed run_hcp deploy
assert_rc 1
if grep -q request-credential "$LOG"; then fail "issued access despite failed pool"; fi

# Simulate Azure accepting a request before the old version drains.
(
  export UPGRADE_MODE=auto UPGRADE_TARGET=5.0 UPGRADE_TIMEOUT=1m
  cat > "$work/sleep" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ ! -e $STATE_DIR/lock && $1 == 60 ]] || exit 98
if [[ -n ${STOP_AFTER_POLL:-} ]]; then exit 96; fi
echo poll >> "$LOG"
if [[ $(grep -c '^poll' "$LOG") -gt 12 ]]; then exit 97; fi
if [[ -f $STATE_DIR/rolling ]]; then
  echo "drained $(cat "$STATE_DIR/rolling")" >> "$LOG"
  rm "$STATE_DIR/rolling"
elif [[ $UPGRADE_MODE == manual || -n ${REJECT:-} ]] && [[ $(grep -c '^poll' "$LOG") -ge 2 ]]; then
  echo 5.0 > "$STATE_DIR/stream"
  echo 5.0.12 > "$STATE_DIR/patch"
fi
STUB
  chmod +x "$work/sleep"
  LIVE_OWNER=another run_hcp upgrade
  assert_rc 1
  if grep -q ' update ' "$LOG"; then fail "updated after ownership change"; fi
  UPGRADE_TARGET=4.21 run_hcp upgrade
  assert_rc 1
  UPGRADE_TARGET=4.21 run_hcp deploy
  assert_rc 1
  if grep -q 'deployment group create' "$LOG"; then fail "deployed for downgrade"; fi
  UPGRADE_TARGET=4.22.10 PATCH_VERSION=4.22.9 run_hcp upgrade
  assert_rc 0
  assert_file_contains "$LOG" 'nodepool update .*--version 4.22.10 --no-wait'
  if grep -q 'cluster update ' "$LOG"; then fail "patched control plane"; fi
  echo 4.21 > "$STATE_DIR/stream"
  echo 4.21.15 > "$STATE_DIR/patch"
  STOP_AFTER_POLL=yes UPGRADE_TARGET=5.0.99 run_hcp upgrade
  assert_rc 96
  if grep -q ' update ' "$LOG"; then fail "started upgrade to unavailable worker patch"; fi
  run_hcp upgrade
  if [[ $TASK_RC != 0 ]]; then cat "$work/output"; fail "multi-hop upgrade"; fi
  [[ $(cat "$VERSION_RESULT") == 5.0.12 ]] || fail "wrong final worker patch"
  [[ $(grep -E ' update |^drained ' "$LOG" | sed -E 's/.*--version ([^ ]+).*/\1/') == \
     $'4.22\ndrained stream\n4.22.10\ndrained patch\n5.0\ndrained stream\n5.0.12\ndrained patch' ]] ||
    fail "did not wait for each update to drain"
  EXISTING=test-hcp run_hcp deploy
  assert_rc 0
  if grep -q 'deployment group create' "$LOG"; then fail "redeployed upgraded cluster"; fi
  echo patch > "$STATE_DIR/rolling"
  EXISTING=test-hcp run_hcp deploy
  assert_rc 1
  rm "$STATE_DIR/rolling"
  EXISTING=test-hcp UPGRADE_MODE=disabled run_hcp deploy
  assert_rc 1
  run_hcp upgrade
  assert_rc 0
  if grep -q ' update ' "$LOG"; then fail "upgraded twice"; fi
  for setting in UPGRADE_MODE=manual REJECT=yes; do
    (
      export "${setting?}"
      echo 4.22 > "$STATE_DIR/stream"
      echo 4.22.10 > "$STATE_DIR/patch"
      run_hcp upgrade
      assert_rc 0
      if [[ $UPGRADE_MODE == manual ]]; then
        if grep -q ' update ' "$LOG"; then fail "requested update in manual mode"; fi
      else
        [[ $(grep -c ' update ' "$LOG") == 1 ]] || fail "retried rejected update"
      fi
    )
  done
  rm "$work/sleep" "$STATE_DIR/stream" "$STATE_DIR/patch"
)

# Each Edge LM round runs after an approval, possibly days after provisioning.
python3 -I extract_task_script.py ../../.tekton/tasks/aro-edgelm-validate-task.yaml \
  --step check-edgelm --param aroClusterName="$ARO_CLUSTER_NAME" --param runId="$RUN_ID" > "$work/edgelm"
export EXPECTED_POD_COUNT=3 SUMMARY_RESULT="$work/summary"
export PODS=$'agent|Running|True|\nmanager|Running|True|\nsetup|Succeeded|False|'
OWNER=other run_hcp access
assert_rc 1
if grep -q request-credential "$LOG"; then fail "issued access to another run"; fi
for round in 1 2; do
  run_hcp access
  assert_rc 0
  assert_file_contains "$LOG" 'aro hcp cluster request-credential'
  if grep -Eq 'deployment group create|cluster delete' "$LOG"; then fail "unexpected deployment change"; fi
  bash "$work/edgelm" > "$work/report"
  assert_file_contains "$SUMMARY_RESULT" 'ready=2 completed=1 unhealthy=0 minimum=3'
  [[ ! -e $KUBECONFIG ]] || fail "credential retained after Edge LM round $round"
done

reject_edgelm() {
  echo private-config > "$KUBECONFIG"
  : > "$SUMMARY_RESULT"
  if PODS="$1" bash "$work/edgelm" > "$work/report" 2>&1; then fail "accepted unhealthy Edge LM pods"; fi
  [[ ! -e $KUBECONFIG && ! -s $SUMMARY_RESULT ]] || fail "failed validation left access or success result"
}
NAMESPACE_RC=1 reject_edgelm "$PODS"
reject_edgelm ""
reject_edgelm 'agent|Running|True|'
reject_edgelm $'a|Succeeded||\nb|Succeeded||\nc|Succeeded||'
for extra in 'Failed||' 'Pending||' 'Running|False|' 'Running|True|deleting'; do
  reject_edgelm "$PODS"$'\n'"extra|$extra"
done

# Check both modes without putting a when on an ApprovalTask. Each optional
# approval consumes a result from a regular task gated by the skip switch.
python3 -I - <<'PY'
from glob import glob
import yaml

for directory in ("../../.tekton-examples", "../../.tekton"):
    for path in glob(f"{directory}/aro-*-validation-run.yaml"):
        if "/aro-classic-" in path:
            continue
        with open(path, encoding="utf-8") as f:
            run = yaml.safe_load(f)
        assert run["metadata"]["annotations"]["pipelinesascode.tekton.dev/cancel-in-progress"] == "true", path

with open("../../.tekton/pipelines/aro-edgelm-validation-pipeline.yaml", encoding="utf-8") as f:
    spec = yaml.safe_load(f)["spec"]
params = {p["name"]: p for p in spec["params"]}
assert params["skipEdgelmValidation"]["default"] == "false"
tasks = {t["name"]: t for t in spec["tasks"]}
registration = "prepare-edgelm-registration"
first = "deployment-status-report"
second = "deployment-status-report-round2"
jira = "update-jira-deployment-status"
for gate, producer, result, check in [
    ("manual-approval-post-deployment", registration, "instructions", first),
    ("approval-second-validation-round", first, "summary", second),
]:
    approval = tasks[gate]
    assert approval["taskRef"]["kind"] == "ApprovalTask" and "when" not in approval
    description = next(p["value"] for p in approval["params"] if p["name"] == "description")
    assert f"$(tasks.{producer}.results.{result})" in description
    assert tasks[check]["runAfter"] == [gate]
assert tasks[jira]["runAfter"] == [second]

for skip in ("true", "false"):
    for issue in ("", "TEST-1"):
        values = {"$(params.skipEdgelmValidation)": skip, "$(params.jiraIssueKey)": issue}
        for name in (registration, first, second, jira):
            conditions = tasks[name]["when"]
            assert all(c["operator"] == "notin" for c in conditions)
            enabled = all(values[c["input"]] not in c["values"] for c in conditions)
            assert enabled == (skip == "false" and (name != jira or bool(issue))), (name, skip, issue)

for name in ("fetch-repository", "deploy-aro-hcp", "manual-approval-teardown"):
    assert "when" not in tasks[name]
teardown = tasks["manual-approval-teardown"]
assert teardown["taskRef"]["kind"] == "ApprovalTask"
assert set(teardown["runAfter"]) == {"deploy-aro-hcp", jira}
assert ".results." not in str(teardown["params"])
assert set(tasks["teardown-aro-hcp"]["runAfter"]) == {"manual-approval-teardown", "sap-browser-session"}
assert {"input": "$(params.sapBrowserMode)/$(params.skipEdgelmValidation)/$(tasks.sap-browser-image.results.image)", "operator": "notin", "values": ["auto/false/"]} in tasks["teardown-aro-hcp"]["when"]
PY

OWNER=other run_hcp teardown
assert_rc 1
if grep -q delete "$LOG"; then fail "deleted another run's cluster"; fi
MISSING_TAG=1 run_hcp teardown
assert_rc 1
if grep -q delete "$LOG"; then fail "ignored missing dependency tags"; fi
DELETE_RC=1 run_hcp teardown
assert_rc 1
if grep -q 'resource delete' "$LOG"; then fail "removed dependencies of a live cluster"; fi
run_hcp teardown
assert_rc 0
[[ $(grep -c '^resource delete' "$LOG") == 16 ]] || fail "wrong resource count"
[[ $(grep ' delete ' "$LOG" | sed -n 1p) == 'aro hcp cluster delete '* ]] || fail "cluster must go first"
[[ $(grep ' delete ' "$LOG" | sed -n 2p) == *-vnet* ]] || fail "expected VNet before NSG"
if grep -Eq 'group delete|shared|unrelated' "$LOG"; then fail "unsafe teardown"; fi

# Resuming the same PR must never fall back to creation or mutate an
# incompatible cluster. The live patch can differ from today's newest patch.
export EXISTING=TEST-HCP PATCH_VERSION=4.22.9
export RUN_ID=22222222-2222-4222-8222-222222222222
for setting in OWNER= OWNER=foreign TAG_NAME=other SUBNET=/foreign CLUSTER_STATE=Updating \
               POOL_STATE=Failed ARO_VERSION=4.23 NODE_POOL_VERSION=4.22.10 WORKER_COUNT=4 \
               WORKER_VM_SIZE=Standard_D8s_v6 MISSING_TAG=1 DEPLOYED_CLUSTER=other LIVE_OWNER=another; do
  (
    export "${setting?}"
    run_hcp deploy
    assert_rc 1
    if grep -Eq 'bicep|deployment group create|tag update|request-credential| delete ' "$LOG"; then
      fail "unsafe reuse with $setting"
    fi
    [[ ! -e $STATE_DIR/lock ]] || fail "failed run retained lock"
  )
done

# Simulate PaC overlap without actually sleeping. Only the holder releases its lock.
cat > "$work/sleep" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == 10 && $(cat "$STATE_DIR/lock") == another ]] || exit 98
echo wait >> "$LOG"
count=$(grep -c '^wait$' "$LOG")
[[ $count -le 12 ]] || exit 97
if [[ $count == "${RELEASE_AFTER:-never}" ]]; then rm "$STATE_DIR/lock"; fi
STUB
chmod +x "$work/sleep"
echo another > "$STATE_DIR/lock"
for action in deploy teardown; do
  run_hcp "$action"
  assert_rc 1
  assert_file_contains "$work/output" 'Another HCP operation'
  [[ $(grep -c '^wait$' "$LOG") == 12 ]] || fail "wrong lock retry budget"
  [[ $(cat "$STATE_DIR/lock") == another ]] || fail "removed another operation's lock"
  if grep -Eq 'cluster |tag update| delete ' "$LOG"; then fail "lock conflict ignored"; fi
done
LOCK_ERROR=403 run_hcp access
assert_rc 1
assert_file_contains "$work/output" 'HTTP 403'
if grep -q '^wait$' "$LOG"; then fail "retried a permission error"; fi
RELEASE_AFTER=2 run_hcp access
assert_rc 1
assert_file_contains "$work/output" 'does not belong to this PipelineRun'
if grep -q request-credential "$LOG"; then fail "issued access after ownership changed"; fi
[[ ! -e $STATE_DIR/lock ]] || fail "failed access retained lock"
TAG_FAILURE=1 run_hcp deploy
assert_rc 1
if grep -q request-credential "$LOG"; then fail "issued access despite failed handoff"; fi

echo another > "$STATE_DIR/lock"
RELEASE_AFTER=2 run_hcp deploy
assert_rc 0
[[ $(grep -c '^wait$' "$LOG") == 2 && ! -e $STATE_DIR/lock ]] || fail "lock handoff failed"
rm "$work/sleep"
assert_file_contains "$LOG" "tag update .*--operation Merge .*sapEdgeDeployment=$ORIGINAL_UID sapEdgeRun=$RUN_ID"
assert_file_contains "$LOG" 'aro hcp cluster request-credential'
[[ $(cat "$VERSION_RESULT") == 4.22.9 && $(cat "$API_RESULT") == https://api.example &&
   $(cat "$CONSOLE_RESULT") == https://console.example ]] || fail "wrong reused results"
if grep -Eq 'bicep|get-versions|deployment group create| delete ' "$LOG"; then fail "unexpected deployment on reuse"; fi
bash "$work/check"
export DEPLOYMENT_UID=$ORIGINAL_UID
run_hcp access
assert_rc 0
run_hcp deploy
assert_rc 0
if grep -q 'tag update' "$LOG"; then fail "same-run retry transferred ownership"; fi
previous=$RUN_ID
export RUN_ID=33333333-3333-4333-8333-333333333333
run_hcp deploy
assert_rc 0
for stale in "$ORIGINAL_UID" "$previous"; do
  for action in access teardown; do
    RUN_ID="$stale" run_hcp "$action"
    assert_rc 1
    if grep -Eq 'request-credential| delete ' "$LOG"; then fail "stale run allowed $action"; fi
  done
done
run_hcp teardown
assert_rc 0
assert_file_contains "$LOG" 'deployment group show .*--name hcp-123456789abc4def'
[[ $(grep -c '^resource delete' "$LOG") == 16 && ! -e $STATE_DIR/lock ]] || fail "handoff cleanup incomplete"
echo "PASS ARO HCP lifecycle"
