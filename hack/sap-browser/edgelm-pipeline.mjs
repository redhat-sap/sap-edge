// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { browserPhase, bucketOptions, pipelinePodOptions, runBrowserTask, sessionLimits } from './browser-session.mjs';
import { runEdgelmDeployFlow, runEdgelmSmoketestFlow, runEdgelmTeardownFlow } from './edgelm-flow.mjs';
import { SetupError } from './inputs.mjs';

export { chromiumLaunchOptions } from './browser-session.mjs';

const EDGELM_MAX_SESSION_MINUTES = 20160;
const EDGELM_FLOW_TIMEOUT_MINUTES = 180;
const EDGELM_PHASES = ['deploy', 'upgrade', 'teardown', 'run'];
const PLATFORMS = ['aro-hcp', 'rosa', 'roks'];
const kubernetesName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/;
const labelKeyPattern = /^[A-Za-z0-9]([A-Za-z0-9._/-]*[A-Za-z0-9])?$/;
const versionPattern = /^(?:[0-9A-Za-z][0-9A-Za-z.+-]*)?$/;

function flag(env, key, defaultValue = 'false') {
  const value = env[key] || defaultValue;
  if (!['true', 'false'].includes(value)) throw new SetupError(`${key} must be true or false.`);
  return value === 'true';
}

export function edgelmPipelineOptions(env) {
  const pod = pipelinePodOptions(env);
  const phase = browserPhase(env, EDGELM_PHASES);
  const platform = env.SAP_BROWSER_PLATFORM || '';
  if (!PLATFORMS.includes(platform)) {
    throw new SetupError(`SAP_BROWSER_PLATFORM must be ${PLATFORMS.join(', ')}.`);
  }
  if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(env.CLUSTER_NAME ?? '')) {
    throw new SetupError('Missing or invalid CLUSTER_NAME.');
  }
  const mainNamespace = env.MAIN_NAMESPACE || 'edgelm';
  if (!kubernetesName.test(mainNamespace)) {
    throw new SetupError('Invalid MAIN_NAMESPACE.');
  }
  const kubeconfigSecretName = env.KUBECONFIG_SECRET_NAME ?? '';
  if (pod.mode === 'auto' && !kubernetesName.test(kubeconfigSecretName)) {
    throw new SetupError('Missing or invalid KUBECONFIG_SECRET_NAME.');
  }

  const refAppSolution = env.REF_APP_SOLUTION ?? '';
  if (refAppSolution.length > 100 || /[\p{Cc}]/u.test(refAppSolution)) {
    throw new SetupError('Invalid REF_APP_SOLUTION.');
  }
  const refAppDeploymentName = env.REF_APP_DEPLOYMENT_NAME || 'edgelm-smoketest';
  if (!kubernetesName.test(refAppDeploymentName)) {
    throw new SetupError('Invalid REF_APP_DEPLOYMENT_NAME.');
  }
  for (const key of ['REF_APP_INSTALL_VERSION', 'REF_APP_UPGRADE_VERSION']) {
    if (!versionPattern.test(env[key] ?? '') || (env[key] ?? '').length > 40) {
      throw new SetupError(`Invalid ${key}.`);
    }
  }

  const testLabelKey = env.TEST_LABEL_KEY || 'labels.edgelm-test';
  const testLabelValue = env.TEST_LABEL_VALUE || 'true';
  const testAnnotationKey = env.TEST_ANNOTATION_KEY || 'annotation.kubernetes.io/edgelm-test';
  const testAnnotationValue = env.TEST_ANNOTATION_VALUE || 'true';
  for (const [k, v] of [['TEST_LABEL_KEY', testLabelKey], ['TEST_ANNOTATION_KEY', testAnnotationKey]]) {
    if (!labelKeyPattern.test(v)) throw new SetupError(`Invalid ${k}.`);
  }

  const { sessionMinutes, loginMinutes } = sessionLimits(env, {
    limitMinutes: EDGELM_MAX_SESSION_MINUTES,
    defaultMinutes: null,
    optional: true,
    loginOptional: true,
  });
  const keepAliveMinutes = Number(env.SAP_BROWSER_KEEP_ALIVE_MINUTES || 10);
  if (!Number.isFinite(keepAliveMinutes) || keepAliveMinutes < 1 || keepAliveMinutes > 1440) {
    throw new SetupError('SAP_BROWSER_KEEP_ALIVE_MINUTES must be 1-1440 minutes.');
  }

  const options = {
    ...pod,
    platform,
    phase,
    clusterName: env.CLUSTER_NAME,
    mainNamespace,
    kubeconfigSecretName,
    s3Prefix: `edgelm/${env.CLUSTER_NAME}/`,
    highAvailability: flag(env, 'HIGH_AVAILABILITY'),
    skipTeardown: flag(env, 'SKIP_TEARDOWN'),
    autoApprove: flag(env, 'SAP_BROWSER_AUTO_APPROVE', 'true'),
    upgradeElm: flag(env, 'UPGRADE_ELM'),
    runSmoketests: flag(env, 'RUN_SMOKETESTS', 'true'),
    installVersion: env.REF_APP_INSTALL_VERSION ?? 'auto',
    refApp: {
      solution: refAppSolution,
      deploymentName: refAppDeploymentName,
      installVersion: env.REF_APP_INSTALL_VERSION ?? 'auto',
      upgradeVersion: env.REF_APP_UPGRADE_VERSION ?? '',
    },
    upgradeVersion: env.REF_APP_UPGRADE_VERSION ?? '',
    smoketestConfig: {
      labelKey: testLabelKey,
      labelValue: testLabelValue,
      annotationKey: testAnnotationKey,
      annotationValue: testAnnotationValue,
    },
    sessionMinutes,
    loginMinutes,
    keepAliveMinutes,
  };

  if (pod.mode === 'auto' && env.BUCKET_HOST?.trim()) {
    options.bucket = bucketOptions(env, { purpose: 'optional ELM CLI caching' });
  }
  return options;
}

async function loadKubeconfigFromSecret(read, options) {
  const secret = await read('secret', options.kubeconfigSecretName);
  const encoded = secret?.data?.kubeconfig;
  if (typeof encoded !== 'string' || !encoded.trim()) {
    throw new SetupError(`Secret ${options.kubeconfigSecretName} has no kubeconfig key.`);
  }
  return Buffer.from(encoded, 'base64').toString('utf8');
}

function edgelmHandOverHint(part, options) {
  if (part === 'deploy') {
    return `The browser stays open: finish registering Edge Node ${options.clusterName} and deploying the reference app in ELM by hand.`;
  }
  if (part === 'upgrade') {
    return `The browser stays open: finish the EdgeLM upgrades and smoketests (Monitoring & Logging, labels/annotations, Reconcile, diagnostics download) for ${options.clusterName} by hand.`;
  }
  return `The browser stays open: delete the reference app and remove Edge Node ${options.clusterName} in ELM by hand.`;
}

export const edgelmProfile = {
  name: 'edgelm',
  options: edgelmPipelineOptions,
  sessionLimitMinutes: null,
  maxSessionMinutes: EDGELM_MAX_SESSION_MINUTES,
  flowTimeoutMinutes: EDGELM_FLOW_TIMEOUT_MINUTES,
  allowChainedRun: true,
  bucketOptional: true,
  alwaysRunUpgradePart: true,
  outcomeResultPaths: (env) => ({
    deploy: env.SAP_BROWSER_DEPLOY_OUTCOME_PATH,
    upgrade: env.SAP_BROWSER_UPGRADE_OUTCOME_PATH,
    teardown: env.SAP_BROWSER_TEARDOWN_OUTCOME_PATH,
  }),
  approvalGates: {
    deploy: 'manual-approval-post-deployment',
    upgrade: 'approval-second-validation-round',
    teardown: 'manual-approval-teardown',
  },
  hub: 'ignore',
  flows: {
    deploy: runEdgelmDeployFlow,
    upgrade: runEdgelmSmoketestFlow,
    teardown: runEdgelmTeardownFlow,
  },
  loadInputs: async (_read, options) => ({
    clusterName: options.clusterName,
    mainNamespace: options.mainNamespace,
    pipelineRun: options.pipelineRun,
    highAvailability: options.highAvailability,
    proxy: false,
    registry: null,
  }),
  loadCells: async () => [],
  loadKubeconfig: loadKubeconfigFromSecret,
  leftoverPolicy: 'hand-over',
  handOverFolders: () => [],
  handOverHint: edgelmHandOverHint,
  extraFlowContext: (options) => ({
    mainNamespace: options.mainNamespace,
    refApp: options.refApp,
    upgradeElm: options.upgradeElm,
    runSmoketests: options.runSmoketests,
    smoketestConfig: options.smoketestConfig,
  }),
};

export async function main(env = process.env, deps = {}) {
  return runBrowserTask(env, deps, edgelmProfile);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().finally(() => process.exit(0));
}
