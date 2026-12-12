// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { setTimeout as delay } from 'node:timers/promises';
import { SetupError } from './inputs.mjs';

const STOPPING_REASONS = ['PipelineRunStopping', 'CancelledRunningFinally', 'StoppedRunningFinally', 'Cancelled'];

function assertAborted(signal) {
  if (signal?.aborted) {
    throw signal.reason || new Error('Wait aborted');
  }
}

function readRunInfo(run, pipelineRunUID) {
  if (run.metadata?.uid !== pipelineRunUID) {
    throw new SetupError('PipelineRun UID does not match the expected run.');
  }
  const succeededCondition = run.status?.conditions?.find((cond) => cond.type === 'Succeeded');
  const stoppingReason = succeededCondition?.status === 'Unknown' && STOPPING_REASONS.includes(succeededCondition.reason)
    ? succeededCondition.reason
    : null;
  const runFinished = Boolean(
    succeededCondition && (succeededCondition.status === 'True' || succeededCondition.status === 'False')
  );
  return { stoppingReason, runFinished };
}

async function sleepWithAbort(intervalMs, signal) {
  try {
    if (signal) {
      await delay(intervalMs, undefined, { signal });
    } else {
      await delay(intervalMs);
    }
  } catch (e) {
    if (signal?.aborted) {
      throw signal.reason || new Error('Wait aborted');
    }
    throw e;
  }
}

export async function waitForPipelineTask(read, {
  pipelineRun,
  pipelineRunUID,
  pipelineTaskName,
  signal,
  intervalMs = 15000,
  onWait,
} = {}) {
  while (true) {
    assertAborted(signal);
    const run = await read('pipelinerun', pipelineRun);
    assertAborted(signal);

    const { stoppingReason, runFinished } = readRunInfo(run, pipelineRunUID);

    if (run.status?.skippedTasks?.some((task) => task.name === pipelineTaskName)) {
      throw new SetupError(`Pipeline task ${pipelineTaskName} was skipped.`);
    }
    if (stoppingReason) {
      throw new SetupError(`PipelineRun is stopping: ${stoppingReason}`);
    }

    const taskRef = run.status?.childReferences?.find((child) =>
      child.pipelineTaskName === pipelineTaskName && child.kind === 'TaskRun');

    if (!taskRef && runFinished) {
      throw new SetupError(`PipelineRun finished without creating pipeline task: ${pipelineTaskName}`);
    }

    if (taskRef) {
      const task = await read('taskrun', taskRef.name);
      assertAborted(signal);

      const ownedByRun = task.metadata?.ownerReferences?.some((owner) => owner.uid === pipelineRunUID);
      if (!ownedByRun) {
        throw new SetupError('TaskRun does not belong to the expected PipelineRun.');
      }

      const condition = task.status?.conditions?.find((cond) => cond.type === 'Succeeded');
      if (condition?.status === 'True') {
        return;
      }
      if (condition?.status === 'False') {
        throw new SetupError(`Pipeline task ${pipelineTaskName} failed.`);
      }
    }

    if (onWait) {
      await onWait();
    }
    await sleepWithAbort(intervalMs, signal);
  }
}

export async function waitForApprovalGate(read, {
  pipelineRun,
  pipelineRunUID,
  approvalTaskName,
  signal,
  intervalMs = 15000,
  onWait,
  waitForPending = false,
} = {}) {
  while (true) {
    assertAborted(signal);
    const run = await read('pipelinerun', pipelineRun);
    assertAborted(signal);

    const { stoppingReason, runFinished } = readRunInfo(run, pipelineRunUID);
    if (stoppingReason) {
      return 'run-stopping';
    }
    if (run.status?.skippedTasks?.some((task) => task.name === approvalTaskName)) {
      return 'skipped';
    }

    const childRef = run.status?.childReferences?.find((child) =>
      child.pipelineTaskName === approvalTaskName && child.kind === 'CustomRun');

    if (!childRef && runFinished) {
      return 'run-finished';
    }

    if (childRef) {
      const customRun = await read('customrun', childRef.name);
      assertAborted(signal);

      const ownedByRun = customRun.metadata?.ownerReferences?.some((owner) => owner.uid === pipelineRunUID);
      if (!ownedByRun) {
        throw new SetupError('CustomRun does not belong to the expected PipelineRun.');
      }

      const condition = customRun.status?.conditions?.find((cond) => cond.type === 'Succeeded');
      if (condition?.status === 'True') {
        return 'approved';
      }
      if (condition?.status === 'False') {
        return 'rejected';
      }
      if (waitForPending) {
        return 'pending';
      }
    }

    if (onWait) {
      await onWait();
    }
    await sleepWithAbort(intervalMs, signal);
  }
}

export async function getTaskRunState(read, {
  pipelineRun,
  pipelineRunUID,
  pipelineTaskName,
} = {}) {
  const run = await read('pipelinerun', pipelineRun);
  const { stoppingReason, runFinished } = readRunInfo(run, pipelineRunUID);
  if (stoppingReason) {
    return 'run-stopping';
  }
  if (run.status?.skippedTasks?.some((task) => task.name === pipelineTaskName)) {
    return 'skipped';
  }
  const taskRef = run.status?.childReferences?.find((child) =>
    child.pipelineTaskName === pipelineTaskName && child.kind === 'TaskRun');
  if (!taskRef) {
    return runFinished ? 'run-finished' : 'pending';
  }
  const task = await read('taskrun', taskRef.name);
  const ownedByRun = task.metadata?.ownerReferences?.some((owner) => owner.uid === pipelineRunUID);
  if (!ownedByRun) {
    throw new SetupError('TaskRun does not belong to the expected PipelineRun.');
  }
  const condition = task.status?.conditions?.find((cond) => cond.type === 'Succeeded');
  if (condition?.status === 'True') {
    return 'succeeded';
  }
  if (condition?.status === 'False') {
    return 'failed';
  }
  return 'pending';
}
