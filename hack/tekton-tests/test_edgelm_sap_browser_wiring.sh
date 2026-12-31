#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# cspell:words pathlib returncode splitlines

set -euo pipefail
cd "$(dirname "$0")/../.."

python3 -I - <<'END'
from pathlib import Path
import base64
import os
import subprocess
import tempfile
import yaml


def spec(path):
    return yaml.safe_load(Path(path).read_text())["spec"]


def param_map(task):
    return {p["name"]: p["value"] for p in task["params"]}


runner = "hcp-sap-browser-runner"
cases = [
    ("aro-hcp", "aro-edgelm-validation", "aroClusterName", "teardown-aro-hcp", "tasks"),
    ("rosa", "rosa-edgelm-validation", "clusterName", "teardown-rosa", "tasks"),
    ("roks", "roks-edgelm-validation", "clusterName", "teardown-roks", "finally"),
]

for platform, base, cluster_param, teardown_name, teardown_section in cases:
    pipeline_path = f".tekton/pipelines/{base}-pipeline.yaml"
    run_path = f".tekton-examples/{base}-run.yaml"
    pipeline = spec(pipeline_path)
    defaults = {p["name"]: p.get("default") for p in pipeline["params"]}
    assert defaults["sapBrowserMode"] == "disabled", platform
    assert defaults["sapElmUrlSecretName"] == "sap-elm-url-edgelm", platform
    assert defaults["sapRefAppSolution"] == "EdgeLM Ref App Base (dev)", platform
    assert defaults["sapRunSmoketests"] == "true", platform

    tasks = {t["name"]: t for t in pipeline["tasks"]}
    finally_tasks = {t["name"]: t for t in pipeline.get("finally", [])}

    assert "sap-browser-image" in tasks, platform
    assert "sap-browser-access" in tasks, platform
    assert "sap-browser-session" in tasks, platform

    access = tasks["sap-browser-access"]
    assert access["taskRef"]["name"] == "edgelm-browser-access", platform
    access_params = param_map(access)
    assert access_params["platform"] == platform, platform
    assert access_params["clusterName"] == f"$(params.{cluster_param})", platform

    session = tasks["sap-browser-session"]
    assert session["taskRef"]["name"] == "edgelm-sap-browser", platform
    assert session["workspaces"] == [{"name": "source", "workspace": "source", "subPath": "hack/sap-browser"}], platform
    session_params = param_map(session)
    assert session_params["platform"] == platform, platform
    assert session_params["phase"] == "run", platform
    assert session_params["elmUrlSecretName"] == "$(params.sapElmUrlSecretName)", platform
    assert session_params["kubeconfigSecretName"] == "$(tasks.sap-browser-access.results.kubeconfigSecretName)", platform

    for gate in ("manual-approval-post-deployment", "approval-second-validation-round"):
        approvers = param_map(tasks[gate])["approvers"]
        assert any(a.endswith(":" + runner) for a in approvers), (platform, gate)
    teardown_approvers = param_map(tasks["manual-approval-teardown"])["approvers"]
    assert not any(a.endswith(":" + runner) for a in teardown_approvers), platform

    if platform != "rosa":
        for gate in ("manual-approval-post-deployment", "approval-second-validation-round"):
            assert "when" not in tasks[gate], (platform, gate)

    teardown = tasks[teardown_name] if teardown_section == "tasks" else finally_tasks[teardown_name]
    guard = "$(params.sapBrowserMode)/$(params.skipEdgelmValidation)/$(tasks.sap-browser-image.results.image)"
    assert {"input": guard, "operator": "notin", "values": ["auto/false/"]} in teardown["when"], platform
    assert "revoke-edgelm-browser-access" in finally_tasks, platform

    run_doc = yaml.safe_load(Path(run_path).read_text())
    run_spec = run_doc["spec"]
    run_params = param_map(run_spec)
    assert run_params["sapBrowserMode"] == "auto", run_path
    assert run_params["sapElmUrlSecretName"] == "sap-elm-url-edgelm", run_path
    assert run_spec["taskRunSpecs"] == [
        {"pipelineTaskName": "sap-browser-session", "serviceAccountName": runner}
    ], run_path
    pac_tasks = yaml.safe_load(run_doc["metadata"]["annotations"]["pipelinesascode.tekton.dev/task"])
    for required in (
        "./.tekton/tasks/sap-browser-image-task.yaml",
        "./.tekton/tasks/edgelm-browser-access-task.yaml",
        "./.tekton/tasks/edgelm-sap-browser-task.yaml",
    ):
        assert required in pac_tasks, (run_path, required)
    if platform == "roks":
        assert "./.tekton/tasks/roks-edgelm-validate-task.yaml" in pac_tasks

# Stubbed execution of edgelm-browser-access prepare-browser-access step.
access_step = spec(".tekton/tasks/edgelm-browser-access-task.yaml")["steps"][1]["script"]
fake_oc = r'''
oc() {
  case "$*" in
    *" get namespace "* ) printf '%s' "${NODE_LABEL:-}" ;;
    *" get sa cluster-admin-sa"*) return 1 ;;
    *" create sa cluster-admin-sa"*) ;;
    *" adm policy add-cluster-role-to-user cluster-admin"*) ;;
    *" apply -f -"*) cat > /dev/null ;;
    *" get secret cluster-admin-sa-token "*) printf '%s' "dG9rZW4=" ;;
    *" config view --minify --raw -o jsonpath={.clusters[0].cluster.server}") printf 'https://api.example.test:6443' ;;
    *" config view --minify --raw -o jsonpath={.clusters[0].cluster.certificate-authority-data}") printf 'Y2E=' ;;
    *" config view --minify --raw -o jsonpath={.clusters[0].cluster.insecure-skip-tls-verify}") printf 'false' ;;
    "apply -n ci -f -") cat > applied.yaml ;;
    *) echo "Unexpected oc call: $*" >&2; exit 1 ;;
  esac
}
'''

for platform in ("aro-hcp", "rosa", "roks"):
    with tempfile.TemporaryDirectory() as work:
        Path(work, "kubeconfig").write_text("server: https://api.example.test:6443\ntoken: t\n")
        Path(work, "hcp-config").write_text("server: https://api.example.test:6443\n")
        script = access_step.replace("$(results.clusterEdgeNodeId.path)", "node_id")
        script = script.replace("$(results.kubeconfigSecretName.path)", "secret_name")
        env = dict(
            PATH=os.environ["PATH"],
            PLATFORM=platform,
            MODE="auto",
            IMAGE="runner:latest",
            CLUSTER="demo-elm",
            MAIN_NAMESPACE="edgelm",
            RUN_NAME="run-1",
            RUN_UID="11111111-2222-3333-4444-555555555555",
            RUNNER_SA=runner,
            NAMESPACE="ci",
            HCP_ACCESS_KUBECONFIG=str(Path(work, "hcp-config")),
            NODE_LABEL="42",
        )
        res = subprocess.run(["bash", "-c", fake_oc + script], cwd=work, env=env, capture_output=True, text=True)
        assert res.returncode == 0, f"{platform}: {res.stderr}"
        assert Path(work, "node_id").read_text() == "42"
        assert Path(work, "secret_name").read_text() == "edgelm-browser-kubeconfig-11111111-2222-3333-4444-555555555555"
        docs = list(yaml.safe_load_all(Path(work, "applied.yaml").read_text()))
        assert [d["kind"] for d in docs] == ["Secret", "Role", "RoleBinding"]
        decoded = base64.b64decode(docs[0]["data"]["kubeconfig"]).decode()
        assert "token" in decoded

# Fast-path disabled / empty image
with tempfile.TemporaryDirectory() as work:
    script = access_step.replace("$(results.clusterEdgeNodeId.path)", "node_id")
    script = script.replace("$(results.kubeconfigSecretName.path)", "secret_name")
    for mode, image in (("disabled", "runner:latest"), ("auto", "")):
        env = dict(
            PATH=os.environ["PATH"],
            PLATFORM="rosa",
            MODE=mode,
            IMAGE=image,
            CLUSTER="demo-elm",
            MAIN_NAMESPACE="edgelm",
            RUN_NAME="run-1",
            RUN_UID="11111111-2222-3333-4444-555555555555",
            RUNNER_SA=runner,
            NAMESPACE="ci",
            HCP_ACCESS_KUBECONFIG=str(Path(work, "missing")),
        )
        res = subprocess.run(["bash", "-c", script], cwd=work, env=env, capture_output=True, text=True)
        assert res.returncode == 0, res.stderr
        assert Path(work, "node_id").read_text() == ""
        assert Path(work, "secret_name").read_text() == ""

# Stubbed execution of roks-edgelm-validate check-edgelm step.
validate_step = spec(".tekton/tasks/roks-edgelm-validate-task.yaml")["steps"][0]["script"]
fake_validate_oc = r'''
oc() {
  case "$*" in
    "get namespace edgelm --request-timeout=30s") ;;
    "get pods -n edgelm --request-timeout=30s -o "*) printf '%s\n' "$PODS" ;;
    *) echo "Unexpected oc call: $*" >&2; exit 1 ;;
  esac
}
'''
with tempfile.TemporaryDirectory() as work:
    Path(work, "kubeconfig").write_text("dummy")
    script = validate_step.replace("$(results.summary.path)", "summary")
    env = dict(
        PATH=os.environ["PATH"],
        TARGET_NAMESPACE="edgelm",
        EXPECTED_POD_COUNT="3",
        SUMMARY_RESULT="summary",
        PODS="lm-op|Running|True|\nsapcc|Running|True|\ndiag|Succeeded||\n",
    )
    res = subprocess.run(["bash", "-c", fake_validate_oc + script], cwd=work, env=env, capture_output=True, text=True)
    assert res.returncode == 0, res.stderr
    assert Path(work, "summary").read_text() == "edgelm ready=2 completed=1 unhealthy=0 minimum=3"

    env["PODS"] = "lm-op|Running|False|\n"
    bad = subprocess.run(["bash", "-c", fake_validate_oc + script], cwd=work, env=env, capture_output=True, text=True)
    assert bad.returncode != 0

print("PASS EdgeLM SAP browser wiring tests")
END
