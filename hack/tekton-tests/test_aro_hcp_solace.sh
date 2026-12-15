#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail
cd "$(dirname "$0")"
# shellcheck source=hack/tekton-tests/lib.sh
source lib.sh

work=$(tmp_dir)
export PATH="$work:$PATH" STATE="$work" TARGET_CONFIG="$work/guest"
echo guest > "$TARGET_CONFIG"
cat > "$work/oc" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
[[ $1 == "--kubeconfig=$TARGET_CONFIG" ]]
if [[ -n ${CLUSTER_LOGIN_AVAILABLE:-} ]]; then [[ $TARGET_CONFIG == "$STATE/kubeconfig" ]]; fi
shift
if [[ $* == "whoami --show-server" ]]; then
  echo "${SERVER:-https://guest.example.com}"
  exit
fi
echo "$1 $2" >> "$STATE/log"
if [[ $1 == get ]]; then
  [[ $* == "get nodes -l node-role.kubernetes.io/worker -o name "* ]]
  printf 'node/%s\n' a b c
  exit
fi
[[ $1 == debug && $3 == --quiet && $4 == --to-namespace=default && $5 == -- ]]
node=${2#node/}
shift 5
if [[ $1 == sh ]]; then
  [[ $3 == 'ulimit -Hn' ]]
  if [[ ${STUCK:-} == "$node" ]]; then echo 524288; else cut -d' ' -f2 "$STATE/$node"; fi
  exit
fi
[[ $1 == chroot && $2 == /host && $3 == bash && $4 == -ec && $6 == nofile ]]
# Execute the actual host logic against simulated systemd and process state.
script=$5
shift 6
systemctl() { if [[ $1 == show ]]; then echo 123; fi; }
readlink() { echo /usr/bin/crio; }
awk() {
  if [[ ${RESTARTED:-} == "$node" && $(cut -d' ' -f2 "$STATE/$node") == 1048576 ]]; then
    echo 789
  else
    echo 456
  fi
}
prlimit() {
  [[ $1 == --pid && $2 == 123 ]]
  if [[ $3 == --nofile ]]; then
    cat "$STATE/$node"
  else
    echo "$node $3" >> "$STATE/writes"
    value=${3#--nofile=}
    echo "${value/:/ }" > "$STATE/$node"
  fi
}
eval "$script"
STUB
chmod +x "$work/oc"
helper=../aro/hcp-solace-nofile.sh
for version in 5.1.0 5.10.1 6.0.0; do bash "$helper" "$version"; done
if bash "$helper" 5.1; then fail "accepted an incomplete worker patch"; fi
[[ ! -e $work/log ]] || fail "debugged workers outside workaround range"

echo '524287 524288' > "$work/a"
echo '4096 2097152' > "$work/b"
echo '8192 524288' > "$work/c"
bash "$helper" 4.22.25
bash "$helper" 4.22.25
[[ $(cat "$work/writes") == $'a --nofile=524287:1048576\nc --nofile=8192:1048576' ]] || fail "wrong limits or non-idempotent rerun"
[[ $(cat "$work/b") == '4096 2097152' ]] || fail "lowered a higher limit"

echo '524287 524288' > "$work/a"
if STUCK=a bash "$helper" 5.0.4; then fail "ignored ineffective CRI-O change"; fi
[[ $(cat "$work/a") == '524287 524288' ]] || fail "failed to roll back"
if STUCK=a RESTARTED=a bash "$helper" 5.0.4; then fail "accepted an unverified replacement daemon"; fi
[[ $(cat "$work/a") == '524287 1048576' ]] || fail "rolled back a different daemon"
if STUCK=a bash "$helper" 5.0.4; then fail "ignored a runtime override"; fi
echo "ARO HCP Solace worker tests passed"

# Exercise the ROSA task hooks against the same fake workers, including the
# version selected by the upgrade monitor after a worker replacement.
cat > "$work/rosa" <<'STUB'
#!/usr/bin/env bash
set -euo pipefail
case "$*" in
  'describe cluster -c demo -o json') cat "$STATE/cluster.json" ;;
  'list machinepools -c demo -o json') cat "$STATE/pools.json" ;;
  *) exit 99 ;;
esac
STUB
chmod +x "$work/rosa"
ln -s "$PWD/.." "$work/hack"
cd "$work"
python3 -I - <<'PYTHON'
from pathlib import Path  # cspell:ignore pathlib
import yaml

root = Path("hack").resolve().parent
name = "rosa-ossm3-single-eic-validation"
pipeline = yaml.safe_load((root / ".tekton/pipelines" / (name + "-pipeline.yaml")).read_text())
tasks = {t["name"]: t for t in pipeline["spec"]["tasks"]}
for step in ("validate-and-get-access", "upgrade-platform"):
    task = tasks[step]
    filename = ".tekton/tasks/" + task["taskRef"]["name"] + "-task.yaml"
    for folder in (".tekton", ".tekton-examples"):
        path = root / folder / (name + "-run.yaml")
        if folder == ".tekton" and not path.exists():
            continue
        run = yaml.safe_load(path.read_text())
        assert filename in run["metadata"]["annotations"]["pipelinesascode.tekton.dev/task"]
    assert {p["name"]: p["value"] for p in task["params"]}["skipEicValidation"] == "$(params.skipEicValidation)"
    spec = yaml.safe_load((root / filename).read_text())["spec"]
    assert next(p for p in spec["params"] if p["name"] == "skipEicValidation")["default"] == "true"
    script = spec["steps"][0]["script"]
    start = script.index('if [[ "$SKIP_EIC_VALIDATION" == false ]]')
    hook = script[start:script.index("\nfi", start) + 3]
    if step == "upgrade-platform":
        assert script.index("hack/platform_upgrade.py") < start
        hook = hook.replace("$(results.upgrade-version.path)", "verified-version")
    Path(step).write_text(hook)
PYTHON

export CLUSTER_NAME=demo KUBECONFIG="$PWD/kubeconfig" CLUSTER_LOGIN_AVAILABLE=true SKIP_EIC_VALIDATION=false
unset TARGET_CONFIG
echo guest > "$KUBECONFIG"
echo '{"state":"ready","hypershift":{"enabled":true},"api":{"url":"https://guest.example.com/"}}' > cluster.json
: > log
: > writes
SKIP_EIC_VALIDATION=true bash -eu validate-and-get-access
SKIP_EIC_VALIDATION=true bash -eu upgrade-platform
if CLUSTER_LOGIN_AVAILABLE=false bash -eu validate-and-get-access; then fail "accepted stale login"; fi
echo '[{"version":"4.22.25"}]' > pools.json
if SERVER=https://wrong.example.com bash -eu validate-and-get-access; then fail "accepted wrong cluster"; fi
for pools in '[]' '[{"version":"4.22.25"},{"version":"5.1.0"}]' '[{"version":"invalid"}]'; do
  echo "$pools" > pools.json
  if bash -eu validate-and-get-access; then fail "accepted invalid pool versions"; fi
done
echo '[{"version":{"id":"openshift-v5.1.0"}}]' > pools.json
bash -eu validate-and-get-access
echo 5.1.0 > verified-version
bash -eu upgrade-platform
[[ ! -s log ]] || fail "debugged workers when ROSA workaround should not run"

echo '[{"version":{"raw_id":"4.22.25"}},{"version":{"id":"openshift-v4.22.25"}}]' > pools.json
echo '1024 524288' > a
bash -eu validate-and-get-access
bash -eu validate-and-get-access
echo '1024 524288' > b
echo 5.0.4 > verified-version
bash -eu upgrade-platform
[[ $(cat writes) == $'a --nofile=1024:1048576\nb --nofile=1024:1048576' ]] || fail "wrong ROSA worker changes"
echo "ROSA HCP Solace worker tests passed"
