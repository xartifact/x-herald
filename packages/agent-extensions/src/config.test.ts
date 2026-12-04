import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { UnknownProfileError, resolveEnvRef, resolveProviderConfig } from './config'
import { addProfile, saveKeyStore, setActiveProfile, type KeyStore } from './credentials'
import { DEFAULT_BASE_URL, PROVIDER_ID } from './types'

const ENV_KEYS = [
  'X_HERALD_CONFIG_DIR',
  'X_HERALD_BASE_URL',
  'X_HERALD_API_KEY',
  'X_HERALD_PROFILE',
] as const

let dir: string
let prev: Partial<Record<(typeof ENV_KEYS)[number], string | undefined>>

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'x-herald-config-'))
  prev = {}
  for (const key of ENV_KEYS) {
    prev[key] = process.env[key]
    delete process.env[key]
  }
})

afterEach(async () => {
  for (const key of ENV_KEYS) {
    const value = prev[key]
    if (value === undefined) delete process.env[key]
    else process.env[key] = value
  }
  await rm(dir, { recursive: true, force: true })
})

describe('resolveEnvRef', () => {
  it('returns undefined for empty input', () => {
    expect(resolveEnvRef(undefined)).toBeUndefined()
  })

  it('returns literal values unchanged', () => {
    expect(resolveEnvRef('sk-literal')).toBe('sk-literal')
  })

  it('resolves $ENV_VAR and ${ENV_VAR} references', () => {
    process.env.X_HERALD_TEST_KEY = 'sk-resolved'
    try {
      expect(resolveEnvRef('$X_HERALD_TEST_KEY')).toBe('sk-resolved')
      expect(resolveEnvRef('${X_HERALD_TEST_KEY}')).toBe('sk-resolved')
    } finally {
      delete process.env.X_HERALD_TEST_KEY
    }
  })

  it('resolves to undefined when the referenced var is unset', () => {
    expect(resolveEnvRef('$X_HERALD_UNSET_VAR')).toBeUndefined()
  })
})

describe('resolveProviderConfig', () => {
  it('defaults baseUrl and api when nothing is configured', async () => {
    process.env.X_HERALD_CONFIG_DIR = dir
    const cfg = await resolveProviderConfig()
    expect(cfg.runtime).toBe('pi')
    expect(cfg.baseUrl).toBe(DEFAULT_BASE_URL)
    expect(cfg.api).toBe('openai-completions')
    expect(cfg.apiKey).toBeUndefined()
  })

  it('reads baseUrl/apiKey from models.json (pi)', async () => {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({
        providers: { [PROVIDER_ID]: { baseUrl: 'http://gw:9000/api/v1', apiKey: 'sk-json' } },
      }),
    )
    process.env.X_HERALD_CONFIG_DIR = dir
    const cfg = await resolveProviderConfig()
    expect(cfg.baseUrl).toBe('http://gw:9000/api/v1')
    expect(cfg.apiKey).toBe('sk-json')
  })

  it('resolves $ENV_VAR references inside models.json values', async () => {
    process.env.X_HERALD_JSON_KEY = 'sk-from-env'
    try {
      await writeFile(
        join(dir, 'models.json'),
        JSON.stringify({ providers: { [PROVIDER_ID]: { apiKey: '${X_HERALD_JSON_KEY}' } } }),
      )
      process.env.X_HERALD_CONFIG_DIR = dir
      expect((await resolveProviderConfig()).apiKey).toBe('sk-from-env')
    } finally {
      delete process.env.X_HERALD_JSON_KEY
    }
  })

  it('reads models.yml (omp) and detects the omp runtime', async () => {
    const ompDir = join(dir, '.omp')
    await mkdir(ompDir)
    await writeFile(
      join(ompDir, 'models.yml'),
      `providers:\n  ${PROVIDER_ID}:\n    baseUrl: http://omp-gw/api/v1\n    apiKey: sk-yml\n`,
    )
    process.env.X_HERALD_CONFIG_DIR = ompDir
    const cfg = await resolveProviderConfig()
    expect(cfg.runtime).toBe('omp')
    expect(cfg.baseUrl).toBe('http://omp-gw/api/v1')
    expect(cfg.apiKey).toBe('sk-yml')
  })

  it('prefers models.json apiKey over auth.json key over env var', async () => {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { apiKey: 'sk-models' } } }),
    )
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ [PROVIDER_ID]: { key: 'sk-auth' } }))
    process.env.X_HERALD_API_KEY = 'sk-env'
    process.env.X_HERALD_CONFIG_DIR = dir
    expect((await resolveProviderConfig()).apiKey).toBe('sk-models')
  })

  it('falls back to the auth.json key when models.json has no apiKey', async () => {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { baseUrl: 'http://x/api/v1' } } }),
    )
    await writeFile(join(dir, 'auth.json'), JSON.stringify({ [PROVIDER_ID]: { key: 'sk-auth' } }))
    process.env.X_HERALD_CONFIG_DIR = dir
    expect((await resolveProviderConfig()).apiKey).toBe('sk-auth')
  })

  it('falls back to $X_HERALD_API_KEY when no file provides a key', async () => {
    process.env.X_HERALD_API_KEY = 'sk-env'
    process.env.X_HERALD_CONFIG_DIR = dir
    expect((await resolveProviderConfig()).apiKey).toBe('sk-env')
  })

  it('env baseUrl overrides the default but not models.json', async () => {
    process.env.X_HERALD_BASE_URL = 'http://env-gw/api/v1'
    process.env.X_HERALD_CONFIG_DIR = dir
    expect((await resolveProviderConfig()).baseUrl).toBe('http://env-gw/api/v1')

    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { baseUrl: 'http://file-gw/api/v1' } } }),
    )
    expect((await resolveProviderConfig()).baseUrl).toBe('http://file-gw/api/v1')
  })

  it('swallows malformed files and falls back to defaults', async () => {
    await writeFile(join(dir, 'models.json'), '{ not json')
    await writeFile(join(dir, 'auth.json'), 'nope')
    process.env.X_HERALD_CONFIG_DIR = dir
    const cfg = await resolveProviderConfig()
    expect(cfg.baseUrl).toBe(DEFAULT_BASE_URL)
    expect(cfg.apiKey).toBeUndefined()
  })
})

describe('resolveProviderConfig — key profiles', () => {
  const seed = (store: KeyStore): void => {
    saveKeyStore(dir, store)
    process.env.X_HERALD_CONFIG_DIR = dir
  }

  it('exposes the runtime config dir for key commands', async () => {
    process.env.X_HERALD_CONFIG_DIR = dir
    expect((await resolveProviderConfig()).configDir).toBe(dir)
  })

  it('uses the models file key when no profile exists', async () => {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { apiKey: 'xg-models' } } }),
    )
    process.env.X_HERALD_CONFIG_DIR = dir
    const cfg = await resolveProviderConfig()
    expect(cfg.apiKey).toBe('xg-models')
    expect(cfg.keySource).toBe('models')
  })

  it('lets the active profile outrank an inlined models key', async () => {
    // The real blocker this feature removes: omp users inline apiKey in
    // models.yml, which used to make any switch a silent no-op.
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { apiKey: 'xg-inlined' } } }),
    )
    seed(
      setActiveProfile(addProfile({ version: 1, profiles: {} }, 'proj-b', 'xg-proj-b'), 'proj-b'),
    )

    const cfg = await resolveProviderConfig()
    expect(cfg.apiKey).toBe('xg-proj-b')
    expect(cfg.profile).toBe('proj-b')
    expect(cfg.keySource).toBe('profile')
  })

  it('honours $X_HERALD_PROFILE over the active pointer', async () => {
    let store = addProfile({ version: 1, profiles: {} }, 'a', 'xg-a')
    store = addProfile(store, 'b', 'xg-b')
    seed(setActiveProfile(store, 'a'))
    process.env.X_HERALD_PROFILE = 'b'

    const cfg = await resolveProviderConfig()
    expect(cfg.apiKey).toBe('xg-b')
    expect(cfg.profile).toBe('b')
  })

  it('throws for an unknown $X_HERALD_PROFILE instead of silently using another key', async () => {
    seed(addProfile({ version: 1, profiles: {} }, 'a', 'xg-a'))
    process.env.X_HERALD_PROFILE = 'missing'
    await expect(resolveProviderConfig()).rejects.toBeInstanceOf(UnknownProfileError)
  })

  it('lets a profile override baseUrl', async () => {
    await writeFile(
      join(dir, 'models.json'),
      JSON.stringify({ providers: { [PROVIDER_ID]: { baseUrl: 'http://file-gw/api/v1' } } }),
    )
    seed(
      setActiveProfile(
        addProfile({ version: 1, profiles: {} }, 'p', 'xg-p', { baseUrl: 'http://prof-gw/api/v1' }),
        'p',
      ),
    )
    expect((await resolveProviderConfig()).baseUrl).toBe('http://prof-gw/api/v1')
  })

  it('falls back to env and auth.json when no profile is active', async () => {
    seed(addProfile({ version: 1, profiles: {} }, 'p', 'xg-p'))
    process.env.X_HERALD_API_KEY = 'xg-env'
    const cfg = await resolveProviderConfig()
    expect(cfg.apiKey).toBe('xg-env')
    expect(cfg.keySource).toBe('env')
    expect(cfg.profile).toBeUndefined()
  })
})
