#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh

echo "============================================"
echo "Test: check-service-versions script and task"
echo "============================================"

SCRIPT=../check-service-versions.py
TASK=../../.tekton/tasks/check-service-versions-task.yaml

# Test 1: no policy -> UNCHECKED, has-discrepancy=false, exit 0
echo ""
echo "Test: no_policy_unchecked"
echo "--------------------------------------------"
OUT_DIR=$(tmp_dir)
python3 "${SCRIPT}" \
  --openshift "1.11_openshift" \
  --ossm "3.2.1" \
  --postgres "10" \
  --redis "2.3" \
  --summary-file "${OUT_DIR}/summary" \
  --discrepancy-file "${OUT_DIR}/discrepancy"
[[ "$(cat "${OUT_DIR}/discrepancy")" == "false" ]] || fail "expected false without policy"
grep -qF "Policy: not configured" "${OUT_DIR}/summary" || fail "missing policy-not-configured message"
grep -qF "UNCHECKED openshift: 1.11_openshift" "${OUT_DIR}/summary" || fail "missing openshift line"
echo "✅ PASS: no_policy_unchecked"

# Test 2: matching synthetic policy (ranges, exact major, exact minor, suffixes)
echo ""
echo "Test: matching_policy_ok"
echo "--------------------------------------------"
POLICY='{"label":"synthetic-v1","openshift":["1.10-1.12"],"ossm":["3.1-3.4"],"postgres":["10"],"redis":["2.2-2.4"],"valkey":["8.0-8.2"]}'
OUT_DIR=$(tmp_dir)
SERVICE_VERSION_POLICY="${POLICY}" python3 "${SCRIPT}" \
  --openshift "1.11_openshift" \
  --ossm "operator.v3.2.1" \
  --postgres "v10.4" \
  --redis "2.3" \
  --valkey "8.1.2" \
  --summary-file "${OUT_DIR}/summary" \
  --discrepancy-file "${OUT_DIR}/discrepancy"
[[ "$(cat "${OUT_DIR}/discrepancy")" == "false" ]] || { cat "${OUT_DIR}/summary"; fail "expected no discrepancy"; }
grep -qF "Policy: synthetic-v1" "${OUT_DIR}/summary" || fail "missing policy label"
grep -qF "Overall: OK" "${OUT_DIR}/summary" || fail "missing Overall: OK"
echo "✅ PASS: matching_policy_ok"

# Test 3: out-of-range version -> warn mode exits 0, strict mode exits 2
echo ""
echo "Test: discrepancy_warn_and_strict"
echo "--------------------------------------------"
OUT_DIR=$(tmp_dir)
SERVICE_VERSION_POLICY="${POLICY}" python3 "${SCRIPT}" \
  --openshift "1.15.0" \
  --ossm "3.2.0" \
  --postgres "10" \
  --redis "3.0" \
  --summary-file "${OUT_DIR}/summary" \
  --discrepancy-file "${OUT_DIR}/discrepancy"
[[ "$(cat "${OUT_DIR}/discrepancy")" == "true" ]] || fail "expected discrepancy=true"
grep -qF "WARNING openshift: 1.15.0" "${OUT_DIR}/summary" || fail "missing openshift warning"
grep -qF "WARNING redis: 3.0" "${OUT_DIR}/summary" || fail "missing redis warning"
grep -qF "Overall: DISCREPANCY" "${OUT_DIR}/summary" || fail "missing overall discrepancy"

STRICT_RC=0
SERVICE_VERSION_POLICY="${POLICY}" python3 "${SCRIPT}" \
  --strict \
  --openshift "1.15.0" \
  --summary-file "${OUT_DIR}/strict-summary" \
  --discrepancy-file "${OUT_DIR}/strict-discrepancy" || STRICT_RC=$?
[[ "${STRICT_RC}" -eq 2 ]] || fail "expected strict exit code 2, got ${STRICT_RC}"
echo "✅ PASS: discrepancy_warn_and_strict"

# Test 4: invalid policy JSON degrades gracefully in warn mode
echo ""
echo "Test: invalid_policy_json"
echo "--------------------------------------------"
OUT_DIR=$(tmp_dir)
SERVICE_VERSION_POLICY="{not-json" python3 "${SCRIPT}" \
  --openshift "1.11.0" \
  --summary-file "${OUT_DIR}/summary" \
  --discrepancy-file "${OUT_DIR}/discrepancy" 2>/dev/null
[[ "$(cat "${OUT_DIR}/discrepancy")" == "false" ]] || fail "expected discrepancy=false on invalid JSON"
grep -qF "Policy warning: Invalid serviceVersionPolicy JSON" "${OUT_DIR}/summary" || fail "missing policy warning"
echo "✅ PASS: invalid_policy_json"

# Test 5: Tekton task skip=true does nothing
echo ""
echo "Test: task_skip_true"
echo "--------------------------------------------"
WS=$(tmp_dir)
RESULTS_DIR=$(tmp_dir)
export SKIP="true" USE_WORKSPACE_KC="false" OPENSHIFT_VERSION="" OSSM_VERSION=""
export POSTGRES_VERSION="" REDIS_VERSION="" VALKEY_VERSION="" EIC_VERSION="" STRICT_MODE="false"
unset SERVICE_VERSION_POLICY
TASK_CWD="${WS}" run_task "${TASK}" \
  --param skip=true \
  --workspace-dir source="${WS}" \
  --results-dir "${RESULTS_DIR}"
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0, got ${TASK_RC}"; }
[[ "$(cat "${RESULTS_DIR}/has-discrepancy")" == "false" ]] || fail "expected has-discrepancy=false"
[[ ! -s "${RESULTS_DIR}/version-summary" ]] || fail "expected empty version-summary"
echo "✅ PASS: task_skip_true"

# Test 6: Tekton task reads live kubeconfig + roks-terraform-outputs.json
echo ""
echo "Test: task_live_and_terraform_outputs"
echo "--------------------------------------------"
WS=$(tmp_dir)
RESULTS_DIR=$(tmp_dir)
mkdir -p "${WS}/hack"
cp "${SCRIPT}" "${WS}/hack/check-service-versions.py"
printf 'apiVersion: v1\nkind: Config\n' > "${WS}/kubeconfig"
cat > "${WS}/roks-terraform-outputs.json" <<'EOF'
{
  "postgres_version": {"sensitive": false, "type": "string", "value": "10"},
  "redis_version": {"sensitive": false, "type": "string", "value": "3.0"}
}
EOF
FAKE_OC_LOG=$(tmp_file)
FAKE_OC_RULES=$(tmp_file)
export FAKE_OC_LOG FAKE_OC_RULES
printf '%s\t%s\t%s\n' \
  '--kubeconfig */kubeconfig get clusterversion version -o jsonpath=*' 0 '1.11.5' \
  '--kubeconfig */kubeconfig get csv -A -l operators.coreos.com/servicemeshoperator3.openshift-operators -o jsonpath=*' 0 '3.2.1' \
  > "${FAKE_OC_RULES}"
export SKIP="false" USE_WORKSPACE_KC="true" OPENSHIFT_VERSION="1.99" OSSM_VERSION="stable-3.9"
export POSTGRES_VERSION="" REDIS_VERSION="" VALKEY_VERSION="" EIC_VERSION="9.9.9" STRICT_MODE="false"
export SERVICE_VERSION_POLICY='{"label":"synthetic-v1","openshift":["1.10-1.12"],"ossm":["3.1-3.4"],"postgres":["10"],"redis":["2.2-2.4"]}'
TASK_CWD="${WS}" run_task "${TASK}" \
  --param skip=false \
  --param useWorkspaceKubeconfig=true \
  --workspace-dir source="${WS}" \
  --results-dir "${RESULTS_DIR}" \
  --drop '# Install tools' 'echo "✅ Tools installed"'
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0, got ${TASK_RC}"; }
[[ "$(cat "${RESULTS_DIR}/has-discrepancy")" == "true" ]] || { cat "${RESULTS_DIR}/version-summary"; fail "expected discrepancy=true"; }
grep -qF "OK openshift: 1.11.5" "${RESULTS_DIR}/version-summary" || fail "live OCP version should win"
grep -qF "OK ossm: 3.2.1" "${RESULTS_DIR}/version-summary" || fail "live OSSM CSV should win over channel fallback"
grep -qF "OK postgres: 10" "${RESULTS_DIR}/version-summary" || fail "missing postgres output"
grep -qF "WARNING redis: 3.0" "${RESULTS_DIR}/version-summary" || fail "missing redis discrepancy"
grep -qF "UNCHECKED eic: 9.9.9" "${RESULTS_DIR}/version-summary" || fail "missing unchecked eic"
echo "✅ PASS: task_live_and_terraform_outputs"

echo ""
echo "============================================"
echo "✅ All check-service-versions tests passed"
echo "============================================"
