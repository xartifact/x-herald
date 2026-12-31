import { and, asc, desc, eq, inArray, isNull } from '@xartifact/x-herald-db'

import type { Database, DbClient, Transaction } from '../../db/client'
import { getDatabase } from '../../db/client'
import rootLogger from '../../lib/logger'
import { providers } from '@xartifact/x-herald-db'

import { joinUrl } from '../../gateway/handlers/shared/join-url'

import {
  modelGroupMemberships,
  modelGroups,
  modelInstances,
  type NewModelGroup,
  type NewModelInstance,
} from '@xartifact/x-herald-db'
import {
  CAPABILITY_DEFINITIONS,
  DEFAULT_MODEL_TYPE,
  INSTANCE_PROTOCOL_VALUES,
  MODEL_TYPE_VALUES,
  applicableCapabilityKeys,
  applicableCapabilityKeysForCategory,
  validateCapabilityValues,
  type CapabilityKey,
  type InstanceConfig,
  type InstanceCost,
  type InstanceProtocol,
  type InstanceTestResult,
  type ModelCapabilities,
  type ModelType,
  type RoutingConfig,
} from '@xartifact/x-herald-shared'
import { DEFAULT_WORKSPACE_ID } from '../workspaces/context'

const logger = rootLogger.child({ module: 'model-groups-service' })

export async function fetchGroupIdsByInstanceIds(
  instanceIds: string[],
  db?: DbClient,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<
  Map<
    string,
    {
      groupIds: string[]
      groupPriorities: Record<string, number>
    }
  >
> {
  if (instanceIds.length === 0) return new Map()
  const database = db ?? getDatabase()
  const rows = await database
    .select({
      instanceId: modelGroupMemberships.instanceId,
      groupId: modelGroupMemberships.groupId,
      priority: modelGroupMemberships.priority,
    })
    .from(modelGroupMemberships)
    .innerJoin(modelGroups, eq(modelGroupMemberships.groupId, modelGroups.id))
    .where(
      and(
        inArray(modelGroupMemberships.instanceId, instanceIds),
        eq(modelGroups.workspaceId, workspaceId),
      ),
    )
  const map = new Map<string, { groupIds: string[]; groupPriorities: Record<string, number> }>()
  for (const row of rows) {
    const entry = map.get(row.instanceId) ?? { groupIds: [], groupPriorities: {} }
    entry.groupIds.push(row.groupId)
    entry.groupPriorities[row.groupId] = row.priority
    map.set(row.instanceId, entry)
  }
  return map
}

export function attachGroupIds<T extends { id: string }>(
  instances: T[],
  relationsMap: Map<
    string,
    {
      groupIds: string[]
      groupPriorities: Record<string, number>
    }
  >,
): Array<
  T & { groupIds: string[]; groupId: string | null; groupPriorities: Record<string, number> }
> {
  return instances.map((inst) => {
    const relations = relationsMap.get(inst.id) ?? { groupIds: [], groupPriorities: {} }
    return {
      ...inst,
      groupIds: relations.groupIds,
      groupId: relations.groupIds[0] ?? null,
      groupPriorities: relations.groupPriorities,
    }
  })
}

export async function setInstanceGroups(
  instanceId: string,
  groupIds: string[],
  db?: DbClient,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<void> {
  const database = db ?? getDatabase()
  // 保留已存在组的排序，避免重建时打乱组内顺序
  const existing = await database
    .select({ groupId: modelGroupMemberships.groupId, priority: modelGroupMemberships.priority })
    .from(modelGroupMemberships)
    .innerJoin(modelGroups, eq(modelGroupMemberships.groupId, modelGroups.id))
    .where(
      and(
        eq(modelGroupMemberships.instanceId, instanceId),
        eq(modelGroups.workspaceId, workspaceId),
      ),
    )
  const existingPriority = new Map(existing.map((e) => [e.groupId, e.priority]))

  if (existing.length > 0) {
    await database.delete(modelGroupMemberships).where(
      and(
        eq(modelGroupMemberships.instanceId, instanceId),
        inArray(
          modelGroupMemberships.groupId,
          existing.map((membership) => membership.groupId),
        ),
      ),
    )
  }

  if (groupIds.length > 0) {
    let nextPriority = existing.length ? Math.max(...existing.map((e) => e.priority)) + 1 : 0
    await database.insert(modelGroupMemberships).values(
      groupIds.map((gid) => {
        const priority = existingPriority.has(gid) ? existingPriority.get(gid)! : nextPriority++
        return { groupId: gid, instanceId, priority }
      }),
    )
  }
}

export async function listInstances(db?: Database, workspaceId = DEFAULT_WORKSPACE_ID) {
  const database = db ?? getDatabase()
  const rows = await database
    .select({
      instance: modelInstances,
      providerId: providers.id,
      providerName: providers.name,
    })
    .from(modelInstances)
    .innerJoin(providers, eq(modelInstances.providerId, providers.id))
    .where(and(isNull(modelInstances.deletedAt), isNull(providers.deletedAt)))
    .orderBy(asc(modelInstances.createdAt))
  const instances = rows.map((r) => ({
    ...r.instance,
    provider: r.providerId && r.providerName ? { id: r.providerId, name: r.providerName } : null,
  }))
  const groupIdsMap = await fetchGroupIdsByInstanceIds(
    instances.map((i) => i.id),
    db,
    workspaceId,
  )
  return attachGroupIds(instances, groupIdsMap)
}

export async function listGroups(db?: Database, workspaceId = DEFAULT_WORKSPACE_ID) {
  const database = db ?? getDatabase()
  return database
    .select()
    .from(modelGroups)
    .where(and(eq(modelGroups.workspaceId, workspaceId), isNull(modelGroups.deletedAt)))
    .orderBy(desc(modelGroups.createdAt))
}

/**
 * 校验模型类型与绑定协议：类型必须是已知取值；协议（若设置）必须是已知协议，
 * 且在所属供应商上已启用。返回错误信息，合法则返回 null。
 */
function validateTypeAndProtocol(
  data: { modelType?: string; protocol?: string | null },
  providerProtocols: unknown,
): string | null {
  if (
    data.modelType !== undefined &&
    !(MODEL_TYPE_VALUES as readonly string[]).includes(data.modelType)
  ) {
    return `Unknown model type: ${data.modelType}`
  }
  if (data.protocol === undefined || data.protocol === null) return null
  if (!(INSTANCE_PROTOCOL_VALUES as readonly string[]).includes(data.protocol)) {
    return `Unknown protocol: ${data.protocol}`
  }
  const configured = (providerProtocols ?? {}) as Record<string, { enabled?: boolean } | undefined>
  if (!configured[data.protocol]?.enabled) {
    return `Protocol '${data.protocol}' is not enabled on the provider`
  }
  return null
}

/** 返回不适用的能力键错误信息（均适用则 null）。 */
function findInapplicableCapabilities(
  allowed: readonly CapabilityKey[],
  values: unknown,
  scope: string,
): string | null {
  const present = values && typeof values === 'object' ? (values as Record<string, unknown>) : {}
  const bad = CAPABILITY_DEFINITIONS.filter(
    (d) => present[d.key] !== undefined && !allowed.includes(d.key),
  ).map((d) => d.key)
  return bad.length > 0 ? `Capabilities not applicable to ${scope}: ${bad.join(', ')}` : null
}

/** 实例级能力覆盖：值类型合法，且键适用于该模型类型。 */
function validateInstanceCapabilityOverrides(modelType: string, overrides: unknown): string | null {
  return (
    validateCapabilityValues(overrides) ??
    findInapplicableCapabilities(
      applicableCapabilityKeys(modelType),
      overrides,
      `model type '${modelType}'`,
    )
  )
}

interface CreateInstanceData {
  providerId: string
  name: string
  actualModelName: string
  modelType?: ModelType
  protocol?: InstanceProtocol | null
  description?: string
  weight?: number
  costPer1kTokens?: InstanceCost | null
  config?: InstanceConfig | null
  groupIds?: string[]
  groupId?: string
}

// 事务持有共享锁，防止校验通过后供应商被并发删除。
async function lockProvider(tx: Transaction, providerId: string) {
  const [provider] = await tx
    .select({ id: providers.id, protocols: providers.protocols })
    .from(providers)
    .where(and(eq(providers.id, providerId), isNull(providers.deletedAt)))
    .for('share')
  return provider
}

export async function createInstance(
  data: CreateInstanceData,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const database = db ?? getDatabase()
  const groupIds: string[] = Array.isArray(data.groupIds)
    ? data.groupIds
    : data.groupId
      ? [data.groupId]
      : []

  if (groupIds.length > 0) {
    const groups = await database
      .select({ id: modelGroups.id })
      .from(modelGroups)
      .where(and(inArray(modelGroups.id, groupIds), eq(modelGroups.workspaceId, workspaceId)))
    if (groups.length !== groupIds.length)
      return { error: 'One or more model groups not found' as const }
  }

  return database.transaction(async (tx) => {
    const provider = await lockProvider(tx, data.providerId)
    if (!provider) return { error: 'Provider not found' as const }

    const typeError =
      validateTypeAndProtocol(data, provider.protocols) ??
      validateInstanceCapabilityOverrides(
        data.modelType ?? DEFAULT_MODEL_TYPE,
        data.config?.capabilityOverrides,
      )
    if (typeError) return { error: typeError, status: 400 as const }

    const insertValues: NewModelInstance = {
      providerId: data.providerId,
      name: data.name,
      actualModelName: data.actualModelName,
      ...(data.modelType !== undefined && { modelType: data.modelType }),
      ...(data.protocol !== undefined && { protocol: data.protocol }),
      description: data.description,
      weight: data.weight ?? 100,
      costPer1kTokens: data.costPer1kTokens,
      config: data.config,
    }
    const [instance] = await tx.insert(modelInstances).values(insertValues).returning()

    if (groupIds.length > 0) {
      const groupPriorities: Record<string, number> = {}
      await tx.insert(modelGroupMemberships).values(
        groupIds.map((gid, idx) => {
          groupPriorities[gid] = idx
          return { groupId: gid, instanceId: instance.id, priority: idx }
        }),
      )
      logger.info(
        { instanceId: instance.id, groupIds, providerId: data.providerId },
        'Model instance created',
      )
      return {
        data: { ...instance, groupIds, groupId: groupIds[0] ?? null, groupPriorities },
      }
    }

    return { data: { ...instance, groupIds: [], groupId: null, groupPriorities: {} } }
  })
}

interface UpdateInstanceData {
  providerId?: string
  name?: string
  actualModelName?: string
  modelType?: ModelType
  protocol?: InstanceProtocol | null
  description?: string
  weight?: number
  costPer1kTokens?: InstanceCost | null
  config?: InstanceConfig | null
  groupIds?: string[]
  groupId?: string | null
}

export async function updateInstance(
  id: string,
  data: UpdateInstanceData,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const database = db ?? getDatabase()
  if (
    data.providerId !== undefined ||
    data.modelType !== undefined ||
    data.protocol !== undefined ||
    data.config !== undefined
  ) {
    const [current] = await database
      .select({
        providerId: modelInstances.providerId,
        modelType: modelInstances.modelType,
        protocol: modelInstances.protocol,
        config: modelInstances.config,
      })
      .from(modelInstances)
      .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
      .limit(1)
    if (!current) return null
    const [provider] = await database
      .select({ protocols: providers.protocols })
      .from(providers)
      .where(eq(providers.id, data.providerId ?? current.providerId))
      .limit(1)
    if (!provider) return { error: 'Provider not found' as const }
    const modelType = data.modelType ?? (current.modelType as ModelType)
    const typeError =
      validateTypeAndProtocol(
        {
          modelType,
          protocol:
            data.protocol !== undefined
              ? data.protocol
              : (current.protocol as InstanceProtocol | null),
        },
        provider.protocols,
      ) ??
      validateInstanceCapabilityOverrides(
        modelType,
        (data.config !== undefined ? data.config : current.config)?.capabilityOverrides,
      )
    if (typeError) return { error: typeError }
  }

  return database.transaction(async (tx) => {
    if (data.providerId !== undefined && !(await lockProvider(tx, data.providerId))) return null
    const updateFields = {
      ...(data.providerId !== undefined && { providerId: data.providerId }),
      ...(data.name !== undefined && { name: data.name }),
      ...(data.actualModelName !== undefined && { actualModelName: data.actualModelName }),
      ...(data.modelType !== undefined && { modelType: data.modelType }),
      ...(data.protocol !== undefined && { protocol: data.protocol }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.weight !== undefined && { weight: data.weight }),
      ...(data.costPer1kTokens !== undefined && { costPer1kTokens: data.costPer1kTokens }),
      ...(data.config !== undefined && { config: data.config }),
    }

    const updated =
      Object.keys(updateFields).length > 0
        ? (
            await tx
              .update(modelInstances)
              .set(updateFields)
              .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
              .returning()
          )[0]
        : (
            await tx
              .select()
              .from(modelInstances)
              .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
              .limit(1)
          )[0]

    if (!updated) return null

    if (data.groupIds !== undefined || data.groupId !== undefined) {
      const groupIds: string[] = Array.isArray(data.groupIds)
        ? data.groupIds
        : data.groupId !== undefined
          ? data.groupId
            ? [data.groupId]
            : []
          : []
      await setInstanceGroups(id, groupIds, tx, workspaceId)
    }

    const groupIdsMap = await fetchGroupIdsByInstanceIds([id], tx, workspaceId)
    return attachGroupIds([updated], groupIdsMap)[0]
  })
}

export async function deleteInstance(id: string, db?: Database) {
  const database = db ?? getDatabase()
  const existing = await database
    .select()
    .from(modelInstances)
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .limit(1)
  if (!existing[0] || existing[0].deletedAt) return null
  const [deleted] = await database
    .update(modelInstances)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .returning()
  return deleted ?? null
}

export async function setInstanceGroupsById(
  id: string,
  groupIds: string[],
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const database = db ?? getDatabase()
  const instance = await database
    .select()
    .from(modelInstances)
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .limit(1)
  if (instance.length === 0) return null

  const resolvedGroupIds = groupIds ?? []
  if (resolvedGroupIds.length > 0) {
    const groups = await database
      .select({ id: modelGroups.id })
      .from(modelGroups)
      .where(
        and(inArray(modelGroups.id, resolvedGroupIds), eq(modelGroups.workspaceId, workspaceId)),
      )
    if (groups.length !== resolvedGroupIds.length)
      return { error: 'One or more model groups not found' as const }
  }

  await setInstanceGroups(id, resolvedGroupIds, db, workspaceId)
  logger.info({ instanceId: id, groupIds: resolvedGroupIds }, 'Instance groups updated')
  const relations = await fetchGroupIdsByInstanceIds([id], db, workspaceId)
  return { data: attachGroupIds([instance[0]], relations)[0] }
}

export async function assignInstance(
  id: string,
  groupId: string | null,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const database = db ?? getDatabase()
  const instance = await database
    .select()
    .from(modelInstances)
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .limit(1)
  if (instance.length === 0) return { error: 'Model instance not found' as const }

  if (groupId) {
    const group = await database
      .select({ id: modelGroups.id })
      .from(modelGroups)
      .where(and(eq(modelGroups.id, groupId), eq(modelGroups.workspaceId, workspaceId)))
      .limit(1)
    if (group.length === 0) return { error: 'Model group not found' as const }
  }

  const groupIds = groupId ? [groupId] : []
  await setInstanceGroups(id, groupIds, db, workspaceId)
  const relations = await fetchGroupIdsByInstanceIds([id], db, workspaceId)
  return { data: attachGroupIds([instance[0]], relations)[0] }
}

export async function toggleInstance(
  id: string,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const database = db ?? getDatabase()
  const instance = await database
    .select()
    .from(modelInstances)
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .limit(1)
  if (instance.length === 0) return null
  const [updated] = await database
    .update(modelInstances)
    .set({ enabled: !instance[0].enabled, updatedAt: new Date() })
    .where(and(eq(modelInstances.id, id), isNull(modelInstances.deletedAt)))
    .returning()
  const groupIdsMap = await fetchGroupIdsByInstanceIds([id], db, workspaceId)
  return attachGroupIds([updated], groupIdsMap)[0]
}

export async function reorderGroupInstances(
  groupId: string,
  instanceIds: string[],
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<void> {
  const database = db ?? getDatabase()
  const [group] = await database
    .select({ id: modelGroups.id })
    .from(modelGroups)
    .where(and(eq(modelGroups.id, groupId), eq(modelGroups.workspaceId, workspaceId)))
    .limit(1)
  if (!group) return
  for (let i = 0; i < instanceIds.length; i++) {
    await database
      .update(modelGroupMemberships)
      .set({ priority: i })
      .where(
        and(
          eq(modelGroupMemberships.groupId, groupId),
          eq(modelGroupMemberships.instanceId, instanceIds[i]),
        ),
      )
  }
}

/**
 * 将已有实例批量挂载到模型组（不创建新实例）。
 * 幂等：已在组内的实例跳过；新挂载的实例 priority 追加到组尾。
 * 任意实例或组不存在（含软删）时报错并列出缺失项。
 */
export async function addInstancesToGroup(
  groupId: string,
  instanceIds: string[],
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<
  | { error: 'GROUP_NOT_FOUND' | 'INSTANCE_NOT_FOUND'; missingInstanceNames?: string[] }
  | { data: { added: string[]; skipped: number } }
> {
  const database = db ?? getDatabase()

  const [group] = await database
    .select({ id: modelGroups.id })
    .from(modelGroups)
    .where(
      and(
        eq(modelGroups.id, groupId),
        eq(modelGroups.workspaceId, workspaceId),
        isNull(modelGroups.deletedAt),
      ),
    )
    .limit(1)
  if (!group) return { error: 'GROUP_NOT_FOUND' }

  if (instanceIds.length === 0) return { data: { added: [], skipped: 0 } }

  const instanceRows = await database
    .select({ id: modelInstances.id, name: modelInstances.name })
    .from(modelInstances)
    .where(and(inArray(modelInstances.id, instanceIds), isNull(modelInstances.deletedAt)))
  if (instanceRows.length !== instanceIds.length) {
    const found = new Set(instanceRows.map((r) => r.id))
    return {
      error: 'INSTANCE_NOT_FOUND',
      missingInstanceNames: instanceIds.filter((id) => !found.has(id)),
    }
  }

  // 组内当前最大 priority，用于追加排序
  const existingMembers = await database
    .select({
      instanceId: modelGroupMemberships.instanceId,
      priority: modelGroupMemberships.priority,
    })
    .from(modelGroupMemberships)
    .where(eq(modelGroupMemberships.groupId, groupId))
  const memberSet = new Set(existingMembers.map((m) => m.instanceId))
  let nextPriority = existingMembers.length
    ? Math.max(...existingMembers.map((m) => m.priority)) + 1
    : 0

  const toAdd = instanceIds.filter((id) => !memberSet.has(id))
  if (toAdd.length > 0) {
    await database
      .insert(modelGroupMemberships)
      .values(toAdd.map((instanceId) => ({ groupId, instanceId, priority: nextPriority++ })))
  }

  logger.info(
    { groupId, added: toAdd.length, skipped: instanceIds.length - toAdd.length },
    'Instances attached to group',
  )
  return { data: { added: toAdd, skipped: instanceIds.length - toAdd.length } }
}

/** 将实例从模型组移除（仅解绑成员关系，不删除实例本身）。 */
export async function removeInstanceFromGroup(
  groupId: string,
  instanceId: string,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
): Promise<{ removed: boolean }> {
  const database = db ?? getDatabase()
  const [group] = await database
    .select({ id: modelGroups.id })
    .from(modelGroups)
    .where(and(eq(modelGroups.id, groupId), eq(modelGroups.workspaceId, workspaceId)))
    .limit(1)
  if (!group) return { removed: false }
  const deleted = await database
    .delete(modelGroupMemberships)
    .where(
      and(
        eq(modelGroupMemberships.groupId, groupId),
        eq(modelGroupMemberships.instanceId, instanceId),
      ),
    )
    .returning({ instanceId: modelGroupMemberships.instanceId })
  if (deleted.length > 0) {
    logger.info({ groupId, instanceId }, 'Instance detached from group')
  }
  return { removed: deleted.length > 0 }
}

interface GroupData {
  name: string
  aliases?: string[]
  displayName?: string
  description?: string
  category?: string
  capabilities?: ModelCapabilities
  supportedProtocols?: string[]
  routingConfig?: RoutingConfig | null
  metadata?: Record<string, unknown> | null
}

export async function createGroup(
  data: GroupData,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  const category = data.category || 'chat'
  const capabilityError =
    validateCapabilityValues(data.capabilities) ??
    findInapplicableCapabilities(
      applicableCapabilityKeysForCategory(category),
      data.capabilities,
      `category '${category}'`,
    )
  if (capabilityError) return { error: capabilityError }
  const database = db ?? getDatabase()
  const insertValues: NewModelGroup = {
    name: data.name,
    workspaceId,
    displayName: data.displayName ?? data.name,
    aliases: data.aliases || [],
    description: data.description,
    category,
    // 稀疏：未声明的能力不写默认值（= 不覆盖供应商层）
    capabilities: data.capabilities ?? {},
    supportedProtocols: data.supportedProtocols || ['openai'],
    routingConfig: data.routingConfig,
    metadata: data.metadata,
  }
  const [group] = await database.insert(modelGroups).values(insertValues).returning()
  logger.info({ groupId: group.id, name: group.name }, 'Model group created')
  return group
}

export async function updateGroup(
  id: string,
  data: Partial<GroupData>,
  db?: Database,
  workspaceId = DEFAULT_WORKSPACE_ID,
) {
  let capabilityError = validateCapabilityValues(data.capabilities)
  if (!capabilityError && data.capabilities) {
    let category = data.category
    if (category === undefined) {
      const [current] = await (db ?? getDatabase())
        .select({ category: modelGroups.category })
        .from(modelGroups)
        .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
        .limit(1)
      category = current?.category
    }
    if (category) {
      capabilityError = findInapplicableCapabilities(
        applicableCapabilityKeysForCategory(category),
        data.capabilities,
        `category '${category}'`,
      )
    }
  }
  if (capabilityError) return { error: capabilityError }
  const database = db ?? getDatabase()
  const [updated] = await database
    .update(modelGroups)
    .set({
      ...(data.name !== undefined && { name: data.name }),
      ...(data.displayName !== undefined && { displayName: data.displayName }),
      ...(data.aliases !== undefined && { aliases: data.aliases }),
      ...(data.description !== undefined && { description: data.description }),
      ...(data.category !== undefined && { category: data.category }),
      ...(data.capabilities !== undefined && { capabilities: data.capabilities ?? {} }),
      ...(data.supportedProtocols !== undefined && { supportedProtocols: data.supportedProtocols }),
      ...(data.routingConfig !== undefined && { routingConfig: data.routingConfig }),
      ...(data.metadata !== undefined && { metadata: data.metadata }),
      updatedAt: new Date(),
    })
    .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
    .returning()
  return updated ?? null
}

export async function deleteGroup(id: string, db?: Database, workspaceId = DEFAULT_WORKSPACE_ID) {
  const database = db ?? getDatabase()
  const existing = await database
    .select()
    .from(modelGroups)
    .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
    .limit(1)
  if (!existing[0] || existing[0].deletedAt) return null
  const [deleted] = await database
    .update(modelGroups)
    .set({ deletedAt: new Date(), updatedAt: new Date() })
    .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
    .returning()
  return deleted ?? null
}

export async function toggleGroup(id: string, db?: Database, workspaceId = DEFAULT_WORKSPACE_ID) {
  const database = db ?? getDatabase()
  const group = await database
    .select()
    .from(modelGroups)
    .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
    .limit(1)
  if (group.length === 0) return null
  const [updated] = await database
    .update(modelGroups)
    .set({ enabled: !group[0].enabled, updatedAt: new Date() })
    .where(and(eq(modelGroups.id, id), eq(modelGroups.workspaceId, workspaceId)))
    .returning()
  return updated ?? null
}

const INSTANCE_TEST_TIMEOUT_MS = 10_000

/**
 * 探针的输出预算。
 *
 * 曾经是 1：想用最小代价验证「能返回」。但推理模型（gpt-6.2 系）会把预算全花在
 * 内部推理上，1 token 根本不够产出一个 token 的可见输出，上游直接 400
 * `Could not finish the message because max_tokens ... was reached`——
 * 健康的实例被自己的探针判成故障。
 *
 * 32 足够让任何模型产出首个 token 并正常结束；探针本来就只读第一个响应，
 * 不消费完整输出，因此这点预算不会让检查变慢。
 */
const INSTANCE_TEST_MAX_TOKENS = 32

/**
 * 测试模型实例的连通性与可用性：按实例所属 Provider 的协议（openai/anthropic）
 * 向 baseUrl 发送一个最小请求，返回连通性 + 延迟 + 响应片段。
 *
 * 探测是只读的、不落库；不做协议转换（直接发对应协议的原始请求），用于管理员
 * 在实例清单上手动点击"测试"按钮确认该模型是否可达、可响应。
 */
export async function testInstanceConnectivity(instanceId: string): Promise<InstanceTestResult> {
  const database = getDatabase()

  const [instance] = await database
    .select()
    .from(modelInstances)
    .where(and(eq(modelInstances.id, instanceId), isNull(modelInstances.deletedAt)))
    .limit(1)
  if (!instance)
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      model: null,
      message: '实例不存在',
      snippet: null,
    }

  if (!instance.enabled)
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      model: instance.actualModelName,
      message: '实例已被禁用，无法测试',
      snippet: null,
    }

  const [provider] = await database
    .select()
    .from(providers)
    .where(and(eq(providers.id, instance.providerId), isNull(providers.deletedAt)))
    .limit(1)
  if (!provider)
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      model: instance.actualModelName,
      message: '所属 Provider 不存在',
      snippet: null,
    }

  if (!provider.enabled)
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      model: instance.actualModelName,
      message: 'Provider 已被禁用',
      snippet: null,
    }

  const protocols = (provider.protocols ?? {}) as Record<
    string,
    { baseUrl?: string; enabled?: boolean }
  >
  const openai = protocols.openai
  const anthropic = protocols.anthropic

  let protocol: 'openai' | 'anthropic' | null = null
  let baseUrl = ''
  if (openai?.enabled && openai.baseUrl) {
    protocol = 'openai'
    baseUrl = openai.baseUrl
  } else if (anthropic?.enabled && anthropic.baseUrl) {
    protocol = 'anthropic'
    baseUrl = anthropic.baseUrl
  }
  if (!protocol) {
    return {
      ok: false,
      statusCode: null,
      latencyMs: 0,
      model: instance.actualModelName,
      message: 'Provider 未启用 openai/anthropic 协议或未配置 baseUrl',
      snippet: null,
    }
  }

  const model = instance.actualModelName
  const started = Date.now()
  try {
    let url: string
    let body: Record<string, unknown>
    const headers: Record<string, string> = { 'content-type': 'application/json' }

    if (protocol === 'openai') {
      url = `${baseUrl.replace(/\/+$/, '')}/chat/completions`
      // 与代理链路同一条规则：新模型（gpt-6.2 系）只接受
      // `max_completion_tokens`，写死 `max_tokens` 会把健康实例判成故障。
      const maxTokensField =
        (instance.config as { maxTokensField?: string } | null)?.maxTokensField ===
        'max_completion_tokens'
          ? 'max_completion_tokens'
          : 'max_tokens'
      body = {
        model,
        messages: [{ role: 'user', content: 'ping' }],
        [maxTokensField]: INSTANCE_TEST_MAX_TOKENS,
        stream: false,
      }
      if (provider.apiKey) headers.authorization = `Bearer ${provider.apiKey}`
    } else {
      // 与代理链路同一规则：baseUrl 常自带 /v1，硬拼会得到 /v1/v1/messages，
      // 让「连通性检查」把健康实例误判为故障。
      url = joinUrl(baseUrl, '/v1/messages')
      body = {
        model,
        max_tokens: INSTANCE_TEST_MAX_TOKENS,
        messages: [{ role: 'user', content: 'ping' }],
      }
      if (provider.apiKey) headers['x-api-key'] = provider.apiKey
      headers['anthropic-version'] = '2023-06-01'
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(INSTANCE_TEST_TIMEOUT_MS),
    })
    const latencyMs = Date.now() - started

    if (res.ok) {
      const data = (await res.json().catch(() => ({}))) as Record<string, unknown>
      const openaiChoices = (
        data.choices as Array<{ message?: { content?: string } }> | undefined
      )?.[0]
      const anthropicContent = (data.content as Array<{ text?: string }> | undefined)?.[0]
      const snippet = openaiChoices?.message?.content ?? anthropicContent?.text ?? ''
      const upstreamModel = (data.model as string | undefined) ?? model
      logger.info(
        { instanceId, providerId: provider.id, latencyMs, upstreamModel },
        'Instance connectivity test succeeded',
      )
      return {
        ok: true,
        statusCode: res.status,
        latencyMs,
        model: upstreamModel,
        message: `连通正常 · ${latencyMs}ms`,
        snippet: snippet || null,
      }
    }

    const errData = (await res.json().catch(() => ({}))) as { error?: { message?: string } }
    return {
      ok: false,
      statusCode: res.status,
      latencyMs,
      model,
      message: errData.error?.message ?? `上游返回 HTTP ${res.status}`,
      snippet: null,
    }
  } catch (err) {
    const latencyMs = Date.now() - started
    const isTimeout = err instanceof Error && err.name === 'TimeoutError'
    const msg = isTimeout ? '连接超时（10s）' : err instanceof Error ? err.message : '未知错误'
    logger.warn({ err, instanceId, providerId: provider.id }, 'Instance connectivity test failed')
    return { ok: false, statusCode: null, latencyMs, model, message: msg, snippet: null }
  }
}
