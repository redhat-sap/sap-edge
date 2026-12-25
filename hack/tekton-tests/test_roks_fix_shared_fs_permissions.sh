#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0
# cspell:words drwxrwxrwx

set -euo pipefail

cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh

echo "============================================"
echo "Test: roks-fix-shared-fs-permissions task"
echo "============================================"

TASK=../../.tekton/tasks/roks-fix-shared-fs-permissions-task.yaml
CLUSTER=redhat-roks-eic-pr7
PIPELINE_RUN=roks-run-1

setup() {
  WS=$(tmp_dir)
  printf 'apiVersion: v1\nkind: Config\n' > "${WS}/kubeconfig"

  FAKE_OC_LOG=$(tmp_file)
  FAKE_OC_RULES=$(tmp_file)
  FAKE_OC_STDIN_DIR=$(tmp_dir)
  export FAKE_OC_LOG FAKE_OC_RULES FAKE_OC_STDIN_DIR
}

run_fix() {
  local sc="$1"
  export CLUSTER_NAME="${CLUSTER}"
  export SHARED_FS_STORAGE_CLASS="${sc}"
  export PIPELINE_RUN="${PIPELINE_RUN}"
  export BROWSER_TASK_NAME="sap-browser-session"
  export POLL_SECONDS="0"
  export MAX_WAIT_SECONDS="1"
  TASK_CWD="${WS}" run_task "${TASK}" \
    --param clusterName="${CLUSTER}" \
    --param sharedFsStorageClass="${sc}" \
    --param pipelineRun="${PIPELINE_RUN}" \
    --param browserTaskName=sap-browser-session \
    --param pollSeconds=0 \
    --param maxWaitSeconds=1 \
    --workspace-dir source="${WS}" \
    --drop '# Install tools' 'echo "✅ Tools installed"'
}

# Test 1: skips non-ibmc-vpc-file StorageClass
echo ""
echo "Test: skips_non_vpc_file_class"
echo "--------------------------------------------"
setup
run_fix "ocs-storagecluster-cephfs"
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0, got ${TASK_RC}"; }
[[ ! -s "${FAKE_OC_LOG}" ]] || fail "oc must not be called for non-ibmc-vpc-file class"
grep -qF "skipping permission fix" <<< "${TASK_OUT}" || fail "expected skip message"
echo "✅ PASS: skips_non_vpc_file_class"

# Test 2: skips empty StorageClass
echo ""
echo "Test: skips_empty_class"
echo "--------------------------------------------"
setup
run_fix ""
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0, got ${TASK_RC}"; }
[[ ! -s "${FAKE_OC_LOG}" ]] || fail "oc must not be called for empty class"
echo "✅ PASS: skips_empty_class"

# Test 3: applies permissions pod when shared-pvc is Bound
echo ""
echo "Test: fixes_permissions_when_bound"
echo "--------------------------------------------"
setup
printf '%s\t%s\t%s\n' \
  '--kubeconfig */kubeconfig -n edge-icell get pvc shared-pvc -o jsonpath=*' 0 'Bound' \
  '--kubeconfig */kubeconfig -n edge-icell delete pod eic-shared-fs-permissions --ignore-not-found=true' 0 '' \
  '--kubeconfig */kubeconfig apply -f -' 0 '' \
  '--kubeconfig */kubeconfig -n edge-icell wait pod/eic-shared-fs-permissions --for=jsonpath=* --timeout=180s' 0 '' \
  '--kubeconfig */kubeconfig -n edge-icell logs eic-shared-fs-permissions' 0 'drwxrwxrwx 2 99 99 4096 /share' \
  > "${FAKE_OC_RULES}"
run_fix "ibmc-vpc-file-500-iops"
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0, got ${TASK_RC}"; }
POD_FILE=$(grep -lE '^  name: eic-shared-fs-permissions$' "${FAKE_OC_STDIN_DIR}"/*.yaml | head -n 1 || true)
[[ -n "${POD_FILE}" ]] || { cat "${FAKE_OC_LOG}"; fail "permissions pod not applied"; }
assert_file_contains "${POD_FILE}" 'openshift.io/required-scc: anyuid'
assert_file_contains "${POD_FILE}" 'runAsUser: 0'
assert_file_contains "${POD_FILE}" 'chmod 0777'
assert_file_contains "${POD_FILE}" 'claimName: shared-pvc'
assert_called '^--kubeconfig .*/kubeconfig -n edge-icell wait pod/eic-shared-fs-permissions --for=jsonpath=\{\.status\.phase\}=Succeeded --timeout=180s$'
assert_called '^--kubeconfig .*/kubeconfig -n edge-icell logs eic-shared-fs-permissions$'
assert_called '^--kubeconfig .*/kubeconfig -n edge-icell delete pod eic-shared-fs-permissions --ignore-not-found=true$'
echo "✅ PASS: fixes_permissions_when_bound"

# Test 4: exits cleanly if browser task finished before shared-pvc bound
echo ""
echo "Test: exits_cleanly_when_browser_finished"
echo "--------------------------------------------"
setup
printf '%s\t%s\t%s\n' \
  '--kubeconfig */kubeconfig -n edge-icell get pvc shared-pvc -o jsonpath=*' 1 '' \
  'get taskruns -l tekton.dev/pipelineRun=* -o json' 0 '{"items":[{"status":{"conditions":[{"type":"Succeeded","status":"False"}]}}]}' \
  > "${FAKE_OC_RULES}"
run_fix "ibmc-vpc-file-500-iops"
[[ "${TASK_RC}" -eq 0 ]] || { echo "${TASK_OUT}"; fail "expected exit 0 when browser finished, got ${TASK_RC}"; }
assert_not_called 'apply -f -'
grep -qF "finished before edge-icell/shared-pvc became Bound" <<< "${TASK_OUT}" || fail "expected warning message"
echo "✅ PASS: exits_cleanly_when_browser_finished"

echo ""
echo "============================================"
echo "✅ All roks-fix-shared-fs-permissions tests passed"
echo "============================================"
