import type { CapabilityValues } from '@xartifact/x-herald-shared'

export interface ProtocolOption {
  value: string
  label: string
  defaultUrl: string
  /** 该协议的默认上游端点（音频协议用；其他协议留空） */
  defaultEndpoint?: string
}

export interface ProtocolFormValue {
  /** 未启用或表单未初始化时为 undefined */
  enabled?: boolean
  baseUrl?: string
  endpoint?: string
  toolSchemaSanitization?: boolean
}

export interface ProviderFormData {
  name: string
  apiKey?: string
  /** 供应商级能力默认值（稀疏）：缺省字段 = 不覆盖 */
  capabilityDefaults?: CapabilityValues
  enabled: boolean
  protocols: Partial<
    Record<'openai' | 'anthropic' | 'gemini' | 'jev' | 'asr' | 'tts', ProtocolFormValue>
  >
}
