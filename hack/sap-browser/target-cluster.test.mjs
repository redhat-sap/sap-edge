// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { SetupError } from './inputs.mjs';
import { createTargetClusterClient, parseTokenKubeconfig } from './target-cluster.mjs';

const FAKE_CA = Buffer.from('fake-ca-pem').toString('base64');
const FAKE_TOKEN = 'super-secret-sa-token';
const VALID_KUBECONFIG = `apiVersion: v1
kind: Config
clusters:
  - name: target
    cluster:
      server: https://api.example.test:6443
      certificate-authority-data: ${FAKE_CA}
users:
  - name: sa
    user:
      token: "${FAKE_TOKEN}"
`;

test('parseTokenKubeconfig parses server, CA data, and quoted token', () => {
  const parsed = parseTokenKubeconfig(VALID_KUBECONFIG);
  assert.equal(parsed.hostname, 'api.example.test');
  assert.equal(parsed.port, 6443);
  assert.equal(parsed.basePath, '');
  assert.equal(parsed.insecureSkipTlsVerify, false);
  assert.equal(parsed.token, FAKE_TOKEN);
  assert.equal(parsed.ca.toString('utf8'), 'fake-ca-pem');
});

test('parseTokenKubeconfig supports insecure-skip-tls-verify and rejects invalid configs without leaking token', () => {
  const insecure = parseTokenKubeconfig(`
server: https://api.example.test/k8s
insecure-skip-tls-verify: true
token: ${FAKE_TOKEN}
`);
  assert.equal(insecure.insecureSkipTlsVerify, true);
  assert.equal(insecure.basePath, '/k8s');
  assert.equal(insecure.ca, null);

  assert.throws(
    () => parseTokenKubeconfig(`server: http://api.example.test\ntoken: ${FAKE_TOKEN}`),
    (err) => err instanceof SetupError && !err.message.includes(FAKE_TOKEN),
  );
  assert.throws(
    () => parseTokenKubeconfig('server: https://api.example.test\n'),
    (err) => err instanceof SetupError && /bearer token/.test(err.message),
  );
});

test('createTargetClusterClient redacts transport errors and never leaks token', async () => {
  const client = createTargetClusterClient(VALID_KUBECONFIG, {
    transport: async () => {
      throw new Error(`Authorization: Bearer ${FAKE_TOKEN} failed`);
    },
  });
  await assert.rejects(
    () => client.listPods('edgelm'),
    (err) => err instanceof SetupError && !err.message.includes(FAKE_TOKEN),
  );
});

test('verifyPodsHealthy handles Ready, Succeeded, unhealthy, and CrashLoopBackOff', async () => {
  const pods = [
    { metadata: { name: 'lm-operator' }, status: { phase: 'Running', conditions: [{ type: 'Ready', status: 'True' }] } },
    { metadata: { name: 'init-job' }, status: { phase: 'Succeeded' } },
  ];
  const okClient = createTargetClusterClient(VALID_KUBECONFIG, {
    transport: async ({ path }) => {
      assert.equal(path, '/api/v1/namespaces/edgelm/pods');
      return { status: 200, json: { items: pods } };
    },
  });
  const summary = await okClient.verifyPodsHealthy('edgelm', { minPods: 2 });
  assert.equal(summary.ready, 1);
  assert.equal(summary.completed, 1);
  assert.equal(summary.unhealthy, 0);

  const crashClient = createTargetClusterClient(VALID_KUBECONFIG, {
    transport: async () => ({
      status: 200,
      json: {
        items: [
          ...pods,
          {
            metadata: { name: 'broken-pod' },
            status: {
              phase: 'Running',
              conditions: [{ type: 'Ready', status: 'False' }],
              containerStatuses: [{ state: { waiting: { reason: 'CrashLoopBackOff' } } }],
            },
          },
        ],
      },
    }),
  });
  await assert.rejects(
    () => crashClient.verifyPodsHealthy('edgelm'),
    (err) => err instanceof SetupError && /CrashLoopBackOff.*broken-pod/.test(err.message),
  );
});

test('verifyMonitoringPvcs validates both absent and Bound states', async () => {
  const fluentd = 'edge-logging-service-fluentd-aggregate-edge-logging-service-fluentd-aggregate-0';
  const prom = 'prometheus-edge-monitoring-service-pr-prometheus-db-prometheus-edge-monitoring-service-pr-prometheus-0';
  let items = [];
  const client = createTargetClusterClient(VALID_KUBECONFIG, {
    transport: async () => ({ status: 200, json: { items } }),
  });

  await client.verifyMonitoringPvcs('edgelm', { expectPresent: false });
  await assert.rejects(() => client.verifyMonitoringPvcs('edgelm', { expectPresent: true }), SetupError);

  items = [
    { metadata: { name: fluentd }, status: { phase: 'Bound' }, spec: { storageClassName: 'default' } },
    { metadata: { name: prom }, status: { phase: 'Pending' }, spec: { storageClassName: 'default' } },
  ];
  await assert.rejects(() => client.verifyMonitoringPvcs('edgelm', { expectPresent: false }), SetupError);
  await assert.rejects(() => client.verifyMonitoringPvcs('edgelm', { expectPresent: true }), /not Bound/);

  items[1].status.phase = 'Bound';
  const result = await client.verifyMonitoringPvcs('edgelm', { expectPresent: true });
  assert.equal(result.present, true);
  assert.equal(result.pvcs.length, 2);
});

test('verifyNamespaceLabelsAndAnnotations verifies all EdgeLM namespaces', async () => {
  const makeItems = (includeSecondAnnotation) => [
    {
      metadata: {
        name: 'edgelm',
        labels: { app: 'elm', 'edgelm.sap.com/product': 'edgelm', 'labels.example': 'true' },
        annotations: { 'annotation.kubernetes.io/example': 'true' },
      },
    },
    {
      metadata: {
        name: 'edgelm-app',
        labels: { 'edgelm.sap.com/product': 'app', 'labels.example': 'true' },
        annotations: includeSecondAnnotation ? { 'annotation.kubernetes.io/example': 'true' } : {},
      },
    },
    {
      metadata: { name: 'kube-system', labels: {}, annotations: {} },
    },
  ];
  let items = makeItems(true);
  const client = createTargetClusterClient(VALID_KUBECONFIG, {
    transport: async () => ({ status: 200, json: { items } }),
  });

  const matched = await client.verifyNamespaceLabelsAndAnnotations({
    mainNamespace: 'edgelm',
    labelKey: 'labels.example',
    labelValue: 'true',
    annotationKey: 'annotation.kubernetes.io/example',
    annotationValue: 'true',
  });
  assert.deepEqual(matched, ['edgelm', 'edgelm-app']);

  items = makeItems(false);
  await assert.rejects(
    () => client.verifyNamespaceLabelsAndAnnotations({
      mainNamespace: 'edgelm',
      labelKey: 'labels.example',
      labelValue: 'true',
      annotationKey: 'annotation.kubernetes.io/example',
      annotationValue: 'true',
    }),
    (err) => err instanceof SetupError && /edgelm-app \(annotation\)/.test(err.message),
  );
});
