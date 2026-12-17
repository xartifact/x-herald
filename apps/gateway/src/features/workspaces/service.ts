import { and, eq, inArray, sql } from '@xartifact/x-herald-db'
import {
  accessModels,
  costRecords,
  intentLogs,
  modelGroupMemberships,
  modelGroups,
  potentialModels,
  requestLogs,
  routeRules,
  virtualKeys,
  workspaces,
} from '@xartifact/x-herald-db'

import type { Database } from '../../db/client'
import { getDatabase } from '../../db/client'
import { rateLimitEngine } from '../../gateway/services/rate-limit-engine'
import { getRouteRuleEngine } from '../../gateway/services/route-rule-engine'
import { invalidateVirtualKeyCache } from '../../middleware/virtual-key'
import { clearRouteRuleCache } from '../route-rules/service'
import { DEFAULT_WORKSPACE_ID } from './context'

export interface WorkspaceDeletionSummary {
  virtualKeys: number
  modelGroups: number
  accessModels: number
  routeRules: number
  requestLogs: number
  intentLogs: number
  costRecords: number
}

export async function listWorkspaces(db?: Database) {
  return (db ?? getDatabase()).select().from(workspaces).orderBy(workspaces.createdAt)
}

export async function createWorkspace(name: string, db?: Database) {
  const [created] = await (db ?? getDatabase())
    .insert(workspaces)
    .values({ name: name.trim() })
    .returning()
  return created
}

export async function updateWorkspace(id: string, name: string, db?: Database) {
  const [updated] = await (db ?? getDatabase())
    .update(workspaces)
    .set({ name: name.trim(), updatedAt: new Date() })
    .where(eq(workspaces.id, id))
    .returning()
  return updated ?? null
}

/**
 * 彻底删除一个工作空间及其全部 scoped 数据。
 *
 * 七张 scoped 表里 route_rules / request_logs / intent_logs / cost_records 的
 * `workspace_id` 外键是 ON DELETE RESTRICT，不按依赖顺序显式清理就永远删不掉；
 * 另外 keys / model_groups / access_models 只做软删，行仍在。
 *
 * 全部操作在单个事务内完成：任一步失败整体回滚，不会留下半残的空间。
 * 删除顺序（先子后父）：
 *   cost_records → request_logs(request_attempts 随级联) → intent_logs
 *   → route_rules → access_models → model_group_memberships → model_groups
 *   → virtual_keys → workspaces
 *
 * 内存缓存在事务提交后再清：回滚时缓存不该被提前清掉。
 */
export async function deleteWorkspace(
  id: string,
  db?: Database,
): Promise<
  { error: 'NOT_FOUND' | 'DEFAULT_WORKSPACE' } | { data: true; summary: WorkspaceDeletionSummary }
> {
  const database = db ?? getDatabase()
  const [workspace] = await database.select().from(workspaces).where(eq(workspaces.id, id)).limit(1)
  if (!workspace) return { error: 'NOT_FOUND' as const }
  if (workspace.id === DEFAULT_WORKSPACE_ID || workspace.isDefault) {
    return { error: 'DEFAULT_WORKSPACE' as const }
  }

  // 删除后查不到密钥，先把 key 与 id 收集起来用于清理内存缓存。
  const keyRows = await database
    .select({ id: virtualKeys.id, key: virtualKeys.key })
    .from(virtualKeys)
    .where(eq(virtualKeys.workspaceId, id))

  const summary = await database.transaction(async (tx) => {
    // 观测数据：三张表都是 RESTRICT，必须显式删。
    const costDeleted = await tx
      .delete(costRecords)
      .where(eq(costRecords.workspaceId, id))
      .returning({ id: costRecords.id })
    const logDeleted = await tx
      .delete(requestLogs)
      .where(eq(requestLogs.workspaceId, id))
      .returning({ id: requestLogs.id })
    const intentDeleted = await tx
      .delete(intentLogs)
      .where(eq(intentLogs.workspaceId, id))
      .returning({ id: intentLogs.id })
    const ruleDeleted = await tx
      .delete(routeRules)
      .where(eq(routeRules.workspaceId, id))
      .returning({ id: routeRules.id })

    // 接入模型：potential_models.target_access_model_id 引用它（SET NULL）。
    // 显式清空引用，避免依赖外键动作留下 dangling 指针。
    await tx.execute(
      sql`UPDATE ${potentialModels} SET target_access_model_id = NULL
          WHERE target_access_model_id IN (
            SELECT id FROM ${accessModels} WHERE workspace_id = ${id}::uuid
          )`,
    )
    const accessModelDeleted = await tx
      .delete(accessModels)
      .where(eq(accessModels.workspaceId, id))
      .returning({ id: accessModels.id })

    // memberships 随 group 级联，但显式删更清晰，也不依赖级联配置。
    await tx
      .delete(modelGroupMemberships)
      .where(
        inArray(
          modelGroupMemberships.groupId,
          tx
            .select({ id: modelGroups.id })
            .from(modelGroups)
            .where(eq(modelGroups.workspaceId, id)),
        ),
      )
    const groupDeleted = await tx
      .delete(modelGroups)
      .where(eq(modelGroups.workspaceId, id))
      .returning({ id: modelGroups.id })

    // virtual_keys 被 request_logs.virtual_key_id 引用（NO ACTION）—— 日志已先删。
    const keyDeleted = await tx
      .delete(virtualKeys)
      .where(eq(virtualKeys.workspaceId, id))
      .returning({ id: virtualKeys.id })

    await tx
      .delete(workspaces)
      .where(and(eq(workspaces.id, id), eq(workspaces.isDefault, false)))
      .returning({ id: workspaces.id })

    return {
      virtualKeys: keyDeleted.length,
      modelGroups: groupDeleted.length,
      accessModels: accessModelDeleted.length,
      routeRules: ruleDeleted.length,
      requestLogs: logDeleted.length,
      intentLogs: intentDeleted.length,
      costRecords: costDeleted.length,
    } satisfies WorkspaceDeletionSummary
  })

  for (const row of keyRows) {
    invalidateVirtualKeyCache(row.key)
    rateLimitEngine.resetKey(row.id)
  }
  // 路由规则按接入模型缓存；接入模型已随空间删除，清空后让引擎按剩余规则重建。
  clearRouteRuleCache()
  await getRouteRuleEngine().rebuild()

  return { data: true as const, summary }
}
