#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
# SPDX-License-Identifier: Apache-2.0

set -euo pipefail

cd "$(dirname "$0")"

echo "============================================"
echo "Test: pipeline and run file naming"
echo "============================================"

# Naming rule (.tekton/README.md, "Pipelines"):
#   .tekton/pipelines/<name>-pipeline.yaml   metadata.name <name>-pipeline
#   <run dir>/<name>[-<variant>]-run.yaml    pipelineRef <name>-pipeline,
#                                            generateName <name>[-<variant>]-pr{{ pull_request_number }}-
#   HCP run files: hostedClusterName hcp-<hub>-<variant>-pr<N> (route host fits 63 chars),
#                  s3Prefix restricted-resources/<hostedClusterName>/
#   "ossm3" in <name>  <=>  restricted access (the pipeline applies SAP's
#                           restricted-resources zips)
python3 -I - ../../.tekton <<'PY'
import glob
import os
import sys

import yaml

ROOT = sys.argv[1]
failures = []


def check(cond, msg):
    if not cond:
        failures.append(msg)


def load_all(path):
    with open(path, encoding="utf-8") as f:
        return [d for d in yaml.safe_load_all(f) if d]


# Keep installed ARO resources and generated run names stable across the file rename.
def file_prefix(name):
    if name.startswith("aro-hcp-"):
        return name.replace("aro-hcp-", "aro-", 1)
    if name.startswith("aro-"):
        return name.replace("aro-", "aro-classic-", 1)
    return name


pipelines = {}
for path in sorted(glob.glob(os.path.join(ROOT, "pipelines", "*.yaml"))):
    for doc in load_all(path):
        if doc.get("kind") != "Pipeline":
            continue
        name = doc["metadata"]["name"]
        pipelines[name] = doc
        check(os.path.basename(path) == f"{file_prefix(name)}.yaml", f"{path}: expected {file_prefix(name)}.yaml")
        check(name.endswith("-pipeline"), f"{name}: pipeline names end in -pipeline")
        restricted = any(t.get("taskRef", {}).get("name") == "ossm3-download-and-apply-rbac"
                         for t in doc["spec"]["tasks"])
        check(("ossm3" in name) == restricted,
              f"{name}: 'ossm3' in the name must mean restricted access (applies restricted-resources: {restricted})")

run_files = sorted(glob.glob(os.path.join(ROOT, "*-run.yaml"))
                   + glob.glob(os.path.join(os.path.dirname(ROOT), ".tekton-examples", "*-run.yaml")))
check(run_files, "no run files found")
for path in run_files:
    for doc in load_all(path):
        if doc.get("kind") != "PipelineRun":
            continue
        pipeline = doc["spec"]["pipelineRef"]["name"]
        check(pipeline in pipelines, f"{path}: pipelineRef {pipeline} does not exist")
        stem = pipeline[: -len("-pipeline")] if pipeline.endswith("-pipeline") else pipeline
        file_stem = os.path.basename(path)[: -len("-run.yaml")]
        expected = file_prefix(stem)
        check(file_stem == expected or file_stem.startswith(f"{expected}-"),
              f"{path}: file name must be {expected}[-<variant>]-run.yaml (pipelineRef {pipeline})")
        generate_name = doc["metadata"].get("generateName", "")
        run_stem = stem + file_stem[len(expected):]
        check(generate_name == f"{run_stem}-pr{{{{ pull_request_number }}}}-",
              f"{path}: generateName must be {run_stem}-pr{{{{ pull_request_number }}}}-, got {generate_name!r}")

        if pipeline.startswith("aro-"):
            paths = yaml.safe_load(doc["metadata"]["annotations"]["pipelinesascode.tekton.dev/task"])
            refs = {t.get("taskRef", {}).get("name") for t in pipelines[pipeline]["spec"]["tasks"]
                    + pipelines[pipeline]["spec"].get("finally", [])}
            for task_path in paths:
                if not os.path.basename(task_path).startswith("aro-"):
                    continue
                task = load_all(os.path.join(ROOT, "..", task_path))[0]["metadata"]["name"]
                check(task in refs, f"{path}: {task_path} does not match a task in {pipeline}")
                check(task.startswith("aro-hcp-") == pipeline.startswith("aro-hcp-"),
                      f"{path}: {task_path} uses the wrong ARO architecture")

        # HCP: hcp-<hub>-<variant>-pr<N>; the hub Route host
        # kube-apiserver-external-<hostedClusterNamespace>-<name> must fit in 63 characters
        params = {p["name"]: p.get("value") for p in doc["spec"].get("params", [])}
        cluster = params.get("hostedClusterName")
        if pipeline.startswith("hcp-") and cluster:
            hub = params.get("hubClusterName", "")
            check(cluster.startswith(f"hcp-{hub}-") and cluster.endswith("-pr{{ pull_request_number }}"),
                  f"{path}: hostedClusterName must be hcp-{hub}-<variant>-pr{{{{ pull_request_number }}}}, got {cluster!r}")
            label = f"kube-apiserver-external-{params.get('hostedClusterNamespace', 'clusters')}-" \
                    + cluster.replace("{{ pull_request_number }}", "9999")
            check(len(label) <= 63,
                  f"{path}: hostedClusterName {cluster!r} too long: route host label {label} has {len(label)} > 63 characters")
            if "s3Prefix" in params:
                check(params["s3Prefix"] == f"restricted-resources/{cluster}/",
                      f"{path}: s3Prefix must be restricted-resources/{cluster}/, got {params['s3Prefix']!r}")

if failures:
    for f in failures:
        print(f"❌ FAIL: {f}")
    sys.exit(1)
print(f"✅ PASS: naming ({len(pipelines)} pipelines, {len(run_files)} run files)")
PY

echo ""
echo "✅ ALL TESTS PASSED"
