import type { Context } from 'hono'

import { loadConfig } from '../../../config'
import logger from '../../../lib/logger'
import type { VirtualKey } from '@xartifact/x-herald-db'
import type { StandardRequest } from '@xartifact/x-herald-shared'

import { accessModelRouter } from '../../services/access-model-router'
import { resolveSessionIdentity } from '../../services/session-identity'
import { buildRouteChainSnapshot } from '../../services/routing-trace-recorder'
import { identifyClient, resolveClientIp } from '../../services/client-identifier'
import { handleGatewayError } from '../../services/error-handler'
import { markStreamAborted } from '../../services/log-service'
import { logEventBus } from '../../services/log-event-bus'
import { ModelNotFoundError } from '../../services/model-group-router'
import {
  getProviderProtocol,
  getProviderUrl,
  listEnabledProtocols,
} from '../../services/protocol-detector'
import {
  handleNonStreamingResponse,
  handleStreamingResponse,
} from '../../services/response-handlers'
import { getTransformer, createTransformerContext } from '../../transformer'
import { AbortManager } from '../shared/abort-manager'
import { executeFailoverIteration } from '../shared/failover-executor'
import { ChatCompletionCandidateExecutor } from './chat-completion-executor'

export async function handleOpenAIChatCompletion(
  c: Context,
  isStreaming: boolean,
  preprocessedBody?: Record<string, unknown>,
  testInstanceId?: string,
  fim = false,
): Promise<Response> {
  const startTime = Date.now()
  const requestId = c.get('requestId') ?? crypto.randomUUID()
  const virtualKey = c.get('virtualKey') as VirtualKey
  const clientIp = resolveClientIp(c)
  const userAgent = c.req.header('user-agent') || 'unknown'
  const requestPath = c.req.path
  const requestMethod = c.req.method

  const clientRequestHeaders: Record<string, string> = {}
  c.req.raw.headers.forEach((value, key) => {
    clientRequestHeaders[key.toLowerCase()] = value
  })

  const clientInfo = identifyClient(userAgent, clientRequestHeaders)
  // 会话标识在 body 可用后才解析（prompt_cache_key 与头部同属一等来源），
  // 见 services/session-identity.ts
  let conversationId: string | undefined
  const incomingProtocol = 'openai' as const
  let retryCount = 0

  try {
    const rawBody =
      (preprocessedBody as { model?: string; [key: string]: unknown }) ??
      ((await c.req.json()) as { model?: string; [key: string]: unknown })

    conversationId = resolveSessionIdentity({ headers: clientRequestHeaders, body: rawBody })?.key

    logger.info(
      { requestId, model: rawBody.model, protocol: incomingProtocol },
      'Processing chat completion',
    )

    const ingressTransformer = getTransformer(incomingProtocol)
    if (!ingressTransformer?.normalizeRequest)
      throw new Error(`No transformer found for protocol: ${incomingProtocol}`)

    const ctx = createTransformerContext(requestId)
    // Only the pinned management route accepts suffix completions. Normalize a
    // routing view while preserving the original text payload for forwarding and logs.
    const routingBody = fim
      ? { model: rawBody.model, messages: [{ role: 'user', content: rawBody.prompt }] }
      : rawBody
    const standardReq = (await ingressTransformer.normalizeRequest(
      routingBody,
      ctx,
    )) as StandardRequest
    const standardRequestBody = standardReq

    if (virtualKey.allowedModels?.length && !virtualKey.allowedModels.includes(standardReq.model)) {
      return c.json(
        {
          error: {
            type: 'permission_error',
            message: 'Your API key does not have permission to use this model',
          },
        },
        403,
      )
    }
    const requestGroupId = c.get('heraldRequestId') ?? crypto.randomUUID()
    const candidates = await accessModelRouter.routeCandidates({
      testInstanceId,
      requestedModel: standardReq.model,
      streaming: standardReq.stream || false,
      hasTools: !!standardReq.tools?.length,
      requestGroupId,
      hasVision: standardReq.messages.some(
        (m) => Array.isArray(m.content) && m.content.some((c) => c.type === 'image_url'),
      ),
      virtualKeyId: virtualKey.id,
      workspaceId: virtualKey.workspaceId,
      request: standardReq,
    })
    if (testInstanceId && (candidates.length !== 1 || candidates[0].instance.id !== testInstanceId))
      throw new ModelNotFoundError(standardReq.model)
    if (!candidates.length) throw new ModelNotFoundError(standardReq.model)

    // 构建路由链路快照（供日志/查询使用）
    const routeChain = buildRouteChainSnapshot(
      candidates,
      standardReq.model,
      undefined, // accessModel 可从 candidates[0].mapping 推导
      candidates[0]?.matchedRule
        ? {
            id: candidates[0].matchedRule.id,
            name: candidates[0].matchedRule.name,
            priority: candidates[0].matchedRule.priority,
            conditions: candidates[0].matchedRule.conditions,
          }
        : undefined,
    )

    const config = loadConfig()
    const abortManager = new AbortManager(c.req.raw.signal)
    abortManager.registerClientDisconnect()

    const req = {
      rawBody,
      fim,
      standardReq,
      standardRequestBody,
      virtualKey,
      clientRequestHeaders,
      clientIp,
      userAgent,
      clientType: clientInfo.type,
      requestPath,
      requestMethod,
      conversationId,
      isStreaming,
      incomingProtocol,
      startTime,
      requestId,
    }

    try {
      for (let i = 0; i < candidates.length; i++) {
        const routeResult = candidates[i]
        const { instance, provider, group, decision, mapping, matchedRule, perf } = routeResult
        const isLastCandidate = i === candidates.length - 1

        if (i > 0)
          logger.info(
            { requestId, instanceId: instance.id, instanceName: instance.name, candidateIdx: i },
            '[Failover] Trying next candidate instance',
          )

        logger.debug(
          {
            requestId,
            originalModel: mapping.originalModel,
            resolvedModel: mapping.modelName,
            groupName: group.name,
            provider: provider.name,
            actualModel: instance.actualModelName,
            strategy: decision.strategy,
            instanceCost: instance.costPer1kTokens,
          },
          'Model routed via group',
        )

        const targetProtocol = getProviderProtocol(incomingProtocol, provider)
        // 协议不匹配即拒绝：网关不替客户端更换协议（透明代理原则）。
        if (!targetProtocol) {
          const supported = listEnabledProtocols(provider)
          return c.json(
            {
              error: {
                type: 'protocol_error',
                message:
                  `Provider '${provider.name}' does not accept protocol '${incomingProtocol}'. ` +
                  `Enabled protocols: ${supported.length > 0 ? supported.join(', ') : '(none)'}`,
              },
            },
            400,
          )
        }
        const providerUrl = getProviderUrl(provider, targetProtocol)
        const isPassthroughEnabled =
          fim ||
          (config.sameProtocolPassthrough.enabled &&
            config.sameProtocolPassthrough.allowedProtocols.includes(incomingProtocol))

        if (!providerUrl) {
          if (!isLastCandidate) continue
          return c.json(
            {
              error: {
                type: 'protocol_error',
                message: `Protocol '${targetProtocol}' is enabled but has no baseUrl for provider '${provider.name}'`,
              },
            },
            400,
          )
        }

        const executor = new ChatCompletionCandidateExecutor({
          c,
          ctx,
          candidate: { instance, provider, group, matchedRule, mapping, decision },
          req,
          abortManager,
          providerUrl,
          isPassthroughEnabled,
          targetProtocol,
          retryCount,
          requestGroupId,
          candidateIndex: i,
          routeChain,
        })

        const retryConfig = {
          maxRetries: testInstanceId ? 0 : (instance.config?.retryConfig?.maxRetries ?? 2),
          baseDelay: instance.config?.retryConfig?.retryDelay ?? 500,
          maxDelay: 30000,
          retryableStatusCodes: instance.config?.retryConfig?.retryableStatusCodes ?? [
            429, 500, 502, 503, 504, 521, 524,
          ],
        }

        const result = await executeFailoverIteration({
          c,
          abortManager,
          isStreaming,
          isLastCandidate,
          requestId,
          providerName: provider.name,
          instanceName: instance.name,
          modelName: instance.actualModelName,
          startTime,
          getLogId: () => executor.logId,
          getAttemptId: () => executor.attemptId,
          getPreprocessEndTime: () => executor.preprocessEndTime,
          clientIp,
          userAgent,
          requestPath,
          requestMethod,
          rawBody,
          baselineTtfbP95: perf?.ttfbP95 ?? perf?.ttfbAvg ?? undefined,
          instanceTimeoutConfig: instance.config?.timeoutConfig ?? null,
          retryConfig,
          logFailoverAttempts: instance.config?.logFailoverAttempts ?? true,
          onPrepareRequest: () => executor.prepareRequest(),
          onRetry: (a, d, r) => executor.retry(a, d, r),
          onRecordFailure: () => executor.recordFailure(),
          onRecordSuccess: () => executor.recordSuccess(),
          onMarkLogAsFailed: (params) => executor.markLogFailed(params),
          onLogEventBusEmitAborted: (id) => executor.emitAbortedEvent(id),
          handleGatewayError: (code, msg) => executor.gatewayError(code, msg),
          handleProviderError: (resp, rb) => executor.providerError(resp, rb),
          handleProviderErrorPassthrough: (resp, rb) => executor.providerErrorPassthrough(resp, rb),
        })

        retryCount = result.retryCount ?? 0
        if (result.type === 'abort') {
          if (result.aborted === 'client_disconnect') {
            // 客户端断开（TTFB 阶段）：记录为 cancelled，不计入失败率
            logger.info(
              { requestId, logId: executor.logId },
              'Client disconnected, marking as cancelled',
            )
            if (executor.logId) {
              await markStreamAborted(executor.logId, executor.attemptId ?? '', false, {
                forceCancelled: true,
                isStreaming,
                responseTimeMs: Date.now() - startTime,
              })
              logEventBus.emitLog({
                event: 'aborted',
                workspaceId: virtualKey.workspaceId,
                logId: executor.logId,
              })
            }
            return new Response(null, { status: 499 })
          }
          return handleGatewayError({
            error: new Error('Request aborted'),
            c,
            virtualKey,
            requestHeaders: clientRequestHeaders,
            providerRequestHeaders: executor.providerRequestHeaders,
            rawBody,
            clientIp,
            userAgent,
            requestPath,
            requestMethod,
            isStreaming,
            startTime,
            transformedBody: executor.transformedBody,
            incomingProtocol,
            targetProtocol,
            logId: executor.logId,
            retryCount,
          })
        }
        if (result.type === 'failover') {
          logger.warn(
            { requestId, instanceId: instance.id, statusCode: result.response?.status },
            '[Failover] Instance failed, switching to next candidate',
          )
          continue
        }
        if (result.type === 'error') return result.response!

        const handlerParams = {
          c,
          response: result.response!,
          ctx,
          incomingProtocol,
          targetProtocol,
          virtualKey,
          provider,
          originalModelName: String(rawBody.model || 'unknown'),
          resolvedModelName: mapping.modelName,
          mappingType: mapping.mappingType,
          isMapped: mapping.isMapped,
          startTime,
          preprocessEndTime: executor.preprocessEndTime,
          providerTtfbTime: Date.now(),
          requestHeaders: clientRequestHeaders,
          providerRequestHeaders: executor.providerRequestHeaders,
          rawBody,
          standardRequestBody,
          transformedBody: executor.transformedBody,
          clientIp,
          userAgent,
          requestPath,
          requestMethod,
          conversationId,
          isPassthroughEnabled,
          clientType: clientInfo.type,
          logId: executor.logId,
          attemptId: executor.attemptId,
          retryCount,
          request: c.req.raw,
          routingTrace: {
            matchedRuleId: matchedRule?.id,
            matchedRuleName: matchedRule?.name,
            matchedRulePriority: matchedRule?.priority,
            modelGroupId: group.id,
            modelGroupName: group.name,
            instanceId: instance.id,
            actualModelName: instance.actualModelName,
            strategy: decision.strategy,
            instanceCost: instance.costPer1kTokens,
            routeChain,
          },
        }

        return standardReq.stream === true
          ? handleStreamingResponse(handlerParams)
          : handleNonStreamingResponse(handlerParams)
      }
    } finally {
      abortManager.dispose()
    }

    throw new Error('All candidate instances exhausted')
  } catch (error) {
    logger.error({ error, requestId }, 'Gateway error')
    return handleGatewayError({
      error,
      c,
      virtualKey,
      requestHeaders: {},
      clientIp,
      userAgent,
      clientType: clientInfo.type,
      requestPath,
      requestMethod,
      isStreaming,
      startTime,
      incomingProtocol,
      retryCount,
    })
  }
}
