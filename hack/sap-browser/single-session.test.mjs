// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-FileContributor: Manjun Jiao (@mjiao)
// SPDX-License-Identifier: Apache-2.0
// cspell:words domcontentloaded

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { chromiumLaunchOptions, main } from './hcp-pipeline.mjs';
import { SetupError } from './inputs.mjs';
import { finishSession } from './session.mjs';

const ELM = 'https://elm.example.com/';
const ROUTE_URL = 'https://sapb-hcp-c1-sap-edge-ci.apps.example.com/vnc.html?autoconnect=1&resize=remote&path=websockify';

async function folderTest(work) {
  const directory = await mkdtemp(join(tmpdir(), 'single-session-test-'));
  try { await work(directory); } finally { await rm(directory, { recursive: true, force: true }); }
}

const base64 = (value) => Buffer.from(value).toString('base64');

function secret(data) {
  return { data: Object.fromEntries(Object.entries(data).map(([key, value]) => [key, base64(value)])) };
}

function environment(directory, overrides = {}) {
  return {
    SAP_BROWSER_MODE: 'auto',
    SAP_BROWSER_PHASE: 'run',
    SAP_ELM_URL: ELM,
    PIPELINE_NAMESPACE: 'sap-edge-ci',
    PIPELINE_RUN: 'hcp-run-1',
    PIPELINE_RUN_UID: 'run-uid-1',
    HOSTED_CLUSTER_NAME: 'hcp-c1',
    POD_NAME: 'hcp-run-1-sap-browser-session-pod',
    POD_UID: 'pod-uid-1',
    TASKRUN_NAME: 'hcp-run-1-sap-browser-session',
    RUNNER_SERVICE_ACCOUNT: 'hcp-sap-browser-runner',
    POD_SERVICE_ACCOUNT: 'hcp-sap-browser-runner',
    S3_PREFIX: 'restricted-resources/hcp-c1/',
    CELL_COUNT: '',
    DATASTORE_TYPE: 'redis',
    HIGH_AVAILABILITY: 'false',
    DEPLOYMENT_NAME_PREFIX: 'pr-7',
    SAP_EIC_SOLUTION: 'Edge Integration Cell (dev)',
    SAP_EIC_KEY_ALIAS: 'slv-ic',
    SAP_EIC_INSTALL_VERSION: '',
    SAP_EIC_UPGRADE_VERSION: '',
    REGISTRY_SECRET: 'eli-quay-robot',
    PROXY_CONFIGURED: 'false',
    SKIP_TEARDOWN: 'false',
    BUCKET_HOST: 's3.openshift-storage.svc',
    BUCKET_PORT: '443',
    BUCKET_NAME: 'hcp-bucket-1',
    AWS_ACCESS_KEY_ID: 'access-key-id',
    AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
    CLUSTER_EDGE_NODE_ID: '',
    HUB_KUBECONFIG_SECRET_NAME: '',
    SAP_BROWSER_SESSION_MINUTES: '',
    SAP_BROWSER_KEEP_ALIVE_MINUTES: '10',
    SAP_BROWSER_SESSION_DIR: directory,
    SAP_BROWSER_RESULT_PATH: join(directory, 'outcome'),
    SAP_BROWSER_DEPLOY_OUTCOME_PATH: join(directory, 'deploy-outcome'),
    SAP_BROWSER_UPGRADE_OUTCOME_PATH: join(directory, 'upgrade-outcome'),
    SAP_BROWSER_TEARDOWN_OUTCOME_PATH: join(directory, 'teardown-outcome'),
    ...overrides,
  };
}

function memoryS3() {
  const objects = new Map();
  return {
    objects,
    async put(file, key) { objects.set(key, await readFile(file, 'utf8')); },
    async get(key, file) {
      if (!objects.has(key)) throw new SetupError('Missing object');
      await writeFile(file, objects.get(key));
    },
    async list(prefix) {
      return [...objects.keys()].filter((key) => key.startsWith(prefix)).map((key) => ({ key }));
    },
  };
}

function createFakeCluster(gates = {}) {
  const resources = new Map([
    ['pipelinerun/hcp-run-1', {
      metadata: { uid: 'run-uid-1' },
      spec: {
        pipelineRef: { name: 'hcp-ossm3-single-eic-validation-pipeline' },
        params: [{ name: 'hostedClusterName', value: 'hcp-c1' }],
      },
      status: { childReferences: [] },
    }],
    ['secret/eli-quay-robot', secret({
      registry: 'quay.apps.eli.example.com', username: 'robot', password: 'robot-secret-value', 'ca.crt': 'registry-ca-pem',
    })],
    ['secret/edgelm-kubeconfig-generated-hcp-c1', secret({ kubeconfig: 'restricted-kubeconfig' })],
    ['secret/eic-credentials-hcp-hcp-c1', secret({
      'postgres-host': 'edgedb-primary.svc', 'postgres-port': '5432', 'postgres-dbname': 'edgedb',
      'postgres-user': 'edgedb', 'postgres-password': 'pg-secret-value', 'postgres-tls-root-cert': 'pg-ca',
      'redis-address': 'redb.svc:6379', 'redis-password': 'redis-secret-value',
      'redis-server-name': 'rec.svc', 'redis-tls-cert': 'redis-ca', 'ingress-domain': 'apps.example.com',
    })],
  ]);

  const setGate = (gateName, status) => {
    const run = resources.get('pipelinerun/hcp-run-1');
    const crName = `cr-${gateName}`;
    if (!run.status.childReferences.some((c) => c.pipelineTaskName === gateName)) {
      run.status.childReferences.push({ name: crName, kind: 'CustomRun', pipelineTaskName: gateName });
    }
    resources.set(`customrun/${crName}`, {
      metadata: { ownerReferences: [{ uid: 'run-uid-1' }] },
      status: status ? { conditions: [{ type: 'Succeeded', status }] } : { conditions: [{ type: 'Succeeded', status: 'Unknown', reason: 'Pending' }] },
    });
  };
  for (const [name, status] of Object.entries(gates)) setGate(name, status);

  return {
    resources,
    setGate,
    async get(kind, name) {
      const val = resources.get(`${kind}/${name}`);
      if (!val) throw new SetupError(`Cannot read ${kind}/${name}.`);
      return structuredClone(val);
    },
  };
}

function harness({ cluster = createFakeCluster(), flows = {}, deps = {}, pages = [] } = {}) {
  const calls = [];
  const logs = [];
  const s3 = memoryS3();
  const browser = new EventEmitter();
  browser.closed = false;
  browser.disconnect = () => {
    if (browser.closed) return;
    browser.closed = true;
    browser.emit('disconnected');
  };
  browser.close = async () => { calls.push('browser.close'); browser.disconnect(); };

  let pageCounter = 0;
  const makePage = (label) => ({
    label,
    async goto(url) { calls.push(['goto', label, url]); },
    async bringToFront() { calls.push(['bringToFront', label]); },
    async waitForURL(predicate) {
      calls.push(['waitForURL', label]);
      if (!predicate(new URL(ELM))) throw new Error('unexpected origin');
    },
    getByRole(role, options) {
      return { waitFor: async () => { calls.push(['heading', label, role, options.name]); } };
    },
    url() { return ELM; },
    async pause() { calls.push(['pause', label]); },
    ...(pages[pageCounter] || {}),
  });

  browser.newContext = async () => ({
    setDefaultTimeout() {},
    async newPage() {
      const label = pageCounter === 0 ? 'main' : `tab-${pageCounter}`;
      const p = makePage(label);
      pageCounter++;
      calls.push(['newPage', label]);
      return p;
    },
  });

  return {
    calls, logs, s3, browser, cluster,
    deps: {
      client: {
        get: (kind, name) => cluster.get(kind, name),
        async create() { throw new Error('unexpected create'); },
        async patch() { throw new Error('unexpected patch'); },
        async remove() { throw new Error('unexpected remove'); },
      },
      async openRoute(client, options) {
        calls.push(['openRoute', options.name]);
        return { url: ROUTE_URL, close: async () => { calls.push('route.close'); } };
      },
      async launchBrowser() { calls.push('launchBrowser'); return browser; },
      s3Factory() { return s3; },
      async waitForPipelineTask(read, options) { calls.push(['waitForPipelineTask', options.pipelineTaskName]); },
      flows: {
        async deploy(ctx) {
          await ctx.loadCells();
          calls.push('flow:deploy');
          return 'deployed';
        },
        async upgrade(ctx) {
          calls.push(['flow:upgrade', ctx.version]);
          return 'upgraded';
        },
        async teardown() {
          calls.push('flow:teardown');
          return 'edge-node-deleted';
        },
        ...flows,
      },
      steps: { name: 'fake-steps' },
      contextPassword: () => 'context-pw',
      log: (line) => logs.push(String(line)),
      logError: (line) => logs.push(String(line)),
      pollMs: 5,
      finishInterval: 5,
      ...deps,
    },
  };
}

async function waitForState(directory, expected) {
  for (let i = 0; i < 400; i++) {
    try {
      const status = JSON.parse(await readFile(join(directory, 'status.json'), 'utf8'));
      if (status.state === expected) return status;
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
    await delay(5);
  }
  assert.fail(`Session did not reach ${expected}`);
}

test('chained_deploy_upgrade_teardown_uses_one_login_and_navigates_to_elm', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-second-test-round': null, 'approval-teardown': 'True' });
  const h = harness({ cluster });

  const outcome = await main(environment(directory, { SAP_EIC_UPGRADE_VERSION: '8.49.1' }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.equal(h.calls.filter((c) => c === 'launchBrowser').length, 1);
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === 'waitForURL' && c[1] === 'main').length, 3);
  assert.deepEqual(
    h.calls.filter((c) => c === 'flow:deploy' || c === 'flow:teardown' || (Array.isArray(c) && c[0] === 'flow:upgrade')),
    ['flow:deploy', ['flow:upgrade', '8.49.1'], 'flow:teardown']
  );
  // Returns main tab to ELM URL before upgrade and teardown.
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === 'goto' && c[1] === 'main' && c[2] === ELM).length, 3);
  assert.deepEqual(
    JSON.parse(h.s3.objects.get('restricted-resources/hcp-c1/.browser/deploy-outcome.json')),
    { pipelineRunUID: 'run-uid-1', outcome: 'deployed' }
  );
  assert.equal(await readFile(join(directory, 'deploy-outcome'), 'utf8'), 'deployed');
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'upgraded');
  assert.equal(await readFile(join(directory, 'teardown-outcome'), 'utf8'), 'edge-node-deleted');
}));

test('empty_upgrade_version_skips_upgrade_without_waiting', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  const h = harness({ cluster });
  const gateWaits = [];
  h.deps.waitForApprovalGate = async (read, opts) => {
    gateWaits.push(opts.approvalTaskName);
    return 'approved';
  };
  const outcome = await main(environment(directory, { SAP_EIC_UPGRADE_VERSION: '' }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(gateWaits, ['approval-teardown']);
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'not-run');
}));

test('teardown_gate_rejected_skipped_stopping_and_skipTeardown', async () => folderTest(async (directory) => {
  for (const [gateState, envOverrides] of [
    ['rejected', {}],
    ['skipped', {}],
    ['run-stopping', {}],
    ['approved', { SKIP_TEARDOWN: 'true' }],
  ]) {
    const subDir = await mkdtemp(join(directory, 'case-'));
    const h = harness({
      deps: { waitForApprovalGate: async () => gateState },
    });
    const outcome = await main(environment(subDir, envOverrides), h.deps);
    assert.equal(outcome, 'deployed');
    assert.ok(!h.calls.includes('flow:teardown'));
    assert.equal(await readFile(join(subDir, 'teardown-outcome'), 'utf8'), 'not-run');
    assert.ok(h.logs.some((l) => l.includes('Skipping browser teardown') && l.includes('remain in ELM')));
  }
}));

test('handover_then_finish_clears_marker_and_continues_to_next_part', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  // Simulate a stale finish file left from earlier.
  await writeFile(join(directory, 'finish'), '');
  let deployCalls = 0;
  const h = harness({
    cluster,
    flows: {
      async deploy() {
        deployCalls++;
        // Fail BEFORE loadCells() is called so teardown tests lazy ensureCells().
        throw new Error('Add Edge Node failed');
      },
    },
  });
  const running = main(environment(directory), h.deps);
  await waitForState(directory, 'failed');
  assert.equal(deployCalls, 1);
  // Deploy marker is NOT written until operator runs control.mjs finish.
  assert.equal(h.s3.objects.has('restricted-resources/hcp-c1/.browser/deploy-outcome.json'), false);

  await finishSession(directory);
  const outcome = await running;
  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(
    JSON.parse(h.s3.objects.get('restricted-resources/hcp-c1/.browser/deploy-outcome.json')),
    { pipelineRunUID: 'run-uid-1', outcome: 'handed-over' }
  );
  assert.equal(await readFile(join(directory, 'deploy-outcome'), 'utf8'), 'handed-over');
  assert.equal(await readFile(join(directory, 'teardown-outcome'), 'utf8'), 'edge-node-deleted');
}));

test('chromium_closed_mid_run_writes_deploy_marker_and_logs_manual_steps', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster();
  const h = harness({
    cluster,
    flows: {
      async deploy() {
        h.browser.disconnect();
        await delay(50);
        return 'deployed';
      },
    },
  });
  const outcome = await main(environment(directory), h.deps);
  assert.equal(outcome, 'failed');
  assert.deepEqual(
    JSON.parse(h.s3.objects.get('restricted-resources/hcp-c1/.browser/deploy-outcome.json')),
    { pipelineRunUID: 'run-uid-1', outcome: 'failed' }
  );
  assert.equal(await readFile(join(directory, 'deploy-outcome'), 'utf8'), 'failed');
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'not-run');
  assert.equal(await readFile(join(directory, 'teardown-outcome'), 'utf8'), 'not-run');
  assert.ok(h.logs.some((l) => l.includes('Delete the EIC deployment and the Edge Node hcp-c1 in ELM')));
}));

test('keepalive_detects_logout_waits_without_limit_and_resumes_on_separate_tab', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster();
  let loggedIn = true;
  let keepAliveTabChecks = 0;
  let gateChecks = 0;

  const h = harness({
    cluster,
    pages: [
      {},
      {
        async goto(url) { h.calls.push(['goto', 'tab-1', url]); },
        async bringToFront() { h.calls.push(['bringToFront', 'tab-1']); },
        async waitForURL() { if (!loggedIn) throw new Error('at login screen'); },
        getByRole() {
          return {
            waitFor: async () => {
              keepAliveTabChecks++;
              if (!loggedIn) throw new Error('Edge Nodes heading hidden');
            },
          };
        },
        url() { return loggedIn ? ELM : 'https://accounts.sap.com/login'; },
      },
    ],
    deps: {
      keepAliveMs: 5,
      keepAliveCheckTimeoutMs: 5,
      heartbeatMs: 5,
      loginPollMs: 5,
      pollMs: 5,
      async waitForApprovalGate(read, opts) {
        while (true) {
          gateChecks++;
          if (gateChecks === 2) {
            // Simulate SAP session expiry during idle gate wait.
            loggedIn = false;
            setTimeout(() => { loggedIn = true; }, 25);
          }
          if (gateChecks >= 4 && loggedIn) return 'approved';
          if (opts.onWait) await opts.onWait();
          await delay(10);
        }
      },
    },
  });

  const outcome = await main(environment(directory), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.ok(h.calls.some((c) => Array.isArray(c) && c[0] === 'newPage' && c[1] === 'tab-1'));
  assert.ok(keepAliveTabChecks >= 2);
  assert.ok(h.logs.some((l) => l.includes('SAP ended the session: log in to SAP again in the browser shown.')));
  assert.ok(h.logs.some((l) => l.includes('SAP session alive, waiting for approval-teardown')));
}));

test('keepalive_never_runs_during_automation_or_handover', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  const h = harness({
    cluster,
    flows: {
      async deploy() {
        await delay(30);
        throw new Error('stop for handover');
      },
    },
    deps: {
      keepAliveMs: 5,
      pollMs: 5,
    },
  });
  const running = main(environment(directory), h.deps);
  await waitForState(directory, 'failed');
  await delay(30);
  // Still only the main tab should exist (no keep-alive tab created during deploy or hand-over).
  assert.equal(h.calls.filter((c) => Array.isArray(c) && c[0] === 'newPage').length, 1);
  await finishSession(directory);
  assert.equal(await running, 'edge-node-deleted');
}));

test('inspect_mode_in_run_phase_skips_s3_and_ends_after_pause', async () => folderTest(async (directory) => {
  const h = harness();
  const outcome = await main(environment(directory, {
    SAP_BROWSER_MODE: 'inspect',
    AWS_ACCESS_KEY_ID: '',
    AWS_SECRET_ACCESS_KEY: '',
    BUCKET_HOST: '',
    REGISTRY_SECRET: '',
    SAP_EIC_KEY_ALIAS: '',
  }), h.deps);
  assert.equal(outcome, 'inspection-finished');
  assert.ok(h.calls.some((c) => Array.isArray(c) && c[0] === 'pause'));
  assert.equal(h.s3.objects.size, 0);
}));

test('upgrade_waitForMarker_hands_over_when_watcher_already_finished', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-second-test-round': null, 'approval-teardown': 'True' });
  const h = harness({
    cluster,
    flows: {
      async upgrade(ctx) {
        await ctx.waitForMarker('restricted-resources/hcp-c1/.applied/upgrade.zip');
        return 'upgraded';
      },
    },
    deps: {
      async getTaskRunState() { return 'succeeded'; },
    },
  });
  const running = main(environment(directory, { SAP_EIC_UPGRADE_VERSION: '8.49.1' }), h.deps);
  await waitForState(directory, 'failed');
  assert.ok(h.logs.some((l) => l.includes('watch-eic-upgrade-resources ended (succeeded)')));
  await finishSession(directory);
  assert.equal(await running, 'edge-node-deleted');
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'handed-over');
}));

test('login_retries_transient_navigation_errors', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  let waitCalls = 0;
  const h = harness({
    cluster,
    pages: [
      {
        async waitForURL(predicate) {
          waitCalls++;
          if (waitCalls === 1) throw new Error('page.waitForURL: net::ERR_ABORTED');
          if (!predicate(new URL(ELM))) throw new Error('unexpected origin');
        },
      },
    ],
    deps: {
      loginRetryDelayMs: 5,
    },
  });
  const outcome = await main(environment(directory), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.ok(waitCalls >= 2);
}));

test('auto_install_version_chains_resolved_upgrade_without_explicit_upgrade_param', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-second-test-round': null, 'approval-teardown': 'True' });
  let upgradeVersionReceived = null;
  const h = harness({
    cluster,
    flows: {
      async deploy(ctx) {
        ctx.onResolvedUpgradeVersion?.('8.49.19');
        return 'deployed';
      },
      async upgrade(ctx) {
        upgradeVersionReceived = ctx.version;
        return 'upgraded';
      },
    },
  });
  const outcome = await main(environment(directory, {
    SAP_EIC_INSTALL_VERSION: '8.49',
    SAP_EIC_UPGRADE_VERSION: '',
  }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.equal(upgradeVersionReceived, '8.49.19');
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'upgraded');
}));

test('auto_install_version_falls_back_to_spec_when_deploy_did_not_resolve', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-second-test-round': null, 'approval-teardown': 'True' });
  let upgradeVersionReceived = null;
  const h = harness({
    cluster,
    flows: {
      async deploy() {
        return 'deployed';
      },
      async upgrade(ctx) {
        upgradeVersionReceived = ctx.version;
        return 'upgraded';
      },
    },
  });
  const outcome = await main(environment(directory, {
    SAP_EIC_INSTALL_VERSION: '8.49',
    SAP_EIC_UPGRADE_VERSION: '',
  }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.equal(upgradeVersionReceived, '8.49');
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'upgraded');
}));

test('unbounded_initial_login_stops_when_pipelinerun_stops', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster();
  let waitAttempts = 0;
  const h = harness({
    cluster,
    pages: [
      {
        getByRole() {
          return {
            async waitFor() {
              waitAttempts++;
              if (waitAttempts >= 2) {
                cluster.resources.get('pipelinerun/hcp-run-1').status.conditions = [
                  { type: 'Succeeded', status: 'Unknown', reason: 'PipelineRunStopping' },
                ];
              }
              throw new Error('Not logged in yet');
            },
          };
        },
      },
    ],
    deps: { loginPollMs: 5 },
  });
  const outcome = await main(environment(directory, { SAP_BROWSER_LOGIN_MINUTES: '' }), h.deps);
  assert.equal(outcome, 'failed');
  assert.ok(waitAttempts >= 2);
  assert.ok(h.logs.some((line) => line.includes('PipelineRun is stopping while waiting for SAP login.')));
}));

test('unbounded_login_redirects_from_uaa_home_back_to_elm', async () => folderTest(async (directory) => {
  const uaaHome = 'https://example.authentication.region.hana.ondemand.com/home';
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  const gotoUrls = [];
  const h = harness({
    cluster,
    pages: [
      {
        async goto(url) {
          gotoUrls.push(url);
        },
        url() {
          return gotoUrls.length <= 1
            ? uaaHome
            : ELM;
        },
        async waitForURL(predicate) {
          const current = gotoUrls.length <= 1
            ? uaaHome
            : ELM;
          if (!predicate(new URL(current))) throw new Error('unexpected origin');
        },
      },
    ],
    flows: {
      async deploy() {
        return 'deployed';
      },
    },
    deps: { loginPollMs: 5 },
  });
  const outcome = await main(environment(directory, {
    SAP_BROWSER_LOGIN_MINUTES: '',
    SAP_EIC_UPGRADE_VERSION: '',
    SKIP_TEARDOWN: 'true',
  }), h.deps);
  assert.equal(outcome, 'deployed');
  assert.deepEqual(gotoUrls, [ELM, ELM]);
  assert.ok(h.logs.some((line) => line.includes('SAP login landed on the UAA home page; redirecting back to ELM.')));
}));

test('auto_approve_approves_deploy_upgrade_and_route_gates_leaving_teardown_manual', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({
    'approval-elm-eic-iflow-deployed': null,
    'approval-second-test-round': null,
    'approval-route-test-round': null,
    'approval-teardown': 'True',
  });
  const approverName = 'system:serviceaccount:sap-edge-ci:hcp-sap-browser-runner';
  for (const gate of ['approval-elm-eic-iflow-deployed', 'approval-second-test-round', 'approval-route-test-round']) {
    cluster.resources.set(`approvaltask/cr-${gate}`, {
      spec: { approvers: [{ name: 'mjiao', input: 'pending' }, { name: approverName, input: 'pending' }] },
    });
  }
  // Teardown intentionally excludes the runner SA.
  cluster.resources.set('approvaltask/cr-approval-teardown', {
    spec: { approvers: [{ name: 'mjiao', input: 'pending' }] },
  });

  const approvedGates = [];
  const h = harness({ cluster });
  h.deps.client.patch = async (kind, name, body, opts) => {
    assert.equal(kind, 'approvaltask');
    assert.equal(opts?.contentType, 'application/json-patch+json');
    const gate = name.replace(/^cr-/, '');
    approvedGates.push(gate);
    cluster.setGate(gate, 'True');
    return {};
  };

  const outcome = await main(environment(directory, {
    SAP_EIC_UPGRADE_VERSION: '8.49.1',
    SAP_BROWSER_AUTO_APPROVE: 'true',
  }), h.deps);

  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(approvedGates, [
    'approval-elm-eic-iflow-deployed',
    'approval-second-test-round',
    'approval-route-test-round',
  ]);
  assert.ok(h.logs.some((l) => l.includes('Auto-approved approval-elm-eic-iflow-deployed')));
  assert.ok(h.logs.some((l) => l.includes('Auto-approved approval-second-test-round')));
  assert.ok(h.logs.some((l) => l.includes('Auto-approved approval-route-test-round')));
}));

test('auto_approve_skips_gate_on_handover_and_tolerates_rbac_error', async () => folderTest(async (directory) => {
  // Part A: handover skips auto-approval for failed stage
  const dirA = await mkdtemp(join(directory, 'handover-'));
  const clusterA = createFakeCluster({
    'approval-elm-eic-iflow-deployed': 'True',
    'approval-second-test-round': null,
    'approval-route-test-round': 'True',
    'approval-teardown': 'True',
  });
  const approvedA = [];
  let upgradeEntered = false;
  const hA = harness({
    cluster: clusterA,
    flows: {
      async deploy() { throw new Error('deploy hand over'); },
      async upgrade() { upgradeEntered = true; throw new Error('upgrade hand over'); },
    },
    deps: {
      async approveApprovalGate(client, { approvalTaskName }) {
        approvedA.push(approvalTaskName);
        return 'approved';
      },
    },
  });
  const runningA = main(environment(dirA, {
    SAP_EIC_UPGRADE_VERSION: '8.49.1',
    SAP_BROWSER_AUTO_APPROVE: 'true',
  }), hA.deps);
  await waitForState(dirA, 'failed');
  await finishSession(dirA);
  while (!upgradeEntered) {
    await delay(5);
  }
  await waitForState(dirA, 'failed');
  await finishSession(dirA);
  assert.equal(await runningA, 'edge-node-deleted');
  assert.deepEqual(approvedA, []);
  assert.ok(hA.logs.some((l) => l.includes('Skipping auto-approval of approval-elm-eic-iflow-deployed')));
  assert.ok(hA.logs.some((l) => l.includes('Skipping auto-approval of approval-second-test-round')));

  // Part B: non-fatal fallback on RBAC 403 / SetupError from approveApprovalGate
  const dirB = await mkdtemp(join(directory, 'rbac-'));
  const clusterB = createFakeCluster({
    'approval-elm-eic-iflow-deployed': null,
    'approval-second-test-round': 'True',
    'approval-route-test-round': 'True',
    'approval-teardown': 'True',
  });
  const hB = harness({
    cluster: clusterB,
    deps: {
      async approveApprovalGate(client, { approvalTaskName }) {
        if (approvalTaskName === 'approval-elm-eic-iflow-deployed') {
          throw new SetupError('Cannot patch approvaltask/cr-approval-elm-eic-iflow-deployed.');
        }
        return 'approved';
      },
    },
  });
  const outcomeB = await main(environment(dirB, {
    SAP_EIC_UPGRADE_VERSION: '',
    SAP_BROWSER_AUTO_APPROVE: 'true',
  }), hB.deps);
  assert.equal(outcomeB, 'edge-node-deleted');
  assert.ok(hB.logs.some((l) => l.includes('Could not auto-approve approval-elm-eic-iflow-deployed')));
}));

test('auto_approve_without_upgrade_version_still_approves_round2_and_route_gates', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({
    'approval-elm-eic-iflow-deployed': null,
    'approval-second-test-round': null,
    'approval-route-test-round': null,
    'approval-teardown': 'True',
  });
  const approvedGates = [];
  const h = harness({
    cluster,
    deps: {
      async approveApprovalGate(client, { approvalTaskName }) {
        approvedGates.push(approvalTaskName);
        cluster.setGate(approvalTaskName, 'True');
        return 'approved';
      },
    },
  });
  const outcome = await main(environment(directory, {
    SAP_EIC_INSTALL_VERSION: '',
    SAP_EIC_UPGRADE_VERSION: '',
    SAP_BROWSER_AUTO_APPROVE: 'true',
  }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(approvedGates, [
    'approval-elm-eic-iflow-deployed',
    'approval-second-test-round',
    'approval-route-test-round',
  ]);
  assert.ok(!h.calls.some((c) => Array.isArray(c) && c[0] === 'flow:upgrade'));
  assert.equal(await readFile(join(directory, 'upgrade-outcome'), 'utf8'), 'not-run');
}));

test('failed automatic cleanup reports failed teardown without waiting for manual handover', async () => folderTest(async directory => {
  const cluster = createFakeCluster({ 'approval-teardown': 'True' });
  let seen;
  const h = harness({ cluster, flows: {
    async teardown(ctx) {
      seen = [ctx.diagnosticSeconds, typeof ctx.isSteps.runMplDiagnostic];
      throw new Error('diagnostic failed');
    },
  } });
  assert.equal(await main(environment(directory, { SAP_MPL_DIAGNOSTIC_SECONDS: '300' }), h.deps), 'failed');
  assert.deepEqual(seen, [300, 'function']);
  assert.equal(await readFile(join(directory, 'teardown-outcome'), 'utf8'), 'failed');
}));

// No real Slack requests. Keep the fixture separate from any local webhook.
const slackEnv = {
  SAP_BROWSER_SLACK_NOTIFY: 'true',
  SAP_BROWSER_SLACK_WEBHOOK: 'https://hooks.slack.com/services/example',
  SAP_BROWSER_SLACK_MEMBER_ID: 'U12345678',
};

test('Slack stays silent with a configured webhook unless explicitly enabled', async () => folderTest(async directory => {
  for (const flag of [undefined, 'false', 'TRUE', 'yes']) {
    let calls = 0;
    const h = harness({
      cluster: createFakeCluster({ 'approval-teardown': 'True' }),
      flows: { async deploy(ctx) { await ctx.waitForLogin(); return 'deployed'; } },
      deps: { async slackPost() { calls++; return { ok: true }; } },
    });
    const env = environment(directory, { ...slackEnv, SAP_BROWSER_SLACK_NOTIFY: flag });
    assert.equal(await main(env, h.deps), 'edge-node-deleted');
    assert.equal(calls, 0);
    assert.ok(!h.logs.some(line => line.includes('Slack notification failed')));
  }
}));

test('Slack prompts after navigation, on session expiry and once when teardown is pending', async () => folderTest(async directory => {
  for (const limit of ['', '10']) {
    const cluster = createFakeCluster();
    const messages = [];
    let pendingReads = 0;
    const h = harness({
      cluster,
      flows: {
        async deploy(ctx) {
          await ctx.waitForLogin();
          cluster.setGate('approval-teardown', null);
          return 'deployed';
        },
      },
      deps: {
        async slackPost(url, request) {
          messages.push({ url: url.href, request, calls: [...h.calls] });
          return { ok: true };
        },
      },
    });
    h.deps.client.get = async (kind, name) => {
      if (kind === 'customrun' && ++pendingReads === 4) cluster.setGate('approval-teardown', 'True');
      return cluster.get(kind, name);
    };
    const env = environment(directory, { ...slackEnv, SAP_BROWSER_LOGIN_MINUTES: limit });
    assert.equal(await main(env, h.deps), 'edge-node-deleted');
    assert.equal(messages.length, 3);
    const texts = messages.map(({ url, request }) => {
      assert.equal(url, slackEnv.SAP_BROWSER_SLACK_WEBHOOK);
      assert.equal(request.method, 'POST');
      assert.equal(request.redirect, 'error');
      assert.ok(request.signal instanceof AbortSignal);
      const body = JSON.parse(request.body);
      assert.equal(body.unfurl_links, false);
      assert.equal(body.unfurl_media, false);
      assert.match(body.text, /^<@U12345678> /);
      assert.match(body.text, /HCP · hcp-c1 · PR #7/);
      assert.match(body.text, /PipelineRun hcp-run-1/);
      assert.doesNotMatch(body.text, /elm\.example|secret-value|hooks\.slack|restricted-resources/);
      return body.text;
    });
    assert.deepEqual(messages[0].calls.at(-1), ['goto', 'main', ELM]);
    assert.match(texts[0], /SAP login required/);
    assert.match(texts[1], /SAP session expired/);
    for (const text of texts.slice(0, 2)) assert.ok(text.includes(`<${ROUTE_URL.replaceAll('&', '&amp;')}|Open noVNC>`));
    assert.match(texts[2], /approval-teardown/);
    assert.doesNotMatch(texts[2], /vnc\.html/);
    assert.equal(chromiumLaunchOptions(env).env.SAP_BROWSER_SLACK_WEBHOOK, undefined);
  }
}));

test('Slack handover omits browser errors and does not approve or finish the run', async () => folderTest(async directory => {
  const messages = [];
  const h = harness({
    cluster: createFakeCluster({ 'approval-teardown': 'True' }),
    flows: { async deploy() { throw new Error('confidential SAP page content'); } },
    deps: { async slackPost(url, request) { messages.push(JSON.parse(request.body).text); return { ok: true }; } },
  });
  const result = main(environment(directory, { ...slackEnv, SAP_BROWSER_SLACK_MEMBER_ID: '<!channel>' }), h.deps);
  await waitForState(directory, 'failed');
  assert.equal(h.browser.closed, false);
  await finishSession(directory);
  assert.equal(await result, 'edge-node-deleted');
  assert.equal(messages.length, 2);
  assert.match(messages[1], /Manual intervention required/);
  assert.match(messages[1], /Open noVNC/);
  assert.doesNotMatch(messages.join(' '), /confidential|!channel/);
}));

test('Slack is optional and a rejected or unavailable webhook cannot break the run or leak secrets', async () => folderTest(async directory => {
  for (const [webhook, expectCalls] of [
    ['', 0], ['https://other.example/services/example', 0], [slackEnv.SAP_BROWSER_SLACK_WEBHOOK, 2],
  ]) {
    let calls = 0;
    const h = harness({
      cluster: createFakeCluster({ 'approval-teardown': 'True' }),
      flows: { async deploy(ctx) { await ctx.waitForLogin(); return 'deployed'; } },
      deps: {
        async slackPost() {
          if (++calls === 1) throw new Error(`secret-value ${webhook}`);
          return { ok: false };
        },
      },
    });
    assert.equal(await main(environment(directory, { ...slackEnv, SAP_BROWSER_SLACK_WEBHOOK: webhook }), h.deps), 'edge-node-deleted');
    assert.equal(calls, expectCalls);
    assert.doesNotMatch(h.logs.join(' '), /secret-value|hooks\.slack|other\.example/);
    assert.equal(h.logs.filter(line => line.includes('Slack notification failed')).length, webhook ? 2 : 0);
  }
}));

test('Slack reports setup failure without a dead noVNC link or a login prompt', async () => folderTest(async directory => {
  const messages = [];
  const h = harness({ deps: {
    async launchBrowser() { throw new Error('private-error'); },
    async slackPost(url, request) { messages.push(JSON.parse(request.body).text); return { ok: true }; },
  } });
  assert.equal(await main(environment(directory, slackEnv), h.deps), 'failed');
  assert.equal(messages.length, 1);
  assert.match(messages[0], /automation stopped/);
  assert.doesNotMatch(messages[0], /private-error|vnc\.html|login required/);
}));

test('ROSA and ARO HCP login notifications use the correct platform without a configured mention', async () => folderTest(async directory => {
  for (const [platform, param, label] of [['rosa', 'clusterName', 'ROSA'], ['aro-hcp', 'aroClusterName', 'ARO HCP']]) {
    const cluster = createFakeCluster({ 'approval-teardown': 'True' });
    const run = cluster.resources.get('pipelinerun/hcp-run-1');
    run.spec.params[0].name = param;
    run.spec.pipelineRef.name = `${platform}-ossm3-single-eic-validation-pipeline`;
    const messages = [];
    const h = harness({ cluster, deps: {
      async slackPost(url, request) { messages.push(JSON.parse(request.body).text); return { ok: true }; },
    } });
    const env = environment(directory, {
      SAP_BROWSER_PLATFORM: platform, DATASTORE_TYPE: 'internal', REGISTRY_SECRET: '',
      INGRESS_DOMAIN: 'apps.cluster.example.com', ...slackEnv, SAP_BROWSER_SLACK_MEMBER_ID: '',
    });
    assert.equal(await main(env, h.deps), 'edge-node-deleted');
    assert.equal(messages.length, 1);
    assert.ok(messages[0].includes(`${label} · hcp-c1 · PR #7`));
    assert.doesNotMatch(messages[0], /<@/);
  }
}));

test('hcp_mixed_chained_session_records_per_node_ownership_and_auto_approves_test_gates', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({
    'approval-elm-eic-iflow-deployed': null,
    'approval-second-test-round': null,
    'approval-route-test-round': null,
    'approval-teardown': 'True',
  });
  const run = cluster.resources.get('pipelinerun/hcp-run-1');
  run.spec.pipelineRef.name = 'hcp-ossm3-mixed-edge-node-validation-pipeline';
  cluster.resources.delete('secret/edgelm-kubeconfig-generated-hcp-c1');
  cluster.resources.set('secret/edgelm-kubeconfig-generated-hcp-c1-1', secret({ kubeconfig: 'kc-1' }));
  cluster.resources.set('secret/edgelm-kubeconfig-generated-hcp-c1-2', secret({ kubeconfig: 'kc-2' }));
  for (const suffix of ['-eic-1', '-eic-2', '-eic-3']) {
    cluster.resources.set(`secret/eic-credentials-hcp-hcp-c1${suffix}`, cluster.resources.get('secret/eic-credentials-hcp-hcp-c1'));
  }

  const approverName = 'system:serviceaccount:sap-edge-ci:hcp-sap-browser-runner';
  for (const gate of ['approval-elm-eic-iflow-deployed', 'approval-second-test-round', 'approval-route-test-round']) {
    cluster.resources.set(`approvaltask/cr-${gate}`, {
      spec: { approvers: [{ name: 'mjiao', input: 'pending' }, { name: approverName, input: 'pending' }] },
    });
  }

  const approvedGates = [];
  let seenDeployNodes;
  let seenTeardownRead = {};
  const h = harness({
    cluster,
    flows: {
      async deploy(ctx) {
        seenDeployNodes = ctx.nodes.map((n) => [n.name, n.mainNamespace, n.elmComponent]);
        await ctx.loadCells();
        for (const n of ctx.nodes) {
          await ctx.recordNode({ name: n.name, elmId: n.name.endsWith('-1') ? '101' : '102' });
        }
        return 'deployed';
      },
      async teardown(ctx) {
        for (const n of ctx.nodes) {
          seenTeardownRead[n.name] = await ctx.readNodeRecord(n.name);
        }
        return 'edge-node-deleted';
      },
    },
  });
  h.deps.client.patch = async (kind, name) => {
    assert.equal(kind, 'approvaltask');
    const gate = name.replace(/^cr-/, '');
    approvedGates.push(gate);
    cluster.setGate(gate, 'True');
    return {};
  };

  const outcome = await main(environment(directory, {
    SAP_BROWSER_PLATFORM: 'hcp-mixed',
    CELL_COUNT: '3',
    SAP_EIC_UPGRADE_VERSION: '8.49.1',
    SAP_BROWSER_AUTO_APPROVE: 'true',
  }), h.deps);

  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(seenDeployNodes, [
    ['hcp-c1-1', 'edgelm-1', 'elm-1'],
    ['hcp-c1-2', 'edgelm-2', 'elm-2'],
  ]);
  assert.deepEqual(
    JSON.parse(h.s3.objects.get('restricted-resources/hcp-c1/.browser/edge-node-hcp-c1-1.json')),
    { name: 'hcp-c1-1', elmId: '101' },
  );
  assert.deepEqual(
    JSON.parse(h.s3.objects.get('restricted-resources/hcp-c1/.browser/edge-node-hcp-c1-2.json')),
    { name: 'hcp-c1-2', elmId: '102' },
  );
  assert.deepEqual(seenTeardownRead, {
    'hcp-c1-1': { name: 'hcp-c1-1', elmId: '101' },
    'hcp-c1-2': { name: 'hcp-c1-2', elmId: '102' },
  });
  assert.deepEqual(approvedGates, [
    'approval-elm-eic-iflow-deployed',
    'approval-second-test-round',
    'approval-route-test-round',
  ]);
}));

test('chained_runs_post_test_diagnostics_when_teardown_pending_and_skips_duplicate_on_approve', async () => folderTest(async (directory) => {
  const cluster = createFakeCluster({ 'approval-teardown': null });
  const events = [];
  let pendingReads = 0;
  let seenSkipDiagnostics = null;
  const h = harness({
    cluster,
    flows: {
      async diagnostics() {
        events.push('flow:diagnostics');
        return 'diagnostics-passed';
      },
      async teardown(ctx) {
        seenSkipDiagnostics = ctx.skipDiagnostics;
        events.push('flow:teardown');
        return 'edge-node-deleted';
      },
    },
    deps: {
      async slackPost(url, request) {
        const text = JSON.parse(request.body).text;
        if (text.includes('approval-teardown')) events.push('notify:teardown');
        return { ok: true };
      },
    },
  });
  h.deps.client.get = async (kind, name) => {
    if (kind === 'customrun' && name === 'cr-approval-teardown' && ++pendingReads === 2) {
      cluster.setGate('approval-teardown', 'True');
    }
    return cluster.get(kind, name);
  };

  const outcome = await main(environment(directory, { ...slackEnv }), h.deps);
  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(events, ['flow:diagnostics', 'notify:teardown', 'flow:teardown']);
  assert.equal(seenSkipDiagnostics, true);

  // Even when SKIP_TEARDOWN is true, post-test MPL diagnostics run while teardown is skipped.
  const skipDir = await mkdtemp(join(tmpdir(), 'sap-session-skip-diag-'));
  try {
    const skipCluster = createFakeCluster({ 'approval-teardown': null });
    const skipEvents = [];
    let skipReads = 0;
    const h2 = harness({
      cluster: skipCluster,
      flows: {
        async diagnostics() {
          skipEvents.push('flow:diagnostics');
          return 'diagnostics-passed';
        },
        async teardown() {
          skipEvents.push('flow:teardown');
          return 'edge-node-deleted';
        },
      },
    });
    h2.deps.client.get = async (kind, name) => {
      if (kind === 'customrun' && name === 'cr-approval-teardown' && ++skipReads === 2) {
        skipCluster.setGate('approval-teardown', 'False');
      }
      return skipCluster.get(kind, name);
    };

    const skipOutcome = await main(environment(skipDir, { SKIP_TEARDOWN: 'true' }), h2.deps);
    assert.equal(skipOutcome, 'deployed');
    assert.deepEqual(skipEvents, ['flow:diagnostics']);
  } finally {
    await rm(skipDir, { recursive: true, force: true });
  }
}));
