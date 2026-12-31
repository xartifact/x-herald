-- 模型实例增加「模型类型」与「绑定协议」。
-- model_type: 文本生成 / 图像生成 / 视频生成 / 裁决 ...，默认 text_generation。
-- protocol:   实例绑定的协议；NULL 表示沿用旧行为（按客户端协议自动选择）。

ALTER TABLE "model_instances"
  ADD COLUMN IF NOT EXISTS "model_type" varchar(50) DEFAULT 'text_generation' NOT NULL;
ALTER TABLE "model_instances"
  ADD COLUMN IF NOT EXISTS "protocol" varchar(20);

-- 按所属模型组类别回填存量实例（仅在仍为默认值时）。
UPDATE "model_instances" mi
SET "model_type" = 'adjudication', "protocol" = 'jev'
WHERE mi."model_type" = 'text_generation'
  AND EXISTS (
    SELECT 1 FROM "model_group_memberships" m
    JOIN "model_groups" g ON g."id" = m."group_id"
    WHERE m."instance_id" = mi."id" AND g."category" = 'system_one'
  );

UPDATE "model_instances" mi
SET "model_type" = 'embedding'
WHERE mi."model_type" = 'text_generation'
  AND EXISTS (
    SELECT 1 FROM "model_group_memberships" m
    JOIN "model_groups" g ON g."id" = m."group_id"
    WHERE m."instance_id" = mi."id" AND g."category" = 'embedding'
  );

UPDATE "model_instances" mi
SET "model_type" = 'image_generation'
WHERE mi."model_type" = 'text_generation'
  AND EXISTS (
    SELECT 1 FROM "model_group_memberships" m
    JOIN "model_groups" g ON g."id" = m."group_id"
    WHERE m."instance_id" = mi."id" AND g."category" = 'image'
  );
