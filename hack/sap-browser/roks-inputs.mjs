// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

import { decodeSecret, SetupError } from './inputs.mjs';

function parameter(run, name) {
  return run.spec?.params?.find((entry) => entry.name === name)?.value;
}

function required(data, key, context = '') {
  const value = data[key];
  if (typeof value !== 'string' || !value.trim() || value === 'N/A' || value.includes('N/A:')) {
    const suffix = context ? ` ${context}` : '';
    throw new SetupError(`Required credential field is missing or unavailable: ${key}${suffix}`);
  }
  return value;
}

export async function loadRoksInputs(read, pipelineRun, {
  expectedRunUID,
  expectedClusterName,
  postgresPassword,
} = {}) {
  if (!postgresPassword || typeof postgresPassword !== 'string' || !postgresPassword.trim()) {
    throw new SetupError('Postgres password is required.');
  }

  const run = await read('pipelinerun', pipelineRun);
  if (expectedRunUID && run.metadata?.uid !== expectedRunUID) {
    throw new SetupError('PipelineRun UID does not match this browser task.');
  }
  const pipelineName = run.spec?.pipelineRef?.name;
  if (pipelineName !== undefined) {
    if (pipelineName !== 'roks-ossm3-single-eic-validation-pipeline') {
      throw new SetupError('This helper currently supports roks-ossm3-single-eic-validation-pipeline only.');
    }
  } else {
    const tasks = new Set((run.spec?.pipelineSpec?.tasks ?? []).map((task) => task.name));
    const requiredTasks = ['deploy-roks', 'validate-and-get-access', 'registry-access', 'generate-sa-based-kubeconfig', 'configure-mesh-eic'];
    if (requiredTasks.some((name) => !tasks.has(name))) {
      throw new SetupError('This helper currently supports roks-ossm3-single-eic-validation-pipeline only.');
    }
  }

  const clusterName = parameter(run, 'clusterName');
  if (typeof clusterName !== 'string' || !/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(clusterName)) {
    throw new SetupError('PipelineRun has no valid clusterName.');
  }
  if (expectedClusterName && clusterName !== expectedClusterName) {
    throw new SetupError('Cluster name does not match this browser task.');
  }

  // Validate required TaskRuns
  const validateTaskRef = run.status?.childReferences?.find((child) =>
    child.pipelineTaskName === 'validate-and-get-access' && child.kind === 'TaskRun');
  if (!validateTaskRef) {
    throw new SetupError('PipelineRun has not reached validate-and-get-access yet.');
  }

  const registryTaskRef = run.status?.childReferences?.find((child) =>
    child.pipelineTaskName === 'registry-access' && child.kind === 'TaskRun');
  if (!registryTaskRef) {
    throw new SetupError('PipelineRun has not reached registry-access yet.');
  }

  // Check both tasks succeeded
  for (const { name, pipelineTaskName } of [
    { name: validateTaskRef.name, pipelineTaskName: 'validate-and-get-access' },
    { name: registryTaskRef.name, pipelineTaskName: 'registry-access' },
  ]) {
    const task = await read('taskrun', name);
    const ownedByRun = task.metadata?.ownerReferences?.some((owner) => owner.uid === run.metadata?.uid);
    const succeeded = task.status?.conditions?.some((condition) =>
      condition.type === 'Succeeded' && condition.status === 'True');
    if (!ownedByRun || !succeeded) {
      throw new SetupError(`${pipelineTaskName} must succeed for this PipelineRun first.`);
    }
  }

  // Read credentials from Secrets, only decode the 11 listed keys (never the admin kubeconfig).
  // Key names as roks-validate-and-get-access writes them (CA certificates as
  // postgres-ca.crt and redis-ca.crt); roks-registry-access adds redis-password.
  const credentialsSecret = await read('secret', `eic-credentials-roks-${clusterName}`);
  const allowedKeys = [
    'ingress-domain',
    'postgres-host', 'postgres-port', 'postgres-database', 'postgres-username', 'postgres-ca.crt',
    'redis-host', 'redis-port', 'redis-username', 'redis-password', 'redis-ca.crt',
  ];
  const filteredCredentials = { data: {} };
  for (const key of allowedKeys) {
    if (credentialsSecret.data?.[key]) {
      filteredCredentials.data[key] = credentialsSecret.data[key];
    }
  }
  const credentialsData = decodeSecret(filteredCredentials);

  const registrySecret = await read('secret', `eic-registry-roks-${clusterName}`);
  const registryData = decodeSecret(registrySecret);

  // The PostgreSQL keys exist only with deployPostgres "true", the Redis keys
  // only with deployRedis "true"; the registry keys depend on neither.
  const ingressDomain = required(credentialsData, 'ingress-domain');
  if (!/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]*[a-z0-9])?)*$/.test(ingressDomain)) {
    throw new SetupError(`Secret eic-credentials-roks-${clusterName} has an invalid ingress-domain.`);
  }
  const postgres = (key) => required(credentialsData, key, '(deployPostgres must be "true")');
  const redis = (key) => required(credentialsData, key, '(deployRedis must be "true")');
  const registryServer = required(registryData, 'server');
  const registryNamespace = required(registryData, 'namespace');

  // Build result object - never include the admin kubeconfig
  return {
    clusterName,
    pipelineRun,
    ingressDomain,
    postgres: {
      host: postgres('postgres-host'),
      port: postgres('postgres-port'),
      database: postgres('postgres-database'),
      username: postgres('postgres-username'),
      password: postgresPassword,
    },
    redis: {
      host: redis('redis-host'),
      port: redis('redis-port'),
      username: redis('redis-username'),
      password: redis('redis-password'),
    },
    registry: {
      url: `${registryServer}/${registryNamespace}`,
      server: registryServer,
      namespace: registryNamespace,
      username: required(registryData, 'username'),
      password: required(registryData, 'password'),
    },
    attachments: {
      postgresCA: postgres('postgres-ca.crt'),
      redisCA: redis('redis-ca.crt'),
    },
  };
}

export async function loadRestrictedKubeconfig(read, clusterName) {
  const secret = await read('secret', `edgelm-kubeconfig-generated-${clusterName}`);
  const data = decodeSecret(secret);
  return required(data, 'kubeconfig');
}
