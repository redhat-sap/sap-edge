#!/usr/bin/env bash
# SPDX-FileCopyrightText: 2026 SAP edge team
# SPDX-FileContributor: Manjun Jiao (@mjiao)
#
# SPDX-License-Identifier: Apache-2.0
# cspell:ignore OCPBUGS

set -euo pipefail

HOSTED_CLUSTER_NAME="${HOSTED_CLUSTER_NAME:?HOSTED_CLUSTER_NAME is required}"
HOSTED_CLUSTER_NAMESPACE="${HOSTED_CLUSTER_NAMESPACE:-clusters}"
HUB_KUBECONFIG_SECRET="${HUB_KUBECONFIG_SECRET:-}"
GATEWAY_NAMESPACE="${GATEWAY_NAMESPACE:?GATEWAY_NAMESPACE is required}"
HOST_PREFIX="${HOST_PREFIX:-eic}"
CONFIGMAP_NAME="${CONFIGMAP_NAME:?CONFIGMAP_NAME is required}"
ROUTE_CONFIGMAP_NAME="${ROUTE_CONFIGMAP_NAME:?ROUTE_CONFIGMAP_NAME is required}"
GUEST_SERVICE_NAME="${GUEST_SERVICE_NAME:-istio-ingressgateway}"
WORKSPACE_SOURCE="${WORKSPACE_SOURCE:-$PWD}"
MGMT_NS="${HOSTED_CLUSTER_NAMESPACE}-${HOSTED_CLUSTER_NAME}"

echo "=========================================="
echo "HCP Prepare Cell Endpoints"
echo "=========================================="
echo "Hosted Cluster: ${HOSTED_CLUSTER_NAME}"
echo "Namespace: ${HOSTED_CLUSTER_NAMESPACE}"
echo "Gateway Namespace: ${GATEWAY_NAMESPACE}"
echo "Host Prefix: ${HOST_PREFIX}"
echo "ConfigMap: ${CONFIGMAP_NAME}"
echo "Route ConfigMap: ${ROUTE_CONFIGMAP_NAME}"
echo "=========================================="

echo "📦 Installing required packages..."
dnf install -y jq > /dev/null 2>&1

echo "📦 Installing OpenShift CLI..."
curl -sL https://mirror.openshift.com/pub/openshift-v4/clients/ocp/stable/openshift-client-linux.tar.gz -o /tmp/oc.tar.gz
tar xzf /tmp/oc.tar.gz -C /tmp
mv /tmp/oc /usr/local/bin/
cp /usr/local/bin/oc /usr/local/bin/kubectl
rm -f /tmp/oc.tar.gz
oc version --client

HUB_KUBECONFIG=""
if [[ -n "${HUB_KUBECONFIG_SECRET}" ]]; then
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
  echo "✅ Using hub kubeconfig for cluster operations"
  oc whoami
else
  echo "ℹ️  No hub kubeconfig secret provided, using in-cluster service account"
fi

echo "🔐 Extracting kubeconfig for hosted cluster..."
KUBECONFIG_SECRET="${HOSTED_CLUSTER_NAME}-admin-kubeconfig"
if ! oc get secret "${KUBECONFIG_SECRET}" -n "${HOSTED_CLUSTER_NAMESPACE}" > /dev/null 2>&1; then
  echo "❌ Kubeconfig secret '${KUBECONFIG_SECRET}' not found in namespace '${HOSTED_CLUSTER_NAMESPACE}'"
  exit 1
fi
HOSTED_KUBECONFIG="/tmp/hosted-kubeconfig"
oc get secret "${KUBECONFIG_SECRET}" -n "${HOSTED_CLUSTER_NAMESPACE}" \
  -o jsonpath='{.data.kubeconfig}' | base64 -d > "${HOSTED_KUBECONFIG}"
chmod 600 "${HOSTED_KUBECONFIG}"
echo "✅ Hosted cluster kubeconfig extracted"

# Use hosted cluster kubeconfig for Phase 1
export KUBECONFIG="${HOSTED_KUBECONFIG}"
if [[ -f "${WORKSPACE_SOURCE}/.kubeconfig-rewrite.sh" ]]; then
  # shellcheck source=/dev/null
  source "${WORKSPACE_SOURCE}/.kubeconfig-rewrite.sh" "${HOSTED_KUBECONFIG}"
fi

echo ""
echo "=== Phase 1: Validate cluster and create endpoint test ConfigMap ==="
echo "🔍 Verifying access to hosted cluster..."
oc get nodes
oc get clusterversion || echo "ClusterVersion not available yet"

echo "📋 Getting ingress domain..."
INGRESS_DOMAIN=""
if oc get ingresscontroller default -n openshift-ingress-operator -o json &>/dev/null; then
  INGRESS_DOMAIN=$(oc get ingresscontroller default -n openshift-ingress-operator \
    -o jsonpath='{.status.domain}' 2>/dev/null || echo "")
  echo "Ingress Domain: ${INGRESS_DOMAIN}"
fi
if [[ -z "${INGRESS_DOMAIN}" ]]; then
  INGRESS_DOMAIN=$(oc get dns cluster -o jsonpath='{.spec.baseDomain}' 2>/dev/null || echo "")
  if [[ -n "${INGRESS_DOMAIN}" ]]; then
    INGRESS_DOMAIN="apps.${INGRESS_DOMAIN}"
  fi
  echo "Ingress Domain (from DNS): ${INGRESS_DOMAIN}"
fi

echo ""
echo "📋 Getting LoadBalancer IP from ${GUEST_SERVICE_NAME} in ${GATEWAY_NAMESPACE}..."
if ! oc get svc "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" &>/dev/null; then
  echo "❌ ${GUEST_SERVICE_NAME} not found in namespace ${GATEWAY_NAMESPACE}"
  exit 1
fi
INGRESS_IP=$(oc get svc "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" \
  -o jsonpath='{.status.loadBalancer.ingress[0].ip}' 2>/dev/null || echo "")
if [[ -z "${INGRESS_IP}" ]]; then
  INGRESS_IP=$(oc get svc "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" \
    -o jsonpath='{.status.loadBalancer.ingress[0].hostname}' 2>/dev/null || echo "")
fi
if [[ -z "${INGRESS_IP}" ]]; then
  echo "⚠️ WARNING: Could not get LoadBalancer IP from ${GUEST_SERVICE_NAME}"
  oc get svc --all-namespaces | grep -i istio || echo "No istio services found"
else
  echo "✅ LoadBalancer IP: ${INGRESS_IP}"
fi

EIC_HOST=""
if [[ -n "${INGRESS_DOMAIN}" ]]; then
  EIC_HOST="${HOST_PREFIX}.${INGRESS_DOMAIN}"
fi
echo "  EIC Host: ${EIC_HOST:-'Not configured'}"

echo ""
echo "🔧 Checking ${GUEST_SERVICE_NAME} HorizontalPodAutoscaler..."
NODE_COUNT=$(oc get nodes --no-headers 2>/dev/null | wc -l | tr -d ' ')
echo "   Managed cluster node count: ${NODE_COUNT}"
if oc get hpa "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" &>/dev/null; then
  CURRENT_MIN=$(oc get hpa "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" -o jsonpath='{.spec.minReplicas}')
  CURRENT_MAX=$(oc get hpa "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" -o jsonpath='{.spec.maxReplicas}')
  echo "   Current minReplicas: ${CURRENT_MIN}, maxReplicas: ${CURRENT_MAX}"
  PATCH_NEEDED="false"
  PATCH_JSON='{"spec":{'
  if [[ "${CURRENT_MIN}" -ne "${NODE_COUNT}" ]]; then
    PATCH_JSON="${PATCH_JSON}\"minReplicas\":${NODE_COUNT}"
    PATCH_NEEDED="true"
  fi
  if [[ "${CURRENT_MAX}" -lt "${NODE_COUNT}" ]]; then
    if [[ "${PATCH_NEEDED}" == "true" ]]; then
      PATCH_JSON="${PATCH_JSON},"
    fi
    PATCH_JSON="${PATCH_JSON}\"maxReplicas\":${NODE_COUNT}"
    PATCH_NEEDED="true"
  fi
  PATCH_JSON="${PATCH_JSON}}}"
  if [[ "${PATCH_NEEDED}" == "true" ]]; then
    oc patch hpa "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}" --type=merge -p "${PATCH_JSON}"
    echo "✅ Patched HPA: minReplicas=${NODE_COUNT}, maxReplicas=$(( CURRENT_MAX > NODE_COUNT ? CURRENT_MAX : NODE_COUNT ))"
  else
    echo "✅ HPA already configured correctly (minReplicas=${CURRENT_MIN}, maxReplicas=${CURRENT_MAX})"
  fi
  oc get hpa "${GUEST_SERVICE_NAME}" -n "${GATEWAY_NAMESPACE}"
else
  echo "   ℹ️ No ${GUEST_SERVICE_NAME} HPA found in ${GATEWAY_NAMESPACE}"
fi

# Switch to hub cluster (or in-cluster SA) for LB service policy patch
if [[ -n "${HUB_KUBECONFIG}" ]]; then
  export KUBECONFIG="${HUB_KUBECONFIG}"
else
  unset KUBECONFIG
fi

if [[ -n "${INGRESS_IP}" ]]; then
  echo ""
  echo "🔧 Patching hub-side LoadBalancer service externalTrafficPolicy..."
  LB_SVC_NAME=$(oc get svc -n "${MGMT_NS}" -o json | \
    jq -r --arg ip "${INGRESS_IP}" \
    '.items[] | select(.status.loadBalancer.ingress[]?.ip == $ip) | .metadata.name' | head -1)
  if [[ -n "${LB_SVC_NAME}" ]]; then
    CURRENT_POLICY=$(oc get svc "${LB_SVC_NAME}" -n "${MGMT_NS}" -o jsonpath='{.spec.externalTrafficPolicy}')
    if [[ "${CURRENT_POLICY}" != "Cluster" ]]; then
      oc patch svc "${LB_SVC_NAME}" -n "${MGMT_NS}" \
        --type=merge -p '{"spec":{"externalTrafficPolicy":"Cluster"}}'
      echo "✅ Patched externalTrafficPolicy to Cluster on ${LB_SVC_NAME}"
    else
      echo "✅ externalTrafficPolicy already set to Cluster on ${LB_SVC_NAME}"
    fi
  else
    echo "⚠️ Could not find LB service with IP ${INGRESS_IP} in namespace ${MGMT_NS}"
  fi
fi

# Create endpoint test ConfigMap on the pipeline cluster
unset KUBECONFIG
echo ""
echo "📝 Creating ConfigMap '${CONFIGMAP_NAME}' for endpoint tests..."
oc delete configmap "${CONFIGMAP_NAME}" --ignore-not-found=true
oc create configmap "${CONFIGMAP_NAME}" \
  --from-literal=host="${EIC_HOST:-eic.apps.${HOSTED_CLUSTER_NAME}.local}" \
  --from-literal=ingressIP="${INGRESS_IP:-127.0.0.1}"
oc get configmap "${CONFIGMAP_NAME}" -o yaml

fix_endpointslice() {
  echo ""
  echo "=== Phase 2: Fix EndpointSlice (OCPBUGS-95615 / OCP 4.21) ==="
  if [[ -n "${HUB_KUBECONFIG}" ]]; then
    export KUBECONFIG="${HUB_KUBECONFIG}"
  else
    unset KUBECONFIG
  fi

  local selector="cluster.x-k8s.io/tenant-service-name=${GUEST_SERVICE_NAME},cluster.x-k8s.io/tenant-service-namespace=${GATEWAY_NAMESPACE}"
  local mgmt_svc_name
  mgmt_svc_name=$(oc get svc -n "${MGMT_NS}" -l "${selector}" \
    -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)

  if [[ -z "${mgmt_svc_name}" ]]; then
    echo "⚠️ No management service in ${MGMT_NS} matches '${selector}'."
    local candidates
    candidates=$(oc get svc -n "${MGMT_NS}" \
      -l "cluster.x-k8s.io/tenant-service-name=${GUEST_SERVICE_NAME}" -o json 2>/dev/null \
      | jq -r '.items[] | "     \(.metadata.name): " + ([(.metadata.labels // {}) | to_entries[]
          | select(.key | startswith("cluster.x-k8s.io/tenant-service-")) | "\(.key)=\(.value)"] | join(" "))' \
      2>/dev/null || true)
    if [[ -n "${candidates}" ]]; then
      echo "${candidates}"
      echo "   If none of them carries cluster.x-k8s.io/tenant-service-namespace=${GATEWAY_NAMESPACE},"
      echo "   the namespace label assumption of this task does not hold for this cluster."
    else
      echo "     (none: the guest service may not be deployed yet)"
    fi
    echo "⚠️ WORKAROUND NOT APPLIED for gateway ${GATEWAY_NAMESPACE}/${GUEST_SERVICE_NAME}"
    return 0
  fi
  echo "   Found management service: ${mgmt_svc_name}"

  local slice_count
  slice_count=$(oc get endpointslice -n "${MGMT_NS}" \
    -l "kubernetes.io/service-name=${mgmt_svc_name}" \
    -o json | jq '.items | length')

  if [[ "${slice_count}" -gt 0 ]]; then
    echo "   Found ${slice_count} EndpointSlice(s). Checking for dual-IP endpoints..."
    local patched_any=false
    for slice_name in $(oc get endpointslice -n "${MGMT_NS}" \
        -l "kubernetes.io/service-name=${mgmt_svc_name}" \
        -o jsonpath='{.items[*].metadata.name}'); do
      local slice_json max_addresses clean
      slice_json=$(oc get endpointslice "${slice_name}" -n "${MGMT_NS}" -o json)
      max_addresses=$(echo "${slice_json}" | jq '[.endpoints[].addresses | length] | max // 0')
      if [[ "${max_addresses}" -gt 1 ]]; then
        patched_any=true
        echo "   ⚠️  ${slice_name}: ${max_addresses} IPs/endpoint — patching to keep addresses[0] only..."
        clean=$(echo "${slice_json}" | jq '[.endpoints[] | .addresses = [.addresses[0]]]')
        oc patch endpointslice "${slice_name}" -n "${MGMT_NS}" \
          --type=merge -p "{\"endpoints\": ${clean}}"
        echo "   ✅ Patched ${slice_name}"
      else
        echo "   ✅ ${slice_name}: already single-IP per endpoint"
      fi
    done
    if [[ "${patched_any}" == "true" ]]; then
      echo "⚠️  Note: control-plane-operator owns these slices and will reconcile them back on the next Machine event."
    else
      echo "✅ All EndpointSlices already clean. No action needed."
    fi
    return 0
  fi

  echo "🚨 Bug detected: No EndpointSlices found for ${mgmt_svc_name}. Applying manual fix..."
  local target_port
  target_port=$(oc get svc "${mgmt_svc_name}" -n "${MGMT_NS}" \
    -o jsonpath='{.spec.ports[?(@.name=="https")].targetPort}')
  if [[ -z "${target_port}" ]]; then
    target_port=$(oc get svc "${mgmt_svc_name}" -n "${MGMT_NS}" \
      -o jsonpath='{.spec.ports[0].targetPort}')
  fi
  local endpoints_json
  endpoints_json=$(oc get vmi -n "${MGMT_NS}" -o json | jq -c '
    [ .items[] | {
        addresses: [.status.interfaces[0].ipAddress],
        conditions: { ready: true },
        nodeName: .status.nodeName
      }
    ]')
  cat <<EOSLICE | oc apply -f -
apiVersion: discovery.k8s.io/v1
kind: EndpointSlice
metadata:
  name: ${mgmt_svc_name}-automation-fix
  namespace: ${MGMT_NS}
  labels:
    kubernetes.io/service-name: ${mgmt_svc_name}
addressType: IPv4
ports:
  - name: https
    port: ${target_port}
    protocol: TCP
endpoints: ${endpoints_json}
EOSLICE
  echo "✅ Successfully applied manual EndpointSlice fix"
}

fix_endpointslice

echo ""
echo "=== Phase 3: Create passthrough Route and Route ConfigMap ==="
export KUBECONFIG="${HOSTED_KUBECONFIG}"
if [[ -z "${INGRESS_DOMAIN}" ]]; then
  echo "❌ Could not determine ingress domain"
  exit 1
fi
ROUTE_HOST="${HOST_PREFIX}.${INGRESS_DOMAIN}"
echo "✅ Route hostname: ${ROUTE_HOST}"

cat <<END_ROUTE | oc apply -f -
apiVersion: route.openshift.io/v1
kind: Route
metadata:
  name: eic-https-route
  namespace: ${GATEWAY_NAMESPACE}
  labels:
    app: istio-ingressgateway
spec:
  host: ${ROUTE_HOST}
  to:
    kind: Service
    name: istio-ingressgateway
    weight: 100
  port:
    targetPort: https
  tls:
    termination: passthrough
    insecureEdgeTerminationPolicy: None
  wildcardPolicy: None
END_ROUTE
oc get route eic-https-route -n "${GATEWAY_NAMESPACE}"

unset KUBECONFIG
cat <<END_CONFIGMAP | oc apply -f -
apiVersion: v1
kind: ConfigMap
metadata:
  name: ${ROUTE_CONFIGMAP_NAME}
  labels:
    app.kubernetes.io/part-of: sap-edge-validation
    sap-edge/cluster-name: ${HOSTED_CLUSTER_NAME}
data:
  host: "${ROUTE_HOST}"
  ingressIP: ""
END_CONFIGMAP

echo ""
echo "✅ Cell endpoint preparation completed for ${GATEWAY_NAMESPACE} (${ROUTE_HOST})"
