#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
"""Merge only registry.redhat.io from a pipeline Secret on stdin into ARO HCP."""

import base64
import json
import os
import subprocess
import sys
import time

REGISTRY = "registry.redhat.io"
ADDITIONAL = "additional-pull-secret"
GLOBAL = "global-pull-secret"
KEY = ".dockerconfigjson"
TYPE = "kubernetes.io/dockerconfigjson"


def oc(*args, body=None):
    # Kubernetes errors can echo the submitted object. Keep both streams private.
    result = subprocess.run(
        ["oc", "--request-timeout=20s", "-n", "kube-system", *args],
        input=json.dumps(body) if body is not None else "",
        capture_output=True, text=True,
    )
    if result.returncode:
        name = args[2] if args[0] == "get" else ADDITIONAL
        raise SystemExit(f"Cannot {args[0]} kube-system/{name}. Check target access and retry.")
    return result.stdout


def read_secret(name):
    raw = oc("get", "secret", name, "--ignore-not-found", "-o", "json")
    return json.loads(raw) if raw.strip() else None


def config(secret, source=False):
    data = secret["data"]
    encoded = data.get(KEY) or (data["PULL_SECRET"] if source else None)
    value = json.loads(base64.b64decode(encoded, validate=True))
    if not isinstance(value["auths"], dict):
        raise ValueError
    return value


def source_auth(secret):
    try:
        auth = config(secret, source=True)["auths"][REGISTRY]["auth"]
        user, _, password = base64.b64decode(auth, validate=True).partition(b":")
        if not user or not password:
            raise ValueError
        return auth
    except (AttributeError, KeyError, ValueError, TypeError):
        raise SystemExit(f"Missing or invalid {REGISTRY} auth in PULL_SECRET or {KEY}.") from None


def sync(auth, timeout=300):
    current = read_secret(ADDITIONAL)
    if current is None:
        current = {"apiVersion": "v1", "kind": "Secret", "type": TYPE, "data": {},
                   "metadata": {"namespace": "kube-system", "name": ADDITIONAL}}
        docker = {"auths": {}}
        verb = "create"
    else:
        if current.get("type") != TYPE or not current["metadata"].get("resourceVersion"):
            raise SystemExit(f"Unexpected {ADDITIONAL} type or missing resourceVersion.")
        # Keep the resourceVersion so a concurrent edit causes a conflict.
        docker = config(current)
        verb = "replace"

    if docker["auths"].get(REGISTRY, {}).get("auth") != auth:
        docker["auths"][REGISTRY] = {"auth": auth}
        current["data"][KEY] = base64.b64encode(json.dumps(docker).encode()).decode()
        oc(verb, "-f", "-", body=current)

    print(f"Waiting for ARO HCP to merge {REGISTRY} into {GLOBAL}...", flush=True)
    deadline = time.monotonic() + timeout
    while True:
        merged = read_secret(GLOBAL)
        if merged and config(merged)["auths"].get(REGISTRY, {}).get("auth") == auth:
            print(f"Confirmed {REGISTRY} credential in {GLOBAL}.")
            return
        if time.monotonic() >= deadline:
            raise SystemExit(f"Timed out waiting for {REGISTRY} in kube-system/{GLOBAL}.")
        time.sleep(5)


if __name__ == "__main__":
    if not os.environ.get("KUBECONFIG"):
        sys.exit("An explicit target ARO HCP KUBECONFIG is required.")
    try:
        sync(source_auth(json.load(sys.stdin)))
    except (AttributeError, KeyError, ValueError, TypeError):
        sys.exit("Malformed pull secret. Check the pipeline Secret and ARO HCP Docker config.")
