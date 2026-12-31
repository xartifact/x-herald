import { Hono } from 'hono'

import { rootLogger } from '../../lib'
import { modelGroupRouter } from '../../gateway/services/model-group-router'
import { testInstanceChat } from './instance-chat'
import { getWorkspaceId } from '../workspaces/context'

import {
  addInstancesToGroup,
  assignInstance,
  createGroup,
  createInstance,
  deleteGroup,
  deleteInstance,
  listGroups,
  listInstances,
  removeInstanceFromGroup,
  reorderGroupInstances,
  setInstanceGroupsById,
  testInstanceConnectivity,
  toggleGroup,
  toggleInstance,
  updateGroup,
  updateInstance,
} from './service'

const logger = rootLogger.child({ module: 'model-groups' })

const modelGroupRoutes = new Hono()
modelGroupRoutes.post('/instances/:id/chat/completions', testInstanceChat)

modelGroupRoutes.get('/', async (c) => {
  const workspaceId = getWorkspaceId(c)
  const groups = await listGroups(undefined, workspaceId)
  if (c.req.query('pageSize') === undefined && c.req.query('page') === undefined)
    return c.json({ success: true, workspaceId, data: groups })
  const page = Math.max(1, parseInt(c.req.query('page') ?? '1') || 1)
  const pageSize = Math.min(200, Math.max(1, parseInt(c.req.query('pageSize') ?? '50') || 50))
  return c.json({
    success: true,
    workspaceId,
    data: groups.slice((page - 1) * pageSize, page * pageSize),
    pagination: {
      page,
      pageSize,
      total: groups.length,
      totalPages: Math.ceil(groups.length / pageSize),
    },
  })
})

modelGroupRoutes.get('/instances', async (c) => {
  try {
    return c.json({ success: true, data: await listInstances(undefined, getWorkspaceId(c)) })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to list model instances')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.get('/:id', async (c) => {
  const detail = await modelGroupRouter.getModelGroupDetail(c.req.param('id'), getWorkspaceId(c))
  if (!detail) return c.json({ success: false, error: 'Model group not found' }, 404)
  return c.json({ success: true, data: detail })
})

modelGroupRoutes.post('/', async (c) => {
  try {
    const data = await c.req.json()
    const result = await createGroup(data, undefined, getWorkspaceId(c))
    if ('error' in result) return c.json({ success: false, error: result.error }, 400)
    return c.json({ success: true, data: 'data' in result ? result.data : result }, 201)
  } catch (error) {
    logger.warn({ err: error }, 'Failed to create model group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.put('/:id', async (c) => {
  try {
    const result = await updateGroup(
      c.req.param('id'),
      await c.req.json(),
      undefined,
      getWorkspaceId(c),
    )
    if (!result) return c.json({ success: false, error: 'Model group not found' }, 404)
    if ('error' in result) return c.json({ success: false, error: result.error }, 400)
    return c.json({ success: true, data: 'data' in result ? result.data : result })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to update model group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.delete('/:id', async (c) => {
  try {
    const deleted = await deleteGroup(c.req.param('id'), undefined, getWorkspaceId(c))
    if (!deleted) return c.json({ success: false, error: 'Model group not found' }, 404)
    return c.json({ success: true, data: deleted })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to delete model group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.patch('/:id/toggle', async (c) => {
  try {
    const updated = await toggleGroup(c.req.param('id'), undefined, getWorkspaceId(c))
    if (!updated) return c.json({ success: false, error: 'Model group not found' }, 404)
    return c.json({ success: true, data: updated })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to toggle model group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.put('/groups/:groupId/instances/reorder', async (c) => {
  try {
    const { instanceIds } = await c.req.json<{ instanceIds: string[] }>()
    await reorderGroupInstances(c.req.param('groupId'), instanceIds, undefined, getWorkspaceId(c))
    return c.json({ success: true })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to reorder model instances')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

// 将已有实例批量挂载到模型组（不创建新实例）
modelGroupRoutes.post('/groups/:groupId/instances', async (c) => {
  try {
    const { instanceIds } = await c.req.json<{ instanceIds: string[] }>()
    if (!Array.isArray(instanceIds) || instanceIds.length === 0) {
      return c.json({ success: false, error: 'instanceIds is required' }, 400)
    }
    const result = await addInstancesToGroup(
      c.req.param('groupId'),
      instanceIds,
      undefined,
      getWorkspaceId(c),
    )
    if ('error' in result) {
      return c.json(
        {
          success: false,
          error:
            result.error === 'GROUP_NOT_FOUND'
              ? 'Model group not found'
              : `Instances not found: ${(result.missingInstanceNames ?? []).join(', ')}`,
        },
        404,
      )
    }
    return c.json({ success: true, data: result.data })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to attach instances to group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

// 将实例从模型组解绑（不删除实例本身）
modelGroupRoutes.delete('/groups/:groupId/instances/:instanceId', async (c) => {
  try {
    const result = await removeInstanceFromGroup(
      c.req.param('groupId'),
      c.req.param('instanceId'),
      undefined,
      getWorkspaceId(c),
    )
    return c.json({ success: true, data: result })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to detach instance from group')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.post('/instances', async (c) => {
  try {
    const result = await createInstance(await c.req.json(), undefined, getWorkspaceId(c))
    if ('error' in result) {
      const status = 'status' in result ? result.status : 404
      return c.json({ success: false, error: result.error }, status)
    }
    return c.json({ success: true, data: result.data }, 201)
  } catch (error) {
    logger.warn({ err: error }, 'Failed to create model instance')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.put('/instances/:id', async (c) => {
  try {
    const updated = await updateInstance(
      c.req.param('id'),
      await c.req.json(),
      undefined,
      getWorkspaceId(c),
    )
    if (!updated) return c.json({ success: false, error: 'Model instance not found' }, 404)
    if ('error' in updated) {
      return c.json(
        { success: false, error: updated.error },
        updated.error === 'Provider not found' ? 404 : 400,
      )
    }
    return c.json({ success: true, data: updated })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to update model instance')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.put('/instances/:id/groups', async (c) => {
  try {
    const { groupIds } = await c.req.json<{ groupIds: string[] }>()
    const result = await setInstanceGroupsById(
      c.req.param('id'),
      groupIds,
      undefined,
      getWorkspaceId(c),
    )
    if (!result) return c.json({ success: false, error: 'Model instance not found' }, 404)
    if ('error' in result) return c.json({ success: false, error: result.error }, 404)
    return c.json({ success: true, data: result.data })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to set instance groups')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.delete('/instances/:id', async (c) => {
  try {
    const deleted = await deleteInstance(c.req.param('id'))
    if (!deleted) return c.json({ success: false, error: 'Model instance not found' }, 404)
    return c.json({ success: true, data: deleted })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to delete model instance')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.post('/instances/:id/test', async (c) => {
  try {
    const result = await testInstanceConnectivity(c.req.param('id'))
    return c.json({ success: true, data: result })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to test model instance connectivity')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.patch('/instances/:id/assign', async (c) => {
  try {
    const { groupId } = await c.req.json<{ groupId: string | null }>()
    const result = await assignInstance(c.req.param('id'), groupId, undefined, getWorkspaceId(c))
    if ('error' in result) return c.json({ success: false, error: result.error }, 404)
    return c.json({ success: true, data: result.data })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to assign model instance')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

modelGroupRoutes.patch('/instances/:id/toggle', async (c) => {
  try {
    const updated = await toggleInstance(c.req.param('id'), undefined, getWorkspaceId(c))
    if (!updated) return c.json({ success: false, error: 'Model instance not found' }, 404)
    return c.json({ success: true, data: updated })
  } catch (error) {
    logger.warn({ err: error }, 'Failed to toggle model instance')
    return c.json(
      { success: false, error: error instanceof Error ? error.message : 'Unknown error' },
      500,
    )
  }
})

export default modelGroupRoutes
