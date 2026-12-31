import { describe, expect, it } from 'bun:test'

import {
  applicableCapabilityKeysForCategory,
  isCapabilityApplicable,
  resolveCapabilities,
  validateCapabilityValues,
} from './capabilities'

describe('resolveCapabilities', () => {
  it('returns nothing when no layer sets anything (no implicit defaults)', () => {
    expect(resolveCapabilities('text_generation', {})).toEqual({ values: {}, sources: {} })
  })

  it('per field, instance beats group beats provider', () => {
    const r = resolveCapabilities('text_generation', {
      provider: { streaming: true, vision: true, maxTokens: 1000 },
      group: { streaming: false, vision: true, contextWindow: 8000 },
      instance: { streaming: true, maxTokens: 2000 },
    })
    expect(r.values).toEqual({
      streaming: true,
      vision: true,
      maxTokens: 2000,
      contextWindow: 8000,
    })
    expect(r.sources).toEqual({
      streaming: 'instance',
      vision: 'group',
      maxTokens: 'instance',
      contextWindow: 'group',
    })
  })

  it('an explicit false at a higher layer overrides true below it', () => {
    const r = resolveCapabilities('text_generation', {
      provider: { functionCalling: true },
      instance: { functionCalling: false },
    })
    expect(r.values.functionCalling).toBe(false)
  })

  it('drops capabilities not applicable to the model type, from every layer', () => {
    const r = resolveCapabilities('embedding', {
      provider: { streaming: true, contextWindow: 8192 },
      instance: { functionCalling: true },
    })
    expect(r.values).toEqual({ contextWindow: 8192 })
    expect(isCapabilityApplicable('embedding', 'streaming')).toBe(false)
    expect(
      resolveCapabilities('image_generation', { provider: { streaming: true } }).values,
    ).toEqual({})
  })

  it('ignores extras and malformed values stored in jsonb layers', () => {
    const r = resolveCapabilities('text_generation', {
      group: { cost: { input: 1 }, streaming: 'yes', maxTokens: -5, contextWindow: 4096 },
    })
    expect(r.values).toEqual({ contextWindow: 4096 })
  })

  it('treats an unknown model type permissively', () => {
    expect(resolveCapabilities('legacy', { group: { streaming: false } }).values).toEqual({
      streaming: false,
    })
  })
})

describe('applicableCapabilityKeysForCategory', () => {
  it('system_one exposes only what adjudication supports', () => {
    expect(applicableCapabilityKeysForCategory('system_one')).toEqual(['contextWindow'])
  })
  it('chat includes streaming and vision', () => {
    const keys = applicableCapabilityKeysForCategory('chat')
    expect(keys).toContain('streaming')
    expect(keys).toContain('vision')
  })
})

describe('validateCapabilityValues', () => {
  it('accepts sparse valid values and ignores extra keys', () => {
    expect(validateCapabilityValues({ streaming: false, maxTokens: 10, cost: {} })).toBeNull()
    expect(validateCapabilityValues(undefined)).toBeNull()
  })
  it('rejects wrong types', () => {
    expect(validateCapabilityValues({ streaming: 'true' })).toContain('streaming')
    expect(validateCapabilityValues({ maxTokens: 0 })).toContain('maxTokens')
    expect(validateCapabilityValues([])).not.toBeNull()
  })
})
