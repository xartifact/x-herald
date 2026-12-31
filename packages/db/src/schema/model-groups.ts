import { relations } from 'drizzle-orm'
import { sql } from 'drizzle-orm'
import {
  pgTable,
  varchar,
  boolean,
  timestamp,
  jsonb,
  uuid,
  text,
  integer,
  primaryKey,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { providers } from './providers'
import { workspaces } from './workspaces'

import type {
  ModelCapabilities,
  RoutingConfig,
  InstanceConfig,
  InstanceCost,
} from '@xartifact/x-herald-shared'

export const modelGroups = pgTable(
  'model_groups',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .default(sql`'00000000-0000-0000-0000-000000000001'::uuid`)
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    aliases: jsonb('aliases').$type<string[]>().default([]),
    displayName: varchar('display_name', { length: 255 }).notNull(),
    description: text('description'),
    category: varchar('category', { length: 50 }).default('chat').notNull(),
    capabilities: jsonb('capabilities').$type<ModelCapabilities>().notNull(),
    supportedProtocols: jsonb('supported_protocols').$type<string[]>().default(['openai']),
    enabled: boolean('enabled').default(true).notNull(),
    routingConfig: jsonb('routing_config').$type<RoutingConfig>(),
    metadata: jsonb('metadata').$type<Record<string, unknown>>(),
    deletedAt: timestamp('deleted_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    workspaceNameUnique: uniqueIndex('idx_model_groups_workspace_name').on(
      table.workspaceId,
      table.name,
    ),
    workspaceIdIdUnique: uniqueIndex('idx_model_groups_workspace_id_id').on(
      table.workspaceId,
      table.id,
    ),
  }),
)

export type ModelGroup = typeof modelGroups.$inferSelect
export type NewModelGroup = typeof modelGroups.$inferInsert

export const modelInstances = pgTable('model_instances', {
  id: uuid('id').primaryKey().defaultRandom(),
  providerId: uuid('provider_id')
    .notNull()
    .references(() => providers.id, { onDelete: 'cascade' }),
  name: varchar('name', { length: 255 }).notNull(),
  actualModelName: varchar('actual_model_name', { length: 255 }).notNull(),
  description: text('description'),
  /** 模型类型（文本生成 / 图像生成 / 裁决 …），取值见 shared MODEL_TYPES */
  modelType: varchar('model_type', { length: 50 }).default('text_generation').notNull(),
  /** 绑定的协议（openai / anthropic / gemini / jev）；NULL = 按客户端协议自动选择 */
  protocol: varchar('protocol', { length: 20 }),
  config: jsonb('config').$type<InstanceConfig>(),
  weight: integer('weight').default(100).notNull(),
  costPer1kTokens: jsonb('cost_per_1k_tokens').$type<InstanceCost>(),
  healthCheckUrl: varchar('health_check_url', { length: 512 }),
  enabled: boolean('enabled').default(true).notNull(),
  status: varchar('status', { length: 20 }).default('unknown'),
  lastCheckedAt: timestamp('last_checked_at'),
  metadata: jsonb('metadata').$type<Record<string, unknown>>(),
  deletedAt: timestamp('deleted_at'),
  createdAt: timestamp('created_at').defaultNow().notNull(),
  updatedAt: timestamp('updated_at').defaultNow().notNull(),
})

export type ModelInstance = typeof modelInstances.$inferSelect
export type NewModelInstance = typeof modelInstances.$inferInsert

export const modelGroupMemberships = pgTable(
  'model_group_memberships',
  {
    groupId: uuid('group_id')
      .notNull()
      .references(() => modelGroups.id, { onDelete: 'cascade' }),
    instanceId: uuid('instance_id')
      .notNull()
      .references(() => modelInstances.id, { onDelete: 'cascade' }),
    // 组内顺序（0 起）。同一实例在不同组的顺序相互独立。
    priority: integer('priority').default(0).notNull(),
    createdAt: timestamp('created_at').defaultNow().notNull(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.groupId, table.instanceId] }),
  }),
)

export type ModelGroupMembership = typeof modelGroupMemberships.$inferSelect
export type NewModelGroupMembership = typeof modelGroupMemberships.$inferInsert

export const modelInstancesRelations = relations(modelInstances, ({ one, many }) => ({
  memberships: many(modelGroupMemberships),
  provider: one(providers, {
    fields: [modelInstances.providerId],
    references: [providers.id],
  }),
}))

export const modelGroupMembershipsRelations = relations(modelGroupMemberships, ({ one }) => ({
  group: one(modelGroups, {
    fields: [modelGroupMemberships.groupId],
    references: [modelGroups.id],
  }),
  instance: one(modelInstances, {
    fields: [modelGroupMemberships.instanceId],
    references: [modelInstances.id],
  }),
}))

export const accessModels = pgTable(
  'access_models',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: varchar('name', { length: 255 }).notNull(),
    workspaceId: uuid('workspace_id')
      .notNull()
      .default(sql`'00000000-0000-0000-0000-000000000001'::uuid`)
      .references(() => workspaces.id, { onDelete: 'restrict' }),
    displayName: varchar('display_name', { length: 255 }),
    description: text('description'),
    enabled: boolean('enabled').default(true).notNull(),
    capabilities: jsonb('capabilities').$type<ModelCapabilities>(),
    deletedAt: timestamp('deleted_at'),
    createdAt: timestamp('created_at').defaultNow().notNull(),
    updatedAt: timestamp('updated_at').defaultNow().notNull(),
  },
  (table) => ({
    workspaceNameUnique: uniqueIndex('idx_access_models_workspace_name').on(
      table.workspaceId,
      table.name,
    ),
    workspaceIdIdUnique: uniqueIndex('idx_access_models_workspace_id_id').on(
      table.workspaceId,
      table.id,
    ),
  }),
)

export type AccessModel = typeof accessModels.$inferSelect
export type NewAccessModel = typeof accessModels.$inferInsert
