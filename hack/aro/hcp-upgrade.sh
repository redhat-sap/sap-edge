#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
# Sourced by hcp.sh after Azure login. Only the Bicep-managed workers pool is in scope.

request_update() {
  local component=$1 from=$2 to=$3
  shift 3
  if [[ $last_request == "$component/$from" ]]; then
    echo "Already requested $component update from $from. Check Azure and finish manually if blocked."
    return
  fi
  verify_current_owner "$RUN_ID"
  last_request="$component/$from"
  echo "Requesting ARO HCP $component $from -> $to"
  if ! az aro hcp cluster "$@" --version "$to" --no-wait -o none; then
    echo "Azure did not confirm the update. Check the operation and complete it manually." >&2
  fi
}

# One observation may submit at most one update. Never update workers ahead
# of the control plane, or start another hop while workers still lag behind.
# hcp.sh defines cluster and pool, read_cluster supplies owner, cluster_info and worker_subnet.
# shellcheck disable=SC2154
upgrade_tick() {
  local workers cp patch streams patches next selected
  if ! read_cluster; then echo "Waiting for Azure cluster status"; return; fi
  [[ $owner == "$RUN_ID" ]] || fail "This run no longer owns $ARO_CLUSTER_NAME. Refusing upgrade."
  [[ $(jq -r '.location' <<< "$cluster_info") == "$ARO_LOCATION" ]] || fail "HCP location mismatch"
  if ! workers=$(az aro hcp cluster nodepool show "${pool[@]}" -o json); then
    echo "Waiting for Azure worker pool status"
    return
  fi
  [[ $(jq -r '.properties.platform.subnetId' <<< "$workers") == "$worker_subnet" ]] || fail "Worker subnet mismatch"
  if ! cp=$(settled_version <<< "$cluster_info") || ! patch=$(settled_version <<< "$workers"); then
    echo "Waiting for Azure provisioning and active versions. Check Azure if blocked."
    jq -c '.properties | {provisioningState,activeVersions:.status.activeVersions}' <<< "$cluster_info"
    jq -c '.properties | {provisioningState,activeVersions:.status.activeVersions}' <<< "$workers"
    return
  fi
  [[ $cp =~ ^[0-9]+\.[0-9]+$ && $patch =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]] || fail "Invalid HCP version status"
  echo "ARO HCP control plane $cp, workers $patch, target $UPGRADE_TARGET"
  if [[ $cp == "$target_stream" && ${patch%.*} == "$cp" &&
        ( $UPGRADE_TARGET == "$cp" || $UPGRADE_TARGET == "$patch" ) ]]; then
    completed_patch=$patch
    return
  fi

  # Compare numeric components, including major transitions and exact patch pins.
  jq -en --arg cp "$cp" --arg pool "$patch" --arg target "$UPGRADE_TARGET" '
    def parts: split(".") | map(tonumber);
    ($target | parts) as $t | ($cp | parts) as $c | ($pool | parts) as $p |
    $c <= $t[:2] and $p[:2] <= $c and $p[:($t | length)] <= $t' >/dev/null ||
    fail "Unsupported version skew or downgrade requested"
  if [[ $UPGRADE_MODE == manual ]]; then
    echo "Waiting for manual upgrade of control plane and workers."
    return
  fi

  next=$cp
  if [[ ${patch%.*} == "$cp" && $cp != "$target_stream" ]]; then
    if ! streams=$(az aro hcp get-versions --location "$ARO_LOCATION" --control-plane \
        --query "[?ChannelGroup=='stable'].Name" -o tsv); then
      echo "Waiting for Azure version catalog"
      return
    fi
    # The catalog is regional, not an upgrade graph. Never jump over a minor
    # in the same major. Azure validates the next advertised major transition.
    next=$(jq -Rrs --arg cp "$cp" --arg target "$target_stream" '
      def parts: split(".") | map(tonumber);
      ($cp | parts) as $c | ($target | parts) as $t |
      split("\n") | map(select(test("^[0-9]+\\.[0-9]+$")) | parts)
      | if any(. == $t) then
          map(select(. > $c and . <= $t)) | min
          | select(. == [$c[0], $c[1]+1] or . == [$c[0]+1,0]) | join(".")
        else empty end' <<< "$streams")
    if [[ -z $next ]]; then
      echo "No next stable control plane stream toward $target_stream. Verify the regional upgrade path."
      return
    fi
  fi

  if ! patches=$(az aro hcp get-versions --location "$ARO_LOCATION" --node-pools \
      --query "[?ChannelGroup=='stable'].Name" -o tsv); then
    echo "Waiting for Azure version catalog"
    return
  fi
  selected=$(jq -Rrs --arg stream "$next" --arg target "$UPGRADE_TARGET" --arg final "$target_stream" '
    split("\n") | map(select(test("^[0-9]+\\.[0-9]+\\.[0-9]+$")))
    | if any(startswith($final + ".") and ($target == $final or . == $target)) then
        map(select(startswith($stream + ".") and ($stream != $final or $target == $final or . == $target)))
        | max_by(split(".") | map(tonumber)) // empty
      else empty end' <<< "$patches")
  if [[ -z $selected ]]; then
    echo "Missing stable worker patch for next stream $next or target $UPGRADE_TARGET. Check regional availability."
  elif [[ $next != "$cp" ]]; then
    request_update control-plane "$cp" "$next" update "${cluster[@]}"
  else
    request_update workers "$patch" "$selected" nodepool update "${pool[@]}"
  fi
}

upgrade_hcp() {
  local target_stream completed_patch="" last_request="" seconds
  [[ $UPGRADE_MODE == auto || $UPGRADE_MODE == manual ]] || fail "Invalid platformUpgradeMode"
  [[ $UPGRADE_TARGET =~ ^([0-9]+\.[0-9]+)(\.[0-9]+)?$ ]] || fail "Use X.Y or X.Y.Z for platformUpgradeVersion"
  target_stream=${BASH_REMATCH[1]}
  [[ $UPGRADE_TIMEOUT =~ ^([1-9][0-9]*)(h|m)$ ]] || fail "Invalid platformUpgradeTimeout"
  seconds=$(( BASH_REMATCH[1] * 60 ))
  if [[ $UPGRADE_TIMEOUT == *h ]]; then seconds=$((seconds * 60)); fi
  local deadline=$((SECONDS + seconds))
  while (( SECONDS < deadline )); do
    acquire_lock
    upgrade_tick
    release_lock
    if [[ -n $completed_patch ]]; then
      printf '%s' "$completed_patch" > "$VERSION_RESULT"
      return
    fi
    sleep 60
  done
  fail "Platform upgrade timed out. Check Azure before retrying. No teardown requested."
}
