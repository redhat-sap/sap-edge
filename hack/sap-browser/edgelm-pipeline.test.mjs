// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { edgelmPipelineOptions, edgelmProfile, main } from './edgelm-pipeline.mjs';
import { SetupError } from './inputs.mjs';

function baseEnv(overrides = {}) {
  return {
    SAP_BROWSER_MODE: 'auto',
    SAP_BROWSER_PHASE: 'run',
    SAP_ELM_URL: 'https://elm.example.test',
    PIPELINE_NAMESPACE: 'ci',
    PIPELINE_RUN: 'aro-hcp-edgelm-pr1',
    PIPELINE_RUN_UID: '11111111-2222-3333-4444-555555555555',
    POD_NAME: 'browser-pod',
    POD_UID: 'aaaa-bbbb',
    TASKRUN_NAME: 'browser-tr',
    RUNNER_SERVICE_ACCOUNT: 'hcp-sap-browser-runner',
    POD_SERVICE_ACCOUNT: 'hcp-sap-browser-runner',
    SAP_BROWSER_PLATFORM: 'aro-hcp',
    CLUSTER_NAME: 'aro-hcp-elm-pr1',
    KUBECONFIG_SECRET_NAME: 'edgelm-browser-kubeconfig-11111111-2222-3333-4444-555555555555',
    REF_APP_SOLUTION: 'EdgeLM Ref App Base (dev)',
    REF_APP_DEPLOYMENT_NAME: 'edgelm-smoketest',
    REF_APP_INSTALL_VERSION: 'auto',
    ...overrides,
  };
}

test('edgelmPipelineOptions validates platforms and works without bucket env', () => {
  const opts = edgelmPipelineOptions(baseEnv());
  assert.equal(opts.platform, 'aro-hcp');
  assert.equal(opts.mainNamespace, 'edgelm');
  assert.equal(opts.bucket, undefined);
  assert.equal(opts.runSmoketests, true);
  assert.equal(opts.upgradeElm, false);
  assert.equal(opts.autoApprove, true);
  assert.equal(opts.installVersion, 'auto');
  assert.equal(opts.refApp.installVersion, 'auto');

  assert.throws(() => edgelmPipelineOptions(baseEnv({ SAP_BROWSER_PLATFORM: 'invalid' })), SetupError);
  assert.throws(() => edgelmPipelineOptions(baseEnv({ KUBECONFIG_SECRET_NAME: '' })), SetupError);
});

test('edgelmPipelineOptions parses optional bucket settings when BUCKET_HOST is provided', () => {
  const opts = edgelmPipelineOptions(baseEnv({
    BUCKET_HOST: 's3.example.test',
    BUCKET_PORT: '443',
    BUCKET_NAME: 'my-bucket',
    AWS_ACCESS_KEY_ID: 'key',
    AWS_SECRET_ACCESS_KEY: 'secret',
  }));
  assert.equal(opts.bucket.endpoint, 'https://s3.example.test:443');
  assert.equal(opts.bucket.name, 'my-bucket');
});

test('edgelmProfile uses non-restricted approval gates and optional bucket', async () => {
  assert.equal(edgelmProfile.bucketOptional, true);
  assert.equal(edgelmProfile.alwaysRunUpgradePart, true);
  assert.deepEqual(edgelmProfile.approvalGates, {
    deploy: 'manual-approval-post-deployment',
    upgrade: 'approval-second-validation-round',
    teardown: 'manual-approval-teardown',
  });
  const encoded = Buffer.from('server: https://api.example.test\ntoken: t\n').toString('base64');
  const decoded = await edgelmProfile.loadKubeconfig(
    async () => ({ data: { kubeconfig: encoded } }),
    { kubeconfigSecretName: 'edgelm-browser-kubeconfig-1' },
  );
  assert.match(decoded, /server: https:\/\/api\.example\.test/);
  assert.doesNotMatch(edgelmProfile.handOverHint('deploy', { clusterName: 'demo' }), /bucket|s3/i);
});

test('edgelm main runs full chained session without S3 bucket', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-chain-'));
  try {
    const resultPath = join(dir, 'outcome');
    const deployPath = join(dir, 'deploy');
    const upgradePath = join(dir, 'upgrade');
    const teardownPath = join(dir, 'teardown');
    const events = [];

    const mockPage = {
      url: () => 'https://elm.example.test/#/clusters',
      async goto() {},
      async waitForURL() {},
      async bringToFront() {},
      isClosed: () => false,
      getByRole: () => ({ waitFor: async () => {} }),
    };
    const mockContext = {
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      async newPage() { return mockPage; },
    };
    const mockBrowser = {
      on() {},
      async newContext() { return mockContext; },
      async close() {},
    };

    const env = baseEnv({
      SAP_BROWSER_SESSION_DIR: dir,
      SAP_BROWSER_LOGIN_MINUTES: '5',
      SAP_BROWSER_RESULT_PATH: resultPath,
      SAP_BROWSER_DEPLOY_OUTCOME_PATH: deployPath,
      SAP_BROWSER_UPGRADE_OUTCOME_PATH: upgradePath,
      SAP_BROWSER_TEARDOWN_OUTCOME_PATH: teardownPath,
    });

    const outcome = await main(env, {
      client: {
        async get(kind, name) {
          if (kind === 'pipelinerun') {
            return { metadata: { name, uid: env.PIPELINE_RUN_UID }, status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] } };
          }
          if (kind === 'secret') {
            return { data: { kubeconfig: Buffer.from('server: https://api.example.test\ntoken: t\n').toString('base64') } };
          }
          return {};
        },
      },
      openRoute: async () => ({ url: 'https://route.example.test', close: async () => {} }),
      launchBrowser: async () => mockBrowser,
      waitForApprovalGate: async (_read, { approvalTaskName }) => {
        events.push(['wait', approvalTaskName]);
        return approvalTaskName === 'manual-approval-teardown' ? 'approved' : 'pending';
      },
      approveApprovalGate: async (_client, { approvalTaskName }) => {
        events.push(['approve', approvalTaskName]);
        return 'approved';
      },
      flows: {
        deploy: async ({ recordNode }) => {
          events.push(['flow', 'deploy']);
          await recordNode({ name: env.CLUSTER_NAME, elmId: '99' });
          return 'deployed';
        },
        upgrade: async () => {
          events.push(['flow', 'upgrade']);
          return 'upgraded';
        },
        teardown: async ({ readNodeRecord }) => {
          const rec = await readNodeRecord(env.CLUSTER_NAME);
          assert.deepEqual(rec, { name: env.CLUSTER_NAME, elmId: '99' });
          events.push(['flow', 'teardown']);
          return 'edge-node-deleted';
        },
      },
      pollMs: 1,
      loginRetryDelayMs: 1,
      log: () => {},
      logError: () => {},
    });

    assert.equal(outcome, 'edge-node-deleted');
    assert.equal(await readFile(resultPath, 'utf8'), 'edge-node-deleted');
    assert.equal(await readFile(deployPath, 'utf8'), 'deployed');
    assert.equal(await readFile(upgradePath, 'utf8'), 'upgraded');
    assert.equal(await readFile(teardownPath, 'utf8'), 'edge-node-deleted');
    assert.deepEqual(events, [
      ['flow', 'deploy'],
      ['wait', 'manual-approval-post-deployment'],
      ['approve', 'manual-approval-post-deployment'],
      ['wait', 'approval-second-validation-round'],
      ['flow', 'upgrade'],
      ['approve', 'approval-second-validation-round'],
      ['wait', 'manual-approval-teardown'],
      ['flow', 'teardown'],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('edgelm main clicks Edge Lifecycle Management tile when landing on Fiori Launchpad #Shell-home', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-flp-'));
  try {
    const resultPath = join(dir, 'outcome');
    const logs = [];
    let currentUrl = 'https://elm.example.test/cp.portal/site#Shell-home';
    let tileClicks = 0;

    const mockPage = {
      url: () => currentUrl,
      async goto(url) { currentUrl = url; },
      async waitForURL() {},
      async bringToFront() {},
      isClosed: () => false,
      getByText(text) {
        assert.equal(text, 'Edge Lifecycle Management');
        return {
          first: () => ({
            isVisible: async () => currentUrl.includes('#Shell-home'),
            click: async () => {
              tileClicks += 1;
              currentUrl = 'https://elm.example.test/cp.portal/site#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters?clusterId=0';
            },
          }),
        };
      },
      getByRole(role, opts) {
        assert.equal(role, 'heading');
        assert.equal(opts.name, 'Edge Nodes');
        return {
          waitFor: async () => {
            if (currentUrl.includes('#Shell-home')) {
              const err = new Error('Still on Shell-home');
              err.name = 'TimeoutError';
              throw err;
            }
          },
        };
      },
    };
    const mockContext = {
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      async newPage() { return mockPage; },
    };
    const mockBrowser = {
      on() {},
      async newContext() { return mockContext; },
      async close() {},
    };

    const env = baseEnv({
      SAP_ELM_URL: 'https://elm.example.test/cp.portal/site#Shell-home',
      SAP_BROWSER_SESSION_DIR: dir,
      SAP_BROWSER_LOGIN_MINUTES: '5',
      SAP_BROWSER_RESULT_PATH: resultPath,
      SAP_BROWSER_DEPLOY_OUTCOME_PATH: join(dir, 'deploy'),
      SAP_BROWSER_UPGRADE_OUTCOME_PATH: join(dir, 'upgrade'),
      SAP_BROWSER_TEARDOWN_OUTCOME_PATH: join(dir, 'teardown'),
    });

    const outcome = await main(env, {
      client: {
        async get(kind, name) {
          if (kind === 'pipelinerun') {
            return { metadata: { name, uid: env.PIPELINE_RUN_UID }, status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] } };
          }
          if (kind === 'secret') {
            return { data: { kubeconfig: Buffer.from('server: https://api.example.test\ntoken: t\n').toString('base64') } };
          }
          return {};
        },
      },
      openRoute: async () => ({ url: 'https://route.example.test', close: async () => {} }),
      launchBrowser: async () => mockBrowser,
      waitForApprovalGate: async (_read, { approvalTaskName }) => (
        approvalTaskName === 'manual-approval-teardown' ? 'approved' : 'pending'
      ),
      approveApprovalGate: async () => 'approved',
      flows: {
        deploy: async () => 'deployed',
        upgrade: async () => 'upgraded',
        teardown: async () => 'edge-node-deleted',
      },
      pollMs: 1,
      loginRetryDelayMs: 1,
      log: (msg) => logs.push(msg),
      logError: () => {},
    });

    assert.equal(outcome, 'edge-node-deleted');
    assert.equal(tileClicks, 1);
    assert.ok(logs.some((m) => /Fiori Launchpad/.test(m)));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('edgelm main normalizes cluster URL, survives delayed Shell-home redirect, and passes auto upgrade spec on rerun', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-flp-rerun-'));
  try {
    const resultPath = join(dir, 'outcome');
    const gotoUrls = [];
    const seenUpgradeVersions = [];
    let currentUrl = 'https://elm.example.test/cp.portal/site/#Shell-home';
    let tileClicks = 0;
    let bouncedToShellHome = false;
    let tileReady = true;

    const mockPage = {
      url: () => currentUrl,
      async goto(url) {
        gotoUrls.push(url);
        if (!bouncedToShellHome && url.includes('&/clusters') && !url.includes('#Shell-home')) {
          // Simulate FLP bouncing back to #Shell-home with a delayed tile render
          // and a stale Edge Nodes heading still present briefly.
          bouncedToShellHome = true;
          tileReady = false;
          currentUrl = 'https://elm.example.test/cp.portal/site/#Shell-home';
          return;
        }
        currentUrl = url;
      },
      async waitForURL(matcher) {
        if (typeof matcher === 'function') {
          const parsed = new URL(currentUrl);
          if (!matcher(parsed)) {
            const err = new Error('URL mismatch');
            err.name = 'TimeoutError';
            throw err;
          }
        }
      },
      async bringToFront() {},
      isClosed: () => false,
      getByText(text) {
        assert.equal(text, 'Edge Lifecycle Management');
        return {
          first: () => ({
            waitFor: async () => {
              if (!tileReady && currentUrl.includes('#Shell-home')) {
                await new Promise((resolve) => setTimeout(resolve, 25));
                tileReady = true;
              }
            },
            isVisible: async () => tileReady && currentUrl.includes('#Shell-home'),
            click: async () => {
              tileClicks += 1;
              if (tileClicks === 1) {
                currentUrl = 'https://elm.example.test/cp.portal/site/#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters/8728';
              } else {
                currentUrl = 'https://elm.example.test/cp.portal/site/#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters';
              }
            },
          }),
        };
      },
      getByRole(role, opts) {
        assert.equal(role, 'heading');
        assert.equal(opts.name, 'Edge Nodes');
        return {
          waitFor: async () => {
            // Simulate stale Edge Nodes heading briefly visible even while on #Shell-home.
          },
        };
      },
    };
    const mockContext = {
      setDefaultTimeout() {},
      setDefaultNavigationTimeout() {},
      async newPage() { return mockPage; },
    };
    const mockBrowser = {
      on() {},
      async newContext() { return mockContext; },
      async close() {},
    };

    const env = baseEnv({
      SAP_ELM_URL: 'https://elm.example.test/cp.portal/site/#Shell-home',
      SAP_BROWSER_SESSION_DIR: dir,
      SAP_BROWSER_RESULT_PATH: resultPath,
      SAP_BROWSER_DEPLOY_OUTCOME_PATH: join(dir, 'deploy'),
      SAP_BROWSER_UPGRADE_OUTCOME_PATH: join(dir, 'upgrade'),
      SAP_BROWSER_TEARDOWN_OUTCOME_PATH: join(dir, 'teardown'),
    });

    const outcome = await main(env, {
      client: {
        async get(kind, name) {
          if (kind === 'pipelinerun') {
            return { metadata: { name, uid: env.PIPELINE_RUN_UID }, status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] } };
          }
          if (kind === 'secret') {
            return { data: { kubeconfig: Buffer.from('server: https://api.example.test\ntoken: t\n').toString('base64') } };
          }
          return {};
        },
      },
      openRoute: async () => ({ url: 'https://route.example.test', close: async () => {} }),
      launchBrowser: async () => mockBrowser,
      waitForApprovalGate: async (_read, { approvalTaskName }) => (
        approvalTaskName === 'manual-approval-teardown' ? 'approved' : 'pending'
      ),
      approveApprovalGate: async () => 'approved',
      flows: {
        // Simulate rerun where ref app is already deployed so onResolvedUpgradeVersion is NOT called.
        deploy: async () => 'deployed',
        upgrade: async ({ version, page }) => {
          seenUpgradeVersions.push(version);
          assert.equal(page.url().includes('#Shell-home'), false);
          return 'upgraded';
        },
        teardown: async () => 'edge-node-deleted',
      },
      pollMs: 1,
      loginPollMs: 1,
      keepAliveCheckTimeoutMs: 500,
      log: () => {},
      logError: () => {},
    });

    assert.equal(outcome, 'edge-node-deleted');
    assert.equal(gotoUrls[1], 'https://elm.example.test/cp.portal/site/#welcome-display?sap-ui-app-id-hint=com.sap.clm.edgelm&/clusters');
    assert.equal(tileClicks, 2);
    assert.deepEqual(seenUpgradeVersions, ['auto']);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
