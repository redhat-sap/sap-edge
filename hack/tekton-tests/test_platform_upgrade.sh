#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# cspell:words dont pathlib returncode hypershift unschedulable
set -euo pipefail

cd "$(dirname "$0")/../.."
python3 -I - <<'END'
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import yaml

sys.dont_write_bytecode = True
sys.path.insert(0, str(Path("hack").resolve()))
import platform_upgrade as upgrade
from platform_upgrade import Upgrade, Waiting, parse


def status(**flags):
    return {"conditions": [{"type": k, "status": str(v)} for k, v in flags.items()]}


def cv(version="4.22.9", offers=("5.0.2",), channel="stable-5.0", **flags):
    conditions = dict(Available=True, Progressing=False, Failing=False, RetrievedUpdates=True, Upgradeable=True)
    conditions.update(flags)
    return {"spec": {"channel": channel}, "status": {
        **status(**conditions), "desired": {"version": version},
        "history": [{"version": version, "state": "Completed"}],
        "availableUpdates": [{"version": v} for v in offers]}}


class TestUpgrade(unittest.TestCase):
    def setUp(self):
        self.cluster = cv()
        self.command = self.enter_mock("run")
        self.get = self.enter_mock("get")
        self.get.side_effect = lambda *args: self.cluster
        self.health = self.enter_mock("check_health")

    def enter_mock(self, name):
        mock = patch.object(upgrade, name)
        self.addCleanup(mock.stop)
        return mock.start()

    def test_patch_and_major(self):
        for start, target, offers, selected in [
            ("4.22.9", "5.0", ["5.0.2", "5.0.12", "5.1.1"], "5.0.12"),
            ("4.22.9", "4.22.12", ["4.22.10", "4.22.12", "4.22.13"], "4.22.12"),
            ("4.22.9", "5.0", ["4.22.11", "4.22.12"], "4.22.12"),
            ("4.20.9", "4.22", ["4.21.8", "4.21.9", "4.20.10"], "4.21.9"),
        ]:
            with self.subTest(target=target):
                result = upgrade.choose(parse(start), parse(target, target=True), list(map(parse, offers)))
                self.assertEqual(result, parse(selected))
        with self.assertRaises(Waiting):
            upgrade.choose(parse("4.22.9"), (4, 22, 10), [parse("4.22.100")])

    def test_aro_cross_major_and_resume(self):
        task = Upgrade("aro", "auto", "5.0", True)
        self.cluster = cv(channel="stable-4.22")
        with self.assertRaises(Waiting):
            task.reconcile()
        self.command.assert_called_once_with("oc", "adm", "upgrade", "channel", "stable-5.0")
        self.command.reset_mock()
        self.cluster = cv()
        for _ in range(2):
            with self.assertRaises(Waiting):
                task.reconcile()
        self.command.assert_called_once_with("oc", "adm", "upgrade", "--to=5.0.2")
        self.cluster = cv("5.0.2", Progressing=True)
        with self.assertRaises(Waiting):
            task.reconcile()
        self.cluster = cv("5.0.2")
        self.assertEqual(task.reconcile(), (5, 0, 2))

    def test_aro_intermediate_and_patch(self):
        task = Upgrade("aro", "auto", "4.22", True)
        self.cluster = cv("4.20.1", channel="stable-4.20")
        self.cluster["status"]["desired"]["channels"] = ["stable-4.20", "stable-4.21"]
        with self.assertRaises(Waiting):
            task.reconcile()
        self.command.assert_called_once_with("oc", "adm", "upgrade", "channel", "stable-4.21")
        self.cluster = cv("4.20.1", ["4.20.8", "4.21.1"], "stable-4.21", Upgradeable=False)
        with self.assertRaises(Waiting):
            task.reconcile()
        self.command.assert_called_with("oc", "adm", "upgrade", "--to=4.20.8")

    def test_blockers_do_not_force_or_ack(self):
        task = Upgrade("aro", "auto", "5.0", True)
        for self.cluster in [cv(Upgradeable=False), cv(Progressing=True), cv(Failing=True),
                             cv(RetrievedUpdates=False), cv(offers=[])]:
            self.cluster["status"]["conditionalUpdates"] = [{"release": {"version": "5.0.1"}}]
            with self.assertRaises(Waiting):
                task.reconcile()
        self.command.assert_not_called()
        self.cluster = cv("5.0.2")
        self.health.side_effect = Waiting("nodes not ready")
        with self.assertRaises(Waiting):
            task.reconcile()

    def test_manual_is_read_only(self):
        task = Upgrade("aro", "manual", "5.0", True)
        with self.assertRaises(Waiting):
            task.reconcile()
        self.cluster = cv("5.0.2")
        self.assertEqual(task.reconcile(), (5, 0, 2))
        self.command.assert_not_called()
        with self.assertRaises(ValueError):
            Upgrade("aro", "auto", "4.22", True).reconcile()

    def test_rosa_separate_control_plane_and_pools(self):
        api = "https://api.demo.example.com:6443"
        cluster = {"hypershift": {"enabled": True}, "state": "ready", "api": {"url": api},
                   "version": {"raw_id": "4.22.9"}}
        pool = {"id": "workers", "version": {"id": "openshift-v4.22.9"}}
        schedule = []
        notes = "recommended"

        def execute(*args):
            if args[:2] == ("rosa", "describe"):
                return json.dumps(cluster)
            if args[:2] == ("oc", "whoami"):
                return api
            if args[:2] == ("oc", "version"):
                return json.dumps({"serverVersion": {"gitVersion": "v1.35.3"}})
            if args[:3] == ("rosa", "list", "machinepools"):
                return json.dumps([pool])
            if args[:3] == ("rosa", "list", "upgrades"):
                return f"VERSION  NOTES\n4.22.12  {notes}\n4.22.11\n"
            if args[:2] == ("rosa", "upgrade"):
                schedule.append(args)
                return ""
            self.fail(args)

        self.command.side_effect = execute
        task = Upgrade("rosa", "auto", "4.22.12", True, cluster="demo")
        with self.assertRaises(Waiting):
            Upgrade("rosa", "manual", "4.22.12", True, cluster="demo").reconcile()
        self.assertFalse(schedule)
        with self.assertRaises(Waiting):
            task.reconcile()
        self.assertEqual(schedule[0][2], "cluster")
        cluster["version"]["raw_id"] = "4.22.12"
        with self.assertRaises(Waiting):
            task.reconcile()
        self.assertEqual(schedule[1][2:4], ("machinepool", "workers"))
        self.assertNotIn("--yes", schedule[0])
        pool["version"]["raw_id"] = "4.22.12"
        notes = "recommended - scheduled for later"
        with self.assertRaises(Waiting):
            task.reconcile()
        notes = "recommended"
        node = {"status": {"nodeInfo": {"kubeletVersion": "v1.34.3"}}, "metadata": {"name": "worker"}}
        self.health.return_value = [node]
        with self.assertRaises(Waiting):
            task.reconcile()
        node["status"]["nodeInfo"]["kubeletVersion"] = "v1.35.3"
        self.assertEqual(task.reconcile(), (4, 22, 12))
        self.assertEqual(len(schedule), 2)

    def test_stability_after_interruption(self):
        with tempfile.TemporaryDirectory() as work:
            result = Path(work, "result")
            env = dict(PLATFORM="aro", MODE="manual", TARGET_VERSION_PREFIX="5.0", VERIFY_MESH="true")
            with patch.dict(upgrade.os.environ, env), patch.object(sys, "argv", ["task", str(result)]), \
                    patch.object(upgrade.time, "sleep") as sleep, patch.object(Upgrade, "reconcile") as reconcile:
                reconcile.side_effect = [(5, 0, 1), Waiting("API restarting"), (5, 0, 1), (5, 0, 1)]
                upgrade.main()
                self.assertEqual(result.read_text(), "5.0.1")
                self.assertEqual(sleep.call_count, 3)


class TestHealth(unittest.TestCase):
    def test_all_checks_required(self):
        states = {
            "nodes": {"items": [{"spec": {}, "status": status(Ready=True)}]},
            "clusteroperators": {"items": [{"metadata": {"name": "network"},
                "status": status(Available=True, Progressing=False, Degraded=False)}]},
            "machineconfigpools": {"items": [{"metadata": {"name": "worker"},
                "status": status(Updated=True, Updating=False, Degraded=False)}]},
            "istio": {"status": status(Ready=True)},
            "services": {"items": [{"metadata": {"name": "istio-ingressgateway", "namespace": "istio-gateways"},
                                    "status": {"loadBalancer": {"ingress": [{"ip": "192.0.2.1"}]}}}]},
            "endpointslices": {"items": [{"endpoints": [{"conditions": {"ready": True}}]}]},
        }
        with patch.object(upgrade, "get", side_effect=lambda resource, *args: states[resource]):
            upgrade.check_health("aro", True)
            for resource in states:
                saved = states[resource]
                states[resource] = {"items": []}
                with self.assertRaises(Waiting):
                    upgrade.check_health("aro", True)
                states[resource] = saved


def spec(path):
    return yaml.safe_load(Path(path).read_text())["spec"]


class TestWiring(unittest.TestCase):
    def test_preflight(self):
        script = spec(".tekton/tasks/ossm3-preflight-check-task.yaml")["steps"][0]["script"]
        check = script[script.index('case "$UPGRADE_MODE"'):script.index('echo "OSSM3 Pre-flight Validation"')]
        for mode, version, timeout, ok in [("disabled", "", "12h", True), ("auto", "5.0", "12h", True),
                                           ("manual", "4.22.25", "90m", True), ("automatic", "5.0", "12h", False),
                                           ("auto", "", "12h", False), ("manual", "4.x", "12h", False),
                                           ("auto", "5.0", "0m", False)]:
            env = dict(UPGRADE_MODE=mode, UPGRADE_TARGET=version, UPGRADE_TIMEOUT=timeout)
            rc = subprocess.run(["bash", "-c", check], env=env, capture_output=True).returncode
            self.assertEqual(rc == 0, ok)

    def test_pipeline_order(self):
        for provider in ("aro", "rosa"):
            prefix = "aro-classic" if provider == "aro" else provider
            base = f"{prefix}-ossm3-single-eic-validation"
            pipeline = spec(f".tekton/pipelines/{base}-pipeline.yaml")
            example = spec(f".tekton-examples/{base}-run.yaml")
            params = {p["name"]: p["value"] for p in example["params"]}
            self.assertEqual(params["platformUpgradeMode"], "auto" if provider == "rosa" else "disabled")
            if provider == "rosa":
                self.assertEqual(params["skipEicValidation"], "false")
            tasks = {item["name"]: item for item in pipeline["tasks"]}
            task = spec(f".tekton/tasks/{prefix}-upgrade-cluster-task.yaml")
            step = task["steps"][0]
            env = {e["name"]: e.get("value") for e in step["env"]}
            self.assertEqual(env["PLATFORM"], provider)
            self.assertEqual(env["TARGET_VERSION_PREFIX"], "$(params.targetVersionPrefix)")
            self.assertIn('timeout --kill-after=30s "$UPGRADE_TIMEOUT"', step["script"])
            self.assertIn('hack/platform_upgrade.py', step["script"])
            baseline = {f"test-{name}" for name in ("httpbinipfilter", "http-test1", "http-testelster",
                                                  "slvredis", "ratelimit-slvredis")}
            self.assertEqual(set(tasks["upgrade-platform"]["runAfter"]), baseline)
            self.assertEqual(tasks["refresh-platform-configmap"]["runAfter"], ["upgrade-platform"])
            added = {name + "-platform" for name in baseline}
            for name in added | {"upgrade-platform", "refresh-platform-configmap"}:
                gates = {w["input"]: w["values"] for w in tasks[name]["when"]}
                self.assertEqual(gates["$(params.platformUpgradeMode)"], ["auto", "manual"])
                self.assertEqual(gates["$(params.skipEicValidation)"], ["false"])
            for name in baseline:
                copy = tasks[name + "-platform"]
                self.assertEqual(copy["params"], tasks[name]["params"])
                self.assertEqual(copy["when"][1:], tasks[name]["when"])
                expected = "test-slvredis-platform" if "ratelimit" in name else "refresh-platform-configmap"
                self.assertEqual(copy["runAfter"], [expected])
            for name in ("approval-second-test-round", "watch-eic-upgrade-resources"):
                self.assertEqual(set(tasks[name]["runAfter"]), baseline | added)


unittest.main()
END
