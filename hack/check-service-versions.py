#!/usr/bin/env python3
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
"""Compare observed service versions against an optional JSON policy.

The policy is supplied at runtime (for example from a private ConfigMap key)
via --policy-json or the SERVICE_VERSION_POLICY environment variable. No
vendor prerequisite tables are stored in this script.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
from typing import Any

COMPONENTS = ("openshift", "ossm", "postgres", "redis", "valkey", "eic")
SKIP_VALUES = {"", "none", "n/a", "null", "internal"}
VERSION_RE = re.compile(r"(?:^|[^0-9])v?(\d+(?:\.\d+){0,2})(?:$|[^0-9])", re.IGNORECASE)


def parse_version(raw: str) -> tuple[int, ...] | None:
    """Extract a leading numeric version tuple from strings like '4.20_openshift'."""
    text = raw.strip()
    if not text:
        return None
    # Prefer a match starting with vX.Y (e.g. operator CSV names like foo.v3.3.1).
    prefixed = re.search(r"(?:^|[.\-_/\s])v(\d+(?:\.\d+){0,2})(?:$|[^0-9])", text, re.IGNORECASE)
    match = prefixed or VERSION_RE.search(text)
    if not match:
        return None
    return tuple(int(part) for part in match.group(1).split("."))


def parse_bound(raw: str) -> tuple[int, ...] | None:
    text = raw.strip().lstrip("vV")
    if not re.fullmatch(r"\d+(?:\.\d+){0,2}", text):
        return None
    return tuple(int(part) for part in text.split("."))


def matches_rule(observed: tuple[int, ...], rule: str) -> bool:
    """Match an observed tuple against an exact version ('15', '7.2') or range ('4.19-4.22')."""
    text = str(rule).strip()
    if "-" in text:
        parts = text.split("-", 1)
        low = parse_bound(parts[0])
        high = parse_bound(parts[1])
        if low is None or high is None:
            return False
        width = max(len(low), len(high))
        if len(observed) < width:
            return False
        low_cmp = low + (0,) * (width - len(low))
        high_cmp = high + (0,) * (width - len(high))
        return low_cmp <= observed[:width] <= high_cmp

    target = parse_bound(text)
    if target is None or len(observed) < len(target):
        return False
    return observed[: len(target)] == target


def load_policy(raw_policy: str) -> tuple[dict[str, Any] | None, str | None]:
    text = raw_policy.strip()
    if not text:
        return None, None
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        return None, f"Invalid serviceVersionPolicy JSON: {exc}"
    if not isinstance(data, dict):
        return None, "Invalid serviceVersionPolicy JSON: expected an object"
    return data, None


def evaluate(
    observed_map: dict[str, str],
    policy: dict[str, Any] | None,
) -> tuple[list[tuple[str, str, str, str]], bool]:
    rows: list[tuple[str, str, str, str]] = []
    has_discrepancy = False

    for comp in COMPONENTS:
        raw = observed_map.get(comp, "").strip()
        if not raw or raw.lower() == "none":
            continue
        if raw.lower() == "internal":
            rows.append((comp, "internal", "SKIPPED", "internal service"))
            continue
        if raw.lower() in SKIP_VALUES:
            continue

        if policy is None or comp not in policy:
            rows.append((comp, raw, "UNCHECKED", "no policy rule"))
            continue

        rules = policy.get(comp)
        if isinstance(rules, str):
            rules = [rules]
        if not isinstance(rules, list) or not rules:
            rows.append((comp, raw, "UNCHECKED", "empty policy rule"))
            continue

        expected_desc = ", ".join(str(r) for r in rules)
        parsed = parse_version(raw)
        if parsed is None:
            has_discrepancy = True
            rows.append((comp, raw, "DISCREPANCY", f"unparsable (expected: {expected_desc})"))
        elif any(matches_rule(parsed, str(r)) for r in rules):
            rows.append((comp, raw, "OK", f"matches {expected_desc}"))
        else:
            has_discrepancy = True
            rows.append((comp, raw, "DISCREPANCY", f"expected: {expected_desc}"))

    return rows, has_discrepancy


def build_summary(
    rows: list[tuple[str, str, str, str]],
    policy: dict[str, Any] | None,
    policy_error: str | None,
    has_discrepancy: bool,
) -> str:
    label = ""
    if isinstance(policy, dict) and isinstance(policy.get("label"), str) and policy["label"].strip():
        label = policy["label"].strip()

    lines: list[str] = []
    if policy_error:
        lines.append(f"Policy warning: {policy_error}")
    elif policy is None:
        lines.append("Policy: not configured (serviceVersionPolicy unset)")
    elif label:
        lines.append(f"Policy: {label}")

    if not rows:
        lines.append("No component versions reported.")
    else:
        for comp, version, status, detail in rows:
            if status == "DISCREPANCY":
                lines.append(f"- WARNING {comp}: {version} ({detail})")
            elif status == "OK":
                lines.append(f"- OK {comp}: {version} ({detail})")
            else:
                lines.append(f"- {status} {comp}: {version} ({detail})")

    if has_discrepancy:
        lines.append("Overall: DISCREPANCY detected against configured policy")
    elif policy is not None:
        lines.append("Overall: OK")

    return "\n".join(lines)


def write_text(path: str | None, content: str) -> None:
    if not path:
        return
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(content)


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description="Check observed service versions against a runtime policy.")
    parser.add_argument("--policy-json", default=os.environ.get("SERVICE_VERSION_POLICY", ""))
    for comp in COMPONENTS:
        parser.add_argument(f"--{comp}", default="")
    parser.add_argument("--summary-file", default="")
    parser.add_argument("--discrepancy-file", default="")
    parser.add_argument("--strict", action="store_true", help="Exit with code 2 when discrepancies exist.")
    args = parser.parse_args(argv)

    observed = {comp: getattr(args, comp) for comp in COMPONENTS}
    policy, policy_error = load_policy(args.policy_json)
    rows, has_discrepancy = evaluate(observed, policy)
    if policy_error:
        print(f"WARNING: {policy_error}", file=sys.stderr)

    summary = build_summary(rows, policy, policy_error, has_discrepancy)
    print("==========================================")
    print("Service Version Check")
    print("==========================================")
    print(summary)
    print("==========================================")

    write_text(args.summary_file, summary + "\n")
    write_text(args.discrepancy_file, "true" if has_discrepancy else "false")

    if args.strict and (has_discrepancy or policy_error):
        return 2
    return 0


if __name__ == "__main__":
    sys.exit(main())
