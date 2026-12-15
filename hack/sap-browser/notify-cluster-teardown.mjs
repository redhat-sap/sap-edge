// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { pathToFileURL } from 'node:url';
import { inClusterReader } from './cluster-reader.mjs';
import { waitForApprovalGate } from './milestones.mjs';
import { slackNotifier } from './slack.mjs';

// A cluster-only run never launches the browser that normally sends this reminder.
export async function notifyClusterTeardown(env, { read, post, logError = console.warn,
  signal = AbortSignal.timeout(120000), intervalMs = 3000 } = {}) {
  const { SAP_BROWSER_SLACK_WEBHOOK: webhook, PLATFORM: platform, CLUSTER_NAME: clusterName,
    PIPELINE_RUN: pipelineRun, PIPELINE_RUN_UID: pipelineRunUID } = env;
  if (!webhook) return;
  const validName = /^[a-z0-9][a-z0-9.-]*$/i;
  if (!['aro-hcp', 'aro', 'rosa'].includes(platform) || !pipelineRunUID
      || !validName.test(clusterName ?? '') || !validName.test(pipelineRun ?? '')) {
    logError('Skipping teardown reminder due to invalid cluster or run identifiers.');
    return;
  }
  try {
    const state = await waitForApprovalGate(read ?? inClusterReader(env.PIPELINE_NAMESPACE), {
      pipelineRun, pipelineRunUID, approvalTaskName: 'approval-teardown',
      waitForPending: true, intervalMs, signal,
    });
    if (state !== 'pending') return;
    const notify = slackNotifier({
      webhook, memberId: env.SAP_BROWSER_SLACK_MEMBER_ID, platform, clusterName, pipelineRun,
      deploymentPrefix: 'pr-' + env.PR_NUMBER, logError, post,
    });
    await notify('teardown', 'cluster-only');
  } catch {
    logError('Could not confirm pending teardown approval. Check the PipelineRun and runner permissions.');
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await notifyClusterTeardown(process.env);
}
