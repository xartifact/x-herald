import { describe, expect, it } from 'bun:test'

import {
  DEFAULT_CAPABILITY_ENDPOINTS,
  detectLegacyCapabilityProtocols,
  resolveCapabilityEndpoint,
  resolveProviderProtocol,
} from './provider-capability'

/**
 * 归一函数的契约：任何一份现存生产数据都必须能被正确解读。
 *
 * 用例里的形状全部来自真实部署（`/api/providers` 的实际返回），不是编的——
 * 归一写错不会报错，只会让请求打到错的地址，属于最难排查的一类故障。
 */
describe('resolveProviderProtocol / production shapes', () => {
  it('handles a plain OpenAI provider', () => {
    const resolved = resolveProviderProtocol({
      openai: { baseUrl: 'https://api.openai.com/v1', enabled: true },
    })
    expect(resolved).not.toBeNull()
    expect(resolved!.type).toBe('openai')
    expect(resolved!.baseUrl).toBe('https://api.openai.com/v1')
    expect(resolved!.capabilities.chat).toEqual({ enabled: true })
    expect(resolved!.legacyProtocolKeys).toEqual(['openai'])
  })

  it('handles a dual-protocol provider, preferring the native transport', () => {
    const resolved = resolveProviderProtocol({
      anthropic: { baseUrl: 'https://api.moying.example/anthropic', enabled: true },
      openai: { baseUrl: 'https://api.moying.example/v1', enabled: true },
    })
    // 两者都可用时按优先级选 openai 作主协议；另一份配置不应被静默忽略
    expect(resolved!.type).toBe('openai')
    expect(resolved!.baseUrl).toBe('https://api.moying.example/v1')
    expect(resolved!.legacyProtocolKeys).toEqual(['anthropic', 'openai'])
  })

  it('splits llama.cpp audio protocols into capabilities (the real production case)', () => {
    // 生产实况：同一台机器被配了两份 baseUrl，tts 用非标准路径 /tts
    const resolved = resolveProviderProtocol({
      openai: { baseUrl: 'http://100.108.156.20:8080/v1/', enabled: true },
      asr: { baseUrl: 'http://100.108.156.20:8080/v1/', enabled: true },
      tts: { baseUrl: 'http://100.108.156.20:8080/', enabled: true, endpoint: '/tts' },
    })

    expect(resolved!.type).toBe('openai')
    // baseUrl 取主传输协议的那份（带 /v1/），能力端点各自覆盖
    expect(resolved!.baseUrl).toBe('http://100.108.156.20:8080/v1/')
    expect(resolved!.capabilities.chat).toEqual({ enabled: true })
    expect(resolved!.capabilities.audio_transcription).toEqual({ enabled: true })
    // /tts 必须原样保留：该上游的 /v1/tts 是 404
    expect(resolveCapabilityEndpoint(resolved!, 'audio_speech')).toBe('/tts')
    expect(resolveCapabilityEndpoint(resolved!, 'audio_transcription')).toBe(
      DEFAULT_CAPABILITY_ENDPOINTS.audio_transcription,
    )
  })

  it('picks the transport-protocol key as baseUrl source even when JSONB reorders keys', () => {
    // 真实缺陷：Postgres 的 jsonb 按字母序存储键，读回时 `tts` 排在 `openai` 之前。
    // 只用「映射到同一传输协议」的模糊匹配会误选 tts，把 baseUrl 取成
    // `https://a.example` 而不是 `https://a.example/v1`——请求会打到错路径。
    const reordered = {
      tts: { baseUrl: 'https://a.example', enabled: true, endpoint: '/tts' },
      openai: { baseUrl: 'https://a.example/v1', enabled: true },
    }
    const resolved = resolveProviderProtocol(reordered)
    expect(resolved!.type).toBe('openai')
    expect(resolved!.baseUrl).toBe('https://a.example/v1')
    expect(resolved!.settings.baseUrl).toBe('https://a.example/v1')
    // 能力端点不受影响
    expect(resolveCapabilityEndpoint(resolved!, 'audio_speech')).toBe('/tts')
  })

  it('maps a JEV provider to the decision capability on a custom transport', () => {
    const resolved = resolveProviderProtocol({
      jev: { baseUrl: 'https://jev.bocha.cn', enabled: true, toolSchemaSanitization: false },
    })

    expect(resolved!.type).toBe('custom')
    expect(resolved!.baseUrl).toBe('https://jev.bocha.cn')
    expect(resolved!.capabilities.decision).toEqual({ enabled: true })
    // jev 不是 chat 传输，不该凭空获得 chat 能力
    expect(resolved!.capabilities.chat).toBeUndefined()
    expect(resolveCapabilityEndpoint(resolved!, 'decision')).toBe('/v1/decisions')
  })

  it('ignores disabled and empty-baseUrl protocols', () => {
    const resolved = resolveProviderProtocol({
      openai: { baseUrl: 'https://api.example/v1', enabled: true },
      anthropic: { baseUrl: 'https://api.example/a', enabled: false },
      gemini: { baseUrl: '', enabled: true },
    })
    expect(resolved!.type).toBe('openai')
    expect(resolved!.legacyProtocolKeys).toEqual(['openai'])
  })

  it('returns null when nothing usable is configured', () => {
    expect(resolveProviderProtocol(null)).toBeNull()
    expect(resolveProviderProtocol({})).toBeNull()
    expect(resolveProviderProtocol({ openai: { baseUrl: '', enabled: true } })).toBeNull()
    expect(resolveProviderProtocol({ openai: { baseUrl: 'x', enabled: false } })).toBeNull()
  })

  it('preserves protocol-level settings without leaking endpoint into them', () => {
    const resolved = resolveProviderProtocol({
      openai: {
        baseUrl: 'https://api.example/v1',
        enabled: true,
        toolSchemaSanitization: true,
        thinkingMapping: { enabled: true, mappings: { high: 'max' } },
      },
      tts: { baseUrl: 'https://api.example', enabled: true, endpoint: '/tts' },
    })
    expect(resolved!.settings.toolSchemaSanitization).toBe(true)
    expect(resolved!.settings.thinkingMapping).toEqual({ enabled: true, mappings: { high: 'max' } })
    // endpoint 属于能力，不属于协议设置
    expect(resolved!.settings.endpoint).toBeUndefined()
  })

  it('falls back to custom transport for unknown protocol keys', () => {
    const resolved = resolveProviderProtocol({
      acme_private: { baseUrl: 'https://acme.example/api', enabled: true },
    })
    expect(resolved!.type).toBe('custom')
    expect(resolved!.baseUrl).toBe('https://acme.example/api')
  })
})

describe('detectLegacyCapabilityProtocols', () => {
  it('flags configs still carrying capability-shaped protocol keys', () => {
    expect(detectLegacyCapabilityProtocols({ openai: { baseUrl: 'x', enabled: true } })).toEqual([])
    expect(
      detectLegacyCapabilityProtocols({
        openai: { baseUrl: 'x', enabled: true },
        tts: { baseUrl: 'x', enabled: true },
        jev: { baseUrl: 'x', enabled: true },
        asr: { baseUrl: 'x', enabled: true },
      }),
    ).toEqual(['asr', 'jev', 'tts'])
    expect(detectLegacyCapabilityProtocols(null)).toEqual([])
  })
})
