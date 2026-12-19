import { describe, it, expect, beforeAll, afterAll } from 'bun:test'
import { authenticatedRequest } from '../../test/hono-helper'
import {
  setupCrudTest,
  teardownCrudTest,
  parseJson,
  authGet,
  authPost,
  authPut,
  authDelete,
  uniqueName,
  unauthGet,
  type CrudTestContext,
} from '../../test/crud-helper'

interface ModelGroup {
  id: string
  name: string
  displayName: string
  description: string | null
  category: string
  capabilities: {
    streaming: boolean
    functionCalling: boolean
    vision: boolean
    jsonMode: boolean
    maxTokens: number
    contextWindow: number
    [key: string]: unknown
  }
  supportedProtocols: string[]
  enabled: boolean
  aliases: string[] | null
  routingConfig: unknown
  metadata: unknown
  createdAt: string
  updatedAt: string
}

interface ModelInstance {
  id: string
  providerId: string
  name: string
  actualModelName: string
  description: string | null
  config: unknown
  weight: number
  priority: number
  costPer1kTokens: unknown
  healthCheckUrl: string | null
  enabled: boolean
  status: string | null
  lastCheckedAt: string | null
  metadata: unknown
  createdAt: string
  updatedAt: string
  groupIds: string[]
  groupId: string | null
}

interface Provider {
  id: string
  [key: string]: unknown
}

interface GroupDetail {
  group: ModelGroup
  instances: Array<{ instance: ModelInstance; provider: Provider }>
}

let ctx: CrudTestContext
let providerId: string

function isIsoString(val: unknown): val is string {
  return typeof val === 'string' && !isNaN(Date.parse(val))
}

describe('model-groups API', () => {
  beforeAll(async () => {
    ctx = await setupCrudTest()
    const res = await authPost(ctx, '/api/providers', {
      name: uniqueName('Provider'),
      protocols: { openai: { baseUrl: 'https://api.openai.com', enabled: true } },
    })
    const { body } = await parseJson<{ id: string }>(res)
    providerId = body.data.id
  })

  afterAll(async () => {
    await teardownCrudTest()
  })

  it('preserves custom instance pricing on unrelated edits and clears it with null', async () => {
    const created = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('priced-instance'),
      actualModelName: 'model',
      costPer1kTokens: { input: 2, output: 8 },
    })
    const { body } = await parseJson<ModelInstance>(created)
    const path = `/api/model-groups/instances/${body.data.id}`
    const renamed = await parseJson<ModelInstance>(
      await authPut(ctx, path, { name: uniqueName('renamed') }),
    )
    expect(renamed.status).toBe(200)
    expect(renamed.body.data.costPer1kTokens).toEqual({ input: 2, output: 8 })
    const cleared = await parseJson<ModelInstance>(
      await authPut(ctx, path, { costPer1kTokens: null }),
    )
    expect(cleared.status).toBe(200)
    expect(cleared.body.data.costPer1kTokens).toBeNull()
  })

  it('GET /api/model-groups without auth returns 401', async () => {
    const res = await unauthGet(ctx, '/api/model-groups')
    expect(res.status).toBe(401)
  })

  it('GET /api/model-groups with auth returns 200 and list', async () => {
    const res = await authGet(ctx, '/api/model-groups')
    const { status, body } = await parseJson<ModelGroup[]>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(Array.isArray(body.data)).toBe(true)
  })

  it('POST /api/model-groups with valid data returns 201 with deep shape', async () => {
    const name = uniqueName('Group')
    const res = await authPost(ctx, '/api/model-groups', { name })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(201)
    expect(body.success).toBe(true)
    expect(body.data.id).toBeDefined()
    expect(body.data.name).toBe(name)
    expect(body.data.displayName).toBe(name)
    expect(body.data.category).toBe('chat')

    const cap = body.data.capabilities
    expect(typeof cap).toBe('object')
    expect(cap).not.toBeNull()
    expect(typeof cap.streaming).toBe('boolean')
    expect(typeof cap.functionCalling).toBe('boolean')
    expect(typeof cap.vision).toBe('boolean')
    expect(typeof cap.jsonMode).toBe('boolean')
    expect(typeof cap.maxTokens).toBe('number')
    expect(typeof cap.contextWindow).toBe('number')

    expect(Array.isArray(body.data.supportedProtocols)).toBe(true)
    expect(body.data.supportedProtocols).toContain('openai')

    expect(typeof body.data.enabled).toBe('boolean')
    expect(body.data.enabled).toBe(true)
    expect(isIsoString(body.data.createdAt)).toBe(true)
    expect(isIsoString(body.data.updatedAt)).toBe(true)
  })

  it('normalizes sparse capabilities on create so readers never see partial objects', async () => {
    // The CLI documents capabilities as sparse (`{"streaming":true}`), and the
    // control panel dereferences contextWindow/maxTokens directly.
    const res = await authPost(ctx, '/api/model-groups', {
      name: uniqueName('SparseCaps'),
      capabilities: { streaming: false },
    })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(201)

    const cap = body.data.capabilities
    expect(cap.streaming).toBe(false) // provided value wins
    expect(cap.functionCalling).toBe(false)
    expect(cap.vision).toBe(false)
    expect(cap.jsonMode).toBe(false)
    expect(cap.contextWindow).toBe(8192)
    expect(cap.maxTokens).toBe(4096)
  })

  it('normalizes sparse capabilities on update', async () => {
    const created = await authPost(ctx, '/api/model-groups', { name: uniqueName('UpdCaps') })
    const { body: createdBody } = await parseJson<ModelGroup>(created)
    const id = createdBody.data.id

    const res = await authPut(ctx, `/api/model-groups/${id}`, {
      capabilities: { vision: true, contextWindow: 128000 },
    })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(200)
    expect(body.data.capabilities.vision).toBe(true)
    expect(body.data.capabilities.contextWindow).toBe(128000)
    expect(typeof body.data.capabilities.maxTokens).toBe('number')
    expect(typeof body.data.capabilities.jsonMode).toBe('boolean')
  })

  it('GET /api/model-groups/instances returns 200', async () => {
    const res = await authGet(ctx, '/api/model-groups/instances')
    const { status, body } = await parseJson<ModelInstance[]>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(Array.isArray(body.data)).toBe(true)
  })

  it('POST /api/model-groups/instances with valid data returns 201 with deep shape', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Inst') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const actualModelName = 'gpt-4o'
    const res = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Instance'),
      actualModelName,
      groupId,
    })
    const { status, body } = await parseJson<ModelInstance>(res)
    expect(status).toBe(201)
    expect(body.success).toBe(true)
    expect(body.data.id).toBeDefined()
    expect(body.data.actualModelName).toBe(actualModelName)
    expect(typeof body.data.weight).toBe('number')
    expect(body.data.weight).toBe(100)
    expect(typeof body.data.enabled).toBe('boolean')
    expect(body.data.enabled).toBe(true)
    expect(Array.isArray(body.data.groupIds)).toBe(true)
  })

  it('GET /api/model-groups/:id returns group detail with instances and providers', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Detail') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const instRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Detail'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const instBody = await parseJson<{ id: string }>(instRes)

    const detailRes = await authGet(ctx, `/api/model-groups/${groupId}`)
    const { status, body } = await parseJson<GroupDetail>(detailRes)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.group.id).toBe(groupId)
    expect(Array.isArray(body.data.instances)).toBe(true)
    if (body.data.instances.length > 0) {
      const entry = body.data.instances[0]
      expect(entry.instance).toBeDefined()
      expect(entry.provider).toBeDefined()
      expect(typeof entry.provider.id).toBe('string')
    }
  })

  it('PATCH /api/model-groups/:id/toggle flips enabled', async () => {
    const createRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Toggle') })
    const createBody = await parseJson<ModelGroup>(createRes)
    const id = createBody.body.data.id
    const originalEnabled = createBody.body.data.enabled

    const toggleRes = await authenticatedRequest(
      ctx.app,
      'PATCH',
      `/api/model-groups/${id}/toggle`,
      ctx.token,
    )
    const { status, body } = await parseJson<ModelGroup>(toggleRes)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.enabled).toBe(!originalEnabled)
  })

  it('PUT /api/model-groups/instances/:id returns 200', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Upd') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const createRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Upd'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authPut(ctx, `/api/model-groups/instances/${id}`, {
      name: 'Updated Instance',
    })
    const { status, body } = await parseJson<ModelInstance>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.name).toBe('Updated Instance')
  })

  it('PUT /api/model-groups/instances/:id persists config-only update', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Cfg') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const createRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Cfg'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authPut(ctx, `/api/model-groups/instances/${id}`, {
      config: { roleMapping: { developer: 'system' } },
    })
    const { status, body } = await parseJson<ModelInstance>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.config).toEqual({ roleMapping: { developer: 'system' } })
  })

  it('PUT /api/model-groups/instances/:id with only groupId does not throw', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Only') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const otherGroupRes = await authPost(ctx, '/api/model-groups', {
      name: uniqueName('Grp-Other'),
    })
    const otherGroupBody = await parseJson<{ id: string }>(otherGroupRes)
    const otherGroupId = otherGroupBody.body.data.id

    const createRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Only'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authPut(ctx, `/api/model-groups/instances/${id}`, {
      groupId: otherGroupId,
    })
    const { status, body } = await parseJson<ModelInstance>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.groupIds).toContain(otherGroupId)
  })

  it('PUT /api/model-groups/instances/:id rejects a soft-deleted group', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Dead') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const deletedGroupId = groupBody.body.data.id

    const createRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Dead'),
      actualModelName: 'gpt-4o',
    })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const delRes = await authDelete(ctx, `/api/model-groups/${deletedGroupId}`)
    expect(delRes.status).toBe(200)

    const res = await authPut(ctx, `/api/model-groups/instances/${id}`, {
      groupIds: [deletedGroupId],
    })
    const { status, body } = await parseJson<{ success: boolean }>(res)
    expect(status).toBe(400)
    expect(body.success).toBe(false)

    const listRes = await authGet(ctx, '/api/model-groups/instances')
    const listBody = await parseJson<ModelInstance[]>(listRes)
    expect(listBody.body.data.find((item) => item.id === id)?.groupIds).toEqual([])
  })

  it('DELETE /api/model-groups/instances/:id returns 200', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Del') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const createRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Del'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authDelete(ctx, `/api/model-groups/instances/${id}`)
    const { status, body } = await parseJson<unknown>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)

    const groupAfter = await authGet(ctx, `/api/model-groups/${groupId}`)
    const detail = await parseJson<{ instances: Array<{ instance: { id: string } }> }>(groupAfter)
    expect(detail.body.data.instances.some((entry) => entry.instance.id === id)).toBe(false)
    const listRes = await authGet(ctx, '/api/model-groups/instances')
    const listBody = await parseJson<ModelInstance[]>(listRes)
    expect(listBody.body.data.some((item) => item.id === id)).toBe(false)
  })

  it('PUT /api/model-groups/:id returns 200', async () => {
    const createRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Put') })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authPut(ctx, `/api/model-groups/${id}`, { name: 'Updated Group' })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
    expect(body.data.name).toBe('Updated Group')
  })

  it('DELETE /api/model-groups/:id returns 200', async () => {
    const createRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Rm') })
    const createBody = await parseJson<{ id: string }>(createRes)
    const id = createBody.body.data.id

    const res = await authDelete(ctx, `/api/model-groups/${id}`)
    const { status, body } = await parseJson<unknown>(res)
    expect(status).toBe(200)
    expect(body.success).toBe(true)
  })

  it('DELETE /api/model-groups/:id removes instance memberships so instance lists no stale groupIds', async () => {
    const groupRes = await authPost(ctx, '/api/model-groups', { name: uniqueName('Grp-Stale') })
    const groupBody = await parseJson<{ id: string }>(groupRes)
    const groupId = groupBody.body.data.id

    const instRes = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('Inst-Stale'),
      actualModelName: 'gpt-4o',
      groupId,
    })
    const instBody = await parseJson<{ id: string }>(instRes)
    const instanceId = instBody.body.data.id

    const delRes = await authDelete(ctx, `/api/model-groups/${groupId}`)
    const delBody = await parseJson<unknown>(delRes)
    expect(delBody.status).toBe(200)

    const listRes = await authGet(ctx, '/api/model-groups/instances')
    const { body } = await parseJson<ModelInstance[]>(listRes)
    const inst = body.data.find((item) => item.id === instanceId)
    expect(inst).toBeDefined()
    expect(inst?.groupIds).not.toContain(groupId)
  })

  it('GET /api/model-groups/:id nonexistent returns 404', async () => {
    const res = await authGet(ctx, '/api/model-groups/00000000-0000-0000-0000-000000000000')
    const { status, body } = await parseJson<unknown>(res)
    expect(status).toBe(404)
    expect(body.success).toBe(false)
  })
})
