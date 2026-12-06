import { afterEach, describe, expect, it } from 'bun:test'

import {
  isStorageAvailable,
  resetStorageState,
  storageGet,
  storageRemove,
  storageSet,
} from './storage'

/** Replace global localStorage with one that throws like a blocked context. */
function stubThrowingStorage(): void {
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
}

function stubWorkingStorage(): Map<string, string> {
  const backing = new Map<string, string>()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => backing.get(key) ?? null,
      setItem: (key: string, value: string) => void backing.set(key, value),
      removeItem: (key: string) => void backing.delete(key),
    },
    writable: true,
  })
  return backing
}

const original = globalThis.localStorage

afterEach(() => {
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: original,
    writable: true,
  })
  resetStorageState()
})

describe('safe storage', () => {
  it('never throws when the browser refuses storage access', () => {
    stubThrowingStorage()
    resetStorageState()

    expect(() => storageSet('admin_token', 'tok')).not.toThrow()
    expect(storageGet('admin_token')).toBe('tok') // memory fallback keeps the session
    expect(() => storageRemove('admin_token')).not.toThrow()
    expect(storageGet('admin_token')).toBeNull()
    expect(isStorageAvailable()).toBe(false)
  })

  it('mirrors reads and writes into real storage when it works', () => {
    const backing = stubWorkingStorage()
    resetStorageState()

    storageSet('active_workspace_id', 'ws-1')
    expect(backing.get('active_workspace_id')).toBe('ws-1')
    expect(storageGet('active_workspace_id')).toBe('ws-1')
    expect(isStorageAvailable()).toBe(true)

    storageRemove('active_workspace_id')
    expect(backing.has('active_workspace_id')).toBe(false)
  })

  it('keeps working in memory after access starts failing mid-session', () => {
    stubWorkingStorage()
    resetStorageState()
    storageSet('admin_token', 'first')

    stubThrowingStorage()
    // A read now throws inside the real storage; the memory copy still answers.
    expect(storageGet('admin_token')).toBe('first')
    storageSet('admin_token', 'second')
    expect(storageGet('admin_token')).toBe('second')
  })

  it('degrades to memory when localStorage is absent entirely', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: undefined,
      writable: true,
    })
    resetStorageState()

    storageSet('k', 'v')
    expect(storageGet('k')).toBe('v')
  })
})
