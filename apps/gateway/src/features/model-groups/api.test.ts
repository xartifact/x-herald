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

  it('defaults modelType to text_generation with no bound protocol', async () => {
    const res = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('default-type'),
      actualModelName: 'model',
    })
    const { status, body } = await parseJson<{ modelType: string; protocol: string | null }>(res)
    expect(status).toBe(201)
    expect(body.data.modelType).toBe('text_generation')
    expect(body.data.protocol).toBeNull()
  })

  it('stores modelType and a provider-enabled protocol; PUT can change and clear it', async () => {
    const created = await parseJson<{ id: string; modelType: string; protocol: string }>(
      await authPost(ctx, '/api/model-groups/instances', {
        providerId,
        name: uniqueName('typed'),
        actualModelName: 'image-model',
        modelType: 'image_generation',
        protocol: 'openai',
      }),
    )
    expect(created.status).toBe(201)
    expect(created.body.data.modelType).toBe('image_generation')
    expect(created.body.data.protocol).toBe('openai')

    const path = `/api/model-groups/instances/${created.body.data.id}`
    const updated = await parseJson<{ modelType: string; protocol: string | null }>(
      await authPut(ctx, path, { modelType: 'video_generation', protocol: null }),
    )
    expect(updated.status).toBe(200)
    expect(updated.body.data.modelType).toBe('video_generation')
    expect(updated.body.data.protocol).toBeNull()
  })

  it('rejects unknown model type, unknown protocol, and protocol not enabled on provider', async () => {
    const base = { providerId, name: uniqueName('bad'), actualModelName: 'model' }
    for (const extra of [
      { modelType: 'nonsense' },
      { protocol: 'carrier-pigeon' },
      { protocol: 'anthropic' }, // provider only enables openai
    ]) {
      const res = await authPost(ctx, '/api/model-groups/instances', { ...base, ...extra })
      expect(res.status).toBe(400)
    }
  })

  it('rejects switching an existing instance to a protocol its provider does not enable', async () => {
    const created = await parseJson<{ id: string }>(
      await authPost(ctx, '/api/model-groups/instances', {
        providerId,
        name: uniqueName('switch'),
        actualModelName: 'model',
      }),
    )
    const res = await authPut(ctx, `/api/model-groups/instances/${created.body.data.id}`, {
      protocol: 'anthropic',
    })
    expect(res.status).toBe(400)
  })

  it('rejects group capabilities that do not apply to the category, and wrongly typed ones', async () => {
    const sysOne = await authPost(ctx, '/api/model-groups', {
      name: uniqueName('cap-group'),
      category: 'system_one',
      capabilities: { streaming: true },
    })
    expect(sysOne.status).toBe(400)
    const wrongType = await authPost(ctx, '/api/model-groups', {
      name: uniqueName('cap-group'),
      capabilities: { vision: 'yes' },
    })
    expect(wrongType.status).toBe(400)

    const ok = await parseJson<{ id: string }>(
      await authPost(ctx, '/api/model-groups', {
        name: uniqueName('cap-group'),
        category: 'system_one',
        capabilities: { contextWindow: 8000 },
      }),
    )
    expect(ok.status).toBe(201)
    // 更新时用库内既有类别校验
    const bad = await authPut(ctx, `/api/model-groups/${ok.body.data.id}`, {
      capabilities: { vision: true },
    })
    expect(bad.status).toBe(400)
  })

  it('rejects instance capability overrides that do not apply to the model type', async () => {
    const bad = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('emb'),
      actualModelName: 'text-embedding',
      modelType: 'embedding',
      config: { capabilityOverrides: { streaming: true } },
    })
    expect(bad.status).toBe(400)

    const created = await authPost(ctx, '/api/model-groups/instances', {
      providerId,
      name: uniqueName('emb'),
      actualModelName: 'text-embedding',
      modelType: 'embedding',
      config: { capabilityOverrides: { contextWindow: 8192 } },
    })
    expect(created.status).toBe(201)

    // 把已有覆盖的实例改成不支持该能力的类型 → 400（用合并后的值校验）
    const text = await parseJson<{ id: string }>(
      await authPost(ctx, '/api/model-groups/instances', {
        providerId,
        name: uniqueName('chat'),
        actualModelName: 'chat',
        config: { capabilityOverrides: { vision: true } },
      }),
    )
    const retype = await authPut(ctx, `/api/model-groups/instances/${text.body.data.id}`, {
      modelType: 'embedding',
    })
    expect(retype.status).toBe(400)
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

    // 稀疏：新建模型组不写任何默认能力（= 不覆盖供应商层）
    expect(body.data.capabilities).toEqual({})

    expect(Array.isArray(body.data.supportedProtocols)).toBe(true)
    expect(body.data.supportedProtocols).toContain('openai')

    expect(typeof body.data.enabled).toBe('boolean')
    expect(body.data.enabled).toBe(true)
    expect(isIsoString(body.data.createdAt)).toBe(true)
    expect(isIsoString(body.data.updatedAt)).toBe(true)
  })

  it('stores sparse capabilities on create without inventing defaults', async () => {
    const res = await authPost(ctx, '/api/model-groups', {
      name: uniqueName('SparseCaps'),
      capabilities: { streaming: false },
    })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(201)
    expect(body.data.capabilities).toEqual({ streaming: false })
  })

  it('stores sparse capabilities on update', async () => {
    const created = await authPost(ctx, '/api/model-groups', { name: uniqueName('UpdCaps') })
    const { body: createdBody } = await parseJson<ModelGroup>(created)
    const id = createdBody.data.id

    const res = await authPut(ctx, `/api/model-groups/${id}`, {
      capabilities: { vision: true, contextWindow: 128000 },
    })
    const { status, body } = await parseJson<ModelGroup>(res)
    expect(status).toBe(200)
    expect(body.data.capabilities).toEqual({ vision: true, contextWindow: 128000 })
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

  it('GET /api/model-groups/:id nonexistent returns 404', async () => {
    const res = await authGet(ctx, '/api/model-groups/00000000-0000-0000-0000-000000000000')
    const { status, body } = await parseJson<unknown>(res)
    expect(status).toBe(404)
    expect(body.success).toBe(false)
  })
})
