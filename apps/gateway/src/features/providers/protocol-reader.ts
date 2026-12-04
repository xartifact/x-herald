/**
 * 供应商协议字段的**统一读取层**（迁移阶段 3）。
 *
 * 阶段 2 之后，一行 provider 可能处于三种状态：
 *
 *   1. 旧形状：只有 `protocols`（`capabilities` 为 NULL）
 *   2. 双写：`protocols` + `capabilities` 都正确
 *   3. 新形状：将来只写 `capabilities`
 *
 * 本模块把三者收敛成一个读取接口，调用点不需要知道数据是哪个阶段写的。
 *
 * 为什么不逐个改调用点：`getProviderUrl` / `getAudioEndpoint` 被 12 处引用，
 * 分布在 chat、messages、embeddings、audio、system-one 五条链路。逐点改会让
 * 迁移期间出现"部分链路读新列、部分读旧列"的不一致状态——那种状态下的 bug
 * 只在特定协议组合下复现，最难排查。
 *
 * 优先级：`capabilities` 非空时优先（它是写入时的归一结果），否则回落到
 * `protocols`。两者都有但冲突时以 `capabilities` 为准，因为它是较新的写入。
 */
import type { ProviderCapability, ResolvedProviderProtocol } from '@xartifact/x-herald-shared'
import { resolveProviderProtocol } from '@xartifact/x-herald-shared'

/**
 * provider 行里与本模块相关的最小形状。
 *
 * `protocols` 用宽松的索引签名：调用点传的是 drizzle 推断出的
 * `Partial<Record<string, ExtendedProtocolConfig>>`，收窄成精确形状会让
 * 所有调用点都要做一次断言。
 */
export interface ProviderProtocolFields {
  protocols?: Record<
    string,
    { enabled?: boolean; baseUrl?: string; endpoint?: string } | undefined
  > | null
  capabilities?: ResolvedProviderProtocol | null
}

/**
 * 取得归一后的协议视图；不可用时返回 null（调用方应报配置错误）。
 *
 * 已写入 `capabilities` 的行直接用它，避免每次请求重复归一；
 * 旧行现场归一，保证迁移期间行为一致。
 */
export function readProviderProtocol(
  provider: ProviderProtocolFields,
): ResolvedProviderProtocol | null {
  if (provider.capabilities) return provider.capabilities
  return resolveProviderProtocol((provider.protocols ?? null) as Record<string, never> | null)
}

/** 旧的音频协议名 → 新能力名 */
const AUDIO_PROTOCOL_TO_CAPABILITY = {
  asr: 'audio_transcription',
  tts: 'audio_speech',
} as const satisfies Record<string, ProviderCapability>

/** 新能力名 → 旧音频协议名（用于从新旧两种数据源读取） */
const CAPABILITY_TO_AUDIO_PROTOCOL = {
  audio_transcription: 'asr',
  audio_speech: 'tts',
} as const

/**
 * 读取某传输协议的 baseUrl。
 *
 * 兼容旧形状：`protocols.<protocol>.baseUrl`。
 * 兼容新形状：归一视图里的 `baseUrl`（主传输协议的那一份），
 * 以及能力型协议（asr/tts）自带的 baseUrl——它们可能指向与主传输
 * 不同的地址（如 llama.cpp 的 tts 走根路径而非 /v1）。
 */
export function readProtocolBaseUrl(
  provider: ProviderProtocolFields,
  protocol: 'openai' | 'anthropic' | 'gemini' | 'jev' | 'asr' | 'tts',
): string | null {
  /*
   * 新旧优先级：**已写入的 `capabilities` 优先**，只有它缺失（NULL，即尚未
   * 双写/回填的旧行）时才回落到 `protocols`。
   *
   * 反过来先读 protocols 会有两个问题：
   *   - 新写入意图被旧列否决：写入方更新了 capabilities，读取却拿旧值；
   *   - asr/tts 会读到各自的旧 baseUrl，而新模型的语义是「主 baseUrl + 能力端点」，
   *     两者不一致时请求会打到旧地址。
   */
  if (provider.capabilities) {
    return readBaseUrlFromNormalized(provider.capabilities, protocol)
  }

  const legacy = provider.protocols?.[protocol]
  if (legacy?.enabled && legacy.baseUrl) return legacy.baseUrl

  // 旧行但没有该协议键：仍可能通过其他键归一出来（如 tts 映射到 openai 传输）
  const resolved = readProviderProtocol(provider)
  if (!resolved) return null
  return readBaseUrlFromNormalized(resolved, protocol)
}

/** 从归一视图里取某协议/能力的 baseUrl */
function readBaseUrlFromNormalized(
  resolved: ResolvedProviderProtocol,
  protocol: 'openai' | 'anthropic' | 'gemini' | 'jev' | 'asr' | 'tts',
): string | null {
  // 能力型协议：只要该能力启用，就用主 baseUrl（端点由能力绑定单独提供）
  const capability =
    protocol === 'asr' || protocol === 'tts' ? AUDIO_PROTOCOL_TO_CAPABILITY[protocol] : null
  if (capability && resolved.capabilities[capability]?.enabled) {
    return resolved.baseUrl
  }

  // 传输协议：类型匹配即返回主 baseUrl
  if (protocol === resolved.type) return resolved.baseUrl
  // jev 是 decision 能力的旧名；openai 同时覆盖 chat
  if (protocol === 'jev' && resolved.capabilities.decision?.enabled) return resolved.baseUrl
  if (protocol === 'openai' && resolved.capabilities.chat?.enabled) return resolved.baseUrl

  return null
}

/**
 * 读取某音频能力的端点路径。
 *
 * 旧形状读 `protocols.<asr|tts>.endpoint`；新形状读能力绑定里的 `endpoint`。
 * 都没配时返回 null，由调用方回落到能力默认端点。
 */
export function readAudioEndpoint(
  provider: ProviderProtocolFields,
  protocol: 'asr' | 'tts',
): string | null {
  const legacy = provider.protocols?.[protocol]
  const legacyEndpoint = legacy && typeof legacy.endpoint === 'string' ? legacy.endpoint.trim() : ''
  if (legacyEndpoint) return legacyEndpoint

  const resolved = readProviderProtocol(provider)
  if (!resolved) return null
  const binding = resolved.capabilities[AUDIO_PROTOCOL_TO_CAPABILITY[protocol]]
  const endpoint = typeof binding?.endpoint === 'string' ? binding.endpoint.trim() : ''
  return endpoint || null
}

/** 该 provider 是否声明了某能力（新旧两种形状都认） */
export function providerSupportsCapability(
  provider: ProviderProtocolFields,
  capability: ProviderCapability,
): boolean {
  // 旧形状：能力型协议键直接可用
  const legacyKey =
    capability === 'audio_transcription'
      ? 'asr'
      : capability === 'audio_speech'
        ? 'tts'
        : capability === 'decision'
          ? 'jev'
          : null
  if (legacyKey) {
    const legacy = provider.protocols?.[legacyKey]
    if (legacy?.enabled && legacy.baseUrl) return true
  }

  return readProviderProtocol(provider)?.capabilities[capability]?.enabled === true
}

/** 供调用方从旧协议名取对应能力名（避免各处重复写映射） */
export function audioProtocolToCapability(
  protocol: 'asr' | 'tts',
): (typeof AUDIO_PROTOCOL_TO_CAPABILITY)['asr' | 'tts'] {
  return AUDIO_PROTOCOL_TO_CAPABILITY[protocol]
}

/** 反向映射：能力名 → 旧音频协议名 */
export function capabilityToAudioProtocol(
  capability: 'audio_transcription' | 'audio_speech',
): 'asr' | 'tts' {
  return CAPABILITY_TO_AUDIO_PROTOCOL[capability]
}
