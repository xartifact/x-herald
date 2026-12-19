import { describe, it, expect, beforeAll, afterAll } from 'bun:test'

import { openaiChatCompletion } from '../test/mock-upstream'
import { createProxyTestEnv } from '../test/proxy-test-helpers'
import type { ProxyTestEnv } from '../test/proxy-test-helpers'

/**
 * OpenAI 官方 SDK / Codex CLI 口径的兼容性：
 * - base_url = https://host/v1（官方写法）时，/v1/responses、/v1/models 可用
 * - Codex 私有头（originator: codex_*、x-codex-*、x-openai-internal-*）不得透传上游，
 *   否则 OpenAI Platform 会以 codex_byok_restricted_by_api_credit_promo 拒收 BYOK
 */
describe('OpenAI /v1 compatibility for official SDK and Codex CLI', () => {
  let env: ProxyTestEnv

  beforeAll(async () => {
    env = await createProxyTestEnv({
      protocol: 'openai',
      accessModelName: 'gpt-6.3-astra',
      actualModelName: 'gpt-6.3-astra',
    })
  })

  afterAll(async () => {
    await env.close()
  })

  it('serves /v1/responses and drops Codex-private headers before upstream', async () => {
    env.upstream.setResponse(200, {
      id: 'resp_1',
      object: 'response',
      model: 'gpt-6.3-astra',
      output: [],
      usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
    })

    const res = await env.app.request('/v1/responses', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.virtualKey}`,
        'content-type': 'application/json',
        originator: 'codex_exec',
        'chatgpt-account-id': 'acct-1',
        'session-id': 'sid-1',
        'thread-id': 'tid-1',
        'x-codex-turn-metadata': '{}',
        'x-codex-beta-features': 'remote_compaction_v2',
        'x-openai-internal-codex-responses-lite': 'true',
      },
      body: JSON.stringify({ model: 'gpt-6.3-astra', input: 'hi' }),
    })

    expect(res.status).toBe(200)
    const upstream = env.upstream.lastRequest()
    expect(upstream.url).toContain('/responses')
    expect(upstream.headers).not.toHaveProperty('originator')
    expect(upstream.headers).not.toHaveProperty('chatgpt-account-id')
    expect(upstream.headers).not.toHaveProperty('session-id')
    expect(upstream.headers).not.toHaveProperty('thread-id')
    expect(upstream.headers).not.toHaveProperty('x-codex-turn-metadata')
    expect(upstream.headers).not.toHaveProperty('x-codex-beta-features')
    expect(upstream.headers).not.toHaveProperty('x-openai-internal-codex-responses-lite')
  })

  it('serves /v1/chat/completions for ordinary OpenAI SDK clients', async () => {
    env.upstream.setResponse(200, openaiChatCompletion({ content: 'ok' }))

    const res = await env.app.request('/v1/chat/completions', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${env.virtualKey}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: 'gpt-6.3-astra',
        messages: [{ role: 'user', content: 'hi' }],
      }),
    })

    expect(res.status).toBe(200)
    const upstream = env.upstream.lastRequest()
    expect(upstream.url).toContain('/chat/completions')
  })

  it('serves /v1/models so clients can discover access models', async () => {
    const res = await env.app.request('/v1/models', {
      headers: { Authorization: `Bearer ${env.virtualKey}` },
    })

    expect(res.status).toBe(200)
    const body = (await res.json()) as { object: string; data: Array<{ id: string }> }
    expect(body.object).toBe('list')
    expect(body.data.some((m) => m.id === 'gpt-6.3-astra')).toBe(true)
  })
})
