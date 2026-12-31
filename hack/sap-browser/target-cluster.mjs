// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { request } from 'node:https';
import { SetupError } from './inputs.mjs';

const VALID_K8S_NAME = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const MONITORING_PVC_PREFIXES = [
  'edge-logging-service-fluentd-aggregate-',
  'prometheus-edge-monitoring-service-pr-prometheus-',
];

function unquoteYamlValue(raw) {
  const value = String(raw ?? '').trim();
  if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
    return value.slice(1, -1);
  }
  return value;
}

/**
 * Parse a ServiceAccount-token kubeconfig YAML string without external YAML dependencies.
 * Never includes token or certificate values in thrown error messages.
 */
export function parseTokenKubeconfig(yamlText) {
  if (typeof yamlText !== 'string' || !yamlText.trim()) {
    throw new SetupError('Target cluster kubeconfig is empty.');
  }

  let server = null;
  let caData = null;
  let insecureSkipTlsVerify = false;
  let token = null;

  for (const rawLine of yamlText.split(/\r?\n/)) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    let match;
    if ((match = trimmed.match(/^server:\s*(.+)$/))) {
      server = unquoteYamlValue(match[1]);
    } else if ((match = trimmed.match(/^certificate-authority-data:\s*(.+)$/))) {
      caData = unquoteYamlValue(match[1]);
    } else if ((match = trimmed.match(/^insecure-skip-tls-verify:\s*(true|false)$/i))) {
      insecureSkipTlsVerify = match[1].toLowerCase() === 'true';
    } else if ((match = trimmed.match(/^token:\s*(.+)$/))) {
      token = unquoteYamlValue(match[1]);
    }
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(server ?? '');
  } catch {
    throw new SetupError('Target cluster kubeconfig has no valid API server URL.');
  }
  if (parsedUrl.protocol !== 'https:' || parsedUrl.username || parsedUrl.password) {
    throw new SetupError('Target cluster kubeconfig API server must be an HTTPS URL without credentials.');
  }
  if (!token) {
    throw new SetupError('Target cluster kubeconfig has no bearer token.');
  }

  let ca = null;
  if (caData) {
    ca = Buffer.from(caData, 'base64');
    if (ca.length === 0) {
      throw new SetupError('Target cluster kubeconfig has invalid certificate-authority-data.');
    }
  }

  return {
    server: parsedUrl.href.replace(/\/$/, ''),
    hostname: parsedUrl.hostname,
    port: parsedUrl.port ? Number(parsedUrl.port) : 443,
    basePath: parsedUrl.pathname === '/' ? '' : parsedUrl.pathname.replace(/\/$/, ''),
    ca,
    insecureSkipTlsVerify,
    token,
  };
}

function defaultHttpsTransport({ hostname, port, path, ca, insecureSkipTlsVerify, token }) {
  return new Promise((resolve, reject) => {
    const req = request({
      hostname,
      port,
      path,
      method: 'GET',
      ca: ca ?? undefined,
      rejectUnauthorized: !insecureSkipTlsVerify,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: 'application/json',
      },
    }, (response) => {
      let size = 0;
      const chunks = [];
      response.on('error', reject);
      response.on('data', (chunk) => {
        size += chunk.length;
        if (size > 8 * 1024 * 1024) {
          req.destroy(new Error('Response too large'));
        } else {
          chunks.push(chunk);
        }
      });
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json;
        try {
          json = text ? JSON.parse(text) : {};
        } catch {
          reject(new Error('Invalid JSON response'));
          return;
        }
        resolve({ status: response.statusCode, json });
      });
    });
    const deadline = setTimeout(() => req.destroy(new Error('Request timed out')), 35000);
    req.on('close', () => clearTimeout(deadline));
    req.on('error', reject);
    req.end();
  });
}

function hasCrashLoop(pod) {
  const statuses = [
    ...(pod?.status?.initContainerStatuses ?? []),
    ...(pod?.status?.containerStatuses ?? []),
  ];
  return statuses.some((entry) => entry?.state?.waiting?.reason === 'CrashLoopBackOff');
}

function summarizePods(items) {
  let ready = 0;
  let completed = 0;
  let unhealthy = 0;
  const crashLooping = [];
  const pods = [];

  for (const pod of items ?? []) {
    const name = pod?.metadata?.name ?? '';
    const phase = pod?.status?.phase ?? '';
    const deleting = Boolean(pod?.metadata?.deletionTimestamp);
    const readyCondition = (pod?.status?.conditions ?? []).find((c) => c.type === 'Ready')?.status;
    const isCrashLoop = hasCrashLoop(pod);
    if (isCrashLoop) crashLooping.push(name);

    let healthy = false;
    if (!deleting && !isCrashLoop) {
      if (phase === 'Running' && readyCondition === 'True') {
        ready += 1;
        healthy = true;
      } else if (phase === 'Succeeded') {
        completed += 1;
        healthy = true;
      } else {
        unhealthy += 1;
      }
    } else {
      unhealthy += 1;
    }

    pods.push({ name, phase, ready: readyCondition === 'True', deleting, crashLoop: isCrashLoop, healthy });
  }

  return { ready, completed, unhealthy, crashLooping, total: pods.length, pods };
}

/**
 * Create a lightweight read-only Kubernetes API client for verifying pods, PVCs,
 * and namespaces on a target OpenShift cluster using a SA-token kubeconfig.
 */
export function createTargetClusterClient(kubeconfigText, { transport = defaultHttpsTransport } = {}) {
  const config = parseTokenKubeconfig(kubeconfigText);

  async function getJson(apiPath) {
    try {
      const response = await transport({
        ...config,
        path: `${config.basePath}${apiPath}`,
      });
      if (response.status !== 200) {
        throw new Error(`HTTP ${response.status}`);
      }
      return response.json;
    } catch {
      // Never propagate raw errors, headers, tokens, or TLS blobs.
      throw new SetupError(`Cannot query target cluster resource ${apiPath}.`);
    }
  }

  function validateNamespace(namespace) {
    if (!VALID_K8S_NAME.test(namespace ?? '')) {
      throw new SetupError('Invalid target cluster namespace name.');
    }
  }

  async function listPods(namespace) {
    validateNamespace(namespace);
    const data = await getJson(`/api/v1/namespaces/${namespace}/pods`);
    return summarizePods(data?.items ?? []);
  }

  async function listPvcs(namespace) {
    validateNamespace(namespace);
    const data = await getJson(`/api/v1/namespaces/${namespace}/persistentvolumeclaims`);
    return (data?.items ?? []).map((item) => ({
      name: item?.metadata?.name ?? '',
      phase: item?.status?.phase ?? '',
      storageClass: item?.spec?.storageClassName ?? '',
    }));
  }

  async function listNamespaces() {
    const data = await getJson('/api/v1/namespaces');
    return (data?.items ?? []).map((item) => ({
      name: item?.metadata?.name ?? '',
      labels: item?.metadata?.labels ?? {},
      annotations: item?.metadata?.annotations ?? {},
    }));
  }

  async function verifyPodsHealthy(namespace, { minPods = 1 } = {}) {
    const summary = await listPods(namespace);
    if (summary.crashLooping.length > 0) {
      throw new SetupError(`CrashLoopBackOff pods in ${namespace}: ${summary.crashLooping.join(', ')}.`);
    }
    if (summary.ready === 0 || summary.unhealthy > 0 || summary.ready + summary.completed < minPods) {
      throw new SetupError(
        `Pods unhealthy in ${namespace}: ready=${summary.ready} completed=${summary.completed} unhealthy=${summary.unhealthy} minimum=${minPods}.`,
      );
    }
    return summary;
  }

  async function verifyMonitoringPvcs(namespace, { expectPresent }) {
    const pvcs = await listPvcs(namespace);
    const matches = MONITORING_PVC_PREFIXES.map((prefix) => pvcs.filter((pvc) => pvc.name.startsWith(prefix)));

    if (!expectPresent) {
      const remaining = matches.flat().map((pvc) => pvc.name);
      if (remaining.length > 0) {
        throw new SetupError(`Monitoring/logging PVCs still present in ${namespace}: ${remaining.join(', ')}.`);
      }
      return { present: false, pvcs: [] };
    }

    const found = [];
    for (let i = 0; i < MONITORING_PVC_PREFIXES.length; i += 1) {
      const prefix = MONITORING_PVC_PREFIXES[i];
      const candidates = matches[i];
      if (candidates.length === 0) {
        throw new SetupError(`Missing monitoring/logging PVC starting with ${prefix} in ${namespace}.`);
      }
      const bound = candidates.find((pvc) => pvc.phase === 'Bound');
      if (!bound) {
        throw new SetupError(`Monitoring/logging PVC ${candidates[0].name} in ${namespace} is not Bound (phase: ${candidates[0].phase || 'unknown'}).`);
      }
      found.push(bound);
    }
    return { present: true, pvcs: found };
  }

  async function verifyNamespaceLabelsAndAnnotations({
    mainNamespace = 'edgelm',
    labelKey,
    labelValue,
    annotationKey,
    annotationValue,
  }) {
    validateNamespace(mainNamespace);
    if (!labelKey || !annotationKey) {
      throw new SetupError('Both labelKey and annotationKey are required for namespace verification.');
    }
    const namespaces = await listNamespaces();
    const elmNamespaces = namespaces.filter((ns) => (
      ns.name === mainNamespace
      || Boolean(ns.labels?.['edgelm.sap.com/product'])
      || ns.labels?.app === 'elm'
    ));
    if (elmNamespaces.length === 0) {
      throw new SetupError(`No EdgeLM namespaces found on the target cluster (expected ${mainNamespace}).`);
    }

    const missing = [];
    for (const ns of elmNamespaces) {
      const labelOk = ns.labels?.[labelKey] === labelValue;
      const annotationOk = ns.annotations?.[annotationKey] === annotationValue;
      if (!labelOk || !annotationOk) {
        missing.push(`${ns.name} (${[!labelOk && 'label', !annotationOk && 'annotation'].filter(Boolean).join('+')})`);
      }
    }
    if (missing.length > 0) {
      throw new SetupError(`Missing expected label/annotation on EdgeLM namespace(s): ${missing.join(', ')}.`);
    }
    return elmNamespaces.map((ns) => ns.name);
  }

  return {
    listPods,
    listPvcs,
    listNamespaces,
    verifyPodsHealthy,
    verifyMonitoringPvcs,
    verifyNamespaceLabelsAndAnnotations,
  };
}
