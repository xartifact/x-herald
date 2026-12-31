import { describe, it, expect, vi, beforeEach } from 'vitest'
import { renderHook } from '@testing-library/react'
import { waitFor } from '@testing-library/dom'
import { QueryClient, QueryClientProvider } from '@tanstack/react-query'
import React from 'react'
import { useDeleteProvider, useProviders } from './use-providers'
import { modelGroupKeys } from '../../model-groups/hooks/use-model-groups'

vi.mock('../../../shared/lib/api-client', () => ({
  get: vi.fn(),
  post: vi.fn(),
  put: vi.fn(),
  del: vi.fn(),
  patch: vi.fn(),
}))

import { del, get } from '../../../shared/lib/api-client'

function createWrapper(
  queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false, gcTime: 0 } },
  }),
) {
  return function Wrapper({ children }: { children: React.ReactNode }) {
    return React.createElement(QueryClientProvider, { client: queryClient }, children)
  }
}

const mockProviders = [
  {
    id: '1',
    name: 'OpenAI',
    apiKey: 'sk-test',
    protocols: { openai: { enabled: true, baseUrl: 'https://api.openai.com/v1' } },
    capabilityDefaults: {},
    enabled: true,
    createdAt: '2024-01-01',
    updatedAt: '2024-01-01',
  },
  {
    id: '2',
    name: 'Anthropic',
    apiKey: null,
    protocols: { anthropic: { enabled: true, baseUrl: 'https://api.anthropic.com/v1' } },
    capabilityDefaults: {},
    enabled: false,
    createdAt: '2024-01-02',
    updatedAt: '2024-01-02',
  },
]

describe('useDeleteProvider', () => {
  const rows = [{ providerId: '1' }, { providerId: '2' }]
  const key = modelGroupKeys.instances()

  it('removes only the deleted provider’s instances from inactive caches', async () => {
    const client = new QueryClient()
    client.setQueryData(key, rows)
    vi.mocked(del).mockResolvedValueOnce(undefined)
    const { result } = renderHook(() => useDeleteProvider(), { wrapper: createWrapper(client) })
    await result.current.mutateAsync('1')
    expect(client.getQueryData(key)).toEqual([rows[1]])
    expect(client.getQueryState(key)?.isInvalidated).toBe(true)
  })

  it('keeps instances when deletion fails', async () => {
    const client = new QueryClient()
    client.setQueryData(key, rows)
    vi.mocked(del).mockRejectedValueOnce(new Error('failed'))
    const { result } = renderHook(() => useDeleteProvider(), { wrapper: createWrapper(client) })
    await expect(result.current.mutateAsync('1')).rejects.toThrow('failed')
    expect(client.getQueryData(key)).toEqual(rows)
  })
})

describe('useProviders', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns loading state initially', () => {
    vi.mocked(get).mockResolvedValue(mockProviders)

    const { result } = renderHook(() => useProviders(), { wrapper: createWrapper() })

    expect(result.current.isLoading).toBe(true)
    expect(result.current.data).toBeUndefined()
  })

  it('returns data after fetch resolves', async () => {
    vi.mocked(get).mockResolvedValue(mockProviders)

    const { result } = renderHook(() => useProviders(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.isLoading).toBe(false))

    expect(result.current.data).toEqual(mockProviders)
    expect(result.current.error).toBeNull()
  })

  it('returns error on fetch failure', async () => {
    vi.mocked(get).mockRejectedValue(new Error('Network error'))

    const { result } = renderHook(() => useProviders(), { wrapper: createWrapper() })

    await waitFor(() => expect(result.current.isError).toBe(true))

    expect(result.current.error).toBeDefined()
    expect(result.current.data).toBeUndefined()
  })

  it('calls get with correct endpoint', async () => {
    vi.mocked(get).mockResolvedValue(mockProviders)

    renderHook(() => useProviders(), { wrapper: createWrapper() })

    await waitFor(() => expect(get).toHaveBeenCalledWith('/api/providers'))
  })
})
