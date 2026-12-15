#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-License-Identifier: Apache-2.0
set -euo pipefail

cluster=${1:?Expected ROSA cluster name}
[[ -s ${TARGET_CONFIG:?Missing ROSA kubeconfig} ]] || { echo "Empty ROSA kubeconfig" >&2; exit 1; }
api=$(rosa describe cluster -c "$cluster" -o json | jq -er '
  if .hypershift.enabled == true and .state == "ready" then .api.url
  else error("Expected a ready ROSA hosted control plane") end')
server=$(oc --kubeconfig="$TARGET_CONFIG" whoami --show-server)
if [[ $api != https://* || ${server%/} != "${api%/}" ]]; then
  echo "ROSA cluster does not match the target kubeconfig" >&2
  exit 1
fi

version=$(rosa list machinepools -c "$cluster" -o json | jq -er '
  map(.version | if type == "object" then (.raw_id // .id) else . end | sub("^openshift-v"; "")) | unique |
  if length == 1 then .[0] else error("Expected a single worker version across ROSA machine pools") end')
exec bash "$(dirname "$0")/../hcp-solace-nofile.sh" "$version"
