import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { eq } from '@xartifact/x-herald-db'
import {
  accessModels,
  costRecords,
  intentLogs,
  modelGroups,
  requestLogs,
  routeRules,
  virtualKeys,
} from '@xartifact/x-herald-db'
import { getDatabase } from '../../db/client'
import { authenticatedRequest } from '../../test/hono-helper'
import { setupCrudTest, teardownCrudTest, type CrudTestContext } from '../../test/crud-helper'

let ctx: CrudTestContext

/**
 * 回归：删除工作空间必须把该空间的全部 scoped 数据彻底清理掉。
 *
 * 删除前这些表都有行（含软删的 keys/groups），旧实现只按 count() 判断"非空"
 * 而返回 409，从未真正删除过任何一行。
 */
describe('workspace deletion cascades scoped data', () => {
  beforeAll(async () => {
    ctx = await setupCrudTest()
  })

  afterAll(async () => {
    await teardownCrudTest()
  })

  it('removes logs, costs, intents, rules, models, groups and keys', async () => {
    const wsResponse = await authenticatedRequest(ctx.app, 'POST', '/api/workspaces', ctx.token, {
      body: { name: `Cascade ${crypto.randomUUID()}` },
    })
    const ws = (await wsResponse.json()) as { data: { id: string } }
    const workspaceId = ws.data.id
    const db = getDatabase()

    const [key] = await db
      .insert(virtualKeys)
      .values({ name: 'cascade-key', key: `xk-${crypto.randomUUID()}`, workspaceId })
      .returning()
    await db.insert(modelGroups).values({
      name: `cascade-group-${crypto.randomUUID()}`,
      displayName: 'cascade-group',
      workspaceId,
      capabilities: {
        streaming: true,
        functionCalling: false,
        vision: false,
        jsonMode: false,
        maxTokens: 4096,
        contextWindow: 8192,
      },
    })
    const [am] = await db
      .insert(accessModels)
      .values({ name: `cascade-model-${crypto.randomUUID()}`, workspaceId })
      .returning()
    await db.insert(routeRules).values({
      accessModelId: am.id,
      workspaceId,
      graph: { nodes: [], edges: [] },
      name: 'cascade-rule',
    })
    await db.insert(requestLogs).values({
      workspaceId,
      requestGroupId: crypto.randomUUID(),
      modelName: 'm',
      status: 'success',
      responseTimeMs: 1,
    })
    await db.insert(intentLogs).values({
      workspaceId,
      intentName: 'chat',
      intentSource: 'model_name',
    })
    await db.insert(costRecords).values({ workspaceId, modelName: 'm' })

    const res = await authenticatedRequest(
      ctx.app,
      'DELETE',
      `/api/workspaces/${workspaceId}`,
      ctx.token,
    )
    expect(res.status).toBe(200)

    const remaining = await Promise.all([
      db
        .select({ id: virtualKeys.id })
        .from(virtualKeys)
        .where(eq(virtualKeys.workspaceId, workspaceId)),
      db
        .select({ id: modelGroups.id })
        .from(modelGroups)
        .where(eq(modelGroups.workspaceId, workspaceId)),
      db
        .select({ id: accessModels.id })
        .from(accessModels)
        .where(eq(accessModels.workspaceId, workspaceId)),
      db
        .select({ id: routeRules.id })
        .from(routeRules)
        .where(eq(routeRules.workspaceId, workspaceId)),
      db
        .select({ id: requestLogs.id })
        .from(requestLogs)
        .where(eq(requestLogs.workspaceId, workspaceId)),
      db
        .select({ id: intentLogs.id })
        .from(intentLogs)
        .where(eq(intentLogs.workspaceId, workspaceId)),
      db
        .select({ id: costRecords.id })
        .from(costRecords)
        .where(eq(costRecords.workspaceId, workspaceId)),
    ])
    for (const rows of remaining) expect(rows).toHaveLength(0)

    // 该密钥已从库里删除，带它请求 /api/v1 必须 401。
    const apiRes = await ctx.app.request('/api/v1/models', {
      headers: { Authorization: `Bearer ${key.key}` },
    })
    expect(apiRes.status).toBe(401)
  })
})
