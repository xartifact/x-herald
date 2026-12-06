import { describe, expect, it } from 'bun:test'

import { DEFAULT_MODEL_CAPABILITIES, normalizeModelCapabilities } from './capabilities'

describe('normalizeModelCapabilities', () => {
  it('returns the full default shape for nullish or non-object input', () => {
    for (const raw of [null, undefined, 'x', 42, [], true]) {
      expect(normalizeModelCapabilities(raw)).toEqual(DEFAULT_MODEL_CAPABILITIES)
    }
  })

  it('fills a sparse object so every field is dereferenceable', () => {
    const normalized = normalizeModelCapabilities({ streaming: true })
    expect(normalized.streaming).toBe(true)
    expect(normalized.functionCalling).toBe(false)
    expect(normalized.vision).toBe(false)
    expect(normalized.jsonMode).toBe(false)
    expect(typeof normalized.contextWindow).toBe('number')
    expect(typeof normalized.maxTokens).toBe('number')
  })

  it('keeps provided values and preserves unrelated keys', () => {
    const normalized = normalizeModelCapabilities({
      streaming: false,
      vision: true,
      contextWindow: 200000,
      maxTokens: 64000,
      reasoning: true,
    })
    expect(normalized.streaming).toBe(false)
    expect(normalized.vision).toBe(true)
    expect(normalized.contextWindow).toBe(200000)
    expect(normalized.maxTokens).toBe(64000)
    expect(normalized.reasoning).toBe(true)
  })

  it('accepts the historical numeric spellings', () => {
    expect(normalizeModelCapabilities({ context_window: 128000 }).contextWindow).toBe(128000)
    expect(normalizeModelCapabilities({ maxOutputTokens: 8192 }).maxTokens).toBe(8192)
    expect(normalizeModelCapabilities({ max_output_tokens: 4096 }).maxTokens).toBe(4096)
    expect(normalizeModelCapabilities({ contextWindow: '32000' }).contextWindow).toBe(32000)
  })

  it('rejects negative and non-numeric counts, keeping the default', () => {
    expect(normalizeModelCapabilities({ contextWindow: -1 }).contextWindow).toBe(
      DEFAULT_MODEL_CAPABILITIES.contextWindow,
    )
    expect(normalizeModelCapabilities({ maxTokens: 'lots' }).maxTokens).toBe(
      DEFAULT_MODEL_CAPABILITIES.maxTokens,
    )
    expect(normalizeModelCapabilities({ maxTokens: null }).maxTokens).toBe(
      DEFAULT_MODEL_CAPABILITIES.maxTokens,
    )
  })

  it('treats 0 as a real value (unknown / unlimited), not as missing', () => {
    expect(normalizeModelCapabilities({ contextWindow: 0, maxTokens: 0 })).toMatchObject({
      contextWindow: 0,
      maxTokens: 0,
    })
  })

  it('does not mutate the default object it copies from', () => {
    const normalized = normalizeModelCapabilities({ vision: true })
    normalized.contextWindow = 1
    expect(DEFAULT_MODEL_CAPABILITIES.contextWindow).toBe(8192)
  })
})
