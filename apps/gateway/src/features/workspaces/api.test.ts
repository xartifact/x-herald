import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import { DEFAULT_WORKSPACE_ID } from './context'
import {
  parseJson,
  setupCrudTest,
  teardownCrudTest,
  type CrudTestContext,
} from '../../test/crud-helper'
import { authenticatedRequest } from '../../test/hono-helper'

let ctx: CrudTestContext

describe('workspaces API', () => {
  beforeAll(async () => {
    ctx = await setupCrudTest()
  })

  afterAll(async () => {
    await teardownCrudTest()
  })

  it('lists the seeded default workspace', async () => {
    const res = await authenticatedRequest(ctx.app, 'GET', '/api/workspaces', ctx.token)
    const { status, body } = await parseJson<Array<{ id: string; isDefault: boolean }>>(res)

    expect(status).toBe(200)
    expect(
      body.data.some((workspace) => workspace.id === DEFAULT_WORKSPACE_ID && workspace.isDefault),
    ).toBe(true)
  })

  it('identifies the effective workspace and respects explicit pagination', async () => {
    const detail = await authenticatedRequest(
      ctx.app,
      'GET',
      '/api/workspaces/' + DEFAULT_WORKSPACE_ID,
      ctx.token,
    )
    expect(await detail.json()).toMatchObject({ data: { id: DEFAULT_WORKSPACE_ID } })
    const missing = await authenticatedRequest(
      ctx.app,
      'GET',
      '/api/workspaces/' + crypto.randomUUID(),
      ctx.token,
    )
    expect(missing.status).toBe(404)
    const groups = await authenticatedRequest(
      ctx.app,
      'GET',
      '/api/model-groups?pageSize=1',
      ctx.token,
    )
    expect(groups.headers.get('x-workspace-id')).toBe(DEFAULT_WORKSPACE_ID)
    expect(await groups.json()).toMatchObject({
      workspaceId: DEFAULT_WORKSPACE_ID,
      pagination: { pageSize: 1 },
    })
  })
  it('creates, renames, and deletes an empty workspace', async () => {
    const createdResponse = await authenticatedRequest(
      ctx.app,
      'POST',
      '/api/workspaces',
      ctx.token,
      {
        body: { name: `Workspace ${crypto.randomUUID()}` },
      },
    )
    const created = await parseJson<{ id: string; name: string }>(createdResponse)
    expect(created.status).toBe(201)

    const renamedResponse = await authenticatedRequest(
      ctx.app,
      'PUT',
      `/api/workspaces/${created.body.data.id}`,
      ctx.token,
      { body: { name: 'Renamed workspace' } },
    )
    const renamed = await parseJson<{ id: string; name: string }>(renamedResponse)
    expect(renamed.status).toBe(200)
    expect(renamed.body.data.name).toBe('Renamed workspace')

    const deletedResponse = await authenticatedRequest(
      ctx.app,
      'DELETE',
      `/api/workspaces/${created.body.data.id}`,
      ctx.token,
    )
    expect(deletedResponse.status).toBe(200)
  })

  it('rejects deleting the default workspace', async () => {
    const res = await authenticatedRequest(
      ctx.app,
      'DELETE',
      `/api/workspaces/${DEFAULT_WORKSPACE_ID}`,
      ctx.token,
    )
    expect(res.status).toBe(400)
  })

  it('deletes a workspace with scoped resources and reports what it removed', async () => {
    const workspaceResponse = await authenticatedRequest(
      ctx.app,
      'POST',
      '/api/workspaces',
      ctx.token,
      {
        body: { name: `Non-empty workspace ${crypto.randomUUID()}` },
      },
    )
    const workspace = await parseJson<{ id: string }>(workspaceResponse)
    const workspaceId = workspace.body.data.id
    const accessModelResponse = await authenticatedRequest(
      ctx.app,
      'POST',
      '/api/access-models',
      ctx.token,
      {
        headers: { 'X-Workspace-Id': workspaceId },
        body: { name: `workspace-model-${crypto.randomUUID()}` },
      },
    )
    expect(accessModelResponse.status).toBe(201)

    const deleteResponse = await authenticatedRequest(
      ctx.app,
      'DELETE',
      `/api/workspaces/${workspaceId}`,
      ctx.token,
    )
    expect(deleteResponse.status).toBe(200)
    const deleted = await parseJson<{ accessModels: number }>(deleteResponse)
    expect(deleted.body.data.accessModels).toBe(1)

    // 空间已消失：后续请求该 scope 直接 404。
    const afterDelete = await authenticatedRequest(ctx.app, 'GET', '/api/workspaces', ctx.token)
    const rows = await parseJson<Array<{ id: string }>>(afterDelete)
    expect(rows.body.data.some((w) => w.id === workspaceId)).toBe(false)
  })

  it('rejects a missing or malformed workspace scope on workspace-scoped APIs', async () => {
    const res = await authenticatedRequest(ctx.app, 'GET', '/api/access-models', ctx.token, {
      headers: { 'X-Workspace-Id': 'not-a-uuid' },
    })
    const { status, body } = await parseJson(res)

    expect(status).toBe(404)
    expect(body.code).toBe('WORKSPACE_NOT_FOUND')
  })
})
