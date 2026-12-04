import { afterEach, beforeEach, describe, expect, it } from 'bun:test'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

import { registerXGateCommand, type CommandDeps } from './commands.ts'
import {
  addProfile,
  loadKeyStore,
  maskKey,
  PROFILE_ENV,
  saveKeyStore,
  setActiveProfile,
} from './credentials.ts'
import type { KeyCommandDeps } from './keys.ts'
import type { GatewayModelEntry } from './types.ts'

// ── harness ──────────────────────────────────────────────────────────────────
// Same injection strategy as commands.test.ts: bun's mock.module leaks across
// files in a worker, so every dependency arrives as a parameter.

let dir: string
let resolves: { apiKey?: string; profile?: string; baseUrl?: string } = {}
let fetchError: Error | null = null
let registered: Array<Record<string, unknown>> = []
let cacheInvalidations: string[] = []

// Mirrors the real precedence: the store's active profile supplies the key
// unless a test pins `resolves` explicitly.
const keyDeps: KeyCommandDeps = {
  resolveProviderConfig: async () => {
    const store = loadKeyStore(dir)
    const active = store.active ? store.profiles[store.active] : undefined
    const apiKey = resolves.apiKey ?? active?.apiKey
    return {
      runtime: 'pi' as const,
      configDir: dir,
      baseUrl: resolves.baseUrl ?? active?.baseUrl ?? 'http://localhost:5005/api/v1',
      apiKey,
      api: 'openai-completions',
      ...(resolves.profile ? { profile: resolves.profile } : {}),
    }
  },
  discoverModels: async () => {
    if (fetchError) throw fetchError
    return [
      {
        id: 'Explorer',
        name: 'Explorer',
        reasoning: false,
        input: ['text'],
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 1024,
        maxTokens: 512,
      },
    ]
  },
  buildProviderConfig: (opts) => ({ ...opts }),
  invalidateModelCache: async (configDir: string, providerId: string) => {
    cacheInvalidations.push(`${configDir}:${providerId}`)
    return { cleared: true }
  },
  loadKeyStore,
  saveKeyStore,
}

const deps: CommandDeps = {
  resolveProviderConfig: keyDeps.resolveProviderConfig,
  fetchGatewayModels: async () => [] as GatewayModelEntry[],
  discoverModels: keyDeps.discoverModels,
  buildProviderConfig: keyDeps.buildProviderConfig,
  diagnoseEntries: () => ({ total: 0, pass: 0, fail: 0, lines: [] }),
  keys: keyDeps,
}

let handler: ((args: string, ctx: ExtensionCommandContext) => void | Promise<void>) | null = null
const fakePi: ExtensionAPI = {
  registerCommand: (_name, opts) => {
    handler = opts.handler
  },
  registerProvider: (_name, config) => {
    registered.push(config as Record<string, unknown>)
  },
  unregisterProvider: () => {},
  on: () => {},
  sendUserMessage: () => {},
  exec: async () => ({ stdout: '', stderr: '', code: 0, killed: false }),
}

registerXGateCommand(fakePi, deps)

interface CtxHarness {
  ctx: ExtensionCommandContext
  notifications: Array<[string, string | undefined]>
  widgets: Map<string, string[]>
  statuses: Map<string, string | undefined>
}

function makeCtx(prompts: { select?: string; input?: string; confirm?: boolean } = {}): CtxHarness {
  const notifications: Array<[string, string | undefined]> = []
  const widgets = new Map<string, string[]>()
  const statuses = new Map<string, string | undefined>()
  const ctx: ExtensionCommandContext = {
    ui: {
      notify: (msg, level) => {
        notifications.push([msg, level])
      },
      setWidget: (key, content) => {
        widgets.set(key, content ?? [])
      },
      setStatus: (key, value) => {
        statuses.set(key, value)
      },
      select: async () => prompts.select,
      input: async () => prompts.input,
      confirm: async () => prompts.confirm ?? true,
    },
    cwd: '/tmp',
    hasUI: true,
  }
  return { ctx, notifications, widgets, statuses }
}

function seedStore(profiles: Record<string, string>, active?: string): void {
  let store = { version: 1 as const, profiles: {} }
  for (const [name, key] of Object.entries(profiles)) store = addProfile(store, name, key)
  if (active) store = setActiveProfile(store, active)
  saveKeyStore(dir, store)
}

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'x-herald-keyscmd-'))
  resolves = {}
  fetchError = null
  registered = []
  cacheInvalidations = []
  delete process.env[PROFILE_ENV]
})

afterEach(async () => {
  delete process.env[PROFILE_ENV]
  await rm(dir, { recursive: true, force: true })
})

// ── tests ──────────────────────────────────────────────────────────────────

describe('/x-herald keys', () => {
  it('lists profiles with the active one marked and masks every key', async () => {
    seedStore({ xaio2: 'xg_aaaaaaaaaaaa1111', default: 'xg_bbbbbbbbbbbb2222' }, 'default')
    resolves = { apiKey: 'xg_bbbbbbbbbbbb2222', profile: 'default' }

    const { ctx, notifications, widgets } = makeCtx()
    await handler!('keys', ctx)

    const body = (widgets.get('x-herald-keys') ?? []).join('\n')
    expect(body).toContain('x-herald key profiles (2)')
    expect(body).toContain('* default')
    expect(body).toMatch(/ {2}xaio2/)
    expect(body).toContain(maskKey('xg_aaaaaaaaaaaa1111'))
    expect(body).not.toContain('xg_aaaaaaaaaaaa1111')
    expect(body).toContain('active: default')
    expect(body).toContain('from profile: default')
    expect(notifications).toEqual([['Key profiles: 2 — see widget above editor', 'info']])
  })

  it('shows the session pin when one is active', async () => {
    seedStore({ a: 'xg_aaaa1111' }, 'a')
    process.env[PROFILE_ENV] = 'a'
    const { ctx, widgets } = makeCtx()
    await handler!('keys', ctx)

    const body = (widgets.get('x-herald-keys') ?? []).join('\n')
    expect(body).toContain(`pinned (this session): $${PROFILE_ENV}=a`)
  })

  it('tells the user how to create the first profile', async () => {
    const { ctx, widgets } = makeCtx()
    await handler!('keys', ctx)
    const body = (widgets.get('x-herald-keys') ?? []).join('\n')
    expect(body).toContain('no profiles yet')
    expect(body).toContain('/x-herald key add')
    expect(body).toContain('(none)')
  })
})

describe('/x-herald use', () => {
  it('pins the profile for this session only, leaving the store untouched', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    resolves = { apiKey: 'xg_bbbb2222', profile: 'b' }

    const { ctx, notifications, statuses } = makeCtx()
    await handler!('use b', ctx)

    expect(process.env[PROFILE_ENV]).toBe('b')
    expect(loadKeyStore(dir).active).toBe('a')
    expect(registered).toHaveLength(1)
    expect(registered[0]?.apiKey).toBe('xg_bbbb2222')
    expect(cacheInvalidations).toEqual([`${dir}:x-herald`])
    expect(statuses.get('x-herald')).toBe(`key: ${maskKey('xg_bbbb2222')}`)
    expect(notifications).toEqual([
      ['Switched to "b" (this session) — 1 models from http://localhost:5005/api/v1', 'info'],
    ])
  })

  it('--global writes the active pointer and clears the session pin', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    process.env[PROFILE_ENV] = 'b'
    resolves = { apiKey: 'xg_aaaa1111', profile: 'a' }

    const { ctx, notifications } = makeCtx()
    await handler!('use a --global', ctx)

    expect(process.env[PROFILE_ENV]).toBeUndefined()
    expect(loadKeyStore(dir).active).toBe('a')
    expect(registered[0]?.apiKey).toBe('xg_aaaa1111')
    expect(notifications[0]).toEqual([
      'Switched to "a" (global) — 1 models from http://localhost:5005/api/v1',
      'info',
    ])
  })

  it('rejects an unknown profile without touching the store or the env', async () => {
    seedStore({ a: 'xg_aaaa1111' }, 'a')
    const { ctx, notifications } = makeCtx()
    await handler!('use nope', ctx)

    expect(loadKeyStore(dir).active).toBe('a')
    expect(process.env[PROFILE_ENV]).toBeUndefined()
    expect(registered).toHaveLength(0)
    expect(notifications[0]?.[1]).toBe('error')
    expect(notifications[0]?.[0]).toContain('unknown profile')
  })

  it('warns instead of switching when no profiles exist', async () => {
    const { ctx, notifications } = makeCtx()
    await handler!('use', ctx)
    expect(notifications[0]?.[1]).toBe('warning')
    expect(notifications[0]?.[0]).toContain('No key profiles yet')
  })

  it('keeps the pin and reports the failure when the catalogue fetch fails', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    fetchError = new Error('HTTP 401 from /models')

    const { ctx, notifications } = makeCtx()
    await handler!('use b', ctx)

    expect(process.env[PROFILE_ENV]).toBe('b')
    expect(loadKeyStore(dir).active).toBe('a')
    expect(registered).toHaveLength(0)
    expect(notifications).toEqual([
      [
        'Switched to "b" (this session), but reloading models failed: HTTP 401 from /models ' +
          '(run /x-herald refresh)',
        'error',
      ],
    ])
  })

  it('picks from a selector when no name is given', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    resolves = { apiKey: 'xg_bbbb2222', profile: 'b' }

    const { ctx } = makeCtx({ select: 'b  (active)' })
    // The active profile is already "a", so the selector label marks it; pick "b".
    await handler!('use', ctx)
    expect(process.env[PROFILE_ENV]).toBe('b')
  })
})

describe('/x-herald key add', () => {
  it('saves a profile, makes the first one active and reloads', async () => {
    resolves = { apiKey: 'xg_first', profile: 'first' }
    const { ctx, notifications, widgets } = makeCtx()
    await handler!('key add first xg_first project B', ctx)

    const store = loadKeyStore(dir)
    expect(store.active).toBe('first')
    expect(store.profiles.first?.apiKey).toBe('xg_first')
    expect(store.profiles.first?.note).toBe('project B')
    expect(registered).toHaveLength(1)
    expect(notifications).toEqual([['Saved "first" and reloaded 1 models', 'info']])
    expect((widgets.get('x-herald-keys') ?? []).join('\n')).toContain('* first')
  })

  it('leaves an existing active profile alone when adding another', async () => {
    seedStore({ keep: 'xg_keep' }, 'keep')
    resolves = { apiKey: 'xg_keep', profile: 'keep' }
    const { ctx } = makeCtx()
    await handler!('key add extra xg_extra', ctx)

    const store = loadKeyStore(dir)
    expect(store.active).toBe('keep')
    expect(Object.keys(store.profiles).toSorted()).toEqual(['extra', 'keep'])
  })

  it('prompts for the name and key when args are missing', async () => {
    resolves = { apiKey: 'xg_typed', profile: 'typed' }
    const prompts: string[] = []
    const { ctx } = makeCtx({ input: 'typed' })
    ctx.ui.input = async (title) => {
      prompts.push(title)
      return title.startsWith('Profile name') ? 'typed' : 'xg_typed'
    }
    await handler!('key add', ctx)

    expect(prompts).toHaveLength(2)
    expect(loadKeyStore(dir).profiles.typed?.apiKey).toBe('xg_typed')
  })

  it('reports a failed reload without losing the saved profile', async () => {
    fetchError = new Error('boom')
    const { ctx, notifications } = makeCtx()
    await handler!('key add p xg_p', ctx)

    expect(loadKeyStore(dir).profiles.p?.apiKey).toBe('xg_p')
    expect(notifications).toEqual([['Saved "p", but reloading models failed: boom', 'error']])
  })
})

describe('/x-herald key rm', () => {
  it('removes the profile after confirmation', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    const { ctx, notifications } = makeCtx({ confirm: true })
    await handler!('key rm b', ctx)

    expect(Object.keys(loadKeyStore(dir).profiles)).toEqual(['a'])
    expect(notifications).toEqual([
      ['Removed "b". Run /x-herald refresh to reload models.', 'info'],
    ])
  })

  it('drops a session pin naming the removed profile', async () => {
    seedStore({ a: 'xg_aaaa1111' }, 'a')
    process.env[PROFILE_ENV] = 'a'
    const { ctx } = makeCtx({ confirm: true })
    await handler!('key rm a', ctx)

    expect(process.env[PROFILE_ENV]).toBeUndefined()
  })

  it('cancels when the user declines', async () => {
    seedStore({ a: 'xg_aaaa1111', b: 'xg_bbbb2222' }, 'a')
    const { ctx } = makeCtx({ confirm: false })
    await handler!('key rm b', ctx)
    expect(Object.keys(loadKeyStore(dir).profiles).toSorted()).toEqual(['a', 'b'])
  })

  it('rejects an unknown name', async () => {
    seedStore({ a: 'xg_aaaa1111' }, 'a')
    const { ctx, notifications } = makeCtx()
    await handler!('key rm nope', ctx)
    expect(notifications[0]?.[1]).toBe('error')
    expect(notifications[0]?.[0]).toContain('Unknown profile "nope"')
  })
})

describe('dispatch', () => {
  it('explains the key sub-commands when the action is missing', async () => {
    const { ctx, notifications } = makeCtx()
    await handler!('key', ctx)
    expect(notifications).toEqual([
      ['Usage: /x-herald key add <name> <key> | key rm [name]', 'warning'],
    ])
  })

  it('lists key commands in help', async () => {
    const { ctx, notifications } = makeCtx()
    await handler!('help', ctx)
    const body = notifications[0]?.[0] ?? ''
    expect(body).toContain('/x-herald keys')
    expect(body).toContain('/x-herald use')
    expect(body).toContain('/x-herald key add')
  })
})
