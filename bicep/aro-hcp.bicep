// SPDX-FileCopyrightText: 2026 SAP edge team
// SPDX-License-Identifier: Apache-2.0

@minLength(1)
@maxLength(54)
param clusterName string
param clusterVersion string
param nodePoolVersion string
param workerVmSize string
@minValue(2)
param workerCount int
@description('Unique PipelineRun UID. Also isolates vault names across soft-deleted runs.')
@minLength(36)
@maxLength(36)
param runId string

var location = resourceGroup().location
var prefix = 'hcp-${take(replace(runId, '-', ''), 16)}'
var tags = {
  sapEdgeRun: runId
  sapEdgeCluster: clusterName
}

resource nsg 'Microsoft.Network/networkSecurityGroups@2024-05-01' = {
  name: '${prefix}-nsg'
  location: location
  tags: tags
}

resource network 'Microsoft.Network/virtualNetworks@2024-05-01' = {
  name: '${prefix}-vnet'
  location: location
  tags: tags
  properties: {
    addressSpace: { addressPrefixes: [ '10.0.0.0/16' ] }
    subnets: [
      {
        name: 'workers'
        properties: {
          addressPrefix: '10.0.0.0/24'
          networkSecurityGroup: { id: nsg.id }
        }
      }
      {
        name: 'integration'
        properties: {
          addressPrefix: '10.0.1.0/24'
          networkSecurityGroup: { id: nsg.id }
          delegations: [
            {
              name: 'hcp'
              properties: { serviceName: 'Microsoft.RedHatOpenShift/hcpOpenShiftClusters' }
            }
          ]
        }
      }
    ]
  }
}

resource vault 'Microsoft.KeyVault/vaults@2023-07-01' = {
  name: '${prefix}-kv'
  location: location
  tags: tags
  properties: {
    tenantId: subscription().tenantId
    sku: { family: 'A', name: 'standard' }
    enableRbacAuthorization: true
    publicNetworkAccess: 'Enabled'
  }
}

resource encryptionKey 'Microsoft.KeyVault/vaults/keys@2023-07-01' = {
  parent: vault
  name: 'etcd'
  properties: { kty: 'RSA', keySize: 2048 }
}

// Only control plane operators and the service identity attach to the ARM cluster.
// Data plane identities use federated credentials managed by the service.
var controlPlane = [
  'cluster-api-azure'
  'control-plane'
  'cloud-controller-manager'
  'ingress'
  'disk-csi-driver'
  'file-csi-driver'
  'image-registry'
  'cloud-network-config'
  'kms'
]
var dataPlane = [
  'disk-csi-driver'
  'file-csi-driver'
  'image-registry'
]
var operators = concat(map(controlPlane, op => 'cp-${op}'), map(dataPlane, op => 'dp-${op}'))

var identityNames = concat(operators, [ 'service' ])
var serviceIndex = length(operators)

resource identities 'Microsoft.ManagedIdentity/userAssignedIdentities@2023-01-31' = [for op in identityNames: {
  name: '${prefix}-${op}'
  location: location
  tags: tags
}]

var reader = 'acdd72a7-3385-48ef-bd42-f606fba81ae7'
var federatedCredentials = 'ef318e2a-8334-4a05-9e4a-295a196c6a6e'
resource identityAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for (op, i) in operators: {
  name: guid(identities[i].id, identities[serviceIndex].id, 'operator-access')
  scope: identities[i]
  properties: {
    principalType: 'ServicePrincipal'
    principalId: identities[serviceIndex].properties.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', startsWith(op, 'cp-') ? reader : federatedCredentials)
  }
}]

resource cryptoUser 'Microsoft.Authorization/roleAssignments@2022-04-01' = {
  name: guid(vault.id, identities[serviceIndex].id, 'kms')
  scope: vault
  properties: {
    principalType: 'ServicePrincipal'
    principalId: identities[indexOf(operators, 'cp-kms')].properties.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', '12338af0-0e69-4776-bea7-57ae8d297424')
  }
}

// Built-in ARO operator roles scoped to the VNet and, where required, the NSG.
// https://learn.microsoft.com/azure/openshift/quickstart-create-default-hosted-cluster
var fileRole = '0d7aedc0-15fd-4a67-a412-efad370c947e'
var registryRole = '8b32b316-c2f5-4ddf-b05b-83dacd2d08b5'
var networkRoles = [
  { op: 'cp-cluster-api-azure', role: '88366f10-ed47-4cc0-9fab-c8a06148393e', nsg: false }
  { op: 'cp-control-plane', role: 'fc0c873f-45e9-4d0d-a7d1-585aab30c6ed', nsg: true }
  { op: 'cp-cloud-controller-manager', role: 'a1f96423-95ce-4224-ab27-4e3dc72facd4', nsg: true }
  { op: 'cp-ingress', role: '0336e1d3-7a87-462b-b6db-342b63f7802c', nsg: false }
  { op: 'cp-file-csi-driver', role: fileRole, nsg: true }
  { op: 'cp-image-registry', role: registryRole, nsg: false }
  { op: 'cp-cloud-network-config', role: 'be7a6435-15ae-4171-8f30-4a343eff9e8f', nsg: false }
  { op: 'dp-file-csi-driver', role: fileRole, nsg: true }
  { op: 'dp-image-registry', role: registryRole, nsg: false }
  { op: 'service', role: 'c0ff367d-66d8-445e-917c-583feb0ef0d4', nsg: true }
]

resource networkAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for grant in networkRoles: {
  scope: network
  name: guid(network.id, grant.op, grant.role)
  properties: {
    principalType: 'ServicePrincipal'
    principalId: identities[indexOf(identityNames, grant.op)].properties.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', grant.role)
  }
}]

resource nsgAccess 'Microsoft.Authorization/roleAssignments@2022-04-01' = [for grant in filter(networkRoles, g => g.nsg): {
  scope: nsg
  name: guid(nsg.id, grant.op, grant.role)
  properties: {
    principalType: 'ServicePrincipal'
    principalId: identities[indexOf(identityNames, grant.op)].properties.principalId
    roleDefinitionId: subscriptionResourceId('Microsoft.Authorization/roleDefinitions', grant.role)
  }
}]

var cpIds = toObject(controlPlane, op => op, op => resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${prefix}-cp-${op}'))
var dpIds = toObject(dataPlane, op => op, op => resourceId('Microsoft.ManagedIdentity/userAssignedIdentities', '${prefix}-dp-${op}'))
var workerSubnetId = '${network.id}/subnets/workers'

resource cluster 'Microsoft.RedHatOpenShift/hcpOpenShiftClusters@2026-10-01' = {
  name: clusterName
  location: location
  // Only the cluster's sapEdgeRun changes when another PipelineRun takes over.
  tags: union(tags, { sapEdgeDeployment: runId })
  identity: {
    type: 'UserAssigned'
    userAssignedIdentities: union({ '${identities[serviceIndex].id}': {} }, toObject(items(cpIds), entry => entry.value, entry => {}))
  }
  properties: {
    version: { id: clusterVersion }
    platform: {
      subnetId: workerSubnetId
      vnetIntegrationSubnetId: '${network.id}/subnets/integration'
      networkSecurityGroupId: nsg.id
      operatorsAuthentication: {
        userAssignedIdentities: {
          controlPlaneOperators: cpIds
          dataPlaneOperators: dpIds
          serviceManagedIdentity: identities[serviceIndex].id
        }
      }
    }
    etcd: {
      dataEncryption: {
        keyManagementMode: 'CustomerManaged'
        customerManaged: {
          encryptionType: 'KMS'
          kms: {
            vaultName: vault.name
            visibility: 'Public'
            activeKey: {
              name: encryptionKey.name
              version: last(split(encryptionKey.properties.keyUriWithVersion, '/'))
            }
          }
        }
      }
    }
  }
  dependsOn: [ identityAccess, cryptoUser, networkAccess, nsgAccess ]
}

resource workers 'Microsoft.RedHatOpenShift/hcpOpenShiftClusters/nodePools@2026-10-01' = {
  parent: cluster
  name: 'workers'
  location: location
  properties: {
    version: { id: nodePoolVersion }
    // Resolve the subnet from the deployed cluster. A static ID makes HCP
    // preflight validate the pool under a synthetic "preflight" parent.
    platform: {
      subnetId: cluster.properties.platform.subnetId
      vmSize: workerVmSize
    }
    replicas: workerCount
  }
}

// Keep the VNet ahead of the NSG for deletion. Child resources and assignments
// are removed with their parents. The cluster has its own deletion operation.
var identityIds = [for i in range(0, length(identityNames)): identities[i].id]
output cleanupIds array = concat([network.id, nsg.id, vault.id], identityIds)
