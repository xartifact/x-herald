import type { providers } from '@xartifact/x-herald-db'
import {
  modelLifecycleAction,
  type ModelLifecycleCommand,
  type ProviderModelInfo,
} from '@xartifact/x-herald-shared'
import { z } from 'zod'
import type { ProtocolsConfig } from './db'
import { normalizeProviderModel } from './service-helpers'

type Provider = typeof providers.$inferSelect
export const lifecycleSchema = z
  .object({ model: z.string().min(1).max(512), action: z.enum(['load', 'unload']) })
  .strict()

function endpoint(provider: Provider) {
  const config = (provider.protocols as ProtocolsConfig).openai
  if (!provider.enabled || provider.deletedAt || !config?.enabled || !config.baseUrl) return
  if (!URL.canParse(config.baseUrl)) return
  const url = new URL(config.baseUrl)
  if (
    !['http:', 'https:'].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return
  return url.href.replace(/\/+$/, '')
}

function headers(provider: Provider) {
  const headers = new Headers({ 'Content-Type': 'application/json' })
  if (provider.apiKey) headers.set('Authorization', 'Bearer ' + provider.apiKey)
  return headers
}

async function listRouterModels(provider: Provider, base: string, timeout: number) {
  const res = await fetch(base + '/models', {
    headers: headers(provider),
    redirect: 'error',
    signal: AbortSignal.timeout(timeout),
  })
  if (!res.ok) throw Error('Model catalog unavailable')
  const rows = z
    .object({ data: z.array(z.object({ id: z.string().min(1) }).passthrough()) })
    .parse(await res.json())
  return new Map(rows.data.map((raw) => [raw.id, normalizeProviderModel(raw, false)]))
}

// Deliberately retain only a short-lived snapshot. Never persist runtime status to the DB.
const snapshots = new Map<
  string,
  { expires: number; value: Promise<Map<string, ProviderModelInfo> | undefined> }
>()
function key(provider: Provider, base: string) {
  return JSON.stringify([provider.id, provider.updatedAt, base])
}
export function routerSnapshot(provider: Provider) {
  const base = endpoint(provider)
  if (!base) return
  const id = key(provider, base)
  const cached = snapshots.get(id)
  if (cached && cached.expires > Date.now()) return cached.value
  if (snapshots.size >= 128) snapshots.delete(snapshots.keys().next().value!)
  const value = listRouterModels(provider, base, 1200).catch(() => undefined)
  snapshots.set(id, { expires: Date.now() + 5000, value })
  return value
}

export async function changeRouterModel(provider: Provider, command: ModelLifecycleCommand) {
  const base = endpoint(provider)
  if (!base) return 'unsupported'
  // Confirm the exact upstream ID and allowed transition on a fresh snapshot.
  const current = (await listRouterModels(provider, base, 10000)).get(command.model)
  if (!current?.loadStatus) return 'unsupported'
  if (modelLifecycleAction(current.loadStatus) !== command.action) return 'conflict'
  const action = command.action === 'load' ? 'load' : 'unload?wait=1'
  try {
    const response = await fetch(base.replace(/\/v1$/, '') + '/models/' + action, {
      method: 'POST',
      headers: headers(provider),
      body: JSON.stringify({ model: command.model }),
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
    })
    if (response.status === 409) return 'conflict'
    if (
      !response.ok ||
      !z.object({ success: z.literal(true) }).safeParse(await response.json()).success
    )
      return 'rejected'
    return 'accepted'
  } finally {
    snapshots.delete(key(provider, base))
  }
}
