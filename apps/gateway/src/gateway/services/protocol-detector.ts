/**
 * 检测请求协议类型
 * @param path 请求路径
 * @param body 请求体
 * @param headers 请求头（可选，用于更精确的检测）
 */
export function detectProtocol(
  path: string,
  body: unknown,
  headers?: Headers,
): 'openai' | 'anthropic' {
  // 1. 优先检查显式协议头
  if (headers) {
    const protocolHeader = headers.get('x-protocol-type')
    if (protocolHeader === 'anthropic') return 'anthropic'
    if (protocolHeader === 'openai') return 'openai'
  }

  // 2. 根据路径判断
  if (path.includes('/v1/chat/completions')) return 'openai'
  if (path.includes('/v1/messages')) return 'anthropic'

  // 3. 改进的启发式检测
  const req = body as Record<string, unknown>
  if (req && typeof req === 'object') {
    // Anthropic 特有：system 作为顶层字段
    if (typeof req.system === 'string' && 'max_tokens' in req) {
      return 'anthropic'
    }

    // Anthropic 特有：messages 数组中的 role 只能是 user/assistant/tool
    if (Array.isArray(req.messages)) {
      const messages = req.messages as Array<{ role?: string }>
      const hasSystem = messages.some((m) => m.role === 'system')
      const hasTool = messages.some((m) => m.role === 'tool' || m.role === 'tool_use')
      const validAnthropicRoles = ['user', 'assistant', 'tool']
      const allValidRoles = messages.every((m) =>
        m.role ? validAnthropicRoles.includes(m.role) : true,
      )

      // 如果没有 system 角色，但有 tool 相关角色，可能是 Anthropic
      if (!hasSystem && hasTool && allValidRoles && 'max_tokens' in req) {
        return 'anthropic'
      }
    }

    // OpenAI 特有字段
    if ('seed' in req || 'max_completion_tokens' in req) {
      return 'openai'
    }

    // Anthropic 特有字段组合
    if ('max_tokens' in req && !('temperature' in req) && !('top_p' in req)) {
      return 'anthropic'
    }
  }

  // 默认 OpenAI
  return 'openai'
}

/**
 * 解析供应商协议：**只接受与客户端协议一致的那一个**。
 *
 * 为什么不跨协议降级：网关是透明代理，替客户端更换协议等于改变了请求语义——
 * 客户端按 Anthropic 契约发请求、以为收到 Anthropic 响应，而实际链路已是
 * OpenAI。此前这里会「次选其他可用协议」并在失败时返回 500，客户端既得不到
 * 正确结果，也看不出原因。
 *
 * 返回 `null` 表示该供应商不提供客户端所用的协议，调用方应返回 400
 * `protocol_error` 并指明供应商支持的协议。
 */
export function getProviderProtocol(
  clientProtocol: 'openai' | 'anthropic',
  provider: {
    protocols?:
      | Record<string, { enabled?: boolean }>
      | Partial<Record<string, { enabled?: boolean }>>
  },
): 'openai' | 'anthropic' | null {
  if (!provider.protocols?.[clientProtocol]?.enabled) return null
  return clientProtocol
}

/**
 * 供应商已启用的协议列表（供 `protocol_error` 提示客户端）。
 */
export function listEnabledProtocols(provider: {
  protocols?: Record<string, { enabled?: boolean }> | Partial<Record<string, { enabled?: boolean }>>
}): string[] {
  const protocols = provider.protocols ?? {}
  return Object.entries(protocols)
    .filter(([, config]) => config?.enabled)
    .map(([name]) => name)
    .toSorted()
}

/**
 * 获取 Provider 的 API URL
 */
export function getProviderUrl(
  provider: {
    protocols?:
      | Record<string, { enabled?: boolean; baseUrl?: string }>
      | Partial<Record<string, { enabled?: boolean; baseUrl?: string }>>
  },
  protocol: 'openai' | 'anthropic' | 'jev' | 'asr' | 'tts',
): string | null {
  const config = provider.protocols?.[protocol]
  if (!config?.enabled || !config.baseUrl) return null
  return config.baseUrl
}

/** 音频端点缺省值：上游未在 provider.protocols 里配置 endpoint 时使用 */
export const DEFAULT_AUDIO_ENDPOINTS = {
  asr: '/v1/audio/transcriptions',
  tts: '/v1/audio/speech',
} as const

/**
 * 解析音频上游端点。
 *
 * 音频上游多为自有 HTTP 契约（whisper-server 的 `/inference`、sherpa 的自定义路径），
 * 因此 `endpoint` 优先；缺省时回落到 OpenAI 兼容路径。非音频协议忽略该字段。
 */
export function getAudioEndpoint(
  provider: {
    protocols?: Partial<Record<string, { endpoint?: string }>> | Record<string, unknown>
  },
  protocol: 'asr' | 'tts',
): string {
  const protocolConfig = provider.protocols?.[protocol]
  const configured =
    protocolConfig && typeof protocolConfig === 'object' && 'endpoint' in protocolConfig
      ? protocolConfig.endpoint
      : undefined
  const endpoint = typeof configured === 'string' ? configured.trim() : ''
  return endpoint || DEFAULT_AUDIO_ENDPOINTS[protocol]
}

/**
 * 获取协议对应的端点
 */
export function getEndpoint(protocol: string, _isStreaming: boolean): string {
  switch (protocol) {
    case 'openai':
      return '/v1/chat/completions'
    case 'anthropic':
      return '/v1/messages'
    case 'asr':
      return DEFAULT_AUDIO_ENDPOINTS.asr
    case 'tts':
      return DEFAULT_AUDIO_ENDPOINTS.tts
    default:
      return '/v1/chat/completions'
  }
}
