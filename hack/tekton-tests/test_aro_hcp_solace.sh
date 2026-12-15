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
shift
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
