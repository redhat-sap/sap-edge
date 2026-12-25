// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { chmod, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserPhase, bucketOptions, pipelinePodOptions, runBrowserTask, sessionLimits } from './browser-session.mjs';
import { SetupError } from './inputs.mjs';
import { loadRestrictedKubeconfig, loadRoksInputs } from './roks-inputs.mjs';

export { chromiumLaunchOptions } from './browser-session.mjs';

const ROKS_MAX_SESSION_MINUTES = 20160;
const ROKS_FLOW_TIMEOUT_MINUTES = 360;
const ROKS_PHASES = ['deploy', 'upgrade', 'teardown', 'run'];
const kubernetesName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const versionPattern = /^(?:[0-9A-Za-z][0-9A-Za-z.+-]*)?$/;

function flag(env, key) {
  const value = env[key] || 'false';
  if (!['true', 'false'].includes(value)) throw new SetupError(`${key} must be true or false.`);
  return value === 'true';
}

async function writePrivate(file, content) {
  await writeFile(file, content, { mode: 0o600 });
  // writeFile keeps the mode of a file that already exists.
  await chmod(file, 0o600);
  return file;
}

export function roksPipelineOptions(env) {
  const pod = pipelinePodOptions(env);
  const phase = browserPhase(env, ROKS_PHASES);
  if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(env.CLUSTER_NAME ?? '')) throw new SetupError('Missing or invalid CLUSTER_NAME.');
  const clusterName = env.CLUSTER_NAME;
  const s3Prefix = `restricted-resources/${clusterName}/`;
  if (env.S3_PREFIX !== s3Prefix) throw new SetupError(`S3_PREFIX must be ${s3Prefix}`);
  if (!/^pr-[0-9]+$/.test(env.DEPLOYMENT_NAME_PREFIX ?? '')) throw new SetupError('DEPLOYMENT_NAME_PREFIX must be pr-<number>.');
  const solution = env.SAP_EIC_SOLUTION ?? '';
  if (solution.length > 100 || /[\p{Cc}]/u.test(solution)) throw new SetupError('Invalid SAP_EIC_SOLUTION.');
  for (const key of ['SAP_EIC_INSTALL_VERSION', 'SAP_EIC_UPGRADE_VERSION']) {
    if (!versionPattern.test(env[key] ?? '') || (env[key] ?? '').length > 40) throw new SetupError(`Invalid ${key}.`);
  }
  const sharedFsStorageClass = env.SHARED_FS_STORAGE_CLASS ?? '';
  if (sharedFsStorageClass && !kubernetesName.test(sharedFsStorageClass)) throw new SetupError('Invalid SHARED_FS_STORAGE_CLASS.');
  const { sessionMinutes, loginMinutes } = sessionLimits(env, {
    limitMinutes: ROKS_MAX_SESSION_MINUTES,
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
    ...pod,
    platform: 'roks',
    phase,
    clusterName,
    s3Prefix,
    deploymentPrefix: env.DEPLOYMENT_NAME_PREFIX,
    highAvailability: flag(env, 'HIGH_AVAILABILITY'),
    skipTeardown: flag(env, 'SKIP_TEARDOWN'),
    autoApprove: flag(env, 'SAP_BROWSER_AUTO_APPROVE'),
    solution,
    keyAlias: env.SAP_EIC_KEY_ALIAS ?? '',
    sharedFsStorageClass,
    installVersion: env.SAP_EIC_INSTALL_VERSION ?? '',
    upgradeVersion: env.SAP_EIC_UPGRADE_VERSION ?? '',
    sessionMinutes,
    loginMinutes,
    keepAliveMinutes,
    diagnosticSeconds,
  };
  if (pod.mode === 'auto') {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/.test(options.keyAlias)) {
      throw new SetupError('Missing or invalid SAP_EIC_KEY_ALIAS.');
    }
    if (phase === 'teardown') {
      if (env.BUCKET_HOST?.trim()) {
        options.bucket = bucketOptions(env, { purpose: 'the auto teardown' });
      }
    } else {
      options.bucket = bucketOptions(env, { extraKeys: ['POSTGRES_ADMIN_PASSWORD'], purpose: 'the auto mode' });
      options.postgresPassword = env.POSTGRES_ADMIN_PASSWORD;
    }
  }
  return options;
}

// The input loaders are injectable for tests (deps.loadRoksInputs, deps.loadRestrictedKubeconfig).
function roksProfileWith({ loadRoksInputs: loadInputs = loadRoksInputs, loadRestrictedKubeconfig: loadKubeconfig = loadRestrictedKubeconfig } = {}) {
  return {
    name: 'roks',
    options: roksPipelineOptions,
    sessionLimitMinutes: null,
    maxSessionMinutes: ROKS_MAX_SESSION_MINUTES,
    flowTimeoutMinutes: ROKS_FLOW_TIMEOUT_MINUTES,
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
      teardown: 'approval-teardown',
    },
    hub: 'skip',
    loadInputs: async (read, options) => {
      const inputs = await loadInputs(read, options.pipelineRun, {
        expectedRunUID: options.pipelineRunUID,
        expectedClusterName: options.clusterName,
        postgresPassword: options.postgresPassword,
      });
      const registry = inputs.registry
        ? {
          ...inputs.registry,
          url: inputs.registry.url || `${inputs.registry.server}/${inputs.registry.namespace}`,
        }
        : null;
      return {
        ...inputs,
        highAvailability: options.highAvailability,
        proxy: false,
        registry,
      };
    },
    loadCells: async (read, options, { dir } = {}) => {
      const deployment = `roks-${options.deploymentPrefix.replace('-', '')}-eic`;
      const legacyDeployment = `${options.deploymentPrefix}-eic`;
      if (options.phase === 'teardown') {
        return [{
          component: 'edge-icell',
          deployment,
          legacyDeployment,
          eic: { sharedFsStorageClass: options.sharedFsStorageClass },
        }];
      }
      const inputs = await loadInputs(read, options.pipelineRun, {
        expectedRunUID: options.pipelineRunUID,
        expectedClusterName: options.clusterName,
        postgresPassword: options.postgresPassword,
      });
      const postgresCA = await writePrivate(join(dir, 'edge-icell-postgres-ca.crt'), inputs.attachments.postgresCA);
      const redisCA = await writePrivate(join(dir, 'edge-icell-redis-ca.pem'), inputs.attachments.redisCA);
      return [{
        component: 'edge-icell',
        deployment,
        legacyDeployment,
        eic: {
          solution: options.solution,
          version: options.installVersion,
          namespaces: {
            main: 'edge-icell',
            secrets: 'edge-icell-secrets',
            ela: 'edge-icell-ela',
            services: 'edge-icell-services',
            gateways: 'istio-gateways',
          },
          virtualHost: `eic.${inputs.ingressDomain}`,
          keyAlias: options.keyAlias,
          loadBalancerProvider: 'Other',
          clientIpPreservation: true,
          sharedFsStorageClass: options.sharedFsStorageClass,
          servicesDeployment: `${deployment}-services`,
          gatewaysDeployment: `${deployment}-gateways`,
        },
        services: {
          postgres: {
            host: inputs.postgres.host,
            port: inputs.postgres.port,
            database: inputs.postgres.database,
            username: inputs.postgres.username,
            password: inputs.postgres.password,
          },
          datastore: {
            type: 'redis',
            address: `${inputs.redis.host}:${inputs.redis.port}`,
            mode: 'standalone',
            username: inputs.redis.username,
            password: inputs.redis.password,
            serverName: inputs.redis.host,
          },
        },
        files: { postgresCA, redisCA },
      }];
    },
    loadKubeconfig: (read, options) => loadKubeconfig(read, options.clusterName),
    leftoverPolicy: 'delete',
    meshTask: 'configure-mesh-eic',
    handOverFolders: () => ['elm/', 'edge-icell/'],
  };
}

export const roksProfile = roksProfileWith();

// Report all outcomes through result files. Tekton enforces the cleanup gate.
export async function main(env = process.env, deps = {}) {
  return runBrowserTask(env, deps, roksProfileWith(deps));
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  // Exit explicitly so a child process left by an aborted step cannot hold the task open.
  main().finally(() => process.exit(0));
}
