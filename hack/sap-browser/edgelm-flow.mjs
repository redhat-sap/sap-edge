// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:words domcontentloaded

import { rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { withLogin } from './elm-flow.mjs';
import { extractElmNodeId } from './elm-pages.mjs';
import { SetupError } from './inputs.mjs';
import { createTargetClusterClient } from './target-cluster.mjs';

const VALID_STATES = ['absent', 'added', 'initialized', 'eic-deployed'];
const isRunningOp = (status) => status && (
  status.operation === 'Running'
  || status.operation === 'In Progress'
  || status.operation === 'Pending'
);

function normalizeId(id) {
  return String(id).trim().toLowerCase();
}

async function gotoNodeUrl(page, url) {
  const prevId = extractElmNodeId(typeof page.url === 'function' ? page.url() : '');
  const nextId = extractElmNodeId(url);
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  if (prevId && prevId !== nextId && typeof page.reload === 'function') {
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
}

async function pollDeployment({
  page,
  steps,
  clusterName,
  deployment,
  targetVersion,
  waitForLogin,
  reopenNode,
  pollMs,
  timeoutMs,
  flowName,
  expectAbsent = false,
  requireTransition = false,
  transitionGraceMs,
  log,
}) {
  const startTime = Date.now();
  const effectiveGraceMs = transitionGraceMs ?? (requireTransition && pollMs >= 1000 ? Math.min(60000, Math.max(pollMs * 2, 30000)) : 0);
  let sawInProgress = false;
  let lastOp = undefined;
  for (;;) {
    if (Date.now() - startTime > timeoutMs) {
      throw new SetupError(`${flowName} for ${deployment} did not complete within timeout.`);
    }
    if (typeof page.reload === 'function') {
      await withLogin(page, steps, () => page.reload({ waitUntil: 'domcontentloaded' }), { waitForLogin, reopen: reopenNode });
    }
    const status = await withLogin(
      page,
      steps,
      () => steps.eicDeploymentStatus(page, { clusterName, deployment }),
      { waitForLogin, reopen: reopenNode },
    );
    const currentOp = status?.operation ?? null;
    if (currentOp !== lastOp) {
      log?.(`${flowName} (${deployment}): ${currentOp ?? 'absent'}${status?.version ? ` (${status.version})` : ''}`);
      lastOp = currentOp;
    }
    if (isRunningOp(status)) {
      sawInProgress = true;
    }
    if (expectAbsent) {
      if (status === null) return null;
    } else if (status?.operation === 'Successful' && (!targetVersion || status.version === targetVersion)) {
      if (!requireTransition || sawInProgress || (Date.now() - startTime >= effectiveGraceMs)) {
        return status;
      }
    } else if (status && !isRunningOp(status) && status.operation !== 'Successful' && status.operation !== 'Initial' && status.operation !== 'Prepared') {
      throw new SetupError(`${flowName} for ${deployment} ended with status ${status.operation}.`);
    }
    await new Promise((resolve) => setTimeout(resolve, pollMs));
  }
}

async function waitForCheck(fn, { pollMs = 10000, timeoutMs = 5 * 60 * 1000, description = 'condition', onRetry, log } = {}) {
  const deadline = Date.now() + timeoutMs;
  let lastError;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      lastError = error;
      if (Date.now() >= deadline) {
        throw lastError instanceof SetupError
          ? lastError
          : new SetupError(`Timed out waiting for ${description}.`);
      }
      log?.(`Waiting for ${description}: ${error?.message || 'retrying'}`);
      await new Promise((resolve) => setTimeout(resolve, pollMs));
      if (onRetry) await onRetry();
    }
  }
}

async function buildTargetClient(ctx) {
  if (typeof ctx.targetCluster === 'function') {
    return ctx.targetCluster();
  }
  if (ctx.targetCluster) {
    return ctx.targetCluster;
  }
  if (!ctx.loadKubeconfig) {
    throw new SetupError('No kubeconfig loader configured for EdgeLM target cluster verification.');
  }
  const kubeconfigText = await ctx.loadKubeconfig();
  return createTargetClusterClient(kubeconfigText);
}

/**
 * Stage 1: Register a non-restricted Edge Node with Monitoring & Logging,
 * run `elm init`, wait for Available, verify pods healthy, and optionally
 * deploy the reference application (at version n-1 when auto).
 */
export async function runEdgelmDeployFlow(ctx) {
  const {
    page,
    steps,
    inputs,
    clusterEdgeNodeId,
    leftoverPolicy = 'hand-over',
    dir,
    loadKubeconfig,
    fetchElm,
    elmInit,
    password,
    recordNode,
    readNodeRecord,
    onResolvedUpgradeVersion,
    waitForLogin,
    log,
    pollMs = 20000,
    timeoutMs = 30 * 60 * 1000,
  } = ctx;
  const { clusterName } = inputs;
  const mainNamespace = ctx.mainNamespace || inputs.mainNamespace || 'edgelm';
  const refApp = ctx.refApp || {};

  if (!['delete', 'hand-over'].includes(leftoverPolicy)) {
    throw new SetupError(`Unknown leftoverPolicy: ${leftoverPolicy}`);
  }

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = typeof page.url === 'function' ? page.url() : '';
    if (extractElmNodeId(url)) nodeUrl = url;
  };
  const stayOnList = async () => {};
  const reopen = async () => {
    await steps.openEdgeNode(page, clusterName);
    captureNodeUrl();
  };
  const reopenNode = async () => {
    if (nodeUrl) await gotoNodeUrl(page, nodeUrl);
    else await reopen();
  };

  let state = await withLogin(page, steps, () => steps.edgeNodeState(page, clusterName), { waitForLogin, reopen });
  log?.(`Edge Node ${clusterName} state: ${state}`);
  captureNodeUrl();

  if (!VALID_STATES.includes(state)) {
    throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
  }

  if (state !== 'absent') {
    if (leftoverPolicy === 'delete') {
      const existingId = await withLogin(page, steps, () => steps.edgeNodeId(page, clusterName), { waitForLogin, reopen: reopenNode });
      if (clusterEdgeNodeId === 'unknown') {
        throw new SetupError(`Cannot verify that existing Edge Node ${clusterName} belongs to this cluster; not deleting it.`);
      }
      if (!clusterEdgeNodeId || normalizeId(existingId) !== normalizeId(clusterEdgeNodeId)) {
        log?.(`Leftover Edge Node detected (existing ID: ${existingId}, cluster ID: ${clusterEdgeNodeId}), deleting...`);
        await withLogin(page, steps, () => steps.removeEdgeNode(page, { clusterName }), { waitForLogin, reopen: reopenNode });
        nodeUrl = null;
        state = 'absent';
      }
    } else {
      const record = await readNodeRecord(clusterName);
      const existingElmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
      if (!record || normalizeId(record.elmId) !== normalizeId(existingElmId)) {
        throw new SetupError(`Edge Node ${clusterName} exists but does not match the ownership record. Cannot proceed safely.`);
      }
    }
  }

  if (state === 'absent') {
    await withLogin(
      page,
      steps,
      () => steps.addEdgeNode(page, {
        clusterName,
        mainNamespace,
        restrictedAccess: false,
        monitoringAndLogging: true,
        highAvailability: Boolean(inputs.highAvailability),
        registry: inputs.registry ?? null,
      }),
      { waitForLogin, reopen: stayOnList },
    );
    captureNodeUrl();
    state = 'added';

    const elmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
    await recordNode({ name: clusterName, elmId });
  }

  if (state === 'added') {
    const kubeconfigContent = await loadKubeconfig();
    const kubeconfigFile = join(dir, 'edgelm-kubeconfig.yaml');
    await rm(kubeconfigFile, { force: true }).catch(() => {});
    await writeFile(kubeconfigFile, kubeconfigContent, { mode: 0o600, flag: 'wx' });

    const contextFile = await withLogin(
      page,
      steps,
      () => steps.setUpCloudConnector(page, { clusterName, kubeconfigFile, password, dir }),
      { waitForLogin, reopen: reopenNode },
    );
    const elmPath = await fetchElm(dir);
    await elmInit({ elmPath, contextFile, password, cwd: dir, log });
    if (typeof page.reload === 'function') {
      await withLogin(page, steps, () => page.reload({ waitUntil: 'domcontentloaded' }), { waitForLogin, reopen: reopenNode });
    }
  }

  await withLogin(
    page,
    steps,
    () => steps.waitForEdgeNodeAvailable(page, { clusterName, pollMs, timeoutMs, log }),
    { waitForLogin, reopen: reopenNode },
  );

  // Section 4.1: verify pods healthy in the EdgeLM main namespace.
  const targetClient = await buildTargetClient(ctx);
  await waitForCheck(
    () => targetClient.verifyPodsHealthy(mainNamespace),
    { pollMs: Math.min(pollMs, 15000), timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000), description: `${mainNamespace} pods healthy`, log },
  );
  log?.(`Verified ${mainNamespace} pods are healthy.`);

  // Section 3.1.1: optionally deploy the reference application.
  if (refApp.solution && refApp.deploymentName) {
    const status = await withLogin(
      page,
      steps,
      () => steps.eicDeploymentStatus(page, { clusterName, deployment: refApp.deploymentName, beforeDeploy: true, nodeUrl, log }),
      { waitForLogin, reopen: reopenNode },
    );
    if (!status) {
      log?.(`Deploying reference application ${refApp.solution} (${refApp.deploymentName}).`);
      const deployed = await withLogin(
        page,
        steps,
        () => steps.deploySimpleSolution(page, {
          solution: refApp.solution,
          version: refApp.installVersion || 'auto',
          deploymentName: refApp.deploymentName,
          log,
        }),
        { waitForLogin, reopen: reopenNode },
      );
      if (deployed?.upgradeVersion) {
        onResolvedUpgradeVersion?.(deployed.upgradeVersion);
      }
    } else {
      log?.(`Reference application ${refApp.deploymentName} already exists (${status.operation} ${status.version}).`);
    }

    await pollDeployment({
      page,
      steps,
      clusterName,
      deployment: refApp.deploymentName,
      waitForLogin,
      reopenNode,
      pollMs,
      timeoutMs,
      flowName: 'Reference application deployment',
      log,
    });
    log?.(`Reference application ${refApp.deploymentName} is Successful.`);
  }

  return 'deployed';
}

/**
 * Stage 2: Optional ELM upgrade (3.1.2), ref app upgrade (3.1.1), and
 * smoketests 4.1, 4.2, 4.3 (M&L off/on + PVC checks), 4.4 (labels/annotations),
 * 4.5 (Reconcile + pod check), and 4.7 (Collect Diagnostic Data zip verification).
 */
export async function runEdgelmSmoketestFlow(ctx) {
  const {
    page,
    steps,
    inputs,
    dir,
    waitForLogin,
    log,
    pollMs = 20000,
    timeoutMs = 30 * 60 * 1000,
  } = ctx;
  const { clusterName } = inputs;
  const mainNamespace = ctx.mainNamespace || inputs.mainNamespace || 'edgelm';
  const refApp = ctx.refApp || {};
  const upgradeElm = Boolean(ctx.upgradeElm);
  const runSmoketests = ctx.runSmoketests !== false;
  const smoketestConfig = ctx.smoketestConfig || {};
  const version = ctx.version || refApp.upgradeVersion || '';

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = typeof page.url === 'function' ? page.url() : '';
    if (extractElmNodeId(url)) nodeUrl = url;
  };
  const reopen = async () => {
    await steps.openEdgeNode(page, clusterName);
    captureNodeUrl();
  };
  const reopenNode = async () => {
    if (nodeUrl) await gotoNodeUrl(page, nodeUrl);
    else await reopen();
  };

  await withLogin(page, steps, reopen, { waitForLogin, reopen: async () => {} });

  // Section 3.1.2: optional Edge Lifecycle Management upgrade.
  if (upgradeElm) {
    const elmTarget = await withLogin(
      page,
      steps,
      () => steps.upgradeSimpleSolution(page, { deployment: 'Edge Lifecycle Management', version: 'auto', log }),
      { waitForLogin, reopen: reopenNode },
    );
    if (elmTarget) {
      await pollDeployment({
        page,
        steps,
        clusterName,
        deployment: 'Edge Lifecycle Management',
        targetVersion: elmTarget,
        waitForLogin,
        reopenNode,
        pollMs,
        timeoutMs,
        flowName: 'Edge Lifecycle Management upgrade',
        log,
      });
      log?.(`Edge Lifecycle Management upgraded to ${elmTarget}.`);
    }
  }

  // Section 3.1.1: reference application upgrade.
  if (refApp.solution && refApp.deploymentName && version) {
    const appTarget = await withLogin(
      page,
      steps,
      () => steps.upgradeSimpleSolution(page, { deployment: refApp.deploymentName, version, log }),
      { waitForLogin, reopen: reopenNode },
    );
    if (appTarget) {
      await pollDeployment({
        page,
        steps,
        clusterName,
        deployment: refApp.deploymentName,
        targetVersion: appTarget,
        waitForLogin,
        reopenNode,
        pollMs,
        timeoutMs,
        flowName: 'Reference application upgrade',
        log,
      });
      log?.(`Reference application ${refApp.deploymentName} upgraded to ${appTarget}.`);
    }
  }

  const targetClient = await buildTargetClient(ctx);

  // Section 4.1: verify pods healthy after upgrades.
  await targetClient.verifyPodsHealthy(mainNamespace);
  log?.(`Verified ${mainNamespace} pods healthy after upgrade stage.`);

  if (!runSmoketests) {
    return upgradeElm || Boolean(version) ? 'upgraded' : 'nothing-to-upgrade';
  }

  // Section 4.2: Monitoring & Logging Quick Links.
  await withLogin(
    page,
    steps,
    () => steps.checkMonitoringQuickLinks(page, { expectAvailable: true, checkDashboards: true, log }),
    { waitForLogin, reopen: reopenNode },
  );

  // Section 4.3: Disable Monitoring & Logging -> verify Quick Links hidden & PVCs removed ->
  // Re-enable Monitoring & Logging -> verify Quick Links visible & PVCs Bound.
  const pvcWaitMs = Math.min(timeoutMs, 5 * 60 * 1000);
  const pvcPollMs = Math.min(pollMs, 10000);

  await withLogin(
    page,
    steps,
    () => steps.modifyElmMonitoringAndLogging(page, { enabled: false, log }),
    { waitForLogin, reopen: reopenNode },
  );
  await pollDeployment({
    page,
    steps,
    clusterName,
    deployment: 'Edge Lifecycle Management',
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'Disable Monitoring & Logging',
    requireTransition: true,
    transitionGraceMs: ctx.transitionGraceMs,
    log,
  });
  const quickLinksRetryOptions = (expectAvailable) => ({
    pollMs: Math.min(pollMs, 15000),
    timeoutMs: Math.min(timeoutMs, 2 * 60 * 1000),
    description: expectAvailable ? 'Monitoring and Logging quick links visible' : 'Monitoring and Logging quick links hidden',
    onRetry: async () => {
      if (typeof page.reload === 'function' && !String(page.url?.() ?? '').startsWith('about:')) {
        await withLogin(page, steps, () => page.reload({ waitUntil: 'domcontentloaded' }), { waitForLogin, reopen: reopenNode });
      }
    },
    log,
  });

  await waitForCheck(
    () => withLogin(
      page,
      steps,
      () => steps.checkMonitoringQuickLinks(page, { expectAvailable: false, log }),
      { waitForLogin, reopen: reopenNode },
    ),
    quickLinksRetryOptions(false),
  );
  await waitForCheck(
    () => targetClient.verifyMonitoringPvcs(mainNamespace, { expectPresent: false }),
    { pollMs: pvcPollMs, timeoutMs: pvcWaitMs, description: 'monitoring/logging PVCs deleted', log },
  );
  log?.('Verified Monitoring & Logging disabled and PVCs removed.');

  await withLogin(
    page,
    steps,
    () => steps.modifyElmMonitoringAndLogging(page, { enabled: true, log }),
    { waitForLogin, reopen: reopenNode },
  );
  await pollDeployment({
    page,
    steps,
    clusterName,
    deployment: 'Edge Lifecycle Management',
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'Re-enable Monitoring & Logging',
    requireTransition: true,
    transitionGraceMs: ctx.transitionGraceMs,
    log,
  });
  await waitForCheck(
    () => withLogin(
      page,
      steps,
      () => steps.checkMonitoringQuickLinks(page, { expectAvailable: true, log }),
      { waitForLogin, reopen: reopenNode },
    ),
    quickLinksRetryOptions(true),
  );
  await waitForCheck(
    () => targetClient.verifyMonitoringPvcs(mainNamespace, { expectPresent: true }),
    { pollMs: pvcPollMs, timeoutMs: pvcWaitMs, description: 'monitoring/logging PVCs Bound', log },
  );
  log?.('Verified Monitoring & Logging re-enabled and PVCs Bound.');

  // Section 4.4: Annotations & Labels.
  const labelKey = smoketestConfig.labelKey || 'labels.edgelm-test';
  const labelValue = smoketestConfig.labelValue || 'true';
  const annotationKey = smoketestConfig.annotationKey || 'annotation.kubernetes.io/edgelm-test';
  const annotationValue = smoketestConfig.annotationValue || 'true';

  await withLogin(
    page,
    steps,
    () => steps.setConfigurationLabelsAndAnnotations(page, { labelKey, labelValue, annotationKey, annotationValue, log }),
    { waitForLogin, reopen: reopenNode },
  );
  await pollDeployment({
    page,
    steps,
    clusterName,
    deployment: 'Edge Lifecycle Management',
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'Apply Configuration labels and annotations',
    requireTransition: true,
    transitionGraceMs: ctx.transitionGraceMs,
    log,
  });
  await waitForCheck(
    () => targetClient.verifyNamespaceLabelsAndAnnotations({
      mainNamespace,
      labelKey,
      labelValue,
      annotationKey,
      annotationValue,
    }),
    { pollMs: pvcPollMs, timeoutMs: pvcWaitMs, description: 'EdgeLM namespace labels and annotations', log },
  );
  log?.('Verified Configuration labels and annotations on EdgeLM namespaces.');

  // Section 4.5: Reconcile + healthy pod check.
  await withLogin(
    page,
    steps,
    () => steps.reconcileEdgeNode(page, { pollMs: Math.min(pollMs, 10000), timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000), log }),
    { waitForLogin, reopen: reopenNode },
  );
  await targetClient.verifyPodsHealthy(mainNamespace);
  log?.(`Verified ${mainNamespace} pods healthy after Reconcile.`);

  // Section 4.7: Collect Diagnostic Data (verify downloadable valid zip, no S3 upload).
  await withLogin(
    page,
    steps,
    () => steps.collectDiagnosticData(page, { dir, pollMs: Math.min(pollMs, 10000), timeoutMs: Math.min(timeoutMs, 10 * 60 * 1000), log }),
    { waitForLogin, reopen: reopenNode },
  );

  return 'upgraded';
}

/**
 * Stage 3: Verify ownership, delete the reference application (if present),
 * and remove the Edge Node.
 */
export async function runEdgelmTeardownFlow(ctx) {
  const {
    page,
    steps,
    inputs,
    readNodeRecord,
    waitForLogin,
    log,
    pollMs = 20000,
    timeoutMs = 30 * 60 * 1000,
  } = ctx;
  const { clusterName } = inputs;
  const refApp = ctx.refApp || {};
  const listUrl = typeof page.url === 'function' ? page.url() : '';

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = typeof page.url === 'function' ? page.url() : '';
    if (extractElmNodeId(url)) nodeUrl = url;
  };
  const reopen = async () => {
    await steps.openEdgeNode(page, clusterName);
    captureNodeUrl();
  };
  const reopenNode = async () => {
    if (nodeUrl) await gotoNodeUrl(page, nodeUrl);
    else await reopen();
  };

  const state = await withLogin(page, steps, () => steps.edgeNodeState(page, clusterName), { waitForLogin, reopen });
  captureNodeUrl();
  if (!VALID_STATES.includes(state)) {
    throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
  }
  if (state === 'absent') {
    return 'nothing-to-delete';
  }

  const verifyOwnership = async (expectedId) => {
    const record = await readNodeRecord(clusterName);
    const id = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
    const currentId = normalizeId(id ?? '');
    if (!currentId || record?.name !== clusterName || normalizeId(record.elmId) !== currentId
        || (expectedId && expectedId !== currentId)) {
      throw new SetupError('The Edge Node was not created by this run; remove it by hand');
    }
    return currentId;
  };

  const expectedId = await verifyOwnership();

  if (refApp.solution && refApp.deploymentName) {
    const status = await withLogin(
      page,
      steps,
      () => steps.eicDeploymentStatus(page, { clusterName, deployment: refApp.deploymentName }),
      { waitForLogin, reopen: reopenNode },
    );
    if (status) {
      log?.(`Deleting reference application ${refApp.deploymentName}.`);
      await withLogin(
        page,
        steps,
        () => steps.deleteEicDeployment(page, { clusterName, deployment: refApp.deploymentName }),
        { waitForLogin, reopen: reopenNode },
      );
      await pollDeployment({
        page,
        steps,
        clusterName,
        deployment: refApp.deploymentName,
        waitForLogin,
        reopenNode,
        pollMs,
        timeoutMs,
        flowName: 'Reference application deletion',
        expectAbsent: true,
        log,
      });
    }
  }

  await verifyOwnership(expectedId);
  await steps.removeEdgeNode(page, { clusterName, listUrl, pollMs, timeoutMs });
  return 'edge-node-deleted';
}
