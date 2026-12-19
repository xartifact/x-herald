import { eq, sql } from '@xartifact/x-herald-db'

import { IS_PRODUCTION } from '../../config/env'
import type { DbClient } from '../../db/client'
import { getDatabase } from '../../db/client'
import logger from '../../lib/logger'
import { deriveRequestCategory, splitConversationId } from './content-extractor'
import { costService } from '../../features/costs/service'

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
    ?.report(error, 'gateway/stream', metadata)
    .catch(() => {})
}
import type { VirtualKey } from '@xartifact/x-herald-db'
import { requestLogs, requestAttempts } from '@xartifact/x-herald-db'
import { computeJsonDiff, type JsonDiff } from '@xartifact/x-herald-shared'
import type {
  StreamProgress,
  StreamContent,
  LogMetadata,
  FailoverReason,
} from '../../features/logs/db'

export interface StreamLogParams {
  virtualKey: VirtualKey
  modelName: string
  originalModelName?: string
  mappingType?: 'virtual' | 'exact' | 'alias' | 'fallback' | null
  isMapped?: boolean
  providerId: string
  /** 请求形态（body.stream===true）：初始行如实记录 streaming 列，abort 收尾不再依赖调用方修正 */
  streaming?: boolean
  providerName: string
  requestHeaders: Record<string, string>
  requestBody: unknown
  clientIp?: string
  userAgent?: string
  clientType?: string
  requestPath: string
  requestMethod: string
  incomingProtocol?: string
  targetProtocol?: string
  conversationId?: string
  // Failover 链路追踪
  requestGroupId: string
  candidateIndex: number
  instanceId?: string
  providerRequestHeaders?: Record<string, string>
  transformedRequestBody?: unknown
  transformedRequestDiff?: JsonDiff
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
  }
}

export interface LogStartResult {
  logId: string
  attemptId: string
}

const DB_WRITE_TIMEOUT_MS = 5_000
function withDbTimeout<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) =>
      setTimeout(
        () => rej(new Error(`DB write timed out after ${DB_WRITE_TIMEOUT_MS}ms`)),
        DB_WRITE_TIMEOUT_MS,
      ),
    ),
  ])
}

export function buildLogInsertValues(params: StreamLogParams & { isStream: boolean }) {
  const streamStatus: 'streaming' | 'pending' = params.isStream ? 'streaming' : 'pending'
  const streaming: 'true' | 'false' = params.isStream ? 'true' : 'false'
  const metadata: LogMetadata = {}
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
  return {
    workspaceId: params.virtualKey.workspaceId,
    requestGroupId: params.requestGroupId,
    candidateIndex: params.candidateIndex,
    virtualKeyId: params.virtualKey.id,
    virtualKeyName: params.virtualKey.name,
    modelName: params.modelName,
    originalModelName: params.originalModelName,
    providerId: params.providerId,
    providerName: params.providerName,
    status: 'pending' as const,
    streamStatus,
    isComplete: false,
    statusCode: null,
    responseTimeMs: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    requestHeaders: params.requestHeaders as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    requestBody: params.requestBody as any,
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
    streaming,
    incomingProtocol: params.incomingProtocol,
    targetProtocol: params.targetProtocol,
    ...splitConversationId(params.conversationId),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    metadata: metadata as any,
    createdAt: new Date(),
    ...(params.isStream && { streamStartedAt: new Date() }),
  }
}

async function createStreamLog(
  params: StreamLogParams & { isStream: boolean },
): Promise<LogStartResult> {
  try {
    const db = getDatabase()
    const result = await db.transaction(async (trx) => {
      const logResult = await withDbTimeout(
        trx
          .insert(requestLogs)
          .values(buildLogInsertValues(params))
          .returning({ id: requestLogs.id }),
      )
      const logId = logResult[0].id

      const attemptResult = await withDbTimeout(
        trx
          .insert(requestAttempts)
          .values({
            requestLogId: logId,
            requestGroupId: params.requestGroupId,
            candidateIndex: params.candidateIndex,
            instanceId: params.instanceId ?? params.routingTrace?.instanceId,
            providerId: params.providerId,
            providerName: params.providerName,
            targetProtocol: params.targetProtocol,
            status: 'pending',
            retryCount: 0,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            transformedRequestBody: transformedBodyForStorage(params) as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            transformedRequestDiff: transformedRequestDiffForStorage(params) as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerRequestHeaders: params.providerRequestHeaders as any,
            createdAt: new Date(),
          })
          .returning({ id: requestAttempts.id }),
      )
      const attemptId = attemptResult[0].id

      return { logId, attemptId }
    })

    logger.debug(
      { logId: result.logId, attemptId: result.attemptId },
      'Stream log and attempt created',
    )
    return result
  } catch (error) {
    logger.error({ error }, 'Failed to create stream log')
    const tempId = 'temp-' + Date.now()
    return { logId: tempId, attemptId: tempId }
  }
}

export async function logStreamStart(params: StreamLogParams): Promise<LogStartResult> {
  const result = await createStreamLog({ ...params, isStream: true })
  const { recordClientRequestedModel } =
    await import('../../features/logs/services/client-model-recorder')
  await recordClientRequestedModel(params.originalModelName || params.modelName)
  return result
}
/**
 * The transformed request body to persist, or `null` when it carries no
 * information beyond `request_body`.
 *
 * Same-protocol passthrough (OpenAI→OpenAI, Anthropic→Anthropic) forwards the
 * client body nearly verbatim — only `model` is rewritten — so the copy in
 * `request_attempts.transformed_request_body` is a near-duplicate of
 * `request_logs.request_body`. Those copies accounted for most of the 6.7 GB
 * this column held, so passthrough rows store `null` instead. Cross-protocol
 * conversions still store the full body: there the transformed request is the
 * only record of what actually went upstream, and it is the training-relevant
 * form.
 *
 * `null` is also the honest value when either protocol is unknown: without
 * proof of a conversion, storing a possible duplicate is the behaviour this
 * change exists to stop.
 * @param params - the log-start parameters.
 * @returns the body to persist, or null.
 * @see docs/log-storage-optimization-plan.md (Phase 2)
 */
export function transformedBodyForStorage(params: StreamLogParams): unknown {
  const { incomingProtocol, targetProtocol, transformedRequestBody } = params
  if (incomingProtocol === undefined || targetProtocol === undefined) return null
  return incomingProtocol === targetProtocol ? null : (transformedRequestBody ?? null)
}

export function transformedRequestDiffForStorage(params: StreamLogParams): JsonDiff | null {
  if (params.incomingProtocol === undefined || params.targetProtocol === undefined) return null
  if (params.incomingProtocol !== params.targetProtocol) return null
  if (params.requestBody === undefined || params.transformedRequestBody === undefined) return null
  return computeJsonDiff(params.requestBody, params.transformedRequestBody)
}

export async function logRequestStart(params: StreamLogParams): Promise<LogStartResult> {
  return createStreamLog({ ...params, isStream: false })
}

async function createStreamLogById(
  params: StreamLogParams & { isStream: boolean },
  logId: string,
  attemptId: string,
): Promise<void> {
  const db = getDatabase()
  await db.transaction(async (trx) => {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await withDbTimeout(
      trx.insert(requestLogs).values({ id: logId, ...buildLogInsertValues(params) } as any),
    )
    await withDbTimeout(
      trx.insert(requestAttempts).values({
        id: attemptId,
        requestLogId: logId,
        requestGroupId: params.requestGroupId,
        candidateIndex: params.candidateIndex,
        instanceId: params.instanceId ?? params.routingTrace?.instanceId,
        providerId: params.providerId,
        providerName: params.providerName,
        targetProtocol: params.targetProtocol,
        status: 'pending',
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        transformedRequestBody: transformedBodyForStorage(params) as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        transformedRequestDiff: transformedRequestDiffForStorage(params) as any,
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        providerRequestHeaders: params.providerRequestHeaders as any,
        createdAt: new Date(),
      }),
    )
  })
  logger.debug({ logId, attemptId }, 'Stream log and attempt created')
}

// 预生成 ID 并在后台异步写入 DB，从关键路径移除日志写入延迟
export function logStartAsync(params: StreamLogParams): LogStartResult {
  const logId = crypto.randomUUID()
  const attemptId = crypto.randomUUID()

  createStreamLogById({ ...params, isStream: params.streaming ?? false }, logId, attemptId).catch(
    (err) => logger.error({ err, logId }, '[Log] 异步初始日志写入失败'),
  )

  import('../../features/logs/services/client-model-recorder')
    .then(({ recordClientRequestedModel }) =>
      recordClientRequestedModel(params.originalModelName || params.modelName),
    )
    .catch(() => {})

  return { logId, attemptId }
}

export async function upgradeToStreamLog(logId: string): Promise<void> {
  if (!logId || logId.startsWith('temp-')) return
  try {
    const db = getDatabase()
    await withDbTimeout(
      db
        .update(requestLogs)
        .set({
          streaming: 'true',
          streamStatus: 'streaming',
          streamStartedAt: new Date(),
          lastUpdatedAt: new Date(),
        })
        .where(eq(requestLogs.id, logId)),
    )
    logger.debug({ logId }, 'Log upgraded to streaming')
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to upgrade log to streaming')
  }
}

export async function updateStreamProgress(
  logId: string,
  progress: StreamProgress,
  partialContent?: Partial<StreamContent>,
): Promise<void> {
  if (!logId || logId.startsWith('temp-')) {
    logger.warn({ logId }, 'Skipping progress update for temporary log ID')
    return
  }
  try {
    const db = getDatabase()
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    await withDbTimeout(
      db
        .update(requestLogs)
        .set({
          streamProgress: progress as any,
          streamContent: partialContent as any,
          lastUpdatedAt: new Date(),
        })
        .where(eq(requestLogs.id, logId)),
    )
    logger.debug({ logId, chunksProcessed: progress.chunksProcessed }, 'Stream progress updated')
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to update stream progress')
  }
}

export interface FinalizeStreamParams {
  attemptId: string
  status: 'success' | 'failure'
  statusCode: number
  startTime: number
  inputTokens: number
  outputTokens: number
  usageEstimated: boolean
  providerResponseHeaders: Record<string, string>
  clientResponseHeaders: Record<string, string>
  providerResponseBody: unknown
  responseBody: unknown
  providerResponseDiff?: JsonDiff
  streamContent: StreamContent
  streamProgress: StreamProgress
  metadata?: LogMetadata
  toolCallsCount?: number
  retryCount?: number
  ttfbToFirstThinkingMs?: number
  ttfbToFirstTextMs?: number
  thinkingDurationMs?: number
  providerTtfbMs?: number
  responseTimeMs?: number
}

function buildFinalizeValues(params: FinalizeStreamParams, responseTimeMs: number) {
  return {
    status: params.status,
    streamStatus: 'completed' as const,
    isComplete: true,
    statusCode: params.statusCode,
    responseTimeMs,
    inputTokens: params.inputTokens,
    outputTokens: params.outputTokens,
    totalTokens: params.inputTokens + params.outputTokens,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    clientResponseHeaders: params.clientResponseHeaders as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    responseBody: params.responseBody as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    streamContent: params.streamContent as any,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    streamProgress: params.streamProgress as any,
    metadata: {
      ...params.metadata,
      performance: {
        ...params.metadata?.performance,
        usageEstimated: params.usageEstimated,
        ...(params.ttfbToFirstThinkingMs != null && {
          ttfbToFirstThinkingMs: params.ttfbToFirstThinkingMs,
        }),
        ...(params.ttfbToFirstTextMs != null && { ttfbToFirstTextMs: params.ttfbToFirstTextMs }),
        ...(params.thinkingDurationMs != null && { thinkingDurationMs: params.thinkingDurationMs }),
      },
      ...((params.thinkingDurationMs != null || params.ttfbToFirstThinkingMs != null) && {
        request: { ...params.metadata?.request, thinkingMode: true },
      }),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
    } as any,
    toolCallsCount: params.toolCallsCount,
    retryCount: params.retryCount ?? 0,
    streamCompletedAt: new Date(),
    lastUpdatedAt: new Date(),
  }
}

export async function finalizeStreamLog(
  logId: string,
  params: FinalizeStreamParams,
  db?: DbClient,
): Promise<void> {
  if (!logId || logId.startsWith('temp-')) {
    logger.warn({ logId }, 'Skipping finalization for temporary log ID')
    return
  }

  const doFinalize = async (trx: DbClient) => {
    const responseTimeMs = Date.now() - params.startTime
    await withDbTimeout(
      trx
        .update(requestLogs)
        .set(buildFinalizeValues(params, responseTimeMs))
        .where(eq(requestLogs.id, logId)),
    )

    if (params.attemptId && !params.attemptId.startsWith('temp-')) {
      await withDbTimeout(
        trx
          .update(requestAttempts)
          .set({
            status: params.status,
            statusCode: params.statusCode,
            durationMs: responseTimeMs,
            ...(params.providerTtfbMs !== undefined && { ttfbMs: params.providerTtfbMs }),
            retryCount: params.retryCount ?? 0,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerResponseBody: params.providerResponseBody as any,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerResponseDiff:
              params.providerResponseDiff ??
              (params.providerResponseBody !== undefined && params.responseBody !== undefined
                ? (computeJsonDiff(params.responseBody, params.providerResponseBody) as any)
                : null),
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            providerResponseHeaders: params.providerResponseHeaders as any,
          })
          .where(eq(requestAttempts.id, params.attemptId)),
      )
    }

    logger.debug(
      {
        logId,
        attemptId: params.attemptId,
        responseTimeMs,
        tokens: params.inputTokens + params.outputTokens,
      },
      'Stream log finalized',
    )
  }

  try {
    if (db) {
      await doFinalize(db)
    } else {
      const dbInstance = getDatabase()
      await dbInstance.transaction(async (trx) => doFinalize(trx))
    }
  } catch (error) {
    logger.error({ error, logId }, 'Failed to finalize stream log')
    if (!IS_PRODUCTION) throw error
  }
}

export async function markStreamFailed(
  logId: string,
  attemptId: string,
  error: { message: string; type?: string; statusCode?: number },
): Promise<void> {
  if (!logId || logId.startsWith('temp-')) {
    logger.warn({ logId }, 'Skipping failure mark for temporary log ID')
    return
  }
  try {
    const db = getDatabase()
    await db.transaction(async (trx) => {
      await withDbTimeout(
        trx
          .update(requestLogs)
          .set({
            status: 'failure',
            streamStatus: 'failed',
            isComplete: true,
            errorMessage: error.message,
            errorType: error.type,
            statusCode: error.statusCode,
            lastUpdatedAt: new Date(),
          })
          .where(eq(requestLogs.id, logId)),
      )
      if (attemptId && !attemptId.startsWith('temp-')) {
        await withDbTimeout(
          trx
            .update(requestAttempts)
            .set({ status: 'failure', statusCode: error.statusCode })
            .where(eq(requestAttempts.id, attemptId)),
        )
      }
    })
    logger.debug({ logId, error }, 'Stream marked as failed')

    // Report stream failure to x-tinker
    const err = new Error(error.message || 'Stream failed')
    err.name = error.type || 'stream_error'
    reportFailureToXTinker(err, {
      event: 'stream_failed',
      requestId: logId,
      attemptId,
      statusCode: String(error.statusCode ?? ''),
      errorType: error.type ?? 'stream_error',
      errorMessage: error.message,
    })
  } catch (err) {
    logger.warn({ error: err, logId }, 'Failed to mark stream as failed')
  }
}

/**
 * 流被中止时的日志落库（单次原子收尾，调用方不得再并发调用 logRequest/finalizeStreamLog）。
 *
 * @param hadPartialData 是否已收到过数据：
 *   true：客户端已经拿到部分/完整内容后主动挂断（如 OMP 类 agent 解析出完整
 *   tool_call 就提前收工）——网关自身没有故障，标记为 `cancelled`，不计入失败率。
 *   false：还没收到任何数据就断开，更像真实网络故障，保留 `failure`。
 * @param opts.forceCancelled TTFB 阶段客户端断开（client signal abort）视为主动取消，
 *   强制记为 `cancelled`，且不向 x-tinker 上报失败。
 * @param opts.usage 已采集的 usage（断开前流中提取），随收尾一次性入账。
 * @param opts.responseModelName Provider 响应中的实际模型名（断开前已采集），深合并进
 *   metadata.routing 供查询展示；不覆盖已有的 routeChain / actualModelName 等字段。
 * @param opts.terminalSeen 客户端挂断前已见到流的终止事件（finish_reason /
 *   response.completed）：内容已完整送达，errorMessage 标记
 *   `Client disconnected after complete response`，metadata.routing.disconnectKind
 *   = 'complete_then_hangup' 供 UI 区分降噪；仍未收到任何数据的断连保持 failure 上报。
 */
export async function markStreamAborted(
  logId: string,
  attemptId: string,
  hadPartialData: boolean,
  opts?: {
    forceCancelled?: boolean
    usage?: { inputTokens: number; outputTokens: number }
    responseModelName?: string | null
    terminalSeen?: boolean
    /** 请求形态：修正初始行的 streaming 占位（responses 路径无 upgradeToStreamLog 兜底） */
    isStreaming?: boolean
    /** 客户端断开的网关侧状态码语义；不传默认 499 */
    statusCode?: number
    /** 请求耗时（Date.now()-startTime），修正初始行 responseTimeMs=0 占位 */
    responseTimeMs?: number
    /** 断开前已采集的流内容（thinking/content/allChunks），随收尾落库 */
    streamContent?: StreamContent
    /** 断开前已采集的流进度 */
    streamProgress?: StreamProgress
    /** 客户端视角的响应体摘要（与 finalize 路径形状对齐） */
    responseBody?: unknown
    /** Provider 视角的响应体摘要（写入 attempt） */
    providerResponseBody?: unknown
  },
): Promise<void> {
  if (!logId || logId.startsWith('temp-')) {
    logger.warn({ logId }, 'Skipping abort mark for temporary log ID')
    return
  }
  const cancelled = opts?.forceCancelled || hadPartialData
  const status = cancelled ? 'cancelled' : 'failure'
  const errorMessage = opts?.forceCancelled
    ? 'Client cancelled request'
    : opts?.terminalSeen
      ? 'Client disconnected after complete response'
      : hadPartialData
        ? 'Client disconnected after receiving data'
        : 'Client disconnected'
  const usage = opts?.usage
  const inputTokens = usage?.inputTokens ?? 0
  const outputTokens = usage?.outputTokens ?? 0
  // 断开细分：终止事件已见（完整送达）| 有数据中途取消 | 零数据断开（上游慢/无输出信号）
  const disconnectKind = opts?.terminalSeen
    ? 'complete_then_hangup'
    : hadPartialData
      ? 'mid_stream_cancel'
      : 'no_data_received'
  try {
    const db = getDatabase()
    await db.transaction(async (trx) => {
      await withDbTimeout(
        trx
          .update(requestLogs)
          .set({
            status,
            streamStatus: 'aborted',
            isComplete: true,
            errorMessage,
            errorType: 'client_disconnect',
            // 客户端断开的网关侧语义码；同时修正初始行 statusCode=200 占位
            statusCode: opts?.statusCode ?? 499,
            ...(opts?.responseTimeMs !== undefined && { responseTimeMs: opts.responseTimeMs }),
            ...(opts?.isStreaming !== undefined && {
              streaming: opts.isStreaming ? 'true' : 'false',
            }),
            ...(usage && {
              inputTokens,
              outputTokens,
              totalTokens: inputTokens + outputTokens,
            }),
            ...(opts?.streamContent !== undefined && {
              streamContent: opts.streamContent,
            }),
            ...(opts?.streamProgress !== undefined && {
              streamProgress: opts.streamProgress,
            }),
            ...(opts?.responseBody !== undefined && {
              responseBody: opts.responseBody,
            }),
            metadata: sql`${requestLogs.metadata} || jsonb_build_object('routing', coalesce(${requestLogs.metadata}->'routing', '{}'::jsonb) || jsonb_build_object(${sql.join(
              [
                sql`'disconnectKind'`,
                sql`${disconnectKind}::text`,
                ...(opts?.responseModelName
                  ? [sql`'responseModelName'`, sql`${opts.responseModelName}::text`]
                  : []),
              ],
              sql`, `,
            )}))`,
            lastUpdatedAt: new Date(),
          })
          .where(eq(requestLogs.id, logId)),
      )
      if (attemptId && !attemptId.startsWith('temp-')) {
        await withDbTimeout(
          trx
            .update(requestAttempts)
            .set({
              status,
              statusCode: opts?.statusCode ?? 499,
              ...(opts?.responseTimeMs !== undefined && { durationMs: opts.responseTimeMs }),
              ...(opts?.providerResponseBody !== undefined && {
                providerResponseBody: opts.providerResponseBody,
              }),
            })
            .where(eq(requestAttempts.id, attemptId)),
        )
      }
    })
    logger.debug({ logId, status }, 'Stream marked as aborted')

    // Report stream abort to x-tinker（仅未收到任何数据的断连才算需要关注的失败）
    if (!hadPartialData && !opts?.forceCancelled) {
      const err = new Error(errorMessage)
      err.name = 'client_disconnect'
      reportFailureToXTinker(err, {
        event: 'stream_aborted',
        requestId: logId,
        attemptId,
        errorType: 'client_disconnect',
        errorMessage,
      })
    }

    // usage 已入账则同步计成本（原 cancel 路径经 logRequest 收尾时由其记录，收敛后由本函数承担）
    if (usage && usage.inputTokens + usage.outputTokens > 0) {
      await recordAbortedStreamCost(logId, inputTokens, outputTokens)
    }
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to mark stream as aborted')
  }
}

/**
 * 断连流收尾的成本入账：从已落库的日志行取密钥/模型/服务商上下文。
 * 失败仅告警（成本记录非关键路径，与 recordCost 内部容错一致）。
 */
async function recordAbortedStreamCost(
  logId: string,
  inputTokens: number,
  outputTokens: number,
): Promise<void> {
  try {
    const db = getDatabase()
    const rows = await withDbTimeout(
      db
        .select({
          workspaceId: requestLogs.workspaceId,
          virtualKeyId: requestLogs.virtualKeyId,
          virtualKeyName: requestLogs.virtualKeyName,
          modelName: requestLogs.modelName,
          providerName: requestLogs.providerName,
        })
        .from(requestLogs)
        .where(eq(requestLogs.id, logId))
        .limit(1),
    )
    const row = rows[0]
    if (!row?.providerName) return
    await costService.recordCost({
      requestLogId: logId,
      workspaceId: row.workspaceId ?? undefined,
      keyId: row.virtualKeyId ?? undefined,
      keyName: row.virtualKeyName ?? undefined,
      modelName: row.modelName ?? undefined,
      providerName: row.providerName,
      inputTokens,
      outputTokens,
    })
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to record cost for aborted stream')
  }
}
export async function markAttemptFailed(params: {
  logId: string
  attemptId: string
  statusCode: number
  errorMessage: string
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
      await withDbTimeout(
        trx
          .update(requestLogs)
          .set({
            status: 'failure',
            statusCode: params.statusCode,
            errorMessage: params.errorMessage,
            failoverReason: params.failoverReason,
            isComplete: true,
            streamStatus: 'failed',
            lastUpdatedAt: new Date(),
            ...(params.retryCount !== undefined && { retryCount: params.retryCount }),
            ...(params.responseTimeMs !== undefined && { responseTimeMs: params.responseTimeMs }),
          })
          .where(eq(requestLogs.id, logId)),
      )

      if (attemptId && !attemptId.startsWith('temp-')) {
        await withDbTimeout(
          trx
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
            .where(eq(requestAttempts.id, attemptId)),
        )
      }
    })

    logger.debug(
      { logId, attemptId, statusCode: params.statusCode, failoverReason: params.failoverReason },
      'Attempt marked as failed',
    )

    // Report attempt failure to x-tinker
    const err = new Error(params.errorMessage || 'Attempt failed')
    err.name = 'attempt_error'
    reportFailureToXTinker(err, {
      event: 'attempt_failed',
      requestId: logId,
      attemptId,
      statusCode: String(params.statusCode),
      errorType: 'attempt_error',
      errorMessage: params.errorMessage,
      failoverReason: params.failoverReason ?? '',
      retryCount: String(params.retryCount ?? 0),
      responseTimeMs: params.responseTimeMs != null ? String(params.responseTimeMs) : '',
      providerTtfbMs: params.providerTtfbMs != null ? String(params.providerTtfbMs) : '',
    })
  } catch (error) {
    logger.warn({ error, logId }, 'Failed to mark attempt as failed')
  }
}
