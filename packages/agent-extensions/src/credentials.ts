/**
 * Named API-key profiles for the x-herald provider.
 *
 * The gateway derives the workspace from the virtual key, so "switching
 * workspace" in a client means "switching key". This module owns the local
 * store that makes that a single command: named profiles in
 * `<runtime config dir>/x-herald-keys.json` (mode 0600) plus one `active`
 * pointer.
 *
 * Everything here is pure file/string logic so it runs identically under
 * Node (pi/prime) and Bun (omp); no runtime package is imported.
 */

import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'

/** File name inside the runtime's agent config dir. */
export const KEYS_FILENAME = 'x-herald-keys.json'

/** Selects a profile explicitly, overriding the store's `active` pointer. */
export const PROFILE_ENV = 'X_HERALD_PROFILE'

export interface KeyProfile {
  apiKey: string
  /** Optional gateway override; omitted = fall back to the models file / env / default. */
  baseUrl?: string
  /** Free-form label (workspace name, project, note). */
  note?: string
  createdAt: string
}

export interface KeyStore {
  version: 1
  /** Name of the profile a request uses when `$X_HERALD_PROFILE` is unset. */
  active?: string
  profiles: Record<string, KeyProfile>
}

/** Absolute path of the profile store inside a runtime's agent config dir. */
export function storePath(configDir: string): string {
  return join(configDir, KEYS_FILENAME)
}

/** Fresh empty store; also what an unreadable file degrades to. */
const emptyStore = (): KeyStore => ({ version: 1, profiles: {} })

/** True when `value` is a usable KeyProfile (the file is hand-editable, so verify). */
function parseProfile(value: unknown): KeyProfile | undefined {
  if (!value || typeof value !== 'object') return undefined
  const raw = value as Record<string, unknown>
  if (typeof raw.apiKey !== 'string' || raw.apiKey.length === 0) return undefined
  const profile: KeyProfile = {
    apiKey: raw.apiKey,
    createdAt: typeof raw.createdAt === 'string' ? raw.createdAt : new Date(0).toISOString(),
  }
  if (typeof raw.baseUrl === 'string' && raw.baseUrl.length > 0) profile.baseUrl = raw.baseUrl
  if (typeof raw.note === 'string' && raw.note.length > 0) profile.note = raw.note
  return profile
}

/**
 * Read the store; a missing, malformed, or partially invalid file degrades to
 * whatever valid profiles it contains (never throws). A corrupt `active`
 * pointer is dropped rather than kept dangling.
 */
export function loadKeyStore(configDir: string): KeyStore {
  const path = storePath(configDir)
  if (!existsSync(path)) return emptyStore()
  let parsed: unknown
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return emptyStore()
  }
  if (!parsed || typeof parsed !== 'object') return emptyStore()
  const raw = parsed as Record<string, unknown>
  const profiles: Record<string, KeyProfile> = {}
  if (raw.profiles && typeof raw.profiles === 'object') {
    for (const [name, value] of Object.entries(raw.profiles as Record<string, unknown>)) {
      if (!name.trim()) continue
      const profile = parseProfile(value)
      if (profile) profiles[name] = profile
    }
  }
  const store: KeyStore = { version: 1, profiles }
  if (typeof raw.active === 'string' && profiles[raw.active]) store.active = raw.active
  return store
}

/**
 * Persist the store owner-only. `chmodSync` runs on every write because an
 * existing file keeps its original mode otherwise; the file holds secrets.
 */
export function saveKeyStore(configDir: string, store: KeyStore): void {
  const path = storePath(configDir)
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, JSON.stringify(store, null, 2) + '\n', { mode: 0o600 })
  chmodSync(path, 0o600)
}

export interface AddProfileOptions {
  baseUrl?: string
  note?: string
}

export function addProfile(
  store: KeyStore,
  name: string,
  apiKey: string,
  options: AddProfileOptions = {},
  now: () => Date = () => new Date(),
): KeyStore {
  const trimmedName = name.trim()
  const trimmedKey = apiKey.trim()
  if (!trimmedName) throw new Error('profile name must not be empty')
  if (!trimmedKey) throw new Error('api key must not be empty')
  const profile: KeyProfile = { apiKey: trimmedKey, createdAt: now().toISOString() }
  if (options.baseUrl?.trim()) profile.baseUrl = options.baseUrl.trim()
  if (options.note?.trim()) profile.note = options.note.trim()
  return { ...store, profiles: { ...store.profiles, [trimmedName]: profile } }
}

export function removeProfile(store: KeyStore, name: string): KeyStore {
  if (!store.profiles[name]) throw new Error(`unknown profile "${name}"`)
  const profiles = { ...store.profiles }
  delete profiles[name]
  const next: KeyStore = { ...store, profiles }
  if (store.active === name) delete next.active
  return next
}

export function setActiveProfile(store: KeyStore, name: string): KeyStore {
  if (!store.profiles[name]) throw new Error(`unknown profile "${name}"`)
  return { ...store, active: name }
}

/** The profile a request would use from the store alone (env handled by config.ts). */
export function activeProfile(store: KeyStore): { name: string; profile: KeyProfile } | undefined {
  const name = store.active
  if (!name) return undefined
  const profile = store.profiles[name]
  return profile ? { name, profile } : undefined
}

/** Show enough to recognise a key without printing the secret. */
export function maskKey(key: string | undefined): string {
  if (!key) return '(none)'
  if (key.length <= 8) return '•'.repeat(key.length)
  return `${key.slice(0, 6)}…${key.slice(-4)}`
}
