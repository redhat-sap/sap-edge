#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

import base64
import importlib.util
import json
from pathlib import Path
import unittest
from unittest.mock import patch, Mock

spec = importlib.util.spec_from_file_location("pull", Path(__file__).parent.parent / "aro/hcp_pull_secret.py")
pull = importlib.util.module_from_spec(spec)
spec.loader.exec_module(pull)
AUTH = base64.b64encode(b"example:private-value").decode()
REDHAT = {pull.REGISTRY: {"auth": AUTH}}


def secret(entries, key=pull.KEY):
    data = base64.b64encode(json.dumps({"auths": entries}).encode()).decode()
    return {"metadata": {"resourceVersion": "23"}, "type": pull.TYPE, "data": {key: data}}


class PullSecretTest(unittest.TestCase):
    def test_pipeline_sources(self):
        for key in ["PULL_SECRET", pull.KEY]:
            self.assertEqual(pull.source_auth(secret(REDHAT, key)), AUTH)
        for invalid in [{}, secret({}), secret({pull.REGISTRY: {"auth": "private-value"}})]:
            with self.assertRaisesRegex(SystemExit, "invalid registry.redhat.io") as raised:
                pull.source_auth(invalid)
            self.assertNotIn("private-value", str(raised.exception))

    @patch.object(pull.time, "sleep")
    @patch.object(pull, "oc")
    def test_create_and_wait_for_merge(self, oc, sleep):
        source = secret({**REDHAT, "private.example": {"auth": "other"}}, "PULL_SECRET")
        oc.side_effect = ["", "", "", json.dumps(secret(REDHAT))]
        pull.sync(pull.source_auth(source))
        write = oc.call_args_list[1]
        self.assertEqual(write.args, ("create", "-f", "-"))
        obj = write.kwargs["body"]
        self.assertEqual(obj["metadata"], {"name": pull.ADDITIONAL, "namespace": "kube-system"})
        self.assertEqual(obj["type"], pull.TYPE)
        self.assertEqual(pull.config(obj), {"auths": REDHAT})
        self.assertEqual(oc.call_args.args[2], pull.GLOBAL)
        sleep.assert_called_once()

    @patch.object(pull, "oc")
    def test_rotation_and_noop(self, oc):
        other = {"example.org": {"auth": "preserve"}}
        current = secret({**other, pull.REGISTRY: {"auth": "old"}})
        current["data"]["other"] = "untouched"
        oc.side_effect = [json.dumps(current), "", json.dumps(secret(REDHAT))]
        pull.sync(AUTH)
        write = oc.call_args_list[1]
        self.assertEqual(write.args, ("replace", "-f", "-"))
        obj = write.kwargs["body"]
        self.assertEqual(obj["metadata"]["resourceVersion"], "23")
        self.assertEqual(obj["data"]["other"], "untouched")
        self.assertEqual(pull.config(obj)["auths"], {**other, **REDHAT})
        oc.reset_mock()
        oc.side_effect = [json.dumps(obj), json.dumps(secret(REDHAT))]
        pull.sync(AUTH)
        self.assertEqual([call.args[0] for call in oc.call_args_list], ["get", "get"])

    @patch.object(pull, "oc")
    def test_bad_target_and_stale_global(self, oc):
        oc.return_value = json.dumps({"type": "Opaque"})
        with self.assertRaisesRegex(SystemExit, "Unexpected"):
            pull.sync(AUTH)
        oc.assert_called_once()
        oc.side_effect = [json.dumps(secret(REDHAT)), json.dumps(secret({pull.REGISTRY: {"auth": "old"}}))]
        with self.assertRaisesRegex(SystemExit, "Timed out"):
            pull.sync(AUTH, timeout=0)

    @patch.object(pull.subprocess, "run")
    def test_no_auth_in_arguments_or_error(self, run):
        run.return_value = Mock(returncode=1, stderr=AUTH)
        with self.assertRaises(SystemExit) as raised:
            pull.oc("create", "-f", "-", body=secret(REDHAT))
        self.assertNotIn(AUTH, str(raised.exception))
        self.assertNotIn(run.call_args.kwargs["input"], run.call_args.args[0])


if __name__ == "__main__":
    unittest.main()
