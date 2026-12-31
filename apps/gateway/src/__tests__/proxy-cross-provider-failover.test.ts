/**
 * Cross-provider failover end-to-end test.
 *
 * Verifies that when the primary upstream provider fails, the gateway
 * automatically fails over to the next instance in the model group,
 * returning a successful response to the client.
 *
 * Scenario:
 *   - 1 access model "gpt-4-prod"
 *   - 1 model group "gpt-4-failover-group" with 2 instances from 2 different
 *     providers, same OpenAI protocol (realistic: multi-key or OpenAI + Groq)
 *   - Primary (priority=1) → Provider A
 *   - Fallback (priority=2) → Provider B
 *
 * What this validates:
 *   1. With both providers healthy: requests go to the primary (priority order)
 *   2. When primary returns 5xx: gateway fails over to backup and returns 200
 *   3. When primary times out: same failover path
 *   4. When both fail: gateway returns an error to the client
 *   5. The actual upstream request hits BOTH mocks in the failover case
 *      (not just one) — proving the failover actually happened
 *
 * Implementation note: each scenario lives in its own describe block with
 * its own beforeAll/afterAll. The circuit-breaker registry is in-memory,
 * so reusing one engine across many tests would leak "open circuit" state
 * from earlier failure scenarios into later healthy-provider scenarios.
 */

import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

import { createWorkspace } from '../features/workspaces/service'
import { eq } from '@xartifact/x-herald-db'
import { createMockUpstream, openaiChatCompletion } from '../test/mock-upstream'
import { createTestEngine, getAuthToken, destroyTestEngine } from '../test/setup'
import { getDatabase } from '../db/client'
import {
  providers,
  modelGroups,
  modelInstances,
  modelGroupMemberships,
  accessModels,
  virtualKeys,
} from '../db'
import { seedCanvasRoute } from '../test/canvas-route-helper'
import { invalidateVirtualKeyCache } from '../middleware/virtual-key'
import type { Hono } from 'hono'
import type { MockUpstream } from '../test/mock-upstream'

const PRIMARY_CONTENT = 'reply from primary (provider A)'
const BACKUP_CONTENT = 'recovered from backup (provider B)'

// ─────────────────────────────────────────────────────────────────────────────
// Shared setup helper — builds a 2-provider / 2-instance chain with a fresh engine.
// Used by every scenario so they are mutually isolated.
// ─────────────────────────────────────────────────────────────────────────────

interface ScenarioEnv {
  app: Hono
  primaryId: string
  mockA: MockUpstream
  mockB: MockUpstream
  virtualKey: string
  accessModelName: string
  primaryModelActualName: string
  backupModelActualName: string
  close(): Promise<void>
}

async function buildScenarioEnv(singleAttempt = false): Promise<ScenarioEnv> {
  const mockA = createMockUpstream()
  const mockB = createMockUpstream()
  const accessModelName = 'gpt-4-prod-' + crypto.randomUUID().slice(0, 8)
  const primaryModelActualName = 'gpt-4-turbo'
  const backupModelActualName = 'gpt-4-turbo-backup'

  const engine = await createTestEngine()
  const app = engine.app
  const db = getDatabase()

  void getAuthToken(app)

  const [providerA] = await db
    .insert(providers)
    .values({
      name: 'Provider A (primary)',
      apiKey: 'sk-test-a',
      protocols: { openai: { baseUrl: mockA.url, enabled: true } },
      enabled: true,
    })
    .returning()

  const [providerB] = await db
    .insert(providers)
    .values({
      name: 'Provider B (backup)',
      apiKey: 'sk-test-b',
      protocols: { openai: { baseUrl: mockB.url, enabled: true } },
      enabled: true,
    })
    .returning()

  const [group] = await db
    .insert(modelGroups)
    .values({
      name: 'gpt-4-failover-group-' + crypto.randomUUID().slice(0, 8),
      displayName: 'GPT-4 Failover Group',
      capabilities: {
        streaming: true,
        functionCalling: true,
        vision: false,
        jsonMode: true,
        maxTokens: 8192,
        contextWindow: 128000,
      },
      supportedProtocols: ['openai'],
      enabled: true,
    })
    .returning()

  const [instanceA] = await db
    .insert(modelInstances)
    .values({
      providerId: providerA.id,
      name: 'openai-primary',
      ...(singleAttempt ? { config: { retryConfig: { maxRetries: 0 } } } : {}),
      actualModelName: primaryModelActualName,
      weight: 100,
      enabled: true,
    })
    .returning()

  const [instanceB] = await db
    .insert(modelInstances)
    .values({
      providerId: providerB.id,
      name: 'openai-backup',
      actualModelName: backupModelActualName,
      weight: 100,
      enabled: true,
    })
    .returning()

  await db.insert(modelGroupMemberships).values([
    { groupId: group.id, instanceId: instanceA.id, priority: 0 },
    { groupId: group.id, instanceId: instanceB.id, priority: 1 },
  ])

  const [accessModel] = await db
    .insert(accessModels)
    .values({
      name: accessModelName,
      displayName: 'GPT-4 Prod',
      enabled: true,
      capabilities: null,
    })
    .returning()

  await seedCanvasRoute({
    amId: accessModel.id,
    amName: accessModelName,
    action: { type: 'route_to_group', targetId: group.id },
  })

  const virtualKey = 'xg_test_' + crypto.randomUUID().slice(0, 12)
  await db.insert(virtualKeys).values({
    key: virtualKey,
    name: 'cross-provider-failover-test',
    enabled: true,
    allowedModels: null,
    rateLimitRpm: null,
    rateLimitRpd: null,
    tokenLimitDaily: null,
    expiresAt: null,
    lastUsedAt: null,
    totalRequests: 0,
    totalTokens: 0n,
  })

  return {
    app,
    primaryId: instanceA.id,
    mockA,
    mockB,
    virtualKey,
    accessModelName,
    primaryModelActualName,
    backupModelActualName,
    async close() {
      invalidateVirtualKeyCache(virtualKey)
      mockA.close()
      mockB.close()
      await destroyTestEngine()
    },
  }
}

function chatRequest(env: ScenarioEnv) {
  return env.app.request('/api/v1/chat/completions', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${env.virtualKey}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      model: env.accessModelName,
      messages: [{ role: 'user', content: 'hi' }],
    }),
  })
}

// ─────────────────────────────────────────────────────────────────────────────
// Scenarios
// ─────────────────────────────────────────────────────────────────────────────

describe('cross-provider failover / both healthy', () => {
  let env: ScenarioEnv

  beforeAll(async () => {
    env = await buildScenarioEnv()
  })

  afterAll(async () => {
    await env.close()
  })

  it('routes to primary only (priority order)', async () => {
    env.mockA.setResponse(200, openaiChatCompletion({ content: PRIMARY_CONTENT }))
    env.mockB.setResponse(200, openaiChatCompletion({ content: BACKUP_CONTENT }))

    const res = await chatRequest(env)
    expect(res.status).toBe(200)

    const body = (await res.json()) as {
      choices: Array<{ message: { content: string } }>
    }
    expect(body.choices[0].message.content).toBe(PRIMARY_CONTENT)

    expect(env.mockA.receivedRequests.length).toBe(1)
    expect(env.mockB.receivedRequests.length).toBe(0)

    const aReq = env.mockA.lastRequest()
    expect((aReq.body as { model: string }).model).toBe(env.primaryModelActualName)
  })
})

describe('cross-provider failover / primary 5xx', () => {
  let env: ScenarioEnv

  beforeAll(async () => {
    env = await buildScenarioEnv()
  })

  afterAll(async () => {
    await env.close()
  })

  it('primary 500 → automatic failover to backup, client gets 200', async () => {
    env.mockA.setOpenAIError(500, 'Internal server error')
    env.mockB.setResponse(200, openaiChatCompletion({ content: BACKUP_CONTENT }))

    const res = await chatRequest(env)
    expect(res.status).toBe(200)

    const body = (await res.json()) as {
      choices: Array<{ message: { content: string } }>
    }
    expect(body.choices[0].message.content).toBe(BACKUP_CONTENT)

    expect(env.mockA.receivedRequests.length).toBeGreaterThanOrEqual(1)
    expect(env.mockB.receivedRequests.length).toBeGreaterThanOrEqual(1)
    const bReq = env.mockB.lastRequest()
    expect((bReq.body as { model: string }).model).toBe(env.backupModelActualName)
  })

  it('primary 429 → automatic failover to backup', async () => {
    env.mockA.setOpenAIError(429, 'Rate limit exceeded')
    env.mockB.setResponse(200, openaiChatCompletion({ content: BACKUP_CONTENT }))

    const res = await chatRequest(env)
    expect(res.status).toBe(200)

    const body = (await res.json()) as {
      choices: Array<{ message: { content: string } }>
    }
    expect(body.choices[0].message.content).toBe(BACKUP_CONTENT)

    expect(env.mockA.receivedRequests.length).toBeGreaterThanOrEqual(1)
    expect(env.mockB.receivedRequests.length).toBeGreaterThanOrEqual(1)
  })
})

describe('cross-provider failover / primary timeout', () => {
  let env: ScenarioEnv

  beforeAll(async () => {
    env = await buildScenarioEnv()
  })

  afterAll(async () => {
    await env.close()
  })

  it(
    'primary TTFB timeout → automatic failover to backup',
    async () => {
      // 90s delay far exceeds the gateway TTFB budget → treated as a timeout failure
      env.mockA.setDelayedResponse(90_000, 200, openaiChatCompletion({ content: 'too late' }))
      env.mockB.setResponse(200, openaiChatCompletion({ content: BACKUP_CONTENT }))

      const res = await chatRequest(env)
      expect(res.status).toBe(200)

      const body = (await res.json()) as {
        choices: Array<{ message: { content: string } }>
      }
      expect(body.choices[0].message.content).toBe(BACKUP_CONTENT)

      expect(env.mockA.receivedRequests.length).toBeGreaterThanOrEqual(1)
      expect(env.mockB.receivedRequests.length).toBeGreaterThanOrEqual(1)
    },
    { timeout: 120_000 },
  )
})

describe('cross-provider failover / both down', () => {
  let env: ScenarioEnv

  beforeAll(async () => {
    env = await buildScenarioEnv()
  })

  afterAll(async () => {
    await env.close()
  })

  it('both providers fail → client receives 5xx error', async () => {
    env.mockA.setOpenAIError(500, 'Primary down')
    env.mockB.setOpenAIError(500, 'Backup also down')

    const res = await chatRequest(env)
    expect(res.status).toBeGreaterThanOrEqual(500)

    const body = (await res.json()) as { error?: unknown }
    expect(body).toHaveProperty('error')
  })
})

describe('isolated benchmark and trace', () => {
  let env: ScenarioEnv
  let auth: string
  beforeAll(async () => {
    env = await buildScenarioEnv(true)
    auth = 'Bearer ' + (await getAuthToken(env.app))
  })
  afterAll(() => env.close())
  const pinned = (
    authorization = auth,
    id = env.primaryId,
    stream = false,
    workspaceId = '00000000-0000-0000-0000-000000000001',
  ) =>
    env.app.request('/api/model-groups/instances/' + id + '/chat/completions', {
      method: 'POST',
      headers: {
        authorization,
        'x-workspace-id': workspaceId,
        'x-herald-test-key': env.virtualKey,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: env.accessModelName,
        stream,
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })
  it('rejects virtual key alone and unrelated instances', async () => {
    expect((await pinned('Bearer ' + env.virtualKey)).status).toBe(401)
    expect((await pinned(auth, crypto.randomUUID())).ok).toBeFalse()
    expect(env.mockA.receivedRequests).toHaveLength(0)
    expect(env.mockB.receivedRequests).toHaveLength(0)
  })
  it('scopes pinned chat and its logs to the requested workspace and authorized model', async () => {
    const other = await createWorkspace(crypto.randomUUID())
    expect((await pinned(auth, env.primaryId, false, other.id)).status).toBe(403)
    await getDatabase()
      .update(virtualKeys)
      .set({ allowedModels: ['unrelated'] })
      .where(eq(virtualKeys.key, env.virtualKey))
    invalidateVirtualKeyCache(env.virtualKey)
    expect((await pinned()).status).toBe(403)
    await getDatabase()
      .update(virtualKeys)
      .set({ allowedModels: [env.accessModelName] })
      .where(eq(virtualKeys.key, env.virtualKey))
    invalidateVirtualKeyCache(env.virtualKey)
    expect(env.mockA.receivedRequests).toHaveLength(0)
    env.mockA.setResponse(200, openaiChatCompletion())
    const res = await pinned()
    expect(res.status).toBe(200)
    const path = '/api/logs/requests/' + res.headers.get('x-herald-request-id')
    expect(
      (
        await env.app.request(path, {
          headers: { authorization: auth, 'x-workspace-id': other.id },
        })
      ).status,
    ).toBe(404)
    env.mockA.setStreamResponse([
      'data: {"choices":[{"delta":{"content":"yes"}}]}\n\n',
      'data: [DONE]\n\n',
    ])
    const stream = await pinned(auth, env.primaryId, true)
    expect(await stream.text()).toContain('[DONE]')
    expect(env.mockB.receivedRequests).toHaveLength(0)
  })
  it('pins suffix completions, limits payloads, preserves text and never uses backup', async () => {
    const before = env.mockA.receivedRequests.length
    const send = (extra = {}, authorization = auth, id = env.primaryId) =>
      env.app.request('/api/model-groups/instances/' + id + '/completions', {
        method: 'POST',
        headers: {
          authorization,
          'x-herald-test-key': env.virtualKey,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: env.accessModelName,
          prompt: 'before',
          suffix: 'after',
          max_tokens: 128,
          ...extra,
        }),
      })
    expect((await send({ stream: true })).status).toBe(400)
    expect((await send({ max_tokens: 129 })).status).toBe(400)
    expect((await send({}, 'Bearer ' + env.virtualKey)).status).toBe(401)
    expect((await send({}, auth, crypto.randomUUID())).ok).toBeFalse()
    expect(env.mockA.receivedRequests.length).toBe(before)
    env.mockA.setResponse(200, {
      choices: [{ text: 'middle' }],
      usage: { prompt_tokens: 7, completion_tokens: 1 },
    })
    const response = await send()
    expect(response.status).toBe(200)
    expect(response.headers.get('x-herald-request-id')).toBeTruthy()
    expect(await response.json()).toMatchObject({
      choices: [{ text: 'middle' }],
      usage: { prompt_tokens: 7, completion_tokens: 1 },
    })
    const upstream = env.mockA.lastRequest()
    expect(upstream.url).toEndWith('/v1/completions')
    expect(upstream.body).toEqual({
      model: env.primaryModelActualName,
      prompt: 'before',
      suffix: 'after',
      max_tokens: 128,
    })
    expect(upstream.headers['x-herald-test-key']).toBeUndefined()
    env.mockA.setResponse(429, { error: { message: 'busy' } })
    expect((await send()).status).toBe(429)
    expect(env.mockA.receivedRequests.length).toBe(before + 2)
    expect(env.mockB.receivedRequests).toHaveLength(0)
  })
  it('pins A even on 503', async () => {
    const before = env.mockA.receivedRequests.length
    env.mockA.setResponse(503, { error: { message: 'busy' } })
    env.mockB.setResponse(200, openaiChatCompletion())
    const res = await pinned()
    expect(res.status).toBe(503)
    expect(env.mockA.receivedRequests).toHaveLength(before + 1)
    expect(env.mockB.receivedRequests).toHaveLength(0)
  })
  it('isolates concurrent groups, including failover', async () => {
    let count = 0
    env.mockA.setHandler(() =>
      ++count === 1
        ? Response.json({ error: { message: 'busy' } }, { status: 503 })
        : Response.json(openaiChatCompletion()),
    )
    const responses = await Promise.all([chatRequest(env), chatRequest(env)])
    const ids = responses.map((r) => r.headers.get('x-herald-request-id'))
    expect(new Set(ids).size).toBe(2)
    const histories = []
    for (const id of ids) {
      const path = '/api/logs/requests/' + id
      expect((await env.app.request(path)).status).toBe(401)
      const res = await env.app.request(path, { headers: { authorization: auth } })
      expect(res.status).toBe(200)
      const { data } = await res.json()
      expect(data.requestId).toBe(id)
      expect(JSON.stringify(data)).not.toContain('messages')
      expect(data.finalAttemptId).toBe(data.attempts.at(-1).attemptId)
      histories.push(data)
    }
    histories.sort((a, b) => a.attempts.length - b.attempts.length)
    expect(histories[0].attempts).toHaveLength(1)
    expect(histories[1].failedOver).toBeTrue()
    expect(histories[1].attempts).toMatchObject([
      {
        status: 'failure',
        actualModelName: env.primaryModelActualName,
        parameters: { model: { change: 'changed', after: env.primaryModelActualName } },
      },
      {
        status: 'success',
        actualModelName: env.backupModelActualName,
        parameters: { model: { change: 'changed', after: env.backupModelActualName } },
      },
    ])
  })
})
