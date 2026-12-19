import { computeJsonDiff } from '@xartifact/x-herald-shared'

import { UPSTREAM_STREAM_IDLE_TIMEOUT_MS } from '@xartifact/x-herald-shared'

import logger from '../../../lib/logger'

import { getTransformer } from '../../transformer'
import { rateLimitEngine } from '../rate-limit-engine'
import { logEventBus } from '../log-event-bus'
import { costService } from '../../../features/costs/service'
import {
  upgradeToStreamLog,
  finalizeStreamLog as finalizeStreamLogRecord,
  markStreamFailed,
  markStreamAborted,
} from '../log-service'
import { extractMetadata } from '../metadata-extractor'
import type { ResponseHandlerParams } from './params'
import {
  StreamResponseCollector,
  createModelRemapStream,
  extractProviderResponseHeaders,
  getClientStreamingHeaders,
  mergeResponseHeaders,
} from './shared'

interface StreamTimings {
  ttfbToFirstThinkingMs?: number
  ttfbToFirstTextMs?: number
  thinkingDurationMs?: number
}

function buildStreamTimings(
  providerTtfbTime: number,
  collector: StreamResponseCollector,
): StreamTimings {
  const { firstThinkingChunkTime, firstTextChunkTime } = collector.getFirstChunkTimes()
  return {
    ttfbToFirstThinkingMs:
      firstThinkingChunkTime != null && providerTtfbTime > 0
        ? firstThinkingChunkTime - providerTtfbTime
        : undefined,
    ttfbToFirstTextMs:
      firstTextChunkTime != null && providerTtfbTime > 0
        ? firstTextChunkTime - providerTtfbTime
        : undefined,
    thinkingDurationMs:
      firstThinkingChunkTime != null && firstTextChunkTime != null
        ? firstTextChunkTime - firstThinkingChunkTime
        : undefined,
  }
}

interface FinalizeContext {
  logId: string
  attemptId: string
  clientCollector: StreamResponseCollector
  providerCollector: StreamResponseCollector
  standardCollector: StreamResponseCollector
  needsTransformation: boolean
  startTime: number
  preprocessEndTime: number
  providerTtfbTime: number
  mergedHeaders: Record<string, string>
  providerResponseHeaders: Record<string, string>
  params: ResponseHandlerParams
  targetProtocol: string
  incomingProtocol: string
}

async function finalizeStreamWithLog(
  ctx: FinalizeContext,
  status: 'success' | 'failure',
): Promise<void> {
  const {
    logId,
    attemptId,
    clientCollector,
    providerCollector,
    standardCollector,
    needsTransformation,
    startTime,
    preprocessEndTime,
    providerTtfbTime,
    mergedHeaders,
    providerResponseHeaders,
    params,
    targetProtocol,
    incomingProtocol,
  } = ctx
  const usage = clientCollector.getUsage()
  const totalTokens = usage.inputTokens + usage.outputTokens
  if (params.virtualKey?.id && totalTokens > 0) {
    rateLimitEngine.check(params.virtualKey.id, {}, totalTokens)
  }
  const fullContent = clientCollector.getFullContent()
  const providerProgress = providerCollector.getProgress()
  const progress = { ...clientCollector.getProgress(), lastChunkAt: providerProgress.lastChunkAt }
  const now = Date.now()
  const timings = buildStreamTimings(providerTtfbTime, clientCollector)
  const responseContent = needsTransformation
    ? standardCollector.getFullContent()
    : providerCollector.getFullContent()

  const metadata = extractMetadata({
    requestBody: params.rawBody,
    standardRequestBody: params.standardRequestBody,
    standardResponseBody: responseContent,
    responseBody: fullContent,
    responseTimeMs: now - startTime,
    gatewayOverheadMs: preprocessEndTime - startTime,
    providerTtfbMs: providerTtfbTime - preprocessEndTime,
    streamDurationMs: now - providerTtfbTime,
    outputTokens: usage.outputTokens,
    hasStreamedContent:
      fullContent.contentChunks.length > 0 || fullContent.thinkingBlocks.length > 0,
    conversationId: params.conversationId,
  })

  if (params.routingTrace || params.originalModelName) {
    metadata.routing = {
      requestedModel: params.originalModelName,
      ...params.routingTrace,
      responseModelName:
        providerCollector.getProviderModel() ?? params.routingTrace?.responseModelName,
    }
  }

  await finalizeStreamLogRecord(logId, {
    attemptId,
    status,
    statusCode: status === 'success' ? 200 : 500,
    startTime,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    usageEstimated: usage.estimated,
    providerTtfbMs: providerTtfbTime > 0 ? providerTtfbTime - preprocessEndTime : undefined,
    providerResponseHeaders,
    clientResponseHeaders: mergedHeaders,
    providerResponseBody: {
      ...(providerCollector.getSummary(targetProtocol) as Record<string, unknown>),
      streamContent: providerCollector.getFullContent(),
      streamProgress: providerCollector.getProgress(),
    },
    responseBody: {
      ...(clientCollector.getSummary(incomingProtocol) as Record<string, unknown>),
      streamContent: fullContent,
      streamProgress: progress,
    },
    providerResponseDiff: computeJsonDiff(
      {
        ...(clientCollector.getSummary(incomingProtocol) as Record<string, unknown>),
        streamContent: fullContent,
        streamProgress: progress,
      },
      {
        ...(providerCollector.getSummary(targetProtocol) as Record<string, unknown>),
        streamContent: providerCollector.getFullContent(),
        streamProgress: providerCollector.getProgress(),
      },
    ),
    streamContent: fullContent,
    streamProgress: progress,
    metadata,
    toolCallsCount: metadata.toolCalls?.tools?.length,
    retryCount: params.retryCount,
    ...timings,
  })

  logEventBus.emitLog({
    event: 'completed',
    workspaceId: params.virtualKey.workspaceId,
    logId,
    status,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    responseTimeMs: now - startTime,
    thinkingDurationMs: timings.thinkingDurationMs,
  })

  if (params.virtualKey?.id && params.provider.name && usage.inputTokens + usage.outputTokens > 0) {
    await costService.recordCost({
      requestLogId: logId,
      workspaceId: params.virtualKey.workspaceId,
      keyId: params.virtualKey.id,
      keyName: params.virtualKey.name,
      modelName: params.resolvedModelName || params.originalModelName,
      providerName: params.provider.name,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      instanceCost: params.routingTrace?.instanceCost,
    })
  }
}

export async function handleStreamingResponse(params: ResponseHandlerParams): Promise<Response> {
  const {
    response,
    ctx,
    provider,
    originalModelName,
    resolvedModelName,
    isMapped,
    startTime,
    preprocessEndTime,
    providerTtfbTime,
    incomingProtocol,
    targetProtocol,
  } = params

  const logId = params.logId || 'temp-' + Date.now()
  const attemptId = params.attemptId || 'temp-' + Date.now()
  await upgradeToStreamLog(logId)

  logEventBus.emitLog({
    event: 'started',
    workspaceId: params.virtualKey.workspaceId,
    logId,
    modelName: resolvedModelName || originalModelName || 'unknown',
    originalModelName: originalModelName ?? undefined,
    providerName: provider.name,
    virtualKeyName: params.virtualKey.name ?? undefined,
    startTime,
    incomingProtocol,
  })

  const providerCollector = new StreamResponseCollector()
  const standardCollector = new StreamResponseCollector()
  const clientCollector = new StreamResponseCollector()
  let chunkEmitCount = 0
  let lastChunkEmitTime = Date.now()

  const providerResponseHeaders = extractProviderResponseHeaders(response)
  const clientResponseHeaders = getClientStreamingHeaders(providerResponseHeaders['content-type'])
  const needsTransformation = targetProtocol !== incomingProtocol && !params.isPassthroughEnabled

  const makeCollectorTransform = (collector: StreamResponseCollector) =>
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        const text = new TextDecoder().decode(chunk)
        for (const line of text.split('\n')) {
          if (line.startsWith('data:')) {
            const d = line.slice(5).trim()
            if (d !== '[DONE]') collector.processEvent(d)
          }
        }
        controller.enqueue(chunk)
      },
    })

  // Use ReadableStream<Uint8Array> (base type) to avoid ArrayBuffer vs ArrayBufferLike variance
  let transformedStream: ReadableStream<Uint8Array> | null =
    response.body as ReadableStream<Uint8Array> | null
  if (needsTransformation && transformedStream) {
    transformedStream = transformedStream.pipeThrough(makeCollectorTransform(providerCollector))
    ctx.state.set('streamDirection', 'normalize')
    const ingressTransformer = getTransformer(targetProtocol)
    if (ingressTransformer?.transformStream) {
      transformedStream = (await ingressTransformer.transformStream(
        transformedStream,
        ctx,
      )) as ReadableStream<Uint8Array>
    } else {
      logger.warn(
        { protocol: targetProtocol },
        'No stream normalizer available, skipping ingress transformation',
      )
    }
    transformedStream = transformedStream.pipeThrough(makeCollectorTransform(standardCollector))
    ctx.state.set('streamDirection', 'adapt')
    const egressTransformer = getTransformer(incomingProtocol)
    if (egressTransformer?.transformStream) {
      transformedStream = (await egressTransformer.transformStream(
        transformedStream,
        ctx,
      )) as ReadableStream<Uint8Array>
    } else {
      logger.warn(
        { protocol: incomingProtocol },
        'No stream adapter available, skipping egress transformation',
      )
    }
  } else if (transformedStream) {
    transformedStream = transformedStream.pipeThrough(makeCollectorTransform(providerCollector))
  }

  const mergedHeaders = mergeResponseHeaders(clientResponseHeaders, providerResponseHeaders)
  let isLogFinalized = false
  const finalizeCtx: FinalizeContext = {
    logId,
    attemptId,
    clientCollector,
    providerCollector,
    standardCollector,
    needsTransformation,
    startTime,
    preprocessEndTime,
    providerTtfbTime,
    mergedHeaders,
    providerResponseHeaders,
    params,
    targetProtocol,
    incomingProtocol,
  }

  const finalizeLog = async (status: 'success' | 'failure' = 'success') => {
    if (isLogFinalized) return
    isLogFinalized = true
    try {
      await finalizeStreamWithLog(finalizeCtx, status)
    } catch (error) {
      logger.error({ error, logId }, 'Failed to finalize stream log')
      await markStreamFailed(logId, attemptId, {
        message: error instanceof Error ? error.message : 'Unknown error',
        type: 'log_finalization_error',
      })
    }
  }

  let streamIdleTimer: NodeJS.Timeout | undefined
  const resetStreamIdleTimer = (controller: TransformStreamDefaultController<Uint8Array>) => {
    clearTimeout(streamIdleTimer)
    streamIdleTimer = setTimeout(() => {
      logger.warn(
        { logId },
        `Upstream stream idle timeout after ${UPSTREAM_STREAM_IDLE_TIMEOUT_MS / 1000}s, terminating`,
      )
      controller.terminate()
      finalizeLog('failure').catch(() => {})
    }, UPSTREAM_STREAM_IDLE_TIMEOUT_MS)
  }

  const usageExtractor = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      resetStreamIdleTimer(controller)
      const text = new TextDecoder().decode(chunk)
      for (const line of text.split('\n')) {
        if (!line.startsWith('data:')) continue
        const data = line.slice(5).trim()
        if (data === '[DONE]') continue
        clientCollector.processEvent(data)
        chunkEmitCount++
        const nowEmit = Date.now()
        if (chunkEmitCount % 10 === 0 || nowEmit - lastChunkEmitTime >= 500) {
          const usage = clientCollector.getUsage()
          const fullContent = clientCollector.getFullContent()
          logEventBus.emitLog({
            event: 'chunk',
            workspaceId: params.virtualKey.workspaceId,
            logId,
            outputTokens: usage.outputTokens,
            totalChunks: chunkEmitCount,
            hasThinking: fullContent.thinkingBlocks.length > 0,
            elapsedMs: nowEmit - startTime,
          })
          lastChunkEmitTime = nowEmit
        }
      }
      controller.enqueue(chunk)
    },
    async flush() {
      clearTimeout(streamIdleTimer)
      await finalizeLog('success')
    },
  })

  if (isMapped && originalModelName && transformedStream) {
    transformedStream = transformedStream.pipeThrough(
      createModelRemapStream(originalModelName),
    ) as unknown as ReadableStream<Uint8Array<ArrayBuffer>>
  }

  const finalStream = transformedStream?.pipeThrough(usageExtractor)

  if (params.request?.signal) {
    params.request.signal.addEventListener(
      'abort',
      async () => {
        const elapsedMs = Date.now() - startTime
        const hadPartialData = chunkEmitCount > 0
        // 终止事件已见（finish_reason/usage 终末 chunk）→ 内容完整送达后的提前挂断，
        // agent 客户端固有行为；未见 → 中途取消或连接异常。
        const completeThenHangup = clientCollector.hasFinished()
        const likelyCause = completeThenHangup
          ? 'complete_then_hangup'
          : hadPartialData
            ? 'client_cancelled_mid_stream'
            : 'no_data_received'
        logger.info(
          { logId, chunkEmitCount, elapsedMs, likelyCause },
          'Client disconnected, finalizing stream log',
        )
        clearTimeout(streamIdleTimer)
        if (isLogFinalized) {
          // 流已在 flush 中完成收尾（成功或已失败）：客户端断开只是读取完成后的正常收尾，
          // 不再覆盖已写入的状态，避免与 finalizeStreamLog 竞态产生矛盾记录。
          logger.info({ logId }, 'Stream already finalized, skipping abort mark')
          logEventBus.emitLog({
            event: 'aborted',
            workspaceId: params.virtualKey.workspaceId,
            logId,
          })
          return
        }
        isLogFinalized = true
        const usage = clientCollector.getUsage()
        const fullContent = clientCollector.getFullContent()
        const partialProgress = {
          ...clientCollector.getProgress(),
          lastChunkAt: providerCollector.getProgress().lastChunkAt,
        }
        const providerContent = providerCollector.getFullContent()
        const providerProgress = providerCollector.getProgress()
        // 单写者收尾：不再先 finalizeLog('failure') 再被 markStreamAborted 覆盖，
        // 消除实时订阅者看到 failure 闪现 + 双写竞态。
        // 断开时也要把已采集的思考/文本内容落库，否则详情页 Response 恒空。
        await markStreamAborted(logId, attemptId, hadPartialData, {
          usage: { inputTokens: usage.inputTokens, outputTokens: usage.outputTokens },
          responseModelName: providerCollector.getProviderModel(),
          terminalSeen: completeThenHangup,
          isStreaming: true,
          responseTimeMs: elapsedMs,
          streamContent: fullContent,
          streamProgress: partialProgress,
          responseBody: {
            ...(clientCollector.getSummary(incomingProtocol) as Record<string, unknown>),
            streamContent: fullContent,
            streamProgress: partialProgress,
          },
          providerResponseBody: {
            ...(providerCollector.getSummary(targetProtocol) as Record<string, unknown>),
            streamContent: providerContent,
            streamProgress: providerProgress,
          },
        })
        logEventBus.emitLog({ event: 'aborted', workspaceId: params.virtualKey.workspaceId, logId })
      },
      { once: true },
    )
  }

  return new Response(finalStream, { headers: mergedHeaders })
}
