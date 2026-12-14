// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { SetupError } from './inputs.mjs';
import { approveApprovalGate, waitForApprovalGate, waitForPipelineTask, getTaskRunState } from './milestones.mjs';

const successfulTask = {
  metadata: { ownerReferences: [{ uid: 'run-uid' }] },
  status: { conditions: [{ type: 'Succeeded', status: 'True' }] },
};

const failedTask = {
  metadata: { ownerReferences: [{ uid: 'run-uid' }] },
  status: { conditions: [{ type: 'Succeeded', status: 'False' }] },
};

const runWithTask = (taskName = 'generate-sa-based-kubeconfig') => ({
  metadata: { uid: 'run-uid' },
  status: {
    childReferences: [
      { name: 'task-1', kind: 'TaskRun', pipelineTaskName: taskName },
    ],
  },
});

const runWithoutTask = {
  metadata: { uid: 'run-uid' },
  status: {
    conditions: [{ type: 'Succeeded', status: 'True' }],
    childReferences: [],
  },
};

test('resolves_after_success', async () => {
  let calls = 0;
  const reader = async (kind, name) => {
    calls++;
    if (kind === 'pipelinerun' && name === 'run-1') return runWithTask();
    if (kind === 'taskrun' && name === 'task-1') {
      // Simulate task completing after a few polls
      if (calls < 3) {
        return {
          metadata: { ownerReferences: [{ uid: 'run-uid' }] },
          status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] },
        };
      }
      return successfulTask;
    }
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };

  await waitForPipelineTask(reader, {
    pipelineRun: 'run-1',
    pipelineRunUID: 'run-uid',
    pipelineTaskName: 'generate-sa-based-kubeconfig',
    intervalMs: 10,
  });

  assert.ok(calls >= 3);
});

test('rejects_on_failure', async () => {
  const reader = async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') return runWithTask();
    if (kind === 'taskrun' && name === 'task-1') return failedTask;
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };

  await assert.rejects(
    waitForPipelineTask(reader, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      pipelineTaskName: 'generate-sa-based-kubeconfig',
      intervalMs: 10,
    }),
    /failed|False/i
  );
});

test('rejects_when_run_finished_without_task', async () => {
  const reader = async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') return runWithoutTask;
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };

  await assert.rejects(
    waitForPipelineTask(reader, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      pipelineTaskName: 'generate-sa-based-kubeconfig',
      intervalMs: 10,
    }),
    /finished without.*generate-sa-based-kubeconfig/i
  );
});

test('honors_abort', async () => {
  const abort = new AbortController();
  const reason = new Error('Test abort reason');
  const reader = async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') return runWithTask();
    if (kind === 'taskrun' && name === 'task-1') {
      return {
        metadata: { ownerReferences: [{ uid: 'run-uid' }] },
        status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] },
      };
    }
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };

  const waitPromise = waitForPipelineTask(reader, {
    pipelineRun: 'run-1',
    pipelineRunUID: 'run-uid',
    pipelineTaskName: 'generate-sa-based-kubeconfig',
    signal: abort.signal,
    intervalMs: 100,
  });

  // Abort after a short delay (during the wait)
  await delay(20);
  abort.abort(reason);

  await assert.rejects(waitPromise, (e) => e === reason);
});

test('rejects_when_task_skipped', async () => {
  const reader = async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') {
      return {
        metadata: { uid: 'run-uid' },
        status: {
          skippedTasks: [{ name: 'generate-sa-based-kubeconfig' }],
          childReferences: [],
        },
      };
    }
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };

  await assert.rejects(
    waitForPipelineTask(reader, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      pipelineTaskName: 'generate-sa-based-kubeconfig',
      intervalMs: 10,
    }),
    /skipped/i
  );
});

test('rejects_when_run_stopping', async () => {
  // The Succeeded=Unknown reasons Tekton sets while a run is stopped or cancelled
  // (PipelineRunStopping, then CancelledRunningFinally / StoppedRunningFinally
  // while finally tasks run), and Cancelled
  const runWith = (reason) => async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') {
      return {
        metadata: { uid: 'run-uid' },
        status: {
          conditions: [{ type: 'Succeeded', status: 'Unknown', reason }],
          childReferences: [],
        },
      };
    }
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };
  for (const reason of ['PipelineRunStopping', 'CancelledRunningFinally', 'StoppedRunningFinally', 'Cancelled']) {
    await assert.rejects(
      waitForPipelineTask(runWith(reason), {
        pipelineRun: 'run-1',
        pipelineRunUID: 'run-uid',
        pipelineTaskName: 'generate-sa-based-kubeconfig',
        intervalMs: 10,
        // An unrecognized reason would wait forever
        signal: AbortSignal.timeout(2000),
      }),
      (error) => error instanceof SetupError && error.message === `PipelineRun is stopping: ${reason}`,
      `Should reject for reason: ${reason}`
    );
  }
  // Names Tekton does not set (and Running) keep the wait going
  for (const reason of ['Running', 'Stopping', 'CancelledRunFinally', 'StoppedRunFinally']) {
    await assert.rejects(
      waitForPipelineTask(runWith(reason), {
        pipelineRun: 'run-1',
        pipelineRunUID: 'run-uid',
        pipelineTaskName: 'generate-sa-based-kubeconfig',
        intervalMs: 5,
        signal: AbortSignal.timeout(60),
      }),
      (error) => error?.name === 'TimeoutError',
      `Should keep waiting for reason: ${reason}`
    );
  }
});

test('approval_gate_approved_and_rejected', async () => {
  for (const [status, expected] of [['True', 'approved'], ['False', 'rejected']]) {
    let calls = 0;
    const reader = async (kind, name) => {
      calls++;
      if (kind === 'pipelinerun' && name === 'run-1') {
        return {
          metadata: { uid: 'run-uid' },
          status: {
            childReferences: calls < 3
              ? []
              : [{ name: 'gate-run-1', kind: 'CustomRun', pipelineTaskName: 'approval-teardown' }],
          },
        };
      }
      if (kind === 'customrun' && name === 'gate-run-1') {
        return {
          metadata: { ownerReferences: [{ uid: 'run-uid' }] },
          status: { conditions: [{ type: 'Succeeded', status }] },
        };
      }
      throw new Error(`Unexpected read: ${kind}/${name}`);
    };
    let waits = 0;
    const result = await waitForApprovalGate(reader, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      approvalTaskName: 'approval-teardown',
      intervalMs: 5,
      onWait: () => { waits++; },
    });
    assert.equal(result, expected);
    assert.ok(waits >= 2);
  }
});

test('approval_gate_wait_for_pending_returns_when_customrun_starts', async () => {
  const reader = async (kind, name) => {
    if (kind === 'pipelinerun' && name === 'run-1') {
      return {
        metadata: { uid: 'run-uid' },
        status: {
          childReferences: [{ name: 'gate-run-2', kind: 'CustomRun', pipelineTaskName: 'approval-second-test-round' }],
        },
      };
    }
    if (kind === 'customrun' && name === 'gate-run-2') {
      return {
        metadata: { ownerReferences: [{ uid: 'run-uid' }] },
        status: { conditions: [{ type: 'Succeeded', status: 'Unknown', reason: 'Pending' }] },
      };
    }
    throw new Error(`Unexpected read: ${kind}/${name}`);
  };
  assert.equal(
    await waitForApprovalGate(reader, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      approvalTaskName: 'approval-second-test-round',
      waitForPending: true,
      intervalMs: 5,
    }),
    'pending'
  );
});

test('approval_gate_skipped_stopping_and_finished', async () => {
  const skipped = await waitForApprovalGate(async () => ({
    metadata: { uid: 'run-uid' },
    status: { skippedTasks: [{ name: 'approval-teardown' }], childReferences: [] },
  }), { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 5 });
  assert.equal(skipped, 'skipped');

  for (const reason of ['PipelineRunStopping', 'CancelledRunningFinally', 'StoppedRunningFinally', 'Cancelled']) {
    const stopping = await waitForApprovalGate(async () => ({
      metadata: { uid: 'run-uid' },
      status: { conditions: [{ type: 'Succeeded', status: 'Unknown', reason }], childReferences: [] },
    }), { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 5 });
    assert.equal(stopping, 'run-stopping');
  }

  const finished = await waitForApprovalGate(async () => ({
    metadata: { uid: 'run-uid' },
    status: { conditions: [{ type: 'Succeeded', status: 'False' }], childReferences: [] },
  }), { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 5 });
  assert.equal(finished, 'run-finished');
});

test('approval_gate_validates_uid_owner_and_abort', async () => {
  await assert.rejects(
    waitForApprovalGate(async () => ({ metadata: { uid: 'other-uid' } }), {
      pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 5,
    }),
    /UID/
  );

  await assert.rejects(
    waitForApprovalGate(async (kind) => {
      if (kind === 'pipelinerun') {
        return {
          metadata: { uid: 'run-uid' },
          status: { childReferences: [{ name: 'gate-run-1', kind: 'CustomRun', pipelineTaskName: 'approval-teardown' }] },
        };
      }
      return { metadata: { ownerReferences: [{ uid: 'other-uid' }] }, status: {} };
    }, { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 5 }),
    /CustomRun does not belong/
  );

  const abort = new AbortController();
  const reason = new Error('aborted');
  const wait = waitForApprovalGate(async () => ({ metadata: { uid: 'run-uid' }, status: { childReferences: [] } }), {
    pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'approval-teardown', intervalMs: 100, signal: abort.signal,
  });
  await delay(15);
  abort.abort(reason);
  await assert.rejects(wait, (err) => err === reason);
});

test('get_task_run_state', async () => {
  assert.equal(await getTaskRunState(async () => ({
    metadata: { uid: 'run-uid' },
    status: { conditions: [{ type: 'Succeeded', status: 'Unknown', reason: 'PipelineRunStopping' }] },
  }), { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', pipelineTaskName: 'watch-eic-upgrade-resources' }), 'run-stopping');

  assert.equal(await getTaskRunState(async (kind) => {
    if (kind === 'pipelinerun') {
      return {
        metadata: { uid: 'run-uid' },
        status: { childReferences: [{ name: 'watch-1', kind: 'TaskRun', pipelineTaskName: 'watch-eic-upgrade-resources' }] },
      };
    }
    return successfulTask;
  }, { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', pipelineTaskName: 'watch-eic-upgrade-resources' }), 'succeeded');

  assert.equal(await getTaskRunState(async () => ({
    metadata: { uid: 'run-uid' },
    status: { childReferences: [] },
  }), { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', pipelineTaskName: 'watch-eic-upgrade-resources' }), 'pending');
});

test('approve_approval_gate_patches_approver_and_handles_edge_cases', async () => {
  const approverName = 'system:serviceaccount:sap-edge-ci:hcp-sap-browser-runner';
  const patches = [];
  let approvalTaskAttempts = 0;

  const client = {
    async get(kind, name) {
      if (kind === 'pipelinerun' && name === 'run-1') {
        return {
          metadata: { uid: 'run-uid' },
          status: {
            childReferences: [{ name: 'cr-gate-1', kind: 'CustomRun', pipelineTaskName: 'approval-elm-eic-iflow-deployed' }],
          },
        };
      }
      if (kind === 'customrun' && name === 'cr-gate-1') {
        return {
          metadata: { ownerReferences: [{ uid: 'run-uid' }] },
          status: { conditions: [{ type: 'Succeeded', status: 'Unknown', reason: 'Pending' }] },
        };
      }
      if (kind === 'approvaltask' && name === 'cr-gate-1') {
        approvalTaskAttempts++;
        if (approvalTaskAttempts === 1) {
          throw new SetupError('Cannot read approvaltask/cr-gate-1.');
        }
        return {
          spec: {
            approvers: [
              { name: 'mjiao', type: 'User', input: 'pending' },
              { name: approverName, type: 'User', input: 'pending' },
            ],
          },
        };
      }
      throw new Error(`Unexpected get: ${kind}/${name}`);
    },
    async patch(kind, name, body, opts) {
      patches.push({ kind, name, body, opts });
      return {};
    },
  };

  assert.equal(
    await approveApprovalGate(client, {
      pipelineRun: 'run-1',
      pipelineRunUID: 'run-uid',
      approvalTaskName: 'approval-elm-eic-iflow-deployed',
      approverName,
      retryAttempts: 3,
      retryDelayMs: 5,
    }),
    'approved',
  );
  assert.equal(approvalTaskAttempts, 2);
  assert.deepEqual(patches, [{
    kind: 'approvaltask',
    name: 'cr-gate-1',
    body: [{ op: 'replace', path: '/spec/approvers/1/input', value: 'approve' }],
    opts: { contentType: 'application/json-patch+json' },
  }]);

  // Already approved via CustomRun
  assert.equal(
    await approveApprovalGate({
      async get(kind) {
        if (kind === 'pipelinerun') return { metadata: { uid: 'run-uid' }, status: { childReferences: [{ name: 'cr-gate-1', kind: 'CustomRun', pipelineTaskName: 'gate' }] } };
        return { metadata: { ownerReferences: [{ uid: 'run-uid' }] }, status: { conditions: [{ type: 'Succeeded', status: 'True' }] } };
      },
    }, { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'gate', approverName }),
    'already-approved',
  );

  // Already rejected via CustomRun
  assert.equal(
    await approveApprovalGate({
      async get(kind) {
        if (kind === 'pipelinerun') return { metadata: { uid: 'run-uid' }, status: { childReferences: [{ name: 'cr-gate-1', kind: 'CustomRun', pipelineTaskName: 'gate' }] } };
        return { metadata: { ownerReferences: [{ uid: 'run-uid' }] }, status: { conditions: [{ type: 'Succeeded', status: 'False' }] } };
      },
    }, { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'gate', approverName }),
    'already-rejected',
  );

  // Missing approver throws SetupError
  await assert.rejects(
    approveApprovalGate({
      async get(kind) {
        if (kind === 'pipelinerun') return { metadata: { uid: 'run-uid' }, status: { childReferences: [{ name: 'cr-gate-1', kind: 'CustomRun', pipelineTaskName: 'gate' }] } };
        if (kind === 'customrun') return { metadata: { ownerReferences: [{ uid: 'run-uid' }] }, status: { conditions: [{ type: 'Succeeded', status: 'Unknown' }] } };
        return { spec: { approvers: [{ name: 'mjiao', input: 'pending' }] } };
      },
    }, { pipelineRun: 'run-1', pipelineRunUID: 'run-uid', approvalTaskName: 'gate', approverName }),
    /not listed/,
  );
});
