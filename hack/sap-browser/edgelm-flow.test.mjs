// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { runEdgelmDeployFlow, runEdgelmSmoketestFlow, runEdgelmTeardownFlow } from './edgelm-flow.mjs';
import { SetupError } from './inputs.mjs';

function makePage(url = 'https://elm.example.test/#/clusters') {
  return {
    currentUrl: url,
    url() { return this.currentUrl; },
    async goto(next) { this.currentUrl = next; },
    async reload() {},
  };
}

test('runEdgelmDeployFlow registers non-restricted node with M&L, runs elm init, and deploys ref app', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-deploy-'));
  try {
    const calls = [];
    let resolvedUpgrade = null;
    const record = {};
    const page = makePage();
    const steps = {
      async edgeNodeState() { return 'absent'; },
      async addEdgeNode(_p, opts) {
        calls.push(['addEdgeNode', opts]);
        page.currentUrl = 'https://elm.example.test/#/clusters/99';
      },
      async edgeNodeElmId() { return '99'; },
      async setUpCloudConnector(_p, opts) { calls.push(['setUpCloudConnector', opts.clusterName]); return join(dir, 'context.cfg'); },
      async waitForEdgeNodeAvailable() { calls.push(['waitForEdgeNodeAvailable']); },
      async eicDeploymentStatus(_p, { deployment, beforeDeploy }) {
        if (beforeDeploy) return null;
        return { operation: 'Successful', version: '4.3.0' };
      },
      async deploySimpleSolution(_p, opts) {
        calls.push(['deploySimpleSolution', opts.solution, opts.version, opts.deploymentName]);
        return { installVersion: '4.3.0', upgradeVersion: '4.4.0' };
      },
      async isSessionExpired() { return false; },
    };
    const targetCluster = {
      async verifyPodsHealthy(ns) { calls.push(['verifyPodsHealthy', ns]); },
    };

    const outcome = await runEdgelmDeployFlow({
      page,
      steps,
      inputs: { clusterName: 'demo-cluster', highAvailability: false, registry: null },
      mainNamespace: 'edgelm',
      refApp: { solution: 'EdgeLM Ref App Base (dev)', deploymentName: 'edgelm-smoketest', installVersion: 'auto' },
      dir,
      loadKubeconfig: async () => 'server: https://api.example.test\ntoken: t\n',
      fetchElm: async () => '/fake/elm',
      elmInit: async () => { calls.push(['elmInit']); },
      password: 'pw',
      recordNode: async (r) => Object.assign(record, r),
      readNodeRecord: async () => record,
      onResolvedUpgradeVersion: (v) => { resolvedUpgrade = v; },
      targetCluster,
      waitForLogin: async () => {},
      log: () => {},
      pollMs: 1,
      timeoutMs: 2000,
    });

    assert.equal(outcome, 'deployed');
    assert.deepEqual(record, { name: 'demo-cluster', elmId: '99' });
    assert.equal(resolvedUpgrade, '4.4.0');
    assert.equal(calls[0][0], 'addEdgeNode');
    assert.equal(calls[0][1].restrictedAccess, false);
    assert.equal(calls[0][1].monitoringAndLogging, true);
    assert.ok(calls.some((c) => c[0] === 'elmInit'));
    assert.ok(calls.some((c) => c[0] === 'verifyPodsHealthy' && c[1] === 'edgelm'));
    assert.ok(calls.some((c) => c[0] === 'deploySimpleSolution' && c[3] === 'edgelm-smoketest'));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runEdgelmSmoketestFlow runs upgrades, M&L toggle with PVC retry, labels, reconcile, and diagnostic zip check', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-smoke-'));
  try {
    const events = [];
    let pvcAbsentChecks = 0;
    let pvcPresentChecks = 0;
    const page = makePage();
    const steps = {
      async openEdgeNode() { page.currentUrl = 'https://elm.example.test/#/clusters/99'; },
      async upgradeSimpleSolution(_p, { deployment }) {
        events.push(['upgrade', deployment]);
        return deployment === 'Edge Lifecycle Management' ? '1.67.0' : '4.4.0';
      },
      async eicDeploymentStatus(_p, { deployment }) {
        return { operation: 'Successful', version: deployment === 'Edge Lifecycle Management' ? '1.67.0' : '4.4.0' };
      },
      async checkMonitoringQuickLinks(_p, { expectAvailable, checkDashboards }) {
        events.push(['quickLinks', expectAvailable, Boolean(checkDashboards)]);
      },
      async modifyElmMonitoringAndLogging(_p, { enabled }) { events.push(['modifyML', enabled]); },
      async setConfigurationLabelsAndAnnotations(_p, opts) { events.push(['labels', opts.labelKey, opts.annotationKey]); },
      async reconcileEdgeNode() { events.push(['reconcile']); return 'Successful'; },
      async collectDiagnosticData() { events.push(['diagnostics']); return { path: join(dir, 'diagnostics.zip'), size: 123 }; },
      async isSessionExpired() { return false; },
    };
    const targetCluster = {
      async verifyPodsHealthy() { events.push(['podsHealthy']); },
      async verifyMonitoringPvcs(_ns, { expectPresent }) {
        if (!expectPresent) {
          pvcAbsentChecks += 1;
          if (pvcAbsentChecks < 2) throw new SetupError('still terminating');
          events.push(['pvcsAbsent']);
        } else {
          pvcPresentChecks += 1;
          if (pvcPresentChecks < 2) throw new SetupError('still pending');
          events.push(['pvcsBound']);
        }
      },
      async verifyNamespaceLabelsAndAnnotations() { events.push(['nsLabelsVerified']); },
    };

    const outcome = await runEdgelmSmoketestFlow({
      page,
      steps,
      inputs: { clusterName: 'demo-cluster' },
      mainNamespace: 'edgelm',
      refApp: { solution: 'EdgeLM Ref App Base (dev)', deploymentName: 'edgelm-smoketest', upgradeVersion: '4.4.0' },
      upgradeElm: true,
      runSmoketests: true,
      smoketestConfig: {
        labelKey: 'labels.example',
        labelValue: 'true',
        annotationKey: 'annotation.kubernetes.io/example',
        annotationValue: 'true',
      },
      targetCluster,
      dir,
      waitForLogin: async () => {},
      log: () => {},
      pollMs: 1,
      timeoutMs: 2000,
    });

    assert.equal(outcome, 'upgraded');
    assert.deepEqual(events, [
      ['upgrade', 'Edge Lifecycle Management'],
      ['upgrade', 'edgelm-smoketest'],
      ['podsHealthy'],
      ['quickLinks', true, true],
      ['modifyML', false],
      ['quickLinks', false, false],
      ['pvcsAbsent'],
      ['modifyML', true],
      ['quickLinks', true, false],
      ['pvcsBound'],
      ['labels', 'labels.example', 'annotation.kubernetes.io/example'],
      ['nsLabelsVerified'],
      ['reconcile'],
      ['podsHealthy'],
      ['diagnostics'],
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('runEdgelmTeardownFlow refuses mismatched ownership and otherwise deletes ref app then node', async () => {
  const page = makePage();
  const baseSteps = {
    async edgeNodeState() { page.currentUrl = 'https://elm.example.test/#/clusters/99'; return 'initialized'; },
    async edgeNodeElmId() { return '99'; },
    async isSessionExpired() { return false; },
  };

  await assert.rejects(
    () => runEdgelmTeardownFlow({
      page,
      steps: baseSteps,
      inputs: { clusterName: 'demo-cluster' },
      readNodeRecord: async () => ({ name: 'demo-cluster', elmId: '100' }),
      waitForLogin: async () => {},
      log: () => {},
    }),
    /not created by this run/,
  );

  const actions = [];
  let deleted = false;
  const outcome = await runEdgelmTeardownFlow({
    page,
    steps: {
      ...baseSteps,
      async eicDeploymentStatus() { return deleted ? null : { operation: 'Successful', version: '4.4.0' }; },
      async deleteEicDeployment(_p, { deployment }) { actions.push(['delete', deployment]); deleted = true; },
      async removeEdgeNode(_p, { clusterName }) { actions.push(['remove', clusterName]); },
    },
    inputs: { clusterName: 'demo-cluster' },
    refApp: { solution: 'EdgeLM Ref App Base (dev)', deploymentName: 'edgelm-smoketest' },
    readNodeRecord: async () => ({ name: 'demo-cluster', elmId: '99' }),
    waitForLogin: async () => {},
    log: () => {},
    pollMs: 1,
    timeoutMs: 2000,
  });

  assert.equal(outcome, 'edge-node-deleted');
  assert.deepEqual(actions, [
    ['delete', 'edgelm-smoketest'],
    ['remove', 'demo-cluster'],
  ]);
});

test('runEdgelmSmoketestFlow waits for same-version ELM operation transition before treating Successful as done', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'edgelm-transition-'));
  try {
    const events = [];
    const logs = [];
    const opSequences = {
      disable: ['Successful', 'Pending', 'Running', 'Successful'],
      enable: ['Successful', 'Running', 'Successful'],
      labels: ['Successful', 'In Progress', 'Successful'],
    };
    let phase = 'disable';
    const page = makePage();
    const steps = {
      async openEdgeNode() { page.currentUrl = 'https://elm.example.test/#/clusters/99'; },
      async checkMonitoringQuickLinks(_p, { expectAvailable }) {
        events.push(['quickLinks', expectAvailable]);
      },
      async modifyElmMonitoringAndLogging(_p, { enabled }) {
        phase = enabled ? 'enable' : 'disable';
        events.push(['modifyML', enabled]);
      },
      async setConfigurationLabelsAndAnnotations() {
        phase = 'labels';
        events.push(['labels']);
      },
      async eicDeploymentStatus() {
        const seq = opSequences[phase];
        const op = seq.length > 1 ? seq.shift() : seq[0];
        events.push(['poll', phase, op]);
        return { operation: op, version: '1.66.0-rc.3' };
      },
      async reconcileEdgeNode() { events.push(['reconcile']); return 'Successful'; },
      async collectDiagnosticData() { events.push(['diagnostics']); return { path: join(dir, 'diagnostics.zip'), size: 1 }; },
      async isSessionExpired() { return false; },
    };
    const targetCluster = {
      async verifyPodsHealthy() {},
      async verifyMonitoringPvcs() {},
      async verifyNamespaceLabelsAndAnnotations() {},
    };

    const outcome = await runEdgelmSmoketestFlow({
      page,
      steps,
      inputs: { clusterName: 'demo-cluster' },
      mainNamespace: 'edgelm',
      refApp: {},
      upgradeElm: false,
      runSmoketests: true,
      targetCluster,
      dir,
      waitForLogin: async () => {},
      log: (msg) => logs.push(msg),
      pollMs: 1,
      transitionGraceMs: 5000,
      timeoutMs: 2000,
    });

    assert.equal(outcome, 'upgraded');
    for (const [key, expected] of [
      ['disable', ['Successful', 'Pending', 'Running', 'Successful']],
      ['enable', ['Successful', 'Running', 'Successful']],
      ['labels', ['Successful', 'In Progress', 'Successful']],
    ]) {
      assert.deepEqual(
        events.filter((e) => e[0] === 'poll' && e[1] === key).map((e) => e[2]),
        expected,
      );
    }
    assert.ok(logs.some((line) => line.includes('Disable Monitoring & Logging') && line.includes('Pending')));
    assert.ok(logs.some((line) => line.includes('Re-enable Monitoring & Logging') && line.includes('Running')));
    assert.ok(logs.some((line) => line.includes('Apply Configuration labels and annotations') && line.includes('In Progress')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
