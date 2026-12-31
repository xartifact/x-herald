import { expect, it } from 'bun:test'
import { evaluate, probe } from './probe'

it('limits probes and distinguishes ignored fields, rejection, rate limits and positive evidence', async () => {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method === 'GET')
        return Response.json({
          data: req.url.endsWith('instances')
            ? [
                {
                  id: 'a',
                  actualModelName: 'target',
                  groupIds: ['g'],
                  config: { capabilityOverrides: { fim: false } },
                },
              ]
            : [{ id: 'g', capabilities: { vision: true, fim: true } }],
        })
      calls++
      const body = await req.json()
      if (body.max_tokens !== 128 || req.headers.get('x-herald-test-key') !== 'key')
        return new Response(null, { status: 403 })
      if (body.suffix && req.url.endsWith('/instances/a/completions')) {
        const marker = body.suffix.match(/=== "([a-f0-9]{8})"/)?.[1]
        if (marker && !body.prompt.includes(marker))
          return Response.json(
            { choices: [{ text: marker }] },
            { headers: { 'x-herald-request-id': 'fim-id' } },
          )
      }
      if (body.tools)
        return Response.json({ error: { message: 'tools not supported' } }, { status: 400 })
      if (body.response_format) return new Response(null, { status: 429 })
      if (body.stream)
        return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', {
          headers: { 'content-type': 'text/event-stream' },
        })
      return Response.json({ choices: [{ message: { content: 'red' } }] })
    },
  })
  try {
    const results = await probe(
      { token: 'jwt', apiKey: 'key', baseUrl: server.url.href },
      {
        instance: 'a',
        model: 'x',
        checks: ['thinking', 'logprobs', 'tools', 'json', 'vision', 'sse', 'fim', 'sse'],
      },
    )
    expect(results.map((r) => r.status)).toEqual([
      'unknown',
      'unknown',
      'unsupported',
      'unknown',
      'supported',
      'supported',
      'supported',
    ])
    expect(results[4].declared).toBeTrue()
    expect(results[6].declared).toBeFalse()
    expect(results[6].evidence[0].requestId).toBe('fim-id')
    expect(calls).toBe(8)
  } finally {
    server.stop(true)
  }
})

it('requires exact suffix evidence and treats absent endpoints and throttling as unknown', async () => {
  for (const status of [403, 404, 429]) {
    expect(await evaluate('fim', new Response(null, { status }))).toBe('unknown')
  }
  for (const text of ['', 'abc', '01234567 extra']) {
    expect(await evaluate('fim', Response.json({ choices: [{ text }] }), true, '01234567')).toBe(
      'unknown',
    )
  }
  expect(
    await evaluate(
      'fim',
      Response.json({ error: { param: 'suffix', code: 'unsupported_parameter' } }, { status: 422 }),
    ),
  ).toBe('unsupported')
})
