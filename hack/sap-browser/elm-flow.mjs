// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { SetupError } from './inputs.mjs';
import { uploadBundle } from './s3.mjs';

const VALID_STATES = ['absent', 'added', 'initialized', 'eic-deployed'];

function normalizeId(id) {
  return String(id).trim().toLowerCase();
}

export async function withLogin(page, steps, fn, { waitForLogin, reopen }) {
  try {
    return await fn();
  } catch (error) {
    if (await steps.isSessionExpired(page)) {
      await waitForLogin();
      await reopen();
      return await fn();
    }
    throw error;
  }
}

async function pollCellStatuses({ page, steps, cells, clusterName, statusReader, isComplete, isPending, waitForLogin, reopenNode, pollMs, timeoutMs, flowName, onRound }) {
  const startTime = Date.now();
  let complete = false;
  let lastStatuses = null;

  while (!complete) {
    if (Date.now() - startTime > timeoutMs) {
      // Compute pending cells from last round's statuses (finding 2)
      const pending = cells.filter((cell, i) => {
        if (isPending) {
          return isPending(cells, lastStatuses, i);
        } else if (isComplete) {
          return !isComplete(cells, lastStatuses || [], i);
        } else {
          // No way to determine pending - list all
          return true;
        }
      }).map(cell => cell.deployment).join(', ');
      throw new SetupError(`${flowName} did not complete for all cells (${pending}) within timeout.`);
    }

    // Reload the node page before polling
    await withLogin(page, steps, () => page.reload(), { waitForLogin, reopen: reopenNode });

    // Read status for each cell sequentially
    const statuses = [];
    for (const cell of cells) {
      const status = await withLogin(page, steps, () => statusReader(cell), { waitForLogin, reopen: reopenNode });
      statuses.push(status);
    }

    lastStatuses = statuses;

    // Call per-round callback if provided (for custom logic like Prepared handling)
    if (onRound) {
      complete = await onRound(statuses);
    } else {
      // Check if all cells are complete
      complete = cells.every((cell, i) => isComplete(cells, statuses, i));
    }

    if (!complete) {
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
  }
}

// The package path and artifact status table both use single identifiers.
export function parseArtifacts(raw) {
  const hint = 'Set sap-browser-config.artifacts to a nonempty JSON array of {pkg, artifact} identifiers with unique artifact names.';
  let items;
  try {
    items = JSON.parse(raw);
  } catch {
    throw new SetupError(hint);
  }
  const valid = value => typeof value === 'string' && /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(value)
    && !Object.hasOwn(Object.prototype, value);
  if (!Array.isArray(items) || !items.length ||
      items.some(item => !valid(item?.pkg) || !valid(item?.artifact)) ||
      new Set(items.map(item => item.artifact)).size !== items.length) {
    throw new SetupError(hint);
  }
  return items;
}

export async function runIntegrationFlow({
  artifacts,
  page,
  steps,
  isSteps,
  cells,
  waitForLogin,
  log,
  pollMs,
  timeoutMs,
  artifactAttemptTimeoutMs = 5 * 60 * 1000,
  maxArtifactAttempts = 3,
}) {
  // Navigate to Integration Suite home page
  const origin = new URL(page.url()).origin;
  await page.goto(`${origin}/shell/home`);

  const reopenIS = async () => {
    await page.goto(`${origin}/shell/home`);
  };

  // Deploy keystore to all runtimes
  const runtimes = cells.map(cell => cell.deployment);
  log?.(`Deploying keystore to runtimes: ${runtimes.join(', ')}.`);
  await withLogin(page, steps, () => isSteps.deployKeystore(page, { runtimes }), { waitForLogin, reopen: reopenIS });

  // Per cell: wait for runtime ready, check existing states, and deploy each artifact one by one.
  for (const cell of cells) {
    const startTime = Date.now();
    let loggedWait = false;
    while (!(await withLogin(page, steps, () => isSteps.runtimeReady(page, { deployment: cell.deployment }), { waitForLogin, reopen: reopenIS }))) {
      if (!loggedWait) {
        log?.(`Waiting for runtime ${cell.deployment} Connectivity / Default Virtual Host to become Available.`);
        loggedWait = true;
      }
      if (Date.now() - startTime > timeoutMs) {
        throw new SetupError(`Runtime ${cell.deployment} did not become ready within timeout.`);
      }
      await new Promise(resolve => setTimeout(resolve, pollMs));
    }
    log?.(`Runtime ${cell.deployment} is ready.`);

    const overallDeadline = Date.now() + timeoutMs;
    const attemptBudgetMs = Math.min(artifactAttemptTimeoutMs, timeoutMs);
    const errorGraceMs = Math.min(30000, Math.max(pollMs * 2, 0));

    let states = await withLogin(page, steps, () => isSteps.artifactStates(page, { deployment: cell.deployment, artifacts }), { waitForLogin, reopen: reopenIS });

    for (const { pkg, artifact } of artifacts) {
      if (states?.[artifact] === 'Started') {
        log?.(`Artifact ${artifact} is already Started on ${cell.deployment}; skipping deploy.`);
        continue;
      }

      let started = false;
      for (let attempt = 1; attempt <= maxArtifactAttempts; attempt++) {
        if (Date.now() > overallDeadline) {
          throw new SetupError(`Artifacts for ${cell.deployment} did not all start within timeout.`);
        }

        const wasErrorBeforeDeploy = states?.[artifact] === 'Error';
        let sawNonError = !wasErrorBeforeDeploy;
        const attemptStart = Date.now();
        let lastLoggedState = null;

        log?.(`Deploying artifact ${artifact} (${pkg}) to ${cell.deployment} (attempt ${attempt}/${maxArtifactAttempts}).`);
        await withLogin(page, steps, () => isSteps.deployArtifact(page, { pkg, artifact, deployment: cell.deployment }), { waitForLogin, reopen: reopenIS });

        while (true) {
          states = await withLogin(page, steps, () => isSteps.artifactStates(page, { deployment: cell.deployment, artifacts }), { waitForLogin, reopen: reopenIS });
          const currentState = states?.[artifact] ?? null;

          if (currentState !== lastLoggedState) {
            log?.(`Artifact ${artifact} on ${cell.deployment} state: ${currentState ?? 'pending'}.`);
            lastLoggedState = currentState;
          }

          if (currentState === 'Started') {
            log?.(`Artifact ${artifact} is Started on ${cell.deployment}.`);
            started = true;
            break;
          }

          if (currentState !== 'Error') {
            sawNonError = true;
          } else if (sawNonError || Date.now() - attemptStart >= errorGraceMs) {
            if (attempt < maxArtifactAttempts) {
              log?.(`Artifact ${artifact} on ${cell.deployment} entered Error state; redeploying (attempt ${attempt + 1}/${maxArtifactAttempts}).`);
              break;
            }
            throw new SetupError(`Artifact ${artifact} on ${cell.deployment} failed with Error after ${maxArtifactAttempts} attempts.`);
          }

          if (Date.now() > overallDeadline) {
            throw new SetupError(`Artifacts for ${cell.deployment} did not all start within timeout.`);
          }

          if (Date.now() - attemptStart >= attemptBudgetMs) {
            if (attempt < maxArtifactAttempts) {
              log?.(`Artifact ${artifact} on ${cell.deployment} did not start within ${Math.max(1, Math.round(attemptBudgetMs / 60000))}m (last state: ${currentState ?? 'pending'}); redeploying (attempt ${attempt + 1}/${maxArtifactAttempts}).`);
              break;
            }
            throw new SetupError(`Artifact ${artifact} on ${cell.deployment} did not start after ${maxArtifactAttempts} attempts (last state: ${currentState ?? 'pending'}).`);
          }

          await new Promise(resolve => setTimeout(resolve, pollMs));
        }

        if (started) {
          break;
        }
      }

      if (!started) {
        throw new SetupError(`Artifact ${artifact} on ${cell.deployment} did not start.`);
      }
    }
  }
}

function sortEntriesNewestFirst(entries) {
  return [...entries].sort(
    (a, b) => ((Date.parse(b.lastModified) || 0) - (Date.parse(a.lastModified) || 0)) || b.key.localeCompare(a.key),
  );
}

async function ensureElmBundleForInitializedNode(s3, { s3Prefix, dir, clusterName, log }) {
  const existingElm = await s3.list(`${s3Prefix}elm/`);
  if (existingElm.some((entry) => /\/restricted-resources-[^/]+\.zip$/i.test(entry.key))) {
    log?.(`ELM bundle already present in ${s3Prefix}elm/; skipping download.`);
    return;
  }

  const archivedEntries = sortEntriesNewestFirst(
    (await s3.list(`${s3Prefix}archive/`))
      .filter((entry) => /\/restricted-resources-Edge_Lifecycle_Management[^/]*\.zip$/i.test(entry.key)),
  );

  if (archivedEntries.length === 0) {
    throw new SetupError(`Edge Node ${clusterName} is already initialized and no ELM bundle was found in ${s3Prefix}elm/ or ${s3Prefix}archive/; upload the ELM zip to ${s3Prefix}elm/ by hand.`);
  }

  const archived = archivedEntries[0];
  const filename = basename(archived.key);
  const localFile = join(dir, filename);
  await rm(localFile, { force: true });
  await s3.get(archived.key, localFile);
  await uploadBundle(s3, { file: localFile, s3Prefix, component: 'elm' });
  log?.(`Reused archived ELM bundle ${filename} for initialized Edge Node ${clusterName}.`);
}

function deploymentRef(clusterName, { deployment, legacyDeployment }) {
  return { clusterName, deployment, legacyDeployment };
}

async function ensureEicBundleForDeployedCell(s3, { s3Prefix, dir, cell, cellCount, version, log }) {
  // A reused cloud cluster can still have bundles from its old shared PR runtime.
  const expected = cell.legacyDeployment ? `restricted-resources-${cell.deployment}-${version}.zip` : null;
  const existing = await s3.list(`${s3Prefix}${cell.component}/`);
  if (expected && existing.some(entry => /[.]zip$/i.test(entry.key) && basename(entry.key) !== expected)) {
    throw new SetupError(`Unexpected EIC bundle in ${s3Prefix}${cell.component}/. Expected ${expected}.`);
  }
  if (existing.some((entry) => /\/restricted-resources-[^/]+\.zip$/i.test(entry.key))) {
    log?.(`EIC bundle already present in ${s3Prefix}${cell.component}/; skipping archive reuse.`);
    return;
  }

  const nonElmArchived = (await s3.list(`${s3Prefix}archive/`))
    .filter((entry) => /\/restricted-resources-[^/]+\.zip$/i.test(entry.key) && !/Edge_Lifecycle_Management/i.test(entry.key));
  const escapedDeployment = cell.deployment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const deploymentPattern = new RegExp(`(?<![\\w-])${escapedDeployment}(?![\\w-])`);
  const matching = nonElmArchived.filter((entry) => expected
    ? basename(entry.key) === expected : deploymentPattern.test(basename(entry.key)));
  const candidates = sortEntriesNewestFirst(
    !expected && cellCount === 1 && !matching.length ? nonElmArchived : matching,
  );

  if (candidates.length === 0) {
    if (expected) throw new SetupError(`No archived ${expected}. Upload the matching bundle to ${s3Prefix}${cell.component}/.`);
    log?.(`No archived EIC bundle found in ${s3Prefix}archive/ for deployed cell ${cell.deployment}; continuing without uploading to ${s3Prefix}${cell.component}/.`);
    return;
  }

  const archived = candidates[0];
  const filename = basename(archived.key);
  const localFile = join(dir, filename);
  await rm(localFile, { force: true });
  await s3.get(archived.key, localFile);
  await uploadBundle(s3, { file: localFile, s3Prefix, component: cell.component });
  log?.(`Reused archived EIC bundle ${filename} for deployed cell ${cell.deployment}.`);
}

export async function runDeployFlow(ctx) {
  // Validate before creating an Edge Node or making any other changes in SAP.
  const artifacts = parseArtifacts(ctx.artifactConfig);
  const { page, steps, isSteps, inputs, clusterEdgeNodeId, leftoverPolicy, loadCells, s3, s3Prefix, dir, waitForTask, meshTask, loadKubeconfig, fetchElm, elmInit, password, recordNode, readNodeRecord, onResolvedUpgradeVersion, waitForLogin, log, pollMs, timeoutMs } = ctx;
  const { clusterName } = inputs;

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      nodeUrl = url;
    }
  };

  const reopenNode = async () => {
    if (nodeUrl) {
      await page.goto(nodeUrl);
    } else {
      await steps.openEdgeNode(page, clusterName);
      captureNodeUrl();
    }
  };

  const reopen = async () => {
    await steps.openEdgeNode(page, clusterName);
    captureNodeUrl();
  };

  // waitForLogin returns on the Edge Nodes list, so list-page steps retry in place
  const stayOnList = async () => {};

  // Step 1: Get edge node state and validate
  let state = await withLogin(page, steps, () => steps.edgeNodeState(page, clusterName), { waitForLogin, reopen });
  log?.(`Edge Node ${clusterName} state: ${state}`);
  captureNodeUrl();

  if (!VALID_STATES.includes(state)) {
    throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
  }

  // Step 2: Validate leftover policy
  if (!['delete', 'hand-over'].includes(leftoverPolicy)) {
    throw new SetupError(`Unknown leftoverPolicy: ${leftoverPolicy}`);
  }

  // Step 3: Handle leftover nodes based on policy
  if (state !== 'absent') {
    if (leftoverPolicy === 'delete') {
      // ROKS behavior: delete if IDs don't match or unknown
      const existingId = await withLogin(page, steps, () => steps.edgeNodeId(page, clusterName), { waitForLogin, reopen: reopenNode });

      if (clusterEdgeNodeId === 'unknown') {
        throw new SetupError(`Cannot verify that the existing Edge Node ${clusterName} belongs to this cluster; not deleting it. Continue manually.`);
      }

      if (!clusterEdgeNodeId || normalizeId(existingId) !== normalizeId(clusterEdgeNodeId)) {
        log(`Leftover Edge Node detected (existing ID: ${existingId}, cluster ID: ${clusterEdgeNodeId}), deleting...`);
        await withLogin(page, steps, () => steps.removeEdgeNode(page, { clusterName }), { waitForLogin, reopen: reopenNode });
        // The deleted node's URL must never be reopened
        nodeUrl = null;
        state = 'absent';
      }
    } else if (leftoverPolicy === 'hand-over') {
      // HCP behavior: only resume if node matches record
      const record = await readNodeRecord();
      const existingElmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });

      if (!record || normalizeId(record.elmId) !== normalizeId(existingElmId)) {
        throw new SetupError(`Edge Node ${clusterName} exists but does not match the ownership record. Cannot proceed safely.`);
      }
    }
  }

  // Step 4: Proxy check - hand over if proxy is configured and node is absent
  if (inputs.proxy && state === 'absent') {
    throw new SetupError('HTTP proxy runs: add the Edge Node by hand');
  }

  // Step 5: Add edge node if absent
  if (state === 'absent') {
    await withLogin(page, steps, () => steps.addEdgeNode(page, { clusterName, registry: inputs.registry, highAvailability: inputs.highAvailability }), { waitForLogin, reopen: stayOnList });
    // addEdgeNode returns on the new node's page (#/clusters/<id>)
    captureNodeUrl();
    state = 'added';

    // Record the node ownership
    const elmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
    await recordNode({ name: clusterName, elmId });
  }

  // Step 6: Download ELM zip and upload to S3 (or reuse archived bundle when node is already initialized)
  if ((state === 'initialized' || state === 'eic-deployed') && typeof s3?.list === 'function' && typeof s3?.get === 'function') {
    await ensureElmBundleForInitializedNode(s3, { s3Prefix, dir, clusterName, log });
  } else {
    const elmZipPath = await withLogin(page, steps, () => steps.downloadElmZip(page, { clusterName, dir }), { waitForLogin, reopen: reopenNode });
    await uploadBundle(s3, { file: elmZipPath, s3Prefix, component: 'elm' });
  }

  // Step 7: Wait for pipeline task
  await waitForTask('generate-sa-based-kubeconfig');

  // Step 8: Set up cloud connector if needed (state is absent or added)
  if (state === 'absent' || state === 'added') {
    const kubeconfigContent = await loadKubeconfig();
    const kubeconfigFile = join(dir, 'edgelm-kubeconfig.yaml');
    try {
      await rm(kubeconfigFile, { force: true });
    } catch {}
    await writeFile(kubeconfigFile, kubeconfigContent, { mode: 0o600, flag: 'wx' });

    const contextFile = await withLogin(page, steps, () => steps.setUpCloudConnector(page, { clusterName, kubeconfigFile, password, dir }), { waitForLogin, reopen: reopenNode });

    const elmPath = await fetchElm(dir);

    await elmInit({ elmPath, contextFile, password, cwd: dir, log });
    // Refresh the node page so ELM switches from "Initialize Edge Node" to Deployments.
    if (page.reload) {
      await withLogin(page, steps, () => page.reload(), { waitForLogin, reopen: reopenNode });
    }
    state = 'initialized';
  }

  // Step 9: Load cells
  const cells = await loadCells();

  // Step 10: Deploy EIC for each cell with idempotency (R5)
  for (const cell of cells) {
    // R2: Check if cell has eic property
    if (!cell.eic) {
      throw new SetupError(`EIC form values for ${cell.component} are not mapped yet; deploy EIC by hand`);
    }

    // R5: Check deployment status for idempotency
    const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, {
      ...deploymentRef(clusterName, cell), beforeDeploy: true, nodeUrl, log,
    }), { waitForLogin, reopen: reopenNode });
    log?.(
      status
        ? `EIC deployment ${cell.deployment} status: ${status.operation} (${status.version})`
        : `EIC deployment ${cell.deployment} not found; starting Deploy Solution.`,
    );

    if (!status) {
      // null: deploy from scratch
      const deployed = await withLogin(page, steps, () => steps.deployEic(page, { clusterName, cell, log }), { waitForLogin, reopen: reopenNode });
      if (deployed?.upgradeVersion) {
        onResolvedUpgradeVersion?.(deployed.upgradeVersion);
      }
    } else if (status.operation === 'Initial' || status.operation === 'Prepared') {
      // Initial/Prepared: skip deployEic, will download zip and resume
    } else if (status.operation === 'Successful') {
      // Successful: skip deployEic and zip/resume (handled below)
    } else {
      // Unknown operation: hand over
      throw new SetupError(`EIC deployment ${cell.deployment} has unknown operation ${status.operation}; continue manually`);
    }
  }

  // Step 11: Download EIC zip and upload to S3 for each cell (skip if Successful)
  for (const cell of cells) {
    const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)), { waitForLogin, reopen: reopenNode });

    if (!status || status.operation !== 'Successful') {
      const eicZipPath = await withLogin(page, steps, () => steps.downloadEicZip(page, { clusterName, deployment: cell.deployment, dir }), { waitForLogin, reopen: reopenNode });
      await uploadBundle(s3, { file: eicZipPath, s3Prefix, component: cell.component });
      log?.(`Uploaded EIC bundle ${basename(eicZipPath)} for ${cell.deployment}.`);
    } else if (typeof s3?.list === 'function' && typeof s3?.get === 'function') {
      await ensureEicBundleForDeployedCell(s3, { s3Prefix, dir, cell, cellCount: cells.length, version: status.version, log });
    }
  }

  // Step 12: Wait for mesh task
  await waitForTask(meshTask);

  // Step 13: Resume EIC deployment for each cell (skip if Successful)
  for (const cell of cells) {
    const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)), { waitForLogin, reopen: reopenNode });

    if (!status || status.operation !== 'Successful') {
      log?.(`Resuming EIC deployment ${cell.deployment}.`);
      await withLogin(page, steps, () => steps.resumeEicDeployment(page, { clusterName, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });
    }
  }

  // Step 14: Poll eicDeploymentStatus until all cells are Successful
  await pollCellStatuses({
    page,
    steps,
    cells,
    clusterName,
    statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)),
    isComplete: (cells, statuses, i) => statuses && statuses[i] && statuses[i].operation === 'Successful',
    isPending: (cells, statuses, i) => !statuses || !statuses[i] || statuses[i].operation !== 'Successful',
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'EIC deployment',
  });

  // Step 15: Run integration flow
  await runIntegrationFlow({ page, steps, isSteps, artifacts, cells, waitForLogin, log, pollMs, timeoutMs });

  return 'deployed';
}

export async function runUpgradeFlow({ page, steps, inputs, cells, version, s3, s3Prefix, dir, waitForMarker, waitForLogin, log, pollMs, timeoutMs }) {
  const { clusterName } = inputs;

  // If version is empty, nothing to upgrade
  if (!version) {
    return 'nothing-to-upgrade';
  }

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      nodeUrl = url;
    }
  };

  const reopenNode = async () => {
    if (nodeUrl) {
      await page.goto(nodeUrl);
    } else {
      await steps.openEdgeNode(page, clusterName);
      captureNodeUrl();
    }
  };

  // Open the node from the Edge Nodes list (where waitForLogin also returns) and capture its URL
  await withLogin(page, steps, () => steps.openEdgeNode(page, clusterName), { waitForLogin, reopen: async () => {} });
  captureNodeUrl();

  let targetVersion = version;
  const upgradedCells = [];

  // For each cell: upgrade EIC on the node page (null means already at/above target or nothing offered)
  for (const cell of cells) {
    const resolved = await withLogin(page, steps, () => steps.upgradeEic(page, {
      ...deploymentRef(clusterName, cell), version: targetVersion, log,
    }), { waitForLogin, reopen: reopenNode });
    if (resolved === null) {
      continue;
    }
    upgradedCells.push(cell);
    if (typeof resolved === 'string' && resolved) {
      targetVersion = resolved;
    }
  }

  if (upgradedCells.length === 0) {
    return 'nothing-to-upgrade';
  }

  // Track which cells have been handled for Prepared
  const handledPrepared = new Set();

  // Poll until all upgraded cells are Successful at the new version, handling Prepared exactly once per cell
  await pollCellStatuses({
    page,
    steps,
    cells: upgradedCells,
    clusterName,
    statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)),
    isComplete: null, // Using onRound callback instead
    isPending: (cellsToCheck, statuses, i) => !statuses || !statuses[i] || statuses[i].operation !== 'Successful' || statuses[i].version !== targetVersion,
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'EIC upgrade',
    onRound: async (statuses) => {
      // Handle Prepared status and check completion (finding 3: only Prepared and Successful allowed)
      for (let i = 0; i < upgradedCells.length; i++) {
        const cell = upgradedCells[i];
        const status = statuses[i];

        if (!status) {
          throw new SetupError(`EIC deployment ${cell.deployment} has null status; continue manually`);
        }

        if (status.operation === 'Prepared' && !handledPrepared.has(cell.deployment)) {
          // Download zip
          const eicZipPath = await withLogin(page, steps, () => steps.downloadEicZip(page, { clusterName, deployment: cell.deployment, dir }), { waitForLogin, reopen: reopenNode });

          // Upload bundle
          const zipName = eicZipPath.split('/').pop();
          await uploadBundle(s3, { file: eicZipPath, s3Prefix, component: cell.component });

          // Wait for marker
          const markerPath = `${s3Prefix}.applied/${zipName}`;
          await waitForMarker(markerPath);

          // Resume deployment
          await withLogin(page, steps, () => steps.resumeEicDeployment(page, { clusterName, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });

          // Mark as handled
          handledPrepared.add(cell.deployment);
        } else if (status.operation !== 'Successful' && status.operation !== 'Prepared') {
          // Unknown operation (including Initial, null, or any unknown text) - finding 3
          throw new SetupError(`EIC deployment ${cell.deployment} has unknown operation ${status.operation}; continue manually`);
        }
      }

      // Check if all upgraded cells are Successful at the new version
      return statuses.every(status => status && status.operation === 'Successful' && status.version === targetVersion);
    },
  });

  return 'upgraded';
}

export async function runTeardownFlow({ page, steps, isSteps, diagnosticSeconds, inputs, cells, readNodeRecord, waitForLogin, log, pollMs, timeoutMs }) {
  const { clusterName } = inputs;

  let nodeUrl = null;
  const captureNodeUrl = () => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      nodeUrl = url;
    }
  };

  const reopenNode = async () => {
    if (nodeUrl) {
      await page.goto(nodeUrl);
    } else {
      await steps.openEdgeNode(page, clusterName);
      captureNodeUrl();
    }
  };

  const reopen = async () => {
    await steps.openEdgeNode(page, clusterName);
    captureNodeUrl();
  };

  const listUrl = page.url();
  // Check node state
  const state = await withLogin(page, steps, () => steps.edgeNodeState(page, clusterName), { waitForLogin, reopen });
  captureNodeUrl();

  if (!VALID_STATES.includes(state)) {
    throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
  }

  if (state === 'absent') {
    return 'nothing-to-delete';
  }

  // Pin the original ELM identity across navigation and the diagnostic window.
  const verifyOwnership = async (expectedId) => {
    const record = await readNodeRecord();
    const id = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
    const currentId = normalizeId(id ?? '');
    if (!currentId || record?.name !== clusterName || normalizeId(record.elmId) !== currentId
        || (expectedId && expectedId !== currentId)) {
      throw new SetupError('The Edge Node was not created by this run; remove it by hand');
    }
    return currentId;
  };
  const expectedId = await verifyOwnership();

  // Validate all shared filesystems before deleting anything. Never replay Create and Run on login failure.
  for (const cell of cells) {
    if (!cell.eic?.sharedFsStorageClass) continue;
    const { deployment } = cell;
    const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)), { waitForLogin, reopen: reopenNode });
    if (status?.operation !== 'Successful') {
      throw new SetupError(`Cannot run MPL diagnostics for ${deployment} without a successful EIC deployment.`);
    }
    await isSteps.runMplDiagnostic(page, { deployment, diagnosticSeconds, log });
    await reopenNode();
    await verifyOwnership(expectedId);
  }

  // Delete each cell's deployment (skip if absent)
  for (const cell of cells) {
    const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)), { waitForLogin, reopen: reopenNode });

    if (status) {
      await withLogin(page, steps, () => steps.deleteEicDeployment(page, { clusterName, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });
    }
  }

  // Wait until all deployment rows are gone
  await pollCellStatuses({
    page,
    steps,
    cells,
    clusterName,
    statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(clusterName, cell)),
    isComplete: (cells, statuses, i) => statuses && statuses[i] === null,
    isPending: (cells, statuses, i) => !statuses || statuses[i] !== null,
    waitForLogin,
    reopenNode,
    pollMs,
    timeoutMs,
    flowName: 'EIC deployment deletion',
  });

  await verifyOwnership(expectedId);
  await steps.removeEdgeNode(page, { clusterName, listUrl, pollMs, timeoutMs });

  return 'edge-node-deleted';
}
