import { computeJsonDiff } from '@xartifact/x-herald-shared'

import logger from '../../../lib/logger'

import { getTransformer } from '../../transformer'
import { ProviderInvalidResponseError } from '../model-group-router'
import { logRequest } from '../log-service'
import type { ResponseHandlerParams } from './params'
import { enforceEmbeddingDimensions } from './embedding-dimensions'

import {
  extractProviderResponseHeaders,
  getClientNonStreamingHeaders,
  getClientStreamingHeaders,
  mergeResponseHeaders,
} from './shared'

function buildBaseLogParams(
  params: ResponseHandlerParams,
  responseTimeMs: number,
  providerResponseHeaders: Record<string, string>,
  mergedHeaders: Record<string, string>,
) {
  const {
    virtualKey,
    provider,
    resolvedModelName,
    originalModelName,
    mappingType,
    isMapped,
    requestHeaders,
    rawBody,
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    incomingProtocol,
    targetProtocol,
    startTime,
    preprocessEndTime,
    providerTtfbTime,
  } = params
  return {
    virtualKey,
    modelName: resolvedModelName || originalModelName,
    originalModelName,
    mappingType,
    isMapped,
    providerId: provider.id,
    providerName: provider.name,
    status: 'success' as const,
    statusCode: 200,
    responseTimeMs,
    requestHeaders,
    providerRequestHeaders: params.providerRequestHeaders,
    requestBody: rawBody,
    transformedRequestBody: params.transformedBody,
    standardRequestBody: params.standardRequestBody,
    providerResponseHeaders,
    clientResponseHeaders: mergedHeaders,
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    incomingProtocol,
    targetProtocol,
    conversationId: params.conversationId,
    clientType: params.clientType,
    logId: params.logId,
    attemptId: params.attemptId,
    gatewayOverheadMs: preprocessEndTime - startTime,
    providerTtfbMs: providerTtfbTime - preprocessEndTime,
    retryCount: params.retryCount,
    routingTrace: params.routingTrace,
  }
}

async function parseJsonSafely(
  response: Response,
  ctx: ResponseHandlerParams['ctx'],
  provider: ResponseHandlerParams['provider'],
): Promise<unknown> {
  // Read the body once: double-reading (e.g. clone.json() then response.text())
  // fails under Bun's fetch when the first read partially consumes the stream.
  const bodyText = await response.clone().text()
  try {
    return JSON.parse(bodyText) as unknown
  } catch (parseErr) {
    const reason = parseErr instanceof Error ? parseErr.message : String(parseErr)
    logger.error(
      {
        requestId: ctx.requestId,
        provider: provider.name,
        statusCode: response.status,
        contentType: response.headers.get('content-type'),
        bodyLength: bodyText.length,
        bodyPreview: bodyText.slice(0, 512),
      },
      'Provider returned non-JSON body for non-streaming request',
    )
    throw new ProviderInvalidResponseError(provider.name, response.status, reason)
  }
}

async function handleUnexpectedSSE(
  params: ResponseHandlerParams,
  response: Response,
): Promise<Response> {
  const { provider, originalModelName } = params
  logger.warn(
    { provider: provider.name, model: originalModelName },
    'Provider returned streaming response for non-streaming request, forwarding as stream',
  )
  const responseTimeMs = Date.now() - params.startTime
  const providerResponseHeaders = extractProviderResponseHeaders(response)
  const mergedHeaders = mergeResponseHeaders(
    getClientStreamingHeaders(providerResponseHeaders['content-type']),
    providerResponseHeaders,
  )
  logRequest({
    ...buildBaseLogParams(params, responseTimeMs, providerResponseHeaders, mergedHeaders),
    streaming: true,
  })
  return new Response(response.body, { headers: mergedHeaders })
}

async function handlePassthrough(
  params: ResponseHandlerParams,
  response: Response,
): Promise<Response> {
  const { c, ctx, provider, isMapped, originalModelName } = params
  const responseTimeMs = Date.now() - params.startTime
  const providerResponseHeaders = extractProviderResponseHeaders(response)
  const mergedHeaders = mergeResponseHeaders(
    getClientNonStreamingHeaders(),
    providerResponseHeaders,
  )
  const providerResponseData = (await parseJsonSafely(response, ctx, provider)) as Record<
    string,
    unknown
  >

  // 需求保障：客户端请求带 dimensions（matryoshka）时，确保响应向量长度恰好为目标维度。
  // 首选路径是后端原生支持并已截断（透传），此处兜底处理后端忽略 dimensions 的情况。
  // 纯增量：仅当请求体含 dimensions 且响应含 data[].embedding 时生效，chat 等其余路径不受影响。
  const alignedData = enforceEmbeddingDimensions(providerResponseData, params.rawBody)
  const responseBody = alignedData ?? providerResponseData
  // 透传路径此前不传 usage（embedding 等非流式响应必带 usage），导致每条请求
  // 都落入估算分支并刷「No usage information」告警。从透传响应体直接提取。
  const passthroughUsage = providerResponseData?.usage as
    | { prompt_tokens?: number; completion_tokens?: number }
    | undefined
  await logRequest({
    ...buildBaseLogParams(params, responseTimeMs, providerResponseHeaders, mergedHeaders),
    streaming: false,
    inputTokens: passthroughUsage?.prompt_tokens,
    outputTokens: passthroughUsage?.completion_tokens,
    providerResponseBody: providerResponseData,
    responseBody,
    providerResponseDiff: computeJsonDiff(responseBody, providerResponseData),
  })
  if (isMapped && originalModelName && responseBody?.model !== undefined)
    responseBody.model = originalModelName
  return c.json(responseBody)
}

async function handleTransformed(
  params: ResponseHandlerParams,
  response: Response,
): Promise<Response> {
  const { c, ctx, provider, incomingProtocol, targetProtocol, isMapped, originalModelName } = params

  if (!response.body) {
    logger.error(
      { requestId: ctx.requestId, provider: provider.name },
      'Provider returned response without body',
    )
    throw new ProviderInvalidResponseError(
      provider.name,
      response.status,
      'Provider returned empty response body',
    )
  }

  const contentType = response.headers.get('content-type') || ''
  if (!contentType.includes('json')) {
    logger.warn(
      {
        requestId: ctx.requestId,
        provider: provider.name,
        statusCode: response.status,
        contentType,
        targetProtocol,
      },
      'Provider returned non-JSON content-type for non-streaming request',
    )
    throw new ProviderInvalidResponseError(
      provider.name,
      response.status,
      `expected JSON content-type for ${targetProtocol}, got "${contentType || 'none'}"`,
    )
  }

  const providerResponseData = (await parseJsonSafely(response, ctx, provider)) as Record<
    string,
    unknown
  >
  if (providerResponseData.error) {
    logger.error(
      { requestId: ctx.requestId, provider: provider.name, error: providerResponseData.error },
      'Provider returned error response',
    )
    throw new Error(
      `Provider error: ${(providerResponseData.error as Record<string, unknown>)?.message || JSON.stringify(providerResponseData.error)}`,
    )
  }

  const ingressTransformer = getTransformer(targetProtocol)
  if (!ingressTransformer?.normalizeResponse)
    throw new Error(`No response normalizer for protocol: ${targetProtocol}`)
  const standardRes = await ingressTransformer.normalizeResponse(response, ctx)

  const egressTransformer = getTransformer(incomingProtocol)
  if (!egressTransformer?.adaptResponse)
    throw new Error(`No response adapter for protocol: ${incomingProtocol}`)
  const adaptedRes = await egressTransformer.adaptResponse(standardRes, ctx)
  const responseData = (await adaptedRes.json()) as Record<string, unknown>
  // Same-protocol adapters have a narrower response type than OpenAI providers.
  if (params.incomingProtocol === 'openai' && targetProtocol === 'openai') {
    for (const key of ['system_fingerprint', 'usage'])
      if (Object.hasOwn(providerResponseData, key)) responseData[key] = providerResponseData[key]
    const original = providerResponseData.choices
    if (Array.isArray(original) && Array.isArray(responseData.choices)) {
      for (const [i, choice] of responseData.choices.entries()) {
        const source = original[i]
        if (!source || !choice) continue
        if (Object.hasOwn(source, 'logprobs')) choice.logprobs = source.logprobs
        if (source.message && choice.message && Object.hasOwn(source.message, 'reasoning_content'))
          choice.message.reasoning_content = source.message.reasoning_content
      }
    }
  }

  const responseTimeMs = Date.now() - params.startTime
  const providerResponseHeaders = extractProviderResponseHeaders(response)
  const mergedHeaders = mergeResponseHeaders(
    getClientNonStreamingHeaders(),
    providerResponseHeaders,
  )
  for (const [key, value] of Object.entries(mergedHeaders)) c.header(key, value)

  await logRequest({
    ...buildBaseLogParams(params, responseTimeMs, providerResponseHeaders, mergedHeaders),
    streaming: false,
    inputTokens: standardRes.usage?.prompt_tokens,
    outputTokens: standardRes.usage?.completion_tokens,
    providerResponseBody: providerResponseData,
    responseBody: responseData,
    routingTrace: {
      ...params.routingTrace,
      responseModelName: providerResponseData?.model as string | undefined,
    },
  })

  if (isMapped && originalModelName && responseData?.model !== undefined)
    responseData.model = originalModelName
  return c.json(responseData)
}

export async function handleNonStreamingResponse(params: ResponseHandlerParams): Promise<Response> {
  const { response } = params
  const contentType = response.headers.get('content-type') || ''
  if (contentType.includes('text/event-stream')) return handleUnexpectedSSE(params, response)
  if (params.isPassthroughEnabled) return handlePassthrough(params, response)
  return handleTransformed(params, response)
}
