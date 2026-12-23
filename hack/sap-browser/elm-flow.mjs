// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { rm, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { isAutoVersionSpec } from './elm-pages.mjs';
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
  await withLogin(page, steps, () => isSteps.deployKeystore(page, { runtimes, log }), { waitForLogin, reopen: reopenIS });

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

async function ensureElmBundleForInitializedNode(s3, { s3Prefix, dir, clusterName, component = 'elm', log }) {
  const existingElm = await s3.list(`${s3Prefix}${component}/`);
  if (existingElm.some((entry) => /\/restricted-resources-[^/]+\.zip$/i.test(entry.key))) {
    log?.(`ELM bundle already present in ${s3Prefix}${component}/; skipping download.`);
    return;
  }

  const archivedEntries = sortEntriesNewestFirst(
    (await s3.list(`${s3Prefix}archive/`))
      .filter((entry) => /\/restricted-resources-Edge_Lifecycle_Management[^/]*\.zip$/i.test(entry.key)),
  );

  if (archivedEntries.length === 0) {
    throw new SetupError(`Edge Node ${clusterName} is already initialized and no ELM bundle was found in ${s3Prefix}${component}/ or ${s3Prefix}archive/; upload the ELM zip to ${s3Prefix}${component}/ by hand.`);
  }

  const archived = archivedEntries[0];
  const filename = basename(archived.key);
  const localFile = join(dir, filename);
  await rm(localFile, { force: true });
  await s3.get(archived.key, localFile);
  await uploadBundle(s3, { file: localFile, s3Prefix, component });
  log?.(`Reused archived ELM bundle ${filename} for initialized Edge Node ${clusterName}.`);
}

const NODE_HASH = /#\/clusters\/([^/?#]+)/;
const isRunningOp = (status) => status && (status.operation === 'Running' || status.operation === 'In Progress');

async function gotoNodeUrl(page, url, options) {
  const prevId = (typeof page.url === 'function' ? page.url() : '').match(NODE_HASH)?.[1];
  const nextId = String(url).match(NODE_HASH)?.[1];
  await (options ? page.goto(url, options) : page.goto(url));
  // Same-origin hash-only navigation out of an Edge Node detail view (#/clusters/A -> #/clusters/B
  // or back to the list) resolves immediately in SAP UI5 while the DOM still holds node A's
  // All Deployments table. Reloading clears stale rows so subsequent checks wait for the new page.
  if (prevId && prevId !== nextId && typeof page.reload === 'function') {
    await page.reload({ waitUntil: 'domcontentloaded' });
  }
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
  const deploymentPattern = new RegExp(`^restricted-resources-${escapedDeployment}(?:-\\d+\\.\\d+|\\.zip$)`, 'i');
  const exactVersion = version ? `restricted-resources-${cell.deployment}-${version}.zip` : null;
  const matching = nonElmArchived.filter((entry) => expected
    ? basename(entry.key) === expected : deploymentPattern.test(basename(entry.key)));
  const exactMatching = !expected && exactVersion
    ? matching.filter((entry) => basename(entry.key) === exactVersion)
    : [];
  const candidates = sortEntriesNewestFirst(
    exactMatching.length
      ? exactMatching
      : (!expected && cellCount === 1 && !matching.length ? nonElmArchived : matching),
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
  const { page, steps, isSteps, inputs, nodes, clusterEdgeNodeId, leftoverPolicy, loadCells, s3, s3Prefix, dir, waitForTask, meshTask, loadKubeconfig, fetchElm, elmInit, password, recordNode, readNodeRecord, onResolvedUpgradeVersion, waitForLogin, log, pollMs, timeoutMs } = ctx;
  const { clusterName } = inputs;
  const nodeList = nodes?.length
    ? nodes
    : [{ name: clusterName, mainNamespace: 'edgelm', elmComponent: 'elm', kubeconfigTask: 'generate-sa-based-kubeconfig' }];
  const multiNode = nodeList.length > 1;
  const listUrl = page.url();

  // Step 2: Validate leftover policy upfront
  if (!['delete', 'hand-over'].includes(leftoverPolicy)) {
    throw new SetupError(`Unknown leftoverPolicy: ${leftoverPolicy}`);
  }

  const captureNodeUrl = (nodeState) => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      nodeState.nodeUrl = url;
    }
  };

  const returnToList = async () => {
    if (typeof page.goto === 'function') {
      await gotoNodeUrl(page, listUrl, { waitUntil: 'domcontentloaded' });
    }
  };

  // waitForLogin returns on the Edge Nodes list, so list-page steps retry in place
  const stayOnList = async () => {};

  const makeReopenNode = (nodeState) => async () => {
    if (nodeState.nodeUrl) {
      await gotoNodeUrl(page, nodeState.nodeUrl);
    } else {
      await steps.openEdgeNode(page, nodeState.name);
      captureNodeUrl(nodeState);
    }
  };

  const makeReopen = (nodeState) => async () => {
    await steps.openEdgeNode(page, nodeState.name);
    captureNodeUrl(nodeState);
  };

  const nodeStates = [];

  // Phase A: Register / inspect every Edge Node and upload its ELM zip before wait-elm-zip unblocks.
  for (let ni = 0; ni < nodeList.length; ni++) {
    const node = nodeList[ni];
    const nodeState = { ...node, nodeUrl: null, state: null };
    nodeStates.push(nodeState);
    const reopenNode = makeReopenNode(nodeState);
    const reopen = makeReopen(nodeState);

    if (ni > 0) {
      await withLogin(page, steps, returnToList, { waitForLogin, reopen: stayOnList });
    }

    let state = await withLogin(page, steps, () => steps.edgeNodeState(page, node.name), { waitForLogin, reopen });
    log?.(`Edge Node ${node.name} state: ${state}`);
    captureNodeUrl(nodeState);

    if (!VALID_STATES.includes(state)) {
      throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
    }

    if (state !== 'absent') {
      if (leftoverPolicy === 'delete') {
        const existingId = await withLogin(page, steps, () => steps.edgeNodeId(page, node.name), { waitForLogin, reopen: reopenNode });

        if (clusterEdgeNodeId === 'unknown') {
          throw new SetupError(`Cannot verify that the existing Edge Node ${node.name} belongs to this cluster; not deleting it. Continue manually.`);
        }

        if (!clusterEdgeNodeId || normalizeId(existingId) !== normalizeId(clusterEdgeNodeId)) {
          log(`Leftover Edge Node detected (existing ID: ${existingId}, cluster ID: ${clusterEdgeNodeId}), deleting...`);
          await withLogin(page, steps, () => steps.removeEdgeNode(page, { clusterName: node.name }), { waitForLogin, reopen: reopenNode });
          nodeState.nodeUrl = null;
          state = 'absent';
        }
      } else if (leftoverPolicy === 'hand-over') {
        const record = await readNodeRecord(node.name);
        const existingElmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });

        if (!record || normalizeId(record.elmId) !== normalizeId(existingElmId)) {
          throw new SetupError(`Edge Node ${node.name} exists but does not match the ownership record. Cannot proceed safely.`);
        }
      }
    }

    if (inputs.proxy && state === 'absent') {
      throw new SetupError('HTTP proxy runs: add the Edge Node by hand');
    }

    if (state === 'absent') {
      const addOptions = { clusterName: node.name, registry: inputs.registry, highAvailability: inputs.highAvailability };
      if (node.mainNamespace && node.mainNamespace !== 'edgelm') {
        addOptions.mainNamespace = node.mainNamespace;
      }
      await withLogin(page, steps, () => steps.addEdgeNode(page, addOptions), { waitForLogin, reopen: stayOnList });
      captureNodeUrl(nodeState);
      state = 'added';

      const elmId = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
      await recordNode({ name: node.name, elmId });
    }

    if ((state === 'initialized' || state === 'eic-deployed') && typeof s3?.list === 'function' && typeof s3?.get === 'function') {
      await ensureElmBundleForInitializedNode(s3, { s3Prefix, dir, clusterName: node.name, component: node.elmComponent, log });
    } else {
      const elmZipPath = await withLogin(page, steps, () => steps.downloadElmZip(page, { clusterName: node.name, dir }), { waitForLogin, reopen: reopenNode });
      await uploadBundle(s3, { file: elmZipPath, s3Prefix, component: node.elmComponent });
    }

    nodeState.state = state;
  }

  // Phase B: Wait for each Edge Node's restricted kubeconfig, set up Embedded Cloud Connector, and run elm init.
  for (const nodeState of nodeStates) {
    await waitForTask(nodeState.kubeconfigTask);

    if (nodeState.state === 'absent' || nodeState.state === 'added') {
      const reopenNode = makeReopenNode(nodeState);
      if (multiNode) {
        await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
      }
      const kubeconfigContent = await loadKubeconfig(nodeState);
      const kubeconfigFile = multiNode ? join(dir, `${nodeState.mainNamespace}-kubeconfig.yaml`) : join(dir, 'edgelm-kubeconfig.yaml');
      try {
        await rm(kubeconfigFile, { force: true });
      } catch {}
      await writeFile(kubeconfigFile, kubeconfigContent, { mode: 0o600, flag: 'wx' });

      const contextFile = await withLogin(page, steps, () => steps.setUpCloudConnector(page, { clusterName: nodeState.name, kubeconfigFile, password, dir }), { waitForLogin, reopen: reopenNode });

      const elmPath = await fetchElm(dir);

      await elmInit({ elmPath, contextFile, password, cwd: dir, log });
      if (page.reload) {
        await withLogin(page, steps, () => page.reload(), { waitForLogin, reopen: reopenNode });
      }
      nodeState.state = 'initialized';
    }
  }

  // Step 9: Load cells
  const cells = await loadCells();
  const cellsForNode = (nodeName) => (multiNode ? cells.filter((c) => c.edgeNodeName === nodeName) : cells);

  // Phase C: Deploy EICs and upload all EIC zips before wait-eic-zip unblocks.
  let resolvedInstallVersion = null;
  for (const nodeState of nodeStates) {
    const nodeCells = cellsForNode(nodeState.name);
    if (nodeCells.length === 0) continue;
    const reopenNode = makeReopenNode(nodeState);
    if (multiNode) {
      await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
    }

    for (const cell of nodeCells) {
      if (!cell.eic) {
        throw new SetupError(`EIC form values for ${cell.component} are not mapped yet; deploy EIC by hand`);
      }

      const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, {
        ...deploymentRef(nodeState.name, cell), beforeDeploy: true, nodeUrl: nodeState.nodeUrl, log,
      }), { waitForLogin, reopen: reopenNode });
      log?.(
        status
          ? `EIC deployment ${cell.deployment} status: ${status.operation} (${status.version})`
          : `EIC deployment ${cell.deployment} not found; starting Deploy Solution.`,
      );

      if (!status) {
        const cellToDeploy = resolvedInstallVersion && isAutoVersionSpec(cell.eic.version)
          ? { ...cell, eic: { ...cell.eic, version: resolvedInstallVersion } }
          : cell;
        const deployed = await withLogin(page, steps, () => steps.deployEic(page, { clusterName: nodeState.name, cell: cellToDeploy, log }), { waitForLogin, reopen: reopenNode });
        if (deployed?.installVersion && !resolvedInstallVersion) {
          resolvedInstallVersion = deployed.installVersion;
        }
        if (deployed?.upgradeVersion) {
          onResolvedUpgradeVersion?.(deployed.upgradeVersion);
        }
      } else if (status.operation === 'Initial' || status.operation === 'Prepared') {
        // Initial/Prepared: skip deployEic, will download zip and resume
      } else if (status.operation === 'Successful' || isRunningOp(status)) {
        // Successful/Running/In Progress: skip deployEic and zip/resume (handled below)
      } else {
        throw new SetupError(`EIC deployment ${cell.deployment} has unknown operation ${status.operation}; continue manually`);
      }
    }

    for (const cell of nodeCells) {
      const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)), { waitForLogin, reopen: reopenNode });

      if (!status || (status.operation !== 'Successful' && !isRunningOp(status))) {
        const eicZipPath = await withLogin(page, steps, () => steps.downloadEicZip(page, { clusterName: nodeState.name, deployment: cell.deployment, dir }), { waitForLogin, reopen: reopenNode });
        await uploadBundle(s3, { file: eicZipPath, s3Prefix, component: cell.component });
        log?.(`Uploaded EIC bundle ${basename(eicZipPath)} for ${cell.deployment}.`);
      } else if (typeof s3?.list === 'function' && typeof s3?.get === 'function') {
        await ensureEicBundleForDeployedCell(s3, { s3Prefix, dir, cell, cellCount: cells.length, version: status.version, log });
      }
    }
  }

  // Phase D: Wait for mesh task, then resume & poll all EIC deployments across every Edge Node.
  await waitForTask(meshTask);

  for (const nodeState of nodeStates) {
    const nodeCells = cellsForNode(nodeState.name);
    if (nodeCells.length === 0) continue;
    const reopenNode = makeReopenNode(nodeState);
    if (multiNode) {
      await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
    }

    for (const cell of nodeCells) {
      const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)), { waitForLogin, reopen: reopenNode });

      if (!status || (status.operation !== 'Successful' && !isRunningOp(status))) {
        log?.(`Resuming EIC deployment ${cell.deployment}.`);
        await withLogin(page, steps, () => steps.resumeEicDeployment(page, { clusterName: nodeState.name, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });
      }
    }
  }

  for (const nodeState of nodeStates) {
    const nodeCells = cellsForNode(nodeState.name);
    if (nodeCells.length === 0) continue;
    const reopenNode = makeReopenNode(nodeState);
    if (multiNode) {
      await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
    }

    await pollCellStatuses({
      page,
      steps,
      cells: nodeCells,
      clusterName: nodeState.name,
      statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)),
      isComplete: (cellsToCheck, statuses, i) => statuses && statuses[i] && statuses[i].operation === 'Successful',
      isPending: (cellsToCheck, statuses, i) => !statuses || !statuses[i] || statuses[i].operation !== 'Successful',
      waitForLogin,
      reopenNode,
      pollMs,
      timeoutMs,
      flowName: 'EIC deployment',
    });
  }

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

  const listUrl = page.url();
  const groupMap = new Map();
  for (const cell of cells) {
    const nodeName = cell.edgeNodeName || clusterName;
    if (!groupMap.has(nodeName)) {
      groupMap.set(nodeName, { nodeName, nodeUrl: null, cells: [], upgradedCells: [] });
    }
    groupMap.get(nodeName).cells.push(cell);
  }
  const groups = [...groupMap.values()];
  const multiNode = groups.length > 1;

  const captureNodeUrl = (group) => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      group.nodeUrl = url;
    }
  };

  const makeReopenNode = (group) => async () => {
    if (group.nodeUrl) {
      await gotoNodeUrl(page, group.nodeUrl);
    } else {
      await steps.openEdgeNode(page, group.nodeName);
      captureNodeUrl(group);
    }
  };

  let targetVersion = version;

  // Trigger upgrade for each cell on its Edge Node page
  for (let gi = 0; gi < groups.length; gi++) {
    const group = groups[gi];
    const reopenNode = makeReopenNode(group);
    if (gi > 0 && typeof page.goto === 'function') {
      await withLogin(page, steps, () => gotoNodeUrl(page, listUrl, { waitUntil: 'domcontentloaded' }), { waitForLogin, reopen: async () => {} });
    }
    await withLogin(page, steps, () => steps.openEdgeNode(page, group.nodeName), { waitForLogin, reopen: async () => {} });
    captureNodeUrl(group);

    for (const cell of group.cells) {
      const resolved = await withLogin(page, steps, () => steps.upgradeEic(page, {
        ...deploymentRef(group.nodeName, cell), version: targetVersion, log,
      }), { waitForLogin, reopen: reopenNode });
      if (resolved === null) {
        continue;
      }
      group.upgradedCells.push(cell);
      if (typeof resolved === 'string' && resolved) {
        targetVersion = resolved;
      }
    }
  }

  const activeGroups = groups.filter((group) => group.upgradedCells.length > 0);
  if (activeGroups.length === 0) {
    return 'nothing-to-upgrade';
  }

  // Track which cells have been handled for Prepared
  const handledPrepared = new Set();

  // Poll until all upgraded cells on each node reach Successful at the new version
  for (const group of activeGroups) {
    const reopenNode = makeReopenNode(group);
    if (multiNode) {
      await withLogin(page, steps, reopenNode, { waitForLogin, reopen: async () => {} });
    }

    await pollCellStatuses({
      page,
      steps,
      cells: group.upgradedCells,
      clusterName: group.nodeName,
      statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(group.nodeName, cell)),
      isComplete: null, // Using onRound callback instead
      isPending: (cellsToCheck, statuses, i) => !statuses || !statuses[i] || statuses[i].operation !== 'Successful' || statuses[i].version !== targetVersion,
      waitForLogin,
      reopenNode,
      pollMs,
      timeoutMs,
      flowName: 'EIC upgrade',
      onRound: async (statuses) => {
        for (let i = 0; i < group.upgradedCells.length; i++) {
          const cell = group.upgradedCells[i];
          const status = statuses[i];

          if (!status) {
            throw new SetupError(`EIC deployment ${cell.deployment} has null status; continue manually`);
          }

          if (status.operation === 'Prepared' && !handledPrepared.has(cell.deployment)) {
            const eicZipPath = await withLogin(page, steps, () => steps.downloadEicZip(page, { clusterName: group.nodeName, deployment: cell.deployment, dir }), { waitForLogin, reopen: reopenNode });
            const zipName = eicZipPath.split('/').pop();
            await uploadBundle(s3, { file: eicZipPath, s3Prefix, component: cell.component });
            const markerPath = `${s3Prefix}.applied/${zipName}`;
            await waitForMarker(markerPath);
            await withLogin(page, steps, () => steps.resumeEicDeployment(page, { clusterName: group.nodeName, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });
            handledPrepared.add(cell.deployment);
          } else if (status.operation !== 'Successful' && status.operation !== 'Prepared' && !isRunningOp(status)) {
            throw new SetupError(`EIC deployment ${cell.deployment} has unknown operation ${status.operation}; continue manually`);
          }
        }

        return statuses.every(status => status && status.operation === 'Successful' && status.version === targetVersion);
      },
    });
  }

  return 'upgraded';
}

async function inspectPresentNodes({ page, steps, inputs, nodes, cells, readNodeRecord, waitForLogin }) {
  const { clusterName } = inputs;
  const nodeList = nodes?.length ? nodes : [{ name: clusterName }];
  const multiNode = nodeList.length > 1;
  const listUrl = page.url();
  const cellsForNode = (nodeName) => (multiNode ? cells.filter((c) => c.edgeNodeName === nodeName) : cells);

  const captureNodeUrl = (nodeState) => {
    const url = page.url();
    if (url.includes('#/clusters/')) {
      nodeState.nodeUrl = url;
    }
  };

  const makeReopenNode = (nodeState) => async () => {
    if (nodeState.nodeUrl) {
      await gotoNodeUrl(page, nodeState.nodeUrl);
    } else {
      await steps.openEdgeNode(page, nodeState.name);
      captureNodeUrl(nodeState);
    }
  };

  const makeReopen = (nodeState) => async () => {
    await steps.openEdgeNode(page, nodeState.name);
    captureNodeUrl(nodeState);
  };

  const verifyOwnership = async (nodeState, expectedId) => {
    const reopenNode = makeReopenNode(nodeState);
    const record = await readNodeRecord(nodeState.name);
    const id = await withLogin(page, steps, () => steps.edgeNodeElmId(page), { waitForLogin, reopen: reopenNode });
    const currentId = normalizeId(id ?? '');
    if (!currentId || record?.name !== nodeState.name || normalizeId(record.elmId) !== currentId
        || (expectedId && expectedId !== currentId)) {
      throw new SetupError('The Edge Node was not created by this run; remove it by hand');
    }
    return currentId;
  };

  const presentNodes = [];
  for (let ni = 0; ni < nodeList.length; ni++) {
    const node = nodeList[ni];
    const nodeState = { name: node.name, nodeUrl: null, expectedId: null, cells: cellsForNode(node.name) };
    if (ni > 0 && typeof page.goto === 'function') {
      await withLogin(page, steps, () => gotoNodeUrl(page, listUrl, { waitUntil: 'domcontentloaded' }), { waitForLogin, reopen: async () => {} });
    }
    const state = await withLogin(page, steps, () => steps.edgeNodeState(page, node.name), { waitForLogin, reopen: makeReopen(nodeState) });
    captureNodeUrl(nodeState);

    if (!VALID_STATES.includes(state)) {
      throw new SetupError(`Edge Node has unrecognised state: ${state}. Cannot proceed safely.`);
    }
    if (state === 'absent') {
      continue;
    }

    nodeState.expectedId = await verifyOwnership(nodeState);
    presentNodes.push(nodeState);
  }

  return { presentNodes, multiNode, listUrl, makeReopenNode, makeReopen, verifyOwnership };
}

async function runSharedFsDiagnostics({ page, steps, isSteps, diagnosticSeconds, presentNodes, multiNode, makeReopenNode, makeReopen, verifyOwnership, waitForLogin, log }) {
  // Validate all shared filesystems before deleting anything. Never replay Create and Run on login failure.
  for (const nodeState of presentNodes) {
    const reopenNode = makeReopenNode(nodeState);
    for (const cell of nodeState.cells) {
      if (!cell.eic?.sharedFsStorageClass) continue;
      if (multiNode) {
        await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
      }
      const { deployment } = cell;
      const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)), { waitForLogin, reopen: reopenNode });
      if (status?.operation !== 'Successful') {
        throw new SetupError(`Cannot run MPL diagnostics for ${deployment} without a successful EIC deployment.`);
      }
      await isSteps.runMplDiagnostic(page, { deployment, diagnosticSeconds, log });
      await reopenNode();
      await verifyOwnership(nodeState, nodeState.expectedId);
    }
  }
}

export async function runDiagnosticsFlow({ page, steps, isSteps, diagnosticSeconds, inputs, nodes, cells, readNodeRecord, waitForLogin, log }) {
  if (!cells.some((cell) => cell.eic?.sharedFsStorageClass)) {
    return 'skipped';
  }
  const inspected = await inspectPresentNodes({ page, steps, inputs, nodes, cells, readNodeRecord, waitForLogin });
  if (inspected.presentNodes.length === 0) {
    return 'skipped';
  }
  await runSharedFsDiagnostics({ page, steps, isSteps, diagnosticSeconds, ...inspected, waitForLogin, log });
  return 'diagnostics-passed';
}

export async function runTeardownFlow({ page, steps, isSteps, diagnosticSeconds, inputs, nodes, cells, readNodeRecord, waitForLogin, log, pollMs, timeoutMs, skipDiagnostics = false }) {
  const inspected = await inspectPresentNodes({ page, steps, inputs, nodes, cells, readNodeRecord, waitForLogin });
  const { presentNodes, multiNode, listUrl, makeReopenNode, makeReopen, verifyOwnership } = inspected;

  if (presentNodes.length === 0) {
    return 'nothing-to-delete';
  }

  if (!skipDiagnostics) {
    await runSharedFsDiagnostics({ page, steps, isSteps, diagnosticSeconds, ...inspected, waitForLogin, log });
  }

  // Delete each node's EIC deployments, wait until gone, verify ownership, and remove the Edge Node.
  for (const nodeState of presentNodes) {
    const reopenNode = makeReopenNode(nodeState);
    if (multiNode) {
      await withLogin(page, steps, reopenNode, { waitForLogin, reopen: makeReopen(nodeState) });
    }

    for (const cell of nodeState.cells) {
      const status = await withLogin(page, steps, () => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)), { waitForLogin, reopen: reopenNode });
      if (status) {
        await withLogin(page, steps, () => steps.deleteEicDeployment(page, { clusterName: nodeState.name, deployment: cell.deployment }), { waitForLogin, reopen: reopenNode });
      }
    }

    await pollCellStatuses({
      page,
      steps,
      cells: nodeState.cells,
      clusterName: nodeState.name,
      statusReader: (cell) => steps.eicDeploymentStatus(page, deploymentRef(nodeState.name, cell)),
      isComplete: (cellsToCheck, statuses, i) => statuses && statuses[i] === null,
      isPending: (cellsToCheck, statuses, i) => !statuses || statuses[i] !== null,
      waitForLogin,
      reopenNode,
      pollMs,
      timeoutMs,
      flowName: 'EIC deployment deletion',
    });

    await verifyOwnership(nodeState, nodeState.expectedId);
    await steps.removeEdgeNode(page, { clusterName: nodeState.name, listUrl, pollMs, timeoutMs });
  }

  return 'edge-node-deleted';
}
