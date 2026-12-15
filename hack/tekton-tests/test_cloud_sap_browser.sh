#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# cspell:words fullmatch pathlib returncode
set -euo pipefail

cd "$(dirname "$0")/../.."
python3 -I - <<'END'
from pathlib import Path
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
for platform in ("aro", "aro-hcp", "rosa"):
    base = f"{platform}-ossm3-single-eic-validation"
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
    skip = platform != "aro-hcp"
    guard = "$(params.sapBrowserMode)/" + ("$(params.skipEicValidation)/" if skip else "") + "$(tasks.sap-browser-image.results.image)"
    assert {"input": guard, "operator": "notin", "values": ["auto/false/" if skip else "auto/"]} in tasks[f"teardown-{platform}"]["when"]
    assert session["eicInstallVersion"] == "$(params.sapEicInstallVersion)"
    assert session["eicUpgradeVersion"] == "$(params.sapEicUpgradeVersion)"
    for folder in (".tekton-examples", ".tekton"):
        path = Path(folder, f"{base}-run.yaml")
        if folder == ".tekton" and not path.exists():
            continue
        run = spec(path)
        params = values(run)
        if platform in ("aro-hcp", "rosa"):
            assert params["sapBrowserHA"] == "false", path
        if platform == "aro-hcp":
            assert (params["workerVmSize"], params["workerCount"]) == ("Standard_D8s_v6", "2"), path
        assert [p["name"] for p in run["params"] if p["name"] in common] == list(common), path
        if folder == ".tekton-examples":
            assert {key: params[key] for key in common} == common, path
        if platform == "rosa":
            assert "sapSharedFsStorageClass" not in params, path
        else:
            assert params["sapSharedFsStorageClass"] == "azurefile-csi", path
        assert params["platformUpgradeMode"] in ("disabled", "auto", "manual"), path
        if params["platformUpgradeMode"] != "disabled":
            assert re.fullmatch(r"[0-9]+\.[0-9]+(\.[0-9]+)?", params["platformUpgradeVersion"]), path
            assert re.fullmatch(r"[1-9][0-9]*[hm]", params["platformUpgradeTimeout"]), path

for platform, cluster in (("aro", "aroClusterName"), ("rosa", "clusterName")):
    base = f"{platform}-ossm3-single-eic-validation"
    run = spec(f".tekton-examples/{base}-run.yaml")
    pipeline = spec(f".tekton/pipelines/{base}-pipeline.yaml")
    defaults = {p["name"]: p.get("default") for p in pipeline["params"]}
    tasks = {task["name"]: task for task in pipeline["tasks"]}
    assert defaults["sapBrowserMode"] == "disabled"
    assert values(run)["sapBrowserMode"] == "auto"
    assert all(values(run)[key] == "false" for key in ("deployPostgres", "deployRedis", "deployQuay"))
    assert run["taskRunSpecs"] == [{"pipelineTaskName": "sap-browser-session", "serviceAccountName": runner}]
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
print("ARO, ARO HCP and ROSA browser settings and access checks passed")
END
