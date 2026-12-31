import { and, desc, eq, inArray, isNull } from '@xartifact/x-herald-db'
import { z } from 'zod'

import type { Database } from '../../db/client'
import { getDatabase } from '../../db/client'
import rootLogger from '../../lib/logger'
import { modelInstances, modelGroups, modelGroupMemberships } from '@xartifact/x-herald-db'
import { providers } from '@xartifact/x-herald-db'
import type { ProtocolsConfig } from './db'
import { resolveProviderProtocol } from '@xartifact/x-herald-shared'
import type { ProviderModelInfo } from '@xartifact/x-herald-shared'
import {
  buildInstanceMetadata,
  formatUpstreamHttpError,
  normalizeProviderModel,
  readUpstreamErrorBody,
} from './service-helpers'

const logger = rootLogger.child({ module: 'providers-service' })

export const ProtocolConfigSchema = z
  .object({
    baseUrl: z.string().min(1, 'baseUrl is required'),
    enabled: z.boolean(),
  })
  .passthrough()

export const ProtocolsSchema = z
  .record(z.string(), ProtocolConfigSchema)
  .refine((p) => Object.keys(p).length > 0, { message: 'At least one protocol must be configured' })

/** 稀疏能力：键缺省 = 不覆盖；未知键被剥离，类型错误直接 400。 */
export const CapabilityValuesSchema = z
  .object({
    streaming: z.boolean(),
    functionCalling: z.boolean(),
    vision: z.boolean(),
    jsonMode: z.boolean(),
    reasoning: z.boolean(),
    codeInterpreter: z.boolean(),
    webSearch: z.boolean(),
    maxTokens: z.number().finite().positive(),
    contextWindow: z.number().finite().positive(),
  })
  .partial()

export const CreateProviderSchema = z.object({
  name: z.string().min(1, 'name is required'),
  protocols: ProtocolsSchema,
  apiKey: z.string().optional().nullable(),
  capabilityDefaults: CapabilityValuesSchema.optional(),
  enabled: z.boolean().default(true),
})

export const UpdateProviderSchema = z.object({
  name: z.string().optional(),
  protocols: ProtocolsSchema.optional(),
  apiKey: z.string().optional().nullable(),
  capabilityDefaults: CapabilityValuesSchema.optional(),
  enabled: z.boolean().optional(),
})

export const SyncModelsSchema = z.object({
  models: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      description: z.string().optional(),
      contextWindow: z.number().optional(),
      maxOutputTokens: z.number().optional(),
      cost: z
        .object({
          input: z.number(),
          output: z.number(),
          cache_read: z.number().optional(),
          cache_write: z.number().optional(),
          tiers: z
            .array(
              z.object({
                input_tokens_above: z.number(),
                input: z.number(),
                output: z.number(),
                cache_read: z.number().optional(),
                cache_write: z.number().optional(),
              }),
            )
            .optional(),
        })
        .optional(),
      capabilities: z
        .object({
          streaming: z.boolean().optional(),
          functionCalling: z.boolean().optional(),
          vision: z.boolean().optional(),
          jsonMode: z.boolean().optional(),
          reasoning: z.boolean().optional(),
        })
        .optional(),
      // 推理档位明细（OpenRouter 顶层 reasoning 形状）；落库到实例 metadata，
      // 供 /v1/models 回放为 OpenRouter 形状。省略表示上游未提供档位信息。
      reasoning: z
        .object({
          mandatory: z.boolean().optional(),
          default_enabled: z.boolean().optional(),
          supported_efforts: z.array(z.string()).optional(),
          default_effort: z.string().optional(),
        })
        .optional(),
    }),
  ),
  groupIds: z.array(z.string()).optional(),
})

export type CreateProviderCommand = z.infer<typeof CreateProviderSchema>
export type UpdateProviderCommand = z.infer<typeof UpdateProviderSchema>
export type SyncModelsCommand = z.infer<typeof SyncModelsSchema>

export async function listProviders(db?: Database) {
  const database = db ?? getDatabase()
  return database
    .select()
    .from(providers)
    .where(isNull(providers.deletedAt))
    .orderBy(desc(providers.createdAt))
}

export async function getProvider(id: string, db?: Database) {
  const database = db ?? getDatabase()
  const rows = await database.select().from(providers).where(eq(providers.id, id)).limit(1)
  return rows[0] ?? null
}

export async function createProvider(data: CreateProviderCommand, db?: Database) {
  const database = db ?? getDatabase()
  const protocols = data.protocols as ProtocolsConfig
  const rows = await database
    .insert(providers)
    .values({
      name: data.name,
      protocols,
      // 双写（阶段 2）：新列是归一视图，旧列仍是读路径的真相源。
      // 归一失败时写 null，读取侧会自动回落到 protocols，不至于丢配置。
      capabilities: resolveProviderProtocol(protocols),
      apiKey: data.apiKey ?? null,
      capabilityDefaults: data.capabilityDefaults ?? {},
      enabled: data.enabled,
    })
    .returning()
  logger.info({ providerId: rows[0].id }, 'Provider created')
  return rows[0]
}

export async function updateProvider(id: string, data: UpdateProviderCommand, db?: Database) {
  const database = db ?? getDatabase()
  const existing = await getProvider(id, db)
  if (!existing) return null
  const rows = await database
    .update(providers)
    .set({
      ...(data.name !== undefined && { name: data.name }),
      ...(data.protocols !== undefined && {
        protocols: data.protocols as ProtocolsConfig,
        capabilities: resolveProviderProtocol(data.protocols as ProtocolsConfig),
      }),
      ...(data.apiKey !== undefined && { apiKey: data.apiKey }),
      ...(data.capabilityDefaults !== undefined && {
        capabilityDefaults: data.capabilityDefaults,
      }),
      ...(data.enabled !== undefined && { enabled: data.enabled }),
      updatedAt: new Date(),
    })
    .where(eq(providers.id, id))
    .returning()
  logger.info({ providerId: id }, 'Provider updated')
  return rows[0] ?? null
}

export async function deleteProvider(id: string, db?: Database): Promise<boolean> {
  const database = db ?? getDatabase()
  const deleted = await database.transaction(async (tx) => {
    const now = new Date()
    const [provider] = await tx
      .update(providers)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(eq(providers.id, id), isNull(providers.deletedAt)))
      .returning({ id: providers.id })
    if (!provider) return false

    // 保留日志外键引用；组关联也要清理此前已单独软删除的实例。
    const owned = eq(modelInstances.providerId, id)
    await tx
      .update(modelInstances)
      .set({ deletedAt: now, updatedAt: now })
      .where(and(owned, isNull(modelInstances.deletedAt)))
    const ids = tx.select({ id: modelInstances.id }).from(modelInstances).where(owned)
    await tx.delete(modelGroupMemberships).where(inArray(modelGroupMemberships.instanceId, ids))
    return true
  })
  if (deleted) logger.info({ providerId: id }, 'Provider and instances soft-deleted')
  return deleted
}

export async function toggleProvider(id: string, db?: Database) {
  const database = db ?? getDatabase()
  const existing = await getProvider(id, db)
  if (!existing) return null
  const rows = await database
    .update(providers)
    .set({ enabled: !existing.enabled, updatedAt: new Date() })
    .where(eq(providers.id, id))
    .returning()
  logger.info({ providerId: id, enabled: rows[0].enabled }, 'Provider toggled')
  return rows[0] ?? null
}

export async function getThinkingMappings(id: string, db?: Database) {
  const provider = await getProvider(id, db)
  if (!provider) return null
  const protocols = (provider.protocols ?? {}) as ProtocolsConfig
  const anthropic = protocols.anthropic
  const mappings = anthropic?.thinkingMapping?.mappings ?? {}
  return {
    mappings: Object.entries(mappings).map(([from, to]) => ({ from, to })),
    syntheticThinking: anthropic?.syntheticThinking ?? 'strip',
  }
}

interface ThinkingMappingData {
  mappings: Array<{ from: string; to: string }>
  syntheticThinking?: string
}

export async function updateThinkingMappings(id: string, data: ThinkingMappingData, db?: Database) {
  const database = db ?? getDatabase()
  const provider = await getProvider(id, db)
  if (!provider) return null

  const mappings: Record<string, string> = {}
  for (const m of data.mappings) {
    if (m.from && m.to) mappings[m.from] = m.to
  }
  const syntheticThinking =
    data.syntheticThinking === 'inject' ? ('inject' as const) : ('strip' as const)
  const currentProtocols = (provider.protocols ?? {}) as ProtocolsConfig
  const currentAnthropic = currentProtocols.anthropic
  const updatedProtocols: ProtocolsConfig = {
    ...currentProtocols,
    anthropic: {
      ...currentAnthropic,
      baseUrl: currentAnthropic?.baseUrl ?? '',
      enabled: currentAnthropic?.enabled ?? true,
      thinkingMapping: { enabled: Object.keys(mappings).length > 0, mappings },
      syntheticThinking,
    },
  }
  await database
    .update(providers)
    .set({ protocols: updatedProtocols, updatedAt: new Date() })
    .where(eq(providers.id, id))
  logger.info({ providerId: id, mappings }, 'Thinking type mappings updated')
  return Object.entries(mappings).map(([from, to]) => ({ from, to }))
}

type FetchModelsOk = {
  ok: true
  models: ProviderModelInfo[]
  fetchError: string | null
}
type FetchModelsErr = { ok: false; code: 'NOT_FOUND' | 'DISABLED' }
export type FetchModelsResult = FetchModelsOk | FetchModelsErr

export async function fetchRemoteModels(id: string, db?: Database): Promise<FetchModelsResult> {
  const provider = await getProvider(id, db)
  if (!provider) return { ok: false, code: 'NOT_FOUND' }
  if (!provider.enabled) return { ok: false, code: 'DISABLED' }

  const protocols = provider.protocols as ProtocolsConfig
  let remoteModels: ProviderModelInfo[] = []
  let fetchError: string | null = null

  try {
    if (protocols.openai?.enabled && protocols.openai.baseUrl) {
      const url = `${protocols.openai.baseUrl.replace(/\/+$/, '')}/models`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (provider.apiKey) headers['Authorization'] = `Bearer ${provider.apiKey}`
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
      if (resp.ok) {
        const body = (await resp.json()) as { data?: Array<Record<string, unknown>> }
        if (Array.isArray(body.data))
          remoteModels = body.data.map((m) => normalizeProviderModel(m, false))
      } else {
        fetchError = formatUpstreamHttpError(
          'OpenAI',
          resp.status,
          await readUpstreamErrorBody(resp),
        )
      }
    } else if (protocols.anthropic?.enabled && protocols.anthropic.baseUrl) {
      const url = `${protocols.anthropic.baseUrl.replace(/\/+$/, '')}/models`
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'anthropic-version': '2023-06-01',
      }
      if (provider.apiKey) headers['x-api-key'] = provider.apiKey
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
      if (resp.ok) {
        const body = (await resp.json()) as { data?: Array<Record<string, unknown>> }
        if (Array.isArray(body.data))
          remoteModels = body.data.map((m) => normalizeProviderModel(m, false))
      } else {
        fetchError = formatUpstreamHttpError(
          'Anthropic',
          resp.status,
          await readUpstreamErrorBody(resp),
        )
      }
    } else if (protocols.gemini?.enabled && protocols.gemini.baseUrl) {
      const url = `${protocols.gemini.baseUrl.replace(/\/+$/, '')}/models`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (provider.apiKey) headers['x-goog-api-key'] = provider.apiKey
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
      if (resp.ok) {
        const body = (await resp.json()) as { data?: Array<Record<string, unknown>> }
        if (Array.isArray(body.data))
          remoteModels = body.data.map((m) => normalizeProviderModel(m, false))
      } else {
        fetchError = formatUpstreamHttpError(
          'Gemini',
          resp.status,
          await readUpstreamErrorBody(resp),
        )
      }
    } else if (protocols.jev?.enabled && protocols.jev.baseUrl) {
      const url = `${protocols.jev.baseUrl.replace(/\/+$/, '')}/models`
      const headers: Record<string, string> = { 'Content-Type': 'application/json' }
      if (provider.apiKey) headers.Authorization = `Bearer ${provider.apiKey}`
      const resp = await fetch(url, { headers, signal: AbortSignal.timeout(15000) })
      if (resp.ok) {
        const body = (await resp.json()) as {
          models?: Array<{ name?: string; description?: string }>
        }
        if (Array.isArray(body.models)) {
          remoteModels = body.models
            .filter((model): model is { name: string; description?: string } => Boolean(model.name))
            .map((model) => ({
              id: model.name,
              name: model.name,
              description: model.description,
              synced: false,
              capabilities: {
                streaming: false,
                functionCalling: false,
                vision: false,
                jsonMode: true,
              },
            }))
        }
      } else {
        fetchError = formatUpstreamHttpError('JEV', resp.status, await readUpstreamErrorBody(resp))
      }
    } else {
      fetchError = 'No supported protocol enabled'
    }
  } catch {
    fetchError = 'Failed to fetch models'
    logger.warn({ providerId: id }, 'Failed to fetch remote models')
  }

  const database = db ?? getDatabase()
  const existing = await database
    .select({ actualModelName: modelInstances.actualModelName })
    .from(modelInstances)
    .where(eq(modelInstances.providerId, id))
  const syncedSet = new Set(existing.map((i) => i.actualModelName))
  return {
    ok: true,
    models: remoteModels.map((m) => ({ ...m, synced: syncedSet.has(m.id) })),
    fetchError,
  }
}

type SyncModelsOk = {
  ok: true
  created: number
  skipped: number
  details: Array<{ id: string; name: string }>
}
type SyncModelsErr = { ok: false; code: 'NOT_FOUND' | 'DISABLED' | 'GROUP_NOT_FOUND' }
export type SyncModelsResult = SyncModelsOk | SyncModelsErr

export async function syncModels(
  id: string,
  data: SyncModelsCommand,
  db?: Database,
): Promise<SyncModelsResult> {
  return (db ?? getDatabase()).transaction(async (database): Promise<SyncModelsResult> => {
    const [provider] = await database
      .select({ enabled: providers.enabled })
      .from(providers)
      .where(and(eq(providers.id, id), isNull(providers.deletedAt)))
      .for('share')
    if (!provider) return { ok: false, code: 'NOT_FOUND' }
    if (!provider.enabled) return { ok: false, code: 'DISABLED' }

    const groupIds = data.groupIds ?? []
    if (groupIds.length > 0) {
      const groupRows = await database
        .select({ id: modelGroups.id })
        .from(modelGroups)
        .where(inArray(modelGroups.id, groupIds))
      if (groupRows.length !== groupIds.length) return { ok: false, code: 'GROUP_NOT_FOUND' }
    }

    const existing = await database
      .select({ actualModelName: modelInstances.actualModelName })
      .from(modelInstances)
      .where(eq(modelInstances.providerId, id))
    const existingSet = new Set(existing.map((i) => i.actualModelName))
    const toCreate = data.models.filter((m) => !existingSet.has(m.id))
    const skipped = data.models.length - toCreate.length

    if (toCreate.length > 0) {
      const inserted = await database
        .insert(modelInstances)
        .values(
          toCreate.map((m) => ({
            providerId: id,
            name: m.name,
            actualModelName: m.id,
            description: m.description ?? null,
            weight: 100,
            costPer1kTokens: m.cost ?? null,
            metadata: buildInstanceMetadata(m),
          })),
        )
        .returning({ id: modelInstances.id })

      if (groupIds.length > 0 && inserted.length > 0) {
        await database
          .insert(modelGroupMemberships)
          .values(
            inserted.flatMap((i) =>
              groupIds.map((gid) => ({ groupId: gid, instanceId: i.id, priority: 0 })),
            ),
          )
      }
    }

    logger.info({ providerId: id, created: toCreate.length, skipped }, 'Models synced')
    return {
      ok: true,
      created: toCreate.length,
      skipped,
      details: toCreate.map((m) => ({ id: m.id, name: m.name })),
    }
  })
}
