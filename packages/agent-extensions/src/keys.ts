/**
 * `/x-herald keys` — named API-key profiles and switching.
 *
 * The gateway derives the workspace from the virtual key, so "switch to my
 * other project" in a client is "switch key". This command family makes that
 * one step: profiles live in `<runtime config dir>/x-herald-keys.json` (0600),
 * and switching re-registers the provider against fresh models so the runtime
 * stops offering the previous workspace's catalogue.
 *
 * Handlers take their dependencies explicitly (same reason as commands.ts):
 * `mock.module` leaks across test files in a bun worker, injection does not.
 */

import type { ExtensionAPI, ExtensionCommandContext } from '@earendil-works/pi-coding-agent'

import { resolveProviderConfig } from './config.ts'
import {
  addProfile,
  activeProfile,
  loadKeyStore,
  maskKey,
  PROFILE_ENV,
  removeProfile,
  saveKeyStore,
  setActiveProfile,
  type KeyStore,
} from './credentials.ts'
import { buildProviderConfig, discoverModels } from './gateway.ts'
import { invalidateModelCache } from './model-cache.ts'
import { PROVIDER_ID, PROVIDER_NAME } from './types.ts'

export interface KeyCommandDeps {
  resolveProviderConfig: typeof resolveProviderConfig
  discoverModels: typeof discoverModels
  buildProviderConfig: typeof buildProviderConfig
  invalidateModelCache: typeof invalidateModelCache
  loadKeyStore: typeof loadKeyStore
  saveKeyStore: typeof saveKeyStore
}

export const defaultKeyDeps: KeyCommandDeps = {
  resolveProviderConfig,
  discoverModels,
  buildProviderConfig,
  invalidateModelCache,
  loadKeyStore,
  saveKeyStore,
}

export interface KeysReport {
  active?: string
  lines: string[]
}

/** Render the profile table. Never prints a full key. */
export function buildKeysReport(store: KeyStore): KeysReport {
  const names = Object.keys(store.profiles).toSorted()
  const active = activeProfile(store)
  const lines = [`x-herald key profiles (${names.length})`]
  if (names.length === 0) {
    lines.push('', 'no profiles yet — add one:')
    lines.push('  /x-herald key add            (interactive)')
    lines.push('  /x-herald key add <name> <key>')
  }
  for (const [name, profile] of Object.entries(store.profiles).toSorted(([a], [b]) =>
    a.localeCompare(b),
  )) {
    const marker = active?.name === name ? '*' : ' '
    const note = profile.note ? `  ${profile.note}` : ''
    const baseUrl = profile.baseUrl ? `  ${profile.baseUrl}` : ''
    lines.push(`${marker} ${name.padEnd(16)} ${maskKey(profile.apiKey)}${baseUrl}${note}`)
  }
  if (active) lines.push('', `active: ${active.name}`)
  else if (names.length > 0) lines.push('', 'active: (none — falling back to models file / env)')
  const report: KeysReport = { lines }
  if (active) report.active = active.name
  return report
}

/**
 * Re-register the provider for whatever config now resolves.
 *
 * Registering again with the same hooks replaces the catalogue for the
 * provider, so the model list matches the new key's workspace immediately.
 * Returns the number of models, or throws with the fetch error so the caller
 * can decide between a warning and a hard failure.
 */
async function applyResolvedProvider(
  pi: ExtensionAPI,
  deps: KeyCommandDeps,
  ctx: ExtensionCommandContext,
): Promise<{ models: number; baseUrl: string }> {
  const { baseUrl, apiKey, api, configDir } = await deps.resolveProviderConfig()
  if (!apiKey) throw new Error('no API key resolved')
  // omp caches the catalogue per provider for 24 h; a stale row would keep
  // serving the previous workspace's models after the switch.
  await deps.invalidateModelCache(configDir, PROVIDER_ID)
  const models = await deps.discoverModels(apiKey)
  pi.registerProvider(
    PROVIDER_ID,
    deps.buildProviderConfig({ name: PROVIDER_NAME, baseUrl, apiKey, api, models }),
  )
  ctx.ui.setStatus('x-herald', `key: ${maskKey(apiKey)}`)
  return { models: models.length, baseUrl }
}

function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

export async function handleKeys(
  ctx: ExtensionCommandContext,
  deps: KeyCommandDeps,
): Promise<void> {
  const { configDir, apiKey, profile, keySource } = await deps.resolveProviderConfig()
  const store = deps.loadKeyStore(configDir)
  const report = buildKeysReport(store)
  const lines = [...report.lines, '', `in use: ${maskKey(apiKey)} (${keySource ?? 'unset'})`]
  if (profile) lines.push(`from profile: ${profile}`)
  const pinned = process.env[PROFILE_ENV]?.trim()
  if (pinned) lines.push(`pinned (this session): $${PROFILE_ENV}=${pinned}`)
  ctx.ui.setWidget('x-herald-keys', lines)
  ctx.ui.notify(
    `Key profiles: ${Object.keys(store.profiles).length} — see widget above editor`,
    'info',
  )
}

/** Parse `use` args: a profile name plus an optional `--global` / `-g` flag. */
function parseUseArgs(args: string): { name?: string; global: boolean } {
  const words = args.trim().split(/\s+/).filter(Boolean)
  const global = words.some((w) => w === '--global' || w === '-g')
  const name = words.find((w) => w !== '--global' && w !== '-g')
  return { name, global }
}

/**
 * Switch the key in use.
 *
 * Default scope is **this session**: the pin is a process-level
 * `$X_HERALD_PROFILE` (highest precedence in config.ts), so it dies with the
 * runtime and never touches other sessions or new ones. `--global` persists
 * the store's `active` pointer instead, making new sessions start there; the
 * session pin is cleared in that case because it would otherwise shadow the
 * pointer. Both paths re-register the provider against fresh models.
 */
export async function handleUse(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
  deps: KeyCommandDeps,
): Promise<void> {
  const { configDir } = await deps.resolveProviderConfig()
  const store = deps.loadKeyStore(configDir)
  const names = Object.keys(store.profiles).toSorted()
  if (names.length === 0) {
    ctx.ui.notify('No key profiles yet. Add one: /x-herald key add <name> <key>', 'warning')
    return
  }

  const { name: parsed, global } = parseUseArgs(args)
  let name = parsed
  if (!name) {
    if (!ctx.ui.select) {
      ctx.ui.notify(`Pick a profile by name: /x-herald use <${names.join('|')}>`, 'warning')
      return
    }
    const current = activeProfile(store)?.name
    const picked = await ctx.ui.select(
      'Switch x-herald key profile',
      names.map((n) => (n === current ? `${n}  (active)` : n)),
    )
    name = picked?.replace(/\s+\(active\)$/, '')
  }
  if (!name) return
  if (!store.profiles[name]) {
    ctx.ui.notify(`unknown profile "${name}" — run \`/x-herald keys\``, 'error')
    return
  }

  if (global) {
    try {
      deps.saveKeyStore(configDir, setActiveProfile(store, name))
    } catch (err) {
      ctx.ui.notify(`Switch failed: ${errorMessage(err)}`, 'error')
      return
    }
    // The env pin outranks the store pointer; drop it so the switch takes
    // effect in this process too. The parent shell keeps its own export.
    delete process.env[PROFILE_ENV]
  } else {
    process.env[PROFILE_ENV] = name
  }

  const scope = global ? 'global' : 'this session'
  try {
    const { models, baseUrl } = await applyResolvedProvider(pi, deps, ctx)
    ctx.ui.notify(`Switched to "${name}" (${scope}) — ${models} models from ${baseUrl}`, 'info')
  } catch (err) {
    // The pin (env or pointer) is already in place; a failed fetch leaves the
    // runtime on its previous catalogue until /x-herald refresh succeeds.
    ctx.ui.notify(
      `Switched to "${name}" (${scope}), but reloading models failed: ${errorMessage(err)} ` +
        '(run /x-herald refresh)',
      'error',
    )
  }
}

export async function handleKeyAdd(
  pi: ExtensionAPI,
  args: string,
  ctx: ExtensionCommandContext,
  deps: KeyCommandDeps,
): Promise<void> {
  const { configDir } = await deps.resolveProviderConfig()
  const store = deps.loadKeyStore(configDir)
  const parts = args.trim().split(/\s+/).filter(Boolean)
  let name = parts[0]
  let key = parts[1]
  const note = parts.slice(2).join(' ')

  if (!name) {
    if (!ctx.ui.input) {
      ctx.ui.notify('Usage: /x-herald key add <name> <key> [note]', 'warning')
      return
    }
    name = await ctx.ui.input('Profile name (e.g. xaio2-project)')
  }
  if (!name) return
  if (!key) {
    if (!ctx.ui.input) {
      ctx.ui.notify('Usage: /x-herald key add <name> <key> [note]', 'warning')
      return
    }
    key = await ctx.ui.input(`API key for "${name}"`)
  }
  if (!key) return

  let next: KeyStore
  try {
    next = addProfile(store, name, key, { note })
  } catch (err) {
    ctx.ui.notify(`Add failed: ${errorMessage(err)}`, 'error')
    return
  }
  // First profile becomes active so the very next command works without a
  // second step; later additions leave the current selection alone.
  if (!next.active) next = setActiveProfile(next, name.trim())
  deps.saveKeyStore(configDir, next)

  const report = buildKeysReport(next)
  ctx.ui.setWidget('x-herald-keys', report.lines)
  try {
    const { models } = await applyResolvedProvider(pi, deps, ctx)
    ctx.ui.notify(`Saved "${name.trim()}" and reloaded ${models} models`, 'info')
  } catch (err) {
    ctx.ui.notify(
      `Saved "${name.trim()}", but reloading models failed: ${errorMessage(err)}`,
      'error',
    )
  }
}

export async function handleKeyRemove(
  args: string,
  ctx: ExtensionCommandContext,
  deps: KeyCommandDeps,
): Promise<void> {
  const { configDir } = await deps.resolveProviderConfig()
  const store = deps.loadKeyStore(configDir)
  const names = Object.keys(store.profiles).toSorted()
  let name = args.trim().split(/\s+/)[0]

  if (!name) {
    if (names.length === 0) {
      ctx.ui.notify('No key profiles to remove.', 'warning')
      return
    }
    if (!ctx.ui.select) {
      ctx.ui.notify(`Pick a profile: /x-herald key rm <${names.join('|')}>`, 'warning')
      return
    }
    name = await ctx.ui.select('Remove x-herald key profile', names)
  }
  if (!name) return

  const profile = store.profiles[name]
  if (!profile) {
    ctx.ui.notify(`Unknown profile "${name}". Try /x-herald keys.`, 'error')
    return
  }
  if (ctx.ui.confirm) {
    const ok = await ctx.ui.confirm(
      'Remove key profile',
      `Remove "${name}" (${maskKey(profile.apiKey)})? This only deletes the local copy.`,
    )
    if (!ok) return
  }

  try {
    deps.saveKeyStore(configDir, removeProfile(store, name))
  } catch (err) {
    ctx.ui.notify(`Remove failed: ${errorMessage(err)}`, 'error')
    return
  }
  // A session pin naming the removed profile would make the next resolve
  // fail loudly (UnknownProfileError); drop it instead.
  if (process.env[PROFILE_ENV] === name) delete process.env[PROFILE_ENV]
  const report = buildKeysReport(deps.loadKeyStore(configDir))
  ctx.ui.setWidget('x-herald-keys', report.lines)
  ctx.ui.notify(`Removed "${name}". Run /x-herald refresh to reload models.`, 'info')
}
