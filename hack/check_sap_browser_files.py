#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

"""Check the index so forced additions and partially staged changes are covered."""
from fnmatch import fnmatchcase
import os
from pathlib import PurePosixPath
import subprocess
import sys


def private_path(name):
    path = PurePosixPath(name.lower())
    if ".sap-browser" in path.parts:
        return True
    if any(fnmatchcase(path.name, pattern) for pattern in (
        "elmb*.zip", "restricted-resources*.zip", "context.cfg", "elm-init-transcript.log",
        "sap-browser-config.json", "sap-browser-config.y*ml", "elm-screens.md",
        "elm-add-edge-nodes.mjs", "elm-cloud-connector.mjs",
    )):
        return True
    return path.parts[:2] == ("hack", "sap-browser") and (
        "downloads" in path.parts or path.suffix in {
            ".zip", ".cfg", ".log", ".jpg", ".jpeg", ".png", ".webp", ".har", ".webm",
        }
    )


def main():
    root = subprocess.check_output(["git", "rev-parse", "--show-toplevel"], text=True).strip()
    os.chdir(root)
    files = subprocess.check_output(["git", "ls-files", "-z"]).split(b"\0")
    blocked = {os.fsdecode(f) for f in files if f and private_path(os.fsdecode(f))}
    # Inspect staged content, including docs and examples. Print paths only.
    hosts = (
        r"([a-z0-9-]+\.)+sap\.local([^a-z0-9.-]|$)|\.apps\.[a-z0-9.-]+\.sap([^a-z0-9.-]|$)"
        r"|[a-z0-9-]+\.authentication\.[a-z]+[0-9]+[a-z0-9-]*\.hana\.ondemand\.com"
    )
    matches = subprocess.run(
        ["git", "grep", "--cached", "-I", "-l", "-z", "-i", "-E", "-e", hosts, "--", "."],
        stdout=subprocess.PIPE, check=False,
    )
    if matches.returncode not in (0, 1):
        return matches.returncode
    blocked.update(os.fsdecode(f) for f in matches.stdout.split(b"\0") if f)
    for name in sorted(blocked):
        print(f"Remove private SAP browser data or host references from the index: {name!r}", file=sys.stderr)
    return int(bool(blocked))


if __name__ == "__main__":
    sys.exit(main())
