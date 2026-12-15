#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=hack/tekton-tests/lib.sh
source lib.sh

python3 -I -B test_hcp_pull_secret.py
work=$(tmp_dir)
export PATH="$work:$PATH" LOG="$work/calls" TARGET_CONFIG="$work/config"
export RUN_ID=12345678-9abc-4def-8123-456789abcdef
export PUBLIC_DNS=false DOMAIN=apps.example.test GATEWAYS=192.0.2.1
tasks=../../.tekton/tasks
python3 -I extract_task_script.py "$tasks/aro-hcp-ossm3-access-task.yaml" \
  --step publish-access --param aroClusterName=test-hcp --param runId="$RUN_ID" > "$work/publish"
python3 -I extract_task_script.py "$tasks/aro-hcp-ossm3-cleanup-task.yaml" \
  --workspace-dir source="$work" --param runId="$RUN_ID" > "$work/cleanup"

export BASELINE_CONFIG="$work/baseline"
python3 -I extract_task_script.py "$tasks/aro-hcp-upgrade-cluster-task.yaml" \
  --step check-workers --param runId="$RUN_ID" --param aroClusterName=test-hcp \
  --param azureSecretName=test --param aroLocation=westeurope --param mode=auto \
  --param targetVersionPrefix=5.0 --param upgradeTimeout=12h > "$work/check-workers"
cat > "$work/oc" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ -z ${KUBECONFIG:-} ]]
echo "$*" >> "$LOG"
case "$*" in
  "get secret/bucket -o jsonpath="*|"get configmap/bucket -o jsonpath="*|"get secret/auth -o jsonpath="*|"get secret/pull -o jsonpath="*)
    if [[ $* != *".${MISSING_KEY:-none}}" ]]; then echo private-value; fi ;;
  "--kubeconfig=$TARGET_CONFIG get ingress.config.openshift.io cluster "*) echo "$DOMAIN" ;;
  "--kubeconfig=$TARGET_CONFIG get services -A --field-selector metadata.name=istio-ingressgateway "*) echo "$GATEWAYS" ;;
  "get secret aro-$RUN_ID-admin-kubeconfig -o jsonpath="*) printf private-config | base64 ;;
  "--kubeconfig=$BASELINE_CONFIG get nodes "*)
    [[ $(cat "$BASELINE_CONFIG") == private-config ]]
    echo "$NODES" ;;
  "--kubeconfig=$TARGET_CONFIG get nodes "*) printf 'node/%s\n' a b ;;
  "--kubeconfig=$TARGET_CONFIG wait "*) exit "${WAIT_RC:-0}" ;;
  "create secret generic aro-$RUN_ID-admin-kubeconfig --from-file=kubeconfig=$TARGET_CONFIG") [[ -s $TARGET_CONFIG ]] ;;
  "create configmap cluster-info-$RUN_ID "*) ;;
  "delete secret aro-$RUN_ID-admin-kubeconfig --ignore-not-found" | \
  "delete secret edgelm-kubeconfig-generated-$RUN_ID --ignore-not-found" | \
  "delete configmap cluster-info-$RUN_ID --ignore-not-found") ;;
  *) exit 99 ;;
esac
STUB
chmod +x "$work/oc"

python3 -I - > "$work/preflight" <<'PY'
import yaml
with open("../../.tekton/pipelines/aro-hcp-ossm3-single-eic-validation-pipeline.yaml", encoding="utf-8") as f:
    tasks = yaml.safe_load(f)["spec"]["tasks"]
task = next(t for t in tasks if t["name"] == "preflight-check")
print(task["taskSpec"]["steps"][0]["script"])
PY
export SKIP_EIC=false SKIP_AUTOMATED_TESTS=false
export PULL_SECRET_NAME=pull OBC=bucket AUTH_SECRET=auth CLUSTER=test-hcp PREFIX=restricted-resources/test-hcp/
bash "$work/preflight" > "$work/output"
if grep -q private-value "$work/output"; then fail "preflight exposed a credential"; fi
for key in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY BUCKET_HOST BUCKET_PORT BUCKET_NAME authKey; do
  if MISSING_KEY="$key" bash "$work/preflight" > "$work/output" 2>&1; then fail "missing $key accepted"; fi
  assert_file_contains "$work/output" "Missing $key"
done
if MISSING_KEY=PULL_SECRET bash "$work/preflight" > "$work/output" 2>&1; then fail "missing pull secret accepted"; fi
assert_file_contains "$work/output" "Missing .dockerconfigjson or PULL_SECRET"
if PREFIX=restricted-resources/ bash "$work/preflight" > "$work/output" 2>&1; then fail "shared prefix accepted"; fi

BROWSER_MODE=auto RUN_NUMBER=177 UPGRADE_MODE=auto UPGRADE_TARGET=5.0 UPGRADE_TIMEOUT=12h bash "$work/preflight"
if UPGRADE_MODE=manual UPGRADE_TIMEOUT=12h UPGRADE_TARGET="" bash "$work/preflight" 2>/dev/null; then fail "missing target accepted"; fi
if BROWSER_MODE=auto RUN_NUMBER="" bash "$work/preflight" 2>/dev/null; then fail "missing PR number accepted"; fi
: > "$LOG"
SKIP_EIC=true BROWSER_MODE=auto RUN_NUMBER="" PREFIX="" UPGRADE_MODE=auto bash "$work/preflight"
[[ ! -s $LOG ]] || fail "cluster-only preflight queried SAP prerequisites"
if SKIP_AUTOMATED_TESTS=true MISSING_KEY=authKey bash "$work/preflight" 2>/dev/null; then fail "HTTP tests require auth"; fi
for flag in SKIP_EIC SKIP_AUTOMATED_TESTS; do
  for invalid in yes ""; do
    if env "$flag=$invalid" bash "$work/preflight" 2>/dev/null; then fail "invalid $flag accepted"; fi
  done
done

: > "$LOG"
if NODES=$'a False\nb True true\nc True  NoSchedule' bash "$work/check-workers" 2>/dev/null; then
  fail "upgraded without a schedulable worker"
fi
[[ ! -e $BASELINE_CONFIG ]] || fail "credential retained on worker failure"
if grep -q '^delete ' "$LOG"; then fail "deleted baseline before checking workers"; fi
NODES=$'a True  \nb False' bash "$work/check-workers"
[[ ! -e $BASELINE_CONFIG ]] || fail "baseline retained"
assert_file_contains "$LOG" "delete secret aro-$RUN_ID-admin-kubeconfig"
assert_file_contains "$LOG" "delete configmap cluster-info-$RUN_ID"

publish() {
  : > "$LOG"
  echo private-credential > "$TARGET_CONFIG"
  TASK_RC=0
  (cd ../.. && KUBECONFIG=wrong DISCOVER_INGRESS="$1" bash "$work/publish") > "$work/output" 2>&1 || TASK_RC=$?
  [[ ! -e $TARGET_CONFIG ]] || fail "credential left in task volume"
  if grep -q private-credential "$work/output"; then fail "credential in log"; fi
}

publish false
assert_rc 0
assert_file_contains "$LOG" "create secret generic aro-$RUN_ID-admin-kubeconfig"
[[ $(wc -l < "$LOG") -eq 1 ]] || fail "unexpected ingress discovery during setup"
SOLACE_WORKER_VERSION=5.1.0 publish false
assert_rc 0
assert_file_contains "$work/output" "Skipping CRI-O workaround"
SOLACE_WORKER_VERSION=4.22.25 publish false
assert_rc 99  # This stub rejects privileged debug pods.
if grep -q '^create ' "$LOG"; then fail "published access after nofile failure"; fi
publish true
assert_rc 0
assert_file_contains "$LOG" "create configmap cluster-info-$RUN_ID --from-literal=host=eic.apps.example.test --from-literal=ingressIP=192.0.2.1"
VERIFY_WORKERS=2 publish true
assert_rc 0
assert_file_contains "$LOG" 'wait nodes .*Ready'
assert_file_contains "$LOG" 'wait istio/default'
assert_file_contains "$LOG" 'wait --for=condition=Progressing=false clusterversion/version'
assert_file_contains "$LOG" "create configmap cluster-info-$RUN_ID"
VERIFY_WORKERS=2 WAIT_RC=1 publish true
assert_rc 1
if grep -q '^create ' "$LOG"; then fail "published config before platform ready"; fi

GATEWAYS=" lb.example.test" publish true
assert_rc 0
assert_file_contains "$LOG" 'ingressIP=lb.example.test'
PUBLIC_DNS=true GATEWAYS="" publish true
assert_rc 0
assert_file_contains "$LOG" 'ingressIP=$'
DOMAIN="" publish true
assert_rc 1
for gateways in "" $'192.0.2.1\n192.0.2.2'; do
  GATEWAYS="$gateways" publish true
  assert_rc 1
  if grep -q '^create ' "$LOG"; then fail "published invalid ingress"; fi
done

: > "$LOG"
touch "$work/edgelm-kubeconfig"
CLEANUP_ALL=false bash "$work/cleanup"
[[ ! -e "$work/edgelm-kubeconfig" ]] || fail "restricted workspace copy retained"
[[ $(wc -l < "$LOG") -eq 1 ]] || fail "must retain registration secret between phases"
assert_file_contains "$LOG" "delete secret aro-$RUN_ID-admin-kubeconfig"
CLEANUP_ALL=true bash "$work/cleanup"
assert_file_contains "$LOG" "delete secret edgelm-kubeconfig-generated-$RUN_ID"
assert_file_contains "$LOG" "delete configmap cluster-info-$RUN_ID"

python3 -I - <<'PY'
import yaml

with open("../../.tekton/pipelines/aro-hcp-ossm3-single-eic-validation-pipeline.yaml", encoding="utf-8") as f:
    spec = yaml.safe_load(f)["spec"]
tasks = {t["name"]: t for t in spec["tasks"]}
uid = "$(context.pipelineRun.uid)"
for result in spec["results"]:
    assert result["value"] == "$(tasks.deploy-aro-hcp.results." + result["name"] + ")"

def params(task):
    return {p["name"]: p["value"] for p in task["params"]}

for task in tasks.values():
    values = params(task)
    if task["name"] == "sap-browser-session":
        assert values["hostedClusterName"] == "$(params.aroClusterName)"
        assert values["platform"] == "aro-hcp" and values["phase"] == "run"
        assert values["registrySecretName"] == "" and values["datastoreType"] == "internal"
        assert values["ingressDomain"] == "$(tasks.deploy-aro-hcp.results.ingressDomain)"
        assert values["clusterEdgeNodeId"] == "$(tasks.deploy-aro-hcp.results.clusterEdgeNodeId)"
        assert task["workspaces"] == [{"name": "source", "workspace": "source", "subPath": "hack/sap-browser"}]
    elif "hostedClusterName" in values:
        assert values["hostedClusterName"] == "aro-" + uid
        assert values["hostedClusterNamespace"] == "$(context.pipelineRun.namespace)"
        assert values.get("useWorkspaceKubeconfig", "false") == "false"
assert params(tasks["verify-operators"])["aroHcpPullSecretName"] == "$(params.pullSecretName)"
assert params(tasks["verify-operators"])["aroHcpRunId"] == uid
assert params(tasks["preflight-check"])["pullSecretName"] == "$(params.pullSecretName)"
with open("../../.tekton/tasks/ossm3-verify-operators-task.yaml", encoding="utf-8") as f:
    verify = yaml.safe_load(f)["spec"]
assert all(p["default"] == "" for p in verify["params"] if p["name"].startswith("aroHcp"))
script = verify["steps"][0]["script"]
assert script.index("env -u KUBECONFIG oc get") < script.index("hcp_pull_secret.py") < script.index("kind: Subscription")
assert params(tasks["generate-sa-based-kubeconfig"])["generatedSecretName"] == "edgelm-kubeconfig-generated-" + uid
assert params(tasks["validate-and-create-configmap"])["discoverIngress"] == "true"
assert params(tasks["sap-browser-access"])["azureHosted"] == "true"
assert set(tasks["sap-browser-access"]["runAfter"]) == {"deploy-aro-hcp", "prepare-restricted-resources-prefix"}
assert tasks["sap-browser-session"]["runAfter"] == tasks["wait-sap-browser-deploy"]["runAfter"] == ["sap-browser-access"]
assert tasks["upgrade-platform"]["taskRef"]["name"] == "aro-hcp-upgrade-cluster"
assert params(tasks["upgrade-platform"])["runId"] == uid
assert tasks["refresh-platform-configmap"]["runAfter"] == ["upgrade-platform"]
assert params(tasks["refresh-platform-configmap"])["verifyWorkers"] == "$(params.workerCount)"
assert {name: params(t)["solaceWorkerVersion"] for name, t in tasks.items() if "solaceWorkerVersion" in params(t)} == {
    "request-eic-access": "$(tasks.deploy-aro-hcp.results.node-pool-version)",
    "refresh-platform-configmap": "$(tasks.upgrade-platform.results.upgrade-version)",
}
assert tasks["apply-eic-resources"]["runAfter"] == ["request-eic-access"]
eic = {"input": "$(params.skipEicValidation)", "operator": "in", "values": ["false"]}
extra = {"input": "$(params.skipAutomatedTests)", "operator": "in", "values": ["false"]}
upgrade = {"input": "$(params.platformUpgradeMode)", "operator": "in", "values": ["auto", "manual"]}
defaults = {p["name"]: p.get("default") for p in spec["params"]}
for flag in ("skipEicValidation", "skipAutomatedTests"):
    assert defaults[flag] == "false"
    assert params(tasks["preflight-check"])[flag] == f"$(params.{flag})"
assert params(tasks["sap-browser-image"])["skip"] == eic["input"]
assert extra["input"] in params(tasks["update-jira-ticket"])["comment"]
for suffix, gate, deps in [
    ("", "upgrade-platform", {"validate-and-create-configmap"}),
    ("-platform", "approval-second-test-round", {"refresh-platform-configmap"}),
    ("-round2", "update-jira-ticket", {"approval-second-test-round", "watch-eic-upgrade-resources"}),
]:
    tests = [tasks["test-" + name + suffix] for name in
             ["httpbinipfilter", "http-test1", "http-testelster", "slvredis", "ratelimit-slvredis"]]
    assert {params(t)["endpointPath"] for t in tests if t["taskRef"]["name"] == "endpoint-tests"} == {
        "/httpbinipfilter", "/http/test1", "/http/testelster", "/slvredis"
    }
    limit = tasks["test-ratelimit-slvredis" + suffix]
    assert limit["taskRef"]["name"] == "rate-limit-test"
    assert limit["runAfter"] == ["test-slvredis" + suffix]
    for test in tests:
        assert test["name"] in tasks[gate]["runAfter"]
        assert params(test)["clusterConfigMapName"] == "cluster-info-" + uid
        if test != limit:
            assert set(test["runAfter"]) == deps
        if suffix != "-round2":
            assert test["name"] in tasks["watch-eic-upgrade-resources"]["runAfter"]
            assert test["name"] in tasks["approval-second-test-round"]["runAfter"]
        expected = [eic]
        if params(test)["endpointPath"] in ("/httpbinipfilter", "/slvredis"):
            expected.append(extra)
        if suffix == "-platform":
            expected.append(upgrade)
        assert test["when"] == expected, test["name"]
assert tasks["refresh-platform-configmap"]["when"] == tasks["upgrade-platform"]["when"] == [eic, upgrade]
for gate in ("approval-elm-eic-iflow-deployed", "approval-second-test-round", "approval-teardown"):
    runner = "system:serviceaccount:$(context.pipelineRun.namespace):hcp-sap-browser-runner"
    assert (runner in params(tasks[gate])["approvers"]) == (gate != "approval-teardown")
with open("../../.tekton-examples/aro-hcp-ossm3-single-eic-validation-run.yaml", encoding="utf-8") as f:
    run = yaml.safe_load(f)["spec"]
assert params(run)["pullSecretName"] == "mj-pull-secret"
assert params(run)["skipEicValidation"] == params(run)["skipAutomatedTests"] == "false"
assert params(run)["sapBrowserMode"] == "auto" and params(run)["platformUpgradeMode"] == "disabled"
assert run["taskRunSpecs"] == [{"pipelineTaskName": "sap-browser-session", "serviceAccountName": "hcp-sap-browser-runner"}]
cleanup, revoke = spec["finally"]
assert revoke["name"] == "revoke-sap-browser-access"
assert cleanup["taskRef"]["name"] == "aro-hcp-ossm3-cleanup"
assert params(cleanup) == {"runId": uid, "cleanupAll": "true"}
PY
echo "PASS: ARO HCP OSSM3 access, endpoint rounds and cleanup"
