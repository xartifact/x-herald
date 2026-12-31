/**
 * Model types a model instance can be classified as. Describes *what the model
 * does* (output modality / role), independent of the wire protocol used to call it.
 *
 * `suggestedProtocol` pre-selects the protocol in the instance form; it is a hint,
 * never enforced.
 */
export const MODEL_TYPES = [
  {
    value: 'text_generation',
    labelZh: '文本生成',
    labelEn: 'Text Generation',
    descriptionZh: '对话与文本生成（GLM、Kimi、GPT、Claude 等）',
    descriptionEn: 'Chat and text completion (GLM, Kimi, GPT, Claude, ...)',
  },
  {
    value: 'multimodal',
    labelZh: '多模态理解',
    labelEn: 'Multimodal Understanding',
    descriptionZh: '图像 / 音频 / 视频输入的理解与问答',
    descriptionEn: 'Understanding image / audio / video input',
  },
  {
    value: 'code',
    labelZh: '代码生成',
    labelEn: 'Code Generation',
    descriptionZh: '面向代码补全与编程的模型',
    descriptionEn: 'Models specialised for code completion and programming',
  },
  {
    value: 'adjudication',
    labelZh: '裁决',
    labelEn: 'Adjudication',
    descriptionZh: '裁决 / 判定类模型（如 JEV System One）',
    descriptionEn: 'Judge / verdict models (e.g. JEV System One)',
    suggestedProtocol: 'jev',
  },
  {
    value: 'image_generation',
    labelZh: '图像生成',
    labelEn: 'Image Generation',
    descriptionZh: '文生图 / 图生图',
    descriptionEn: 'Text-to-image and image-to-image',
  },
  {
    value: 'video_generation',
    labelZh: '视频生成',
    labelEn: 'Video Generation',
    descriptionZh: '文生视频 / 图生视频',
    descriptionEn: 'Text-to-video and image-to-video',
  },
  {
    value: 'embedding',
    labelZh: '向量嵌入',
    labelEn: 'Embedding',
    descriptionZh: '文本向量化',
    descriptionEn: 'Text embeddings',
  },
  {
    value: 'rerank',
    labelZh: '重排序',
    labelEn: 'Rerank',
    descriptionZh: '检索结果重排序',
    descriptionEn: 'Reranking of retrieval results',
  },
  {
    value: 'speech_to_text',
    labelZh: '语音识别',
    labelEn: 'Speech-to-Text',
    descriptionZh: '语音转文字（ASR）',
    descriptionEn: 'Speech recognition (ASR)',
  },
  {
    value: 'text_to_speech',
    labelZh: '语音合成',
    labelEn: 'Text-to-Speech',
    descriptionZh: '文字转语音（TTS）',
    descriptionEn: 'Speech synthesis (TTS)',
  },
  {
    value: 'moderation',
    labelZh: '内容审核',
    labelEn: 'Moderation',
    descriptionZh: '内容安全与审核',
    descriptionEn: 'Content safety and moderation',
  },
] as const

export type ModelType = (typeof MODEL_TYPES)[number]['value']

export const MODEL_TYPE_VALUES = MODEL_TYPES.map((t) => t.value) as [ModelType, ...ModelType[]]

export const DEFAULT_MODEL_TYPE: ModelType = 'text_generation'

/** Protocols an instance can be bound to; mirrors `PROTOCOLS` / provider `protocols` keys. */
export const INSTANCE_PROTOCOL_VALUES = ['openai', 'anthropic', 'gemini', 'jev'] as const

export type InstanceProtocol = (typeof INSTANCE_PROTOCOL_VALUES)[number]

/** Bilingual display label, e.g. `文本生成 / Text Generation`. Unknown values pass through. */
export function modelTypeLabel(value: string): string {
  const entry = MODEL_TYPES.find((t) => t.value === value)
  return entry ? `${entry.labelZh} / ${entry.labelEn}` : value
}
