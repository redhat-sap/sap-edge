#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh

TASK_YAML=../../.tekton/tasks/hcp-wait-sap-browser-deploy-task.yaml

echo "============================================"
echo "Test: hcp-wait-sap-browser-deploy"
echo "============================================"

setup_env() {
  TEST_ROOT=$(tmp_dir)
  S3_ROOT="${TEST_ROOT}/s3"
  FAKE_BIN="${TEST_ROOT}/bin"
  STATE_DIR="${TEST_ROOT}/state"
  mkdir -p "${S3_ROOT}/test-bucket" "${FAKE_BIN}" "${STATE_DIR}"
  echo "0" > "${STATE_DIR}/pr_calls"

  cat > "${FAKE_BIN}/aws" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
CMD="$1"
SUB="$2"
shift 2

if [[ "${CMD}" == "s3" && "${SUB}" == "ls" ]]; then
  URI="$1"
  BUCKET="${URI#s3://}"
  BUCKET="${BUCKET%%/*}"
  KEY="${URI#s3://${BUCKET}/}"
  FILE="${S3_ROOT}/${BUCKET}/${KEY}"
  if [[ -f "${FILE}" ]]; then
    echo "2026-12-11 00:00:00 42 ${KEY}"
    exit 0
  fi
  exit 1
fi

if [[ "${CMD}" == "s3" && "${SUB}" == "cp" ]]; then
  SRC="$1"
  DST="$2"
  BUCKET="${SRC#s3://}"
  BUCKET="${BUCKET%%/*}"
  KEY="${SRC#s3://${BUCKET}/}"
  cp "${S3_ROOT}/${BUCKET}/${KEY}" "${DST}"
  exit 0
fi

echo "unexpected aws args: ${CMD} ${SUB} $*" >&2
exit 1
EOF
  chmod +x "${FAKE_BIN}/aws"

  cat > "${FAKE_BIN}/oc" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" == *"get pipelinerun"* ]]; then
  CALL=$(cat "${STATE_DIR}/pr_calls")
  CALL=$((CALL + 1))
  echo "${CALL}" > "${STATE_DIR}/pr_calls"
  if [[ -x "${STATE_DIR}/on_pr_call.sh" ]]; then
    "${STATE_DIR}/on_pr_call.sh" "${CALL}"
  fi
  if [[ -f "${STATE_DIR}/pr_${CALL}.json" ]]; then
    cat "${STATE_DIR}/pr_${CALL}.json"
  else
    cat "${STATE_DIR}/pr_default.json"
  fi
  exit 0
fi

if [[ "$*" == *"get taskrun"* ]]; then
  cat "${STATE_DIR}/tr_default.json"
  exit 0
fi

echo "unexpected oc args: $*" >&2
exit 1
EOF
  chmod +x "${FAKE_BIN}/oc"
}

run_wait() {
  local SCRIPT
  SCRIPT=$(tmp_file)
  python3 -I extract_task_script.py "${TASK_YAML}" \
    --namespace test-ns \
    --param s3Prefix=restricted-resources/c1/ \
    --param pipelineRun=test-pr \
    --param pipelineRunUID=run-uid-1 \
    --param browserTaskName=sap-browser-session \
    --param pollSeconds=0 \
    --drop '# Install required tools' 'aws --version' \
    > "${SCRIPT}"

  set +e
  WAIT_OUT=$(PATH="${FAKE_BIN}:${PATH}" \
    BUCKET_NAME=test-bucket BUCKET_HOST=s3.example.test BUCKET_PORT=443 \
    S3_ROOT="${S3_ROOT}" STATE_DIR="${STATE_DIR}" \
    bash "${SCRIPT}" 2>&1)
  WAIT_RC=$?
  set -e
}

# 1. Matching UID marker unblocks and logs outcome
echo ""
echo "Test: matching_uid_marker_unblocks"
echo "--------------------------------------------"
setup_env
echo '{"metadata":{"uid":"run-uid-1"},"status":{"childReferences":[{"pipelineTaskName":"sap-browser-session","kind":"TaskRun","name":"tr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"metadata":{"ownerReferences":[{"uid":"run-uid-1"}]},"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}]}}' > "${STATE_DIR}/tr_default.json"
cat > "${STATE_DIR}/on_pr_call.sh" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" -eq 2 ]]; then
  mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/.browser"
  echo '{"pipelineRunUID":"run-uid-1","outcome":"deployed"}' > "${S3_ROOT}/test-bucket/restricted-resources/c1/.browser/deploy-outcome.json"
fi
EOF
chmod +x "${STATE_DIR}/on_pr_call.sh"
run_wait
[[ "${WAIT_RC}" -eq 0 ]] || { echo "${WAIT_OUT}"; fail "expected exit 0, got ${WAIT_RC}"; }
grep -qF "Browser deploy marker received (outcome: deployed)" <<< "${WAIT_OUT}" || { echo "${WAIT_OUT}"; fail "missing marker log"; }
echo "✅ PASS: matching_uid_marker_unblocks"

# 2. Stale marker from another UID is ignored until matching marker arrives
echo ""
echo "Test: stale_uid_marker_ignored"
echo "--------------------------------------------"
setup_env
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/.browser"
echo '{"pipelineRunUID":"old-uid","outcome":"deployed"}' > "${S3_ROOT}/test-bucket/restricted-resources/c1/.browser/deploy-outcome.json"
echo '{"metadata":{"uid":"run-uid-1"},"status":{"childReferences":[]}}' > "${STATE_DIR}/pr_default.json"
cat > "${STATE_DIR}/on_pr_call.sh" <<'EOF'
#!/usr/bin/env bash
if [[ "$1" -eq 2 ]]; then
  echo '{"pipelineRunUID":"run-uid-1","outcome":"handed-over"}' > "${S3_ROOT}/test-bucket/restricted-resources/c1/.browser/deploy-outcome.json"
fi
EOF
chmod +x "${STATE_DIR}/on_pr_call.sh"
run_wait
[[ "${WAIT_RC}" -eq 0 ]] || { echo "${WAIT_OUT}"; fail "expected exit 0, got ${WAIT_RC}"; }
grep -qF "Ignoring stale deploy marker from another PipelineRun (UID: old-uid)" <<< "${WAIT_OUT}" || { echo "${WAIT_OUT}"; fail "stale marker not logged"; }
grep -qF "Browser deploy marker received (outcome: handed-over)" <<< "${WAIT_OUT}" || { echo "${WAIT_OUT}"; fail "matching marker not received"; }
echo "✅ PASS: stale_uid_marker_ignored"

# 3. Finished browser TaskRun without marker unblocks cleanly
echo ""
echo "Test: finished_browser_taskrun_unblocks"
echo "--------------------------------------------"
setup_env
echo '{"metadata":{"uid":"run-uid-1"},"status":{"childReferences":[{"pipelineTaskName":"sap-browser-session","kind":"TaskRun","name":"tr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"metadata":{"ownerReferences":[{"uid":"run-uid-1"}]},"status":{"conditions":[{"type":"Succeeded","status":"False"}]}}' > "${STATE_DIR}/tr_default.json"
run_wait
[[ "${WAIT_RC}" -eq 0 ]] || { echo "${WAIT_OUT}"; fail "expected exit 0, got ${WAIT_RC}"; }
grep -qF "sap-browser-session ended with state 'task-failed'" <<< "${WAIT_OUT}" || { echo "${WAIT_OUT}"; fail "missing task-failed log"; }
echo "✅ PASS: finished_browser_taskrun_unblocks"

# 4. Stopping PipelineRun unblocks cleanly
echo ""
echo "Test: stopping_pipelinerun_unblocks"
echo "--------------------------------------------"
setup_env
echo '{"metadata":{"uid":"run-uid-1"},"status":{"conditions":[{"type":"Succeeded","status":"Unknown","reason":"PipelineRunStopping"}],"childReferences":[]}}' > "${STATE_DIR}/pr_default.json"
run_wait
[[ "${WAIT_RC}" -eq 0 ]] || { echo "${WAIT_OUT}"; fail "expected exit 0, got ${WAIT_RC}"; }
grep -qF "sap-browser-session ended with state 'pipeline-stopping'" <<< "${WAIT_OUT}" || { echo "${WAIT_OUT}"; fail "missing pipeline-stopping log"; }
echo "✅ PASS: stopping_pipelinerun_unblocks"

echo ""
echo "✅ ALL TESTS PASSED"
