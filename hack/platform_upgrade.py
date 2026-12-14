#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
"""Reconcile one standard ARO or ROSA HCP upgrade under the Task's deadline."""

import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time


class Waiting(Exception):
    """Observe again without declaring the upgrade successful."""


def parse(value, *, target=False):
    pattern = r"\d+\.\d+(?:\.\d+)?" if target else r"\d+\.\d+\.\d+"
    if not re.fullmatch(pattern, value):
        raise ValueError(f"Invalid OpenShift version {value!r}")
    return tuple(map(int, value.split(".")))


def display(version):
    return ".".join(map(str, version))


def reached(current, target):
    return current[:len(target)] == target


def choose(current, target, offers):
    """Prefer a direct recommended edge, then the nearest stream or a prerequisite patch."""
    candidates = [v for v in offers if current < v and v[:len(target)] <= target]
    direct = [v for v in candidates if reached(v, target)]
    if direct:
        return max(direct)
    streams = [v[:2] for v in candidates if v[:2] > current[:2]]
    if streams:
        return max(v for v in candidates if v[:2] == min(streams))
    if candidates:
        return max(candidates)
    raise Waiting(f"No recommended path from {display(current)} to {display(target)}. "
                  "Review upgrade risks and required acknowledgements, or upgrade manually.")


def run(*args):
    try:
        # Never answer interactive acknowledgements or retry a timed-out write blindly.
        return subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE,
                              text=True, timeout=180, check=True).stdout
    except (subprocess.CalledProcessError, subprocess.TimeoutExpired) as exc:
        raise Waiting(f"{args[0]} {args[1]} failed. Check provider status and credentials.") from exc


def get(resource, *args):
    return json.loads(run("oc", "get", resource, *args, "-o", "json"))


def conditions(obj):
    return {entry["type"]: entry["status"] for entry in obj.get("status", {}).get("conditions", [])}


def check_health(platform, mesh):
    nodes = get("nodes")["items"]
    if not nodes or any(conditions(n).get("Ready") != "True" or n["spec"].get("unschedulable")
                        for n in nodes):
        raise Waiting("Waiting for all nodes to be Ready and schedulable after draining.")
    if platform == "aro":
        for resource, required in [
            ("clusteroperators", {"Available": "True", "Progressing": "False", "Degraded": "False"}),
            ("machineconfigpools", {"Updated": "True", "Updating": "False", "Degraded": "False"}),
        ]:
            items = get(resource)["items"]
            if not items:
                raise Waiting(f"No {resource} reported.")
            for item in items:
                flags = conditions(item)
                if any(flags.get(k) != v for k, v in required.items()):
                    raise Waiting(f"Check {resource}/{item['metadata']['name']} readiness.")
    if mesh:
        if conditions(get("istio", "default", "-n", "istio-system")).get("Ready") != "True":
            raise Waiting("Waiting for Istio/default Ready.")
        services = get("services", "-A")["items"]
        for svc in services:
            if svc["metadata"]["name"] != "istio-ingressgateway":
                continue
            ns = svc["metadata"]["namespace"]
            if ns not in ("istio-system", "istio-gateways"):
                continue
            if not svc.get("status", {}).get("loadBalancer", {}).get("ingress"):
                continue
            slices = get("endpointslices", "-n", ns, "-l",
                         "kubernetes.io/service-name=istio-ingressgateway")["items"]
            if any(ep.get("conditions", {}).get("ready") is True
                   for item in slices for ep in item.get("endpoints", [])):
                break
        else:
            raise Waiting("Waiting for the Istio gateway load balancer and ready endpoints.")
    return nodes


class Upgrade:
    def __init__(self, platform, mode, target, mesh, channel="", cluster=""):
        self.platform = platform
        self.mode = mode
        self.target = parse(target, target=True)
        self.mesh = mesh
        self.channel = channel
        self.cluster = cluster
        self.requested = set()
        if mode not in ("auto", "manual") or platform not in ("aro", "rosa"):
            raise ValueError("Unsupported upgrade mode or platform")
        if channel and not re.fullmatch(r"(stable|fast|eus)-" + re.escape(display(self.target[:2])), channel):
            raise ValueError("The upgrade channel must match the target stream")

    def submit(self, key, *command):
        if self.mode != "auto":
            raise Waiting("Manual mode. Complete the upgrade in the provider console.")
        if key in self.requested:
            raise Waiting(f"Already requested {key}. Check provider status and complete manually if blocked.")
        self.requested.add(key)
        print("Requesting", *command)
        run(*command)
        raise Waiting(f"Requested {key}. Waiting for the provider to report completion.")

    def done(self, current):
        if reached(current, self.target):
            return True
        if current[:len(self.target)] > self.target:
            raise ValueError(f"Current version {display(current)} exceeds the target. Downgrades are disabled.")
        if self.mode == "manual":
            raise Waiting(f"Manual mode. Upgrade {display(current)} to {display(self.target)} externally.")
        return False

    def aro(self):
        cv = get("clusterversion", "version")
        status = cv["status"]
        flags = conditions(cv)
        history = status.get("history") or [{}]
        desired = status["desired"]
        version = desired["version"]
        requested = (cv["spec"].get("desiredUpdate") or {}).get("version")
        if (history[0].get("state") != "Completed" or history[0].get("version") != version
                or (requested and requested != version) or flags.get("Progressing") != "False"
                or flags.get("Available") != "True" or flags.get("Failing") == "True"):
            raise Waiting(f"ClusterVersion {version} is not complete and healthy. Check oc adm upgrade.")
        current = parse(version)
        check_health("aro", self.mesh)
        if self.done(current):
            return current

        # Use the next advertised stable stream, including major transitions.
        # A channel is a discovery request, never proof that an edge exists.
        channels = set(desired.get("channels") or [])
        channels.add(cv["spec"].get("channel") or "")
        streams = [parse(ch[7:], target=True) for ch in channels if re.fullmatch(r"stable-\d+\.\d+", ch)]
        intermediate = [s for s in streams if current[:2] < s < self.target[:2]]
        if current[0] == self.target[0] and current[1] + 1 < self.target[1]:
            intermediate.append((current[0], current[1] + 1))
        stream = min(intermediate, default=self.target[:2])
        channel = self.channel if self.channel and stream == self.target[:2] else "stable-" + display(stream)
        if cv["spec"].get("channel") != channel:
            self.submit((version, channel), "oc", "adm", "upgrade", "channel", channel)
        if flags.get("RetrievedUpdates") != "True":
            raise Waiting(f"Waiting for updates on {channel}. Check oc adm upgrade.")
        offers = [parse(u["version"]) for u in (status.get("availableUpdates") or [])
                  if re.fullmatch(r"\d+\.\d+\.\d+", u["version"])]
        if flags.get("Upgradeable") in ("False", "Unknown"):
            blocker = next(c for c in status["conditions"] if c["type"] == "Upgradeable")
            print("Minor upgrade blocked. Review oc adm upgrade:", blocker.get("message", blocker.get("reason")))
            offers = [v for v in offers if v[:2] == current[:2]]
        if status.get("conditionalUpdates"):
            print("Ignoring conditional updates. Review risks with oc adm upgrade recommend.")
        selected = choose(current, self.target, offers)
        self.submit(("aro", version), "oc", "adm", "upgrade", "--to=" + display(selected))

    def rosa_offers(self, pool=None):
        selector = ["--machinepool", pool] if pool else []
        # The JSON form omits recommendation and scheduling notes.
        table = run("rosa", "list", "upgrades", "-c", self.cluster, "--color", "never", *selector)
        offers = []
        for line in table.splitlines():
            match = re.fullmatch(r"(\d+\.\d+\.\d+)\s*(.*)", line.strip())
            if not match:
                continue
            note = match[2].strip().lower()
            if note and note != "recommended":
                raise Waiting(f"Check existing ROSA upgrade for {pool or 'control plane'}: {note}")
            if note == "recommended":
                offers.append(parse(match[1]))
        return offers

    @staticmethod
    def rosa_version(obj):
        version = obj["version"]
        if isinstance(version, dict):
            version = version.get("raw_id") or version["id"]
        return parse(version.removeprefix("openshift-v"))

    def rosa(self):
        info = json.loads(run("rosa", "describe", "cluster", "-c", self.cluster, "-o", "json"))
        if info.get("hypershift", {}).get("enabled") is not True:
            raise ValueError("Expected a ROSA hosted control plane")
        api = info["api"]["url"].rstrip("/")
        if run("oc", "whoami", "--show-server").strip().rstrip("/") != api:
            raise ValueError("ROSA cluster does not match the workspace kubeconfig")
        if info["state"] != "ready":
            raise Waiting(f"ROSA cluster state is {info['state']}.")
        current = self.rosa_version(info)
        complete = self.done(current)
        offers = self.rosa_offers()
        pools = json.loads(run("rosa", "list", "machinepools", "-c", self.cluster, "-o", "json"))
        if not pools:
            raise Waiting("No ROSA machine pools reported.")
        nodes = check_health("rosa", self.mesh)
        # Reconcile workers with each completed control plane hop before the next.
        for pool in pools:
            name = pool["id"]
            worker = self.rosa_version(pool)
            pool_offers = self.rosa_offers(name)
            if worker == current:
                state = pool.get("status") or {}
                replicas = pool.get("replicas")
                if replicas is not None and state.get("ready_replicas", replicas) != replicas:
                    raise Waiting(f"Waiting for ready replicas in machine pool {name}.")
                continue
            if worker > current:
                raise Waiting(f"Pool {name} is ahead of the control plane. Check ROSA status.")
            if self.mode == "manual":
                raise Waiting(f"Manual mode. Upgrade pool {name} to {display(current)}.")
            selected = choose(worker, current, pool_offers)
            self.submit((name, display(worker)), "rosa", "upgrade", "machinepool", name,
                        "-c", self.cluster, "--version", display(selected))
        # A pool can report its new desired version before the node rollout ends.
        server = json.loads(run("oc", "version", "-o", "json"))
        release = server.get("openshiftVersion")
        if release and release != display(current):
            raise Waiting(f"OpenShift API reports {release}, expected {display(current)}.")
        api_stream = server["serverVersion"]["gitVersion"].split(".")[:2]
        for node in nodes:
            kubelet = node["status"]["nodeInfo"]["kubeletVersion"]
            if kubelet.split(".")[:2] != api_stream:
                raise Waiting(f"Waiting for {node['metadata']['name']} to match the API Kubernetes stream.")
        if complete:
            return current
        selected = choose(current, self.target, offers)
        self.submit(("control-plane", display(current)), "rosa", "upgrade", "cluster",
                    "-c", self.cluster, "--version", display(selected), "--mode", "manual")

    def reconcile(self):
        return self.aro() if self.platform == "aro" else self.rosa()


def main():
    upgrade = Upgrade(os.environ["PLATFORM"], os.environ["MODE"], os.environ["TARGET_VERSION_PREFIX"],
                      os.environ["VERIFY_MESH"] == "true", os.getenv("UPGRADE_CHANNEL", ""),
                      os.getenv("CLUSTER_NAME", ""))
    print(f"{upgrade.platform} {upgrade.mode} upgrade to {display(upgrade.target)}. "
          "If blocked, complete the upgrade manually. This task will detect recovery.")
    previous = None
    while True:
        try:
            version = upgrade.reconcile()
            if version == previous:
                Path(sys.argv[1]).write_text(display(version))
                print(f"Verified platform version {display(version)} and readiness.")
                return
            previous = version
            print(f"Target {display(version)} reached. Confirming stability.")
        except (Waiting, json.JSONDecodeError) as exc:
            previous = None
            print("Waiting:", exc)
        time.sleep(60)


if __name__ == "__main__":
    main()
