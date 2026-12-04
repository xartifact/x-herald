/**
 * 传输协议与能力的分离模型。
 *
 * 背景：旧的 `protocols` 字典把三个正交维度塞在一起——
 *   - 传输协议（openai / anthropic / gemini）：决定鉴权头、错误信封、流式格式
 *   - 业务契约（jev）：有专用端点与载荷语义，本质是能力的一种实现
 *   - 能力（asr / tts）：同一传输协议下的不同端点，根本不是协议
 *
 * 结果是用户被迫给同一台 llama.cpp 配两份 baseUrl（openai 一份、tts 一份），
 * 而 `!supportsEndpoint` 这类互斥判断也让 UI 语义错乱。
 *
 * 本模块按 litellm 的三层模型重构（`llms/base_llm/<capability>/` 与
 * `llms/<provider>/` 正交，provider × endpoint 是布尔矩阵）：
 *
 *   传输协议（单一）× 能力（集合）× 实现（provider 声明）
 *
 * 迁移分阶段：本文件先提供**只读归一**，旧数据无需迁移即可按新模型消费。
 */
import type { ExtendedProtocolConfig } from './provider'

/** 传输协议：决定「怎么收发 HTTP」。一个 provider 只应有一个。 */
export const TRANSPORT_PROTOCOLS = ['openai', 'anthropic', 'gemini', 'custom'] as const
export type TransportProtocol = (typeof TRANSPORT_PROTOCOLS)[number]

/**
 * 能力：决定「能做什么」。
 *
 * 命名对齐 litellm 的 model `mode`（`audio_speech` / `audio_transcription` /
 * `decisions` / `image_generation`），便于两边概念直接对应。
 */
export const PROVIDER_CAPABILITIES = [
  'chat',
  'embedding',
  'decision',
  'image_generation',
  'video_generation',
  'audio_transcription',
  'audio_speech',
] as const
export type ProviderCapability = (typeof PROVIDER_CAPABILITIES)[number]

/**
 * 某个 provider 对某能力的实现声明。
 *
 * 只写**与默认不同**的部分：端点覆盖、以及少数能力差异标志
 * （对应 litellm `BaseDecisionsConfig` 的 `supports_images` 等）。
 */
export interface CapabilityBinding {
  enabled: boolean
  /** 覆盖该能力的默认端点路径；缺省按能力查表 */
  endpoint?: string
  /** 上游支持图片输入 */
  supportsImages?: boolean
  /** 上游接受 JSON 结构化输入 */
  supportsJsonInput?: boolean
}

/** 归一后的 provider 协议视图 */
export interface ResolvedProviderProtocol {
  type: TransportProtocol
  baseUrl: string
  /** 显式声明的能力；未列出的能力由模型目录决定 */
  capabilities: Partial<Record<ProviderCapability, CapabilityBinding>>
  /** 原样保留的协议级设置（thinkingMapping / toolSchemaSanitization …） */
  settings: ExtendedProtocolConfig
  /**
   * 归一前的原始协议键。用于排障与迁移核对：
   * 见到 `['openai', 'tts']` 就知道这条数据还没迁移。
   */
  legacyProtocolKeys: string[]
}

/** 能力 → 默认端点路径 */
export const DEFAULT_CAPABILITY_ENDPOINTS: Record<ProviderCapability, string> = {
  chat: '/v1/chat/completions',
  embedding: '/v1/embeddings',
  decision: '/v1/decisions',
  image_generation: '/v1/images/generations',
  video_generation: '/v1/videos',
  audio_transcription: '/v1/audio/transcriptions',
  audio_speech: '/v1/audio/speech',
}

/**
 * 旧协议键 → 能力。
 *
 * `jev` 映射为 `decision`：它是 /v1/systemone 这一决策契约的实现，
 * 与 OpenAI /v1/decisions 同类（题型同为 predicate/choice/score）。
 */
const LEGACY_PROTOCOL_TO_CAPABILITY: Record<string, ProviderCapability> = {
  asr: 'audio_transcription',
  tts: 'audio_speech',
  jev: 'decision',
}

/** 旧协议键 → 传输协议（决定 baseUrl 从哪里取、走哪套编解码） */
const LEGACY_PROTOCOL_TO_TRANSPORT: Record<string, TransportProtocol> = {
  openai: 'openai',
  anthropic: 'anthropic',
  gemini: 'gemini',
  jev: 'custom',
  asr: 'openai',
  tts: 'openai',
}

/** 传输协议优先级：同一 provider 有多个时，取第一个可用作主协议 */
const TRANSPORT_PRIORITY: TransportProtocol[] = ['openai', 'anthropic', 'gemini', 'custom']

function isEnabled(value: { enabled?: boolean } | undefined): boolean {
  return value?.enabled === true
}

/**
 * 把旧的 `protocols` 字典归一成新模型（只读，不修改入参）。
 *
 * 归一规则：
 *  1. 主传输协议 = 优先级最高的已启用协议，其 baseUrl 成为 provider 的 baseUrl。
 *  2. `asr` / `tts` / `jev` 转成对应能力绑定，并保留其 `endpoint`
 *     （`/tts` 这类非标准路径必须原样保留，否则会拼错地址）。
 *  3. 未启用或只有 baseUrl 空串的协议直接丢弃。
 *
 * 返回 `null` 表示该 provider 没有任何可用协议（调用方应报配置错误）。
 */
export function resolveProviderProtocol(
  protocols: Record<string, ExtendedProtocolConfig | undefined> | null | undefined,
): ResolvedProviderProtocol | null {
  if (!protocols) return null

  const entries = Object.entries(protocols).filter(
    ([, config]) => isEnabled(config) && typeof config?.baseUrl === 'string' && config.baseUrl,
  )
  if (entries.length === 0) return null

  const legacyProtocolKeys = entries.map(([key]) => key).toSorted()

  // 主传输协议：按优先级取第一个。名字本身就是传输协议的键优先
  // （同样是为了不被 JSONB 的 alphabet 重排序误导）。
  let type: TransportProtocol | null = null
  for (const candidate of TRANSPORT_PRIORITY) {
    const direct = entries.find(([key]) => key === candidate)
    if (direct) {
      type = candidate
      break
    }
  }
  if (!type) {
    for (const candidate of TRANSPORT_PRIORITY) {
      const viaCapability = entries.find(([key]) => LEGACY_PROTOCOL_TO_TRANSPORT[key] === candidate)
      if (viaCapability) {
        type = candidate
        break
      }
    }
  }
  if (!type) {
    // 全部是未知键：按自定义协议处理，避免静默丢弃用户配置
    type = 'custom'
  }

  /**
   * 选主配置来源。
   *
   * 必须先找**名字就等于传输协议**的键（`openai` 本身），再退到映射到该传输的
   * 能力键（`tts` 也映射到 openai 传输）。
   *
   * 这里曾有真实缺陷：只用 `LEGACY_PROTOCOL_TO_TRANSPORT[key] === type` 匹配，
   * 当 JSONB 把 key 重排成 `tts` 在前时（Postgres 按字母序存储），先命中的是
   * `tts`，于是 baseUrl 取到了 `https://a.example` 而不是 `.../v1`。
   * 对象字面量的测试看不出问题——只有从数据库读回才暴露。
   */
  const primaryKey =
    entries.find(([key]) => key === type)?.[0] ??
    entries.find(([key]) => LEGACY_PROTOCOL_TO_TRANSPORT[key] === type)?.[0]
  const fallbackEntry = entries[0]
  const primaryConfig = primaryKey ? protocols[primaryKey] : fallbackEntry?.[1]
  const baseUrl = primaryConfig?.baseUrl ?? ''
  if (!baseUrl) return null

  const capabilities: Partial<Record<ProviderCapability, CapabilityBinding>> = {}
  // 主传输协议天然支持 chat（除非它本身是能力键）
  const primaryLegacy = primaryKey ?? ''
  if (!LEGACY_PROTOCOL_TO_CAPABILITY[primaryLegacy]) {
    capabilities.chat = { enabled: true }
  }

  for (const [key, config] of entries) {
    const capability = LEGACY_PROTOCOL_TO_CAPABILITY[key]
    if (!capability) continue
    capabilities[capability] = {
      enabled: true,
      // 只保留显式覆盖；缺省走 DEFAULT_CAPABILITY_ENDPOINTS
      ...(config?.endpoint ? { endpoint: config.endpoint } : {}),
    }
  }

  // 协议级设置：保留 thinkingMapping / toolSchemaSanitization 等非形状字段
  const settings: ExtendedProtocolConfig = { ...(primaryConfig ?? { baseUrl, enabled: true }) }
  delete settings.endpoint

  return { type, baseUrl, capabilities, settings, legacyProtocolKeys }
}

/**
 * 判断一份协议配置是否需要迁移（仍含能力型协议键）。
 *
 * 供迁移脚本与运维巡检使用：返回空数组表示已是新形状。
 */
export function detectLegacyCapabilityProtocols(
  protocols: Record<string, ExtendedProtocolConfig | undefined> | null | undefined,
): string[] {
  if (!protocols) return []
  return Object.keys(protocols)
    .filter((key) => key in LEGACY_PROTOCOL_TO_CAPABILITY)
    .toSorted()
}

/** 解析某能力的实际端点：显式覆盖 > 能力默认值 */
export function resolveCapabilityEndpoint(
  protocol: ResolvedProviderProtocol,
  capability: ProviderCapability,
): string {
  return protocol.capabilities[capability]?.endpoint || DEFAULT_CAPABILITY_ENDPOINTS[capability]
}
