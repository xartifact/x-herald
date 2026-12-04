import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { Database } from 'bun:sqlite'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { invalidateModelCache } from './model-cache'

let dir: string

/** Minimal shape of omp's catalogue tables, enough for the delete statements. */
function seedDb(path: string, providerId: string): void {
  const db = new Database(path)
  try {
    db.run(
      'CREATE TABLE model_cache (provider_id TEXT NOT NULL, payload TEXT NOT NULL, ' +
        'PRIMARY KEY (provider_id))',
    )
    db.run('CREATE TABLE model_cache_refresh (provider_id TEXT PRIMARY KEY)')
    db.run('CREATE TABLE model_cache_freshness (provider_id TEXT NOT NULL)')
    db.run('CREATE TABLE composed_catalog (slot INTEGER PRIMARY KEY, payload TEXT)')
    db.run('INSERT INTO model_cache VALUES (?, ?)', [providerId, '[]'])
    db.run('INSERT INTO model_cache VALUES (?, ?)', ['other-provider', '[]'])
    db.run('INSERT INTO model_cache_refresh VALUES (?)', [providerId])
    db.run('INSERT INTO model_cache_freshness VALUES (?)', [providerId])
    db.run('INSERT INTO composed_catalog VALUES (1, ?)', ['stale'])
  } finally {
    db.close()
  }
}

function rows(path: string, sql: string): unknown[] {
  const db = new Database(path)
  try {
    return db.query(sql).all()
  } finally {
    db.close()
  }
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'x-herald-cache-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('invalidateModelCache', () => {
  it('drops only this provider’s catalogue rows', async () => {
    const dbPath = join(dir, 'models.db')
    seedDb(dbPath, 'x-herald')

    const result = await invalidateModelCache(dir, 'x-herald')
    expect(result).toEqual({ cleared: true })

    expect(rows(dbPath, 'SELECT provider_id FROM model_cache')).toEqual([
      { provider_id: 'other-provider' },
    ])
    expect(rows(dbPath, 'SELECT * FROM model_cache_refresh')).toEqual([])
    expect(rows(dbPath, 'SELECT * FROM model_cache_freshness')).toEqual([])
    expect(rows(dbPath, 'SELECT * FROM composed_catalog')).toEqual([])
  })

  it('is a no-op when the database does not exist', async () => {
    const result = await invalidateModelCache(dir, 'x-herald')
    expect(result.cleared).toBe(false)
    expect(result.reason).toBe('no models.db')
  })

  it('survives an older database missing some tables', async () => {
    const dbPath = join(dir, 'models.db')
    const db = new Database(dbPath)
    db.run('CREATE TABLE model_cache (provider_id TEXT NOT NULL)')
    db.run('INSERT INTO model_cache VALUES (?)', ['x-herald'])
    db.close()

    const result = await invalidateModelCache(dir, 'x-herald')
    expect(result).toEqual({ cleared: true })
    expect(rows(dbPath, 'SELECT provider_id FROM model_cache')).toEqual([])
  })

  it('reports a non-sqlite file instead of throwing', async () => {
    await writeFile(join(dir, 'models.db'), 'not a database')
    const result = await invalidateModelCache(dir, 'x-herald')
    expect(result.cleared).toBe(false)
  })
})
