import type { MiddlewareHandler } from 'hono'
import { cors } from 'hono/cors'

import type { GatewayConfig } from '../config'

export function createCorsMiddleware(config: GatewayConfig): MiddlewareHandler {
  if (!config.server.cors.enabled) {
    return async (_c, next) => next()
  }

  return cors({
    origin: config.server.cors.origins,
    allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowHeaders: ['Content-Type', 'Authorization', 'X-Workspace-Id', 'X-Herald-Test-Key'],
    exposeHeaders: ['Content-Length', 'X-Workspace-Id', 'X-Herald-Request-Id'],
    credentials: true,
  })
}
