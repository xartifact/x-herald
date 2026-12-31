-- 能力三层覆盖：供应商 < 模型组 < 模型实例（逐字段，后者覆盖前者）。
-- 每层存「稀疏」能力对象：缺省字段 = 本层不覆盖；默认全部为空 = 无任何覆盖逻辑。
--
-- 注意：`providers.capabilities` 在迁移 0060 已被占用，存放「归一后的协议与能力绑定」
-- （ResolvedProviderProtocol）。供应商级的能力默认值另立 `capability_defaults` 列，
-- 两者同名异义，不能合流。

-- 1. 供应商级能力默认值（最低优先级层）
ALTER TABLE "providers"
  ADD COLUMN IF NOT EXISTS "capability_defaults" jsonb DEFAULT '{}'::jsonb NOT NULL;

-- 2. 模型组能力改为稀疏。
--    旧版创建组时会写入一组「默认值」，无法与用户显式声明区分。
--    仅当六个字段同时与旧默认值完全一致时，才视为「未声明」并移除这六个键；
--    cost / compat / headers / thinking_level_map 等额外键原样保留。
--    其余（用户显式改过的）组保持不变。
UPDATE "model_groups"
SET "capabilities" = "capabilities" - ARRAY[
  'streaming', 'functionCalling', 'vision', 'jsonMode', 'maxTokens', 'contextWindow'
]
WHERE "capabilities" @> '{"streaming": true, "functionCalling": false, "vision": false, "jsonMode": false, "maxTokens": 4096, "contextWindow": 8192}'::jsonb;
