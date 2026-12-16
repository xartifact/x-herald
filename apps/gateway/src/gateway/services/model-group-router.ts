import { and, asc, eq, isNull } from '@xartifact/x-herald-db'

import { getDatabase } from '../../db/client'
import logger from '../../lib/logger'
import { fetchGroupInstancesPerf } from '../../features/metrics/services/instance-perf-cache'
import { modelGroups, modelInstances, modelGroupMemberships } from '@xartifact/x-herald-db'
import type { ModelGroup, ModelInstance } from '@xartifact/x-herald-db'
import { providers } from '@xartifact/x-herald-db'
import { DEFAULT_WORKSPACE_ID } from '../../features/workspaces/context'

import { selectByStrategy, filterCandidates, buildSelectionReason } from './router-selector'
import {
  ModelNotFoundError,
  ModelDisabledError,
  NoAvailableInstanceError,
  NoSuitableInstanceError,
} from './router-selector'
import type { RouteResult, RoutingContext } from './router-selector'

export type { RouteResult, RoutingContext } from './router-selector'
export {
  FAILOVER_STATUS_CODES,
  ModelNotFoundError,
  ModelDisabledError,
  NoAvailableInstanceError,
  NoSuitableInstanceError,
  RequestRejectedError,
  ProviderInvalidResponseError,
} from './router-selector'
export class ModelGroupRouter {
  async routeCandidatesByGroupId(groupId: string, context: RoutingContext): Promise<RouteResult[]> {
    const db = getDatabase()

    const groupResult = await db
      .select()
      .from(modelGroups)
      .where(
        and(
          eq(modelGroups.id, groupId),
          eq(modelGroups.workspaceId, context.workspaceId ?? DEFAULT_WORKSPACE_ID),
          isNull(modelGroups.deletedAt),
        ),
      )
      .limit(1)
    if (groupResult.length === 0) {
      throw new ModelNotFoundError(
        context.requestedModel,
        `Model group not found for access model '${context.requestedModel}' (target group id: ${groupId})`,
      )
    }
    if (!groupResult[0].enabled) {
      throw new ModelDisabledError(
        groupResult[0].name,
        `Model group '${groupResult[0].name}' is disabled`,
      )
    }

    const group = groupResult[0]
    const instances = await db
      .select({
        instance: modelInstances,
        provider: providers,
        membershipPriority: modelGroupMemberships.priority,
      })
      .from(modelGroupMemberships)
      .innerJoin(modelInstances, eq(modelGroupMemberships.instanceId, modelInstances.id))
      .innerJoin(providers, eq(modelInstances.providerId, providers.id))
      .where(
        and(
          eq(modelGroupMemberships.groupId, group.id),
          context.testInstanceId ? eq(modelInstances.id, context.testInstanceId) : undefined,
          eq(modelInstances.enabled, true),
          isNull(modelInstances.deletedAt),
          eq(providers.enabled, true),
          isNull(providers.deletedAt),
        ),
      )
      .orderBy(asc(modelGroupMemberships.priority), asc(modelInstances.createdAt))

    if (instances.length === 0) {
      throw new NoAvailableInstanceError(
        group.name,
        `No enabled instances in model group '${group.name}' (all instances or their providers may be disabled)`,
      )
    }

    const { candidates: filtered, rejections } = await filterCandidates(instances, context, group)
    if (filtered.length === 0) {
      const reasons = rejections.map((r) => `${r.instanceName} (${r.reason})`).join(', ')
      throw new NoSuitableInstanceError(
        group.name,
        `All instances filtered out for model group '${group.name}': ${reasons}`,
        undefined,
        rejections,
      )
    }

    const strategy = group.routingConfig?.strategy ?? 'priority'
    const sorted = context.testInstanceId
      ? filtered
      : await selectByStrategy(filtered, strategy, group.id)
    const perfMap = await fetchGroupInstancesPerf(group.id)

    logger.debug(
      { groupId, strategy, totalCandidates: filtered.length },
      'Routing candidates resolved',
    )

    return sorted.map((c, idx) => ({
      instance: c.instance,
      provider: c.provider,
      group,
      membershipPriority: c.membershipPriority,
      decision: {
        strategy,
        reason: buildSelectionReason(strategy, c, idx, perfMap.get(c.instance.id)),
        candidates: filtered.length,
      },
      mapping: {
        modelName: group.name,
        isMapped: true,
        originalModel: context.requestedModel,
        mappingType: 'virtual' as const,
      },
      perf: perfMap.get(c.instance.id),
      // 同组内被能力/熔断/状态过滤掉的实例及原因（首个候选携带，供 routing-trace 展示）
      rejections,
    }))
  }

  async routeByGroupId(groupId: string, context: RoutingContext): Promise<RouteResult | null> {
    const candidates = await this.routeCandidatesByGroupId(groupId, context)
    return candidates[0] ?? null
  }
  async listModelGroups(workspaceId = DEFAULT_WORKSPACE_ID): Promise<ModelGroup[]> {
    return getDatabase()
      .select()
      .from(modelGroups)
      .where(
        and(
          eq(modelGroups.enabled, true),
          eq(modelGroups.workspaceId, workspaceId),
          isNull(modelGroups.deletedAt),
        ),
      )
  }

  async getModelGroupDetail(
    groupId: string,
    workspaceId = DEFAULT_WORKSPACE_ID,
  ): Promise<{
    group: ModelGroup
    instances: Array<{ instance: ModelInstance; provider: typeof providers.$inferSelect }>
  } | null> {
    const db = getDatabase()
    const group = await db
      .select()
      .from(modelGroups)
      .where(
        and(
          eq(modelGroups.id, groupId),
          eq(modelGroups.workspaceId, workspaceId),
          isNull(modelGroups.deletedAt),
        ),
      )
      .limit(1)
    if (group.length === 0) return null

    const instances = await db
      .select({ instance: modelInstances, provider: providers })
      .from(modelGroupMemberships)
      .innerJoin(modelInstances, eq(modelGroupMemberships.instanceId, modelInstances.id))
      .innerJoin(providers, eq(modelInstances.providerId, providers.id))
      .where(
        and(
          eq(modelGroupMemberships.groupId, groupId),
          isNull(modelInstances.deletedAt),
          isNull(providers.deletedAt),
        ),
      )
      .orderBy(asc(modelGroupMemberships.priority), asc(modelInstances.createdAt))

    return { group: group[0], instances }
  }
}

export const modelGroupRouter = new ModelGroupRouter()
