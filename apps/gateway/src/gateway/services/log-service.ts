import { eq } from '@xartifact/x-herald-db'
import { computeJsonDiff, type JsonDiff } from '@xartifact/x-herald-shared'

import { IS_PRODUCTION } from '../../config/env'
import { getDatabase } from '../../db/client'
import logger from '../../lib/logger'
import type { VirtualKey } from '@xartifact/x-herald-db'
import { requestLogs, requestAttempts } from '@xartifact/x-herald-db'
import type { FailoverReason, LogMetadata } from '../../features/logs/db'
import { costService } from '../../features/costs/service'
import type { InstanceCost } from '@xartifact/x-herald-shared'

import { extractMetadata } from './metadata-extractor'
import { deriveRequestCategory, splitConversationId } from './content-extractor'
import { rateLimitEngine } from './rate-limit-engine'
import { estimateUsageFromContent } from './token-estimator'
import type { RouteChainSnapshot } from './routing-trace-recorder'

// ─── x-tinker reporter (lazily initialized) ─────────────────
let xTinkerReporter: import('@xartifact/x-tinker-sdk').ErrorReporter | null = null
function getXTinkerReporter() {
  if (xTinkerReporter) return xTinkerReporter
  const url = process.env.X_TINKER_URL
  if (!url) return null
  const { ErrorReporter } =
    require('@xartifact/x-tinker-sdk') as typeof import('@xartifact/x-tinker-sdk')
  xTinkerReporter = new ErrorReporter({
    serverUrl: url,
    projectId: process.env.X_TINKER_PROJECT_ID || 'x-herald',
  })
  return xTinkerReporter
}

function reportFailureToXTinker(error: Error, metadata?: Record<string, string>): void {
  getXTinkerReporter()
    ?.report(error, 'gateway/request', metadata)
    .catch(() => {})
}

export type { StreamLogParams, LogStartResult, FinalizeStreamParams } from './log-stream'
export {
  logStreamStart,
  logRequestStart,
  logStartAsync,
  upgradeToStreamLog,
  updateStreamProgress,
  finalizeStreamLog,
  markStreamFailed,
  markStreamAborted,
  markAttemptFailed,
} from './log-stream'

export interface LogRequestParams {
  virtualKey: VirtualKey
  modelName: string
  originalModelName?: string
  mappingType?: 'virtual' | 'exact' | 'alias' | 'fallback' | null
  isMapped?: boolean
  providerId?: string
  providerName?: string
  status: 'success' | 'failure' | 'cancelled' | 'pending'
  statusCode?: number
  responseTimeMs: number
  inputTokens?: number
  outputTokens?: number
  requestHeaders?: Record<string, string>
  providerRequestHeaders?: Record<string, string>
  requestBody?: unknown
  transformedRequestBody?: unknown
  /** StandardRequest（ingress 归一化结果），供 metadata 提取 reasoning/thinking 等特征 */
  standardRequestBody?: unknown
  transformedRequestDiff?: JsonDiff
  providerResponseHeaders?: Record<string, string>
  clientResponseHeaders?: Record<string, string>
  providerResponseBody?: unknown
  providerResponseDiff?: JsonDiff
  responseBody?: unknown
  errorMessage?: string
  errorType?: string
  clientIp?: string
  userAgent?: string
  clientType?: string
  requestPath: string
  requestMethod: string
  streaming: boolean
  incomingProtocol?: string
  targetProtocol?: string
  conversationId?: string
  userId?: string
  organizationId?: string
  tags?: string[]
  logId?: string
  attemptId?: string
  requestGroupId?: string
  candidateIndex?: number
  gatewayOverheadMs?: number
  providerTtfbMs?: number
  streamDurationMs?: number
  retryCount?: number
  routingTrace?: {
    matchedRuleId?: string
    matchedRuleName?: string
    matchedRulePriority?: number
    modelGroupId?: string
    modelGroupName?: string
    instanceId?: string
    actualModelName?: string
    strategy?: string
    responseModelName?: string
    instanceCost?: InstanceCost | null
    /** 完整的路由链路（routeCandidates 成功或失败都会填入，由 query API 重组详情） */
    routeChain?: RouteChainSnapshot
  }
  /** 音频请求观测（只记长度与时延，不记内容）；写入 metadata.audio */
  audio?: LogMetadata['audio']
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function requestDiffForStorage(params: LogRequestParams): JsonDiff | null {
  if (params.incomingProtocol === undefined || params.targetProtocol === undefined) return null
  if (params.incomingProtocol !== params.targetProtocol) return null
  if (params.requestBody === undefined || params.transformedRequestBody === undefined) return null
  return computeJsonDiff(params.requestBody, params.transformedRequestBody)
}

function responseDiffForStorage(params: LogRequestParams): JsonDiff | null {
  if (params.providerResponseBody === undefined || params.responseBody === undefined) return null
  return computeJsonDiff(params.responseBody, params.providerResponseBody)
}

function providerResponseBodyForStorage(params: LogRequestParams): unknown {
  if (
    params.incomingProtocol !== undefined &&
    params.targetProtocol !== undefined &&
    params.incomingProtocol === params.targetProtocol &&
    responseDiffForStorage(params) !== null
  ) {
    return null
  }
  return params.providerResponseBody
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyRecord = Record<string, any>

interface LogData {
  metadata: ReturnType<typeof extractMetadata>
  inputTokens: number
  outputTokens: number
  toolCallsCount: number
}

function buildLogData(params: LogRequestParams): LogData {
  const metadata = extractMetadata({
    requestBody: params.requestBody,
    standardRequestBody: params.standardRequestBody,
    responseBody: params.responseBody,
    errorMessage: params.errorMessage,
    errorType: params.errorType,
    statusCode: params.statusCode,
    responseTimeMs: params.responseTimeMs,
    gatewayOverheadMs: params.gatewayOverheadMs,
    providerTtfbMs: params.providerTtfbMs,
    streamDurationMs: params.streamDurationMs,
    outputTokens: params.outputTokens,
    conversationId: params.conversationId,
    userId: params.userId,
    organizationId: params.organizationId,
    tags: params.tags,
  })
  if (params.originalModelName || params.mappingType) {
    metadata.modelMapping = {
      originalModel: params.originalModelName,
      mappingType: params.mappingType,
      isMapped: params.isMapped,
    }
  }
  if (params.routingTrace || params.originalModelName) {
    metadata.routing = {
      requestedModel: params.originalModelName || params.modelName,
      ...params.routingTrace,
    }
  }
  if (params.audio) metadata.audio = params.audio
  const toolCallsCount = metadata.toolCalls?.tools?.length || 0
  let inputTokens = params.inputTokens || 0
  let outputTokens = params.outputTokens || 0
  // 非推理请求（模型列表、探测等无 token 语义的端点）providerName 为空：
  // 不是「上游漏发 usage」，跳过告警与估算，避免无意义的 WARN 刷屏。
  if (!inputTokens && !outputTokens) {
    // Audio usage is measured in duration/characters, never estimated from metadata.
    if (params.audio || !params.providerName) {
      metadata.performance = { ...metadata.performance, usageEstimated: false }
      return { metadata, inputTokens, outputTokens, toolCallsCount }
    }
    logger.warn(
      { modelName: params.modelName, provider: params.providerName },
      'No usage information from provider, using estimation',
    )
    const estimated = estimateUsageFromContent(params.requestBody, params.responseBody)
    inputTokens = estimated.inputTokens
    outputTokens = estimated.outputTokens
    metadata.performance = { ...metadata.performance, usageEstimated: true }
  }
  return { metadata, inputTokens, outputTokens, toolCallsCount }
}

function buildLogInsertValues(
  params: LogRequestParams,
  { metadata, inputTokens, outputTokens, toolCallsCount }: LogData,
): AnyRecord {
  const errorType = params.errorType ?? (params.status === 'failure' ? 'provider_error' : undefined)
  return {
    workspaceId: params.virtualKey.workspaceId,
    requestGroupId: params.requestGroupId ?? crypto.randomUUID(),
    candidateIndex: params.candidateIndex ?? 0,
    virtualKeyId: params.virtualKey.id,
    virtualKeyName: params.virtualKey.name,
    modelName: params.modelName,
    originalModelName: params.originalModelName,
    providerId: params.providerId,
    providerName: params.providerName,
    status: params.status,
    statusCode: params.statusCode,
    responseTimeMs: params.responseTimeMs,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    requestHeaders: params.requestHeaders,
    requestBody: params.requestBody,
    clientResponseHeaders: params.clientResponseHeaders,
    responseBody: params.responseBody,
    errorMessage: params.errorMessage,
    errorType,
    clientIp: params.clientIp,
    userAgent: params.userAgent,
    clientType: params.clientType,
    requestPath: params.requestPath,
    requestCategory: deriveRequestCategory({
      requestPath: params.requestPath,
      requestBody: params.requestBody,
      standardRequestBody: params.transformedRequestBody,
    }),
    requestMethod: params.requestMethod,
    streaming: params.streaming ? 'true' : 'false',
    incomingProtocol: params.incomingProtocol,
    targetProtocol: params.targetProtocol,
    metadata,
    toolCallsCount,
    retryCount: params.retryCount ?? 0,
    ...splitConversationId(params.conversationId),
    streamStatus: params.status === 'failure' ? 'failed' : 'completed',
    isComplete: true,
    createdAt: new Date(),
    streamStartedAt: params.streaming ? new Date(Date.now() - params.responseTimeMs) : new Date(),
    streamCompletedAt: new Date(),
    lastUpdatedAt: new Date(),
    streamContent:
      params.streaming && isObject(params.responseBody)
        ? (params.responseBody.streamContent ?? null)
        : null,
    streamProgress:
      params.streaming && isObject(params.responseBody)
        ? (params.responseBody.streamProgress ?? null)
        : null,
  }
}

export async function logRequest(params: LogRequestParams): Promise<void> {
  try {
    const logData = buildLogData(params)
    const { metadata, inputTokens, outputTokens, toolCallsCount } = logData
    const totalTokens = inputTokens + outputTokens
    if (params.virtualKey?.id && totalTokens > 0) {
      rateLimitEngine.check(params.virtualKey.id, {}, totalTokens)
    }
    const db = getDatabase()

    if (params.logId) {
      const logId = params.logId
      const attemptId = params.attemptId
      const errorType =
        params.errorType ?? (params.status === 'failure' ? 'provider_error' : undefined)
      await db.transaction(async (trx) => {
        await trx
          .update(requestLogs)
          .set({
            status: params.status,
            statusCode: params.statusCode,
            responseTimeMs: params.responseTimeMs,
            inputTokens,
            outputTokens,
            totalTokens: inputTokens + outputTokens,
            streaming: params.streaming ? 'true' : 'false',
            clientResponseHeaders: params.clientResponseHeaders as AnyRecord,
            responseBody: params.responseBody as AnyRecord,
            errorMessage: params.errorMessage,
            errorType,
            isComplete: true,
            streamStatus: params.status === 'failure' ? 'failed' : 'completed',
            lastUpdatedAt: new Date(),
            metadata: metadata as AnyRecord,
            toolCallsCount,
            retryCount: params.retryCount ?? 0,
          })
          .where(eq(requestLogs.id, logId))

        if (attemptId && !attemptId.startsWith('temp-')) {
          await trx
            .update(requestAttempts)
            .set({
              status: params.status,
              statusCode: params.statusCode,
              durationMs: params.responseTimeMs,
              ...(params.providerTtfbMs !== undefined && { ttfbMs: params.providerTtfbMs }),
              retryCount: params.retryCount ?? 0,
              providerResponseBody: providerResponseBodyForStorage(params) as AnyRecord,
              providerResponseDiff: params.providerResponseDiff ?? responseDiffForStorage(params),
            })
            .where(eq(requestAttempts.id, attemptId))
        }

        if (params.providerName && inputTokens + outputTokens > 0) {
          await costService.recordCost(
            {
              requestLogId: logId,
              workspaceId: params.virtualKey.workspaceId,
              keyId: params.virtualKey.id,
              keyName: params.virtualKey.name,
              modelName: params.modelName,
              providerName: params.providerName,
              inputTokens,
              outputTokens,
              instanceCost: params.routingTrace?.instanceCost,
            },
            trx,
          )
        }
      })

      logger.debug(
        { logId: params.logId, modelName: params.modelName, status: params.status },
        'Request log updated',
      )

      // Report failure to x-tinker
      if (params.status === 'failure') {
        const err = new Error(params.errorMessage || 'Request failed')
        err.name = params.errorType || 'request_error'
        reportFailureToXTinker(err, {
          event: 'request_completed',
          requestId: params.logId ?? '',
          attemptId: params.attemptId ?? '',
          path: params.requestPath,
          method: params.requestMethod,
          statusCode: String(params.statusCode ?? ''),
          modelName: params.modelName,
          originalModelName: params.originalModelName ?? '',
          providerName: params.providerName ?? '',
          providerId: params.providerId ?? '',
          virtualKeyId: params.virtualKey.id ?? '',
          virtualKeyName: params.virtualKey.name ?? '',
          errorType: params.errorType ?? '',
          errorMessage: params.errorMessage ?? '',
          clientIp: params.clientIp ?? '',
          userAgent: params.userAgent?.slice(0, 200) ?? '',
          clientType: params.clientType ?? '',
          incomingProtocol: params.incomingProtocol ?? '',
          targetProtocol: params.targetProtocol ?? '',
          streaming: String(params.streaming),
          responseTimeMs: String(params.responseTimeMs),
          inputTokens: String(params.inputTokens ?? 0),
          outputTokens: String(params.outputTokens ?? 0),
          totalTokens: String((params.inputTokens ?? 0) + (params.outputTokens ?? 0)),
          retryCount: String(params.retryCount ?? 0),
          requestGroupId: params.requestGroupId ?? '',
          candidateIndex: String(params.candidateIndex ?? 0),
          conversationId: params.conversationId ?? '',
          userId: params.userId ?? '',
          organizationId: params.organizationId ?? '',
          tags: Array.isArray(params.tags) ? params.tags.join(',') : '',
          gatewayOverheadMs:
            params.gatewayOverheadMs != null ? String(params.gatewayOverheadMs) : '',
          providerTtfbMs: params.providerTtfbMs != null ? String(params.providerTtfbMs) : '',
          streamDurationMs: params.streamDurationMs != null ? String(params.streamDurationMs) : '',
        })
      }

      return
    }

    const logResult = await db.transaction(async (trx) => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const insertResult = await (trx.insert(requestLogs) as any)
        .values(buildLogInsertValues(params, logData))
        .returning({ id: requestLogs.id })
      const logId = insertResult[0].id

      await trx.insert(requestAttempts).values({
        requestLogId: logId,
        requestGroupId: params.requestGroupId ?? logId,
        candidateIndex: params.candidateIndex ?? 0,
        instanceId: params.routingTrace?.instanceId,
        providerId: params.providerId,
        providerName: params.providerName,
        targetProtocol: params.targetProtocol,
        status: params.status,
        statusCode: params.statusCode,
        durationMs: params.responseTimeMs,
        ...(params.providerTtfbMs !== undefined && { ttfbMs: params.providerTtfbMs }),
        transformedRequestBody:
          params.incomingProtocol !== undefined &&
          params.targetProtocol !== undefined &&
          params.incomingProtocol === params.targetProtocol
            ? null
            : (params.transformedRequestBody as AnyRecord),
        transformedRequestDiff: params.transformedRequestDiff ?? requestDiffForStorage(params),
        providerRequestHeaders: params.providerRequestHeaders as AnyRecord,
        providerResponseBody: providerResponseBodyForStorage(params) as AnyRecord,
        providerResponseDiff: params.providerResponseDiff ?? responseDiffForStorage(params),
      })

      if (params.providerName && inputTokens + outputTokens > 0) {
        await costService.recordCost(
          {
            requestLogId: logId,
            workspaceId: params.virtualKey.workspaceId,
            keyId: params.virtualKey.id,
            keyName: params.virtualKey.name,
            modelName: params.modelName,
            providerName: params.providerName,
            inputTokens,
            outputTokens,
            instanceCost: params.routingTrace?.instanceCost,
          },
          trx,
        )
      }

      return insertResult
    })
    const logId = logResult[0].id

    const { recordClientRequestedModel } =
      await import('../../features/logs/services/client-model-recorder')
    await recordClientRequestedModel(params.originalModelName || params.modelName)

    logger.debug(
      { logId, modelName: params.modelName, status: params.status },
      'Request logged successfully',
    )

    // Report failure to x-tinker for insert path
    if (params.status === 'failure') {
      const err = new Error(params.errorMessage || 'Request failed')
      err.name = params.errorType || 'request_error'
      reportFailureToXTinker(err, {
        event: 'request_inserted',
        requestId: logId,
        attemptId: params.attemptId ?? '',
        path: params.requestPath,
        method: params.requestMethod,
        statusCode: String(params.statusCode ?? ''),
        modelName: params.modelName,
        originalModelName: params.originalModelName ?? '',
        providerName: params.providerName ?? '',
        providerId: params.providerId ?? '',
        virtualKeyId: params.virtualKey.id ?? '',
        virtualKeyName: params.virtualKey.name ?? '',
        errorType: params.errorType ?? '',
        errorMessage: params.errorMessage ?? '',
        clientIp: params.clientIp ?? '',
        userAgent: params.userAgent?.slice(0, 200) ?? '',
        clientType: params.clientType ?? '',
        incomingProtocol: params.incomingProtocol ?? '',
        targetProtocol: params.targetProtocol ?? '',
        streaming: String(params.streaming),
        responseTimeMs: String(params.responseTimeMs),
        inputTokens: String(params.inputTokens ?? 0),
        outputTokens: String(params.outputTokens ?? 0),
        totalTokens: String((params.inputTokens ?? 0) + (params.outputTokens ?? 0)),
        retryCount: String(params.retryCount ?? 0),
        requestGroupId: params.requestGroupId ?? '',
        candidateIndex: String(params.candidateIndex ?? 0),
        conversationId: params.conversationId ?? '',
        userId: params.userId ?? '',
        organizationId: params.organizationId ?? '',
        tags: Array.isArray(params.tags) ? params.tags.join(',') : '',
        gatewayOverheadMs: params.gatewayOverheadMs != null ? String(params.gatewayOverheadMs) : '',
        providerTtfbMs: params.providerTtfbMs != null ? String(params.providerTtfbMs) : '',
        streamDurationMs: params.streamDurationMs != null ? String(params.streamDurationMs) : '',
      })
    }
  } catch (error) {
    const errorDetails =
      error instanceof Error
        ? { message: error.message, name: error.name, stack: error.stack }
        : error
    logger.error(
      { error: errorDetails, modelName: params.modelName, virtualKeyId: params.virtualKey.id },
      'Failed to log request',
    )
    if (!IS_PRODUCTION) throw error
  }
}

export async function markLogAsFailed(params: {
  logId: string
  attemptId: string
  statusCode: number
  errorMessage: string
  errorType?: string
  failoverReason?: FailoverReason
  retryCount?: number
  responseTimeMs?: number
  providerResponseBody?: unknown
  providerTtfbMs?: number
}): Promise<void> {
  const { logId, attemptId } = params
  if (!logId || logId.startsWith('temp-')) return
  try {
    const db = getDatabase()
    await db.transaction(async (trx) => {
      await trx
        .update(requestLogs)
        .set({
          status: 'failure',
          statusCode: params.statusCode,
          errorMessage: params.errorMessage,
          errorType: params.errorType ?? 'provider_error',
          failoverReason: params.failoverReason,
          isComplete: true,
          streamStatus: 'failed',
          lastUpdatedAt: new Date(),
          ...(params.retryCount !== undefined && { retryCount: params.retryCount }),
          ...(params.responseTimeMs !== undefined && { responseTimeMs: params.responseTimeMs }),
        })
        .where(eq(requestLogs.id, logId))

      if (attemptId && !attemptId.startsWith('temp-')) {
        await trx
          .update(requestAttempts)
          .set({
            status: 'failure',
            statusCode: params.statusCode,
            failoverReason: params.failoverReason,
            retryCount: params.retryCount ?? 0,
            ...(params.responseTimeMs !== undefined && { durationMs: params.responseTimeMs }),
            ...(params.providerTtfbMs !== undefined && { ttfbMs: params.providerTtfbMs }),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            ...(params.providerResponseBody !== undefined && {
              providerResponseBody: params.providerResponseBody as any,
            }),
          })
          .where(eq(requestAttempts.id, attemptId))
      }
    })

    logger.debug(
      { logId, attemptId, statusCode: params.statusCode },
      'Log marked as failed (failover)',
    )

    // Report failover failure to x-tinker
    const err = new Error(params.errorMessage || 'Request failed after failover')
    err.name = params.errorType || 'provider_error'
    reportFailureToXTinker(err, {
      event: 'failover_failed',
      requestId: logId,
      attemptId,
      statusCode: String(params.statusCode),
      errorType: params.errorType ?? 'provider_error',
      errorMessage: params.errorMessage,
      failoverReason: params.failoverReason ?? '',
      retryCount: String(params.retryCount ?? 0),
      responseTimeMs: params.responseTimeMs != null ? String(params.responseTimeMs) : '',
      providerTtfbMs: params.providerTtfbMs != null ? String(params.providerTtfbMs) : '',
    })
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to mark log as failed')
  }
}
