import { expect, it } from 'bun:test'
import { probe } from './probe'

it('limits probes and distinguishes ignored fields, rejection, rate limits and positive evidence', async () => {
  let calls = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    async fetch(req) {
      if (req.method === 'GET')
        return Response.json({
          data: req.url.endsWith('instances')
            ? [{ id: 'a', actualModelName: 'target', groupIds: ['g'] }]
            : [{ id: 'g', capabilities: { vision: true } }],
        })
      calls++
      const body = await req.json()
      if (body.max_tokens !== 128 || req.headers.get('x-herald-test-key') !== 'key')
        return new Response(null, { status: 403 })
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
      'untested',
    ])
    expect(results[4].declared).toBeTrue()
    expect(calls).toBe(7)
  } finally {
    server.stop(true)
  }
})
