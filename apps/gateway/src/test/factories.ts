import type { Provider } from '@xartifact/x-herald-db'
import type { VirtualKey } from '@xartifact/x-herald-db'
import type { ModelGroup, ModelInstance } from '@xartifact/x-herald-db'
import { DEFAULT_WORKSPACE_ID } from '../features/workspaces/context'

export function createTestProvider(overrides: Partial<Provider> = {}): Provider {
  return {
    id: crypto.randomUUID(),
    name: 'Test Provider',
    apiKey: 'sk-test-provider',
    protocols: {
      openai: {
        baseUrl: 'https://api.openai.com',
        enabled: true,
      },
    },
    // 双写列：测试夹具与生产行保持同形，避免"只在生产才走到的分支"
    capabilities: null,
    capabilityDefaults: {},
    enabled: true,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

export function createTestModelGroup(overrides: Partial<ModelGroup> = {}): ModelGroup {
  return {
    id: crypto.randomUUID(),
    workspaceId: DEFAULT_WORKSPACE_ID,
    name: 'gpt-4',
    aliases: [],
    displayName: 'GPT-4',
    description: null,
    category: 'chat',
    capabilities: {
      streaming: true,
      functionCalling: true,
      vision: false,
      jsonMode: true,
      maxTokens: 8192,
      contextWindow: 128000,
    },
    supportedProtocols: ['openai'],
    enabled: true,
    routingConfig: null,
    metadata: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

export function createTestModelInstance(overrides: Partial<ModelInstance> = {}): ModelInstance {
  return {
    id: crypto.randomUUID(),
    providerId: crypto.randomUUID(),
    name: 'OpenAI GPT-4',
    actualModelName: 'gpt-4-turbo',
    modelType: 'text_generation',
    protocol: null,
    description: null,
    config: null,
    weight: 100,
    costPer1kTokens: null,
    healthCheckUrl: null,
    enabled: true,
    status: 'unknown',
    lastCheckedAt: null,
    metadata: null,
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}

export function createTestVirtualKey(overrides: Partial<VirtualKey> = {}): VirtualKey {
  return {
    id: crypto.randomUUID(),
    workspaceId: DEFAULT_WORKSPACE_ID,
    key: 'sk-test-' + crypto.randomUUID().slice(0, 8),
    name: 'Test Key',
    allowedModels: null,
    rateLimitRpm: null,
    rateLimitRpd: null,
    tokenLimitDaily: null,
    enabled: true,
    expiresAt: null,
    lastUsedAt: null,
    totalRequests: 0,
    totalTokens: BigInt(0),
    deletedAt: null,
    createdAt: new Date(),
    updatedAt: new Date(),
    ...overrides,
  }
}
