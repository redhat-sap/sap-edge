// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import test from 'node:test';
import { notifyClusterTeardown } from './notify-cluster-teardown.mjs';

const env = {
  SAP_BROWSER_SLACK_WEBHOOK: 'https://hooks.slack.com/services/example',
  PIPELINE_RUN: 'run-1', PIPELINE_RUN_UID: 'uid-1', CLUSTER_NAME: 'demo-1', PLATFORM: 'aro-hcp', PR_NUMBER: '42',
};

function setup() {
  const messages = [];
  const warnings = [];
  const run = {
    metadata: { uid: 'uid-1' },
    status: { childReferences: [{ kind: 'CustomRun', name: 'child', pipelineTaskName: 'approval-teardown' }] },
  };
  const gate = {
    metadata: { ownerReferences: [{ uid: 'uid-1' }] },
    status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] },
  };
  const deps = {
    intervalMs: 1, signal: AbortSignal.timeout(1000),
    read: async (kind, name) => ({ 'pipelinerun/run-1': run, 'customrun/child': gate })[kind + '/' + name],
    post: async (_, request) => { messages.push(JSON.parse(request.body).text); return { ok: true }; },
    logError: warning => warnings.push(warning),
  };
  return { messages, warnings, run, gate, deps };
}

test('cluster-only reminder waits for confirmed pending status and sends once without a browser URL', async () => {
  const { deps, messages, warnings } = setup();
  const read = deps.read;
  let polls = 0;
  deps.read = async (kind, name) => {
    const obj = await read(kind, name);
    if (kind === 'customrun' && ++polls === 1) return { metadata: obj.metadata };
    return obj;
  };
  await notifyClusterTeardown(env, deps);
  assert.equal(polls, 2);
  assert.equal(messages.length, 1);
  assert.match(messages[0], /approval-teardown.*ARO HCP.*demo-1.*PR #42.*run-1/s);
  assert.doesNotMatch(messages[0], /https|VNC/);
  assert.deepEqual(warnings, []);
});

test('completed, cancelled, skipped or unrelated approvals never send reminders', async () => {
  for (const change of [
    ({ gate }) => { gate.status.conditions[0].status = 'True'; },
    ({ gate }) => { gate.status.conditions[0].status = 'False'; },
    ({ run }) => { run.status.skippedTasks = [{ name: 'approval-teardown' }]; },
    ({ run }) => { run.status.conditions = [{ type: 'Succeeded', status: 'True' }]; },
    ({ run }) => { run.status.conditions = [{ type: 'Succeeded', status: 'Unknown', reason: 'Cancelled' }]; },
    ({ run }) => { run.metadata.uid = 'other'; },
    ({ gate }) => { gate.metadata.ownerReferences[0].uid = 'other'; },
  ]) {
    const state = setup();
    change(state);
    await notifyClusterTeardown(env, state.deps);
    assert.deepEqual(state.messages, []);
  }
});

test('missing webhook, invalid identifiers and notification errors are safe', async () => {
  const { deps, messages, warnings } = setup();
  await notifyClusterTeardown({ ...env, SAP_BROWSER_SLACK_WEBHOOK: '' }, deps);
  await notifyClusterTeardown({ ...env, CLUSTER_NAME: '<!channel>' }, deps);
  deps.post = async () => { throw new Error(env.SAP_BROWSER_SLACK_WEBHOOK); };
  await notifyClusterTeardown(env, deps);
  assert.equal(warnings.length, 2);
  assert.doesNotMatch(warnings.join(' '), /hooks.slack.com|<!channel>/);
  assert.deepEqual(messages, []);
});
