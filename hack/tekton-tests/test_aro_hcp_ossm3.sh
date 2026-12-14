#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=hack/tekton-tests/lib.sh
source lib.sh

work=$(tmp_dir)
export PATH="$work:$PATH" LOG="$work/calls" TARGET_CONFIG="$work/config"
export RUN_ID=12345678-9abc-4def-8123-456789abcdef
export PUBLIC_DNS=false DOMAIN=apps.example.test GATEWAYS=192.0.2.1
tasks=../../.tekton/tasks
python3 -I extract_task_script.py "$tasks/aro-hcp-ossm3-access-task.yaml" \
  --step publish-access --param aroClusterName=test-hcp --param runId="$RUN_ID" > "$work/publish"
python3 -I extract_task_script.py "$tasks/aro-hcp-ossm3-cleanup-task.yaml" \
  --workspace-dir source="$work" --param runId="$RUN_ID" > "$work/cleanup"

cat > "$work/oc" <<'STUB'
#!/usr/bin/env bash
set -eu
[[ -z ${KUBECONFIG:-} ]]
echo "$*" >> "$LOG"
case "$*" in
  "get secret/bucket -o jsonpath="*|"get configmap/bucket -o jsonpath="*|"get secret/auth -o jsonpath="*)
    if [[ $* != *".${MISSING_KEY:-none}}" ]]; then echo private-value; fi ;;
  "--kubeconfig=$TARGET_CONFIG get ingress.config.openshift.io cluster "*) echo "$DOMAIN" ;;
  "--kubeconfig=$TARGET_CONFIG get services -A --field-selector metadata.name=istio-ingressgateway "*) echo "$GATEWAYS" ;;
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
export OBC=bucket AUTH_SECRET=auth CLUSTER=test-hcp PREFIX=restricted-resources/test-hcp/
bash "$work/preflight" > "$work/output"
if grep -q private-value "$work/output"; then fail "preflight exposed a credential"; fi
for key in AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY BUCKET_HOST BUCKET_PORT BUCKET_NAME authKey; do
  if MISSING_KEY="$key" bash "$work/preflight" > "$work/output" 2>&1; then fail "missing $key accepted"; fi
  assert_file_contains "$work/output" "Missing $key"
done
if PREFIX=restricted-resources/ bash "$work/preflight" > "$work/output" 2>&1; then fail "shared prefix accepted"; fi

publish() {
  : > "$LOG"
  echo private-credential > "$TARGET_CONFIG"
  TASK_RC=0
  KUBECONFIG=wrong DISCOVER_INGRESS="$1" bash "$work/publish" > "$work/output" 2>&1 || TASK_RC=$?
  [[ ! -e $TARGET_CONFIG ]] || fail "credential left in task volume"
  if grep -q private-credential "$work/output"; then fail "credential in log"; fi
}

publish false
assert_rc 0
assert_file_contains "$LOG" "create secret generic aro-$RUN_ID-admin-kubeconfig"
[[ $(wc -l < "$LOG") -eq 1 ]] || fail "unexpected ingress discovery during setup"
publish true
assert_rc 0
assert_file_contains "$LOG" "create configmap cluster-info-$RUN_ID --from-literal=host=eic.apps.example.test --from-literal=ingressIP=192.0.2.1"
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
    if "hostedClusterName" in values:
        assert values["hostedClusterName"] == "aro-" + uid
        assert values["hostedClusterNamespace"] == "$(context.pipelineRun.namespace)"
        assert values.get("useWorkspaceKubeconfig", "false") == "false"
assert params(tasks["generate-sa-based-kubeconfig"])["generatedSecretName"] == "edgelm-kubeconfig-generated-" + uid
assert params(tasks["validate-and-create-configmap"])["discoverIngress"] == "true"
for suffix, gate in [("", "approval-second-test-round"), ("-round2", "update-jira-ticket")]:
    tests = [t for n, t in tasks.items() if n.startswith("test-") and n.endswith("-round2") == bool(suffix)]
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
            assert set(test["runAfter"]) == ({"approval-second-test-round", "watch-eic-upgrade-resources"}
                                              if suffix else {"validate-and-create-configmap"})
cleanup, = spec["finally"]
assert cleanup["taskRef"]["name"] == "aro-hcp-ossm3-cleanup"
assert params(cleanup) == {"runId": uid, "cleanupAll": "true"}
PY
echo "PASS: ARO HCP OSSM3 access, endpoint rounds and cleanup"
