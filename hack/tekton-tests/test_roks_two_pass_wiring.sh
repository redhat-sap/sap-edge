#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

cd "$(dirname "$0")"

echo "============================================"
echo "Test: ROKS two-pass apply wiring"
echo "============================================"

# ROKS pipeline two-pass apply invariants: ELM zip wait → apply-elm-resources →
# generate SA kubeconfig → EIC zip wait → apply-eic-resources → re-apply mesh labels.
python3 -I - ../../.tekton/pipelines/roks-ossm3-single-eic-validation-pipeline.yaml \
  ../../.tekton/pipelines/hcp-*.yaml <<'PY'
import sys
import yaml

failures = []


def check(cond, msg):
    if not cond:
        failures.append(msg)


def load(path):
    with open(path, encoding="utf-8") as f:
        doc = yaml.safe_load(f)
    spec = doc["spec"]
    params = {p["name"]: p for p in spec["params"]}
    tasks = {t["name"]: t for t in spec["tasks"]}
    tasks.update({t["name"]: t for t in spec.get("finally", [])})
    return doc["metadata"]["name"], params, tasks


def task_param(task, name):
    for p in task.get("params", []):
        if p["name"] == name:
            return p["value"]
    return None


def run_after_set(task):
    return set(task.get("runAfter", []))


UPLOAD_PLAN = "$(tasks.prepare-restricted-resources-prefix.results.uploadPlan)"

# ROKS pipeline
roks_path = sys.argv[1]
name, params, tasks = load(roks_path)

# No approval-upload-restricted-resources task
check("approval-upload-restricted-resources" not in tasks,
      "ROKS: approval-upload-restricted-resources must be deleted")

# prepare-restricted-resources-prefix has archiveExisting: "true"
prefix_task = tasks.get("prepare-restricted-resources-prefix")
check(prefix_task is not None, "ROKS: prepare-restricted-resources-prefix must exist")
if prefix_task:
    check(task_param(prefix_task, "archiveExisting") == "true",
          "ROKS: prepare-restricted-resources-prefix must have archiveExisting: \"true\"")

# wait-elm-zip
elm_wait = tasks.get("wait-elm-zip")
check(elm_wait is not None, "ROKS: wait-elm-zip must exist")
if elm_wait:
    check(run_after_set(elm_wait) == {"prepare-restricted-resources-prefix"},
          f"ROKS: wait-elm-zip runAfter must be [prepare-restricted-resources-prefix], got {run_after_set(elm_wait)}")
    check(task_param(elm_wait, "s3Prefix") == "restricted-resources/$(params.clusterName)/",
          "ROKS: wait-elm-zip s3Prefix must be restricted-resources/$(params.clusterName)/")
    check(task_param(elm_wait, "components") == "elm",
          "ROKS: wait-elm-zip components must be \"elm\"")
    instructions = task_param(elm_wait, "instructions")
    check(instructions and "Edge Lifecycle Management" in instructions and "elm/" in instructions,
          "ROKS: wait-elm-zip instructions must mention ELM and elm/ folder")
    # The upload plan (folders, console and aws s3 cp steps) is a result of
    # the prefix task, which has no `when` (no skip cascade)
    check(instructions and instructions.strip().endswith(UPLOAD_PLAN),
          f"ROKS: wait-elm-zip instructions must end with {UPLOAD_PLAN}")

# apply-elm-resources (renamed from apply-rbac)
check("apply-rbac" not in tasks, "ROKS: apply-rbac must be renamed to apply-elm-resources")
elm_apply = tasks.get("apply-elm-resources")
check(elm_apply is not None, "ROKS: apply-elm-resources must exist")
if elm_apply:
    # sap-browser-access records the cluster's pre-run Edge Node ID before the
    # ELM zip is applied, also when the zip was uploaded by hand early
    check(run_after_set(elm_apply) == {"verify-operators", "wait-elm-zip", "sap-browser-access"},
          f"ROKS: apply-elm-resources runAfter must be [verify-operators, wait-elm-zip, sap-browser-access], got {run_after_set(elm_apply)}")
    check(task_param(elm_apply, "requiredComponents") == "elm",
          "ROKS: apply-elm-resources requiredComponents must be \"elm\"")
    check(task_param(elm_apply, "s3Prefix") == "restricted-resources/$(params.clusterName)/",
          "ROKS: apply-elm-resources s3Prefix must be restricted-resources/$(params.clusterName)/")
    check(task_param(elm_apply, "archiveAfterApply") is None,
          "ROKS: apply-elm-resources must not set archiveAfterApply")

# prepare-namespaces depends on apply-elm-resources
prep_ns = tasks.get("prepare-namespaces")
check(prep_ns is not None, "ROKS: prepare-namespaces must exist")
if prep_ns:
    check(run_after_set(prep_ns) == {"apply-elm-resources"},
          f"ROKS: prepare-namespaces runAfter must be [apply-elm-resources], got {run_after_set(prep_ns)}")

# configure-mesh depends on prepare-namespaces (unchanged)
mesh = tasks.get("configure-mesh")
check(mesh is not None, "ROKS: configure-mesh must exist")
if mesh:
    check(run_after_set(mesh) == {"prepare-namespaces"},
          f"ROKS: configure-mesh runAfter must be [prepare-namespaces], got {run_after_set(mesh)}")

# generate-sa-based-kubeconfig depends on configure-mesh (unchanged)
gen_kc = tasks.get("generate-sa-based-kubeconfig")
check(gen_kc is not None, "ROKS: generate-sa-based-kubeconfig must exist")
if gen_kc:
    check(run_after_set(gen_kc) == {"configure-mesh"},
          f"ROKS: generate-sa-based-kubeconfig runAfter must be [configure-mesh], got {run_after_set(gen_kc)}")

# wait-eic-zip
eic_wait = tasks.get("wait-eic-zip")
check(eic_wait is not None, "ROKS: wait-eic-zip must exist")
if eic_wait:
    check(run_after_set(eic_wait) == {"generate-sa-based-kubeconfig"},
          f"ROKS: wait-eic-zip runAfter must be [generate-sa-based-kubeconfig], got {run_after_set(eic_wait)}")
    check(task_param(eic_wait, "s3Prefix") == "restricted-resources/$(params.clusterName)/",
          "ROKS: wait-eic-zip s3Prefix must be restricted-resources/$(params.clusterName)/")
    check(task_param(eic_wait, "components") == "edge-icell",
          "ROKS: wait-eic-zip components must be \"edge-icell\"")
    instructions = task_param(eic_wait, "instructions")
    check(instructions and "Edge Integration Cell" in instructions and "edge-icell/" in instructions,
          "ROKS: wait-eic-zip instructions must mention EIC and edge-icell/ folder")
    check(instructions and instructions.strip().endswith(UPLOAD_PLAN),
          f"ROKS: wait-eic-zip instructions must end with {UPLOAD_PLAN}")

# apply-eic-resources
eic_apply = tasks.get("apply-eic-resources")
check(eic_apply is not None, "ROKS: apply-eic-resources must exist")
if eic_apply:
    check(run_after_set(eic_apply) == {"wait-eic-zip"},
          f"ROKS: apply-eic-resources runAfter must be [wait-eic-zip], got {run_after_set(eic_apply)}")
    check(task_param(eic_apply, "requiredComponents") == "edge-icell",
          "ROKS: apply-eic-resources requiredComponents must be \"edge-icell\"")
    check(task_param(eic_apply, "s3Prefix") == "restricted-resources/$(params.clusterName)/",
          "ROKS: apply-eic-resources s3Prefix must be restricted-resources/$(params.clusterName)/")
    check(task_param(eic_apply, "archiveAfterApply") == "true",
          "ROKS: apply-eic-resources must set archiveAfterApply: \"true\"")

# prepare-namespaces-eic
prep_ns_eic = tasks.get("prepare-namespaces-eic")
check(prep_ns_eic is not None, "ROKS: prepare-namespaces-eic must exist")
if prep_ns_eic:
    check(run_after_set(prep_ns_eic) == {"apply-eic-resources"},
          f"ROKS: prepare-namespaces-eic runAfter must be [apply-eic-resources], got {run_after_set(prep_ns_eic)}")

# configure-mesh-eic
mesh_eic = tasks.get("configure-mesh-eic")
check(mesh_eic is not None, "ROKS: configure-mesh-eic must exist")
if mesh_eic:
    check(run_after_set(mesh_eic) == {"prepare-namespaces-eic"},
          f"ROKS: configure-mesh-eic runAfter must be [prepare-namespaces-eic], got {run_after_set(mesh_eic)}")

# approval-elm-eic-iflow-deployed depends on configure-mesh-eic, registry-access,
# wait-sap-browser-deploy and fix-shared-fs-permissions
approval = tasks.get("approval-elm-eic-iflow-deployed")
check(approval is not None, "ROKS: approval-elm-eic-iflow-deployed must exist")
if approval:
    check(run_after_set(approval) == {"configure-mesh-eic", "registry-access", "wait-sap-browser-deploy", "fix-shared-fs-permissions"},
          f"ROKS: approval-elm-eic-iflow-deployed runAfter must be [configure-mesh-eic, registry-access, wait-sap-browser-deploy, fix-shared-fs-permissions], got {run_after_set(approval)}")
    description = task_param(approval, "description")
    check(description and "registration and EIC deployment" in description,
          "ROKS: approval-elm-eic-iflow-deployed description must mention registration and EIC deployment")

# watch-eic-upgrade-resources runs in parallel with approval-second-test-round
watcher = tasks.get("watch-eic-upgrade-resources")
approval_round2 = tasks.get("approval-second-test-round")
check(watcher is not None, "ROKS: watch-eic-upgrade-resources must exist")
if watcher and approval_round2:
    check(watcher.get("taskRef", {}).get("name") == "ossm3-watch-eic-upgrade-resources",
          "ROKS: watch-eic-upgrade-resources must use ossm3-watch-eic-upgrade-resources")
    check(run_after_set(watcher) == run_after_set(approval_round2),
          f"ROKS: watch-eic-upgrade-resources runAfter must match approval-second-test-round, got {run_after_set(watcher)}")
    whens = watcher.get("when", [])
    check(any(w.get("input") == "$(params.skipEicValidation)" and w.get("operator") == "in" and w.get("values") == ["false"]
              for w in whens),
          "ROKS: watch-eic-upgrade-resources must be gated by skipEicValidation in [false]")
    check(task_param(watcher, "components") == "edge-icell",
          "ROKS: watch-eic-upgrade-resources components must be \"edge-icell\"")
    check(task_param(watcher, "s3Prefix") == "restricted-resources/$(params.clusterName)/",
          "ROKS: watch-eic-upgrade-resources s3Prefix must be restricted-resources/$(params.clusterName)/")
    check(task_param(watcher, "pipelineRun") == "$(context.pipelineRun.name)",
          "ROKS: watch-eic-upgrade-resources pipelineRun must be $(context.pipelineRun.name)")
    for round2_task in ("test-httpbinipfilter-round2", "test-http-test1-round2", "test-http-testelster-round2", "test-slvredis-round2"):
        check({"approval-second-test-round", "watch-eic-upgrade-resources"}.issubset(run_after_set(tasks.get(round2_task, {}))),
              f"ROKS: {round2_task} must runAfter approval-second-test-round and watch-eic-upgrade-resources")

# HCP OSSM3 pipelines with prepare-restricted-resources-prefix must set archiveExisting: "true"
for hcp_path in sys.argv[2:]:
    name, params, tasks = load(hcp_path)
    if "prepare-restricted-resources-prefix" in tasks:
        archive_param = task_param(tasks["prepare-restricted-resources-prefix"], "archiveExisting")
        check(archive_param == "true",
              f"{name}: prepare-restricted-resources-prefix must set archiveExisting: \"true\" (got {archive_param})")

if failures:
    for f in failures:
        print(f"❌ FAIL: {f}")
    sys.exit(1)
print("✅ PASS: ROKS two-pass apply wiring")
PY

echo ""
echo "✅ ALL TESTS PASSED"
