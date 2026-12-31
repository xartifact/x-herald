import { pgTable, varchar, boolean, timestamp, text, uuid, jsonb } from 'drizzle-orm/pg-core'

import type {
  CapabilityValues,
  ProtocolsConfig,
  ResolvedProviderProtocol,
} from '@xartifact/x-herald-shared'

export const providers = pgTable('providers', {
  id: uuid('id').primaryKey().defaultRandom(),
  name: varchar('name', { length: 255 }).notNull(),
  apiKey: text('api_key'),
  protocols: jsonb('protocols').$type<ProtocolsConfig>().notNull(),
  /**
   * 归一后的协议与能力声明（迁移 0060）。
   *
   * 为 NULL 时回落到 `protocols` 解析——这是双写阶段的安全网：
   * 回滚只需停止读这一列，不需要数据修复。
   */
  capabilities: jsonb('capabilities').$type<ResolvedProviderProtocol>(),
  /** 供应商级能力默认值（稀疏）：能力三层覆盖中最低优先级的一层；{} = 不覆盖 */
  capabilityDefaults: jsonb('capability_defaults').$type<CapabilityValues>().default({}).notNull(),
  enabled: boolean('enabled').default(true).notNull(),
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type Provider = typeof providers.$inferSelect
export type NewProvider = typeof providers.$inferInsert
