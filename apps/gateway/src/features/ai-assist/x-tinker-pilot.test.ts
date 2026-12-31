import { expect, test } from 'bun:test'

import { shouldFilterHeader } from '../../gateway/services/headers'
import { withCollapsedPath } from '../../middleware/normalize-path'

test('x-tinker pilot: normalize repeated SDK versions without changing the proxy payload', async () => {
  const body = '{"model":"demo","messages":[{"role":"user","content":"hello"}],"stream":true}'
  const request = new Request('https://gateway.invalid/api/v1/v1/v1/messages?beta=1&beta=2', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-request-id': 'pilot' },
    body,
  })
  const normalized = withCollapsedPath(request)
  if (!normalized) throw new Error('Expected the gateway to normalize duplicate versions')
  expect(normalized.url).toBe('https://gateway.invalid/api/v1/messages?beta=1&beta=2')
  expect(normalized.method).toBe('POST')
  expect(normalized.headers.get('x-request-id')).toBe('pilot')
  expect(withCollapsedPath(normalized)).toBeNull()
  expect(await normalized.text()).toBe(body)
})

test('x-tinker pilot: preserve mixed versions, repeated resource names and upgrade requests', () => {
  for (const path of ['/api/v2/v1/messages', '/api/keys/keys']) {
    expect(withCollapsedPath(new Request('https://gateway.invalid' + path))).toBeNull()
  }
  const upgrade = new Request('https://gateway.invalid/api/v1/v1/audio/stream', {
    headers: { Upgrade: 'websocket' },
  })
  expect(withCollapsedPath(upgrade)).toBeNull()
})

test('x-tinker pilot: filter client credentials and private headers before forwarding', () => {
  for (const name of [
    'Authorization',
    'X-Api-Key',
    'Connection',
    'X-Codex-Session',
    'X-Request-Id',
  ]) {
    expect(shouldFilterHeader(name)).toBe(true)
  }
  for (const name of ['Content-Type', 'Anthropic-Version', 'X-Custom-Option']) {
    expect(shouldFilterHeader(name)).toBe(false)
  }
})
