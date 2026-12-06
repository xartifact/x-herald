/**
 * capabilities 归一化。
 *
 * 网关对 capabilities 采用「稀疏覆盖」语义：CLI 与导入接口允许只提交
 * 关心的字段（`{"streaming": true}`），未提交的位由供应商/实例继承。
 * 因此库里的值**可能是部分对象**，不能按全字段类型直接解引用。
 *
 * 三处消费方都必须走这里，避免各写一套默认值：
 *   - 管理 API 写入前（createGroup / updateGroup / config 导入）
 *   - 管理前端读取后（卡片、表单回填）
 *   - `/v1/models` 投影
 */

import type { ModelCapabilities } from '../types/model-group'

/** `ModelCapabilities` 的全字段形态：可直接解引用。 */
export type NormalizedModelCapabilities = ModelCapabilities & {
  streaming: boolean
  functionCalling: boolean
  vision: boolean
  jsonMode: boolean
  maxTokens: number
  contextWindow: number
}

/** 与 `createGroup` 的历史默认值保持一致，避免同一份数据两套解释。 */
export const DEFAULT_MODEL_CAPABILITIES: NormalizedModelCapabilities = {
  streaming: true,
  functionCalling: false,
  vision: false,
  jsonMode: false,
  maxTokens: 4096,
  contextWindow: 8192,
}

function readBoolean(source: Record<string, unknown>, key: string, fallback: boolean): boolean {
  const value = source[key]
  if (typeof value === 'boolean') return value
  if (value === 'true') return true
  if (value === 'false') return false
  return fallback
}

/** 非负数才被采纳；`0` 是合法值（表示未知/不限），负数与 NaN 回落。 */
function readCount(source: Record<string, unknown>, keys: string[], fallback: number): number {
  for (const key of keys) {
    const value = source[key]
    const num = typeof value === 'string' ? Number(value) : value
    if (typeof num === 'number' && Number.isFinite(num) && num >= 0) return num
  }
  return fallback
}

/**
 * 把任意稀疏/缺失/类型错误的能力声明补成全字段。
 *
 * 布尔位缺失时用 `DEFAULT_MODEL_CAPABILITIES` 的值，数值位支持
 * `maxTokens` / `max_output_tokens` / `maxOutputTokens` 三种历史拼写。
 */
export function normalizeModelCapabilities(raw: unknown): NormalizedModelCapabilities {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ...DEFAULT_MODEL_CAPABILITIES }
  }
  const source = raw as Record<string, unknown>
  const d = DEFAULT_MODEL_CAPABILITIES
  const normalized: NormalizedModelCapabilities = {
    ...source,
    streaming: readBoolean(source, 'streaming', d.streaming),
    functionCalling: readBoolean(source, 'functionCalling', d.functionCalling),
    vision: readBoolean(source, 'vision', d.vision),
    jsonMode: readBoolean(source, 'jsonMode', d.jsonMode),
    maxTokens: readCount(
      source,
      ['maxTokens', 'maxOutputTokens', 'max_output_tokens'],
      d.maxTokens,
    ),
    contextWindow: readCount(source, ['contextWindow', 'context_window'], d.contextWindow),
  }
  return normalized
}
