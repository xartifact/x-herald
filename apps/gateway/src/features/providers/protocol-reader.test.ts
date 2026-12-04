import { describe, expect, it } from 'bun:test'

import {
  providerSupportsCapability,
  readAudioEndpoint,
  readProtocolBaseUrl,
  readProviderProtocol,
} from './protocol-reader'

/**
 * 统一读层的核心保证：**同一份配置，无论以旧形状（仅 protocols）还是
 * 新形状（capabilities 已写入）存在，读取结果必须一致**。
 *
 * 这是迁移阶段 3 的安全前提。若两者不等价，切换读路径就等于悄悄改变线上行为，
 * 而且只在特定协议组合下复现。
 */
describe('protocol-reader / legacy vs normalized equivalence', () => {
  const legacyOnly = {
    protocols: {
      openai: { baseUrl: 'http://h:8080/v1/', enabled: true },
      asr: { baseUrl: 'http://h:8080/v1/', enabled: true },
      tts: { baseUrl: 'http://h:8080/', enabled: true, endpoint: '/tts' },
    },
    capabilities: null,
  }

  // 阶段 2 双写后该行的 capabilities 应该长这样
  const dualWritten = {
    protocols: legacyOnly.protocols,
    capabilities: {
      type: 'openai' as const,
      baseUrl: 'http://h:8080/v1/',
      capabilities: {
        chat: { enabled: true },
        audio_transcription: { enabled: true },
        audio_speech: { enabled: true, endpoint: '/tts' },
      },
      settings: { baseUrl: 'http://h:8080/v1/', enabled: true },
      legacyProtocolKeys: ['asr', 'openai', 'tts'],
    },
  }

  it('resolves the same transport for both shapes', () => {
    expect(readProviderProtocol(legacyOnly)?.type).toBe('openai')
    expect(readProviderProtocol(dualWritten)?.type).toBe('openai')
  })

  it('returns the same baseUrl for chat in both shapes', () => {
    expect(readProtocolBaseUrl(legacyOnly, 'openai')).toBe('http://h:8080/v1/')
    expect(readProtocolBaseUrl(dualWritten, 'openai')).toBe('http://h:8080/v1/')
  })

  it('keeps asr/tts baseUrl readable in both shapes', () => {
    // 旧行里 asr/tts 可能指向与主传输不同的地址，读层必须照旧返回
    expect(readProtocolBaseUrl(legacyOnly, 'asr')).toBe('http://h:8080/v1/')
    expect(readProtocolBaseUrl(legacyOnly, 'tts')).toBe('http://h:8080/')
    // 新形状下两者统一到主 baseUrl + 能力端点覆盖
    expect(readProtocolBaseUrl(dualWritten, 'tts')).toBe('http://h:8080/v1/')
  })

  it('returns the same audio endpoint override in both shapes', () => {
    // /tts 是 llama.cpp 的实况：/v1/tts 是 404，必须原样保留
    expect(readAudioEndpoint(legacyOnly, 'tts')).toBe('/tts')
    expect(readAudioEndpoint(dualWritten, 'tts')).toBe('/tts')
    // asr 没有覆盖 → null，由调用方回落默认端点
    expect(readAudioEndpoint(legacyOnly, 'asr')).toBeNull()
    expect(readAudioEndpoint(dualWritten, 'asr')).toBeNull()
  })

  it('rejects protocols the provider does not enable', () => {
    expect(readProtocolBaseUrl(legacyOnly, 'anthropic')).toBeNull()
    expect(readProtocolBaseUrl(dualWritten, 'anthropic')).toBeNull()
  })
})

describe('protocol-reader / capability membership', () => {
  it('recognizes capability-shaped protocols in legacy rows', () => {
    const jevRow = {
      protocols: { jev: { baseUrl: 'https://jev.example', enabled: true } },
      capabilities: null,
    }
    expect(providerSupportsCapability(jevRow, 'decision')).toBe(true)
    expect(providerSupportsCapability(jevRow, 'chat')).toBe(false)
  })

  it('recognizes capabilities in normalized rows', () => {
    const row = {
      protocols: null,
      capabilities: {
        type: 'custom' as const,
        baseUrl: 'https://jev.example',
        capabilities: { decision: { enabled: true } },
        settings: {},
        legacyProtocolKeys: ['jev'],
      },
    }
    expect(providerSupportsCapability(row, 'decision')).toBe(true)
    expect(providerSupportsCapability(row, 'audio_speech')).toBe(false)
  })

  it('handles an empty provider without throwing', () => {
    expect(readProviderProtocol({})).toBeNull()
    expect(readProtocolBaseUrl({}, 'openai')).toBeNull()
    expect(readAudioEndpoint({}, 'tts')).toBeNull()
    expect(providerSupportsCapability({}, 'chat')).toBe(false)
  })
})

describe('protocol-reader / prefers the normalized column', () => {
  it('uses capabilities when both columns are present', () => {
    // 双写后若有人手工改了 protocols 而没改 capabilities，读层以新列为准——
    // 它是较新的写入，且回填脚本会报告二者不一致。
    const divergent = {
      protocols: { openai: { baseUrl: 'https://old.example/v1', enabled: true } },
      capabilities: {
        type: 'openai' as const,
        baseUrl: 'https://new.example/v1',
        capabilities: { chat: { enabled: true } },
        settings: {},
        legacyProtocolKeys: ['openai'],
      },
    }
    expect(readProtocolBaseUrl(divergent, 'openai')).toBe('https://new.example/v1')
  })
})
