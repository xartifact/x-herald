import type { GatewayClientOptions, ModelInstance } from './client'

const red =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAgElEQVR4nO3RwQkAMAwDMe+/dDtEH6Jw4AES3c729fwFPaAJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJK6AJKzCv+LILqdzw4i4ZAl4AAAAASUVORK5CYII='
const capabilities = new Map(
  Object.entries({
    thinking: 'reasoning',
    sse: 'streaming',
    tools: 'functionCalling',
    json: 'jsonMode',
    vision: 'vision',
    logprobs: 'logprobs',
    fim: 'fim',
  }),
)
function sample(check: string, on: boolean, marker: string) {
  const prompt = 'What is 13 times 17? Reply with just the number.'
  const base = { messages: [{ role: 'user', content: prompt }] }
  switch (check) {
    case 'fim':
      return {
        prompt:
          '// Return the exact string required by the assertion below.\nfunction token() { return "',
        suffix: '" }\nconsole.assert(token() === "' + marker + '")\n',
        stop: '"',
        temperature: 0,
      }
    case 'tools':
      return {
        messages: [{ role: 'user', content: 'Call record with n equal to 7.' }],
        tools: [
          {
            type: 'function',
            function: {
              name: 'record',
              parameters: {
                type: 'object',
                properties: { n: { type: 'integer' } },
                required: ['n'],
              },
            },
          },
        ],
        tool_choice: 'required',
      }
    case 'json':
      return {
        messages: [{ role: 'user', content: 'Return a JSON object with n equal to 7.' }],
        response_format: { type: 'json_object' },
      }
    case 'vision':
      return {
        messages: [
          {
            role: 'user',
            content: [
              { type: 'text', text: 'Name the solid color in English. One word.' },
              { type: 'image_url', image_url: { url: red } },
            ],
          },
        ],
      }
    case 'logprobs':
      return { ...base, logprobs: true, top_logprobs: 2 }
    case 'sse':
      return { ...base, stream: true }
    case 'thinking':
      return { ...base, thinking: { type: on ? 'enabled' : 'disabled' } }
    default:
      throw new Error('Unsupported check')
  }
}

export async function evaluate(check: string, res: Response, on = true, marker?: string) {
  const unknown = 'unknown'
  if (!res.ok) {
    if (![400, 422].includes(res.status)) return unknown
    const error = (await res.json()).error
    const field =
      (
        { fim: 'suffix', json: 'response_format', vision: 'image', sse: 'stream' } as Record<
          string,
          string
        >
      )[check] ?? check
    const message = String(error?.message ?? '').toLowerCase()
    return (error?.param === field || message.includes(field)) &&
      (error?.code === 'unsupported_parameter' ||
        /not supported|unsupported|does not support/.test(message))
      ? 'unsupported'
      : unknown
  }
  if (check === 'sse') {
    if (!res.headers.get('content-type')?.includes('text/event-stream')) return unknown
    const lines = (await res.text())
      .split(/\r?\n/)
      .filter((l) => l.startsWith('data:'))
      .map((l) => l.slice(5).trim())
    return lines.at(-1) === '[DONE]' &&
      lines.slice(0, -1).some((l) => JSON.parse(l).choices?.[0]?.delta?.content)
      ? 'supported'
      : unknown
  }
  const choice = (await res.json()).choices?.[0],
    msg = choice?.message
  if (check === 'fim') return marker && choice?.text === marker ? 'supported' : unknown
  if (!msg) return unknown
  const call = msg.tool_calls?.[0]?.function
  let matched = false
  switch (check) {
    case 'thinking':
      matched = on
        ? !!msg.reasoning_content?.trim()
        : !!msg.content?.trim() && !msg.reasoning_content
      break
    case 'vision':
      matched = msg.content?.trim().toLowerCase() === 'red'
      break
    case 'tools':
      matched = call?.name === 'record' && JSON.parse(call.arguments)?.n === 7
      break
    case 'json':
      matched = JSON.parse(msg.content)?.n === 7
      break
    case 'logprobs':
      matched = choice.logprobs?.content?.some(
        (p: { top_logprobs?: unknown[] }) =>
          Array.isArray(p.top_logprobs) &&
          p.top_logprobs.some(
            (t) =>
              typeof t === 'object' && t !== null && 'logprob' in t && Number.isFinite(t.logprob),
          ),
      )
      break
  }
  return matched ? 'supported' : unknown
}

export async function probe(
  creds: GatewayClientOptions,
  plan: { instance: string; model: string; checks: string[] },
) {
  const { instance, model } = plan
  const checks = [...new Set(plan.checks)]
  if (!creds.token || !creds.apiKey || !creds.baseUrl) throw new Error('需要管理员令牌及虚拟密钥')
  if (!checks.length || checks.some((c) => !capabilities.has(c))) throw new Error('未知探测项')
  const headers = new Headers({
    authorization: 'Bearer ' + creds.token,
    'content-type': 'application/json',
  })
  if (process.env.X_HERALD_WORKSPACE_ID)
    headers.set('x-workspace-id', process.env.X_HERALD_WORKSPACE_ID)
  const get = async (path: string) => {
    const res = await fetch(new URL(path, creds.baseUrl), {
      headers,
      signal: AbortSignal.timeout(10000),
      redirect: 'error',
    })
    if (!res.ok) throw new Error('查询失败 HTTP ' + res.status)
    return (await res.json()).data
  }
  const instances: ModelInstance[] = await get('/api/model-groups/instances')
  const target = instances.find((i) => i.id === instance)
  if (!target) throw new Error('未找到实例')
  const groups: { id: string; capabilities: Record<string, unknown> }[] =
    await get('/api/model-groups')
  const memberships = groups.filter((g) => target.groupIds?.includes(g.id))
  const overrides = target.config?.capabilityOverrides as Record<string, unknown> | undefined
  const results = []
  for (const check of checks) {
    const field = capabilities.get(check)!
    const declared =
      overrides?.[field] ?? (memberships.length === 1 ? memberships[0].capabilities?.[field] : null)
    const base = {
      instance,
      model,
      actualModelName: target.actualModelName,
      protocol: 'openai',
      check,
      declared: typeof declared === 'boolean' ? declared : null,
      time: new Date().toISOString(),
    }
    const marker = check === 'fim' ? crypto.randomUUID().slice(0, 8) : ''
    const endpoint = check === 'fim' ? '/completions' : '/chat/completions'
    const evidence = []
    for (const on of check === 'thinking' ? [true, false] : [true]) {
      const started = Date.now()
      const requestHeaders = new Headers(headers)
      requestHeaders.set('x-herald-test-key', creds.apiKey)
      let requestId = null,
        http = null,
        status = 'unknown'
      try {
        const res = await fetch(
          new URL(
            '/api/model-groups/instances/' + encodeURIComponent(instance) + endpoint,
            creds.baseUrl,
          ),
          {
            method: 'POST',
            headers: requestHeaders,
            redirect: 'error',
            signal: AbortSignal.timeout(20000),
            body: JSON.stringify({ ...sample(check, on, marker), model, max_tokens: 128 }),
          },
        )
        requestId = res.headers.get('x-herald-request-id')
        http = res.status
        status = await evaluate(check, res, on, marker)
      } catch {
        status = 'unknown'
      }
      evidence.push({
        requestId,
        http,
        status,
        elapsedMs: Date.now() - started,
        thinking: check === 'thinking' ? on : undefined,
      })
    }
    const status = evidence.every((e) => e.status === 'supported')
      ? 'supported'
      : evidence.some((e) => e.status === 'unsupported')
        ? 'unsupported'
        : 'unknown'
    results.push({ ...base, status, evidence })
  }
  return results
}
