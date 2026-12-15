// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { chmod, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserPhase, bucketOptions, pipelinePodOptions, runBrowserTask, sessionLimits } from './browser-session.mjs';
import { decodeSecret, serviceInputs, SetupError } from './inputs.mjs';
import { loadRestrictedKubeconfig } from './roks-inputs.mjs';

export { chromiumLaunchOptions } from './browser-session.mjs';

const HCP_MAX_SESSION_MINUTES = 20160;
const HCP_FLOW_TIMEOUT_MINUTES = 360;
const HCP_PHASES = ['deploy', 'upgrade', 'teardown', 'run'];
const SINGLE_PIPELINE = 'hcp-ossm3-single-eic-validation-pipeline';
const DEDICATED_PIPELINE = 'hcp-ossm3-multi-eic-validation-pipeline';
const MIXED_PIPELINE = 'hcp-ossm3-mixed-edge-node-validation-pipeline';
const clusters = {
  hcp: { param: 'hostedClusterName', pipeline: SINGLE_PIPELINE },
  'hcp-mixed': { param: 'hostedClusterName', pipeline: MIXED_PIPELINE },
  'aro-hcp': { param: 'aroClusterName', pipeline: 'aro-hcp-ossm3-single-eic-validation-pipeline', provider: 'Azure', runtimePrefix: 'aro' },
  aro: { param: 'aroClusterName', pipeline: 'aro-ossm3-single-eic-validation-pipeline', provider: 'Azure', runtimePrefix: 'aro-classic' },
  rosa: { param: 'clusterName', pipeline: 'rosa-ossm3-single-eic-validation-pipeline', provider: 'AWS', runtimePrefix: 'rosa' },
};
const DATASTORE_TYPES = ['redis', 'valkey-standalone', 'valkey-cluster'];
const kubernetesName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const versionPattern = /^(?:[0-9A-Za-z][0-9A-Za-z.+-]*)?$/;
// The only credential Secret keys the session decodes; never the kubeconfig key.
const CREDENTIAL_KEYS = [
  'postgres-host', 'postgres-port', 'postgres-dbname', 'postgres-user', 'postgres-password', 'postgres-tls-root-cert',
  'redis-address', 'redis-password', 'redis-server-name', 'redis-tls-cert',
  'valkey-address', 'valkey-password', 'valkey-mode', 'valkey-server-name', 'valkey-tls-cert',
  'ingress-domain',
];
const REGISTRY_KEYS = ['registry', 'username', 'password', 'ca.crt'];

function flag(env, key) {
  const value = env[key] || 'false';
  if (!['true', 'false'].includes(value)) throw new SetupError(`${key} must be true or false.`);
  return value === 'true';
}

export function hcpPipelineOptions(env) {
  const pod = pipelinePodOptions(env);
  const phase = browserPhase(env, HCP_PHASES);
  if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(env.HOSTED_CLUSTER_NAME ?? '')) throw new SetupError('Missing or invalid HOSTED_CLUSTER_NAME.');
  if (!/^restricted-resources\/[a-z0-9][a-z0-9.-]*\/$/.test(env.S3_PREFIX ?? '')) {
    throw new SetupError('S3_PREFIX must be restricted-resources/<folder>/.');
  }
  // '' is the single-EIC pipeline; 1-9 cells the multi-EIC one.
  if (!/^[1-9]?$/.test(env.CELL_COUNT ?? 'unset')) throw new SetupError('CELL_COUNT must be empty (single EIC) or 1-9.');
  const platform = env.SAP_BROWSER_PLATFORM || 'hcp';
  if (!Object.hasOwn(clusters, platform)) throw new SetupError('Invalid SAP_BROWSER_PLATFORM.');
  const internal = !['hcp', 'hcp-mixed'].includes(platform);
  if (internal) {
    if (env.CELL_COUNT || env.DATASTORE_TYPE !== 'internal' || env.REGISTRY_SECRET) {
      throw new SetupError('ARO and ROSA require a single EIC with internal services and no registry replication.');
    }
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)+$/.test(env.INGRESS_DOMAIN ?? '')) {
      throw new SetupError('Missing or invalid INGRESS_DOMAIN.');
    }
  } else if (!DATASTORE_TYPES.includes(env.DATASTORE_TYPE)) throw new SetupError(`DATASTORE_TYPE must be ${DATASTORE_TYPES.join(', ')}.`);
  if (platform === 'hcp-mixed' && env.CELL_COUNT !== '3') {
    throw new SetupError('hcp-mixed requires CELL_COUNT=3.');
  }
  if (!/^pr-[0-9]+$/.test(env.DEPLOYMENT_NAME_PREFIX ?? '')) throw new SetupError('DEPLOYMENT_NAME_PREFIX must be pr-<number>.');
  const solution = env.SAP_EIC_SOLUTION ?? '';
  if (solution.length > 100 || /[\p{Cc}]/u.test(solution)) throw new SetupError('Invalid SAP_EIC_SOLUTION.');
  for (const key of ['SAP_EIC_INSTALL_VERSION', 'SAP_EIC_UPGRADE_VERSION']) {
    if (!versionPattern.test(env[key] ?? '') || (env[key] ?? '').length > 40) throw new SetupError(`Invalid ${key}.`);
  }
  const sharedFsStorageClass = platform === 'rosa' ? '' : env.SHARED_FS_STORAGE_CLASS || (internal ? '' : 'nfs-rwx');
  if (sharedFsStorageClass && !kubernetesName.test(sharedFsStorageClass)) throw new SetupError('Invalid SHARED_FS_STORAGE_CLASS.');
  const { sessionMinutes, loginMinutes } = sessionLimits(env, {
    limitMinutes: HCP_MAX_SESSION_MINUTES,
    defaultMinutes: null,
    optional: true,
    loginOptional: true,
  });
  const diagnosticSeconds = Number(env.SAP_MPL_DIAGNOSTIC_SECONDS ?? 5);
  if (!Number.isInteger(diagnosticSeconds) || diagnosticSeconds < 1 || diagnosticSeconds > 600) {
    throw new SetupError('SAP_MPL_DIAGNOSTIC_SECONDS must be an integer from 1 to 600.');
  }
  const keepAliveMinutes = Number(env.SAP_BROWSER_KEEP_ALIVE_MINUTES || 10);
  if (!Number.isFinite(keepAliveMinutes) || keepAliveMinutes < 1 || keepAliveMinutes > 1440) {
    throw new SetupError('SAP_BROWSER_KEEP_ALIVE_MINUTES must be 1-1440 minutes.');
  }
  const options = {
    platform, ingressDomain: internal ? env.INGRESS_DOMAIN : '',
    ...pod, phase, clusterName: env.HOSTED_CLUSTER_NAME, s3Prefix: env.S3_PREFIX,
    cellCount: env.CELL_COUNT ? Number(env.CELL_COUNT) : 0,
    datastoreType: env.DATASTORE_TYPE,
    highAvailability: flag(env, 'HIGH_AVAILABILITY'),
    proxy: flag(env, 'PROXY_CONFIGURED'),
    skipTeardown: flag(env, 'SKIP_TEARDOWN'),
    autoApprove: flag(env, 'SAP_BROWSER_AUTO_APPROVE'),
    deploymentPrefix: env.DEPLOYMENT_NAME_PREFIX,
    solution, keyAlias: env.SAP_EIC_KEY_ALIAS ?? '', sharedFsStorageClass,
    installVersion: env.SAP_EIC_INSTALL_VERSION ?? '', upgradeVersion: env.SAP_EIC_UPGRADE_VERSION ?? '',
    registrySecret: env.REGISTRY_SECRET ?? '',
    sessionMinutes, loginMinutes, keepAliveMinutes, diagnosticSeconds,
  };
  // Every automated phase reads the cells and the bucket (teardown: the ownership record).
  if (pod.mode === 'auto') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.keyAlias)) throw new SetupError('Missing or invalid SAP_EIC_KEY_ALIAS.');
    if (!internal && (phase === 'deploy' || phase === 'run') && !kubernetesName.test(options.registrySecret)) {
      throw new SetupError('Missing or invalid REGISTRY_SECRET.');
    }
    options.bucket = bucketOptions(env, { purpose: 'the auto mode' });
  }
  return options;
}

// Single EIC: one cell without suffixes; dedicated: cells 1..cellCount with -N suffixes.
function cellNames(options) {
  if (!options.cellCount) {
    return [{ suffix: '', task: 'get-all-accesses', secret: `eic-credentials-hcp-${options.clusterName}`, host: 'eic' }];
  }
  return Array.from({ length: options.cellCount }, (_, index) => ({
    suffix: `-${index + 1}`,
    task: `cell${index + 1}-get-all-accesses`,
    secret: `eic-credentials-hcp-${options.clusterName}-eic-${index + 1}`,
    host: `eic-${index + 1}`,
  }));
}

function mixedEdgeNodes(options) {
  return [
    {
      name: `${options.clusterName}-1`,
      mainNamespace: 'edgelm-1',
      elmComponent: 'elm-1',
      kubeconfigTask: 'stack1-generate-sa-based-kubeconfig',
      kubeconfigSecret: `edgelm-kubeconfig-generated-${options.clusterName}-1`,
    },
    {
      name: `${options.clusterName}-2`,
      mainNamespace: 'edgelm-2',
      elmComponent: 'elm-2',
      kubeconfigTask: 'stack2-generate-sa-based-kubeconfig',
      kubeconfigSecret: `edgelm-kubeconfig-generated-${options.clusterName}-2`,
    },
  ];
}

function waitedTasks(options) {
  if (options.platform === 'aro-hcp') {
    return ['deploy-aro-hcp', 'request-elm-access', 'generate-sa-based-kubeconfig', 'request-eic-access', 'configure-mesh-eic'];
  }
  if (options.platform === 'hcp-mixed') {
    return [
      'stack1-generate-sa-based-kubeconfig',
      'stack2-generate-sa-based-kubeconfig',
      ...cellNames(options).map((cell) => cell.task),
      'prepare-namespaces-multi-stack-eic',
    ];
  }
  const access = options.platform === 'hcp'
    ? cellNames(options).map((cell) => cell.task)
    : [`deploy-${options.platform}`, 'validate-and-get-access'];
  return ['generate-sa-based-kubeconfig', ...access, 'configure-mesh-eic'];
}

// This run, its cluster and the pipeline the cell count belongs to. Pipelines as Code
// embeds the pipeline (no pipelineRef): then the embedded spec must hold the tasks
// this session waits for.
async function checkRun(read, options) {
  const run = await read('pipelinerun', options.pipelineRun);
  if (run.metadata?.uid !== options.pipelineRunUID) throw new SetupError('PipelineRun UID does not match this browser task.');
  const cluster = clusters[options.platform];
  const hostedClusterName = run.spec?.params?.find((entry) => entry.name === cluster.param)?.value;
  if (hostedClusterName !== options.clusterName) throw new SetupError('Cluster name does not match this browser task.');
  const expected = options.platform === 'hcp-mixed'
    ? MIXED_PIPELINE
    : (options.cellCount ? DEDICATED_PIPELINE : cluster.pipeline);
  const cellCount = options.cellCount ? `cellCount ${options.cellCount}` : 'An empty cellCount';
  const pipeline = run.spec?.pipelineRef?.name;
  if (pipeline !== undefined) {
    if (pipeline !== expected) throw new SetupError(`${cellCount} needs ${expected}; this run uses another pipeline.`);
    return;
  }
  const tasks = new Set((run.spec?.pipelineSpec?.tasks ?? []).map((task) => task.name));
  const missing = waitedTasks(options).filter((name) => !tasks.has(name));
  if (missing.length) {
    throw new SetupError(`${cellCount} needs ${expected}; this run's pipeline has no task ${missing.join(', ')}.`);
  }
}

function required(data, key, secretName) {
  const value = data[key];
  if (typeof value !== 'string' || !value.trim() || value === 'N/A' || value.includes('N/A:')) {
    throw new SetupError(`Secret ${secretName} has no usable ${key}.`);
  }
  return value;
}

// Decodes only the listed keys: other keys (the admin kubeconfig) are never touched.
async function readKeys(read, name, keys) {
  const secret = await read('secret', name);
  const data = {};
  for (const key of keys) {
    const value = secret.data?.[key];
    if (value !== undefined) data[key] = value;
  }
  return decodeSecret({ data });
}

async function writePrivate(file, content) {
  await writeFile(file, content, { mode: 0o600 });
  // writeFile keeps the mode of a file that already exists.
  await chmod(file, 0o600);
  return file;
}

async function loadHcpInputs(read, options, { dir }) {
  await checkRun(read, options);
  const inputs = {
    clusterName: options.clusterName,
    pipelineRun: options.pipelineRun,
    highAvailability: options.highAvailability,
    proxy: options.proxy,
    registry: null,
  };
  if (!['hcp', 'hcp-mixed'].includes(options.platform)) return inputs;
  const name = options.registrySecret;
  const data = await readKeys(read, name, REGISTRY_KEYS);
  return {
    ...inputs,
    registry: {
      url: required(data, 'registry', name),
      username: required(data, 'username', name),
      password: required(data, 'password', name),
      caCertificateFile: await writePrivate(join(dir, 'registry-ca.crt'), required(data, 'ca.crt', name)),
    },
  };
}

async function loadHcpCells(read, options, { waitForTask, dir }) {
  await checkRun(read, options);
  const { datastoreType, deploymentPrefix } = options;
  const cells = [];
  for (const [index, { suffix, task, secret, host }] of cellNames(options).entries()) {
    const internal = datastoreType === 'internal';
    if (!internal) await waitForTask(task);
    const data = internal ? null : await readKeys(read, secret, CREDENTIAL_KEYS);
    const domain = internal ? options.ingressDomain : data['ingress-domain'];
    if (!domain?.trim()) throw new SetupError(`Secret ${secret} has no ingress-domain; rerun get-all-accesses so it stores the ingress domain.`);
    if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(domain)) {
      throw new SetupError(`Secret ${secret} has an invalid ingress-domain.`);
    }
    const component = `edge-icell${suffix}`;
    // Integration Suite strips hyphens from the runtime ID and does not include
    // the Edge Node. Keep the original PR prefix for Tekton and Slack.
    const runtimePrefix = clusters[options.platform].runtimePrefix;
    const deployment = runtimePrefix
      ? `${runtimePrefix}-${deploymentPrefix.replace('-', '')}-eic`
      : `${deploymentPrefix}-eic${suffix}`;
    const datastoreCA = datastoreType === 'redis' ? 'redis-tls-cert' : 'valkey-tls-cert';
    cells.push({
      component,
      deployment,
      ...(options.platform === 'hcp-mixed' && { edgeNodeName: `${options.clusterName}-${index < 2 ? 1 : 2}` }),
      ...(runtimePrefix && { legacyDeployment: `${deploymentPrefix}-eic` }),
      eic: {
        solution: options.solution,
        version: options.installVersion,
        namespaces: {
          main: component,
          secrets: `edge-icell-secrets${suffix}`,
          ela: `edge-icell-ela${suffix}`,
          services: `edge-icell-services${suffix}`,
          gateways: `istio-gateways${suffix}`,
        },
        virtualHost: `${host}.${domain}`,
        keyAlias: options.keyAlias,
        ...(options.cellCount > 1 && { cloudConnectorVirtualHost: `integration-cell-api${suffix}:8080` }),
        ...(internal && { loadBalancerProvider: clusters[options.platform].provider }),
        sharedFsStorageClass: options.sharedFsStorageClass,
        servicesDeployment: `${deployment}-services`,
        gatewaysDeployment: `${deployment}-gateways`,
      },
      services: internal ? { datastore: { type: 'internal' } } : serviceInputs(data, datastoreType),
      files: internal ? {} : {
        postgresCA: await writePrivate(join(dir, `${component}-postgres-ca.crt`), required(data, 'postgres-tls-root-cert', secret)),
        redisCA: await writePrivate(join(dir, `${component}-datastore-ca.pem`), required(data, datastoreCA, secret)),
      },
    });
  }
  return cells;
}

export const hcpProfile = {
  name: 'hcp',
  options: hcpPipelineOptions,
  sessionLimitMinutes: null,
  maxSessionMinutes: HCP_MAX_SESSION_MINUTES,
  flowTimeoutMinutes: HCP_FLOW_TIMEOUT_MINUTES,
  allowChainedRun: true,
  outcomeResultPaths: (env) => ({
    deploy: env.SAP_BROWSER_DEPLOY_OUTCOME_PATH,
    upgrade: env.SAP_BROWSER_UPGRADE_OUTCOME_PATH,
    teardown: env.SAP_BROWSER_TEARDOWN_OUTCOME_PATH,
  }),
  approvalGates: {
    deploy: 'approval-elm-eic-iflow-deployed',
    upgrade: 'approval-second-test-round',
    upgradeWatcher: 'watch-eic-upgrade-resources',
    route: 'approval-route-test-round',
    teardown: 'approval-teardown',
  },
  // The hub only hosts the cluster; the session reads the pipeline namespace on eic.
  hub: 'ignore',
  pipelines: [SINGLE_PIPELINE, DEDICATED_PIPELINE],
  loadInputs: loadHcpInputs,
  loadCells: loadHcpCells,
  loadKubeconfig: (read, options, node) => loadRestrictedKubeconfig(read,
    options.platform === 'aro-hcp' ? options.pipelineRunUID : (node?.name ?? options.clusterName)),
  leftoverPolicy: 'hand-over',
  meshTask: 'configure-mesh-eic',
  handOverFolders: (options) => ['elm/', ...cellNames(options).map(({ suffix }) => `edge-icell${suffix}/`)],
};

export function profileForPlatform(platform) {
  if (platform === 'hcp-mixed') {
    return {
      ...hcpProfile,
      name: 'hcp-mixed',
      pipelines: [MIXED_PIPELINE],
      meshTask: 'prepare-namespaces-multi-stack-eic',
      edgeNodes: mixedEdgeNodes,
      loadKubeconfig: (read, options, node) => loadRestrictedKubeconfig(read, node?.name ?? `${options.clusterName}-1`),
      handOverFolders: (options) => ['elm-1/', 'elm-2/', ...cellNames(options).map(({ suffix }) => `edge-icell${suffix}/`)],
    };
  }
  if (!['aro', 'aro-hcp', 'rosa'].includes(platform)) return hcpProfile;
  const approvalGates = { ...hcpProfile.approvalGates };
  delete approvalGates.route;
  return { ...hcpProfile, name: platform, pipelines: [clusters[platform].pipeline], approvalGates };
}

// Report all outcomes through result files. Tekton enforces the cleanup gate.
export async function main(env = process.env, deps = {}) {
  return runBrowserTask(env, deps, profileForPlatform(env.SAP_BROWSER_PLATFORM));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Exit explicitly so a child process left by an aborted step cannot hold the task open.
  main().finally(() => process.exit(0));
}
