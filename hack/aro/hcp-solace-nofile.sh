#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# Run only from the ARO HCP OSSM3 access task with its temporary guest credential.
set -euo pipefail

fail() { echo "Solace nofile: $*" >&2; exit 1; }

[[ $1 =~ ^([0-9]+)\.([0-9]+)\.[0-9]+$ ]] || fail "Expected an Azure worker patch (X.Y.Z)"
major=${BASH_REMATCH[1]}
minor=${BASH_REMATCH[2]}
if (( 10#$major > 5 || (10#$major == 5 && 10#$minor >= 1) )); then
  echo "Workers on $1 use platform nofile defaults. Skipping CRI-O workaround."
  exit 0
fi

[[ -s ${TARGET_CONFIG:?Missing ARO HCP kubeconfig} ]] || fail "Empty ARO HCP kubeconfig"
target=(oc --kubeconfig="$TARGET_CONFIG")
required=1048576

# A CRI-O restart loses this change. Never write host files or restart the service.
# A rollback must still match the original daemon and the limits we just set.
host_script=$(cat <<'HOST'
set -euo pipefail
systemctl is-active --quiet crio
pid=$(systemctl show -p MainPID --value crio)
[[ $pid =~ ^[1-9][0-9]+$ && $(readlink "/proc/$pid/exe") == /usr/bin/crio ]] || exit 1
instance="$pid-$(awk '{print $22}' "/proc/$pid/stat")"
limits() { prlimit --pid "$pid" --nofile --noheadings --output SOFT,HARD; }
current=$(limits)
read -r soft hard <<< "$current"
[[ $soft =~ ^[0-9]+$ && $hard =~ ^[0-9]+$ ]] || exit 1
if [[ $1 == apply ]]; then
  # A high daemon limit with a low container limit indicates a runtime override.
  (( hard < $2 )) || { echo "CRI-O hard limit already sufficient, check runtime overrides" >&2; exit 1; }
  desired=$2
else
  [[ $1 == rollback && $instance == "$3" && $soft == "$4" && $hard == "$2" ]] ||
    { echo "CRI-O process or limits changed. Refusing rollback." >&2; exit 1; }
  desired=$5
fi
prlimit --pid "$pid" --nofile="$soft:$desired" || exit 1
updated=$(limits)
read -r new_soft new_hard <<< "$updated"
[[ $new_soft == "$soft" && $new_hard == "$desired" ]] || exit 1
echo "$instance $soft $hard"
HOST
)

debug_worker() {
  timeout -s INT -k 15s 120s "${target[@]}" debug "$worker" --quiet --to-namespace=default -- "$@" </dev/null
}

workers=$("${target[@]}" get nodes -l node-role.kubernetes.io/worker -o name --request-timeout=30s)
[[ -n $workers ]] || fail "No ARO HCP workers found"
while IFS= read -r worker; do
  [[ $worker == node/* ]] || fail "Unexpected worker name"
  # Check the effective container limit first, including on reruns and backports.
  before=$(debug_worker sh -ec 'ulimit -Hn')
  if [[ $before == unlimited ]] || { [[ $before =~ ^[0-9]+$ ]] && (( before >= required )); }; then
    echo "$worker already has nofile hard=$before"
    continue
  fi
  [[ $before =~ ^[0-9]+$ ]] || fail "$worker returned an invalid nofile limit"
  echo "$worker raising CRI-O hard nofile for new containers ($before -> $required)"
  change=$(debug_worker chroot /host bash -ec "$host_script" nofile apply "$required")
  [[ $change =~ ^[0-9]+-[0-9]+\ [0-9]+\ [0-9]+$ ]] || fail "$worker did not confirm the change"
  read -r instance soft hard <<< "$change"
  echo "$worker CRI-O $instance previous nofile=$soft:$hard"
  # Only a new container can demonstrate that the runtime inherited the change.
  if after=$(debug_worker sh -ec 'ulimit -Hn') && [[ $after =~ ^[0-9]+$ ]] && (( after >= required )); then
    echo "$worker new container nofile hard=$after"
  else
    if ! restored=$(debug_worker chroot /host bash -ec "$host_script" nofile rollback "$required" "$instance" "$soft" "$hard") ||
       [[ $restored != "$instance $soft $required" ]]; then
      fail "$worker could not restore CRI-O limits. Check daemon $instance"
    fi
    fail "$worker new container did not confirm nofile=$required. Restored CRI-O limits."
  fi
done <<< "$workers"
