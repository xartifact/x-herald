import { and, eq, inArray, isNull, ne } from '@xartifact/x-herald-db'

import type { Database } from '../../db/client'
import { getDatabase } from '../../db/client'
import { CATCHALL_VM_NAME } from '../../features/access-models/constants'
import type { VirtualKey } from '@xartifact/x-herald-db'
import {
  modelGroups,
  accessModels,
  modelInstances,
  modelGroupMemberships,
  providers,
} from '@xartifact/x-herald-db'
import { resolveCapabilities } from '@xartifact/x-herald-shared'
import type {
  ModelCost,
  ModelCostTier,
  ModelCompat,
  ModelHeaders,
  ModelThinkingLevelMap,
  ModelReasoningOptions,
  InstanceConfig,
} from '@xartifact/x-herald-shared'
import { getRouteRuleEngine } from './route-rule-engine'

export interface ModelCapabilities {
  streaming: boolean
  functionCalling: boolean
  vision: boolean
  jsonMode: boolean
  reasoning: boolean
  contextWindow: number
  maxOutputTokens: number
}

export interface AccessibleModel {
  name: string
  displayName: string | null
  createdAt: Date
  capabilities: ModelCapabilities | null
  cost: ModelCost | null
  compat: ModelCompat | null
  headers: ModelHeaders | null
  thinkingLevelMap: ModelThinkingLevelMap | null
  /**
   * 推理档位明细（OpenRouter 顶层 `reasoning` 形状）。
   * 来自同步时落库的实例 metadata；上游未提供时为 null。
   */
  reasoningOptions?: ModelReasoningOptions | null
  /** 透传路由目标实例 metadata.mediaInput（媒体输入约束，无实例配置时为 null） */
  mediaInput?: Record<string, unknown> | null
  /**
   * 该接入模型可路由到的模型组类别（去重）。
   * `/v1/models` 用它发射 `capabilities.audio` / `capabilities.tts`：
   * 客户端据此发现音频端点能用的模型，而不用猜模型名（需求 §6 #9）。
   */
  categories?: string[]
}

function normalizeTiers(raw: unknown): ModelCostTier[] | undefined {
  if (!Array.isArray(raw)) return undefined
  const tiers: ModelCostTier[] = []
  for (const t of raw) {
    if (!t || typeof t !== 'object') continue
    const r = t as Record<string, unknown>
    if (typeof r.input_tokens_above !== 'number') continue
    if (typeof r.input !== 'number' || typeof r.output !== 'number') continue
    const tier: ModelCostTier = {
      input_tokens_above: r.input_tokens_above,
      input: r.input,
      output: r.output,
    }
    if (typeof r.cache_read === 'number') tier.cache_read = r.cache_read
    if (typeof r.cache_write === 'number') tier.cache_write = r.cache_write
    tiers.push(tier)
  }
  return tiers.length > 0 ? tiers : undefined
}

function normalizeCost(raw: unknown): ModelCost | null {
  if (!raw || typeof raw !== 'object') return null
  const c = raw as Record<string, unknown>
  if (
    typeof c.input !== 'number' ||
    typeof c.output !== 'number' ||
    typeof c.cache_read !== 'number' ||
    typeof c.cache_write !== 'number'
  ) {
    return null
  }
  const cost: ModelCost = {
    input: c.input,
    output: c.output,
    cache_read: c.cache_read,
    cache_write: c.cache_write,
  }
  const tiers = normalizeTiers(c.tiers)
  if (tiers) cost.tiers = tiers
  return cost
}

function mergeCost(into: ModelCost, from: ModelCost): void {
  into.input = Math.max(into.input, from.input)
  into.output = Math.max(into.output, from.output)
  into.cache_read = Math.max(into.cache_read, from.cache_read)
  into.cache_write = Math.max(into.cache_write, from.cache_write)
  if (from.tiers && from.tiers.length > 0) {
    into.tiers = from.tiers
  }
}

const THINKING_LEVEL_KEYS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const

function normalizeThinkingLevelMap(raw: unknown): ModelThinkingLevelMap | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: ModelThinkingLevelMap = {}
  let hasAny = false
  for (const key of THINKING_LEVEL_KEYS) {
    const value = r[key]
    if (value === null) {
      out[key] = null
      hasAny = true
    } else if (typeof value === 'string') {
      out[key] = value
      hasAny = true
    }
  }
  return hasAny ? out : null
}

function mergeThinkingLevelMap(into: ModelThinkingLevelMap, from: ModelThinkingLevelMap): void {
  for (const key of THINKING_LEVEL_KEYS) {
    if (from[key] !== undefined) {
      into[key] = from[key] ?? null
    }
  }
}

function normalizeHeaders(raw: unknown): ModelHeaders | null {
  if (!raw || typeof raw !== 'object') return null
  const r = raw as Record<string, unknown>
  const out: ModelHeaders = {}
  let hasAny = false
  for (const [k, v] of Object.entries(r)) {
    if (typeof v === 'string') {
      out[k] = v
      hasAny = true
    }
  }
  return hasAny ? out : null
}

const DEFAULT_COMPAT: ModelCompat = {
  supports_developer_role: true,
  supports_reasoning_effort: false,
  max_tokens_field: 'max_completion_tokens',
}

function normalizeCompat(raw: unknown, capabilities: ModelCapabilities): ModelCompat | null {
  const base: ModelCompat = {
    ...DEFAULT_COMPAT,
    supports_reasoning_effort: capabilities.reasoning,
  }
  if (!raw || typeof raw !== 'object') return base
  const c = raw as Record<string, unknown>
  const field = c.max_tokens_field === 'max_tokens' ? 'max_tokens' : 'max_completion_tokens'
  return {
    supports_developer_role:
      c.supports_developer_role !== undefined
        ? Boolean(c.supports_developer_role)
        : base.supports_developer_role,
    supports_reasoning_effort:
      c.supports_reasoning_effort !== undefined
        ? Boolean(c.supports_reasoning_effort)
        : base.supports_reasoning_effort,
    max_tokens_field: field,
  }
}

function normalizeCapabilities(cap: Record<string, unknown> | null): ModelCapabilities {
  if (!cap) {
    return {
      streaming: false,
      functionCalling: false,
      vision: false,
      jsonMode: false,
      reasoning: false,
      contextWindow: 0,
      maxOutputTokens: 0,
    }
  }
  return {
    streaming: Boolean(cap.streaming),
    functionCalling: Boolean(cap.functionCalling),
    vision: Boolean(cap.vision),
    jsonMode: Boolean(cap.jsonMode),
    reasoning: Boolean(cap.reasoning),
    contextWindow: Number(cap.contextWindow ?? cap.context_window ?? 0),
    maxOutputTokens: Number(cap.maxOutputTokens ?? cap.max_output_tokens ?? cap.maxTokens ?? 0),
  }
}

function pickPositiveNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : undefined
}

/** 从实例 metadata 读推理档位明细（syncModels 落库的 OpenRouter 形状） */
function readInstanceReasoning(
  metadata: Record<string, unknown> | null | undefined,
): ModelReasoningOptions | null {
  const raw = metadata?.reasoning
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const r = raw as Record<string, unknown>
  const out: ModelReasoningOptions = {}
  if (typeof r.mandatory === 'boolean') out.mandatory = r.mandatory
  if (typeof r.default_enabled === 'boolean') out.default_enabled = r.default_enabled
  if (Array.isArray(r.supported_efforts)) {
    const list = r.supported_efforts.filter(
      (e): e is string => typeof e === 'string' && e.length > 0,
    )
    if (list.length > 0) out.supported_efforts = list
  }
  if (typeof r.default_effort === 'string' && r.default_effort.length > 0) {
    out.default_effort = r.default_effort
  }
  return Object.keys(out).length > 0 ? out : null
}

/** 从实例 metadata/config 读上游真实能力；metadata 优先（syncModels 管线规范位置） */
function readInstanceRealCaps(
  metadata: Record<string, unknown> | null | undefined,
  config: InstanceConfig | null | undefined,
): {
  contextWindow: number
  maxOutputTokens: number
  mediaInput?: Record<string, unknown>
  reasoning?: ModelReasoningOptions
} | null {
  const meta = metadata ?? {}
  const overrides = (config?.capabilityOverrides ?? {}) as Record<string, unknown>
  const contextWindow = pickPositiveNumber(meta.contextWindow ?? overrides.contextWindow)
  const maxOutputTokens = pickPositiveNumber(meta.maxOutputTokens ?? overrides.maxTokens)
  const mediaInput =
    meta.mediaInput && typeof meta.mediaInput === 'object'
      ? (meta.mediaInput as Record<string, unknown>)
      : undefined
  const reasoning = readInstanceReasoning(meta)
  if (contextWindow === undefined && maxOutputTokens === undefined && !mediaInput && !reasoning) {
    return null
  }
  return {
    contextWindow: contextWindow ?? 0,
    maxOutputTokens: maxOutputTokens ?? 0,
    ...(mediaInput && { mediaInput }),
    ...(reasoning && { reasoning }),
  }
}

/** 实例真实值覆盖广播值（存储值被 1M 默认污染，实例值才是上游事实） */
function overlayRealCaps(
  capabilities: ModelCapabilities,
  real: { contextWindow: number; maxOutputTokens: number } | null,
): void {
  if (!real) return
  if (real.contextWindow > 0) capabilities.contextWindow = real.contextWindow
  if (real.maxOutputTokens > 0) capabilities.maxOutputTokens = real.maxOutputTokens
}

function mergeCapabilities(into: ModelCapabilities, from: ModelCapabilities): void {
  into.streaming = into.streaming || from.streaming
  into.functionCalling = into.functionCalling || from.functionCalling
  into.vision = into.vision || from.vision
  into.jsonMode = into.jsonMode || from.jsonMode
  into.reasoning = into.reasoning || from.reasoning
  into.contextWindow = Math.max(into.contextWindow, from.contextWindow)
  into.maxOutputTokens = Math.max(into.maxOutputTokens, from.maxOutputTokens)
}

interface ModelExtras {
  cost: ModelCost | null
  compat: ModelCompat | null
  headers: ModelHeaders | null
  thinkingLevelMap: ModelThinkingLevelMap | null
}

function buildModelExtras(
  capabilities: ModelCapabilities,
  costRaw: unknown,
  compatRaw: unknown,
  headersRaw: unknown,
  thinkingRaw: unknown,
): ModelExtras {
  return {
    cost: normalizeCost(costRaw),
    compat: normalizeCompat(compatRaw, capabilities),
    headers: normalizeHeaders(headersRaw),
    thinkingLevelMap: normalizeThinkingLevelMap(thinkingRaw),
  }
}

interface InstanceLayerRow {
  groupId: string
  metadata: Record<string, unknown> | null
  config: InstanceConfig | null
  modelType: string
  providerCapabilityDefaults: unknown
}

/** 目标组内启用实例的元数据/配置/模型类型/供应商能力（供能力三层解析与上游真实值读取）。 */
async function fetchInstanceLayerRows(
  db: Database,
  groupIds: string[],
  workspaceId: string,
): Promise<InstanceLayerRow[]> {
  if (groupIds.length === 0) return []
  return db
    .select({
      groupId: modelGroupMemberships.groupId,
      metadata: modelInstances.metadata,
      config: modelInstances.config,
      modelType: modelInstances.modelType,
      providerCapabilityDefaults: providers.capabilityDefaults,
    })
    .from(modelGroupMemberships)
    .innerJoin(modelInstances, eq(modelGroupMemberships.instanceId, modelInstances.id))
    .innerJoin(providers, eq(modelInstances.providerId, providers.id))
    .innerJoin(modelGroups, eq(modelGroupMemberships.groupId, modelGroups.id))
    .where(
      and(
        inArray(modelGroupMemberships.groupId, groupIds),
        eq(modelInstances.enabled, true),
        isNull(modelInstances.deletedAt),
        eq(providers.enabled, true),
        isNull(providers.deletedAt),
        eq(modelGroups.enabled, true),
        eq(modelGroups.workspaceId, workspaceId),
        isNull(modelGroups.deletedAt),
      ),
    )
}

/**
 * 组对外能力 = 组内各实例按「供应商 < 模型组 < 实例」逐字段解析并按实例模型类型过滤后的并集
 * （布尔取 OR，数值取 MAX）。组内无可用实例时只呈现模型组层。未设置的能力呈现为 false/0。
 */
function resolveGroupCapabilities(
  groupRaw: Record<string, unknown> | null,
  rows: InstanceLayerRow[],
): ModelCapabilities {
  if (rows.length === 0) return normalizeCapabilities(groupRaw)
  let merged: ModelCapabilities | null = null
  for (const row of rows) {
    const { values } = resolveCapabilities(row.modelType, {
      provider: row.providerCapabilityDefaults,
      group: groupRaw,
      instance: row.config?.capabilityOverrides,
    })
    const resolved = normalizeCapabilities(values as Record<string, unknown>)
    if (merged) mergeCapabilities(merged, resolved)
    else merged = resolved
  }
  return merged as ModelCapabilities
}

/**
 * 查询当前 virtualKey 有权访问的模型列表
 * 优先返回接入模型（含 capabilities），无接入模型时回退到模型组
 */
export async function fetchAccessibleModels(virtualKey: VirtualKey): Promise<AccessibleModel[]> {
  const db = getDatabase()

  const enabledAMs = await db
    .select({
      id: accessModels.id,
      name: accessModels.name,
      displayName: accessModels.displayName,
      capabilities: accessModels.capabilities,
      createdAt: accessModels.createdAt,
    })
    .from(accessModels)
    .where(
      and(
        eq(accessModels.enabled, true),
        eq(accessModels.workspaceId, virtualKey.workspaceId),
        ne(accessModels.name, CATCHALL_VM_NAME),
        isNull(accessModels.deletedAt),
      ),
    )
  if (enabledAMs.length > 0) {
    const accessible = enabledAMs.filter((am) => {
      if (!virtualKey.allowedModels?.length) return true
      return virtualKey.allowedModels.includes(am.name)
    })

    // 从 canvasStates matchers 派生 amId -> targetGroupId 映射
    const matchers = getRouteRuleEngine().getAllMatchers()
    const amToGroupIds = new Map<string, Set<string>>()
    const targetGroupIds = new Set<string>()
    for (const m of matchers) {
      if (!m.enabled) continue
      if (m.action.type !== 'route_to_group' || !m.action.targetId) continue
      targetGroupIds.add(m.action.targetId)
      for (const amId of m.accessModelIds) {
        let set = amToGroupIds.get(amId)
        if (!set) {
          set = new Set()
          amToGroupIds.set(amId, set)
        }
        set.add(m.action.targetId)
      }
    }

    // 批量取目标组启用实例（metadata/config 为上游真实能力；modelType 与供应商能力参与三层解析）
    const instanceRows = await fetchInstanceLayerRows(
      db,
      Array.from(targetGroupIds),
      virtualKey.workspaceId,
    )

    // 批量取这些 group 的 capabilities + cost + compat + headers + thinking_level_map
    const groupRows =
      targetGroupIds.size > 0
        ? await db
            .select({
              id: modelGroups.id,
              capabilities: modelGroups.capabilities,
              category: modelGroups.category,
            })
            .from(modelGroups)
            .where(
              and(
                inArray(modelGroups.id, Array.from(targetGroupIds)),
                eq(modelGroups.enabled, true),
                eq(modelGroups.workspaceId, virtualKey.workspaceId),
                isNull(modelGroups.deletedAt),
              ),
            )
        : []
    const groupCapMap = new Map<
      string,
      { capabilities: ModelCapabilities; category: string } & ModelExtras
    >()
    for (const g of groupRows) {
      const raw = g.capabilities as Record<string, unknown> | null
      const capabilities = resolveGroupCapabilities(
        raw,
        instanceRows.filter((r) => r.groupId === g.id),
      )
      const extras = buildModelExtras(
        capabilities,
        raw?.cost,
        raw?.compat,
        raw?.headers,
        raw?.thinking_level_map ?? raw?.thinkingLevelMap,
      )
      groupCapMap.set(g.id, { capabilities, category: g.category, ...extras })
    }

    // amId → 目标组全部实例的 MAX(contextWindow/maxOutputTokens)；mediaInput 与
    // reasoning 档位取首个非空（同组候选实例共享同一上游契约）
    const realCapsByAm = new Map<
      string,
      {
        contextWindow: number
        maxOutputTokens: number
        mediaInput?: Record<string, unknown>
        reasoning?: ModelReasoningOptions
      }
    >()
    for (const [amId, groupIds] of amToGroupIds) {
      let real: {
        contextWindow: number
        maxOutputTokens: number
        mediaInput?: Record<string, unknown>
        reasoning?: ModelReasoningOptions
      } | null = null
      for (const row of instanceRows) {
        if (!groupIds.has(row.groupId)) continue
        const caps = readInstanceRealCaps(row.metadata, row.config)
        if (!caps) continue
        if (!real) real = { contextWindow: 0, maxOutputTokens: 0 }
        real.contextWindow = Math.max(real.contextWindow, caps.contextWindow)
        real.maxOutputTokens = Math.max(real.maxOutputTokens, caps.maxOutputTokens)
        if (!real.mediaInput && caps.mediaInput) real.mediaInput = caps.mediaInput
        if (!real.reasoning && caps.reasoning) real.reasoning = caps.reasoning
      }
      if (real) realCapsByAm.set(amId, real)
    }

    // 按 amId 合并 capabilities（bool 取 OR，数值取 MAX）
    const capMap = new Map<
      string,
      { capabilities: ModelCapabilities; categories: string[] } & ModelExtras
    >()
    for (const [amId, gIds] of amToGroupIds) {
      let mergedCap: ModelCapabilities | null = null
      let mergedCost: ModelCost | null = null
      let mergedCompat: ModelCompat | null = null
      let mergedHeaders: ModelHeaders | null = null
      let mergedThinking: ModelThinkingLevelMap | null = null
      const categories = new Set<string>()
      for (const gid of gIds) {
        const group = groupCapMap.get(gid)
        if (!group) continue
        categories.add(group.category)
        if (!mergedCap) {
          mergedCap = { ...group.capabilities }
          mergedCost = group.cost ? { ...group.cost, tiers: [...(group.cost.tiers ?? [])] } : null
          mergedCompat = group.compat ? { ...group.compat } : null
          mergedHeaders = group.headers ? { ...group.headers } : null
          mergedThinking = group.thinkingLevelMap ? { ...group.thinkingLevelMap } : null
        } else {
          mergeCapabilities(mergedCap, group.capabilities)
          if (mergedCost && group.cost) mergeCost(mergedCost, group.cost)
          if (mergedCompat && group.compat)
            mergedCompat.supports_reasoning_effort =
              mergedCompat.supports_reasoning_effort || group.compat.supports_reasoning_effort
          if (mergedHeaders && group.headers) Object.assign(mergedHeaders, group.headers)
          if (mergedThinking && group.thinkingLevelMap)
            mergeThinkingLevelMap(mergedThinking, group.thinkingLevelMap)
        }
      }
      if (mergedCap) {
        capMap.set(amId, {
          capabilities: mergedCap,
          categories: [...categories],
          cost: mergedCost,
          compat: mergedCompat,
          headers: mergedHeaders,
          thinkingLevelMap: mergedThinking,
        })
      }
    }

    return accessible.map((am) => {
      const real = realCapsByAm.get(am.id)
      const ownCap = am.capabilities as Record<string, unknown> | null
      if (ownCap) {
        const capabilities = normalizeCapabilities(ownCap)
        overlayRealCaps(capabilities, real ?? null)
        const extras = buildModelExtras(
          capabilities,
          ownCap.cost,
          ownCap.compat,
          ownCap.headers,
          ownCap.thinking_level_map ?? ownCap.thinkingLevelMap,
        )
        return {
          name: am.name,
          displayName: am.displayName,
          createdAt: am.createdAt,
          capabilities,
          mediaInput: real?.mediaInput ?? null,
          reasoningOptions: real?.reasoning ?? null,
          categories: capMap.get(am.id)?.categories ?? [],
          ...extras,
        }
      }
      const inherited = capMap.get(am.id)
      const capabilities = inherited?.capabilities ?? null
      if (capabilities) overlayRealCaps(capabilities, real ?? null)
      return {
        name: am.name,
        displayName: am.displayName,
        createdAt: am.createdAt,
        capabilities,
        mediaInput: real?.mediaInput ?? null,
        reasoningOptions: real?.reasoning ?? null,
        categories: inherited?.categories ?? [],
        cost: inherited?.cost ?? null,
        compat: inherited?.compat ?? null,
        headers: inherited?.headers ?? null,
        thinkingLevelMap: inherited?.thinkingLevelMap ?? null,
      }
    })
  }

  const allGroups = await db
    .select({
      id: modelGroups.id,
      name: modelGroups.name,
      displayName: modelGroups.displayName,
      createdAt: modelGroups.createdAt,
      capabilities: modelGroups.capabilities,
      category: modelGroups.category,
    })
    .from(modelGroups)
    .where(
      and(
        eq(modelGroups.enabled, true),
        eq(modelGroups.workspaceId, virtualKey.workspaceId),
        isNull(modelGroups.deletedAt),
      ),
    )

  const visibleGroups = allGroups.filter((group) => {
    if (!virtualKey.allowedModels?.length) return true
    return virtualKey.allowedModels.includes(group.name)
  })
  const layerRows = await fetchInstanceLayerRows(
    db,
    visibleGroups.map((g) => g.id),
    virtualKey.workspaceId,
  )

  return visibleGroups.map((group) => {
    const raw = group.capabilities as Record<string, unknown> | null
    const capabilities = resolveGroupCapabilities(
      raw,
      layerRows.filter((r) => r.groupId === group.id),
    )
    const extras = buildModelExtras(
      capabilities,
      raw?.cost,
      raw?.compat,
      raw?.headers,
      raw?.thinking_level_map ?? raw?.thinkingLevelMap,
    )
    return {
      name: group.name,
      displayName: group.displayName,
      createdAt: group.createdAt,
      capabilities,
      categories: [group.category],
      ...extras,
    }
  })
}
