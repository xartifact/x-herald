import {
  and,
  asc,
  eq,
  requestLogs as logs,
  requestAttempts as attempts,
} from '@xartifact/x-herald-db'
import { applyJsonDiff, type JsonDiff, type JsonValue } from '@xartifact/x-herald-shared'
import { getDatabase } from '../../../db/client'

const fields = [
  'model',
  'thinking',
  'reasoning_effort',
  'temperature',
  'top_p',
  'max_tokens',
  'max_completion_tokens',
  'logprobs',
  'top_logprobs',
]
function body(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null
  const record = value as Record<string, unknown>
  return record.truncated || record._truncated || record.__truncated || !Object.keys(record).length
    ? null
    : record
}
function outbound(source: Record<string, unknown> | null, full: unknown, diff: unknown) {
  if (full != null) return body(full)
  if (!source || !Array.isArray(diff)) return null
  try {
    return body(applyJsonDiff(source as JsonValue, diff as JsonDiff))
  } catch {
    return null
  }
}
function safe(key: string, v: unknown) {
  if (v === undefined || v === null) return true
  if (key === 'model') return typeof v === 'string' && /^[\w.:/@+-]{1,255}$/.test(v)
  if (key === 'reasoning_effort')
    return (
      typeof v === 'string' &&
      ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'].includes(v)
    )
  if (key === 'logprobs') return typeof v === 'boolean'
  if (key !== 'thinking') return typeof v === 'number'
  if (typeof v === 'boolean') return true
  const obj = body(v)
  return (
    obj &&
    Object.entries(obj).every(([k, x]) =>
      k === 'type'
        ? typeof x === 'string' && ['enabled', 'disabled', 'adaptive'].includes(x)
        : k === 'budget_tokens' && typeof x === 'number',
    )
  )
}
export function compareParameters(input: unknown, full: unknown, diff: unknown) {
  const source = body(input)
  const target = outbound(source, full, diff)
  return Object.fromEntries(
    fields.map((key) => {
      const before = source?.[key],
        after = target?.[key]
      if (!source || !target || !safe(key, before) || !safe(key, after))
        return [key, { change: 'unknown', before: undefined, after: undefined }]
      const change = Bun.deepEquals(before, after)
        ? 'unchanged'
        : before === undefined
          ? 'added'
          : after === undefined
            ? 'removed'
            : 'changed'
      return [key, { change, before, after }]
    }),
  )
}
export async function getRequestTrace(workspaceId: string, requestId: string) {
  const rows = await getDatabase()
    .select({
      logId: logs.id,
      attemptId: attempts.id,
      candidateIndex: attempts.candidateIndex,
      instanceId: attempts.instanceId,
      providerId: attempts.providerId,
      providerName: attempts.providerName,
      status: attempts.status,
      statusCode: attempts.statusCode,
      retryCount: attempts.retryCount,
      failoverReason: attempts.failoverReason,
      incomingProtocol: logs.incomingProtocol,
      targetProtocol: attempts.targetProtocol,
      input: logs.requestBody,
      full: attempts.transformedRequestBody,
      diff: attempts.transformedRequestDiff,
      metadata: logs.metadata,
    })
    .from(logs)
    .innerJoin(attempts, eq(logs.id, attempts.requestLogId))
    .where(
      and(
        eq(logs.workspaceId, workspaceId),
        eq(logs.requestGroupId, requestId),
        eq(attempts.requestGroupId, requestId),
      ),
    )
    .orderBy(asc(attempts.candidateIndex), asc(attempts.createdAt))
  if (!rows.length) return null
  const history = rows.map(({ input, full, diff, metadata, ...row }) => {
    const parameters = compareParameters(input, full, diff)
    const model = parameters.model.after ?? body(body(metadata)?.routing)?.actualModelName
    return {
      ...row,
      outbound: !!row.providerId,
      actualModelName: safe('model', model) ? (model ?? null) : null,
      parameters,
    }
  })
  const final = history.findLast((a) => a.outbound && a.status === 'success')
  return {
    requestId,
    outbound: history.some((a) => a.outbound),
    failedOver: history.some((a) => a.candidateIndex > 0),
    finalAttemptId: final?.attemptId ?? null,
    attempts: history,
  }
}
