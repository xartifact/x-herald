import type { MessageRole, TransformerContext, StandardRequest } from '@xartifact/x-herald-shared'
import type { InstanceConfig } from '../../../../features/model-groups/db'

import { convertToOpenAIMessages } from './converters/message-converter'
import type { OpenAIRequest } from './types'
import { applyParameterTransforms, applyRequestInject } from '../../shared/parameter-transformer'
import { applyRoleMapping } from '../../shared/role-normalizer'
import { cleanSchemaForOpenAI } from '../../shared/schema-cleaner'
import { sanitizeToolSchema } from '../../shared/tool-schema-sanitizer'
/**
 * Adapt standard request to OpenAI format
 */
export async function adaptOpenAIRequest(
  request: StandardRequest,
  ctx: TransformerContext,
): Promise<{ body: unknown; url?: string; headers?: Record<string, string> }> {
  let transformedRequest = request
  const roleMapping = ctx.instanceConfig?.roleMapping as Record<string, MessageRole> | undefined
  if (roleMapping) {
    transformedRequest = applyRoleMapping(transformedRequest, roleMapping)
  }
  const paramTransforms = ctx.instanceConfig?.parameterTransforms as
    | InstanceConfig['parameterTransforms']
    | undefined
  if (paramTransforms) {
    transformedRequest = applyParameterTransforms(transformedRequest, paramTransforms, ctx)
  }

  // 实例显式映射优先。同协议保留客户端字段，跨协议沿用 max_tokens。
  const configuredField = ctx.instanceConfig?.maxTokensField
  const maxTokensField =
    configuredField === 'max_completion_tokens' || configuredField === 'max_tokens'
      ? configuredField
      : (request.metadata?.originalMaxTokensField ?? 'max_tokens')

  const openaiReq: OpenAIRequest = {
    model: transformedRequest.model,
    messages: convertToOpenAIMessages(transformedRequest.messages),
    temperature: transformedRequest.temperature,
    [maxTokensField]: transformedRequest.max_tokens,
    top_p: transformedRequest.top_p,
    thinking: transformedRequest.thinking,
    logprobs: transformedRequest.logprobs,
    top_logprobs: transformedRequest.top_logprobs,
    frequency_penalty: transformedRequest.frequency_penalty,
    presence_penalty: transformedRequest.presence_penalty,
    stream: transformedRequest.stream,
    stream_options: transformedRequest.stream_options,
    stop: transformedRequest.stop,
    seed: transformedRequest.seed,
  }

  if (transformedRequest.tools?.length) {
    const schemaCfg = ctx.instanceConfig?.schemaConfig as Record<string, unknown> | undefined
    const schemaConfig = schemaCfg
      ? {
          cleanEnabled: (schemaCfg.cleanEnabled ?? true) as boolean,
          preserveFields: schemaCfg.preserveFields as string[] | undefined,
          additionalBannedFields: schemaCfg.additionalBannedFields as string[] | undefined,
        }
      : undefined
    const sanitizeSchema = ctx.provider?.protocols?.openai?.toolSchemaSanitization ?? false

    openaiReq.tools = transformedRequest.tools.map(({ _passthrough: _, ...tool }) => {
      if (!tool.function) return tool
      let parameters = tool.function.parameters
      if (parameters) {
        parameters = cleanSchemaForOpenAI(parameters, schemaConfig) as typeof parameters
        if (sanitizeSchema) parameters = sanitizeToolSchema(parameters) as typeof parameters
      }
      return { ...tool, function: { ...tool.function, parameters } }
    })

    if (transformedRequest.tool_choice) {
      openaiReq.tool_choice = transformedRequest.tool_choice
    }
  }

  if (transformedRequest.response_format) {
    openaiReq.response_format = transformedRequest.response_format
  }

  if (transformedRequest.output_config) {
    openaiReq.response_format = {
      type: transformedRequest.output_config.type,
      schema: transformedRequest.output_config.schema,
    }
  }

  if (transformedRequest.reasoning?.effort) {
    openaiReq.reasoning_effort = transformedRequest.reasoning.effort
  }

  if (ctx.instanceConfig?.parameterMapping) {
    for (const [param, config] of Object.entries(ctx.instanceConfig.parameterMapping)) {
      if (config.default !== undefined && openaiReq[param as keyof OpenAIRequest] === undefined) {
        ;(openaiReq as unknown as Record<string, unknown>)[param] = config.default
      }
    }
  }

  // Kimi 等 thinking 模型要求 history 中每条 assistant 消息必须有 reasoning_content。
  // 这里只兜底"客户端自己就没保留该字段"这一种丢失路径（比如客户端用的 SDK/本地会话状态
  // 不认识 reasoning_content，多轮对话里自己弄丢了）——x-herald 收到的请求从一开始就没有它，
  // 只能补空字符串通过上游校验，没法凭空恢复真实内容。
  // 另一种丢失路径（跨协议转换时 x-herald 自己把已收到的 reasoning_content 弄丢）不归这里管，
  // 属于协议转换器的正确性问题，见 openai/converters/message-converter.ts 的
  // convertMessages/convertToOpenAIMessages。
  if (ctx.instanceConfig?.patchMissingReasoningContent) {
    openaiReq.messages = openaiReq.messages.map((msg) => {
      if (msg.role === 'assistant' && !msg.reasoning_content) {
        return { ...msg, reasoning_content: '' }
      }
      return msg
    })
  }

  const requestInject = ctx.instanceConfig?.requestInject as Record<string, unknown> | undefined
  const body = applyRequestInject(openaiReq as unknown as Record<string, unknown>, requestInject)

  return {
    body,
    headers: {
      'Content-Type': 'application/json',
    },
  }
}
