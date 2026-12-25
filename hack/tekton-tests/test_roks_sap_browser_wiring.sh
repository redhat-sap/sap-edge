#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
#
# SPDX-License-Identifier: Apache-2.0
# cspell:words benv findall isfile noqa PWDEBUG repr returncode rstrip splitlines

set -euo pipefail

cd "$(dirname "$0")"
# shellcheck source=./lib.sh disable=SC1091
source lib.sh

echo "============================================"
echo "Test: roks-sap-browser task and ROKS pipeline wiring"
echo "============================================"

TASK=../../.tekton/tasks/roks-sap-browser-task.yaml
HCP_TASK=../../.tekton/tasks/hcp-sap-browser-task.yaml
PIPELINE=../../.tekton/pipelines/roks-ossm3-single-eic-validation-pipeline.yaml
RUN_FILE=../../.tekton/roks-ossm3-single-eic-validation-run.yaml
EXAMPLE_RUN_FILE=../../.tekton-examples/roks-ossm3-single-eic-validation-run.yaml
ROKS_ENTRY=../../hack/sap-browser/roks-pipeline.mjs
SESSION_CODE=../../hack/sap-browser/browser-session.mjs

[[ -f "${TASK}" ]] || fail "${TASK} not found"

# Test case: task_definition
echo ""
echo "Test: task_definition"
echo "--------------------------------------------"
python3 -I - "${TASK}" "${HCP_TASK}" "${ROKS_ENTRY}" "${SESSION_CODE}" <<'PY'
import re
import sys
import yaml


def load_task(path):
    with open(path, encoding="utf-8") as f:
        return next(d for d in yaml.safe_load_all(f) if d and d.get("kind") == "Task")


task = load_task(sys.argv[1])
hcp = load_task(sys.argv[2])
# roks-pipeline.mjs and the shared session code it runs (browser-session.mjs)
entry_source = ""
for path in sys.argv[3:]:
    with open(path, encoding="utf-8") as f:
        entry_source += f.read()

errors = []
MISSING = object()
spec = task["spec"]

if task["metadata"]["name"] != "roks-sap-browser":
    errors.append("task must be named roks-sap-browser")

params = {p["name"]: p.get("default", MISSING) for p in spec["params"]}
expected_params = {
    "mode": MISSING,
    "phase": MISSING,
    "runnerImage": MISSING,
    "oauthProxyImage": "registry.redhat.io/openshift4/ose-oauth-proxy-rhel9:v4.20",
    "elmUrl": "",
    "elmUrlSecretName": "sap-elm-url",
    "pipelineRun": MISSING,
    "pipelineRunUID": MISSING,
    "clusterName": MISSING,
    "deploymentNamePrefix": MISSING,
    "eicSolution": MISSING,
    "eicKeyAlias": MISSING,
    "eicInstallVersion": "",
    "eicUpgradeVersion": "",
    "sharedFsStorageClass": "",
    "highAvailability": "false",
    "obcName": MISSING,
    "roksCredentialsSecretName": MISSING,
    "hubKubeconfigSecretName": MISSING,
    "clusterEdgeNodeId": "",
    "runnerServiceAccount": "hcp-sap-browser-runner",
    "sessionMinutes": "",
    "loginMinutes": "",
    "diagnosticSeconds": "5",
    "keepAliveMinutes": "10",
    "skipTeardown": "false",
    "slackNotify": "false",
    "autoApprove": "false",
}
if params.keys() != expected_params.keys():
    errors.append(f"params differ: {sorted(params)} vs {sorted(expected_params)}")
for name, default in expected_params.items():
    if name in params and params[name] is not default and params[name] != default:
        errors.append(f"param {name}: default should be {'<none>' if default is MISSING else repr(default)}, got {params[name]!r}")

expected_results = ["outcome", "deployOutcome", "upgradeOutcome", "teardownOutcome"]
if [r["name"] for r in spec.get("results", [])] != expected_results:
    errors.append(f"expected results {expected_results}, got {[r['name'] for r in spec.get('results', [])]}")

workspaces = spec.get("workspaces", [])
if [w["name"] for w in workspaces] != ["source"]:
    errors.append("expected exactly the workspace 'source'")
elif not (workspaces[0].get("readOnly") is True and workspaces[0].get("optional") is True):
    errors.append("workspace 'source' must be readOnly and optional (as hcp-sap-browser)")

# Memory volumes as hcp-sap-browser, plus memory-only storage for the cookie secret
volumes = {v["name"]: v for v in spec.get("volumes", [])}
for v in hcp["spec"]["volumes"]:
    if volumes.get(v["name"]) != v:
        errors.append(f"volume {v['name']} must match hcp-sap-browser: {volumes.get(v['name'])}")
for name, v in volumes.items():
    empty_dir = v.get("emptyDir") or {}
    if empty_dir.get("medium") != "Memory" or not empty_dir.get("sizeLimit"):
        errors.append(f"volume {name} must be a size-limited Memory emptyDir")

steps = spec["steps"]
hcp_step = hcp["spec"]["steps"][0]
if [s["name"] for s in steps] != ["browser"]:
    errors.append("expected exactly one step named 'browser' (the hand-over message uses -c step-browser)")
step = steps[0]
if step.get("image") != "$(params.runnerImage)":
    errors.append("step image must be $(params.runnerImage)")
if "command" in step or "args" in step:
    errors.append("step must use script, not command/args")
for key in ("securityContext", "computeResources", "volumeMounts"):
    if step.get(key) != hcp_step.get(key):
        errors.append(f"step {key} must match hcp-sap-browser: {step.get(key)}")
if step.get("onError"):
    errors.append("the script itself must exit 0 except unconfirmed auto cleanup; no onError")

script = step.get("script", "")
if "set -euo pipefail" not in script:
    errors.append("script must use set -euo pipefail")
if "set -x" in script:
    errors.append("script must not use set -x")
if 'dumb-init -- bash "${SAP_BROWSER_ENTRYPOINT:-/opt/sap-browser/entrypoint.sh}"' not in script:
    errors.append("script must run the entrypoint under dumb-init (resolved via PATH)")

env = {e["name"]: e for e in step.get("env", [])}
expected_values = {
    "SAP_BROWSER_ACCESS": "route",
    "SAP_BROWSER_ENTRY": "roks-pipeline.mjs",
    "SAP_BROWSER_SOURCE_BOUND": "$(workspaces.source.bound)",
    "SAP_BROWSER_SOURCE": "$(workspaces.source.path)",
    "SAP_BROWSER_SLACK_NOTIFY": "$(params.slackNotify)",
    "SAP_BROWSER_MODE": "$(params.mode)",
    "SAP_BROWSER_PHASE": "$(params.phase)",
    "SAP_ELM_URL": "$(params.elmUrl)",
    "PIPELINE_NAMESPACE": "$(context.taskRun.namespace)",
    "PIPELINE_RUN": "$(params.pipelineRun)",
    "PIPELINE_RUN_UID": "$(params.pipelineRunUID)",
    "CLUSTER_NAME": "$(params.clusterName)",
    "TASKRUN_NAME": "$(context.taskRun.name)",
    "RUNNER_SERVICE_ACCOUNT": "$(params.runnerServiceAccount)",
    "S3_PREFIX": "restricted-resources/$(params.clusterName)/",
    "DEPLOYMENT_NAME_PREFIX": "$(params.deploymentNamePrefix)",
    "HIGH_AVAILABILITY": "$(params.highAvailability)",
    "SAP_EIC_SOLUTION": "$(params.eicSolution)",
    "SAP_EIC_KEY_ALIAS": "$(params.eicKeyAlias)",
    "SAP_EIC_INSTALL_VERSION": "$(params.eicInstallVersion)",
    "SAP_EIC_UPGRADE_VERSION": "$(params.eicUpgradeVersion)",
    "SHARED_FS_STORAGE_CLASS": "$(params.sharedFsStorageClass)",
    "CLUSTER_EDGE_NODE_ID": "$(params.clusterEdgeNodeId)",
    "HUB_KUBECONFIG_SECRET_NAME": "$(params.hubKubeconfigSecretName)",
    "SAP_BROWSER_SESSION_MINUTES": "$(params.sessionMinutes)",
    "SAP_BROWSER_LOGIN_MINUTES": "$(params.loginMinutes)",
    "SAP_MPL_DIAGNOSTIC_SECONDS": "$(params.diagnosticSeconds)",
    "SAP_BROWSER_KEEP_ALIVE_MINUTES": "$(params.keepAliveMinutes)",
    "SKIP_TEARDOWN": "$(params.skipTeardown)",
    "SAP_BROWSER_AUTO_APPROVE": "$(params.autoApprove)",
    "SAP_BROWSER_RESULT_PATH": "$(results.outcome.path)",
    "SAP_BROWSER_DEPLOY_OUTCOME_PATH": "$(results.deployOutcome.path)",
    "SAP_BROWSER_UPGRADE_OUTCOME_PATH": "$(results.upgradeOutcome.path)",
    "SAP_BROWSER_TEARDOWN_OUTCOME_PATH": "$(results.teardownOutcome.path)",
}
field_refs = {"POD_NAME": "metadata.name", "POD_UID": "metadata.uid",
              "POD_SERVICE_ACCOUNT": "spec.serviceAccountName"}
secret_refs = {
    "AWS_ACCESS_KEY_ID": ("$(params.obcName)", "AWS_ACCESS_KEY_ID", False),
    "AWS_SECRET_ACCESS_KEY": ("$(params.obcName)", "AWS_SECRET_ACCESS_KEY", False),
    "POSTGRES_ADMIN_PASSWORD": ("$(params.roksCredentialsSecretName)", "POSTGRES_ADMIN_PASSWORD", True),
    "SAP_ELM_URL_FROM_SECRET": ("$(params.elmUrlSecretName)", "url", True),
    "SAP_BROWSER_SLACK_WEBHOOK": ("slack-webhook", "webhook-url", True),
}
configmap_refs = {
    "BUCKET_HOST": ("$(params.obcName)", "BUCKET_HOST"),
    "BUCKET_PORT": ("$(params.obcName)", "BUCKET_PORT"),
    "BUCKET_NAME": ("$(params.obcName)", "BUCKET_NAME"),
}
optional_configmap_refs = {
    "SAP_BROWSER_ARTIFACTS": ("sap-browser-config", "artifacts"),
    "SAP_BROWSER_SLACK_MEMBER_ID": ("sap-browser-config", "slackMemberId"),
}
for name, value in expected_values.items():
    if env.get(name) != {"name": name, "value": value}:
        errors.append(f"env {name} should be {value!r}, got {env.get(name)}")
for name, path in field_refs.items():
    if env.get(name) != {"name": name, "valueFrom": {"fieldRef": {"fieldPath": path}}}:
        errors.append(f"env {name} should come from fieldRef {path}, got {env.get(name)}")
for name, (secret, key, optional) in secret_refs.items():
    ref = {"name": secret, "key": key}
    if optional:
        ref["optional"] = True
    if env.get(name) != {"name": name, "valueFrom": {"secretKeyRef": ref}}:
        errors.append(f"env {name} should come from secretKeyRef {ref}, got {env.get(name)}")
for name, (configmap, key) in configmap_refs.items():
    if env.get(name) != {"name": name, "valueFrom": {"configMapKeyRef": {"name": configmap, "key": key}}}:
        errors.append(f"env {name} should come from configMapKeyRef {configmap}/{key}, got {env.get(name)}")
for name, (configmap, key) in optional_configmap_refs.items():
    if env.get(name) != {"name": name, "valueFrom": {"configMapKeyRef": {"name": configmap, "key": key, "optional": True}}}:
        errors.append(f"env {name} should come from optional configMapKeyRef {configmap}/{key}, got {env.get(name)}")

expected_names = set(expected_values) | set(field_refs) | set(secret_refs) | set(configmap_refs) | set(optional_configmap_refs)
if set(env) != expected_names:
    errors.append(f"unexpected/missing env: extra {sorted(set(env) - expected_names)}, missing {sorted(expected_names - set(env))}")

# Every variable roks-pipeline.mjs (and the shared session code) reads must be
# set by the task, except the session dir (entrypoint.sh) and the debug
# switches it refuses.
read_by_entry = set(re.findall(r"\benv\.([A-Z][A-Z0-9_]*)", entry_source))
for line in entry_source.splitlines():
    if re.search(r"for \(const key of \[", line):
        read_by_entry.update(re.findall(r"'([A-Z][A-Z0-9_]*)'", line))
not_from_task = {"SAP_BROWSER_SESSION_DIR", "PWDEBUG", "DEBUG"}
missing = sorted(read_by_entry - not_from_task - set(env))
if missing:
    errors.append(f"roks-pipeline.mjs reads env the task does not set: {missing}")
if len(read_by_entry) < 25:
    errors.append(f"env scan of roks-pipeline.mjs found too few names: {sorted(read_by_entry)}")

if errors:
    print("\n".join(errors))
    sys.exit(1)
PY
echo "✅ PASS: task_definition"

# Test case: oauth_proxy_sidecar
echo ""
echo "Test: oauth_proxy_sidecar"
echo "--------------------------------------------"
SIDECAR_DIR=$(tmp_dir)
python3 -I - "${TASK}" "${SIDECAR_DIR}" <<'PY'
import os
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    task = next(d for d in yaml.safe_load_all(f) if d and d.get("kind") == "Task")
out_dir = sys.argv[2]

errors = []
spec = task["spec"]
sidecars = spec.get("sidecars", [])
if [s["name"] for s in sidecars] != ["oauth-proxy"]:
    print("expected exactly one sidecar named 'oauth-proxy'")
    sys.exit(1)
sidecar = sidecars[0]
if sidecar.get("image") != "$(params.oauthProxyImage)":
    errors.append("sidecar image must be $(params.oauthProxyImage)")

sar = '--openshift-sar={"namespace":"$(context.taskRun.namespace)","resource":"pods","subresource":"portforward","verb":"create"}'
args = sidecar.get("args", [])
if sar not in args:
    errors.append(f"sidecar args must contain exactly {sar}")
cookie_args = [a for a in args if a.startswith("--cookie-secret-file=")]
if len(cookie_args) != 1:
    errors.append(f"expected one --cookie-secret-file arg, got {cookie_args}")
    cookie_file = None
else:
    cookie_file = cookie_args[0].split("=", 1)[1]
expected_args = [
    "--provider=openshift",
    "--http-address=:4180",
    "--https-address=",
    "--upstream=http://127.0.0.1:6080",
    "--openshift-service-account=$(params.runnerServiceAccount)",
    f"--cookie-secret-file={cookie_file}",
    "--cookie-secure=true",
    "--skip-provider-button",
    "--pass-access-token=false",
    "--email-domain=*",
    sar,
]
if args != expected_args:
    errors.append(f"sidecar args differ:\n  got      {args}\n  expected {expected_args}")

command = sidecar.get("command", [])
if command[:2] != ["/bin/bash", "-c"] or len(command) != 4:
    errors.append(f"sidecar command must be [/bin/bash, -c, <script>, <name>], got {command}")
    script = ""
else:
    script = command[2]
for needle in ("set -euo pipefail", "/dev/urandom", 'oauth-proxy "$@" || status=$?', "exit 0"):
    if needle not in script:
        errors.append(f"sidecar script must contain {needle!r}")
if "exec " in script:
    errors.append("sidecar script must run oauth-proxy as a child, not exec it")

volumes = {v["name"]: v for v in spec.get("volumes", [])}
mounts = sidecar.get("volumeMounts", [])
if cookie_file:
    if cookie_file not in script:
        errors.append(f"sidecar script must write the cookie secret to {cookie_file}")
    holders = [m for m in mounts if cookie_file.startswith(m["mountPath"].rstrip("/") + "/")]
    if len(holders) != 1:
        errors.append(f"cookie secret file {cookie_file} must sit in one sidecar volume mount, got {mounts}")
    else:
        volume = volumes.get(holders[0]["name"], {})
        if (volume.get("emptyDir") or {}).get("medium") != "Memory":
            errors.append(f"cookie volume {holders[0]['name']} must be a Memory emptyDir")
        step_mounts = {m["name"] for m in spec["steps"][0].get("volumeMounts", [])}
        if holders[0]["name"] in step_mounts:
            errors.append("the browser step must not mount the cookie volume")

if sidecar.get("securityContext") != spec["steps"][0].get("securityContext"):
    errors.append("sidecar securityContext must match the browser step")

if errors:
    print("\n".join(errors))
    sys.exit(1)

with open(os.path.join(out_dir, "script.sh"), "w", encoding="utf-8") as f:
    f.write(script.replace(cookie_file, os.path.join(out_dir, "cookie-secret")))
with open(os.path.join(out_dir, "args"), "w", encoding="utf-8") as f:
    f.write("\n".join(args) + "\n")
PY

mkdir "${SIDECAR_DIR}/bin"
cat > "${SIDECAR_DIR}/bin/oauth-proxy" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$@" > "${FAKE_OAUTH_PROXY_ARGS}"
exit "${FAKE_OAUTH_PROXY_EXIT:-0}"
EOF
chmod +x "${SIDECAR_DIR}/bin/oauth-proxy"
SIDECAR_ARGS=()
while IFS= read -r ARG; do SIDECAR_ARGS+=("${ARG}"); done < "${SIDECAR_DIR}/args"
FAKE_OAUTH_PROXY_ARGS="${SIDECAR_DIR}/received-args" PATH="${SIDECAR_DIR}/bin:${PATH}" \
  bash -c "$(cat "${SIDECAR_DIR}/script.sh")" oauth-proxy "${SIDECAR_ARGS[@]}" 2>/dev/null \
  || fail "sidecar script failed"
cmp -s "${SIDECAR_DIR}/args" "${SIDECAR_DIR}/received-args" \
  || fail "oauth-proxy did not receive the sidecar args unchanged: $(cat "${SIDECAR_DIR}/received-args")"
COOKIE="${SIDECAR_DIR}/cookie-secret"
[[ -s "${COOKIE}" ]] || fail "cookie secret not written"
[[ "$(wc -c < "${COOKIE}" | tr -d ' ')" -ge 32 ]] || fail "cookie secret shorter than 32 characters"
[[ "$(tr -d 'A-Za-z0-9+/=' < "${COOKIE}")" == "" ]] || fail "cookie secret must be printable base64 without a newline"
COOKIE_MODE=$(stat -c '%a' "${COOKIE}" 2>/dev/null || stat -f '%Lp' "${COOKIE}")
[[ "${COOKIE_MODE}" == "600" ]] || fail "cookie secret mode should be 600, got ${COOKIE_MODE}"
FIRST_COOKIE=$(cat "${COOKIE}")
rm -f "${COOKIE}"
FAKE_OAUTH_PROXY_ARGS="${SIDECAR_DIR}/received-args" PATH="${SIDECAR_DIR}/bin:${PATH}" \
  bash -c "$(cat "${SIDECAR_DIR}/script.sh")" oauth-proxy "${SIDECAR_ARGS[@]}" 2>/dev/null \
  || fail "sidecar script failed on the second run"
[[ "$(cat "${COOKIE}")" != "${FIRST_COOKIE}" ]] || fail "cookie secret must be random per start"

SIDECAR_RC=0
SIDECAR_ERR=$(FAKE_OAUTH_PROXY_EXIT=7 FAKE_OAUTH_PROXY_ARGS="${SIDECAR_DIR}/received-args" PATH="${SIDECAR_DIR}/bin:${PATH}" \
  bash -c "$(cat "${SIDECAR_DIR}/script.sh")" oauth-proxy "${SIDECAR_ARGS[@]}" 2>&1 >/dev/null) || SIDECAR_RC=$?
[[ "${SIDECAR_RC}" -eq 0 ]] || fail "sidecar must exit 0 when oauth-proxy fails, got ${SIDECAR_RC}"
grep -qF "oauth-proxy exited with status 7" <<< "${SIDECAR_ERR}" || fail "sidecar must log the oauth-proxy status, got: ${SIDECAR_ERR}"

SIDECAR_RC=0
SIDECAR_ERR=$(FAKE_OAUTH_PROXY_ARGS="${SIDECAR_DIR}/received-args" PATH="${SIDECAR_DIR}/bin:${PATH}" \
  bash -c "$(sed "s|${SIDECAR_DIR}/cookie-secret|${SIDECAR_DIR}/missing-dir/cookie-secret|" "${SIDECAR_DIR}/script.sh")" \
  oauth-proxy "${SIDECAR_ARGS[@]}" 2>&1 >/dev/null) || SIDECAR_RC=$?
[[ "${SIDECAR_RC}" -eq 0 ]] || fail "sidecar must exit 0 when the cookie secret cannot be written, got ${SIDECAR_RC}"
grep -qF "oauth-proxy not started" <<< "${SIDECAR_ERR}" || fail "sidecar must log why oauth-proxy did not start, got: ${SIDECAR_ERR}"
echo "✅ PASS: oauth_proxy_sidecar"

# Test case: pipeline_wiring
echo ""
echo "Test: pipeline_wiring"
echo "--------------------------------------------"
python3 -I - "${PIPELINE}" ../.. <<'PY'
import os
import re
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    pipeline = yaml.safe_load(f)
repo = sys.argv[2]
spec = pipeline["spec"]
params = {p["name"]: p for p in spec["params"]}
tasks = {t["name"]: t for t in spec["tasks"]}
finally_tasks = {t["name"]: t for t in spec.get("finally", [])}
errors = []
MISSING = object()


def check(cond, msg):
    if not cond:
        errors.append(msg)


expected_params = {
    "sapBrowserMode": "disabled",
    "sapBrowserImage": "",
    "sapElmUrl": "",
    "sapBrowserHA": "false",
    "sapBrowserSessionMinutes": "",
    "sapBrowserLoginMinutes": "",
    "sapMplDiagnosticSeconds": "5",
    "sapBrowserKeepAliveMinutes": "10",
    "oauthProxyImage": "registry.redhat.io/openshift4/ose-oauth-proxy-rhel9:v4.20",
    "sapEicSolution": "Edge Integration Cell (dev)",
    "sapEicKeyAlias": "slv-ic",
    "sapEicInstallVersion": "",
    "sapEicUpgradeVersion": "",
    "sapBrowserSlackNotify": "false",
    "sapBrowserAutoApprove": "true",
    "sapSharedFsStorageClass": "ibmc-vpc-file-500-iops",
}
for name, default in expected_params.items():
    check(name in params, f"pipeline param {name} missing")
    if name in params:
        check(params[name].get("default", MISSING) == default,
              f"pipeline param {name}: default should be {default!r}, got {params[name].get('default')!r}")
mode_description = params.get("sapBrowserMode", {}).get("description", "")
for word in ("disabled", "inspect", "auto"):
    check(word in mode_description, f"sapBrowserMode description must name {word}")

when_enabled = [
    {"input": "$(params.skipElmValidation)", "operator": "in", "values": ["false"]},
    {"input": "$(params.skipEicValidation)", "operator": "in", "values": ["false"]},
    {"input": "$(params.sapBrowserMode)", "operator": "notin", "values": ["disabled"]},
    {"input": "$(tasks.sap-browser-image.results.image)", "operator": "notin", "values": [""]},
]
full_workspace = [{"name": "source", "workspace": "source"}]
helper_code_only = [{"name": "source", "workspace": "source", "subPath": "hack/sap-browser"}]
expected = {
    "sap-browser-image": {
        "taskRef": "sap-browser-image",
        "when": None,
        "runAfter": {"fetch-repository"},
        "params": {
            "skip": "$(params.skipEicValidation)",
            "mode": "$(params.sapBrowserMode)",
            "image": "$(params.sapBrowserImage)",
        },
        "workspaces": full_workspace,
    },
    "sap-browser-access": {
        "taskRef": "roks-sap-browser-access",
        "when": None,
        "runAfter": {"validate-and-get-access", "sap-browser-image"},
        "params": {
            "clusterName": "$(params.clusterName)",
            "mode": "$(params.sapBrowserMode)",
            "browserImage": "$(tasks.sap-browser-image.results.image)",
        },
        "workspaces": full_workspace,
    },
    "sap-browser-session": {
        "taskRef": "roks-sap-browser",
        "when": when_enabled,
        "runAfter": {"sap-browser-access", "registry-access", "prepare-restricted-resources-prefix"},
        "params": {
            "mode": "$(params.sapBrowserMode)",
            "phase": "run",
            "runnerImage": "$(tasks.sap-browser-image.results.image)",
            "oauthProxyImage": "$(params.oauthProxyImage)",
            "elmUrl": "$(params.sapElmUrl)",
            "pipelineRun": "$(context.pipelineRun.name)",
            "pipelineRunUID": "$(context.pipelineRun.uid)",
            "clusterName": "$(params.clusterName)",
            "deploymentNamePrefix": "pr-$(params.pullRequestNumber)",
            "eicSolution": "$(params.sapEicSolution)",
            "eicKeyAlias": "$(params.sapEicKeyAlias)",
            "eicInstallVersion": "$(params.sapEicInstallVersion)",
            "eicUpgradeVersion": "$(params.sapEicUpgradeVersion)",
            "sharedFsStorageClass": "$(params.sapSharedFsStorageClass)",
            "highAvailability": "$(params.sapBrowserHA)",
            "obcName": "$(params.obcName)",
            "roksCredentialsSecretName": "$(params.roksCredentialsSecretName)",
            "hubKubeconfigSecretName": "$(params.hubKubeconfigSecretName)",
            "clusterEdgeNodeId": "$(tasks.sap-browser-access.results.clusterEdgeNodeId)",
            "sessionMinutes": "$(params.sapBrowserSessionMinutes)",
            "loginMinutes": "$(params.sapBrowserLoginMinutes)",
            "diagnosticSeconds": "$(params.sapMplDiagnosticSeconds)",
            "keepAliveMinutes": "$(params.sapBrowserKeepAliveMinutes)",
            "slackNotify": "$(params.sapBrowserSlackNotify)",
            "autoApprove": "$(params.sapBrowserAutoApprove)",
        },
        "workspaces": helper_code_only,
    },
    "wait-sap-browser-deploy": {
        "taskRef": "hcp-wait-sap-browser-deploy",
        "when": when_enabled,
        "runAfter": {"sap-browser-access", "registry-access", "prepare-restricted-resources-prefix"},
        "params": {
            "obcName": "$(params.obcName)",
            "s3Prefix": "restricted-resources/$(params.clusterName)/",
            "pipelineRun": "$(context.pipelineRun.name)",
            "pipelineRunUID": "$(context.pipelineRun.uid)",
            "browserTaskName": "sap-browser-session",
        },
        "workspaces": None,
    },
    "fix-shared-fs-permissions": {
        "taskRef": "roks-fix-shared-fs-permissions",
        "when": [
            {"input": "$(params.skipElmValidation)", "operator": "in", "values": ["false"]},
            {"input": "$(params.skipEicValidation)", "operator": "in", "values": ["false"]},
            {"input": "$(params.sapSharedFsStorageClass)", "operator": "notin", "values": [""]},
            {"input": "$(params.sapBrowserMode)", "operator": "in", "values": ["auto"]},
        ],
        "runAfter": {"configure-mesh-eic"},
        "params": {
            "clusterName": "$(params.clusterName)",
            "sharedFsStorageClass": "$(params.sapSharedFsStorageClass)",
            "pipelineRun": "$(context.pipelineRun.name)",
            "browserTaskName": "sap-browser-session",
        },
        "workspaces": full_workspace,
    },
}
for name, want in expected.items():
    task = tasks.get(name)
    check(task is not None, f"task {name} missing")
    if task is None:
        continue
    check(task.get("taskRef") == {"name": want["taskRef"]}, f"{name}: taskRef should be {want['taskRef']}, got {task.get('taskRef')}")
    check(task.get("when") == want["when"], f"{name}: when should be {want['when']}, got {task.get('when')}")
    check(set(task.get("runAfter", [])) == want["runAfter"], f"{name}: runAfter should be {sorted(want['runAfter'])}, got {task.get('runAfter')}")
    got_params = {p["name"]: p["value"] for p in task.get("params", [])}
    check(got_params == want["params"], f"{name}: params differ:\n  got      {got_params}\n  expected {want['params']}")
    check(task.get("workspaces") == want["workspaces"],
          f"{name}: workspaces should be {want['workspaces']}, got {task.get('workspaces')}")
    check("retries" not in task, f"{name}: no retries (a rerun could repeat SAP actions)")
    check("timeout" not in task, f"{name}: no task timeout")

check("sap-browser-deploy" not in tasks, "legacy sap-browser-deploy must be replaced by sap-browser-session")
check("sap-browser-teardown" not in tasks, "legacy sap-browser-teardown must be replaced by sap-browser-session")

preflight_params = {p["name"]: p["value"] for p in tasks["preflight-check"].get("params", [])}
check(preflight_params.get("allowExternalServicesInAutoMode") == "true",
      f"preflight-check must set allowExternalServicesInAutoMode: \"true\" for ROKS external DBs, got {preflight_params}")
with open(os.path.join(repo, ".tekton", "tasks", "ossm3-preflight-check-task.yaml"), encoding="utf-8") as f:
    preflight_task = yaml.safe_load(f)["spec"]
guard_script = preflight_task["steps"][0]["script"].split("OBC_NAME=")[0]
import subprocess
for allow, want_rc in (("true", 0), ("false", 1)):
    proc = subprocess.run(
        ["bash", "-c", guard_script],
        env={"SAP_BROWSER_MODE": "auto", "SKIP_EIC": "false", "EXTERNAL": "true/true/false", "ALLOW_EXTERNAL_IN_AUTO": allow},
        capture_output=True,
    )
    check(proc.returncode == want_rc, f"preflight guard with ALLOW_EXTERNAL_IN_AUTO={allow}: expected rc {want_rc}, got {proc.returncode}")

check(set(tasks["approval-elm-eic-iflow-deployed"].get("runAfter", [])) == {
    "configure-mesh-eic", "registry-access", "wait-sap-browser-deploy", "fix-shared-fs-permissions",
}, f"unexpected approval-elm-eic-iflow-deployed runAfter: {tasks['approval-elm-eic-iflow-deployed'].get('runAfter')}")

runner_approver = "system:serviceaccount:$(context.pipelineRun.namespace):hcp-sap-browser-runner"
for gate in ("approval-elm-eic-iflow-deployed", "approval-second-test-round", "approval-teardown"):
    approvers = {p["name"]: p["value"] for p in tasks[gate]["params"]}["approvers"]
    want = gate != "approval-teardown"
    check((runner_approver in approvers) == want, f"{gate}: runner approver expected={want}, got {approvers}")

check("teardown-roks" not in tasks, "teardown-roks must not be in tasks")
teardown = finally_tasks.get("teardown-roks")
check(teardown is not None, "teardown-roks must be in finally")
if teardown is not None:
    expected_when = [
        {"input": "$(tasks.approval-teardown.status)", "operator": "in", "values": ["Succeeded"]},
        {"input": "$(tasks.sap-browser-session.status)", "operator": "in", "values": ["Succeeded", "None"]},
        {"input": "$(params.sapBrowserMode)/$(params.skipElmValidation)/$(params.skipEicValidation)/$(tasks.sap-browser-image.results.image)", "operator": "notin", "values": ["auto/false/false/"]},
    ]
    check(teardown.get("when") == expected_when,
          f"teardown-roks: when differs:\n  got      {teardown.get('when')}\n  expected {expected_when}")
    check("runAfter" not in teardown, "teardown-roks: finally tasks take no runAfter")
    check(teardown.get("taskRef") == {"name": "roks-teardown"}, f"teardown-roks: taskRef should be roks-teardown, got {teardown.get('taskRef')}")
    check(teardown.get("workspaces") == full_workspace, f"teardown-roks: needs the full workspace, got {teardown.get('workspaces')}")
check(set(finally_tasks) == {"teardown-roks"}, f"finally should hold only teardown-roks, got {sorted(finally_tasks)}")

helper_dir = os.path.join(repo, "hack", "sap-browser")
for name in ("roks-pipeline.mjs", "entrypoint.sh", "control.mjs"):
    check(os.path.isfile(os.path.join(helper_dir, name)), f"hack/sap-browser/{name} missing")

RESULT_REF = re.compile(r"\$\(tasks\.([^.]+)\.results\.")
for name, task in {**tasks, **finally_tasks}.items():
    for source in set(RESULT_REF.findall(str(task))):
        producer = tasks.get(source, finally_tasks.get(source, {}))
        check("when" not in producer, f"{name} consumes results of {source}, which has a when (its skip would cascade)")


def ancestors(name, seen=None):
    seen = set() if seen is None else seen
    for parent in tasks.get(name, {}).get("runAfter", []):
        if parent not in seen:
            seen.add(parent)
            ancestors(parent, seen)
    return seen


apply_tasks = {n for n, t in tasks.items() if t.get("taskRef", {}).get("name") == "ossm3-download-and-apply-rbac"}
check(apply_tasks == {"apply-elm-resources", "apply-eic-resources"}, f"unexpected apply tasks: {sorted(apply_tasks)}")
check(not (ancestors("sap-browser-access") & apply_tasks),
      f"sap-browser-access must not run after an apply: ancestors {sorted(ancestors('sap-browser-access'))}")
for name in sorted(apply_tasks):
    check("sap-browser-access" in ancestors(name), f"{name} must run after sap-browser-access")
check("sap-browser-access" in tasks.get("apply-elm-resources", {}).get("runAfter", []),
      "apply-elm-resources must list sap-browser-access in runAfter")
check("when" not in tasks.get("sap-browser-access", {}), "sap-browser-access must not carry a when")
check("when" not in tasks.get("sap-browser-image", {}), "sap-browser-image must not carry a when")
check(not (ancestors("sap-browser-session") & apply_tasks),
      "sap-browser-session must start before the applies (it produces the zips)")

if errors:
    print("\n".join(errors))
    sys.exit(1)
PY
echo "✅ PASS: pipeline_wiring"

# Test case: run_files
echo ""
echo "Test: run_files"
echo "--------------------------------------------"
if [[ -f "${RUN_FILE}" ]]; then
  cmp -s "${RUN_FILE}" "${EXAMPLE_RUN_FILE}" || fail "${RUN_FILE} and ${EXAMPLE_RUN_FILE} must be identical"
fi
python3 -I - "${EXAMPLE_RUN_FILE}" <<'PY'
import sys
import yaml

with open(sys.argv[1], encoding="utf-8") as f:
    text = f.read()
run = next(d for d in yaml.safe_load_all(text) if d and d.get("kind") == "PipelineRun")
errors = []

params = {p["name"]: p["value"] for p in run["spec"]["params"]}
expected_params = {
    "deployPostgres": "true",
    "deployRedis": "true",
    "skipElmValidation": "false",
    "skipEicValidation": "false",
    "skipAutomatedTests": "false",
    "sapSharedFsStorageClass": "ibmc-vpc-file-500-iops",
    "sapMplDiagnosticSeconds": "5",
    "sapBrowserMode": "auto",
    "sapBrowserHA": "false",
    "sapBrowserSlackNotify": "true",
    "sapBrowserAutoApprove": "true",
}
for name, want in expected_params.items():
    if params.get(name) != want:
        errors.append(f"param {name} should be {want!r}, got {params.get(name)!r}")

want_specs = [
    {"pipelineTaskName": "sap-browser-session", "serviceAccountName": "hcp-sap-browser-runner"},
]
if run["spec"].get("taskRunSpecs") != want_specs:
    errors.append(f"taskRunSpecs should be {want_specs}, got {run['spec'].get('taskRunSpecs')}")

want_timeouts = {"pipeline": "336h", "tasks": "324h", "finally": "12h"}
if run["spec"].get("timeouts") != want_timeouts:
    errors.append(f"timeouts should be {want_timeouts}, got {run['spec'].get('timeouts')}")

annotations = run["metadata"]["annotations"]
if annotations.get("pipelinesascode.tekton.dev/cancel-in-progress") != "true":
    errors.append("cancel-in-progress should be \"true\" to cancel previous PR runs")
task_list = [t.strip() for t in annotations["pipelinesascode.tekton.dev/task"].strip("[]").split(",")]
for required in (
    "./.tekton/tasks/sap-browser-image-task.yaml",
    "./.tekton/tasks/roks-sap-browser-access-task.yaml",
    "./.tekton/tasks/roks-sap-browser-task.yaml",
    "./.tekton/tasks/hcp-wait-sap-browser-deploy-task.yaml",
    "./.tekton/tasks/roks-fix-shared-fs-permissions-task.yaml",
):
    if required not in task_list:
        errors.append(f"pipelinesascode.tekton.dev/task missing {required}")

lines = text.splitlines()
for name in ("sapBrowserImage", "sapElmUrl"):
    if not any(line.strip() == f"# - name: {name}" for line in lines):
        errors.append(f"commented example for {name} missing")

if errors:
    print("\n".join(errors))
    sys.exit(1)
PY
echo "✅ PASS: run_files"

# --- Step script checks ---
FAKE_BIN=$(tmp_dir)
DUMB_INIT_LOG=$(tmp_file)
export DUMB_INIT_LOG
cat > "${FAKE_BIN}/dumb-init" <<'EOF'
#!/usr/bin/env bash
printf '%s\n' "$*" >> "${DUMB_INIT_LOG}"
if [[ "${1:-}" == "--" ]]; then shift; fi
exec "$@"
EOF
chmod +x "${FAKE_BIN}/dumb-init"
export PATH="${FAKE_BIN}:${PATH}"

run_browser_step() {
  local phase="${1:-deploy}"
  RESULTS_DIR=$(tmp_dir)
  export SAP_BROWSER_MODE=auto
  export SAP_BROWSER_PHASE="${phase}"
  export SKIP_TEARDOWN=false
  export SAP_BROWSER_RESULT_PATH="${RESULTS_DIR}/outcome"
  export SAP_BROWSER_DEPLOY_OUTCOME_PATH="${RESULTS_DIR}/deployOutcome"
  export SAP_BROWSER_UPGRADE_OUTCOME_PATH="${RESULTS_DIR}/upgradeOutcome"
  export SAP_BROWSER_TEARDOWN_OUTCOME_PATH="${RESULTS_DIR}/teardownOutcome"
  : > "${DUMB_INIT_LOG}"
  run_task "${TASK}" --step browser \
    --param mode=auto \
    --param phase="${phase}" \
    --param runnerImage=example.com/sap-browser:test \
    --param elmUrl=https://elm.example.com/ \
    --param pipelineRun=roks-ossm3-single-eic-validation-pr7-abcde \
    --param pipelineRunUID=0f6c1e4a-1111-2222-3333-444455556666 \
    --param clusterName=redhat-roks-eic-pr7 \
    --param deploymentNamePrefix=pr-7 \
    --param eicSolution="Edge Integration Cell (dev)" \
    --param eicKeyAlias=slv-ic \
    --param obcName=sap-eic-restricted-cluster-config-resources \
    --param roksCredentialsSecretName=roks-ci-credentials \
    --param hubKubeconfigSecretName= \
    --results-dir "${RESULTS_DIR}"
}

outcome() {
  cat "${RESULTS_DIR}/${1:-outcome}" 2>/dev/null || true
}

expect_rc_zero() {
  if [[ "${TASK_RC}" -ne 0 ]]; then
    echo "${TASK_OUT}"
    fail "step must exit 0, got ${TASK_RC}"
  fi
}

echo ""
echo "Test: step_failed_when_entrypoint_fails"
echo "--------------------------------------------"
export SAP_BROWSER_ENTRYPOINT=false
run_browser_step deploy
expect_rc_zero
[[ "$(outcome outcome)" == "failed" ]] || fail "outcome should be 'failed', got '$(outcome outcome)'"
[[ "$(outcome deployOutcome)" == "failed" ]] || fail "deployOutcome should be 'failed', got '$(outcome deployOutcome)'"
[[ "$(outcome upgradeOutcome)" == "not-run" ]] || fail "upgradeOutcome should be 'not-run', got '$(outcome upgradeOutcome)'"
[[ "$(outcome teardownOutcome)" == "not-run" ]] || fail "teardownOutcome should be 'not-run', got '$(outcome teardownOutcome)'"
echo "✅ PASS: step_failed_when_entrypoint_fails"

echo ""
echo "Test: step_keeps_runner_outcome"
echo "--------------------------------------------"
FAKE_ENTRYPOINT="${FAKE_BIN}/entrypoint-deployed.sh"
cat > "${FAKE_ENTRYPOINT}" <<'EOF'
printf 'deployed' > "${SAP_BROWSER_RESULT_PATH}"
printf 'deployed' > "${SAP_BROWSER_DEPLOY_OUTCOME_PATH}"
EOF
export SAP_BROWSER_ENTRYPOINT="${FAKE_ENTRYPOINT}"
run_browser_step deploy
expect_rc_zero
[[ "$(outcome outcome)" == "deployed" ]] || fail "outcome should be 'deployed', got '$(outcome outcome)'"
[[ "$(outcome deployOutcome)" == "deployed" ]] || fail "deployOutcome should be 'deployed', got '$(outcome deployOutcome)'"
echo "✅ PASS: step_keeps_runner_outcome"

echo ""
echo "Test: step_blocks_run_without_confirmed_cleanup"
echo "--------------------------------------------"
FAKE_ENTRYPOINT="${FAKE_BIN}/entrypoint-unconfirmed.sh"
cat > "${FAKE_ENTRYPOINT}" <<'EOF'
printf 'failed' > "${SAP_BROWSER_RESULT_PATH}"
printf 'deployed' > "${SAP_BROWSER_DEPLOY_OUTCOME_PATH}"
printf 'failed' > "${SAP_BROWSER_TEARDOWN_OUTCOME_PATH}"
EOF
export SAP_BROWSER_ENTRYPOINT="${FAKE_ENTRYPOINT}"
run_browser_step run
[[ "${TASK_RC}" -eq 1 ]] || { echo "${TASK_OUT}"; fail "phase=run with unconfirmed cleanup must exit 1, got ${TASK_RC}"; }
grep -qF "SAP cleanup unconfirmed. Refusing cluster teardown." <<< "${TASK_OUT}" || fail "expected refusal message"
echo "✅ PASS: step_blocks_run_without_confirmed_cleanup"

echo ""
echo "Test: step_allows_run_with_confirmed_cleanup"
echo "--------------------------------------------"
FAKE_ENTRYPOINT="${FAKE_BIN}/entrypoint-cleaned.sh"
cat > "${FAKE_ENTRYPOINT}" <<'EOF'
printf 'edge-node-deleted' > "${SAP_BROWSER_RESULT_PATH}"
printf 'deployed' > "${SAP_BROWSER_DEPLOY_OUTCOME_PATH}"
printf 'edge-node-deleted' > "${SAP_BROWSER_TEARDOWN_OUTCOME_PATH}"
EOF
export SAP_BROWSER_ENTRYPOINT="${FAKE_ENTRYPOINT}"
run_browser_step run
expect_rc_zero
[[ "$(outcome teardownOutcome)" == "edge-node-deleted" ]] || fail "unexpected teardownOutcome: $(outcome teardownOutcome)"
echo "✅ PASS: step_allows_run_with_confirmed_cleanup"
unset SAP_BROWSER_ENTRYPOINT

echo ""
echo "============================================"
echo "✅ All roks-sap-browser wiring tests passed"
echo "============================================"
