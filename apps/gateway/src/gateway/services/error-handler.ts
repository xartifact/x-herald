import type { Context } from 'hono'

import type { VirtualKey } from '@xartifact/x-herald-db'

import {
  normalizeProviderErrorMessage,
  parseProviderError,
  extractProviderResponseHeaders,
  looksLikeToolSchemaError,
} from './error-classifier'
import rootLogger from '../../lib/logger'
import { logRequest } from './log-service'
import type { RouteChainSnapshot } from './routing-trace-recorder'

const logger = rootLogger.child({ module: 'error-handler' })
import { mergeResponseHeaders } from './response-handlers'
import {
  ModelNotFoundError,
  ModelDisabledError,
  NoAvailableInstanceError,
  NoSuitableInstanceError,
  RequestRejectedError,
  ProviderInvalidResponseError,
} from './model-group-router'

export { normalizeProviderErrorMessage } from './error-classifier'

export interface GatewayErrorParams {
  error: unknown
  c: Context
  virtualKey: VirtualKey
  requestHeaders: Record<string, string>
  clientIp: string
  userAgent: string
  /** 客户端类型（identifyClient 结果），供失败日志与正常请求对齐展示 */
  clientType?: string
  requestPath: string
  requestMethod: string
  isStreaming: boolean
  startTime: number
  transformedBody?: unknown
  rawBody?: unknown
  incomingProtocol?: string
  targetProtocol?: string
  providerRequestHeaders?: Record<string, string>
  logId?: string
  retryCount?: number
  /** 路由上下文（instance/provider/mapping），让 fallback 分支日志与正常请求对齐展示实际模型 */
  routingContext?: RoutingContext
}
export type { GatewayErrorParams as ErrorHandlerParams }

export interface RoutingContext {
  providerId?: string
  providerName?: string
  modelName?: string
  originalModelName?: string
  actualModelName?: string
  instanceId?: string
  modelGroupId?: string
  modelGroupName?: string
  strategy?: string
}

export interface ProviderErrorParams {
  c: Context
  response: Response
  provider: { id: string; name: string }
  virtualKey: VirtualKey
  originalModelName: string
  requestHeaders: Record<string, string>
  providerRequestHeaders: Record<string, string>
  rawBody: unknown
  clientIp: string
  userAgent: string
  requestPath: string
  requestMethod: string
  isStreaming: boolean
  startTime: number
  transformedBody?: unknown
  incomingProtocol?: string
  targetProtocol?: string
  logId?: string
  attemptId?: string
  retryCount?: number
  /** 路由链路快照，透传到日志 metadata 的 routing.routeChain，让失败请求在 routing-traces 可见 */
  routingTrace?: RouteChainSnapshot
}

export type { ProviderErrorParams as ProviderErrorHandlerParams }

function extractDetailedErrorMessage(error: unknown): string {
  if (!(error instanceof Error)) return 'Internal server error'
  // ProviderInvalidResponseError intentionally carries only a generic
  // reason (e.g. "expected JSON content-type ...") without the upstream
  // body, so returning error.message is safe here.
  if (error instanceof ProviderInvalidResponseError) return error.message
  let msg = error.message
  if (error.cause instanceof Error) msg += `: ${error.cause.message}`
  else if (error.cause != null) msg += `: ${String(error.cause)}`
  return msg
}

async function logFailure(
  params: GatewayErrorParams,
  opts: {
    statusCode: number
    errorMessage: string
    errorType: string
    requestedModel: string
    responseTimeMs: number
    /** 路由在产出候选之前就失败时的链路快照（reject / 无可用实例等），供 routing-traces 覆盖失败请求 */
    routeChain?: RouteChainSnapshot
  },
): Promise<void> {
  const {
    virtualKey,
    requestHeaders,
    clientIp,
    userAgent,
    clientType,
    requestPath,
    requestMethod,
    isStreaming,
    incomingProtocol,
    targetProtocol,
    retryCount,
  } = params
  const rc = params.routingContext
  await logRequest({
    requestGroupId: params.c.get?.('heraldRequestId'),
    virtualKey,
    modelName: rc?.modelName ?? opts.requestedModel,
    originalModelName: rc?.originalModelName ?? opts.requestedModel,
    providerId: rc?.providerId,
    providerName: rc?.providerName,
    status: 'failure',
    responseTimeMs: opts.responseTimeMs,
    requestHeaders,
    requestBody: params.rawBody,
    statusCode: opts.statusCode,
    errorMessage: opts.errorMessage,
    errorType: opts.errorType,
    clientIp,
    userAgent,
    clientType,
    requestPath,
    requestMethod,
    streaming: isStreaming,
    incomingProtocol,
    targetProtocol,
    retryCount,
    routingTrace: opts.routeChain
      ? { routeChain: opts.routeChain }
      : rc
        ? {
            instanceId: rc.instanceId,
            actualModelName: rc.actualModelName,
            modelGroupId: rc.modelGroupId,
            modelGroupName: rc.modelGroupName,
            strategy: rc.strategy,
          }
        : undefined,
  })
}

export async function handleGatewayError(params: GatewayErrorParams): Promise<Response> {
  const { error, c } = params
  const responseTimeMs = Date.now() - params.startTime
  const rawBody = params.rawBody as { model?: string } | undefined
  const requestedModel = rawBody?.model || 'unknown'
  const logBase = { ...params, requestedModel, responseTimeMs }

  if (error instanceof ModelNotFoundError) {
    await logFailure(logBase, {
      statusCode: 404,
      errorMessage: error.message,
      errorType: 'model_not_found',
      requestedModel,
      responseTimeMs,
      routeChain: error.routeChain,
    })
    return c.json({ error: { type: 'not_found_error', message: error.message } }, 404)
  }

  if (error instanceof ModelDisabledError) {
    await logFailure(logBase, {
      statusCode: 400,
      errorMessage: error.message,
      errorType: 'model_disabled',
      requestedModel,
      responseTimeMs,
      routeChain: error.routeChain,
    })
    return c.json({ error: { type: 'invalid_request_error', message: error.message } }, 400)
  }

  if (error instanceof RequestRejectedError) {
    await logFailure(logBase, {
      statusCode: 403,
      errorMessage: error.message,
      errorType: 'request_rejected',
      requestedModel,
      responseTimeMs,
      routeChain: error.routeChain,
    })
    return c.json({ error: { type: 'permission_error', message: error.message } }, 403)
  }

  if (error instanceof NoAvailableInstanceError || error instanceof NoSuitableInstanceError) {
    await logFailure(logBase, {
      statusCode: 503,
      errorMessage: error.message,
      errorType: 'service_unavailable',
      requestedModel,
      responseTimeMs,
      routeChain: error.routeChain,
    })
    return c.json({ error: { type: 'service_unavailable', message: error.message } }, 503)
  }

  if (error instanceof ProviderInvalidResponseError) {
    await logRequest({
      requestGroupId: params.c.get?.('heraldRequestId'),
      virtualKey: params.virtualKey,
      modelName: requestedModel,
      status: 'failure',
      statusCode: 502,
      responseTimeMs,
      requestHeaders: params.requestHeaders,
      providerRequestHeaders: params.providerRequestHeaders,
      requestBody: params.rawBody,
      transformedRequestBody: params.transformedBody,
      errorMessage: error.message,
      errorType: 'upstream_invalid_response',
      providerId: undefined,
      providerName: error.providerName,
      clientIp: params.clientIp,
      userAgent: params.userAgent,
      requestPath: params.requestPath,
      requestMethod: params.requestMethod,
      streaming: params.isStreaming,
      incomingProtocol: params.incomingProtocol,
      targetProtocol: params.targetProtocol,
      logId: params.logId,
      retryCount: params.retryCount,
    })
    return c.json(
      {
        error: {
          type: 'upstream_invalid_response',
          message: error.message,
          status: error.statusCode,
        },
      },
      502,
    )
  }

  const detailedErrorMessage = extractDetailedErrorMessage(error)
  await logRequest({
    requestGroupId: params.c.get?.('heraldRequestId'),
    virtualKey: params.virtualKey,
    modelName: params.routingContext?.modelName ?? requestedModel,
    originalModelName: params.routingContext?.originalModelName ?? requestedModel,
    providerId: params.routingContext?.providerId,
    providerName: params.routingContext?.providerName,
    status: 'failure',
    statusCode: 500,
    responseTimeMs,
    requestHeaders: params.requestHeaders,
    providerRequestHeaders: params.providerRequestHeaders,
    requestBody: params.rawBody,
    transformedRequestBody: params.transformedBody,
    errorMessage: detailedErrorMessage,
    errorType: 'internal_error',
    clientIp: params.clientIp,
    userAgent: params.userAgent,
    requestPath: params.requestPath,
    requestMethod: params.requestMethod,
    streaming: params.isStreaming,
    incomingProtocol: params.incomingProtocol,
    targetProtocol: params.targetProtocol,
    logId: params.logId,
    retryCount: params.retryCount,
    routingTrace: params.routingContext
      ? {
          instanceId: params.routingContext.instanceId,
          actualModelName: params.routingContext.actualModelName,
          modelGroupId: params.routingContext.modelGroupId,
          modelGroupName: params.routingContext.modelGroupName,
          strategy: params.routingContext.strategy,
        }
      : undefined,
  })

  return c.json({ error: { type: 'internal_error', message: detailedErrorMessage } }, 500)
}

export async function handleProviderError(params: ProviderErrorParams): Promise<Response> {
  const {
    c,
    response,
    provider,
    virtualKey,
    originalModelName,
    requestHeaders,
    providerRequestHeaders,
    rawBody,
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    isStreaming,
    startTime,
    transformedBody,
    incomingProtocol,
    targetProtocol,
    logId,
    attemptId,
    retryCount,
  } = params

  const errorData = await parseProviderError(response)
  const rawErrorMessage = errorData.error?.message || 'Provider request failed'
  if (looksLikeToolSchemaError(rawErrorMessage, response.status)) {
    logger.warn(
      { providerName: provider.name, logId, attemptId, rawErrorMessage },
      'Provider 疑似因 tool schema 兼容性问题拒绝请求，考虑在 tool-schema-sanitizer.ts 补规则',
    )
  }
  const normalized = normalizeProviderErrorMessage(rawErrorMessage)
  const responseTimeMs = Date.now() - startTime
  const providerResponseHeaders = extractProviderResponseHeaders(response)
  const clientResponseHeaders = { 'content-type': 'application/json; charset=utf-8' }
  const mergedHeaders = mergeResponseHeaders(clientResponseHeaders, providerResponseHeaders)

  for (const [key, value] of Object.entries(mergedHeaders)) {
    c.header(key, value)
  }

  await logRequest({
    requestGroupId: params.c.get?.('heraldRequestId'),
    virtualKey,
    modelName: originalModelName,
    originalModelName,
    providerId: provider.id,
    providerName: provider.name,
    status: 'failure',
    statusCode: response.status,
    responseTimeMs,
    requestHeaders,
    providerRequestHeaders,
    requestBody: rawBody,
    transformedRequestBody: transformedBody,
    providerResponseHeaders,
    clientResponseHeaders: mergedHeaders,
    providerResponseBody: errorData,
    responseBody: errorData,
    errorMessage: rawErrorMessage,
    errorType: 'provider_error',
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    streaming: isStreaming,
    incomingProtocol,
    targetProtocol,
    logId,
    attemptId,
    retryCount,
    routingTrace: params.routingTrace ? { routeChain: params.routingTrace } : undefined,
  })

  return c.json(
    {
      error: {
        type: 'provider_error',
        code: normalized.code,
        message: normalized.message,
        provider: provider.name,
      },
    },
    response.status as 400 | 401 | 403 | 429 | 500,
  )
}

export async function handleProviderErrorPassthrough(
  params: ProviderErrorParams,
): Promise<Response> {
  const {
    c,
    response,
    provider,
    virtualKey,
    originalModelName,
    requestHeaders,
    providerRequestHeaders,
    rawBody,
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    isStreaming,
    startTime,
    transformedBody,
    incomingProtocol,
    targetProtocol,
    logId,
    attemptId,
    retryCount,
  } = params

  const responseClone = response.clone()
  const errorData = await parseProviderError(responseClone as any)
  const rawErrorMessage = errorData.error?.message || 'Provider request failed'
  if (looksLikeToolSchemaError(rawErrorMessage, response.status)) {
    logger.warn(
      { providerName: provider.name, logId, attemptId, rawErrorMessage },
      'Provider 疑似因 tool schema 兼容性问题拒绝请求，考虑在 tool-schema-sanitizer.ts 补规则',
    )
  }
  const responseTimeMs = Date.now() - startTime
  const providerResponseHeaders = extractProviderResponseHeaders(response)

  await logRequest({
    requestGroupId: params.c.get?.('heraldRequestId'),
    virtualKey,
    modelName: originalModelName,
    originalModelName,
    providerId: provider.id,
    providerName: provider.name,
    status: 'failure',
    statusCode: response.status,
    responseTimeMs,
    requestHeaders,
    providerRequestHeaders,
    requestBody: rawBody,
    transformedRequestBody: transformedBody,
    providerResponseHeaders,
    providerResponseBody: errorData,
    responseBody: errorData,
    errorMessage: rawErrorMessage,
    errorType: 'provider_error',
    clientIp,
    userAgent,
    requestPath,
    requestMethod,
    streaming: isStreaming,
    incomingProtocol,
    targetProtocol,
    logId,
    attemptId,
    retryCount,
    routingTrace: params.routingTrace ? { routeChain: params.routingTrace } : undefined,
  })

  const passthroughHeaders: Record<string, string> = {}
  for (const [key, value] of Object.entries(providerResponseHeaders)) {
    const lower = key.toLowerCase()
    if (lower === 'transfer-encoding' || lower === 'connection') continue
    passthroughHeaders[key] = value
  }
  for (const [key, value] of Object.entries(passthroughHeaders)) {
    c.header(key, value)
  }

  return c.json(errorData, response.status as 400 | 401 | 403 | 429 | 500)
}
