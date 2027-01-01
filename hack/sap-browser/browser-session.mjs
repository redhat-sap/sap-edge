// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0
// cspell:words domcontentloaded PWDEBUG

// The pipeline browser session shared by the platforms. A profile supplies what differs:
//   { name, options(env), sessionLimitMinutes, hub: 'skip' | 'ignore',
//     loadInputs(read, options, { dir }), loadCells(read, options, { waitForTask, dir }),
//     loadKubeconfig(read, options), leftoverPolicy, meshTask, handOverFolders(options) }
// options(env) returns at least: mode, phase, url, namespace, pipelineRun, pipelineRunUID,
// clusterName, podName, podUID, taskRunName, serviceAccount, s3Prefix, clusterEdgeNodeId,
// sessionMinutes, loginMinutes, directory, bucket ({ endpoint, name, credentials } or
// undefined) and, for the upgrade phase, upgradeVersion.

import { chmod, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright';
import { inClusterClient } from './cluster-reader.mjs';
import { fetchElmCli, runElmInit } from './elm-cli.mjs';
import { runDeployFlow, runDiagnosticsFlow, runTeardownFlow, runUpgradeFlow } from './elm-flow.mjs';
import { contextPassword, elmPages, extractElmNodeId, isAutoVersionSpec } from './elm-pages.mjs';
import { SetupError } from './inputs.mjs';
import { isPages } from './is-pages.mjs';
import { approveApprovalGate, getTaskRunState, waitForApprovalGate, waitForPipelineTask } from './milestones.mjs';
import { openRoute, routeName } from './route.mjs';
import { slackNotifier } from './slack.mjs';
import { s3Client } from './s3.mjs';
import { waitForFinish, writeStatus } from './session.mjs';

export const PHASES = ['deploy', 'upgrade', 'teardown'];
const flowOutcomes = {
  deploy: ['deployed'],
  upgrade: ['upgraded', 'nothing-to-upgrade'],
  teardown: ['edge-node-deleted', 'nothing-to-delete'],
};
// Real ELM operations take minutes: poll every 20 s.
const POLL_MS = 20000;

function joinWords(words, conjunction) {
  return words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} ${conjunction} ${words.at(-1)}`;
}

export function browserPhase(env, phases = PHASES) {
  const phase = env.SAP_BROWSER_PHASE || 'deploy';
  if (!phases.includes(phase)) throw new SetupError(`SAP browser phase must be ${joinWords(phases, 'or')}.`);
  return phase;
}

const namePattern = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;

// The run, pod and ELM URL every platform's options start from.
export function pipelinePodOptions(env) {
  const mode = env.SAP_BROWSER_MODE;
  if (!['inspect', 'auto'].includes(mode)) throw new SetupError('SAP browser mode must be inspect or auto.');
  let url;
  try { url = new URL(env.SAP_ELM_URL); } catch { throw new SetupError('Set sapElmUrl to the ELM HTTPS URL.'); }
  if (url.protocol !== 'https:' || url.username || url.password) throw new SetupError('Use an ELM HTTPS URL without credentials.');
  for (const key of ['PIPELINE_NAMESPACE', 'PIPELINE_RUN', 'POD_NAME', 'TASKRUN_NAME', 'RUNNER_SERVICE_ACCOUNT', 'POD_SERVICE_ACCOUNT']) {
    if (!namePattern.test(env[key] ?? '')) throw new SetupError(`Missing or invalid ${key}.`);
  }
  // Without the run file's taskRunSpecs the pod runs as the pipeline SA, which
  // cannot read the PipelineRun or create the Route: stop before anything else.
  if (env.POD_SERVICE_ACCOUNT !== env.RUNNER_SERVICE_ACCOUNT) {
    throw new SetupError(`The browser pod runs as ${env.POD_SERVICE_ACCOUNT}, not ${env.RUNNER_SERVICE_ACCOUNT}: add the taskRunSpecs from the run file.`);
  }
  for (const key of ['PIPELINE_RUN_UID', 'POD_UID']) {
    if (!/^[a-zA-Z0-9-]+$/.test(env[key] ?? '')) throw new SetupError(`Missing or invalid ${key}.`);
  }
  if (env.PWDEBUG || env.DEBUG?.includes('pw:')) throw new SetupError('Disable Playwright debug logging before handling credentials.');
  return {
    mode, url: url.href, namespace: env.PIPELINE_NAMESPACE,
    pipelineRun: env.PIPELINE_RUN, pipelineRunUID: env.PIPELINE_RUN_UID,
    podName: env.POD_NAME, podUID: env.POD_UID, taskRunName: env.TASKRUN_NAME,
    serviceAccount: env.RUNNER_SERVICE_ACCOUNT,
    // '' (no node id on the cluster) and 'unknown' (could not read it) mean different things to the flow.
    clusterEdgeNodeId: env.CLUSTER_EDGE_NODE_ID ?? '',
    directory: env.SAP_BROWSER_SESSION_DIR || '/tmp/sap-browser-session',
  };
}

// The ObjectBucketClaim's bucket; extraKeys are further secrets the caller needs with it.
export function bucketOptions(env, { extraKeys = [], purpose }) {
  if (!/^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(env.BUCKET_HOST ?? '')) throw new SetupError('Missing or invalid BUCKET_HOST.');
  const port = Number(env.BUCKET_PORT);
  if (!/^[0-9]{1,5}$/.test(env.BUCKET_PORT ?? '') || port < 1 || port > 65535) throw new SetupError('Missing or invalid BUCKET_PORT.');
  if (!/^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(env.BUCKET_NAME ?? '')) throw new SetupError('Missing or invalid BUCKET_NAME.');
  for (const key of ['AWS_ACCESS_KEY_ID', 'AWS_SECRET_ACCESS_KEY', ...extraKeys]) {
    if (!env[key]?.trim()) throw new SetupError(`Missing ${key}; ${purpose} needs it.`);
  }
  return {
    endpoint: `https://${env.BUCKET_HOST}:${port}`,
    name: env.BUCKET_NAME,
    credentials: { accessKeyId: env.AWS_ACCESS_KEY_ID, secretAccessKey: env.AWS_SECRET_ACCESS_KEY },
  };
}

function limitMessage(limitMinutes) {
  return `Session must be 1-${limitMinutes} minutes; login time must fit inside the session.`;
}

export function sessionLimits(env, { limitMinutes, defaultMinutes, optional = false, loginOptional = false } = {}) {
  const rawSession = env.SAP_BROWSER_SESSION_MINUTES;
  const sessionMinutes = rawSession === undefined || rawSession === ''
    ? (optional ? null : defaultMinutes)
    : Number(rawSession);
  const rawLogin = env.SAP_BROWSER_LOGIN_MINUTES;
  const loginMinutes = rawLogin === undefined || rawLogin === ''
    ? (loginOptional ? null : 30)
    : Number(rawLogin);
  if (sessionMinutes === null) {
    if (loginMinutes !== null && (!Number.isFinite(loginMinutes) || loginMinutes < 1)) {
      throw new SetupError('Login time must be at least 1 minute.');
    }
    return { sessionMinutes: null, loginMinutes };
  }
  if (!Number.isFinite(sessionMinutes) || sessionMinutes < 1 || sessionMinutes > limitMinutes ||
      (loginMinutes !== null && (!Number.isFinite(loginMinutes) || loginMinutes < 1 || loginMinutes > sessionMinutes))) {
    throw new SetupError(limitMessage(limitMinutes));
  }
  return { sessionMinutes, loginMinutes };
}

// Chromium gets only what it needs for the virtual display. Playwright would otherwise pass
// process.env, and anyone viewing the shared noVNC session could open file:///proc/self/environ
// and show the bucket key and the Postgres admin password.
const chromiumEnvKeys = ['DISPLAY', 'PATH', 'HOME', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'TMPDIR', 'LANG', 'LC_ALL', 'TZ'];

export function chromiumLaunchOptions(env = process.env) {
  const browserEnv = {};
  for (const key of chromiumEnvKeys) {
    if (env[key] !== undefined) browserEnv[key] = env[key];
  }
  return { headless: false, args: ['--window-size=1440,900'], env: browserEnv };
}

// A failure inside the deploy/upgrade/teardown flow: the browser stays open for the user.
class FlowFailure extends Error {
  constructor(cause) { super('Browser flow failed.', { cause }); }
}

// Never print Playwright messages or stacks: fill() errors can include credentials.
function describe(error) {
  return error instanceof SetupError ? error.message : 'Unexpected error; details are hidden because they can contain credentials.';
}

// Playwright reasons that never contain page content or entered values.
const PLAYWRIGHT_REASONS = [
  /^Timeout \d+ms exceeded\./,
  /^Clicking the checkbox did not change its state/,
  /^Error: strict mode violation: .* resolved to \d+ elements/,
  /^Element is not attached to the DOM/,
  /^Error: Not a checkbox or radio button/,
  /^Error: Element is not an <input>/,
];

// From a Playwright error only the error type, the action, a known reason and the locator it
// waited for are printed: locators come from this code (labels, node, solution and version
// names), never from entered values. Null when the error carries none of them.
export function diagnose(error) {
  if (!(error instanceof Error) || error instanceof SetupError) return null;
  // Playwright colors its call log with ANSI escapes
  const message = (typeof error.message === 'string' ? error.message : '').replace(/\u001b\[[0-9;]*m/g, '');
  const head = message.match(/^((?:locator|page|frame)\.[A-Za-z]+): ([^\n]*)/);
  const action = head?.[1];
  const firstLine = head?.[2] ?? '';
  const reasonMatch = PLAYWRIGHT_REASONS.map((pattern) => firstLine.match(pattern)?.[0]).find(Boolean);
  const reason = reasonMatch?.startsWith('Error: strict mode violation') ? 'strict mode violation' : reasonMatch?.replace(/^Error: /, '');
  const target = message.match(/^\s*- waiting for ((?:getBy[A-Za-z]+|locator)\(.{1,200})$/m)?.[1];
  if (!action && !target) return null;
  const name = /^[A-Za-z]{1,40}$/.test(error.name) ? error.name : 'Error';
  return `Error type ${name}${action ? ` in ${action}` : ''}${reason ? ` (${reason.replace(/\.$/, '')})` : ''}${target ? `, waiting for ${target}` : ''}.`;
}

function logDetails(error, logError) {
  logError(describe(error));
  const details = diagnose(error);
  if (details) logError(details);
}

async function openElmTileIfOnLaunchpad(targetPage, log, { waitMs = 0 } = {}) {
  const currentUrl = typeof targetPage.url === 'function' ? targetPage.url() : '';
  if (!/#Shell-home(?:[/?&#]|$)/i.test(currentUrl)) return false;
  const tile = targetPage.getByText('Edge Lifecycle Management', { exact: true }).first();
  if (waitMs > 0 && typeof tile.waitFor === 'function') {
    await tile.waitFor({ state: 'visible', timeout: waitMs }).catch(() => {});
  }
  if (await tile.isVisible?.().catch(() => false)) {
    log?.('SAP login landed on the Fiori Launchpad; opening Edge Lifecycle Management.');
    await tile.click();
    if (typeof targetPage.waitForURL === 'function') {
      await targetPage.waitForURL(
        (url) => !/#Shell-home(?:[/?&#]|$)/i.test(url.href),
        { timeout: Math.max(waitMs, 10000) },
      ).catch(() => {});
    }
    return true;
  }
  return false;
}

// Login check: the ELM origin, then the Edge Nodes heading.
// Retries transient navigation errors (such as aborted SSO redirects) within the login timeout.
async function waitForLogin(page, options, { signal, retryDelayMs = 1000, onReady, log, onResolvedHomeUrl } = {}) {
  const origin = new URL(options.url).origin;
  const timeout = options.loginMinutes * 60000;
  try {
    await page.goto(options.url, { waitUntil: 'domcontentloaded' });
  } catch {
    throw new SetupError('Chromium could not open the ELM URL.');
  }
  await onReady();
  const deadline = Date.now() + timeout;
  while (true) {
    signal?.throwIfAborted?.();
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new SetupError(`SAP login did not reach the ELM Edge Nodes page (limit ${options.loginMinutes} minutes).`);
    }
    try {
      await page.waitForURL((url) => url.origin === origin, { timeout: remaining, waitUntil: 'domcontentloaded' });
      await openElmTileIfOnLaunchpad(page, log);
      const headingTimeout = Math.max(deadline - Date.now(), 1);
      await page.getByRole('heading', { name: 'Edge Nodes', exact: true }).waitFor({ state: 'visible', timeout: headingTimeout });
      break;
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      const msg = String(error?.message ?? '');
      if (page.isClosed?.() || /Target (?:page, context or browser|closed)/i.test(msg)) {
        throw new SetupError('Chromium was closed before SAP login finished.');
      }
      if (error?.name === 'TimeoutError' || /Timeout \d+ms exceeded/.test(msg) || Date.now() >= deadline) {
        throw new SetupError(`SAP login did not reach the ELM Edge Nodes page (limit ${options.loginMinutes} minutes).`);
      }
      const waitMs = Math.min(retryDelayMs, Math.max(deadline - Date.now(), 0));
      try {
        await delay(waitMs, undefined, signal ? { signal } : undefined);
      } catch {
        if (signal?.aborted) throw signal.reason;
      }
    }
  }
  const finalUrl = page.url();
  if (new URL(finalUrl).origin !== origin) throw new SetupError('Unexpected SAP tenant.');
  if (!/#Shell-home/i.test(finalUrl) && !extractElmNodeId(finalUrl)) {
    onResolvedHomeUrl?.(finalUrl);
  }
}

function handOverHint(phase, options, folders) {
  const uploads = joinWords(folders.map((folder) => `${options.s3Prefix}${folder}`), 'and');
  if (phase === 'deploy') {
    return `The browser stays open: finish the ELM steps by hand (here or in your own browser) and upload the zips to ${uploads} in the bucket.`;
  }
  if (phase === 'upgrade') {
    return `The browser stays open: finish the EIC upgrade in ELM by hand and upload new zips to ${uploads} in the bucket.`;
  }
  return `The browser stays open: delete the Edge Node ${options.clusterName} in ELM by hand.`;
}

async function runSession(env, deps, profile, log, logError, partOutcomes) {
  if (profile.hub === 'skip' && env.HUB_KUBECONFIG_SECRET_NAME?.trim()) {
    log('hubKubeconfigSecretName is set: the browser automation reads this namespace only and does not support a hub. Continue on the manual path.');
    return 'skipped-hub';
  }
  const options = profile.options(env);
  if (profile.sessionLimitMinutes != null) {
    if (!(options.sessionMinutes >= 1 && options.sessionMinutes <= profile.sessionLimitMinutes)) {
      throw new SetupError(limitMessage(profile.sessionLimitMinutes));
    }
  } else {
    const maxMinutes = profile.maxSessionMinutes ?? 20160;
    if (options.sessionMinutes !== null && !(options.sessionMinutes >= 1 && options.sessionMinutes <= maxMinutes)) {
      throw new SetupError(limitMessage(maxMinutes));
    }
  }
  const isChained = options.phase === 'run';
  if (isChained && !profile.allowChainedRun) {
    throw new SetupError(`SAP browser phase must be ${joinWords(PHASES, 'or')}.`);
  }
  if (!isChained && !flowOutcomes[options.phase]) {
    throw new SetupError(`SAP browser phase must be ${joinWords(PHASES, 'or')}.`);
  }
  const {
    openRoute: openRouteFor = openRoute,
    launchBrowser = () => chromium.launch(chromiumLaunchOptions()),
    s3Factory = s3Client,
    steps = elmPages,
    isSteps = isPages,
    waitForPipelineTask: waitForTask = waitForPipelineTask,
    waitForApprovalGate: waitForGate = waitForApprovalGate,
    approveApprovalGate: approveGate = approveApprovalGate,
    getTaskRunState: readTaskState = getTaskRunState,
    fetchElmCli: fetchElm = fetchElmCli,
    runElmInit: elmInit = runElmInit,
    contextPassword: newPassword = contextPassword,
    pollMs = POLL_MS,
    finishInterval,
    keepAliveMs: keepAliveMsOverride,
    keepAliveCheckTimeoutMs = 60000,
    heartbeatMs = 3600000,
    loginPollMs,
    loginRetryDelayMs = 1000,
  } = deps;
  const flows = {
    deploy: runDeployFlow,
    upgrade: runUpgradeFlow,
    diagnostics: deps.flows || profile.flows ? undefined : runDiagnosticsFlow,
    teardown: runTeardownFlow,
    ...profile.flows,
    ...deps.flows,
  };
  const memoryNodeRecords = new Map();
  const client = deps.client ?? inClusterClient(options.namespace);
  const read = (kind, name) => client.get(kind, name);
  const { directory, mode, phase, clusterName, pipelineRun, pipelineRunUID, s3Prefix } = options;
  const metadata = { mode, phase, pipelineRun, clusterName };
  const recordKey = `${s3Prefix}.browser/edge-node.json`;
  const deployMarkerKey = `${s3Prefix}.browser/deploy-outcome.json`;
  const origin = new URL(options.url).origin;
  const keepAliveMs = keepAliveMsOverride ?? ((options.keepAliveMinutes ?? 10) * 60000);

  const sessionEnd = options.sessionMinutes != null ? Date.now() + options.sessionMinutes * 60000 : null;
  const abort = new AbortController();
  const timer = options.sessionMinutes != null
    ? setTimeout(() => abort.abort(new SetupError('Browser session time limit reached.')), options.sessionMinutes * 60000)
    : null;
  const interrupted = () => abort.abort(new SetupError('Browser session interrupted.'));
  process.once('SIGTERM', interrupted);
  process.once('SIGINT', interrupted);
  const stopped = new Promise((_, reject) => {
    abort.signal.addEventListener('abort', () => reject(abort.signal.reason), { once: true });
  });
  // An abort before the race starts (SIGTERM during mkdtemp) must not be an unhandled rejection.
  stopped.catch(() => {});
  let closing = false;
  let routeOpening;
  let browserLaunching;
  let workDir;
  let s3;
  let deployMarkerWritten = false;
  let currentPart = isChained ? 'deploy' : phase;
  const sendSlack = slackNotifier({
    webhook: env.SAP_BROWSER_SLACK_NOTIFY === 'true' ? env.SAP_BROWSER_SLACK_WEBHOOK : undefined,
    memberId: env.SAP_BROWSER_SLACK_MEMBER_ID,
    platform: options.platform, deploymentPrefix: options.deploymentPrefix, clusterName, pipelineRun,
    logError, post: deps.slackPost,
  });
  let routeUrl;
  const notify = (event, part = currentPart) => sendSlack(event, part, routeUrl);

  const flowTimeoutMs = () => {
    const baseMinutes = profile.flowTimeoutMinutes ?? options.sessionMinutes ?? 360;
    const baseMs = baseMinutes * 60000;
    return sessionEnd != null ? Math.max(Math.min(baseMs, sessionEnd - Date.now()), 0) : baseMs;
  };

  const pause = async (ms) => {
    try {
      await delay(ms, undefined, { signal: abort.signal });
    } catch (error) {
      if (abort.signal.aborted) throw abort.signal.reason;
      throw error;
    }
  };

  const objectExists = async (key) => (await s3.list(key)).some((object) => object.key === key);

  const writeDeployMarker = async (deployOutcome) => {
    if (!isChained || mode !== 'auto' || deployMarkerWritten || !workDir) return;
    if (!s3 && options.bucket) {
      try {
        s3 = s3Factory({
          endpoint: options.bucket.endpoint, bucket: options.bucket.name,
          credentials: options.bucket.credentials, home: workDir,
        });
      } catch {
        return;
      }
    }
    if (!s3) return;
    try {
      const file = join(workDir, 'deploy-outcome.json');
      await writeFile(file, JSON.stringify({ pipelineRunUID, outcome: deployOutcome }) + '\n', { mode: 0o600 });
      await s3.put(file, deployMarkerKey);
      deployMarkerWritten = true;
    } catch {
      logError('Could not write the browser deploy marker to the bucket.');
    }
  };

  // The node(s) this run created in ELM; teardown deletes only those nodes.
  const recordKeyFor = (nodeName = clusterName) => (
    nodeName === clusterName
      ? recordKey
      : `${s3Prefix}.browser/edge-node-${nodeName}.json`
  );

  const recordNode = async ({ name, elmId }) => {
    if (!s3 && profile.bucketOptional) {
      memoryNodeRecords.set(name, { name, elmId });
      return;
    }
    const file = join(workDir, `edge-node-${name}.json`);
    await writeFile(file, JSON.stringify({ name, elmId }) + '\n', { mode: 0o600 });
    await s3.put(file, recordKeyFor(name));
  };

  const readNodeRecord = async (nodeName = clusterName) => {
    if (!s3) {
      if (profile.bucketOptional) return memoryNodeRecords.get(nodeName) ?? null;
      throw new SetupError('No bucket for the Edge Node ownership record in this phase; remove the Edge Node by hand.');
    }
    const key = recordKeyFor(nodeName);
    if (!await objectExists(key)) return null;
    const file = join(workDir, `edge-node-record-${nodeName}.json`);
    await rm(file, { force: true });
    await s3.get(key, file);
    let record;
    try {
      record = JSON.parse(await readFile(file, 'utf8'));
    } catch {
      throw new SetupError('The Edge Node ownership record in the bucket is not valid; continue manually.');
    }
    if (typeof record?.name !== 'string' || !['string', 'number'].includes(typeof record.elmId)) {
      throw new SetupError('The Edge Node ownership record in the bucket is not valid; continue manually.');
    }
    // A record for another node name is not this node's record.
    return record.name === nodeName ? record : null;
  };

  const waitForMarker = async (key) => {
    log(`Waiting for the pipeline to apply the resources (${key}).`);
    const watcherTask = isChained ? profile.approvalGates?.upgradeWatcher : null;
    while (!await objectExists(key)) {
      abort.signal.throwIfAborted();
      if (watcherTask) {
        const watcherState = await readTaskState(read, { pipelineRun, pipelineRunUID, pipelineTaskName: watcherTask }).catch(() => 'pending');
        if (['succeeded', 'failed', 'skipped', 'run-stopping', 'run-finished'].includes(watcherState)) {
          throw new SetupError(`Upgrade watcher ${watcherTask} ended (${watcherState}) before ${key} was written.`);
        }
      }
      await pause(pollMs);
    }
  };

  let elmHomeUrl = options.url;
  const updateElmHomeUrl = (candidateUrl) => {
    try {
      if (new URL(candidateUrl).origin !== origin || /#Shell-home(?:[/?&#]|$)/i.test(candidateUrl)) {
        return;
      }
      const normalized = candidateUrl
        .replace(/([#&]\/clusters)\/\d+(?=[/?#&]|$)/, '$1')
        .replace(/([?&]clusterId)=[1-9]\d*(?=[&#]|$)/, '$1=0');
      elmHomeUrl = normalized;
    } catch {
      // Ignore non-URL strings (e.g. about:blank in unit tests).
    }
  };

  const checkElmReady = async (targetPage, timeoutMs) => {
    await targetPage.waitForURL((url) => url.origin === origin, { timeout: timeoutMs, waitUntil: 'domcontentloaded' });
    await openElmTileIfOnLaunchpad(targetPage, log, { waitMs: Math.min(timeoutMs, 10000) });
    await targetPage.getByRole('heading', { name: 'Edge Nodes', exact: true }).waitFor({ state: 'visible', timeout: timeoutMs });
    let currentUrl = targetPage.url();
    if (/#Shell-home(?:[/?&#]|$)/i.test(currentUrl)) {
      await openElmTileIfOnLaunchpad(targetPage, log, { waitMs: Math.min(timeoutMs, 15000) });
      await targetPage.getByRole('heading', { name: 'Edge Nodes', exact: true }).waitFor({ state: 'visible', timeout: timeoutMs });
      currentUrl = targetPage.url();
      if (/#Shell-home(?:[/?&#]|$)/i.test(currentUrl)) {
        return false;
      }
    }
    if (new URL(currentUrl).origin === origin) {
      updateElmHomeUrl(currentUrl);
      return true;
    }
    return false;
  };

  const waitForUnboundedLogin = async (targetPage, { navigate = false, initial = false } = {}) => {
    if (!initial) log('SAP ended the session: log in to SAP again in the browser shown.');
    await writeStatus(directory, 'waiting-for-login', metadata);
    await targetPage.bringToFront?.();
    if (navigate) {
      try {
        await targetPage.goto(elmHomeUrl, { waitUntil: 'domcontentloaded' });
      } catch {
        throw new SetupError('Chromium could not open the ELM URL.');
      }
    }
    await notify(initial ? 'login' : 'relogin');
    const stepMs = loginPollMs ?? Math.min(pollMs, 5000);
    while (true) {
      abort.signal.throwIfAborted();
      try {
        const currentUrl = typeof targetPage.url === 'function' ? targetPage.url() : '';
        if (/^https:\/\/[^/]+\.authentication\.[^/]+\.hana\.ondemand\.com\/home(?:[/?#]|$)/i.test(currentUrl)) {
          log('SAP login landed on the UAA home page; redirecting back to ELM.');
          await targetPage.goto(elmHomeUrl, { waitUntil: 'domcontentloaded' });
        }
        await openElmTileIfOnLaunchpad(targetPage, log);
        if (await checkElmReady(targetPage, stepMs)) {
          return;
        }
      } catch (err) {
        if (abort.signal.aborted) throw abort.signal.reason;
        const msg = String(err?.message ?? '');
        if (targetPage.isClosed?.() || /Target (?:page, context or browser|closed)/i.test(msg)) {
          throw new SetupError('Chromium was closed before SAP login finished.');
        }
        // Still waiting for user login
      }
      abort.signal.throwIfAborted();
      try {
        const run = await read('pipelinerun', pipelineRun);
        if (run?.metadata?.uid !== pipelineRunUID) {
          throw new SetupError('PipelineRun UID does not match the expected run.');
        }
        const cond = run?.status?.conditions?.find((c) => c.type === 'Succeeded');
        const stopping = cond?.status === 'Unknown'
          && ['PipelineRunStopping', 'CancelledRunningFinally', 'StoppedRunningFinally', 'Cancelled'].includes(cond.reason);
        const finished = cond && (cond.status === 'True' || cond.status === 'False');
        if (stopping || finished) {
          throw new SetupError('PipelineRun is stopping while waiting for SAP login.');
        }
      } catch (err) {
        if (err instanceof SetupError && /PipelineRun|UID/i.test(err.message)) throw err;
      }
      await pause(stepMs);
    }
  };

  const createKeepAlive = (context, mainPage) => {
    let keepAlivePage = null;
    let lastPingAt = Date.now();
    let lastHeartbeatAt = Date.now();

    return {
      async tick(waitLabel, resumeState) {
        if (Date.now() - lastPingAt < keepAliveMs) return;
        abort.signal.throwIfAborted();
        if (!keepAlivePage) {
          keepAlivePage = await context.newPage();
          await mainPage.bringToFront?.();
        }
        let alive = false;
        try {
          await keepAlivePage.goto(elmHomeUrl, { waitUntil: 'domcontentloaded' });
          alive = await checkElmReady(keepAlivePage, keepAliveCheckTimeoutMs);
        } catch {
          alive = false;
        }
        if (alive) {
          lastPingAt = Date.now();
          if (Date.now() - lastHeartbeatAt >= heartbeatMs) {
            log(`SAP session alive, waiting for ${waitLabel}`);
            lastHeartbeatAt = Date.now();
          }
          return;
        }
        await waitForUnboundedLogin(keepAlivePage);
        await mainPage.bringToFront?.();
        lastPingAt = Date.now();
        lastHeartbeatAt = Date.now();
        await writeStatus(directory, resumeState, metadata);
      },
    };
  };

  let keepAlive = null;

  // After the wait the status returns to resumeState: 'automating' once the browser runs.
  const waitForPipeline = async (pipelineTaskName, resumeState = 'automating') => {
    abort.signal.throwIfAborted();
    log(`Waiting for pipeline task ${pipelineTaskName}.`);
    await writeStatus(directory, 'waiting-for-pipeline', { ...metadata, pipelineTask: pipelineTaskName });
    const waitOptions = { pipelineRun, pipelineRunUID, pipelineTaskName, signal: abort.signal };
    if (isChained && keepAlive) {
      waitOptions.intervalMs = Math.min(pollMs, keepAliveMs);
      waitOptions.onWait = () => keepAlive.tick(pipelineTaskName, 'waiting-for-pipeline');
    }
    await waitForTask(read, waitOptions);
    await writeStatus(directory, resumeState, metadata);
  };

  let loadedCells = null;
  const loadCells = async (resumeState) => {
    const cells = await profile.loadCells(read, options, {
      waitForTask: (pipelineTaskName) => waitForPipeline(pipelineTaskName, resumeState), dir: workDir,
    });
    loadedCells = cells;
    return cells;
  };

  const handOver = async (error, part = currentPart, { exitAfterFinish = true } = {}) => {
    await rm(join(directory, 'finish'), { force: true });
    await writeStatus(directory, 'failed', metadata);
    logError('Browser automation stopped before it finished.');
    logDetails(error, logError);
    log(profile.handOverHint ? profile.handOverHint(part, options) : handOverHint(part, options, profile.handOverFolders(options)));
    await notify('handover', part);
    if (exitAfterFinish) {
      log('When done, close Chromium or run:');
    } else {
      log('When done with this part, run (closing Chromium ends the session):');
    }
    log(`oc -n ${options.namespace} exec ${options.podName} -c step-browser -- node /opt/sap-browser/control.mjs finish`);
    try {
      await waitForFinish(directory, abort.signal, finishInterval);
    } catch {
      if (!exitAfterFinish && abort.signal.aborted) throw abort.signal.reason;
      // Single-phase mode: Chromium closed, session deadline or interruption ends the hand-over either way.
    }
    if (!exitAfterFinish && abort.signal.aborted) throw abort.signal.reason;
    return 'handed-over';
  };

  const session = async () => {
    await rm(join(directory, 'finish'), { force: true });
    let inputs;
    let cells;
    if (mode === 'auto') {
      await writeStatus(directory, 'loading-inputs', metadata);
      // Only deploy / chained run needs the run's credentials; upgrade and teardown need the node name.
      inputs = phase === 'deploy' || isChained ? await profile.loadInputs(read, options, { dir: workDir }) : { clusterName };
      if (options.bucket) {
        s3 = s3Factory({
          endpoint: options.bucket.endpoint, bucket: options.bucket.name,
          credentials: options.bucket.credentials, home: workDir,
        });
      } else if (phase !== 'teardown' && !profile.bucketOptional) {
        throw new SetupError(`The ${phase} phase needs the bucket.`);
      }
      // Before the browser exists, waits for pipeline tasks return to loading-inputs.
      if (!isChained && phase !== 'deploy') cells = await loadCells('loading-inputs');
    }
    abort.signal.throwIfAborted();
    await writeStatus(directory, 'opening-route', metadata);
    routeOpening = openRouteFor(client, {
      name: routeName(clusterName), podName: options.podName, podUID: options.podUID,
      taskRunName: options.taskRunName, serviceAccount: options.serviceAccount,
    });
    const route = await routeOpening;
    routeUrl = route.url;
    abort.signal.throwIfAborted();
    log(`Open ${route.url}, log in to OpenShift, then log in to SAP in the browser shown.`);
    browserLaunching = launchBrowser();
    const browser = await browserLaunching;
    browser.on('disconnected', () => {
      if (!closing) abort.abort(new SetupError('Chromium was closed before the session finished.'));
    });
    const context = await browser.newContext({ viewport: null });
    context.setDefaultTimeout(30000);
    context.setDefaultNavigationTimeout?.(90000);
    const page = await context.newPage();
    await writeStatus(directory, 'waiting-for-login', metadata);
    if (options.loginMinutes == null) {
      await waitForUnboundedLogin(page, { navigate: true, initial: true });
    } else {
      await waitForLogin(page, options, { signal: abort.signal, retryDelayMs: loginRetryDelayMs, onReady: () => notify('login'), log, onResolvedHomeUrl: updateElmHomeUrl });
    }

    if (mode === 'inspect') {
      await writeStatus(directory, 'inspecting', metadata);
      log('Inspector is open after login. Resume Inspector when the walkthrough is finished.');
      log('Recordings can contain entered credentials; keep them private.');
      await page.pause();
      return 'inspection-finished';
    }

    if (isChained) {
      keepAlive = createKeepAlive(context, page);
    }

    const returnToElm = async () => {
      await page.bringToFront?.();
      if (/#Shell-home(?:[/?&#]|$)/i.test(elmHomeUrl)) {
        updateElmHomeUrl(typeof page.url === 'function' ? page.url() : '');
      }
      try {
        await page.goto(elmHomeUrl, { waitUntil: 'domcontentloaded' });
      } catch {
        throw new SetupError('Chromium could not open the ELM URL.');
      }
      try {
        await openElmTileIfOnLaunchpad(page, log, { waitMs: Math.min(keepAliveCheckTimeoutMs, 15000) });
        const ready = await checkElmReady(page, keepAliveCheckTimeoutMs);
        if (!ready) throw new Error('ELM Edge Nodes page not ready');
      } catch {
        await waitForUnboundedLogin(page);
      }
    };

    // SAP ended the session mid-flow: the user logs in again, then the flow retries its step.
    const relogin = async () => {
      if (options.loginMinutes == null) {
        await waitForUnboundedLogin(page, { navigate: true });
      } else {
        log('SAP ended the session: log in to SAP again in the browser shown.');
        await writeStatus(directory, 'waiting-for-login', metadata);
        await waitForLogin(page, options, { signal: abort.signal, retryDelayMs: loginRetryDelayMs, onReady: () => notify('relogin'), log, onResolvedHomeUrl: updateElmHomeUrl });
      }
      await writeStatus(directory, 'automating', metadata);
    };
    const edgeNodes = profile.edgeNodes ? profile.edgeNodes(options) : undefined;
    const meshTask = typeof profile.meshTask === 'function' ? profile.meshTask(options) : profile.meshTask;
    const common = {
      artifactConfig: env.SAP_BROWSER_ARTIFACTS,
      page, steps, isSteps, inputs, nodes: edgeNodes, s3, s3Prefix, dir: workDir, waitForLogin: relogin, log,
      diagnosticSeconds: options.diagnosticSeconds,
      pollMs, timeoutMs: flowTimeoutMs(),
      loadKubeconfig: (node) => profile.loadKubeconfig(read, options, node),
      ...(deps.targetCluster ? { targetCluster: deps.targetCluster } : {}),
      ...(profile.extraFlowContext ? profile.extraFlowContext(options) : {}),
    };

    const runPart = async (partName, fn) => {
      currentPart = partName;
      await writeStatus(directory, 'automating', metadata);
      let partOutcome;
      try {
        partOutcome = await fn();
        if (!flowOutcomes[partName].includes(partOutcome)) {
          throw new FlowFailure(new SetupError('The browser flow did not produce a valid outcome.'));
        }
      } catch (error) {
        if (abort.signal.aborted) throw abort.signal.reason;
        const cause = error instanceof FlowFailure ? error.cause : error;
        partOutcome = await handOver(cause, partName, { exitAfterFinish: false });
      }
      partOutcomes[partName] = partOutcome;
      return partOutcome;
    };

    if (isChained) {
      const gates = profile.approvalGates ?? {};
      const waitIntervalMs = Math.min(pollMs, keepAliveMs);
      const approverName = `system:serviceaccount:${options.namespace}:${options.serviceAccount}`;
      let upgradeVersion = options.upgradeVersion ?? '';

      const tryAutoApprove = async (gateName, reason) => {
        try {
          const result = await approveGate(client, {
            pipelineRun,
            pipelineRunUID,
            approvalTaskName: gateName,
            approverName,
            signal: abort.signal,
          });
          if (result === 'already-approved') {
            log(`Approval gate ${gateName} is already approved.`);
          } else if (result === 'already-rejected') {
            log(`Approval gate ${gateName} was already rejected.`);
          } else {
            log(`Auto-approved ${gateName} (${reason}).`);
          }
          return result;
        } catch (error) {
          if (abort.signal.aborted) throw abort.signal.reason;
          log(`Could not auto-approve ${gateName} (${error?.message || 'unknown error'}); approve it manually to continue.`);
          return 'manual';
        }
      };

      const waitAndAutoApprove = async (gateName, reason) => {
        await writeStatus(directory, 'waiting-for-pipeline', { ...metadata, pipelineTask: gateName });
        const gateState = await waitForGate(read, {
          pipelineRun,
          pipelineRunUID,
          approvalTaskName: gateName,
          signal: abort.signal,
          intervalMs: waitIntervalMs,
          waitForPending: true,
          onWait: () => keepAlive.tick(gateName, 'waiting-for-pipeline'),
        });
        if (gateState === 'pending') {
          return await tryAutoApprove(gateName, reason);
        }
        return gateState;
      };

      const resolveElm = (dir) => {
        const cliStore = s3 ?? { list: async () => [], put: async () => {} };
        return fetchElm(cliStore, dir, { downloadInBrowser: () => steps.downloadElmCli(page, { dir, log }) });
      };

      const deployOutcome = await runPart('deploy', () => flows.deploy({
        ...common,
        timeoutMs: flowTimeoutMs(),
        clusterEdgeNodeId: options.clusterEdgeNodeId,
        leftoverPolicy: profile.leftoverPolicy,
        meshTask,
        loadCells: () => loadCells(),
        waitForTask: (pipelineTaskName) => waitForPipeline(pipelineTaskName),
        loadKubeconfig: (node) => profile.loadKubeconfig(read, options, node),
        fetchElm: resolveElm,
        elmInit: (elmOptions) => elmInit({ ...elmOptions, log }),
        password: newPassword(),
        recordNode,
        readNodeRecord,
        onResolvedUpgradeVersion: (version) => {
          if (!upgradeVersion && version) upgradeVersion = version;
        },
      }));
      await writeDeployMarker(deployOutcome);
      log(`Browser deploy part finished (${deployOutcome}).`);

      if (options.autoApprove && gates.deploy) {
        if (deployOutcome === 'deployed') {
          const deployGate = await waitAndAutoApprove(gates.deploy, 'browser deploy succeeded');
          if (deployGate === 'run-stopping' || deployGate === 'run-finished') {
            log(`PipelineRun ended before ${gates.deploy} (${deployGate}). Delete the EIC deployment and Edge Node ${clusterName} in ELM by hand.`);
            return deployOutcome;
          }
        } else {
          log(`Skipping auto-approval of ${gates.deploy} (deploy outcome: ${deployOutcome}); approve it manually once ready.`);
        }
      }

      // If installVersion requested an auto pair without reaching deploy resolution (e.g. already deployed),
      // keep the spec so upgradeEic resolves the highest matching release in Round 2.
      if (!upgradeVersion && isAutoVersionSpec(options.installVersion)) {
        upgradeVersion = options.installVersion;
      }

      const ensureCells = async () => {
        if (loadedCells) return loadedCells;
        return await loadCells('waiting-for-pipeline');
      };

      if (upgradeVersion || profile.alwaysRunUpgradePart) {
        currentPart = 'upgrade';
        await writeStatus(directory, 'waiting-for-pipeline', { ...metadata, pipelineTask: gates.upgrade });
        const upgradeGateState = await waitForGate(read, {
          pipelineRun,
          pipelineRunUID,
          approvalTaskName: gates.upgrade,
          signal: abort.signal,
          intervalMs: waitIntervalMs,
          waitForPending: true,
          onWait: () => keepAlive.tick(gates.upgrade, 'waiting-for-pipeline'),
        });

        if (upgradeGateState === 'pending') {
          log(`Upgrade window open; approve ${gates.upgrade} only after the browser upgrade part finishes.`);
          let upgradeCells;
          try {
            upgradeCells = await ensureCells();
            await returnToElm();
          } catch (error) {
            if (abort.signal.aborted) throw abort.signal.reason;
            partOutcomes.upgrade = await handOver(error, 'upgrade', { exitAfterFinish: false });
            upgradeCells = null;
          }
          if (upgradeCells) {
            await runPart('upgrade', () => flows.upgrade({
              ...common,
              timeoutMs: flowTimeoutMs(),
              cells: upgradeCells,
              version: upgradeVersion,
              waitForMarker,
            }));
          }
          if (partOutcomes.upgrade === 'upgraded' || partOutcomes.upgrade === 'nothing-to-upgrade') {
            if (options.autoApprove) {
              await tryAutoApprove(gates.upgrade, `browser upgrade ${partOutcomes.upgrade}`);
            } else {
              log(`Upgrade part finished (${partOutcomes.upgrade}); ${gates.upgrade} can be approved now.`);
            }
          } else if (options.autoApprove) {
            log(`Skipping auto-approval of ${gates.upgrade} (upgrade outcome: ${partOutcomes.upgrade}); approve it manually once ready.`);
          }
        } else if (upgradeGateState === 'run-stopping' || upgradeGateState === 'run-finished') {
          log(`PipelineRun ended before upgrade (${upgradeGateState}). Delete the Edge Node ${clusterName} in ELM by hand.`);
          return deployOutcome;
        } else {
          log(`Skipping browser upgrade: ${gates.upgrade} already ended (${upgradeGateState}).`);
        }
      } else if (options.autoApprove && gates.upgrade && deployOutcome === 'deployed') {
        const upgradeGate = await waitAndAutoApprove(gates.upgrade, 'no EIC upgrade configured');
        if (upgradeGate === 'run-stopping' || upgradeGate === 'run-finished') {
          log(`PipelineRun ended before ${gates.upgrade} (${upgradeGate}). Delete the EIC deployment and Edge Node ${clusterName} in ELM by hand.`);
          return deployOutcome;
        }
      }

      if (options.autoApprove && gates.route) {
        const routeGate = await waitAndAutoApprove(gates.route, 'Round 2 tests passed');
        if (routeGate === 'run-stopping' || routeGate === 'run-finished') {
          log(`PipelineRun ended before ${gates.route} (${routeGate}). Delete the EIC deployment and Edge Node ${clusterName} in ELM by hand.`);
          return partOutcomes.upgrade !== 'not-run' ? partOutcomes.upgrade : deployOutcome;
        }
      }

      currentPart = 'teardown';
      let diagnosticsCompleted = false;
      const runPostTestDiagnostics = async () => {
        if (!flows.diagnostics || diagnosticsCompleted) return;
        const diagCells = await ensureCells();
        if (!diagCells.some((cell) => cell.eic?.sharedFsStorageClass)) return;
        log('All endpoint tests finished; running MPL diagnostics before teardown approval.');
        await writeStatus(directory, 'automating', metadata);
        try {
          await returnToElm();
          await flows.diagnostics({
            ...common,
            timeoutMs: flowTimeoutMs(),
            cells: diagCells,
            readNodeRecord,
          });
          diagnosticsCompleted = true;
          log('Post-test MPL diagnostics passed; waiting for manual teardown approval.');
        } catch (error) {
          if (abort.signal.aborted) throw abort.signal.reason;
          logError('Post-test MPL diagnostics failed; continuing to wait for teardown approval.');
          logDetails(error, logError);
        } finally {
          await writeStatus(directory, 'waiting-for-pipeline', { ...metadata, pipelineTask: gates.teardown });
        }
      };

      await writeStatus(directory, 'waiting-for-pipeline', { ...metadata, pipelineTask: gates.teardown });
      const teardownGateState = await waitForGate(read, {
        pipelineRun,
        pipelineRunUID,
        approvalTaskName: gates.teardown,
        signal: abort.signal,
        intervalMs: waitIntervalMs,
        onPending: async () => {
          await runPostTestDiagnostics();
          if (!options.skipTeardown) await notify('teardown');
        },
        onWait: () => keepAlive.tick(gates.teardown, 'waiting-for-pipeline'),
      });

      if (teardownGateState === 'approved' && !options.skipTeardown) {
        // A manual handover cannot attest to a successful diagnostic or removal.
        partOutcomes.teardown = 'failed';
        const teardownCells = await ensureCells();
        await returnToElm();
        const result = await flows.teardown({
          ...common,
          timeoutMs: flowTimeoutMs(),
          cells: teardownCells,
          readNodeRecord,
          skipDiagnostics: diagnosticsCompleted,
        });
        if (!flowOutcomes.teardown.includes(result)) throw new SetupError('ELM cleanup was not confirmed.');
        partOutcomes.teardown = result;
        return partOutcomes.teardown;
      }

      const skipReason = options.skipTeardown ? 'skipTeardown is true' : `${gates.teardown} ended with ${teardownGateState}`;
      log(`Skipping browser teardown (${skipReason}): Edge Node ${clusterName} and its EIC deployment remain in ELM.`);
      return partOutcomes.upgrade !== 'not-run' ? partOutcomes.upgrade : partOutcomes.deploy;
    }

    await writeStatus(directory, 'automating', metadata);
    let outcome;
    try {
      if (phase === 'deploy') {
        outcome = await flows.deploy({
          ...common,
          clusterEdgeNodeId: options.clusterEdgeNodeId,
          leftoverPolicy: profile.leftoverPolicy,
          meshTask,
          loadCells: () => loadCells(),
          waitForTask: (pipelineTaskName) => waitForPipeline(pipelineTaskName),
          loadKubeconfig: (node) => profile.loadKubeconfig(read, options, node),
          fetchElm: (dir) => fetchElm(s3, dir, { downloadInBrowser: () => steps.downloadElmCli(page, { dir, log }) }),
          elmInit: (elmOptions) => elmInit({ ...elmOptions, log }),
          password: newPassword(),
          recordNode,
          readNodeRecord,
        });
      } else if (phase === 'upgrade') {
        outcome = await flows.upgrade({ ...common, cells, version: options.upgradeVersion ?? '', waitForMarker });
      } else {
        outcome = await flows.teardown({ ...common, cells, readNodeRecord });
      }
    } catch (error) {
      throw new FlowFailure(error);
    }
    if (!flowOutcomes[phase].includes(outcome)) {
      throw new FlowFailure(new SetupError('The browser flow did not produce a valid outcome.'));
    }
    return outcome;
  };

  try {
    if (mode === 'auto') {
      // Downloads, the restricted kubeconfig, context.cfg and the node record stay in this folder only.
      workDir = await mkdtemp(join(directory, `${profile.name}-work-`));
      await chmod(workDir, 0o700);
    }
    let outcome;
    try {
      // The deadline covers inputs, Route, login, automation and the hand-over.
      outcome = await Promise.race([stopped, session()]);
    } catch (error) {
      // Deadline, interruption or Chromium closed: the session failed, nothing to hand over.
      if (abort.signal.aborted) {
        if (isChained && mode === 'auto') {
          if (!deployMarkerWritten) {
            partOutcomes.deploy = 'failed';
            await writeDeployMarker('failed');
          }
          log(`Remaining parts not run. Delete the EIC deployment and the Edge Node ${clusterName} in ELM before approving teardown.`);
        }
        throw abort.signal.reason;
      }
      if (!(error instanceof FlowFailure)) {
        await notify('failed');
        if (isChained && mode === 'auto' && !deployMarkerWritten) {
          partOutcomes.deploy = 'failed';
          await writeDeployMarker('failed');
        }
        throw error;
      }
      return await handOver(error.cause);
    }
    if (!isChained && flowOutcomes[phase]) {
      partOutcomes[phase] = outcome;
    }
    await writeStatus(directory, outcome, metadata).catch(() => {});
    return outcome;
  } finally {
    closing = true;
    clearTimeout(timer);
    process.removeListener('SIGTERM', interrupted);
    process.removeListener('SIGINT', interrupted);
    const browser = await browserLaunching?.catch(() => undefined);
    try { await browser?.close(); } catch { /* already gone */ }
    const route = await routeOpening?.catch(() => undefined);
    try { await route?.close(); } catch { /* close() warns on its own */ }
    if (workDir) await rm(workDir, { recursive: true, force: true }).catch(() => {});
  }
}

// The Tekton wrapper checks the teardown result before permitting cluster destruction.
export async function runBrowserTask(env, deps, profile) {
  const log = deps.log ?? console.log;
  const logError = deps.logError ?? console.error;
  const partOutcomes = { deploy: 'not-run', upgrade: 'not-run', teardown: 'not-run' };
  let outcome;
  try {
    outcome = await runSession(env, deps, profile, log, logError, partOutcomes);
  } catch (error) {
    logError('SAP browser task stopped.');
    logDetails(error, logError);
    logError(env.SAP_BROWSER_PHASE === 'run' && env.SAP_BROWSER_MODE === 'auto'
      ? 'The browser could not confirm cleanup. Automatic cluster teardown is blocked.'
      : 'The pipeline run continues on the manual path.');
    outcome = 'failed';
  }
  log(`SAP browser outcome: ${outcome}`);
  const extraPaths = profile.outcomeResultPaths?.(env) ?? {};
  const resultFiles = [
    [env.SAP_BROWSER_RESULT_PATH, outcome],
    [extraPaths.deploy, partOutcomes.deploy],
    [extraPaths.upgrade, partOutcomes.upgrade],
    [extraPaths.teardown, partOutcomes.teardown],
  ];
  for (const [path, value] of resultFiles) {
    if (!path) continue;
    try {
      await writeFile(path, value, { mode: 0o600 });
    } catch {
      logError('Cannot write the outcome result.');
    }
  }
  return outcome;
}
