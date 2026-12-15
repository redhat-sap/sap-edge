#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

# Run from the repository root in an isolated Azure CLI step.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }

[[ $ARO_CLUSTER_NAME =~ ^[a-z]([a-z0-9-]{0,52}[a-z0-9])?$ ]] || fail "Invalid HCP cluster name"
uid_pattern='^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
[[ $RUN_ID =~ $uid_pattern ]] || fail "Invalid PipelineRun UID"
: "${ARO_RESOURCE_GROUP:?}" "${SUBSCRIPTION_ID:?}" "${CLIENT_ID:?}" "${CLIENT_SECRET:?}" "${TENANT_ID:?}"
group=(--resource-group "$ARO_RESOURCE_GROUP")
cluster=("${group[@]}" --name "$ARO_CLUSTER_NAME")
pool=("${group[@]}" --cluster-name "$ARO_CLUSTER_NAME" --name workers)
scope="/subscriptions/$SUBSCRIPTION_ID/resourceGroups/$ARO_RESOURCE_GROUP/providers"
cluster_id="$scope/Microsoft.RedHatOpenShift/hcpOpenShiftClusters/$ARO_CLUSTER_NAME"

# Serialize the Azure check-and-act operations, never the long approval waits.
# A ConfigMap create is atomic. A UID precondition protects a replacement lock.
sa_dir=${HCP_SERVICE_ACCOUNT_DIR:-/var/run/secrets/kubernetes.io/serviceaccount}
lock_name="sap-edge-hcp-$ARO_CLUSTER_NAME"
lock_uid=""

lock_request() {
  printf 'Authorization: Bearer %s\n' "$(<"$sa_dir/token")" |
    curl --silent --show-error --max-time 30 --cacert "$sa_dir/ca.crt" \
      --header @- --header 'Content-Type: application/json' --request "$1" \
      --data "$2" --output "$HOME/lock.json" --write-out '%{http_code}' \
      "https://kubernetes.default.svc/api/v1/namespaces/$(<"$sa_dir/namespace")/configmaps$3"
}

acquire_lock() {
  local body code retry max_retries=12
  [[ -s $sa_dir/token && -s $sa_dir/namespace ]] || fail "Missing Tekton service account for HCP lock"
  body=$(jq -nc --arg name "$lock_name" --arg run "$RUN_ID" \
    '{apiVersion:"v1",kind:"ConfigMap",metadata:{name:$name},data:{runId:$run}}')
  # PaC can start the replacement before the previous task releases its lock.
  # Retry only an explicit conflict. Never take over or delete another lock.
  for ((retry = 0; retry <= max_retries; retry++)); do
    code=$(lock_request POST "$body" "")
    case "$code" in
      201)
        lock_uid=$(jq -er '.metadata.uid | select(length > 0)' "$HOME/lock.json")
        return ;;
      409)
        if (( retry == max_retries )); then
          fail "Another HCP operation holds $lock_name after $max_retries retries. Check the ConfigMap data.runId and owning task before retrying."
        fi
        echo "Waiting for HCP lock $lock_name. Retrying in 10s ($((retry + 1))/$max_retries)."
        sleep 10 ;;
      *) fail "Cannot acquire HCP lock $lock_name (HTTP $code)" ;;
    esac
  done
}

release_lock() {
  local code body
  if [[ -n $lock_uid ]]; then
    body=$(jq -nc --arg uid "$lock_uid" '{kind:"DeleteOptions",apiVersion:"v1",preconditions:{uid:$uid}}')
    if ! code=$(lock_request DELETE "$body" "/$lock_name") || [[ $code != 200 && $code != 202 ]]; then
      echo "Check HCP lock $lock_name before retrying. Failed to release it." >&2
      return 1
    fi
    lock_uid=""
  fi
}

cleanup() {
  local rc=$?
  release_lock || rc=1
  rm -rf "$HOME"
  exit "$rc"
}

# Cluster access follows the current run. Dependency names and tags always
# belong to the initial Bicep deployment, including after several handoffs.
set_deployment() {
  local suffix
  [[ $1 =~ $uid_pattern ]] || fail "Invalid HCP deployment UID"
  deployment_uid=$1
  suffix=${deployment_uid//-/}
  prefix=hcp-${suffix:0:16}
}

create_cluster() {
  local versions version selected=""
  versions=$(az aro hcp get-versions --location "$ARO_LOCATION" --node-pools \
    --query "[?ChannelGroup=='stable'].Name" -o tsv)
  while read -r version; do
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && ${version%.*} == "$ARO_VERSION" ]] || continue
    [[ -z $NODE_POOL_VERSION || $version == "$NODE_POOL_VERSION" ]] || continue
    if [[ -z $selected ]] || (( 10#${version##*.} > 10#${selected##*.} )); then
      selected=$version
    fi
  done <<< "$versions"
  [[ -n $selected ]] || fail "No enabled stable node pool version matching ${NODE_POOL_VERSION:-$ARO_VERSION} for $ARO_VERSION in $ARO_LOCATION"

  echo "Deploying $ARO_CLUSTER_NAME in $ARO_RESOURCE_GROUP ($ARO_LOCATION), $ARO_VERSION with $WORKER_COUNT x $WORKER_VM_SIZE on $selected"
  az bicep install --version v0.49.2
  az deployment group create "${group[@]}" --mode Incremental --name "$prefix" \
    --template-file bicep/aro-hcp.bicep --parameters clusterName="$ARO_CLUSTER_NAME" \
    clusterVersion="$ARO_VERSION" nodePoolVersion="$selected" workerCount="$WORKER_COUNT" \
    workerVmSize="$WORKER_VM_SIZE" runId="$RUN_ID" -o none
}

# Match the live cluster to the VNet from the original Bicep deployment.
read_cluster() {
  cluster_info=$(az aro hcp cluster show "${cluster[@]}" -o json) || return 1
  owner=$(jq -r '.tags.sapEdgeRun // empty' <<< "$cluster_info")
  [[ $owner =~ $uid_pattern && $(jq -r '.tags.sapEdgeCluster' <<< "$cluster_info") == "$ARO_CLUSTER_NAME" ]] ||
    fail "Refusing unmanaged HCP cluster $ARO_CLUSTER_NAME (missing or mismatched ownership tags)"
  # Clusters created before rerun support have only the original sapEdgeRun.
  set_deployment "$(jq -r '.tags.sapEdgeDeployment // .tags.sapEdgeRun' <<< "$cluster_info")"
  worker_subnet="$scope/Microsoft.Network/virtualNetworks/$prefix-vnet/subnets/workers"
  [[ $(jq -r '.properties.platform.subnetId' <<< "$cluster_info") == "$worker_subnet" ]] ||
    fail "HCP worker subnet does not belong to deployment $prefix"
}

verify_inventory() {
  local deployment id tagged
  deployment=$(az deployment group show "${group[@]}" --name "$prefix" -o json)
  # Match bicep/aro-hcp.bicep: VNet, NSG, vault, then 13 identities.
  jq -e --arg run "$deployment_uid" --arg cluster "$ARO_CLUSTER_NAME" --arg root "$scope" --arg prefix "$prefix" '
    .properties | .provisioningState == "Succeeded" and .parameters.runId.value == $run
    and .parameters.clusterName.value == $cluster and (.outputs.cleanupIds.value |
      length == 16 and (unique | length == 16) and
      .[0] == ($root + "/Microsoft.Network/virtualNetworks/" + $prefix + "-vnet") and
      .[1] == ($root + "/Microsoft.Network/networkSecurityGroups/" + $prefix + "-nsg") and
      .[2] == ($root + "/Microsoft.KeyVault/vaults/" + $prefix + "-kv") and
      all(.[3:][]; startswith($root + "/Microsoft.ManagedIdentity/userAssignedIdentities/" + $prefix + "-")))
  ' <<< "$deployment" >/dev/null || fail "Missing or mismatched HCP deployment inventory for $prefix"
  ids=$(jq -r '.properties.outputs.cleanupIds.value[]' <<< "$deployment")
  tagged=$(az resource list "${group[@]}" \
    --query "[?tags.sapEdgeRun=='$deployment_uid' && tags.sapEdgeCluster=='$ARO_CLUSTER_NAME'].id" -o tsv)
  while read -r id; do
    if ! grep -F -x -i -q -- "$id" <<< "$tagged"; then
      fail "Could not verify ownership of $id in deployment $prefix"
    fi
  done <<< "$ids"
}

# Azure accepts the request before the rollout finishes. A missing or mixed
# activeVersions list must never unlock the next operation.
settled_version() {
  jq -er '
    .properties | select(.provisioningState == "Succeeded")
    | select((.status.activeVersions | length) == 1)
    | .version.id as $desired
    | select(.status.activeVersions[0].version == $desired) | $desired'
}

deploy() {
  if [[ ${CLUSTER_ONLY:-false} == true ]]; then UPGRADE_MODE=disabled; fi
  local location names state api console workers patch existing=false
  [[ $ARO_VERSION =~ ^[0-9]+\.[0-9]+$ ]] || fail "Use major.minor for aroVersion"
  [[ $WORKER_COUNT =~ ^[1-9][0-9]*$ && $WORKER_COUNT -ge 2 ]] || fail "At least two workers required"
  [[ $WORKER_VM_SIZE =~ ^Standard_[a-zA-Z0-9_-]+$ ]] || fail "Invalid worker VM size"
  if [[ ${UPGRADE_MODE:-disabled} == auto || ${UPGRADE_MODE:-disabled} == manual ]]; then
    [[ $UPGRADE_TARGET =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]] || fail "Invalid upgrade target"
    jq -en --arg base "${NODE_POOL_VERSION:-$ARO_VERSION}" --arg target "$UPGRADE_TARGET" '
      def parts: split(".") | map(tonumber);
      ($target | parts) as $t | ($base | parts)[:($t | length)] <= $t' >/dev/null ||
      fail "Platform upgrade target is below the requested baseline"
  fi
  location=$(az group show --name "$ARO_RESOURCE_GROUP" --query location -o tsv)
  [[ $location == "$ARO_LOCATION" ]] || fail "Resource group location is $location, expected $ARO_LOCATION"

  names=$(az aro hcp cluster list "${group[@]}" --query '[].name' -o tsv)
  if grep -F -x -i -q -- "$ARO_CLUSTER_NAME" <<< "$names"; then
    existing=true
  else
    set_deployment "$RUN_ID"
    create_cluster
  fi

  read_cluster
  state=$(jq -r '.properties.provisioningState' <<< "$cluster_info")
  [[ $state == Succeeded ]] || fail "HCP cluster state: $state"
  workers=$(az aro hcp cluster nodepool show "${pool[@]}" -o json)
  state=$(jq -r '.properties.provisioningState' <<< "$workers")
  [[ $state == Succeeded ]] || fail "HCP worker pool state: $state"
  patch=$(jq -r '.properties.version.id' <<< "$workers")
  [[ $patch =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && $(jq -r '.properties.version.id' <<< "$cluster_info") == "${patch%.*}" ]] ||
    fail "Incompatible HCP version between control plane and workers"
  if [[ ${patch%.*} != "$ARO_VERSION" || ( -n $NODE_POOL_VERSION && $patch != "$NODE_POOL_VERSION" ) ]]; then
    # A repeat of an upgrade run can start on its already completed target.
    [[ $existing == true && ( ${UPGRADE_MODE:-disabled} == auto || ${UPGRADE_MODE:-disabled} == manual ) &&
       ( $UPGRADE_TARGET == "$patch" || $UPGRADE_TARGET == "${patch%.*}" ) &&
       $(settled_version <<< "$cluster_info") == "${patch%.*}" && $(settled_version <<< "$workers") == "$patch" ]] ||
      fail "Incompatible HCP version (requested ${NODE_POOL_VERSION:-$ARO_VERSION}, running $patch)"
    echo "Upgrade target already active. Baseline tests will use $patch."
  fi
  jq -e --arg subnet "$worker_subnet" --arg size "$WORKER_VM_SIZE" --arg count "$WORKER_COUNT" '
    .properties | .platform.subnetId == $subnet and .platform.vmSize == $size and (.replicas | tostring) == $count
  ' <<< "$workers" >/dev/null || fail "HCP worker subnet, VM size or replica count differs from the requested configuration"
  api=$(jq -r '.properties.api.url' <<< "$cluster_info")
  console=$(jq -r '.properties.console.url' <<< "$cluster_info")
  [[ $api == https://* && $console == https://* ]] || fail "Missing HCP API or console URL"

  if [[ $existing == true ]]; then
    verify_inventory
    echo "Reusing $ARO_CLUSTER_NAME on $patch from deployment $prefix"
    if [[ $owner != "$RUN_ID" ]]; then
      # Invalidate old approval gates, including runs using the original script.
      verify_current_owner "$owner"
      az tag update --resource-id "$cluster_id" --operation Merge \
        --tags sapEdgeDeployment="$deployment_uid" sapEdgeRun="$RUN_ID" -o none
    fi
  else
    [[ $deployment_uid == "$RUN_ID" ]] || fail "Unexpected deployment for new HCP cluster"
  fi
  request_access
  printf '%s' "$api" > "$API_RESULT"
  printf '%s' "$console" > "$CONSOLE_RESULT"
  printf '%s' "$patch" > "$VERSION_RESULT"
  echo "API $api"
  echo "Console $console"
}

request_access() {
  verify_current_owner "$RUN_ID"
  az aro hcp cluster request-credential "${cluster[@]}" --admin --file "$KUBECONFIG" -o none
  [[ -s $KUBECONFIG ]] || fail "No HCP kubeconfig returned"
}

verify_current_owner() {
  local owner
  owner=$(az aro hcp cluster show "${cluster[@]}" --query tags.sapEdgeRun -o tsv)
  [[ $owner == "$1" ]] || fail "HCP cluster does not belong to this PipelineRun"
}

teardown() {
  local id
  read_cluster
  [[ $owner == "$RUN_ID" ]] || fail "This run no longer owns $ARO_CLUSTER_NAME. Refusing teardown."
  verify_inventory
  verify_current_owner "$RUN_ID"
  # HCP removes its pool and managed group. Keep networking, KMS and IAM alive until then.
  az aro hcp cluster delete "${cluster[@]}" --yes -o none
  while read -r id; do
    echo "Removing ${id##*/}"
    az resource delete --ids "$id" -o none
  done <<< "$ids"
}

# Keep Azure tokens and the Bicep install out of the source PVC.
HOME=$(mktemp -d)
export HOME AZURE_CONFIG_DIR="$HOME/.azure" AZURE_CORE_COLLECT_TELEMETRY=no
trap cleanup EXIT
az login --service-principal --username "$CLIENT_ID" --password="$CLIENT_SECRET" --tenant "$TENANT_ID" -o none
unset CLIENT_SECRET
az account set --subscription "$SUBSCRIPTION_ID"

if [[ ${1:-} == upgrade ]]; then
  # Acquire and release the lock on each observation, never while waiting.
  # shellcheck source=hack/aro/hcp-upgrade.sh
  source hack/aro/hcp-upgrade.sh
  upgrade_hcp
  exit 0
fi
acquire_lock
case "${1:-}" in
  deploy) deploy ;;
  access) request_access ;;
  teardown) teardown ;;
  *) fail "Expected deploy, access, upgrade or teardown" ;;
esac
