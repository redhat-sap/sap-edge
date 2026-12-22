#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
#
# SPDX-License-Identifier: Apache-2.0
# cspell:ignore microdnf

set -euo pipefail

HOST="${HOST:?HOST is required}"
INGRESS_IP="${INGRESS_IP:-}"
AUTH_KEY="${AUTH_KEY:?AUTH_KEY is required}"
PUBLIC_DNS="${PUBLIC_DNS:-false}"
HUB_KUBECONFIG_SECRET="${HUB_KUBECONFIG_SECRET:-}"
TEST_HTTPBINIPFILTER="${TEST_HTTPBINIPFILTER:-true}"
HTTPBINIPFILTER_EXPECTED_STATUS="${HTTPBINIPFILTER_EXPECTED_STATUS:-}"
TEST_SLVREDIS="${TEST_SLVREDIS:-true}"
COOLDOWN_SECONDS="${COOLDOWN_SECONDS:-0}"
START_DELAY="${START_DELAY:-0}"
MAX_RETRIES="${MAX_RETRIES:-3}"
RETRY_DELAY="${RETRY_DELAY:-10}"

if ! [[ "${MAX_RETRIES}" =~ ^[1-9][0-9]*$ ]]; then
  MAX_RETRIES=3
fi
if ! [[ "${RETRY_DELAY}" =~ ^[0-9]+$ ]]; then
  RETRY_DELAY=10
fi
if ! [[ "${COOLDOWN_SECONDS}" =~ ^[0-9]+$ ]]; then
  COOLDOWN_SECONDS=0
fi

if [[ "${START_DELAY}" -gt 0 ]] 2>/dev/null; then
  echo "⏳ Stagger delay: waiting ${START_DELAY}s..."
  sleep "${START_DELAY}"
fi

RESOLVE_OPT=""
CURL_RESOLVE_ARGS=()
if [[ "${PUBLIC_DNS}" != "true" ]]; then
  if [[ "${INGRESS_IP}" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
    RESOLVE_OPT="--resolve ${HOST}:443:${INGRESS_IP}"
    CURL_RESOLVE_ARGS=("--resolve" "${HOST}:443:${INGRESS_IP}")
  else
    RESOLVE_OPT="--connect-to ${HOST}:443:${INGRESS_IP}:443"
    CURL_RESOLVE_ARGS=("--connect-to" "${HOST}:443:${INGRESS_IP}:443")
  fi
fi

if [[ -n "${HUB_KUBECONFIG_SECRET}" ]]; then
  echo "🔐 Remote execution mode: running requests via oc run on hub cluster"

  echo "📦 Installing OpenShift CLI..."
  curl -sL https://mirror.openshift.com/pub/openshift-v4/clients/ocp/stable/openshift-client-linux.tar.gz -o /tmp/oc.tar.gz
  tar xzf /tmp/oc.tar.gz -C /tmp
  mv /tmp/oc /usr/local/bin/
  cp /usr/local/bin/oc /usr/local/bin/kubectl
  rm -f /tmp/oc.tar.gz

  echo "🔐 Extracting hub cluster kubeconfig from secret: ${HUB_KUBECONFIG_SECRET}..."
  HUB_KUBECONFIG="/tmp/hub-kubeconfig"
  if kubectl get secret "${HUB_KUBECONFIG_SECRET}" -o jsonpath='{.data.kubeconfig}' 2>/dev/null | base64 -d > "${HUB_KUBECONFIG}" 2>/dev/null && [[ -s "${HUB_KUBECONFIG}" ]]; then
    echo "✅ Kubeconfig extracted (key: kubeconfig)"
  elif kubectl get secret "${HUB_KUBECONFIG_SECRET}" -o jsonpath='{.data.config}' 2>/dev/null | base64 -d > "${HUB_KUBECONFIG}" 2>/dev/null && [[ -s "${HUB_KUBECONFIG}" ]]; then
    echo "✅ Kubeconfig extracted (key: config)"
  elif kubectl get secret "${HUB_KUBECONFIG_SECRET}" -o jsonpath='{.data.value}' 2>/dev/null | base64 -d > "${HUB_KUBECONFIG}" 2>/dev/null && [[ -s "${HUB_KUBECONFIG}" ]]; then
    echo "✅ Kubeconfig extracted (key: value)"
  else
    echo "❌ Failed to extract kubeconfig from secret '${HUB_KUBECONFIG_SECRET}'"
    exit 1
  fi
  chmod 600 "${HUB_KUBECONFIG}"
  export KUBECONFIG="${HUB_KUBECONFIG}"
fi

test_endpoint() {
  local endpoint_path="$1"
  echo ""
  echo "▶️ Testing endpoint: ${endpoint_path}"

  if [[ -n "${HUB_KUBECONFIG_SECRET}" ]]; then
    for attempt in $(seq 1 "${MAX_RETRIES}"); do
      local pod_name
      pod_name="curl-test-$(date +%s)-${RANDOM}-${attempt}"
      echo "======== Sending request to https://${HOST}${endpoint_path} via remote pod (attempt ${attempt}/${MAX_RETRIES}) ========"
      if result=$(oc run "${pod_name}" -n default --rm -i --restart=Never \
        --image=registry.access.redhat.com/ubi9/ubi \
        --image-pull-policy=IfNotPresent \
        -- curl --fail -k -s --show-error --connect-timeout 10 --max-time 30 --request GET \
        -H "Authorization: Basic ${AUTH_KEY}" \
        ${CURL_RESOLVE_ARGS[@]+"${CURL_RESOLVE_ARGS[@]}"} \
        "https://${HOST}${endpoint_path}" 2>&1); then
        echo "${result}"
        echo "✅ Endpoint succeeded: ${endpoint_path}"
        return 0
      fi
      echo "⚠️ Attempt ${attempt}/${MAX_RETRIES} failed for ${endpoint_path}:"
      echo "${result}"
      if [[ "${attempt}" -lt "${MAX_RETRIES}" ]]; then
        echo "⏳ Waiting ${RETRY_DELAY}s before retry..."
        sleep "${RETRY_DELAY}"
      fi
    done
    echo "❌ Endpoint failed after ${MAX_RETRIES} attempts: ${endpoint_path}"
    exit 1
  else
    local test_script="./edge-integration-cell/test_eic_endpoints.sh"
    local script_args=("--host" "${HOST}")
    if [[ "${PUBLIC_DNS}" == "true" ]]; then
      script_args+=("--public-dns")
    fi
    if [[ ! -f "${test_script}" ]]; then
      echo "❌ Test script not found at ${test_script}"
      exit 1
    fi
    chmod +x "${test_script}"

    for attempt in $(seq 1 "${MAX_RETRIES}"); do
      echo "======== Local request attempt ${attempt}/${MAX_RETRIES} for ${endpoint_path} ========"
      if "${test_script}" "${script_args[@]}" "${endpoint_path}"; then
        return 0
      fi
      if [[ "${attempt}" -lt "${MAX_RETRIES}" ]]; then
        echo "⏳ Waiting ${RETRY_DELAY}s before retry..."
        sleep "${RETRY_DELAY}"
      fi
    done
    echo "❌ Endpoint failed after ${MAX_RETRIES} attempts: ${endpoint_path}"
    exit 1
  fi
}

test_endpoint_expected_status() {
  local endpoint_path="$1"
  local expected_status="$2"
  echo ""
  echo "======== Testing https://${HOST}${endpoint_path} ========"
  echo "Expected HTTP status: ${expected_status}"

  if [[ -n "${HUB_KUBECONFIG_SECRET}" ]]; then
    for attempt in $(seq 1 "${MAX_RETRIES}"); do
      local pod_name
      pod_name="curl-test-$(date +%s)-${RANDOM}-${attempt}"
      echo "🚀 Running curl via remote pod ${pod_name} (attempt ${attempt}/${MAX_RETRIES})..."
      local oc_output
      oc_output=$(oc run "${pod_name}" -n default --rm -i --restart=Never \
        --image=registry.access.redhat.com/ubi9/ubi \
        --image-pull-policy=IfNotPresent \
        -- curl -k -s -o /dev/null -w "%{http_code}" \
        --connect-timeout 10 --max-time 30 \
        -H "Authorization: Basic ${AUTH_KEY}" \
        ${CURL_RESOLVE_ARGS[@]+"${CURL_RESOLVE_ARGS[@]}"} \
        "https://${HOST}${endpoint_path}" 2>&1) || true
      echo "📋 Remote pod finished"
      echo "📋 Raw output: ${oc_output}"

      local actual_status
      actual_status=$(echo "${oc_output}" | grep -xoE '[0-9]{3}' | tail -1 || true)
      if [[ -z "${actual_status}" ]]; then
        actual_status=$(echo "${oc_output}" | grep -oE '^[0-9]{3}' | tail -1 || true)
      fi
      echo "Actual HTTP status: ${actual_status:-<empty>}"
      if [[ "${actual_status}" == "${expected_status}" ]]; then
        echo "✅ Endpoint returned expected status ${expected_status}: ${endpoint_path}"
        return 0
      fi
      echo "⚠️ Attempt ${attempt}/${MAX_RETRIES} got '${actual_status:-<empty>}', expected ${expected_status}"
      if [[ "${attempt}" -lt "${MAX_RETRIES}" ]]; then
        echo "⏳ Waiting ${RETRY_DELAY}s before retry..."
        sleep "${RETRY_DELAY}"
      fi
    done
    echo "❌ Endpoint failed to return ${expected_status} after ${MAX_RETRIES} attempts: ${endpoint_path}"
    exit 1
  else
    local curl_opts=("-k" "-s" "-o" "/dev/null" "-w" "%{http_code}" "--connect-timeout" "10" "--max-time" "30")
    if [[ "${PUBLIC_DNS}" == "true" ]]; then
      echo "Resolution: Public DNS"
    else
      curl_opts+=("${CURL_RESOLVE_ARGS[@]}")
    fi

    for attempt in $(seq 1 "${MAX_RETRIES}"); do
      echo "🚀 Attempt ${attempt}/${MAX_RETRIES}..."
      local actual_status
      actual_status=$(curl "${curl_opts[@]}" \
        -H "Authorization: Basic ${AUTH_KEY}" \
        --url "https://${HOST}${endpoint_path}" || true)
      echo "Actual HTTP status: ${actual_status:-<empty>}"
      if [[ "${actual_status}" == "${expected_status}" ]]; then
        echo "✅ Endpoint returned expected status ${expected_status}: ${endpoint_path}"
        return 0
      fi
      echo "⚠️ Attempt ${attempt}/${MAX_RETRIES} got '${actual_status:-<empty>}', expected ${expected_status}"
      if [[ "${attempt}" -lt "${MAX_RETRIES}" ]]; then
        echo "⏳ Waiting ${RETRY_DELAY}s before retry..."
        sleep "${RETRY_DELAY}"
      fi
    done
    echo "❌ Endpoint failed to return ${expected_status} after ${MAX_RETRIES} attempts: ${endpoint_path}"
    exit 1
  fi
}

test_rate_limit() {
  local endpoint_path="$1"
  echo ""
  echo "▶️ Running rate limit test for endpoint: ${endpoint_path}"

  if [[ -n "${HUB_KUBECONFIG_SECRET}" ]]; then
    local pod_name
    pod_name="ratelimit-test-$(date +%s)-${RANDOM}"
    echo "--- Launching rate-limit test in remote pod ${pod_name} ---"

    oc run "${pod_name}" -n default --rm -i --restart=Never \
      --image=registry.access.redhat.com/ubi9/ubi-minimal \
      --image-pull-policy=IfNotPresent \
      -- bash -c "
        microdnf install -y curl > /dev/null 2>&1
        SUCCESS_SIGNAL=/tmp/rate-limit-success
        trap 'rm -f \${SUCCESS_SIGNAL}; kill \$(jobs -p) &>/dev/null' EXIT

        echo '--- Launching 30 parallel requests to race for a 429 status ---'
        for i in \$(seq 1 30); do
          (
            echo \"  -> Launching worker #\${i}...\"
            HTTP_STATUS=\$(curl --write-out '%{http_code}' --silent --output /dev/null --insecure --request GET \
              -H 'Authorization: Basic ${AUTH_KEY}' \
              ${RESOLVE_OPT} \
              --url 'https://${HOST}${endpoint_path}')
            echo \"  -> Worker #\${i} finished with status: \${HTTP_STATUS}\"
            if [[ \"\${HTTP_STATUS}\" -eq 429 ]]; then
              echo \"  -> ✅ Worker #\${i} got 429! Creating success signal.\"
              touch \${SUCCESS_SIGNAL}
            fi
          ) &
        done

        echo '--- Waiting for first 429 response or timeout... ---'
        SECONDS=0
        while true; do
          if [[ -f \${SUCCESS_SIGNAL} ]]; then
            echo '✅ SUCCESS: Rate limit was triggered correctly.'
            exit 0
          fi
          if (( SECONDS > 20 )); then
            echo '❌ FAILED: Timed out after 20 seconds. No 429 response was received.'
            exit 1
          fi
          sleep 0.5
        done
      "
  else
    local test_script="./edge-integration-cell/rate-limit-test.sh"
    local script_args=("--host" "${HOST}")
    if [[ "${PUBLIC_DNS}" == "true" ]]; then
      script_args+=("--public-dns")
    fi
    if [[ ! -f "${test_script}" ]]; then
      echo "❌ Test script not found at ${test_script}"
      exit 1
    fi
    chmod +x "${test_script}"
    "${test_script}" "${script_args[@]}" "${endpoint_path}"
  fi
}

if [[ "${TEST_HTTPBINIPFILTER}" == "true" ]]; then
  if [[ -n "${HTTPBINIPFILTER_EXPECTED_STATUS}" ]]; then
    test_endpoint_expected_status "/httpbinipfilter" "${HTTPBINIPFILTER_EXPECTED_STATUS}"
  else
    test_endpoint "/httpbinipfilter"
  fi
fi

test_endpoint "/http/test1"
test_endpoint "/http/testelster"

if [[ "${TEST_SLVREDIS}" == "true" ]]; then
  test_endpoint "/slvredis"
  test_rate_limit "/slvredis"
  if [[ "${COOLDOWN_SECONDS}" -gt 0 ]]; then
    echo "⏳ Cooling down for ${COOLDOWN_SECONDS}s to let rate limiter recover..."
    sleep "${COOLDOWN_SECONDS}"
    echo "✅ Cooldown complete."
  fi
fi

echo ""
echo "✅ Endpoint test suite completed successfully."
