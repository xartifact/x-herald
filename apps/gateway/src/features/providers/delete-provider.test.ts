import { afterAll, beforeAll, describe, expect, it } from 'bun:test'
import {
  eq,
  MIGRATIONS_FOLDER,
  modelGroupMemberships,
  modelGroups,
  modelInstances,
  providers,
  sql,
} from '@xartifact/x-herald-db'
import { getDatabase } from '../../db/client'
import { modelGroupRouter } from '../../gateway/services/model-group-router'
import { createTestEngine, destroyTestEngine } from '../../test/setup'
import { createGroup, createInstance, listInstances, updateInstance } from '../model-groups/service'
import { createProvider, deleteProvider, getProvider, syncModels } from './service'

async function fixture() {
  const { id } = await createProvider({
    name: crypto.randomUUID(),
    enabled: true,
    protocols: { openai: { enabled: true, baseUrl: 'https://example.test' } },
  })
  const group = await createGroup({ name: crypto.randomUUID() })
  const input = { name: 'model', actualModelName: 'model', providerId: id, groupIds: [group.id] }
  const result = await createInstance(input)
  if (!result.data) throw new Error(result.error)
  return { id, input, instance: result.data }
}

async function memberships(instanceId: string) {
  return getDatabase()
    .select()
    .from(modelGroupMemberships)
    .where(eq(modelGroupMemberships.instanceId, instanceId))
}

async function readInstance(id: string) {
  const [row] = await getDatabase().select().from(modelInstances).where(eq(modelInstances.id, id))
  return row
}

describe('provider deletion', () => {
  beforeAll(async () => {
    await createTestEngine()
  })
  afterAll(destroyTestEngine)

  it('retires all instances across groups and preserves another provider in the same group', async () => {
    const a = await fixture()
    const b = await fixture()
    const shared = await createInstance({
      ...a.input,
      name: 'shared',
      groupIds: [a.input.groupIds[0], b.input.groupIds[0]],
    })
    if (!shared.data) throw new Error(shared.error)
    const before = await memberships(b.instance.id)
    expect(await deleteProvider(a.id)).toBe(true)
    const visible = await listInstances()
    for (const instance of [a.instance, shared.data]) {
      expect(visible.some((row) => row.id === instance.id)).toBe(false)
      expect((await readInstance(instance.id)).deletedAt).toBeInstanceOf(Date)
      expect(await memberships(instance.id)).toHaveLength(0)
    }
    expect(visible.find((row) => row.id === b.instance.id)?.groupIds).toEqual(b.input.groupIds)
    expect(await memberships(b.instance.id)).toEqual(before)
    expect(await deleteProvider(a.id)).toBe(false)
    expect(await createInstance(a.input)).toEqual({ error: 'Provider not found' })
    expect(await updateInstance(b.instance.id, { providerId: a.id })).toBeNull()
    expect(await syncModels(a.id, { models: [{ id: 'new', name: 'new' }] })).toEqual({
      ok: false,
      code: 'NOT_FOUND',
    })
  })

  it('syncModels rejects a soft-deleted target group', async () => {
    const a = await fixture()
    const group = await createGroup({ name: crypto.randomUUID() })
    await getDatabase()
      .update(modelGroups)
      .set({ deletedAt: new Date() })
      .where(eq(modelGroups.id, group.id))
    expect(
      await syncModels(a.id, { models: [{ id: 'm-dead', name: 'm-dead' }], groupIds: [group.id] }),
    ).toEqual({ ok: false, code: 'GROUP_NOT_FOUND' })
  })

  it('hides historical leftovers before migration and cleans them idempotently', async () => {
    const a = await fixture()
    const b = await fixture()
    const db = getDatabase()
    await db.update(providers).set({ enabled: false }).where(eq(providers.id, b.id))
    await db.update(providers).set({ deletedAt: new Date() }).where(eq(providers.id, a.id))
    expect((await listInstances()).some((row) => row.id === a.instance.id)).toBe(false)
    const detail = await modelGroupRouter.getModelGroupDetail(a.input.groupIds[0])
    expect(detail?.instances).toEqual([])
    const migration = await Bun.file(
      `${MIGRATIONS_FOLDER}/0061_cleanup_deleted_provider_instances.sql`,
    ).text()
    for (let i = 0; i < 2; i++) {
      for (const statement of migration.split('--> statement-breakpoint'))
        await db.execute(sql.raw(statement))
    }
    expect((await readInstance(a.instance.id)).deletedAt).toBeInstanceOf(Date)
    expect(await memberships(a.instance.id)).toHaveLength(0)
    expect((await readInstance(b.instance.id)).deletedAt).toBeNull()
    expect(await memberships(b.instance.id)).toHaveLength(1)
    const disabled = await modelGroupRouter.getModelGroupDetail(b.input.groupIds[0])
    expect(disabled?.instances.map(({ instance }) => instance.id)).toEqual([b.instance.id])
  })

  it('rolls back provider and instance changes if membership cleanup fails', async () => {
    const a = await fixture()
    const db = getDatabase()
    const failing = Object.create(db) as typeof db
    failing.transaction = (run) =>
      db.transaction(async (tx) => {
        tx.delete = () => {
          throw new Error('membership cleanup failed')
        }
        return run(tx)
      })
    await expect(deleteProvider(a.id, failing)).rejects.toThrow('membership cleanup failed')
    expect((await getProvider(a.id))?.deletedAt).toBeNull()
    expect((await readInstance(a.instance.id)).deletedAt).toBeNull()
    expect(await memberships(a.instance.id)).toHaveLength(1)
  })
})
