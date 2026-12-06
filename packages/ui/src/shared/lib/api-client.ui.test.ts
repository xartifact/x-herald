import { afterEach, describe, expect, it, vi } from 'vitest'

import { get } from './api-client'
import { resetStorageState } from '@xartifact/x-herald-shared'

/**
 * Regression for the production console error:
 *   Uncaught (in promise) Error: Access to storage is not allowed from this context.
 *
 * The request helper read localStorage inside an async function without a
 * guard, so a blocked storage context turned every request into a rejected
 * promise and silently dropped the Authorization header.
 */
function stubBlockedStorage(): void {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem() {
        throw new DOMException(
          'Access to storage is not allowed from this context.',
          'SecurityError',
        )
      },
      setItem() {
        throw new DOMException(
          'Access to storage is not allowed from this context.',
          'SecurityError',
        )
      },
      removeItem() {
        throw new DOMException(
          'Access to storage is not allowed from this context.',
          'SecurityError',
        )
      },
    },
    writable: true,
  })
  resetStorageState()
}

afterEach(() => {
  vi.unstubAllGlobals()
  resetStorageState()
})

describe('api-client with unavailable storage', () => {
  it('does not reject and still issues the request', async () => {
    stubBlockedStorage()
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ success: true, data: [] })))
    vi.stubGlobal('fetch', fetchMock)

    await expect(get('/api/workspaces')).resolves.toEqual([])
    expect(fetchMock).toHaveBeenCalledTimes(1)
  })

  it('omits the Authorization header instead of throwing', async () => {
    stubBlockedStorage()
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ success: true, data: [] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    await get('/api/workspaces')

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBeUndefined()
    expect(headers['X-Workspace-Id']).toBeUndefined()
  })

  it('sends both headers when storage works', async () => {
    const backing = new Map<string, string>([
      ['admin_token', 'tok-123'],
      ['active_workspace_id', 'ws-9'],
    ])
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: {
        getItem: (key: string) => backing.get(key) ?? null,
        setItem: (key: string, value: string) => void backing.set(key, value),
        removeItem: (key: string) => void backing.delete(key),
      },
      writable: true,
    })
    resetStorageState()

    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => {
      return new Response(JSON.stringify({ success: true, data: [] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    await get('/api/workspaces')

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit
    const headers = init.headers as Record<string, string>
    expect(headers.Authorization).toBe('Bearer tok-123')
    expect(headers['X-Workspace-Id']).toBe('ws-9')
  })
})
