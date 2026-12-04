import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import {
  activeProfile,
  addProfile,
  loadKeyStore,
  maskKey,
  removeProfile,
  saveKeyStore,
  setActiveProfile,
  storePath,
  KEYS_FILENAME,
  type KeyStore,
} from './credentials'

let dir: string

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'x-herald-keys-'))
})

afterEach(async () => {
  await rm(dir, { recursive: true, force: true })
})

describe('storePath', () => {
  it('places the store inside the runtime config dir', () => {
    expect(storePath('/home/u/.omp/agent')).toBe(join('/home/u/.omp/agent', KEYS_FILENAME))
  })
})

describe('loadKeyStore', () => {
  it('returns an empty store for a missing file', () => {
    expect(loadKeyStore(dir)).toEqual({ version: 1, profiles: {} })
  })

  it('returns an empty store for malformed JSON', async () => {
    await writeFile(storePath(dir), '{ nope')
    expect(loadKeyStore(dir)).toEqual({ version: 1, profiles: {} })
  })

  it('keeps only well-formed profiles and drops a dangling active pointer', async () => {
    await writeFile(
      storePath(dir),
      JSON.stringify({
        version: 1,
        active: 'gone',
        profiles: {
          good: { apiKey: 'xg-good', createdAt: '2026-01-01T00:00:00.000Z' },
          noKey: { createdAt: '2026-01-01T00:00:00.000Z' },
          notAnObject: 42,
        },
      }),
    )
    const store = loadKeyStore(dir)
    expect(Object.keys(store.profiles)).toEqual(['good'])
    expect(store.profiles.good?.apiKey).toBe('xg-good')
    expect(store.active).toBeUndefined()
  })

  it('keeps a valid active pointer', async () => {
    await writeFile(
      storePath(dir),
      JSON.stringify({
        version: 1,
        active: 'a',
        profiles: { a: { apiKey: 'xg-a', createdAt: '2026-01-01T00:00:00.000Z' } },
      }),
    )
    expect(activeProfile(loadKeyStore(dir))?.name).toBe('a')
  })
})

describe('saveKeyStore', () => {
  it('writes the store owner-only', async () => {
    saveKeyStore(dir, addProfile({ version: 1, profiles: {} }, 'p', 'xg-secret'))
    const mode = (await stat(storePath(dir))).mode & 0o777
    expect(mode).toBe(0o600)
    const raw = JSON.parse(await readFile(storePath(dir), 'utf8')) as KeyStore
    expect(raw.profiles.p?.apiKey).toBe('xg-secret')
  })
})

describe('addProfile', () => {
  it('trims name and key, records note and baseUrl', () => {
    const store = addProfile(
      { version: 1, profiles: {} },
      '  xaio2  ',
      '  xg-key  ',
      { note: ' project B ', baseUrl: ' http://gw:5005/api/v1 ' },
      () => new Date('2026-12-04T00:00:00.000Z'),
    )
    expect(store.profiles.xaio2).toEqual({
      apiKey: 'xg-key',
      createdAt: '2026-12-04T00:00:00.000Z',
      note: 'project B',
      baseUrl: 'http://gw:5005/api/v1',
    })
  })

  it('replaces an existing profile of the same name', () => {
    const first = addProfile({ version: 1, profiles: {} }, 'p', 'xg-old')
    const second = addProfile(first, 'p', 'xg-new')
    expect(second.profiles.p?.apiKey).toBe('xg-new')
  })

  it('rejects an empty name or key', () => {
    expect(() => addProfile({ version: 1, profiles: {} }, '  ', 'xg-k')).toThrow('name')
    expect(() => addProfile({ version: 1, profiles: {} }, 'p', '   ')).toThrow('api key')
  })
})

describe('removeProfile', () => {
  it('removes the profile and clears active when it pointed there', () => {
    const store = setActiveProfile(addProfile({ version: 1, profiles: {} }, 'p', 'xg'), 'p')
    expect(removeProfile(store, 'p')).toEqual({ version: 1, profiles: {} })
  })

  it('keeps a different active profile', () => {
    let store = addProfile({ version: 1, profiles: {} }, 'a', 'xg-a')
    store = addProfile(store, 'b', 'xg-b')
    store = setActiveProfile(store, 'a')
    const next = removeProfile(store, 'b')
    expect(next.active).toBe('a')
  })

  it('rejects an unknown name', () => {
    expect(() => removeProfile({ version: 1, profiles: {} }, 'nope')).toThrow('unknown profile')
  })
})

describe('setActiveProfile', () => {
  it('rejects an unknown name', () => {
    expect(() => setActiveProfile({ version: 1, profiles: {} }, 'nope')).toThrow('unknown profile')
  })
})

describe('maskKey', () => {
  it('never leaks the middle of a long key', () => {
    const masked = maskKey('xg_0123456789abcdef')
    expect(masked).toBe('xg_012…cdef')
    expect(masked).not.toContain('3456789')
  })

  it('hides short keys entirely and labels a missing one', () => {
    expect(maskKey('short')).toBe('•••••')
    expect(maskKey(undefined)).toBe('(none)')
  })
})
