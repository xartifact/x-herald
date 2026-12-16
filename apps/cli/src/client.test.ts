import { describe, expect, it, mock, afterEach } from 'bun:test'

import { GatewayClient, GatewayError } from './client'

// Save the real fetch, stub it per-test to avoid network.
const realFetch = globalThis.fetch
afterEach(() => {
  globalThis.fetch = realFetch
})

function mockResponse(status: number, body: unknown) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

// bun's Mock<T> doesn't carry fetch's `preconnect` method, so a bare mock()
// isn't structurally assignable to `typeof fetch`. Add a no-op preconnect
// instead of casting through `as`.
function mockFetch(impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response>) {
  return Object.assign(mock(impl), { preconnect: () => {} })
}

describe('GatewayClient', () => {
  it('login posts password and returns token', async () => {
    globalThis.fetch = mockFetch((_url, init) => {
      expect(init?.method).toBe('POST')
      expect(JSON.parse(String(init?.body))).toEqual({ password: 'secret' })
      return Promise.resolve(mockResponse(200, { token: 'jwt-abc' }))
    })

    const client = new GatewayClient({ baseUrl: 'http://gw', apiKey: '' })
    const res = await client.login('secret')
    expect(res.token).toBe('jwt-abc')
  })

  it('listInstances unwraps { success, data } and sends bearer token', async () => {
    globalThis.fetch = mockFetch((url, init) => {
      expect(String(url)).toBe('http://gw/api/model-groups/instances')
      expect(init?.headers).toMatchObject({ Authorization: 'Bearer tok' })
      return Promise.resolve(
        mockResponse(200, {
          success: true,
          data: [{ id: 'i1', name: 'X', actualModelName: 'X', enabled: true, config: { a: 1 } }],
        }),
      )
    })

    const client = new GatewayClient({ baseUrl: 'http://gw', token: 'tok' })
    const instances = await client.listInstances()
    expect(instances).toHaveLength(1)
    expect(instances[0]?.id).toBe('i1')
    expect(instances[0]?.config).toEqual({ a: 1 })
  })

  it('updateInstance PUTs config for read-modify-write', async () => {
    globalThis.fetch = mockFetch((url, init) => {
      expect(String(url)).toBe('http://gw/api/model-groups/instances/id9')
      expect(init?.method).toBe('PUT')
      expect(JSON.parse(String(init?.body))).toEqual({
        config: { roleMapping: { developer: 'system' } },
      })
      return Promise.resolve(
        mockResponse(200, {
          success: true,
          data: { id: 'id9', name: 'X', config: { roleMapping: { developer: 'system' } } },
        }),
      )
    })

    const client = new GatewayClient({ baseUrl: 'http://gw', token: 'tok' })
    const updated = await client.updateInstance('id9', {
      config: { roleMapping: { developer: 'system' } },
    })
    expect(updated.config).toEqual({ roleMapping: { developer: 'system' } })
  })

  it('throws a descriptive error on non-2xx', async () => {
    globalThis.fetch = mockFetch(() =>
      Promise.resolve(mockResponse(401, { error: 'Invalid password' })),
    )

    const client = new GatewayClient({ baseUrl: 'http://gw', apiKey: '' })
    try {
      await client.login('wrong')
      expect.unreachable('should have thrown')
    } catch (e) {
      expect(e).toBeInstanceOf(GatewayError)
      expect((e as Error).message).toContain('401')
      expect((e as GatewayError).status).toBe(401)
    }
  })
})

it('passes workspace from env, flag and repeatable explicit headers in precedence order', async () => {
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    fetch(req) {
      return Response.json({
        id: req.headers.get('x-workspace-id'),
        extra: req.headers.get('x-extra'),
        size: new URL(req.url).searchParams.get('pageSize'),
      })
    },
  })
  try {
    const run = async (...args: string[]) => {
      const child = Bun.spawn(
        [
          process.execPath,
          import.meta.dir + '/index.ts',
          '--no-update-check',
          '--url',
          server.url.href,
          '--token',
          'test',
          ...args,
        ],
        { env: { ...process.env, X_HERALD_WORKSPACE_ID: 'env' }, stdout: 'pipe', stderr: 'pipe' },
      )
      const text = await new Response(child.stdout).text()
      if (await child.exited) throw new Error(await new Response(child.stderr).text())
      return JSON.parse(text)
    }
    expect((await run('api', 'GET', '/api/keys')).id).toBe('env')
    expect(await run('--workspace', 'flag', 'groups', 'list', '--page-size', '8')).toMatchObject({
      id: 'flag',
      size: '8',
    })
    expect(
      await run(
        '--workspace',
        'flag',
        'api',
        'GET',
        '/api/keys',
        '-H',
        'X-Workspace-Id: explicit',
        '-H',
        'x-extra: a:b',
      ),
    ).toMatchObject({ id: 'explicit', extra: 'a:b' })
  } finally {
    server.stop(true)
  }
})
