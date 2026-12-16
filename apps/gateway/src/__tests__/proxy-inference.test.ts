import { afterAll, beforeAll, expect, it } from 'bun:test'
import { createProxyTestEnv, type ProxyTestEnv } from '../test/proxy-test-helpers'
import { openaiChatCompletion } from '../test/mock-upstream'

let env: ProxyTestEnv
beforeAll(async () => {
  env = await createProxyTestEnv({ protocol: 'openai' })
})
afterAll(() => env.close())
const body = () => ({
  model: env.accessModelName,
  messages: [{ role: 'user', content: 'private prompt' }],
})
const fields = {
  thinking: { type: 'disabled' },
  reasoning_effort: 'low',
  temperature: 0,
  top_p: 0,
  logprobs: false,
  top_logprobs: 0,
}
const probabilities = {
  content: [
    {
      token: 'a',
      bytes: [97],
      logprob: -0.1,
      top_logprobs: [{ token: 'b', bytes: null, logprob: -1 }],
    },
  ],
}
const usage = {
  prompt_tokens: 5,
  completion_tokens: 1,
  total_tokens: 6,
  prompt_cache_hit_tokens: 3,
  prompt_tokens_details: { cached_tokens: 3 },
}
const message = { role: 'assistant', content: 'a', reasoning_content: 'reason' }
for (const logprobs of [probabilities, null, undefined]) {
  it('preserves OpenAI inference data ' + String(logprobs), async () => {
    const completion = {
      ...openaiChatCompletion(),
      system_fingerprint: 'fp_test',
      choices: [{ index: 0, message, finish_reason: 'stop', logprobs }],
      usage,
    }
    env.upstream.setResponse(200, completion)
    const res = await env.proxyChat(
      { ...body(), ...(logprobs === undefined ? {} : fields) },
      { 'x-herald-request-id': 'forged' },
    )
    expect(res.headers.get('x-herald-request-id')).toMatch(/^[a-f0-9-]{36}$/)
    expect(res.status).toBe(200)
    const received = env.upstream.lastRequest().body as Record<string, unknown>
    for (const [k, v] of Object.entries(fields))
      expect(received[k]).toEqual(logprobs === undefined ? undefined : v)
    const result = await res.json()
    expect(result).toMatchObject(
      JSON.parse(
        JSON.stringify({ choices: completion.choices, usage, system_fingerprint: 'fp_test' }),
      ),
    )
    if (logprobs === undefined) expect(JSON.stringify(result)).not.toContain('"logprobs"')
  })
}
it('preserves SSE including final cache usage', async () => {
  const base = { id: 'chatcmpl-x', object: 'chat.completion.chunk', system_fingerprint: 'fp_test' }
  const chunks = [
    { ...base, choices: [{ index: 0, delta: message, logprobs: probabilities }] },
    { ...base, choices: [], usage },
  ]
  env.upstream.setStreamResponse([
    ...chunks.map((x) => 'data: ' + JSON.stringify(x) + '\n\n'),
    'data: [DONE]\n\n',
  ])
  const res = await env.proxyChat({
    ...body(),
    ...fields,
    stream: true,
    logprobs: true,
    top_logprobs: 1,
  })
  expect(res.headers.get('x-herald-request-id')).toBeTruthy()
  expect(env.upstream.lastRequest().body).toMatchObject({
    ...fields,
    logprobs: true,
    top_logprobs: 1,
  })
  const data = (await res.text())
    .split('\n')
    .filter((l) => l.startsWith('data: {'))
    .map((l) => JSON.parse(l.slice(6)))
  expect(data).toMatchObject(chunks)
})
it('propagates a rejection', async () => {
  env.upstream.setResponse(400, {
    error: { message: 'unsupported logprobs', type: 'invalid_request_error' },
  })
  const res = await env.proxyChat({ ...body(), logprobs: true })
  expect(res.status).toBe(400)
  expect(await res.text()).toContain('unsupported logprobs')
})
it('correlates routing errors without inventing an upstream', async () => {
  const response = await env.proxyChat({ ...body(), model: 'missing-model' })
  expect(response.status).toBe(404)
  const id = response.headers.get('x-herald-request-id')
  const trace = await env.app.request('/api/logs/requests/' + id, {
    headers: { authorization: 'Bearer ' + env.token },
  })
  expect(trace.status).toBe(200)
  expect(await trace.json()).toMatchObject({
    data: { requestId: id, outbound: false, finalAttemptId: null },
  })
})
