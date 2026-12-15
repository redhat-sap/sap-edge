#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0
# cspell:words isinstance isdecimal

set -euo pipefail

cd "$(dirname "$0")"

echo "============================================"
echo "Test: two-pass restricted-resources wiring"
echo "============================================"

# An EIC restricted-resources zip can only be downloaded after the Edge Node is
# registered with the kubeconfig the pipeline generates, so no pipeline may
# apply all bundles at once. Every pipeline below follows the ROKS shape
# (test_roks_two_pass_wiring.sh): ELM zip wait → apply-elm-resources → ELM namespace
# labels, mesh, kubeconfig → EIC zip wait → apply-eic-resources → EIC namespace
# labels and mesh → monitoring → ELM/EIC approval.
python3 -I - ../../.tekton <<'PY'
import glob
import os
import sys

import yaml

ROOT = sys.argv[1]
EXAMPLES = os.path.join(os.path.dirname(ROOT), ".tekton-examples")
ELM = "$(params.elmZipFolders)"
EIC = "$(params.eicZipFolders)"
UPLOAD_PLAN = "$(tasks.prepare-restricted-resources-prefix.results.uploadPlan)"
KUBECONFIG_SECRET = "edgelm-kubeconfig-generated-$(params.hostedClusterName)"

# Per pipeline: the two waits with the folders their instructions must name,
# the runAfter of every task of the two passes, and the run files with the
# component values they must pass.
SPECS = {
    "hcp-ossm3-multi-edge-node-validation-pipeline": {
        "elm_default": "elm-1 elm-2",
        "eic_default": "edge-icell-1 edge-icell-2",
        "waits": {
            "wait-elm-zip": (ELM, ("elm-1/", "elm-2/"), ()),
            "wait-eic-zip": (EIC, ("edge-icell-1/", "edge-icell-2/"),
                              (f"{KUBECONFIG_SECRET}-1", f"{KUBECONFIG_SECRET}-2")),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "apply-elm-resources": {"verify-operators", "wait-elm-zip"},
            "configure-multi-stack-mesh": {"apply-elm-resources"},
            "prepare-namespaces-multi-stack": {"configure-multi-stack-mesh"},
            "stack1-generate-sa-based-kubeconfig": {"prepare-namespaces-multi-stack"},
            "stack2-generate-sa-based-kubeconfig": {"prepare-namespaces-multi-stack"},
            # Deploying EIC in ELM needs the credentials
            "wait-eic-zip": {"cell1-get-all-accesses", "cell2-get-all-accesses"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-multi-stack-eic": {"apply-eic-resources"},
            "enable-monitoring": {"prepare-namespaces-multi-stack-eic"},
            "approval-elm-eic-iflow-deployed": {"prepare-namespaces-multi-stack-eic", "enable-monitoring"},
        },
        "task_refs": {"prepare-namespaces-multi-stack-eic": "ossm3-prepare-namespaces-multi-stack"},
        "run_files": {
            "hcp-ossm3-multi-edge-node-validation-run.yaml": {
                "elmZipFolders": "elm-1 elm-2",
                "eicZipFolders": "edge-icell-1 edge-icell-2",
            },
        },
    },
    "hcp-ossm3-mixed-edge-node-validation-pipeline": {
        "elm_default": "elm-1 elm-2",
        "eic_default": "edge-icell-1 edge-icell-2 edge-icell-3",
        "waits": {
            "wait-elm-zip": (ELM, ("elm-1/", "elm-2/"), ()),
            "wait-eic-zip": (EIC, ("edge-icell-1/", "edge-icell-2/", "edge-icell-3/"),
                              (f"{KUBECONFIG_SECRET}-1", f"{KUBECONFIG_SECRET}-2")),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "apply-elm-resources": {"verify-operators", "wait-elm-zip", "sap-browser-access"},
            "configure-multi-stack-mesh": {"apply-elm-resources"},
            "prepare-namespaces-multi-stack": {"configure-multi-stack-mesh"},
            "stack1-generate-sa-based-kubeconfig": {"prepare-namespaces-multi-stack"},
            "stack2-generate-sa-based-kubeconfig": {"prepare-namespaces-multi-stack"},
            # Deploying EIC in ELM needs the credentials
            "wait-eic-zip": {"cell1-get-all-accesses", "cell2-get-all-accesses", "cell3-get-all-accesses"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-multi-stack-eic": {"apply-eic-resources"},
            "enable-monitoring": {"prepare-namespaces-multi-stack-eic"},
            "approval-elm-eic-iflow-deployed": {"prepare-namespaces-multi-stack-eic", "enable-monitoring", "wait-sap-browser-deploy"},
        },
        "task_refs": {"prepare-namespaces-multi-stack-eic": "ossm3-prepare-namespaces-multi-stack"},
        "run_files": {
            "hcp-ossm3-mixed-edge-node-validation-run.yaml": {
                "elmZipFolders": "elm-1 elm-2",
                "eicZipFolders": "edge-icell-1 edge-icell-2 edge-icell-3",
            },
        },
    },
    "hcp-ossm3-multi-eic-validation-pipeline": {
        "elm_default": "elm",
        "eic_default": "edge-icell-1 edge-icell-2",
        "waits": {
            "wait-elm-zip": (ELM, ("elm/",), ()),
            "wait-eic-zip": (EIC, ("edge-icell-1/", "edge-icell-2/"), (KUBECONFIG_SECRET,)),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "apply-elm-resources": {"verify-operators", "wait-elm-zip"},
            "prepare-namespaces": {"apply-elm-resources"},
            "configure-mesh": {"prepare-namespaces"},
            "generate-sa-based-kubeconfig": {"configure-mesh"},
            # cell2-get-all-accesses skipped by cellCount=1 does not block
            "wait-eic-zip": {"cell1-get-all-accesses", "cell2-get-all-accesses"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-eic": {"apply-eic-resources"},
            "configure-mesh-eic": {"prepare-namespaces-eic"},
            "enable-monitoring": {"configure-mesh-eic"},
            "approval-elm-eic-iflow-deployed": {"configure-mesh-eic", "enable-monitoring"},
        },
        "task_refs": {
            "prepare-namespaces-eic": "ossm3-prepare-namespaces-dedicated",
            "configure-mesh-eic": "ossm3-configure-dedicated-mesh",
        },
        "run_files": {
            "hcp-ossm3-multi-eic-validation-run.yaml": {
                "elmZipFolders": "elm",
                "eicZipFolders": "edge-icell-1 edge-icell-2",
            },
            "hcp-ossm3-multi-eic-validation-proxy-run.yaml": {
                "elmZipFolders": "elm",
                "eicZipFolders": "edge-icell-1",
            },
        },
    },
    "hcp-ossm3-single-eic-validation-pipeline": {
        "elm_default": "elm",
        "eic_default": "edge-icell",
        "waits": {
            "wait-elm-zip": (ELM, ("elm/",), ()),
            "wait-eic-zip": (EIC, ("edge-icell/",), (KUBECONFIG_SECRET,)),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            # sap-browser-access (no `when`) reads the Edge Node ID label first
            "apply-elm-resources": {"verify-operators", "wait-elm-zip", "sap-browser-access"},
            "prepare-namespaces": {"apply-elm-resources"},
            "configure-mesh": {"prepare-namespaces"},
            "generate-sa-based-kubeconfig": {"configure-mesh"},
            # Not after wait-sap-browser-deploy: sap-browser-session waits for configure-mesh-eic
            "wait-eic-zip": {"get-all-accesses"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-eic": {"apply-eic-resources"},
            "configure-mesh-eic": {"prepare-namespaces-eic"},
            "enable-monitoring": {"configure-mesh-eic"},
            # wait-sap-browser-deploy waits for sap-browser-session's deploy part; skipped when disabled
            "approval-elm-eic-iflow-deployed": {"configure-mesh-eic", "enable-monitoring", "wait-sap-browser-deploy"},
        },
        "task_refs": {
            "prepare-namespaces-eic": "ossm3-prepare-namespaces",
            "configure-mesh-eic": "ossm3-configure-mesh",
        },
        "run_files": {
            # One folder per cluster, never the shared flat restricted-resources/
            "hcp-ossm3-single-eic-validation-run.yaml": {
                "s3Prefix": "restricted-resources/hcp-eic-single-pr{{ pull_request_number }}/",
            },
        },
    },
    "aro-hcp-ossm3-single-eic-validation-pipeline": {
        "elm_default": "elm",
        "eic_default": "edge-icell",
        "waits": {
            "wait-elm-zip": (ELM, ("elm/",), ()),
            "wait-eic-zip": (EIC, ("edge-icell/",), ("edgelm-kubeconfig-generated-$(context.pipelineRun.uid)",)),
        },
        "run_after": {
            "deploy-aro-hcp": {"fetch-repository", "preflight-check"},
            "prepare-restricted-resources-prefix": {"deploy-aro-hcp"},
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "request-elm-access": {"wait-elm-zip"},
            "verify-operators": {"request-elm-access"},
            "apply-elm-resources": {"verify-operators"},
            "prepare-namespaces": {"apply-elm-resources"},
            "configure-mesh": {"prepare-namespaces"},
            "generate-sa-based-kubeconfig": {"configure-mesh"},
            "release-elm-access": {"generate-sa-based-kubeconfig"},
            "wait-eic-zip": {"release-elm-access"},
            "request-eic-access": {"wait-eic-zip"},
            "apply-eic-resources": {"request-eic-access"},
            "prepare-namespaces-eic": {"apply-eic-resources"},
            "configure-mesh-eic": {"prepare-namespaces-eic"},
            "release-eic-access": {"configure-mesh-eic"},
            "approval-elm-eic-iflow-deployed": {"release-eic-access", "wait-sap-browser-deploy"},
            "validate-and-create-configmap": {"approval-elm-eic-iflow-deployed"},
            "release-upgrade-access": {"watch-eic-upgrade-resources"},
            "teardown-aro-hcp": {"approval-teardown", "sap-browser-session"},
        },
        "task_refs": {
            "deploy-aro-hcp": "aro-hcp-deploy",
            "prepare-namespaces-eic": "ossm3-prepare-namespaces",
            "configure-mesh-eic": "ossm3-configure-mesh",
            "teardown-aro-hcp": "aro-hcp-teardown",
        },
        "run_files": {
            "aro-ossm3-single-eic-validation-run.yaml": {
                "aroClusterName": "aro-hcp-eic-pr{{ pull_request_number }}",
                "s3Prefix": "restricted-resources/aro-hcp-eic-pr{{ pull_request_number }}/",
            },
        },
    },
    "aro-ossm3-single-eic-validation-pipeline": {
        "elm_default": "elm",
        "eic_default": "edge-icell",
        "waits": {
            "wait-elm-zip": (ELM, ("elm/",), ()),
            "wait-eic-zip": (EIC, ("edge-icell/",), ("edgelm-kubeconfig-generated-$(params.aroClusterName)",)),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "apply-elm-resources": {"verify-operators", "wait-elm-zip"},
            "prepare-namespaces": {"apply-elm-resources"},
            "configure-mesh": {"prepare-namespaces"},
            "generate-sa-based-kubeconfig": {"configure-mesh"},
            # Manual runs may deploy a registry before the EIC upload
            "wait-eic-zip": {"generate-sa-based-kubeconfig", "deploy-quay"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-eic": {"apply-eic-resources"},
            "configure-mesh-eic": {"prepare-namespaces-eic"},
            "approval-elm-eic-iflow-deployed": {"deploy-quay", "configure-mesh-eic", "wait-sap-browser-deploy"},
        },
        "task_refs": {
            "prepare-namespaces-eic": "ossm3-prepare-namespaces",
            "configure-mesh-eic": "ossm3-configure-mesh",
        },
        # skipEicValidation=true deploys no EIC: every task of the second pass
        # must be gated itself (a skipped parent does not block its dependents)
        "eic_pass_gate": ("skipEicValidation", "false"),
        "run_files": {
            "aro-classic-ossm3-single-eic-validation-run.yaml": {"s3Prefix": "restricted-resources/eic-on-ocp-demo/"},
        },
    },
    "rosa-ossm3-single-eic-validation-pipeline": {
        "elm_default": "elm",
        "eic_default": "edge-icell",
        "waits": {
            "wait-elm-zip": (ELM, ("elm/",), ()),
            "wait-eic-zip": (EIC, ("edge-icell/",), ("edgelm-kubeconfig-generated-$(params.clusterName)",)),
        },
        "run_after": {
            "wait-elm-zip": {"prepare-restricted-resources-prefix"},
            "apply-elm-resources": {"verify-operators", "wait-elm-zip"},
            "prepare-namespaces": {"apply-elm-resources"},
            "configure-mesh": {"prepare-namespaces"},
            "generate-sa-based-kubeconfig": {"configure-mesh"},
            # Manual runs may deploy a registry before the EIC upload
            "wait-eic-zip": {"generate-sa-based-kubeconfig", "deploy-quay"},
            "apply-eic-resources": {"wait-eic-zip"},
            "prepare-namespaces-eic": {"apply-eic-resources"},
            "configure-mesh-eic": {"prepare-namespaces-eic"},
            "approval-elm-eic-iflow-deployed": {"deploy-quay", "configure-mesh-eic", "wait-sap-browser-deploy"},
        },
        "task_refs": {
            "prepare-namespaces-eic": "ossm3-prepare-namespaces",
            "configure-mesh-eic": "ossm3-configure-mesh",
        },
        # skipEicValidation=true deploys no EIC: every task of the second pass
        # must be gated itself (a skipped parent does not block its dependents)
        "eic_pass_gate": ("skipEicValidation", "false"),
        "run_files": {
            "rosa-ossm3-single-eic-validation-run.yaml": {"s3Prefix": "restricted-resources/rosa-ossm-pr{{ pull_request_number }}/"},
        },
    },
}

failures = []


def check(cond, msg):
    if not cond:
        failures.append(msg)


def task_param(task, name):
    for p in task.get("params", []):
        if p["name"] == name:
            return p["value"]
    return None


def load(path):
    with open(path, encoding="utf-8") as f:
        return yaml.safe_load(f)


def cloud_run_template(path):
    # Live cloud runs choose test coverage, versions and reporting targets. Compare
    # everything else, including parameter presence, order and task references.
    doc = load(path)
    for param in doc["spec"]["params"]:
        if param["name"] == "sapMplDiagnosticSeconds":
            seconds = param.get("value")
            check(isinstance(seconds, str) and seconds.isdecimal() and 1 <= int(seconds) <= 600,
                  f"{path}: sapMplDiagnosticSeconds must be a string from 1 to 600")
            param["value"] = ""
        elif param["name"] in {"skipEicValidation", "skipAutomatedTests", "sapBrowserSlackNotify"}:
            check(param.get("value") in ("true", "false"), f"{path}: {param['name']} must be a boolean string")
            if os.path.dirname(path) == EXAMPLES:
                check(param.get("value") == "false", f"{path}: {param['name']} must default to false")
            param["value"] = ""
        elif param["name"] in {
            "sapEicInstallVersion", "sapEicUpgradeVersion", "platformUpgradeMode",
            "platformUpgradeVersion", "platformUpgradeTimeout", "ossm3Channel", "jiraIssueKey",
        }:
            check(isinstance(param.get("value"), str), f"{path}: {param['name']} must be a string")
            param["value"] = ""
    return doc


pipelines = {}
for path in sorted(glob.glob(os.path.join(ROOT, "pipelines", "*.yaml"))):
    doc = load(path)
    pipelines[doc["metadata"]["name"]] = doc["spec"]

for name, spec in SPECS.items():
    label = name.replace("-validation-pipeline", "")
    pipeline = pipelines.get(name)
    check(pipeline is not None, f"{label}: pipeline not found")
    if pipeline is None:
        continue
    params = {p["name"]: p for p in pipeline["params"]}
    tasks = {t["name"]: t for t in pipeline["tasks"]}

    check("restrictedResourcesComponents" not in params,
          f"{label}: restrictedResourcesComponents must be split into elmZipFolders and eicZipFolders")
    check(params.get("elmZipFolders", {}).get("default") == spec["elm_default"],
          f"{label}: elmZipFolders default must be {spec['elm_default']!r}")
    check(params.get("eicZipFolders", {}).get("default") == spec["eic_default"],
          f"{label}: eicZipFolders default must be {spec['eic_default']!r}")
    for gone in ("approval-upload-restricted-resources", "apply-rbac"):
        check(gone not in tasks, f"{label}: {gone} must be replaced by the two passes")

    # The prefix task creates the folders of both passes and archives earlier
    # zips into archive/ before creating the folder markers.
    prefix = tasks.get("prepare-restricted-resources-prefix", {})
    check(task_param(prefix, "components") == f"{ELM} {EIC}",
          f"{label}: prepare-restricted-resources-prefix must create the ELM and the EIC folders")
    check(task_param(prefix, "archiveExisting") == "true",
          f"{label}: prepare-restricted-resources-prefix must archive earlier zips (archiveExisting: \"true\")")

    for task_name, (components, folders, secrets) in spec["waits"].items():
        task = tasks.get(task_name, {})
        check(task.get("taskRef", {}).get("name") == "ossm3-wait-for-restricted-resources",
              f"{label}: {task_name} must use ossm3-wait-for-restricted-resources (a task, not an approval)")
        check(task_param(task, "s3Prefix") == "$(params.s3Prefix)", f"{label}: {task_name} s3Prefix must be $(params.s3Prefix)")
        check(task_param(task, "components") == components, f"{label}: {task_name} components must be {components}")
        instructions = task_param(task, "instructions") or ""
        for needle in folders + secrets:
            check(needle in instructions, f"{label}: {task_name} instructions must name {needle}")
        check(instructions.strip().endswith(UPLOAD_PLAN), f"{label}: {task_name} instructions must end with {UPLOAD_PLAN}")

    for task_name, components in (("apply-elm-resources", ELM), ("apply-eic-resources", EIC)):
        task = tasks.get(task_name, {})
        check(task.get("taskRef", {}).get("name") == "ossm3-download-and-apply-rbac",
              f"{label}: {task_name} must use ossm3-download-and-apply-rbac")
        check(task_param(task, "requiredComponents") == components,
              f"{label}: {task_name} requiredComponents must be {components}")

    check(task_param(tasks.get("apply-elm-resources", {}), "archiveAfterApply") is None,
          f"{label}: apply-elm-resources must not set archiveAfterApply")
    check(task_param(tasks.get("apply-eic-resources", {}), "archiveAfterApply") == "true",
          f"{label}: apply-eic-resources must set archiveAfterApply: \"true\"")

    # Parallel Round 2 EIC upgrade watcher
    watcher = tasks.get("watch-eic-upgrade-resources")
    approval_round2 = tasks.get("approval-second-test-round")
    check(watcher is not None, f"{label}: watch-eic-upgrade-resources must exist")
    if watcher is not None and approval_round2 is not None:
        check(watcher.get("taskRef", {}).get("name") == "ossm3-watch-eic-upgrade-resources",
              f"{label}: watch-eic-upgrade-resources must use ossm3-watch-eic-upgrade-resources")
        check(set(watcher.get("runAfter", [])) == set(approval_round2.get("runAfter", [])),
              f"{label}: watch-eic-upgrade-resources runAfter must match approval-second-test-round")
        check(task_param(watcher, "s3Prefix") == "$(params.s3Prefix)",
              f"{label}: watch-eic-upgrade-resources s3Prefix must be $(params.s3Prefix)")
        check(task_param(watcher, "components") == EIC,
              f"{label}: watch-eic-upgrade-resources components must be {EIC}")
        check(task_param(watcher, "pipelineRun") == "$(context.pipelineRun.name)",
              f"{label}: watch-eic-upgrade-resources pipelineRun must be $(context.pipelineRun.name)")

    round2_entries = [n for n, t in tasks.items() if "approval-second-test-round" in t.get("runAfter", [])]
    check(bool(round2_entries), f"{label}: expected Round 2 tasks after approval-second-test-round")
    for task_name in round2_entries:
        check("watch-eic-upgrade-resources" in tasks[task_name].get("runAfter", []),
              f"{label}: {task_name} must runAfter watch-eic-upgrade-resources")

    for task_name, run_after in spec["run_after"].items():
        task = tasks.get(task_name)
        check(task is not None, f"{label}: {task_name} must exist")
        if task is not None:
            got = set(task.get("runAfter", []))
            check(got == run_after, f"{label}: {task_name} runAfter must be {sorted(run_after)}, got {sorted(got)}")

    gate = spec.get("eic_pass_gate")
    if gate:
        param, value = gate
        for task_name in ("wait-eic-zip", "apply-eic-resources", "prepare-namespaces-eic", "configure-mesh-eic", "watch-eic-upgrade-resources"):
            whens = tasks.get(task_name, {}).get("when", [])
            check(any(w.get("input") == f"$(params.{param})" and w.get("operator") == "in" and w.get("values") == [value]
                      for w in whens),
                  f"{label}: {task_name} must be gated by {param} in [{value}]")

    for task_name, ref in spec["task_refs"].items():
        check(tasks.get(task_name, {}).get("taskRef", {}).get("name") == ref,
              f"{label}: {task_name} must re-run {ref}")

    # Active runs must match the example apart from cloud test settings.
    for run_file, expected in spec["run_files"].items():
        example = os.path.join(EXAMPLES, run_file)
        active = os.path.join(ROOT, run_file)
        if os.path.exists(active):
            if label in ("aro-ossm3-single-eic", "aro-hcp-ossm3-single-eic", "rosa-ossm3-single-eic"):
                check(cloud_run_template(active) == cloud_run_template(example),
                      f"{active} differs from {example} outside the allowed test settings")
            else:
                with open(active, "rb") as a, open(example, "rb") as e:
                    check(a.read() == e.read(), f"{active} and {example} must be identical")
        run_doc = load(example)
        run_params = {p["name"]: p["value"] for p in run_doc["spec"]["params"]}
        for param, value in expected.items():
            check(run_params.get(param) == value, f"{run_file}: {param} must be {value!r}")
        check("restrictedResourcesComponents" not in run_params,
              f"{run_file}: restrictedResourcesComponents is no longer a pipeline param")
        if gate:
            listed_tasks = [t.strip() for t in run_doc["metadata"]["annotations"]["pipelinesascode.tekton.dev/task"].strip("[]").split(",")]
            check("./.tekton/tasks/ossm3-watch-eic-upgrade-resources-task.yaml" in listed_tasks,
                  f"{run_file}: pipelinesascode.tekton.dev/task must include ossm3-watch-eic-upgrade-resources-task.yaml")

# No pipeline may still apply restricted resources in one pass
for name, pipeline in pipelines.items():
    for task in pipeline["tasks"]:
        if task.get("taskRef", {}).get("name") == "ossm3-download-and-apply-rbac":
            check(task["name"] in ("apply-elm-resources", "apply-eic-resources"),
                  f"{name}: {task['name']} applies restricted resources outside the two passes")

if failures:
    for f in failures:
        print(f"❌ FAIL: {f}")
    sys.exit(1)
print(f"✅ PASS: two-pass restricted-resources wiring ({len(SPECS)} pipelines)")
PY

echo ""
echo "✅ ALL TESTS PASSED"
