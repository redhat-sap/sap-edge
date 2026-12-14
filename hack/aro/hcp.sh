#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0

# Run from the repository root in an isolated Azure CLI step.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }

[[ $ARO_CLUSTER_NAME =~ ^[a-z]([a-z0-9-]{0,52}[a-z0-9])?$ ]] || fail "Invalid HCP cluster name"
[[ $RUN_ID =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]] || fail "Invalid PipelineRun UID"
: "${ARO_RESOURCE_GROUP:?}" "${SUBSCRIPTION_ID:?}" "${CLIENT_ID:?}" "${CLIENT_SECRET:?}" "${TENANT_ID:?}"
group=(--resource-group "$ARO_RESOURCE_GROUP")
cluster=("${group[@]}" --name "$ARO_CLUSTER_NAME")
suffix=${RUN_ID//-/}
prefix=hcp-${suffix:0:16}

deploy() {
  [[ $ARO_VERSION =~ ^[0-9]+\.[0-9]+$ ]] || fail "Use major.minor for aroVersion"
  [[ $WORKER_COUNT =~ ^[1-9][0-9]*$ && $WORKER_COUNT -ge 2 ]] || fail "At least two workers required"
  [[ $WORKER_VM_SIZE =~ ^Standard_[a-zA-Z0-9_-]+$ ]] || fail "Invalid worker VM size"
  local location names versions version selected='' state api console
  location=$(az group show --name "$ARO_RESOURCE_GROUP" --query location -o tsv)
  [[ $location == "$ARO_LOCATION" ]] || fail "Resource group location is $location, expected $ARO_LOCATION"

  names=$(az aro hcp cluster list "${group[@]}" --query '[].name' -o tsv)
  if grep -F -x -i -q -- "$ARO_CLUSTER_NAME" <<< "$names"; then
    fail "Refusing to overwrite an existing HCP cluster: $ARO_CLUSTER_NAME"
  fi

  versions=$(az aro hcp get-versions --location "$location" --node-pools \
    --query "[?ChannelGroup=='stable'].Name" -o tsv)
  while read -r version; do
    [[ $version =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && ${version%.*} == "$ARO_VERSION" ]] || continue
    [[ -z $NODE_POOL_VERSION || $version == "$NODE_POOL_VERSION" ]] || continue
    if [[ -z $selected ]] || (( 10#${version##*.} > 10#${selected##*.} )); then
      selected=$version
    fi
  done <<< "$versions"
  [[ -n $selected ]] || fail "No enabled stable node pool version matching ${NODE_POOL_VERSION:-$ARO_VERSION} for $ARO_VERSION in $location"

  echo "Deploying $ARO_CLUSTER_NAME in $ARO_RESOURCE_GROUP ($location), $ARO_VERSION with $WORKER_COUNT x $WORKER_VM_SIZE on $selected"
  az bicep install --version v0.49.2
  az deployment group create "${group[@]}" --mode Incremental --name "$prefix" \
    --template-file bicep/aro-hcp.bicep --parameters clusterName="$ARO_CLUSTER_NAME" \
    clusterVersion="$ARO_VERSION" nodePoolVersion="$selected" workerCount="$WORKER_COUNT" \
    workerVmSize="$WORKER_VM_SIZE" runId="$RUN_ID" -o none

  state=$(az aro hcp cluster show "${cluster[@]}" --query properties.provisioningState -o tsv)
  [[ $state == Succeeded ]] || fail "HCP cluster state: $state"
  state=$(az aro hcp cluster nodepool show "${group[@]}" --cluster-name "$ARO_CLUSTER_NAME" \
    --name workers --query properties.provisioningState -o tsv)
  [[ $state == Succeeded ]] || fail "HCP worker pool state: $state"
  api=$(az aro hcp cluster show "${cluster[@]}" --query properties.api.url -o tsv)
  console=$(az aro hcp cluster show "${cluster[@]}" --query properties.console.url -o tsv)
  [[ $api == https://* && $console == https://* ]] || fail "Missing HCP API or console URL"
  printf '%s' "$api" > "$API_RESULT"
  printf '%s' "$console" > "$CONSOLE_RESULT"
  printf '%s' "$selected" > "$VERSION_RESULT"
  echo "API $api"
  echo "Console $console"
  request_access
}

request_access() {
  verify_owner
  az aro hcp cluster request-credential "${cluster[@]}" --admin --file "$KUBECONFIG" -o none
  [[ -s $KUBECONFIG ]] || fail "No HCP kubeconfig returned"
}

verify_owner() {
  local owner
  owner=$(az aro hcp cluster show "${cluster[@]}" --query tags.sapEdgeRun -o tsv)
  [[ $owner == "$RUN_ID" ]] || fail "HCP cluster does not belong to this PipelineRun"
}

teardown() {
  local ids id tagged
  verify_owner
  # Require both the deployment's ordered inventory and live ownership tags.
  ids=$(az deployment group show "${group[@]}" --name "$prefix" \
    --query properties.outputs.cleanupIds.value -o tsv)
  [[ -n $ids ]] || fail "No cleanup inventory for deployment $prefix"
  tagged=$(az resource list "${group[@]}" \
    --query "[?tags.sapEdgeRun=='$RUN_ID' && tags.sapEdgeCluster=='$ARO_CLUSTER_NAME'].id" -o tsv)
  while read -r id; do
    if [[ ${id##*/} != "$prefix"-* ]] || ! grep -F -x -i -q -- "$id" <<< "$tagged"; then
      fail "Refusing teardown because ownership could not be verified for $id"
    fi
  done <<< "$ids"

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
trap 'rm -rf "$HOME"' EXIT
az login --service-principal --username "$CLIENT_ID" --password="$CLIENT_SECRET" --tenant "$TENANT_ID" -o none
unset CLIENT_SECRET
az account set --subscription "$SUBSCRIPTION_ID"

case "${1:-}" in
  deploy) deploy ;;
  access) request_access ;;
  teardown) teardown ;;
  *) fail "Expected deploy, access or teardown" ;;
esac
