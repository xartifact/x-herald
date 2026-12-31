import type { ModelType } from './model-types'

/**
 * Capability catalogue — single source of truth for the three-layer override model:
 *
 *   provider  <  model group  <  model instance      (later layer wins, per field)
 *
 * Every layer stores a *sparse* `CapabilityValues`: a field that is absent means
 * "no override at this layer". With nothing configured anywhere, nothing is
 * overridden and the gateway stays transparent (an unset capability never rejects
 * a request; only an explicit `false` does).
 *
 * Which capabilities make sense depends on the instance's model type (an embedding
 * model has no streaming / tool calling / vision). `MODEL_TYPE_CAPABILITIES` is the
 * only place that encodes this; editing it changes forms, validation and routing.
 */
export const CAPABILITY_DEFINITIONS = [
  { key: 'streaming', kind: 'boolean', labelZh: '流式输出', labelEn: 'Streaming' },
  { key: 'functionCalling', kind: 'boolean', labelZh: '函数调用', labelEn: 'Function Calling' },
  { key: 'vision', kind: 'boolean', labelZh: '视觉输入', labelEn: 'Vision Input' },
  { key: 'jsonMode', kind: 'boolean', labelZh: 'JSON 模式', labelEn: 'JSON Mode' },
  { key: 'reasoning', kind: 'boolean', labelZh: '推理', labelEn: 'Reasoning' },
  { key: 'codeInterpreter', kind: 'boolean', labelZh: '代码解释器', labelEn: 'Code Interpreter' },
  { key: 'webSearch', kind: 'boolean', labelZh: '联网搜索', labelEn: 'Web Search' },
  { key: 'maxTokens', kind: 'number', labelZh: '最大输出 Tokens', labelEn: 'Max Output Tokens' },
  { key: 'contextWindow', kind: 'number', labelZh: '上下文窗口', labelEn: 'Context Window' },
] as const

export type CapabilityDefinition = (typeof CAPABILITY_DEFINITIONS)[number]
export type CapabilityKey = CapabilityDefinition['key']
export type BooleanCapabilityKey = Extract<CapabilityDefinition, { kind: 'boolean' }>['key']
export type NumberCapabilityKey = Extract<CapabilityDefinition, { kind: 'number' }>['key']

/** Sparse capability values: absent key = not overridden at this layer. */
export type CapabilityValues = Partial<
  Record<BooleanCapabilityKey, boolean> & Record<NumberCapabilityKey, number>
>

export type CapabilitySource = 'provider' | 'group' | 'instance'

const CHAT_CAPABILITIES = [
  'streaming',
  'functionCalling',
  'vision',
  'jsonMode',
  'reasoning',
  'codeInterpreter',
  'webSearch',
  'maxTokens',
  'contextWindow',
] as const satisfies readonly CapabilityKey[]

/**
 * Capabilities applicable to each model type. Types absent from a list have no
 * such capability: it is hidden in forms, rejected on write and never resolved.
 */
export const MODEL_TYPE_CAPABILITIES: Record<ModelType, readonly CapabilityKey[]> = {
  text_generation: CHAT_CAPABILITIES,
  multimodal: CHAT_CAPABILITIES,
  code: CHAT_CAPABILITIES.filter((k) => k !== 'vision'),
  adjudication: ['contextWindow'],
  image_generation: [],
  video_generation: [],
  embedding: ['contextWindow'],
  rerank: ['contextWindow'],
  speech_to_text: [],
  text_to_speech: [],
  moderation: ['contextWindow'],
}

/** Model types a model-group category can hold; used to filter the group capability form. */
export const GROUP_CATEGORY_MODEL_TYPES: Record<string, readonly ModelType[]> = {
  chat: ['text_generation', 'multimodal', 'code'],
  embedding: ['embedding', 'rerank'],
  image: ['image_generation', 'video_generation'],
  audio: ['speech_to_text', 'text_to_speech'],
  asr: ['speech_to_text'],
  tts: ['text_to_speech'],
  system_one: ['adjudication'],
}

const ALL_CAPABILITY_KEYS: readonly CapabilityKey[] = CAPABILITY_DEFINITIONS.map((d) => d.key)

/** Applicable capability keys for a model type. Unknown types are permissive (all keys). */
export function applicableCapabilityKeys(modelType: string): readonly CapabilityKey[] {
  return MODEL_TYPE_CAPABILITIES[modelType as ModelType] ?? ALL_CAPABILITY_KEYS
}

export function isCapabilityApplicable(modelType: string, key: CapabilityKey): boolean {
  return applicableCapabilityKeys(modelType).includes(key)
}

/** Union of applicable keys over every model type a group category can hold. Unknown category = all keys. */
export function applicableCapabilityKeysForCategory(category: string): readonly CapabilityKey[] {
  const types = GROUP_CATEGORY_MODEL_TYPES[category]
  if (!types) return ALL_CAPABILITY_KEYS
  return ALL_CAPABILITY_KEYS.filter((key) => types.some((t) => isCapabilityApplicable(t, key)))
}

export interface ResolvedCapabilities {
  /** Effective sparse values after layering and type filtering. */
  values: CapabilityValues
  /** Which layer supplied each effective value. */
  sources: Partial<Record<CapabilityKey, CapabilitySource>>
}

const LAYER_ORDER = ['provider', 'group', 'instance'] as const

/**
 * Resolve effective capabilities for one instance.
 *
 * Per field the highest layer that sets it wins. Layers are read defensively
 * (jsonb may hold extras such as `cost`/`headers` or malformed values): only known
 * keys of the right type are considered — booleans as-is, numbers when finite and > 0.
 * Keys not applicable to `modelType` are dropped entirely.
 */
export function resolveCapabilities(
  modelType: string,
  layers: { provider?: unknown; group?: unknown; instance?: unknown },
): ResolvedCapabilities {
  const values: Record<string, boolean | number> = {}
  const sources: Partial<Record<CapabilityKey, CapabilitySource>> = {}
  for (const def of CAPABILITY_DEFINITIONS) {
    if (!isCapabilityApplicable(modelType, def.key)) continue
    for (const source of LAYER_ORDER) {
      const layer = layers[source]
      const value =
        layer && typeof layer === 'object' ? (layer as Record<string, unknown>)[def.key] : undefined
      const valid =
        def.kind === 'boolean'
          ? typeof value === 'boolean'
          : typeof value === 'number' && Number.isFinite(value) && value > 0
      if (!valid) continue
      values[def.key] = value as boolean | number
      sources[def.key] = source
    }
  }
  return { values: values as CapabilityValues, sources }
}

/**
 * Validate a sparse capability object written to any layer: only known keys, with
 * the right primitive type. Returns an error message, or null when valid. Extra keys
 * are ignored (group capabilities legitimately carry `cost` / `headers` / ...).
 */
export function validateCapabilityValues(raw: unknown): string | null {
  if (raw === null || raw === undefined) return null
  if (typeof raw !== 'object' || Array.isArray(raw)) return 'capabilities must be an object'
  const record = raw as Record<string, unknown>
  for (const def of CAPABILITY_DEFINITIONS) {
    const value = record[def.key]
    if (value === undefined) continue
    if (def.kind === 'boolean' && typeof value !== 'boolean') {
      return `capability '${def.key}' must be a boolean`
    }
    if (
      def.kind === 'number' &&
      !(typeof value === 'number' && Number.isFinite(value) && value > 0)
    ) {
      return `capability '${def.key}' must be a positive number`
    }
  }
  return null
}
