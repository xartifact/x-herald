#!/usr/bin/env bun
/**
 * 供应商协议/能力归一巡检与回填 —— 运维脚本，不跑在 bun:test 下。
 *
 * 背景：迁移 0060 给 `providers` 加了 `capabilities` 列（归一视图），
 * 存量数据由 SQL 回填。本脚本负责两件 SQL 做不了的事：
 *
 *   1. **巡检**：列出仍带能力型协议键（asr/tts/jev）的供应商，
 *      以及 `capabilities` 与 `protocols` 不一致的行——后者说明有人绕过
 *      应用层直接改库，读路径会拿到过期视图。
 *   2. **回填**：对 `capabilities IS NULL` 的行按当前归一函数重算。
 *      SQL 回填用的是同规则，但应用层若改过归一逻辑，需用它对齐。
 *
 * 用法：
 *   cd apps/gateway && bun run --env-file=../../.env.local --env-file=../../.env \
 *     scripts/backfill-provider-capabilities.ts            # 只巡检（默认，只读）
 *   ... --apply                                            # 执行回填
 *   ... --json                                             # 机器可读输出
 */
import {
  detectLegacyCapabilityProtocols,
  resolveProviderProtocol,
} from '@xartifact/x-herald-shared'

import { eq, providers } from '@xartifact/x-herald-db'

import { getDatabase } from '../src/db/client'

interface Row {
  id: string
  name: string
  protocols: Record<string, unknown> | null
  capabilities: unknown
}

interface Report {
  total: number
  missing: string[]
  inconsistent: string[]
  legacyKeys: Array<{ name: string; keys: string[] }>
}

function signature(value: unknown): string {
  // 只比较归一结果的关键部分：写路径在归一失败时会写 null，
  // 这里把 null 与"协议不可用"视为一致，避免误报。
  if (!value || typeof value !== 'object') return ''
  const v = value as { type?: unknown; baseUrl?: unknown; capabilities?: unknown }
  return JSON.stringify({
    type: v.type ?? null,
    baseUrl: v.baseUrl ?? null,
    capabilities: v.capabilities ?? null,
  })
}

function sameNormalization(
  protocols: Record<string, unknown> | null,
  capabilities: unknown,
): boolean {
  const expected = resolveProviderProtocol(protocols as never)
  if (expected === null) return capabilities === null || capabilities === undefined
  if (!capabilities) return false
  return signature(expected) === signature(capabilities)
}

async function main(): Promise<void> {
  const apply = process.argv.includes('--apply')
  const asJson = process.argv.includes('--json')

  const db = getDatabase()
  const rows = (await db
    .select({
      id: providers.id,
      name: providers.name,
      protocols: providers.protocols,
      capabilities: providers.capabilities,
    })
    .from(providers)) as Row[]

  const report: Report = { total: rows.length, missing: [], inconsistent: [], legacyKeys: [] }

  let applied = 0
  for (const row of rows) {
    const protocols = (row.protocols ?? {}) as Record<string, unknown>
    const legacy = detectLegacyCapabilityProtocols(protocols as never)
    if (legacy.length > 0) report.legacyKeys.push({ name: row.name, keys: legacy })

    if (row.capabilities === null || row.capabilities === undefined) {
      report.missing.push(row.name)
    } else if (!sameNormalization(protocols, row.capabilities)) {
      // 视图过期：归一逻辑变更或库被手工修改
      report.inconsistent.push(row.name)
    }

    if (apply && (report.missing.includes(row.name) || report.inconsistent.includes(row.name))) {
      const normalized = resolveProviderProtocol(protocols as never)
      await db.update(providers).set({ capabilities: normalized }).where(eq(providers.id, row.id))
      applied++
    }
  }

  if (asJson) {
    console.log(JSON.stringify({ ...report, applied }, null, 2))
    return
  }

  console.log(`供应商总数: ${report.total}`)
  console.log(
    `缺 capabilities: ${report.missing.length}${report.missing.length ? ` — ${report.missing.join(', ')}` : ''}`,
  )
  console.log(
    `视图过期: ${report.inconsistent.length}${report.inconsistent.length ? ` — ${report.inconsistent.join(', ')}` : ''}`,
  )
  console.log(`仍带能力型协议键: ${report.legacyKeys.length}`)
  for (const item of report.legacyKeys) {
    console.log(`  ${item.name}: ${item.keys.join(', ')}`)
  }
  console.log(apply ? `\n已回填 ${applied} 行。` : '\n只读巡检。加 --apply 执行回填。')
}

await main()
