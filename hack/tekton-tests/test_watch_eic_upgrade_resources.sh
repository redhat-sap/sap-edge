#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh

TASK_YAML=../../.tekton/tasks/ossm3-watch-eic-upgrade-resources-task.yaml

echo "============================================"
echo "Test: ossm3-watch-eic-upgrade-resources"
echo "============================================"

# Create a bundle zip containing apply-restricted-resources.sh.
# Usage: make_bundle_zip DEST_FILE MARKER_LINE [EXIT_CODE]
make_bundle_zip() {
  local DEST_FILE="$1" MARKER_LINE="$2" EXIT_CODE="${3:-0}" WORK
  WORK=$(tmp_dir)
  mkdir -p "$(dirname "${DEST_FILE}")"
  cat > "${WORK}/apply-restricted-resources.sh" <<EOF
#!/usr/bin/env bash
set -euo pipefail
if [[ -z "\${KUBECONFIG:-}" ]]; then
  echo "ERROR: KUBECONFIG must be set for apply-restricted-resources.sh" >&2
  exit 99
fi
printf '%s|%s\n' "${MARKER_LINE}" "\${KUBECONFIG}" >> "${APPLY_LOG}"
exit ${EXIT_CODE}
EOF
  chmod +x "${WORK}/apply-restricted-resources.sh"
  (cd "${WORK}" && zip -q bundle.zip apply-restricted-resources.sh)
  mv "${WORK}/bundle.zip" "${DEST_FILE}"
}

# Run extracted task script with fake oc/kubectl/aws and workspace kubeconfig.
# Usage: run_watcher COMPONENTS SCENARIO_SCRIPT
# Exports before running: S3_ROOT, WS, FAKE_BIN, AWS_LOG, OC_LOG, APPLY_LOG, STATE_DIR
setup_env() {
  TEST_ROOT=$(tmp_dir)
  S3_ROOT="${TEST_ROOT}/s3"
  WS="${TEST_ROOT}/ws"
  FAKE_BIN="${TEST_ROOT}/bin"
  STATE_DIR="${TEST_ROOT}/state"
  AWS_LOG="${TEST_ROOT}/aws.log"
  OC_LOG="${TEST_ROOT}/oc.log"
  APPLY_LOG="${TEST_ROOT}/apply.log"

  mkdir -p "${S3_ROOT}/test-bucket" "${WS}" "${FAKE_BIN}" "${STATE_DIR}"
  : > "${AWS_LOG}"
  : > "${OC_LOG}"
  : > "${APPLY_LOG}"
  echo "apiVersion: v1" > "${WS}/kubeconfig"
  echo "0" > "${STATE_DIR}/pr_calls"

  cat > "${FAKE_BIN}/aws" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf '%s\n' "$*" >> "${AWS_LOG}"
CMD="$1"
SUB="$2"
shift 2

if [[ "${CMD}" == "s3" && "${SUB}" == "ls" ]]; then
  URI="$1"
  BUCKET="${URI#s3://}"
  BUCKET="${BUCKET%%/*}"
  PREFIX="${URI#s3://${BUCKET}/}"
  PREFIX="${PREFIX%/}"
  DIR="${S3_ROOT}/${BUCKET}/${PREFIX}"
  if [[ ! -d "${DIR}" ]]; then
    exit 1
  fi
  FOUND=0
  while IFS= read -r F; do
    [[ -n "${F}" ]] || continue
    REL="${F#"${S3_ROOT}/${BUCKET}/"}"
    printf '2026-11-29 12:00:00 123 %s\n' "${REL}"
    FOUND=1
  done < <(find "${DIR}" -type f -name '*.zip' | sort)
  if [[ "${FOUND}" -eq 0 ]]; then
    exit 1
  fi
  exit 0
fi

if [[ "${CMD}" == "s3" && "${SUB}" == "cp" ]]; then
  SRC="$1"
  DST="$2"
  KEY="${SRC#s3://*/}"
  BUCKET="${SRC#s3://}"
  BUCKET="${BUCKET%%/*}"
  mkdir -p "$(dirname "${DST}")"
  cp "${S3_ROOT}/${BUCKET}/${KEY}" "${DST}"
  exit 0
fi

if [[ "${CMD}" == "s3" && "${SUB}" == "mv" ]]; then
  SRC="$1"
  DST="$2"
  SRC_BUCKET="${SRC#s3://}"; SRC_BUCKET="${SRC_BUCKET%%/*}"
  SRC_KEY="${SRC#s3://${SRC_BUCKET}/}"
  DST_BUCKET="${DST#s3://}"; DST_BUCKET="${DST_BUCKET%%/*}"
  DST_KEY="${DST#s3://${DST_BUCKET}/}"
  mkdir -p "$(dirname "${S3_ROOT}/${DST_BUCKET}/${DST_KEY}")"
  mv "${S3_ROOT}/${SRC_BUCKET}/${SRC_KEY}" "${S3_ROOT}/${DST_BUCKET}/${DST_KEY}"
  exit 0
fi

if [[ "${CMD}" == "s3api" && "${SUB}" == "put-object" ]]; then
  BUCKET=""
  KEY=""
  while [[ $# -gt 0 ]]; do
    case "$1" in
      --bucket) BUCKET="$2"; shift 2 ;;
      --key) KEY="$2"; shift 2 ;;
      *) shift ;;
    esac
  done
  if [[ "${KEY}" == */ ]]; then
    mkdir -p "${S3_ROOT}/${BUCKET}/${KEY}"
  else
    mkdir -p "$(dirname "${S3_ROOT}/${BUCKET}/${KEY}")"
    : > "${S3_ROOT}/${BUCKET}/${KEY}"
  fi
  exit 0
fi

echo "unexpected aws args: ${CMD} ${SUB} $*" >&2
exit 1
EOF
  chmod +x "${FAKE_BIN}/aws"

  cat > "${FAKE_BIN}/oc" <<'EOF'
#!/usr/bin/env bash
set -euo pipefail
printf 'KUBECONFIG=%s|%s\n' "${KUBECONFIG:-}" "$*" >> "${OC_LOG}"

if [[ "$*" == "get nodes" ]]; then
  if [[ "${KUBECONFIG:-}" != "${EXPECTED_TARGET_KC}" ]]; then
    echo "ERROR: oc get nodes expected KUBECONFIG=${EXPECTED_TARGET_KC}, got ${KUBECONFIG:-}" >&2
    exit 1
  fi
  echo "node-1 Ready"
  exit 0
fi

if [[ -n "${KUBECONFIG:-}" ]]; then
  echo "ERROR: pipeline cluster oc query unexpectedly had KUBECONFIG=${KUBECONFIG}" >&2
  exit 1
fi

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

if [[ "$*" == *"get customrun"* ]]; then
  CALL=$(cat "${STATE_DIR}/pr_calls")
  if [[ -f "${STATE_DIR}/cr_${CALL}.json" ]]; then
    cat "${STATE_DIR}/cr_${CALL}.json"
  elif [[ -f "${STATE_DIR}/cr_default.json" ]]; then
    cat "${STATE_DIR}/cr_default.json"
  else
    echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}]}}'
  fi
  exit 0
fi

echo "unexpected oc args: $*" >&2
exit 1
EOF
  chmod +x "${FAKE_BIN}/oc"
  cp "${FAKE_BIN}/oc" "${FAKE_BIN}/kubectl"
}

run_watcher() {
  local COMPONENTS="$1"
  local SCRIPT
  SCRIPT=$(tmp_file)
  python3 -I extract_task_script.py "${TASK_YAML}" \
    --workspace-dir "source=${WS}" \
    --namespace test-ns \
    --param hostedClusterName=test-cluster \
    --param useWorkspaceKubeconfig=true \
    --param s3Prefix=restricted-resources/c1/ \
    --param components="${COMPONENTS}" \
    --param pipelineRun=test-pr \
    --param approvalTaskName=approval-second-test-round \
    --param pollSeconds=0 \
    --drop '# Install required tools' 'aws --version' \
    > "${SCRIPT}"

  set +e
  WATCH_OUT=$(KUBECONFIG="" PATH="${FAKE_BIN}:${PATH}" \
    BUCKET_NAME=test-bucket BUCKET_HOST=s3.example.test BUCKET_PORT=443 \
    S3_ROOT="${S3_ROOT}" STATE_DIR="${STATE_DIR}" \
    EXPECTED_TARGET_KC="${WS}/kubeconfig" \
    AWS_LOG="${AWS_LOG}" OC_LOG="${OC_LOG}" APPLY_LOG="${APPLY_LOG}" \
    bash "${SCRIPT}" 2>&1)
  WATCH_RC=$?
  set -e
}

# ----------------------------------------------------------------------------
# Test 1: exits_cleanly_on_approval_when_no_zip
# ----------------------------------------------------------------------------
echo ""
echo "Test: exits_cleanly_on_approval_when_no_zip"
echo "--------------------------------------------"

setup_env
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}],"childReferences":[{"pipelineTaskName":"approval-second-test-round","kind":"CustomRun","name":"cr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}]}}' > "${STATE_DIR}/cr_1.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"True"}]}}' > "${STATE_DIR}/cr_default.json"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (approved; applied 0 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "missing finished summary"; }
[[ ! -s "${APPLY_LOG}" ]] || fail "apply should not have been called"
echo "✅ PASS: exits_cleanly_on_approval_when_no_zip"

# ----------------------------------------------------------------------------
# Test 2: exits_cleanly_on_rejection
# ----------------------------------------------------------------------------
echo ""
echo "Test: exits_cleanly_on_rejection"
echo "--------------------------------------------"

setup_env
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}],"childReferences":[{"pipelineTaskName":"approval-second-test-round","kind":"CustomRun","name":"cr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"False"}]}}' > "${STATE_DIR}/cr_default.json"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (rejected; applied 0 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "expected rejected state"; }
echo "✅ PASS: exits_cleanly_on_rejection"

# ----------------------------------------------------------------------------
# Test 3: exits_cleanly_on_pipeline_stopping
# ----------------------------------------------------------------------------
echo ""
echo "Test: exits_cleanly_on_pipeline_stopping"
echo "--------------------------------------------"

setup_env
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown","reason":"PipelineRunStopping"}]}}' > "${STATE_DIR}/pr_default.json"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (pipeline-stopping; applied 0 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "expected pipeline-stopping state"; }
echo "✅ PASS: exits_cleanly_on_pipeline_stopping"

# ----------------------------------------------------------------------------
# Test 4: applies_upgrade_zip_writes_marker_and_archives
# ----------------------------------------------------------------------------
echo ""
echo "Test: applies_upgrade_zip_writes_marker_and_archives"
echo "--------------------------------------------"

setup_env
ZIP_NAME="restricted-resources-Edge_Integration_Cell-8.50.0.zip"
make_bundle_zip "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell/${ZIP_NAME}" "eic-upgrade-1"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}],"childReferences":[{"pipelineTaskName":"approval-second-test-round","kind":"CustomRun","name":"cr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"True"}]}}' > "${STATE_DIR}/cr_default.json"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (approved; applied 1 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "expected 1 applied bundle"; }
grep -qF "eic-upgrade-1|${WS}/kubeconfig" "${APPLY_LOG}" || { cat "${APPLY_LOG}"; fail "apply script did not receive TARGET_KUBECONFIG"; }
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/.applied/${ZIP_NAME}" ]] || fail "missing .applied/${ZIP_NAME} marker"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/archive/${ZIP_NAME}" ]] || fail "zip not moved to archive/"
[[ ! -f "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell/${ZIP_NAME}" ]] || fail "zip still present in edge-icell/"
[[ -d "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell" ]] || fail "edge-icell folder marker not recreated"
echo "✅ PASS: applies_upgrade_zip_writes_marker_and_archives"

# ----------------------------------------------------------------------------
# Test 5: multiple_cells_sequential_upgrades
# ----------------------------------------------------------------------------
echo ""
echo "Test: multiple_cells_sequential_upgrades"
echo "--------------------------------------------"

setup_env
ZIP1="restricted-resources-Edge_Integration_Cell-8.50.0-cell1.zip"
ZIP2="restricted-resources-Edge_Integration_Cell-8.50.0-cell2.zip"
make_bundle_zip "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell-1/${ZIP1}" "cell-1"
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell-2"

echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}],"childReferences":[{"pipelineTaskName":"approval-second-test-round","kind":"CustomRun","name":"cr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}]}}' > "${STATE_DIR}/cr_1.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"True"}]}}' > "${STATE_DIR}/cr_default.json"

cat > "${STATE_DIR}/on_pr_call.sh" <<EOF
#!/usr/bin/env bash
if [[ "\$1" -eq 1 ]]; then
  WORK=\$(mktemp -d)
  cat > "\${WORK}/apply-restricted-resources.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
printf '%s|%s\n' "cell-2" "\${KUBECONFIG}" >> "${APPLY_LOG}"
EOS
  chmod +x "\${WORK}/apply-restricted-resources.sh"
  (cd "\${WORK}" && zip -q "${ZIP2}" apply-restricted-resources.sh)
  mv "\${WORK}/${ZIP2}" "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell-2/${ZIP2}"
  rm -rf "\${WORK}"
fi
EOF
chmod +x "${STATE_DIR}/on_pr_call.sh"

run_watcher "edge-icell-1 edge-icell-2"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (approved; applied 2 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "expected 2 applied bundles"; }
grep -qF "cell-1|${WS}/kubeconfig" "${APPLY_LOG}" || fail "cell-1 not applied"
grep -qF "cell-2|${WS}/kubeconfig" "${APPLY_LOG}" || fail "cell-2 not applied"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/.applied/${ZIP1}" ]] || fail "missing .applied/${ZIP1}"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/.applied/${ZIP2}" ]] || fail "missing .applied/${ZIP2}"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/archive/${ZIP1}" ]] || fail "${ZIP1} not archived"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/archive/${ZIP2}" ]] || fail "${ZIP2} not archived"
echo "✅ PASS: multiple_cells_sequential_upgrades"

# ----------------------------------------------------------------------------
# Test 6: apply_failure_does_not_mark_or_archive
# ----------------------------------------------------------------------------
echo ""
echo "Test: apply_failure_does_not_mark_or_archive"
echo "--------------------------------------------"

setup_env
ZIP_FAIL="restricted-resources-Edge_Integration_Cell-8.50.0.zip"
make_bundle_zip "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell/${ZIP_FAIL}" "failing-bundle" 1
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}]}}' > "${STATE_DIR}/pr_default.json"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -ne 0 ]] || { echo "${WATCH_OUT}"; fail "expected non-zero rc on apply failure"; }
[[ ! -f "${S3_ROOT}/test-bucket/restricted-resources/c1/.applied/${ZIP_FAIL}" ]] || fail ".applied marker must not be written on failure"
[[ ! -f "${S3_ROOT}/test-bucket/restricted-resources/c1/archive/${ZIP_FAIL}" ]] || fail "zip must not be archived on failure"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell/${ZIP_FAIL}" ]] || fail "zip must remain in edge-icell/ on failure"
echo "✅ PASS: apply_failure_does_not_mark_or_archive"

# ----------------------------------------------------------------------------
# Test 7: final_drain_applies_zip_uploaded_just_before_approval
# ----------------------------------------------------------------------------
echo ""
echo "Test: final_drain_applies_zip_uploaded_just_before_approval"
echo "--------------------------------------------"

setup_env
mkdir -p "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell"
ZIP_DRAIN="restricted-resources-Edge_Integration_Cell-8.51.0.zip"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"Unknown"}],"childReferences":[{"pipelineTaskName":"approval-second-test-round","kind":"CustomRun","name":"cr-1"}]}}' > "${STATE_DIR}/pr_default.json"
echo '{"status":{"conditions":[{"type":"Succeeded","status":"True"}]}}' > "${STATE_DIR}/cr_default.json"

cat > "${STATE_DIR}/on_pr_call.sh" <<EOF
#!/usr/bin/env bash
if [[ "\$1" -eq 1 ]]; then
  WORK=\$(mktemp -d)
  cat > "\${WORK}/apply-restricted-resources.sh" <<'EOS'
#!/usr/bin/env bash
set -euo pipefail
printf '%s|%s\n' "final-drain" "\${KUBECONFIG}" >> "${APPLY_LOG}"
EOS
  chmod +x "\${WORK}/apply-restricted-resources.sh"
  (cd "\${WORK}" && zip -q "${ZIP_DRAIN}" apply-restricted-resources.sh)
  mv "\${WORK}/${ZIP_DRAIN}" "${S3_ROOT}/test-bucket/restricted-resources/c1/edge-icell/${ZIP_DRAIN}"
  rm -rf "\${WORK}"
fi
EOF
chmod +x "${STATE_DIR}/on_pr_call.sh"

run_watcher "edge-icell"
[[ "${WATCH_RC}" -eq 0 ]] || { echo "${WATCH_OUT}"; fail "expected rc 0, got ${WATCH_RC}"; }
grep -qF "Watch finished (approved; applied 1 bundle(s))" <<< "${WATCH_OUT}" || { echo "${WATCH_OUT}"; fail "expected final drain to apply 1 bundle"; }
grep -qF "final-drain|${WS}/kubeconfig" "${APPLY_LOG}" || fail "final drain bundle not applied"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/.applied/${ZIP_DRAIN}" ]] || fail "missing .applied/${ZIP_DRAIN}"
[[ -f "${S3_ROOT}/test-bucket/restricted-resources/c1/archive/${ZIP_DRAIN}" ]] || fail "${ZIP_DRAIN} not archived after final drain"
echo "✅ PASS: final_drain_applies_zip_uploaded_just_before_approval"

echo ""
echo "✅ ALL TESTS PASSED"
