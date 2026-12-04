#!/bin/bash

# SPDX-FileCopyrightText: 2025 SAP edge team
#
# SPDX-License-Identifier: Apache-2.0
#
# Manual cleanup for an SAP Edge Lifecycle Management (ELM) Edge Node and
# everything ELM deployed on the cluster (Edge Integration Cell included).
#
# When an Edge Node is removed, ELM runs the "cleanup-cluster" job in the ELM
# namespace. That job can hang, typically because a finalizer is never released
# (for example a SystemMapping when the Cloud Connector has no subaccount), or
# it may not be available at all (Edge Node already deleted in ELM, cluster
# disconnected, job image cannot be pulled). This script covers both cases:
#
#   status   (default) Read-only. Shows the cleanup job, HelmReleases, helm
#            release state, and every terminating object that blocks progress.
#
#   unblock  Help the running cleanup job: remove finalizers from objects that
#            have been terminating longer than --grace, so the job can finish
#            and still report the cleanup to ELM. With --include-helmreleases,
#            HelmReleases that remain stuck are force-finalized as well.
#
#   purge    Full cleanup without the job, in the same order the job uses:
#              1. workload HelmReleases  (lm-operator runs helm uninstall)
#              2. istio gateway and ELM-namespace HelmReleases
#              3. ELM custom resources   (SystemMappings, SAPCloudConnector, ...)
#              4. ELM operators          (deployments and services)
#              5. namespaces             (ELM namespace last)
#              6. cluster-scoped objects (CRDs, ClusterRoles, ... of this Edge Node)
#              7. verification
#            Stuck finalizers are released along the way. Only objects of this
#            Edge Node are touched: namespaces or cluster-scoped objects labelled
#            with a different edgelm.sap.com/edge-node-id are skipped, and CRDs
#            are kept while any other namespace still has instances of them.
#            purge cannot tell ELM that the cleanup happened: delete the Edge
#            Node in ELM afterwards if it is still listed.
#
# Target namespaces: --namespaces, otherwise the shared-cluster settings
# ConfigMap, otherwise the cleanup job, otherwise namespaces holding HelmReleases;
# in every case extended by namespaces labelled with this Edge Node ID.

set -uo pipefail
exec 3>&2   # dry-run output, survives the 2>/dev/null used on oc calls

EDGELM_NS="edgelm"
NAMESPACES=""
NODE_ID=""
GRACE=300
WAIT=900
CR_WAIT=120
NS_WAIT=600
POLL=10
DRY_RUN=false
ASSUME_YES=false
INCLUDE_HELM=false
KEEP_NS=false
KEEP_CLUSTER=false
FORCE=false

CLEANUP_JOB="cleanup-cluster"
NODE_LABEL="edgelm.sap.com/edge-node-id"
PRODUCT_LABEL="edgelm.sap.com/product"
CLEANUP_LABEL="edgelm.sap.com/cleanup"
FINALIZER_MERGE_PATCH='{"metadata":{"finalizers":null}}'
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<EOF
Usage: $0 [status|unblock|purge] [options]

Options:
  -n, --edgelm-namespace NS   ELM namespace (default: ${EDGELM_NS})
  -N, --namespaces A,B,C      Namespaces to act on (default: auto-detect)
  -e, --edge-node-id ID       Edge Node ID used for ownership checks (default: auto-detect)
  -g, --grace SECONDS         unblock: only touch objects terminating longer than this (default: ${GRACE})
  -w, --wait SECONDS          Max wait for HelmReleases to be uninstalled (default: ${WAIT})
      --include-helmreleases  unblock: force-finalize HelmReleases still stuck after --wait
      --keep-namespaces       purge: empty the namespaces of ELM content but keep them
                              (and the RBAC an administrator created in them)
      --keep-cluster-scoped   purge: do not delete CRDs, ClusterRoles, ... of this Edge Node
      --force                 purge: stop an active cleanup job and proceed
      --dry-run               Print mutating commands instead of running them
  -y, --yes                   Do not ask for confirmation
  -h, --help                  Show this help

Examples:
  $0                                    # what is the cleanup job waiting for?
  $0 unblock                            # release stuck finalizers, let the job finish
  $0 unblock --grace 0 --include-helmreleases --wait 300
  $0 purge --dry-run                    # show the full manual cleanup
  $0 purge                              # no job available / job failed: clean up A-Z
  $0 purge --keep-namespaces            # shared cluster: keep admin-prepared namespaces
EOF
}

log()  { printf '\033[1;34m==>\033[0m %s\n' "$*"; }
info() { printf '    %s\n' "$*"; }
warn() { printf '\033[1;33mWARN:\033[0m %s\n' "$*" >&2; }
die()  { printf '\033[1;31mERROR:\033[0m %s\n' "$*" >&2; exit 1; }

run() {
  if [[ "$DRY_RUN" == true ]]; then
    printf '    [dry-run] %s\n' "$*" >&3
    return 0
  fi
  "$@"
}

confirm() {
  [[ "$ASSUME_YES" == true || "$DRY_RUN" == true ]] && return 0
  local reply=""
  if [[ -r /dev/tty ]]; then
    read -r -p "$1 [y/N] " reply </dev/tty
  else
    die "no terminal to confirm on; re-run with -y"
  fi
  [[ "$reply" =~ ^[Yy]$ ]]
}

indent() { local line; while IFS= read -r line; do printf '%s%s\n' "$1" "$line"; done; }

pause() { [[ "$DRY_RUN" == true ]] || sleep "$1"; }

age_seconds() {
  local start
  start=$(date -u -d "$1" +%s 2>/dev/null) || { echo 0; return; }
  echo $(( $(date -u +%s) - start ))
}

# ---------------------------------------------------------------------------
# Discovery
# ---------------------------------------------------------------------------

SHARED_CLUSTER="unknown"
TARGET_NS=()
ALL_TYPES=""

detect_node_id() {
  [[ -n "$NODE_ID" ]] && return
  NODE_ID=$(oc get job "$CLEANUP_JOB" -n "$EDGELM_NS" -o json 2>/dev/null \
    | jq -r '.spec.template.spec.containers[0].env[]? | select(.name=="EDGE_NODE_ID") | .value' 2>/dev/null)
  [[ -n "$NODE_ID" ]] && return
  NODE_ID=$(oc get configmap sap-edgelm-node-data -n "$EDGELM_NS" -o jsonpath='{.data.node-id}' 2>/dev/null)
  [[ -n "$NODE_ID" ]] && return
  NODE_ID=$(oc get namespace "$EDGELM_NS" -o jsonpath="{.metadata.labels.edgelm\.sap\.com/edge-node-id}" 2>/dev/null)
}

discover() {
  command -v oc >/dev/null || die "oc not found"
  command -v jq >/dev/null || die "jq not found"
  oc whoami >/dev/null 2>&1 || die "Not logged in to a cluster (oc whoami failed)"

  local settings source=""
  settings=$(oc get configmap shared-cluster-settings -n "$EDGELM_NS" -o json 2>/dev/null || true)
  [[ -n "$settings" ]] && SHARED_CLUSTER=$(jq -r '.data.sharedCluster // "unknown"' <<<"$settings")
  detect_node_id

  if [[ -n "$NAMESPACES" ]]; then
    source="--namespaces"
  elif [[ -n "$settings" ]] && NAMESPACES=$(jq -r '.data.watchedNamespaces // empty' <<<"$settings") && [[ -n "$NAMESPACES" ]]; then
    source="configmap ${EDGELM_NS}/shared-cluster-settings"
  elif NAMESPACES=$(oc get job "$CLEANUP_JOB" -n "$EDGELM_NS" -o json 2>/dev/null \
        | jq -r '.spec.template.spec.containers[0].env[]? | select(.name=="WATCHED_NAMESPACES") | .value') \
        && [[ -n "$NAMESPACES" ]]; then
    source="job ${EDGELM_NS}/${CLEANUP_JOB}"
  else
    NAMESPACES=$( { echo "$EDGELM_NS"; oc get helms.edgelm.sap.com -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"\n"}{end}' 2>/dev/null; } | sort -u | paste -sd,)
    source="namespaces containing HelmReleases"
  fi
  if [[ -n "$NODE_ID" ]]; then
    local labelled
    labelled=$(oc get namespace -l "${NODE_LABEL}=${NODE_ID}" -o jsonpath='{range .items[*]}{.metadata.name}{","}{end}' 2>/dev/null)
    NAMESPACES="${NAMESPACES},${labelled}"
  fi

  local ns owner seen=","
  local candidates=()
  IFS=',' read -r -a candidates <<<"$NAMESPACES"
  for ns in "${candidates[@]}"; do
    ns="${ns// /}"
    [[ -z "$ns" || "$seen" == *",${ns},"* ]] && continue
    seen+="${ns},"
    oc get namespace "$ns" >/dev/null 2>&1 || continue
    owner=$(oc get namespace "$ns" -o jsonpath="{.metadata.labels.edgelm\.sap\.com/edge-node-id}" 2>/dev/null)
    if [[ -n "$NODE_ID" && -n "$owner" && "$owner" != "$NODE_ID" ]]; then
      warn "skipping namespace ${ns}: it belongs to Edge Node ${owner}"
      continue
    fi
    TARGET_NS+=("$ns")
  done

  log "Cluster: $(oc whoami --show-server)  user: $(oc whoami)"
  info "Edge Node ID: ${NODE_ID:-<unknown>}   shared cluster: ${SHARED_CLUSTER}"
  info "Namespaces (${source}): ${TARGET_NS[*]:-<none>}"
}

all_namespaced_types() {
  if [[ -z "$ALL_TYPES" ]]; then
    ALL_TYPES=$(oc api-resources --verbs=list --namespaced -o name 2>/dev/null \
      | grep -vE '^(events|events\.events\.k8s\.io|packagemanifests\.packages\.operators\.coreos\.com|pods\.metrics\.k8s\.io)$' \
      | paste -sd,)
  fi
  echo "$ALL_TYPES"
}

# Namespaced ELM custom resource types (from CRDs labelled as ELM product).
elm_cr_types() {
  oc get crd -l "$PRODUCT_LABEL" -o jsonpath='{range .items[*]}{.spec.names.plural}.{.spec.group}{"\n"}{end}' 2>/dev/null
}

# Prints TSV: <namespace> <type> <name> <age-seconds> <finalizers>
# for every object in the target namespaces that is deleting but held by finalizers.
terminating_objects() {
  local ns types
  types=$(all_namespaced_types)
  for ns in "${TARGET_NS[@]}"; do
    oc get "$types" -n "$ns" -o json 2>/dev/null | jq -r --arg ns "$ns" '
      .items[]
      | select(.metadata.deletionTimestamp != null and ((.metadata.finalizers // []) | length) > 0)
      | [$ns,
         ((.apiVersion | split("/") | if length == 2 then .[0] else "" end) as $g
           | (.kind | ascii_downcase) + (if $g == "" then "" else "." + $g end)),
         .metadata.name, .metadata.deletionTimestamp, (.metadata.finalizers | join(","))]
      | @tsv' | while IFS=$'\t' read -r n t name ts fin; do
        printf '%s\t%s\t%s\t%s\t%s\n' "$n" "$t" "$name" "$(age_seconds "$ts")" "$fin"
      done
  done
}

helm_release_json() {
  oc get secret -n "$1" "$2" -o jsonpath='{.data.release}' 2>/dev/null | base64 -d 2>/dev/null | base64 -d 2>/dev/null | gunzip 2>/dev/null
}

job_active() {
  [[ "$(oc get job "$CLEANUP_JOB" -n "$EDGELM_NS" -o jsonpath='{.status.active}' 2>/dev/null)" == "1" ]]
}

# ---------------------------------------------------------------------------
# status
# ---------------------------------------------------------------------------

show_job() {
  log "Cleanup job ${EDGELM_NS}/${CLEANUP_JOB}"
  local job logs stuck
  job=$(oc get job "$CLEANUP_JOB" -n "$EDGELM_NS" -o json 2>/dev/null) || { info "not present"; return; }
  jq -r '"    started: \(.status.startTime // "-")  active: \(.status.active // 0)  succeeded: \(.status.succeeded // 0)  failed: \(.status.failed // 0)",
         "    env: " + ([.spec.template.spec.containers[0].env[]? | select(.name|test("SHARED_CLUSTER|PURGE_FROM_BRIDGE|EDGE_NODE_ID|DEVICE_ID")) | "\(.name)=\(.value)"] | join(" "))' <<<"$job"
  logs=$(oc logs -n "$EDGELM_NS" "job/${CLEANUP_JOB}" --tail=50 2>/dev/null || true)
  stuck=$(grep -o 'Resource \[[^]]*\] of kind \[[^]]*\] in namespace \[[^]]*\] still exists' <<<"$logs" | sort | uniq -c | sort -rn | head -5)
  if [[ -n "$stuck" ]]; then
    info "job is waiting on:"
    indent '      ' <<<"$stuck"
  fi
  info "last log line:"
  tail -1 <<<"$logs" | cut -c1-240 | indent '      '
}

show_helmreleases() {
  log "HelmReleases"
  local ns out=""
  for ns in "${TARGET_NS[@]}"; do
    out+=$(oc get helms.edgelm.sap.com -n "$ns" -o json 2>/dev/null | jq -r --arg ns "$ns" '
      .items[] |
      ([.status.conditions[]? | select(.type=="LastOperationSucceeded") | .reason][0] // "-") as $op |
      ([.status.conditions[]? | select(.type=="LastHookSucceeded") | .reason][0] // "-") as $hook |
      "    \($ns)/\(.metadata.name)  op=\($op) hook=\($hook)" +
      (if .metadata.deletionTimestamp then "  DELETING since \(.metadata.deletionTimestamp)" else "" end)')
    out+=$'\n'
  done
  out=$(sed '/^$/d' <<<"$out")
  if [[ -n "$out" ]]; then echo "$out"; else info "none"; fi
}

show_helm_state() {
  log "Helm releases not in 'deployed' state"
  local ns secret rel status found=false
  for ns in "${TARGET_NS[@]}"; do
    for secret in $(oc get secret -n "$ns" --field-selector type=helm.sh/release.v1 -o name 2>/dev/null); do
      rel=$(helm_release_json "$ns" "${secret#secret/}") || continue
      status=$(jq -r '.info.status' <<<"$rel")
      if [[ "$status" != "deployed" ]]; then
        found=true
        info "${ns}/$(jq -r '.name' <<<"$rel")  status=${status}  ($(jq -r '.info.description' <<<"$rel"))"
      fi
    done
  done
  [[ "$found" == false ]] && info "none"
}

show_blockers() {
  log "Terminating objects held by finalizers"
  local rows
  rows=$(terminating_objects)
  if [[ -z "$rows" ]]; then
    info "none"
    return
  fi
  while IFS=$'\t' read -r ns type name age fin; do
    info "${ns}/${type}/${name}  stuck ${age}s  finalizers=${fin}"
  done <<<"$rows"

  # Known blocker: sapcc-operator releases SystemMappings only through a
  # Cloud Connector that has a subaccount configured.
  if awk -F'\t' '$2 == "systemmapping.edgelm.sap.com" {found=1} END {exit !found}' <<<"$rows"; then
    local sapcc_logs
    sapcc_logs=$(oc logs -n "$EDGELM_NS" deploy/sapcc-operator --all-containers --since=30m 2>/dev/null || true)
    if grep -q 'Subaccount is not configured yet' <<<"$sapcc_logs"; then
      warn "sapcc-operator reports 'Subaccount is not configured yet': the Cloud Connector has no"
      warn "subaccount, so SystemMapping finalizers will never be released by the operator."
      warn "Run '$0 unblock' to release them; the Cloud Connector is being removed anyway."
    fi
  fi
}

cmd_status() {
  show_job
  show_helmreleases
  show_helm_state
  show_blockers
}

# ---------------------------------------------------------------------------
# Building blocks
# ---------------------------------------------------------------------------

strip_finalizers() {
  # $1 namespace ("" for cluster-scoped), $2 type, $3 name
  local ns_args=()
  [[ -n "$1" ]] && ns_args=(-n "$1")
  info "removing finalizers from ${1:+$1/}$2/$3"
  run oc patch "$2" "$3" "${ns_args[@]}" --type merge -p "$FINALIZER_MERGE_PATCH" >/dev/null 2>&1 \
    || warn "failed to patch ${1:+$1/}$2/$3"
}

# Release finalizers of stuck objects older than $1 seconds. HelmReleases are
# only included when $2 == all. Returns 0 if anything was patched.
release_stuck() {
  local min_age="$1" scope="${2:-leaf}" rows patched=1
  rows=$(terminating_objects | awk -F'\t' -v g="$min_age" -v s="$scope" \
    '$4 >= g && (s == "all" || $2 != "helmrelease.edgelm.sap.com")')
  [[ -z "$rows" ]] && return 1
  while IFS=$'\t' read -r ns type name _ _; do
    strip_finalizers "$ns" "$type" "$name"
    patched=0
  done <<<"$rows"
  return $patched
}

# Deleting HelmReleases whose last operation is UninstallFailed: <ns>/<name>
failed_uninstalls() {
  local ns
  for ns in "${TARGET_NS[@]}"; do
    oc get helms.edgelm.sap.com -n "$ns" -o json 2>/dev/null | jq -r '.items[]
      | select(.metadata.deletionTimestamp != null)
      | select([.status.conditions[]? | select(.type=="LastOperationSucceeded" and .reason=="UninstallFailed")] | length > 0)
      | "\(.metadata.namespace)/\(.metadata.name)"'
  done
}

# HELM_DELETING_ONLY=true limits the list to HelmReleases being deleted
# (unblock must not wait for releases the cleanup job has not reached yet).
HELM_DELETING_ONLY=false
remaining_helmreleases() {
  local ns
  for ns in "$@"; do
    oc get helms.edgelm.sap.com -n "$ns" -o json 2>/dev/null | jq -r --argjson d "$HELM_DELETING_ONLY" '.items[]
      | select(($d | not) or .metadata.deletionTimestamp != null)
      | "\(.metadata.namespace)/\(.metadata.name)"'
  done
}

# Do what a failed "helm uninstall" left undone: delete the objects in the
# release manifest and the helm release record.
finish_helm_release() {
  local ns="$1" name="$2" secret rel
  for secret in $(oc get secret -n "$ns" -l "owner=helm,name=${name}" -o name 2>/dev/null); do
    rel=$(helm_release_json "$ns" "${secret#secret/}") || continue
    info "finishing helm release ${ns}/${name} (status $(jq -r '.info.status' <<<"$rel"))"
    if [[ "$DRY_RUN" == true ]]; then
      info "[dry-run] oc delete -n ${ns} -f <manifest of ${name}> --ignore-not-found --wait=false"
    else
      jq -r '.manifest' <<<"$rel" | oc delete -n "$ns" -f - --ignore-not-found --wait=false 2>&1 | indent '      '
    fi
    run oc delete -n "$ns" "$secret" --ignore-not-found >/dev/null
  done
}

force_finalize_helmreleases() {
  local ref ns name
  for ref in $(remaining_helmreleases "$@"); do
    ns="${ref%%/*}"; name="${ref#*/}"
    finish_helm_release "$ns" "$name"
    run oc delete helms.edgelm.sap.com "$name" -n "$ns" --wait=false >/dev/null 2>&1
    strip_finalizers "$ns" helms.edgelm.sap.com "$name"
  done
}

# Wait for the HelmReleases in the given namespaces to disappear, releasing
# stuck non-HelmRelease finalizers older than GRACE along the way.
wait_for_helmreleases() {
  local deadline left
  deadline=$(( $(date +%s) + WAIT ))
  while :; do
    left=$(remaining_helmreleases "$@")
    [[ -z "$left" ]] && { info "all HelmReleases gone"; return 0; }
    if [[ "$DRY_RUN" == true ]]; then
      info "[dry-run] would wait up to ${WAIT}s for helm uninstall of: $(paste -sd' ' <<<"$left")"
      info "[dry-run] (any still present after that are force-finalized)"
      return 0
    fi
    if (( $(date +%s) >= deadline )); then
      warn "HelmReleases still present after ${WAIT}s:"
      indent '      ' <<<"$left" >&2
      return 1
    fi
    release_stuck "$GRACE" leaf || true
    info "waiting for $(wc -l <<<"$left") HelmRelease(s)..."
    sleep "$POLL"
  done
}

# Delete all HelmReleases in the given namespaces and make sure they are gone.
purge_helmreleases() {
  local ns any=false
  for ns in "$@"; do
    if [[ -n "$(oc get helms.edgelm.sap.com -n "$ns" -o name 2>/dev/null)" ]]; then
      any=true
      info "deleting HelmReleases in ${ns}"
      run oc delete helms.edgelm.sap.com --all -n "$ns" --wait=false >/dev/null
    fi
  done
  [[ "$any" == false ]] && { info "none"; return 0; }
  if ! wait_for_helmreleases "$@"; then
    info "force-finalizing the remaining HelmReleases"
    force_finalize_helmreleases "$@"
  fi
}

# ---------------------------------------------------------------------------
# unblock
# ---------------------------------------------------------------------------

cmd_unblock() {
  show_blockers
  local rows
  rows=$(terminating_objects | awk -F'\t' -v g="$GRACE" '$2 != "helmrelease.edgelm.sap.com" && $4 >= g')
  if [[ -z "$rows" ]]; then
    info "no non-HelmRelease object has been terminating longer than ${GRACE}s"
  else
    confirm "Remove finalizers from the objects above (older than ${GRACE}s)?" || die "aborted"
    release_stuck "$GRACE" leaf || true
  fi

  # HelmReleases whose helm uninstall already failed will not be retried
  # successfully by lm-operator; waiting for them is pointless.
  if [[ "$INCLUDE_HELM" == true ]]; then
    local failed ref ns name
    failed=$(failed_uninstalls)
    if [[ -n "$failed" ]]; then
      log "HelmReleases whose uninstall already failed"
      indent '    ' <<<"$failed"
      confirm "Force-finalize them now and delete their leftover objects?" || die "aborted"
      for ref in $failed; do
        ns="${ref%%/*}"; name="${ref#*/}"
        finish_helm_release "$ns" "$name"
        strip_finalizers "$ns" helms.edgelm.sap.com "$name"
      done
    fi
  fi

  HELM_DELETING_ONLY=true
  log "Waiting up to ${WAIT}s for deleting HelmReleases to be uninstalled"
  job_active && info "cleanup job is active; it continues (and reports to ELM) once these are gone"
  if ! wait_for_helmreleases "${TARGET_NS[@]}"; then
    if [[ "$INCLUDE_HELM" == true ]]; then
      confirm "Force-finalize the deleting HelmReleases and delete their leftover objects?" || die "aborted"
      local ref ns name
      for ref in $(remaining_helmreleases "${TARGET_NS[@]}"); do
        ns="${ref%%/*}"; name="${ref#*/}"
        [[ -z "$(oc get helms.edgelm.sap.com "$name" -n "$ns" -o jsonpath='{.metadata.deletionTimestamp}' 2>/dev/null)" ]] && continue
        finish_helm_release "$ns" "$name"
        strip_finalizers "$ns" helms.edgelm.sap.com "$name"
      done
    else
      info "re-run with --include-helmreleases to force-finalize deleting HelmReleases"
    fi
  fi
  oc get job "$CLEANUP_JOB" -n "$EDGELM_NS" >/dev/null 2>&1 \
    && info "follow the job with: oc logs -n ${EDGELM_NS} -f job/${CLEANUP_JOB}"
}

# ---------------------------------------------------------------------------
# purge
# ---------------------------------------------------------------------------

purge_custom_resources() {
  local type ns found=false
  for type in $( { elm_cr_types; echo systemmappings.edgelm.sap.com; echo sapcloudconnectors.edgelm.sap.com; } \
                 | grep -vx 'helms.edgelm.sap.com' | sort -u); do
    for ns in "${TARGET_NS[@]}"; do
      if [[ -n "$(oc get "$type" -n "$ns" -o name 2>/dev/null)" ]]; then
        found=true
        info "deleting ${type} in ${ns}"
        run oc delete "$type" --all -n "$ns" --wait=false >/dev/null 2>&1
      fi
    done
  done
  [[ "$found" == false ]] && { info "none"; return; }

  # Give the operators (still running) a chance to deregister cleanly.
  local deadline=$(( $(date +%s) + CR_WAIT ))
  while [[ "$DRY_RUN" != true ]] && (( $(date +%s) < deadline )); do
    [[ -z "$(terminating_objects)" ]] && return
    sleep "$POLL"
  done
  release_stuck 0 all || true
}

purge_operators() {
  local kind
  for kind in deployments statefulsets daemonsets services jobs; do
    if [[ -n "$(oc get "$kind" -n "$EDGELM_NS" -o name 2>/dev/null)" ]]; then
      info "deleting ${kind} in ${EDGELM_NS}"
      run oc delete "$kind" --all -n "$EDGELM_NS" --wait=false >/dev/null 2>&1
    fi
  done
}

# --keep-namespaces: remove ELM content but leave the namespaces, and the RBAC,
# ConfigMaps and Secrets an administrator may have prepared, in place.
empty_namespaces() {
  local ns
  for ns in "${TARGET_NS[@]}"; do
    info "emptying ${ns}"
    run oc delete deployments,statefulsets,daemonsets,replicasets,jobs,cronjobs,pods,services,routes,persistentvolumeclaims,poddisruptionbudgets,horizontalpodautoscalers \
      --all -n "$ns" --wait=false >/dev/null 2>&1
    run oc delete secret -n "$ns" --field-selector type=helm.sh/release.v1 --ignore-not-found >/dev/null 2>&1
    run oc delete all,secrets,configmaps,serviceaccounts,roles,rolebindings -n "$ns" -l "$CLEANUP_LABEL" --wait=false >/dev/null 2>&1
  done
  pause "$POLL"
  release_stuck 0 all || true
}

delete_namespaces() {
  local ns ordered=()
  for ns in "${TARGET_NS[@]}"; do [[ "$ns" != "$EDGELM_NS" ]] && ordered+=("$ns"); done
  for ns in "${TARGET_NS[@]}"; do [[ "$ns" == "$EDGELM_NS" ]] && ordered+=("$ns"); done

  for ns in "${ordered[@]}"; do
    info "deleting namespace ${ns}"
    run oc delete namespace "$ns" --wait=false >/dev/null 2>&1
  done
  [[ "$DRY_RUN" == true ]] && return

  local deadline=$(( $(date +%s) + NS_WAIT )) left since
  while :; do
    left=()
    for ns in "${ordered[@]}"; do oc get namespace "$ns" >/dev/null 2>&1 && left+=("$ns"); done
    [[ ${#left[@]} -eq 0 ]] && { info "all namespaces gone"; return; }
    if (( $(date +%s) >= deadline )); then
      warn "namespaces still present after ${NS_WAIT}s: ${left[*]}"
      return
    fi
    # Namespaces terminating for a while: release whatever holds them.
    for ns in "${left[@]}"; do
      since=$(oc get namespace "$ns" -o jsonpath='{.metadata.deletionTimestamp}' 2>/dev/null)
      if [[ -n "$since" ]] && (( $(age_seconds "$since") >= 60 )); then
        info "namespace ${ns} is stuck terminating; running delete_resources.sh"
        "${SCRIPT_DIR}/delete_resources.sh" "$ns" 2>&1 | grep -vE 'Patching|Failed to patch' | indent '      '
      fi
    done
    info "waiting for namespaces: ${left[*]}"
    sleep "$POLL"
  done
}

cluster_scoped_types() {
  oc api-resources --namespaced=false --verbs=list,delete -o name 2>/dev/null \
    | grep -vE '^(namespaces|projects\.project\.openshift\.io|.*\.authorization\.openshift\.io|componentstatuses|.*\.metrics\.k8s\.io)$' \
    | paste -sd,
}

purge_cluster_scoped() {
  if [[ -z "$NODE_ID" ]]; then
    warn "Edge Node ID unknown: skipping cluster-scoped cleanup (pass --edge-node-id)"
    return
  fi
  local objects obj crd plural users
  objects=$(oc get "$(cluster_scoped_types)" -l "${NODE_LABEL}=${NODE_ID}" -o name 2>/dev/null | sort -u)
  [[ -z "$objects" ]] && { info "none labelled ${NODE_LABEL}=${NODE_ID}"; return; }

  while read -r obj; do
    [[ -z "$obj" ]] && continue
    info "deleting ${obj}"
    run oc delete "$obj" --ignore-not-found --wait=false >/dev/null 2>&1
  done < <(grep -v '^customresourcedefinition' <<<"$objects")

  # CRDs last, and only if no namespace outside this Edge Node (e.g. another
  # Edge Integration Cell on the same cluster) still has instances of them.
  local own=" ${TARGET_NS[*]} "
  while read -r crd; do
    [[ -z "$crd" ]] && continue
    plural="${crd#*/}"
    users=$(oc get "$plural" -A -o jsonpath='{range .items[*]}{.metadata.namespace}{"\n"}{end}' 2>/dev/null \
      | sort -u | while read -r ns; do [[ "$own" == *" ${ns} "* ]] || echo "$ns"; done | paste -sd,)
    if [[ -n "$users" ]]; then
      warn "keeping ${crd}: still used in namespace(s) ${users}"
      continue
    fi
    info "deleting ${crd}"
    run oc delete "$crd" --ignore-not-found --wait=false >/dev/null 2>&1
  done < <(grep '^customresourcedefinition' <<<"$objects")
}

verify() {
  local ns problems=0 objects
  for ns in "${TARGET_NS[@]}"; do
    if [[ "$KEEP_NS" == false ]] && oc get namespace "$ns" >/dev/null 2>&1; then
      warn "namespace ${ns} still exists"; problems=$((problems+1))
    fi
  done
  if [[ -n "$(remaining_helmreleases "${TARGET_NS[@]}")" ]]; then
    warn "HelmReleases remain:"; remaining_helmreleases "${TARGET_NS[@]}" | indent '      ' >&2
    problems=$((problems+1))
  fi
  if [[ "$KEEP_CLUSTER" == false && -n "$NODE_ID" ]]; then
    objects=$(oc get "$(cluster_scoped_types)" -l "${NODE_LABEL}=${NODE_ID}" -o name 2>/dev/null)
    if [[ -n "$objects" ]]; then
      warn "cluster-scoped objects of this Edge Node remain:"; indent '      ' <<<"$objects" >&2
      problems=$((problems+1))
    fi
  fi
  [[ $problems -eq 0 ]] && info "nothing left behind"
}

cmd_purge() {
  local workload=() istio=() ns
  for ns in "${TARGET_NS[@]}"; do
    [[ "$ns" == "$EDGELM_NS" ]] && continue
    if [[ "$ns" == istio* ]]; then istio+=("$ns"); else workload+=("$ns"); fi
  done

  cmd_status
  echo
  if job_active; then
    [[ "$FORCE" == true ]] || die "cleanup job ${EDGELM_NS}/${CLEANUP_JOB} is active. Prefer '$0 unblock' (the job also reports the cleanup to ELM), or pass --force to stop it and purge manually."
    warn "the active cleanup job will be stopped"
  fi
  warn "This removes everything ELM deployed for Edge Node ${NODE_ID:-<unknown>} in: ${TARGET_NS[*]}"
  if [[ "$KEEP_NS" == true ]]; then warn "Namespaces are kept."; else warn "The namespaces are deleted."; fi
  [[ "$KEEP_CLUSTER" == false ]] && warn "Cluster-scoped objects labelled ${NODE_LABEL}=${NODE_ID:-?} are deleted (CRDs only if unused)."
  confirm "Continue?" || die "aborted"

  if job_active; then
    log "0/7 Stopping cleanup job"
    run oc delete job "$CLEANUP_JOB" -n "$EDGELM_NS" --wait=false >/dev/null
  fi

  log "1/7 Workload HelmReleases (${workload[*]:-none})"
  purge_helmreleases "${workload[@]}"

  log "2/7 Istio gateway and ${EDGELM_NS} HelmReleases"
  purge_helmreleases "${istio[@]}" "$EDGELM_NS"

  log "3/7 ELM custom resources"
  purge_custom_resources

  log "4/7 ELM operators in ${EDGELM_NS}"
  purge_operators

  log "5/7 Namespaces"
  if [[ "$KEEP_NS" == true ]]; then empty_namespaces; else delete_namespaces; fi

  log "6/7 Cluster-scoped objects"
  if [[ "$KEEP_CLUSTER" == true ]]; then info "kept (--keep-cluster-scoped)"; else purge_cluster_scoped; fi

  log "7/7 Verification"
  if [[ "$DRY_RUN" == true ]]; then info "skipped in dry-run"; else verify; fi

  echo
  log "Done."
  warn "ELM was not notified. If Edge Node ${NODE_ID:-<id>} is still listed in Edge Lifecycle Management, delete it there."
}

# ---------------------------------------------------------------------------
# main
# ---------------------------------------------------------------------------

CMD="status"
if [[ $# -gt 0 && "$1" != -* ]]; then CMD="$1"; shift; fi

while [[ $# -gt 0 ]]; do
  case "$1" in
    -n|--edgelm-namespace)  EDGELM_NS="$2"; shift 2 ;;
    -N|--namespaces)        NAMESPACES="$2"; shift 2 ;;
    -e|--edge-node-id)      NODE_ID="$2"; shift 2 ;;
    -g|--grace)             GRACE="$2"; shift 2 ;;
    -w|--wait)              WAIT="$2"; shift 2 ;;
    --include-helmreleases) INCLUDE_HELM=true; shift ;;
    --keep-namespaces)      KEEP_NS=true; shift ;;
    --keep-cluster-scoped)  KEEP_CLUSTER=true; shift ;;
    --force)                FORCE=true; shift ;;
    --dry-run)              DRY_RUN=true; shift ;;
    -y|--yes)               ASSUME_YES=true; shift ;;
    -h|--help)              usage; exit 0 ;;
    *) usage; die "unknown option: $1" ;;
  esac
done

case "$CMD" in
  status|unblock|purge) ;;
  help) usage; exit 0 ;;
  *) usage; die "unknown command: $CMD" ;;
esac

discover
[[ ${#TARGET_NS[@]} -eq 0 ]] && die "no target namespaces found"
echo
"cmd_${CMD}"
