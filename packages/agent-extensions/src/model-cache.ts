/**
 * omp model-catalogue cache invalidation.
 *
 * omp caches a provider's live model list in `model_cache` (SQLite, keyed by
 * provider_id + materialization policy, default 24 h TTL) and reuses it across
 * restarts. Because the gateway derives the workspace from the API key, a stale
 * row would keep showing the *previous* workspace's models after a key switch —
 * exactly the cross-project leak this feature exists to prevent.
 *
 * So every switch drops the rows for our provider. Failure to do so is never
 * fatal: the switch itself already re-registers the provider; a stale cache is
 * a cosmetic regression, not a broken session.
 */

import { existsSync } from 'node:fs'
import { join } from 'node:path'

import type { Database as BunDatabase } from 'bun:sqlite'

/** Tables omp keeps the catalogue in; `composed_catalog` is a derived single slot. */
const TABLES = [
  'model_cache',
  'model_cache_refresh',
  'model_cache_freshness',
  'composed_catalog',
] as const

export interface InvalidateResult {
  cleared: boolean
  /** Why it was skipped, when it was. */
  reason?: string
}

function cacheDbPath(configDir: string): string {
  return join(configDir, 'models.db')
}

/**
 * Delete this provider's cached catalogue. No-op (with a reason) when the
 * runtime is not Bun, the db is absent, or `bun:sqlite` is unavailable — the
 * extension also runs under Node-hosted pi/prime, where that module does not
 * exist and pi keeps no such cache.
 */
export async function invalidateModelCache(
  configDir: string,
  providerId: string,
): Promise<InvalidateResult> {
  if (typeof process.versions.bun === 'undefined') {
    return { cleared: false, reason: 'not a bun runtime' }
  }
  const dbPath = cacheDbPath(configDir)
  if (!existsSync(dbPath)) return { cleared: false, reason: 'no models.db' }

  // Type-only: erased at build time, so Node never resolves `bun:sqlite`.
  let openDatabase: typeof BunDatabase
  try {
    // Static import cannot be used: the extension also runs under Node-hosted
    // pi/prime, where this module does not resolve and a value import would
    // take the whole extension down at load time.
    ;({ Database: openDatabase } = await import('bun:sqlite'))
  } catch {
    return { cleared: false, reason: 'bun:sqlite unavailable' }
  }

  let db: BunDatabase
  try {
    db = new openDatabase(dbPath)
  } catch {
    return { cleared: false, reason: 'cannot open models.db' }
  }

  try {
    // Probe before the per-table deletes: their catch swallows "no such table",
    // which would also hide "file is not a database" and report false success.
    db.query('SELECT count(*) FROM sqlite_master').all()
    for (const table of TABLES) {
      try {
        // composed_catalog has no provider column; clearing the slot is safe
        // (it is recomputed from the remaining inputs).
        if (table === 'composed_catalog') db.query(`DELETE FROM ${table}`).run()
        else db.query(`DELETE FROM ${table} WHERE provider_id = ?`).run(providerId)
      } catch {
        // Table missing on an older omp build — skip it, keep the rest.
      }
    }
    return { cleared: true }
  } catch {
    return { cleared: false, reason: 'sqlite error' }
  } finally {
    db.close()
  }
}
