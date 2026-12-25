#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# cspell:words fullmatch pathlib returncode splitlines
set -euo pipefail

cd "$(dirname "$0")/../.."
python3 -I - <<'END'
from pathlib import Path
import os
import re
import subprocess
import tempfile

import yaml


def spec(path):
    return yaml.safe_load(Path(path).read_text())["spec"]


def values(task):
    return {p["name"]: p["value"] for p in task["params"]}


runner = "hcp-sap-browser-runner"
common = {
    "sapBrowserMode": "auto",
    "sapBrowserSlackNotify": "false",
    "sapBrowserAutoApprove": "true",
    "sapEicInstallVersion": "",
    "sapEicUpgradeVersion": "",
    "platformUpgradeMode": "disabled",
    "platformUpgradeVersion": "",
    "platformUpgradeTimeout": "12h",
}
file_prefix = {"aro": "aro-classic", "aro-hcp": "aro", "rosa": "rosa"}
for platform in file_prefix:
    base = f"{file_prefix[platform]}-ossm3-single-eic-validation"
    pipeline = spec(f".tekton/pipelines/{base}-pipeline.yaml")
    defaults = {p["name"]: p.get("default") for p in pipeline["params"]}
    assert {key: defaults[key] for key in common} == {**common, "sapBrowserMode": "disabled"}
    tasks = {task["name"]: task for task in pipeline["tasks"]}
    session = values(tasks["sap-browser-session"])
    assert session["slackNotify"] == "$(params.sapBrowserSlackNotify)"
    if platform in ("aro-hcp", "rosa"):
        assert defaults["sapBrowserHA"] == "false"
        assert session["highAvailability"] == "$(params.sapBrowserHA)"
    if platform == "aro-hcp":
        assert defaults["workerCount"] == "2"
        assert values(tasks["deploy-aro-hcp"])["workerCount"] == "$(params.workerCount)"
    if platform != "rosa":
        assert defaults["sapMplDiagnosticSeconds"] == "5"
        assert session["diagnosticSeconds"] == "$(params.sapMplDiagnosticSeconds)"
    else:
        assert "diagnosticSeconds" not in session
    guard = "$(params.sapBrowserMode)/$(params.skipEicValidation)/$(tasks.sap-browser-image.results.image)"
    assert {"input": guard, "operator": "notin", "values": ["auto/false/"]} in tasks[f"teardown-{platform}"]["when"]
    # A skipped runAfter does not propagate. Check every task, including finally.
    gate = {"input": "$(params.skipEicValidation)", "operator": "in", "values": ["false"]}
    readiness = "deploy-aro-hcp" if platform == "aro-hcp" else "validate-and-get-access"
    assert values(tasks[readiness])["clusterOnly"] == gate["input"]
    assert values(tasks["sap-browser-image"])["skip"] == gate["input"]
    reminder = tasks["notify-cluster-teardown"]
    assert reminder["runAfter"] == tasks["approval-teardown"]["runAfter"]
    assert reminder["onError"] == "continue"
    assert reminder["taskRef"]["name"] == "notify-cluster-teardown"
    assert reminder["when"] == [
        {"input": "$(params.skipEicValidation)", "operator": "in", "values": ["true"]},
        {"input": "$(params.sapBrowserSlackNotify)", "operator": "in", "values": ["true"]},
    ]
    assert values(reminder)["platform"] == platform
    assert values(reminder)["clusterName"] == session["hostedClusterName"]
    assert values(reminder)["pipelineRunUID"] == "$(context.pipelineRun.uid)"
    assert readiness in tasks["approval-teardown"]["runAfter"]
    assert "approval-teardown" in tasks[f"teardown-{platform}"]["runAfter"]
    always = {"fetch-repository", "preflight-check", "sap-browser-image", f"deploy-{platform}",
              readiness, "approval-teardown"}
    for task in pipeline["tasks"] + pipeline["finally"]:
        name = task["name"]
        if name in always:
            assert "when" not in task, name
        elif name.startswith("approval-"):
            assert "when" not in task
            assert "$(tasks.verify-operators.results.operator-version)" in values(task)["description"]
        elif name not in (f"teardown-{platform}", "notify-cluster-teardown"):
            assert gate in task["when"], (platform, name)
    if platform != "aro-hcp":
        for key in ("deployPostgres", "deployRedis", "deployQuay"):
            assert values(tasks[f"deploy-{platform}"])[key] == f"$(tasks.preflight-check.results.{key})"
        assert values(tasks[f"teardown-{platform}"])["hubKubeconfigSecretName"] == "$(tasks.preflight-check.results.hubSecret)"
    assert session["eicInstallVersion"] == "$(params.sapEicInstallVersion)"
    assert session["eicUpgradeVersion"] == "$(params.sapEicUpgradeVersion)"
    for folder in (".tekton-examples", ".tekton"):
        path = Path(folder, f"{base}-run.yaml")
        if folder == ".tekton" and not path.exists():
            continue
        run = spec(path)
        assert run["taskRunSpecs"] == [
            {"pipelineTaskName": name, "serviceAccountName": runner}
            for name in ("sap-browser-session", "notify-cluster-teardown")
        ], path
        annotation = yaml.safe_load(path.read_text())["metadata"]["annotations"]["pipelinesascode.tekton.dev/task"]
        assert "./.tekton/tasks/notify-cluster-teardown-task.yaml" in yaml.safe_load(annotation), path
        params = values(run)
        if platform in ("aro-hcp", "rosa"):
            assert params["sapBrowserHA"] == "false", path
        if platform == "aro-hcp":
            assert (params["workerVmSize"], params["workerCount"]) == ("Standard_D8s_v6", "2"), path
        assert [p["name"] for p in run["params"] if p["name"] in common] == list(common), path
        if folder == ".tekton-examples":
            expected = common
            if platform in ("aro-hcp", "rosa"):
                assert params["skipEicValidation"] == params["skipAutomatedTests"] == "false", path
                expected = {**common, "platformUpgradeMode": "auto" if platform == "rosa" else "disabled",
                            "sapBrowserSlackNotify": "true", "sapEicInstallVersion": "8.49.17",
                            "sapEicUpgradeVersion": "8.49.18", "platformUpgradeVersion": "5.0"}
            assert {key: params[key] for key in common} == expected, path
        if platform == "rosa":
            assert "sapSharedFsStorageClass" not in params, path
        else:
            assert params["sapSharedFsStorageClass"] == "azurefile-csi", path
        assert params["platformUpgradeMode"] in ("disabled", "auto", "manual"), path
        if params["platformUpgradeMode"] != "disabled":
            assert re.fullmatch(r"[0-9]+\.[0-9]+(\.[0-9]+)?", params["platformUpgradeVersion"]), path
            assert re.fullmatch(r"[1-9][0-9]*[hm]", params["platformUpgradeTimeout"]), path

for platform, cluster in (("aro", "aroClusterName"), ("rosa", "clusterName")):
    base = f"{file_prefix[platform]}-ossm3-single-eic-validation"
    run = spec(f".tekton-examples/{base}-run.yaml")
    pipeline = spec(f".tekton/pipelines/{base}-pipeline.yaml")
    defaults = {p["name"]: p.get("default") for p in pipeline["params"]}
    tasks = {task["name"]: task for task in pipeline["tasks"]}
    assert defaults["sapBrowserMode"] == "disabled"
    assert values(run)["sapBrowserMode"] == "auto"
    assert all(values(run)[key] == "false" for key in ("deployPostgres", "deployRedis", "deployQuay"))
    assert "preflight-check" in tasks[f"deploy-{platform}"]["runAfter"]
    for key in ("sapBrowserMode", "skipEicValidation", "deployPostgres", "deployRedis", "deployQuay"):
        assert values(tasks["preflight-check"])[key] == f"$(params.{key})"
    assert values(tasks["sap-browser-image"])["skip"] == "$(params.skipEicValidation)"
    access = tasks["sap-browser-access"]
    assert set(access["runAfter"]) == {"validate-and-get-access", "prepare-restricted-resources-prefix"}
    assert values(access)["clusterName"] == f"$(params.{cluster})"
    assert values(access)["runnerImage"] == "$(tasks.sap-browser-image.results.image)"
    session = tasks["sap-browser-session"]
    assert session["workspaces"] == [{"name": "source", "workspace": "source", "subPath": "hack/sap-browser"}]
    args = values(session)
    assert args["platform"] == platform and args["phase"] == "run"
    assert args["hostedClusterName"] == values(access)["clusterName"]
    assert args["registrySecretName"] == "" and args["datastoreType"] == "internal"
    assert args["ingressDomain"] == "$(tasks.sap-browser-access.results.ingressDomain)"
    assert args["clusterEdgeNodeId"] == "$(tasks.sap-browser-access.results.clusterEdgeNodeId)"
    assert ("sharedFsStorageClass" in args) == (platform == "aro")
    for task in (session, tasks["wait-sap-browser-deploy"]):
        assert task["runAfter"] == ["sap-browser-access"]
        assert {gate["input"] for gate in task["when"]} == {
            "$(params.skipEicValidation)", "$(params.sapBrowserMode)", "$(tasks.sap-browser-image.results.image)"
        }
    for gate in ("approval-elm-eic-iflow-deployed", "approval-second-test-round", "approval-teardown"):
        allowed = any(name.endswith(":" + runner) for name in values(tasks[gate])["approvers"])
        assert allowed == (gate != "approval-teardown")
    assert set(tasks[f"teardown-{platform}"]["runAfter"]) == {"approval-teardown", "sap-browser-session"}
    assert pipeline["finally"][0]["name"] == "revoke-sap-browser-access"

# Exercise the real access script without contacting either cluster.
step = spec(".tekton/tasks/sap-browser-cluster-access-task.yaml")["steps"][0]
script = step["script"]
for key in ("ingressDomain", "clusterEdgeNodeId"):
    script = script.replace(f"$(results.{key}.path)", key)
fake = r'''
oc() {
  case "$*" in
    "--kubeconfig=$PWD/kubeconfig get ingress.config.openshift.io cluster "*) printf apps.example.org ;;
    "--kubeconfig=$PWD/kubeconfig get namespace edgelm "*) return "$READ_STATUS" ;;
    "create -n ci -f -") cat > grant.yaml ;;
    *) echo "Unexpected oc call $*" >&2; exit 1 ;;
  esac
}
'''
def execute(**overrides):
    env = dict(MODE="auto", IMAGE="runner", NAMESPACE="ci", RUN_NAME="run-1", RUN_UID="abcd-1234",
               CLUSTER="demo", READ_STATUS="0")
    env.update(overrides)
    with tempfile.TemporaryDirectory() as work:
        result = subprocess.run(["bash", "-c", fake + script], cwd=work, env=env, capture_output=True, text=True)
        if result.returncode:
            raise RuntimeError(result.stderr)
        grant = Path(work, "grant.yaml")
        return (Path(work, "ingressDomain").read_text(), Path(work, "clusterEdgeNodeId").read_text(),
                list(yaml.safe_load_all(grant.read_text())) if grant.exists() else [])


domain, node, (hosted_role, _) = execute(AZURE_HOSTED="true")
assert not domain and not node
assert hosted_role["rules"][0]["resourceNames"] == ["edgelm-kubeconfig-generated-abcd-1234"]
assert execute(MODE="disabled") == ("", "", [])
assert execute(IMAGE="") == ("", "", [])
assert execute(MODE="inspect") == ("apps.example.org", "", [])
assert execute(READ_STATUS="1")[1] == "unknown"
domain, node, (role, binding) = execute()
assert (domain, node) == ("apps.example.org", "")
assert role["rules"] == [{"apiGroups": [""], "resources": ["secrets"], "verbs": ["get"],
                          "resourceNames": ["edgelm-kubeconfig-generated-demo"]}]
for doc in (role, binding):
    assert doc["metadata"]["ownerReferences"][0]["uid"] == "abcd-1234"
    assert doc["metadata"]["name"] == "sap-browser-abcd-1234"
assert binding["roleRef"]["name"] == role["metadata"]["name"]
assert binding["subjects"] == [{"kind": "ServiceAccount", "name": runner, "namespace": "ci"}]
# Catch a conflicting external flag before provisioning any cloud resources.
preflight = spec(".tekton/tasks/ossm3-preflight-check-task.yaml")["steps"][0]["script"].split("OBC_NAME=")[0]
for mode, skip, flags, expected in (("auto", "false", "false/false/true", 1),
                                    ("auto", "false", "false/false/false", 0),
                                    ("disabled", "false", "true/true/true", 0),
                                    ("auto", "true", "true/true/true", 0)):
    env = dict(SAP_BROWSER_MODE=mode, SKIP_EIC=skip, EXTERNAL=flags)
    result = subprocess.run(["bash", "-c", preflight], env=env, capture_output=True)
    assert result.returncode == expected
# Execute cluster-only paths with stubbed providers and no real credentials.
def run_script(script, stubs, **env):
    return subprocess.run(["bash", "-c", "set -euo pipefail\n" + stubs + "\n" + script],
                          env=dict(PATH=os.environ["PATH"], CLUSTER_ONLY="true", **env),
                          capture_output=True, text=True, timeout=10)


preflight = spec(".tekton/tasks/ossm3-preflight-check-task.yaml")["steps"][0]["script"]
preflight = preflight[:preflight.index("# Install kubectl")] + preflight[preflight.index('if [[ "$SKIP_EIC" == false ]]; then'):]
preflight = preflight.replace("$(params.obcName)", "bucket").replace("$(params.pullSecretName)", "cloud")
with tempfile.TemporaryDirectory() as tmp:
    for key in ("deployPostgres", "deployRedis", "deployQuay", "hubSecret"):
        preflight = preflight.replace(f"$(results.{key}.path)", str(Path(tmp, key)))
    for skip in ("true", "false"):
        result = run_script(preflight, 'kubectl() { echo "$*" >> "$CALLS"; }',
                            CALLS=str(Path(tmp, skip)), EXTERNAL="true/true/true", SKIP_EIC=skip,
                            HUB_KUBECONFIG_SECRET="hub", SAP_BROWSER_MODE="disabled",
                            UPGRADE_MODE="auto" if skip == "true" else "disabled")
        assert result.returncode == 0, result.stderr
        calls = Path(tmp, skip).read_text().splitlines()
        assert "get secret cloud" in calls
        if skip == "true":
            assert calls == ["get secret cloud"]
        else:
            assert {"get secret bucket", "get configmap bucket", "get secret hub"} <= set(calls)
        assert Path(tmp, "hubSecret").read_text() == ("" if skip == "true" else "hub")
        for key in ("deployPostgres", "deployRedis", "deployQuay"):
            assert Path(tmp, key).read_text() == ("false" if skip == "true" else "true")

rosa = spec(".tekton/tasks/rosa-validate-and-get-access-task.yaml")["steps"][0]["script"]
rosa = rosa[rosa.index('if [[ "$CLUSTER_ONLY"'):rosa.index("# Install OpenShift CLI")]
stub = r'''
rosa() {
  case "$1" in
    login) ;;
    describe) echo "{\"state\":\"$STATE\"}" ;;
    list) echo "$POOLS" ;;
    *) exit 99 ;;
  esac
}
sleep() { exit 19; }
'''
ready = '[{"replicas":2,"status":{"current_replicas":2}}]'
for state, pools, rc in [
    ("ready", ready, 0), ("installing", ready, 19), ("ready", "[]", 19),
    ("ready", '[{"replicas":2,"status":{"current_replicas":1}}]', 19),
    ("ready", '[{"replicas":2,"status":{"current_replicas":2,"ready_replicas":1}}]', 19),
    ("ready", '[{"replicas":0,"status":{"current_replicas":0}}]', 19),
]:
    result = run_script(rosa, stub, CLUSTER_NAME="demo", REDHAT_OCM_TOKEN="mock", STATE=state, POOLS=pools)
    assert result.returncode == rc, (pools, result.stderr)

aro = spec(".tekton/tasks/aro-classic-validate-task.yaml")["steps"][0]["script"]
aro = aro[aro.index("# Configure hub cluster kubeconfig"):aro.index("# Generate kubeconfig")]
stub = r'''
make() {
  case "$*" in
    azure-login|azure-set-subscription) ;;
    *aro-cluster-status) echo Succeeded ;;
    *aro-cluster-url) echo https://example.test ;;
    *aro-credentials) echo '{"kubeadminUsername":"admin","kubeadminPassword":"dummy-value"}' ;;
    *) exit 99 ;;
  esac
}
oc() {
  case "$*" in
    login*) [[ -f "$KUBECONFIG" ]] ;;
    "wait nodes -l node-role.kubernetes.io/worker --for=condition=Ready"*) return "$READY_RC" ;;
    *) exit 99 ;;
  esac
}
'''
with tempfile.TemporaryDirectory() as tmp:
    summary = Path(tmp, "summary")
    for rc in (17, 0):
        result = run_script(aro.replace("$(results.cluster-summary.path)", str(summary)), stub,
                            READY_RC=str(rc), ARO_CLUSTER_NAME="demo")
        assert result.returncode == rc and "dummy-value" not in result.stdout, result.stderr
        assert summary.exists() == (rc == 0)
print("ARO, ARO HCP and ROSA browser settings and access checks passed")
END
