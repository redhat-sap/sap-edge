#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=hack/tekton-tests/lib.sh
source lib.sh

work=$(tmp_dir)
export PATH="$work:$PATH" LOG="$work/calls"
export CLIENT_ID=test CLIENT_SECRET=private-value TENANT_ID=tenant SUBSCRIPTION_ID=sub
export ARO_RESOURCE_GROUP=test-group ARO_CLUSTER_NAME=test-hcp ARO_LOCATION=westeurope
export RUN_ID=12345678-9abc-4def-8123-456789abcdef
export ARO_VERSION=4.22 NODE_POOL_VERSION="" WORKER_COUNT=3 WORKER_VM_SIZE=Standard_D4s_v6
export KUBECONFIG="$work/config" API_RESULT="$work/api" CONSOLE_RESULT="$work/console" VERSION_RESULT="$work/patch"

cat > "$work/az" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ $1 == login ]] && exit 0
echo "$*" >> "$LOG"
case "$*" in
  'account set --subscription sub'|'bicep install '*|'deployment group create '*) ;;
  'group show '*) echo westeurope ;;
  'aro hcp cluster list '*) echo "${EXISTING:-another}" ;;
  'aro hcp get-versions '*"--node-pools --query [?ChannelGroup=='stable'].Name"*)
    printf '%s\n' 4.22.10 4.23.1 4.22.9 4.21.15 ;;
  'aro hcp cluster show '*tags.sapEdgeRun*) echo "${OWNER:-$RUN_ID}" ;;
  'aro hcp cluster show '*properties.provisioningState*) echo Succeeded ;;
  'aro hcp cluster nodepool show '*'--name workers '*) echo "${POOL_STATE:-Succeeded}" ;;
  'aro hcp cluster show '*properties.api.url*) echo https://api.example ;;
  'aro hcp cluster show '*properties.console.url*) echo https://console.example ;;
  'aro hcp cluster request-credential '*"--admin --file $KUBECONFIG "*) echo private-config > "$KUBECONFIG" ;;
  'aro hcp cluster delete '*) exit "${DELETE_RC:-0}" ;;
  'deployment group show '*properties.outputs.cleanupIds.value*|'resource list '*"tags.sapEdgeRun=='$RUN_ID' && tags.sapEdgeCluster=='test-hcp'"*)
    root=/subscriptions/sub/resourceGroups/test-group/providers
    prefix=hcp-123456789abc4def
    if [[ $1 == resource ]]; then
      echo "$root/Microsoft.Network/virtualNetworks/shared"
      echo "$root/Microsoft.Storage/storageAccounts/$prefix-unrelated"
      if [[ -n ${MISSING_TAG:-} ]]; then exit 0; fi
    fi
    echo "$root/Microsoft.Network/virtualNetworks/$prefix-vnet"
    echo "$root/Microsoft.Network/networkSecurityGroups/$prefix-nsg"
    echo "$root/Microsoft.KeyVault/vaults/$prefix-kv"
    for i in {1..13}; do echo "$root/Microsoft.ManagedIdentity/userAssignedIdentities/$prefix-$i"; done ;;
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
  'get namespace edgelm '*) exit "${NAMESPACE_RC:-0}" ;;
  'get pods -n edgelm '*'jsonpath='*) printf '%s\n' "$PODS" ;;
  *) exit 99 ;;
esac
STUB
chmod +x "$work/az" "$work/oc"

python3 -I extract_task_script.py ../../.tekton/tasks/aro-hcp-deploy-task.yaml \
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

NODE_POOL_VERSION=4.22.9 run_hcp deploy
assert_rc 0
[[ $(cat "$VERSION_RESULT") == 4.22.9 ]] || fail "patch pin ignored"
if WAIT_RC=1 bash "$work/check"; then fail "ignored worker readiness failure"; fi
[[ ! -e $KUBECONFIG ]] || fail "temporary access retained on failure"

for setting in ARO_VERSION=4.22.9 NODE_POOL_VERSION=4.23.1 NODE_POOL_VERSION=4.22.99 \
               WORKER_COUNT=0 EXISTING=TEST-HCP ARO_LOCATION=northeurope; do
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

# Each Edge LM round runs after an approval, possibly days after provisioning.
python3 -I extract_task_script.py ../../.tekton/tasks/aro-hcp-edgelm-validate-task.yaml \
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
import yaml

with open("../../.tekton/pipelines/aro-hcp-edgelm-validation-pipeline.yaml", encoding="utf-8") as f:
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

for name in ("fetch-repository", "deploy-aro-hcp", "manual-approval-teardown", "teardown-aro-hcp"):
    assert "when" not in tasks[name]
teardown = tasks["manual-approval-teardown"]
assert teardown["taskRef"]["kind"] == "ApprovalTask"
assert set(teardown["runAfter"]) == {"deploy-aro-hcp", jira}
assert ".results." not in str(teardown["params"])
assert tasks["teardown-aro-hcp"]["runAfter"] == ["manual-approval-teardown"]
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
echo "PASS ARO HCP lifecycle"
