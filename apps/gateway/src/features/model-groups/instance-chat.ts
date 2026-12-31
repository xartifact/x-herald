import { z } from 'zod'
import { Hono, type Context } from 'hono'
import { virtualKeyMiddleware } from '../../middleware/virtual-key'
import { handleOpenAIChatCompletion } from '../../gateway/handlers/openai/chat-completion-handler'
import { getWorkspaceId } from '../workspaces/context'

const fimSchema = z
  .object({
    model: z.string().min(1),
    prompt: z.string().min(1).max(1024),
    suffix: z.string().min(1).max(1024),
    max_tokens: z.number().int().min(1).max(128),
    stop: z.string().min(1).max(16).optional(),
    temperature: z.literal(0).optional(),
  })
  .strict()

export const testInstanceChat = (c: Context) => testInstance(c, false)
export const testInstanceFim = (c: Context) => testInstance(c, true)

/** Management JWT is checked by createEngine. Isolate both credentials from the proxy. */
async function testInstance(c: Context, fim: boolean) {
  if (c.get('user')?.role !== 'admin') return c.json({ error: 'Admin required' }, 403)
  const id = c.req.param('id')
  if (!id || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
    return c.json({ error: 'Invalid instance ID' }, 400)
  const key = c.req.header('x-herald-test-key')
  if (!key) return c.json({ error: 'Virtual key required' }, 401)
  const payload = await c.req.json().catch(() => null)
  if (fim) {
    if (!fimSchema.safeParse(payload).success)
      return c.json({ error: 'Expected bounded FIM prompt and suffix' }, 400)
  } else if (!payload || typeof payload.model !== 'string' || !Array.isArray(payload.messages))
    return c.json({ error: 'Expected model and messages' }, 400)
  const proxy = new Hono()
  proxy.post('*', virtualKeyMiddleware, async (ctx: Context) => {
    if (ctx.get('virtualKey').workspaceId !== getWorkspaceId(c))
      return ctx.json({ error: 'Workspace mismatch' }, 403)
    ctx.req.raw.headers.delete('authorization')
    ctx.set('heraldRequestId', c.get('heraldRequestId'))
    ctx.set('requestId', c.get('requestId'))
    return handleOpenAIChatCompletion(ctx, payload.stream === true, payload, id, fim)
  })
  return proxy.request(c.req.url, {
    method: 'POST',
    headers: { authorization: 'Bearer ' + key, 'content-type': 'application/json' },
    body: JSON.stringify(payload),
    signal: c.req.raw.signal,
  })
}
