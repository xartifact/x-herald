-- 供应商协议/能力分离（阶段 2：双写）。
--
-- 背景：`providers.protocols` 一个字典同时承载三种正交概念——
--   传输协议   openai / anthropic / gemini   （决定鉴权头、错误信封、流式格式）
--   业务契约   jev                           （有专用端点与题型，本质是能力实现）
--   能力       asr / tts                     （同一传输协议下的不同端点）
--
-- 后果是同一台上游要配两份 baseUrl，且 UI 出现「音频协议才显示端点」
-- 这类无意义互斥。参照 litellm 的分层：能力是一等公民
-- （`llms/base_llm/<capability>/`），provider × endpoint 是布尔矩阵。
--
-- 本迁移只**新增**列，不动 `protocols`：
--   阶段 2 写入双写，读路径仍走 protocols（可随时回滚）
--   阶段 3 读路径切到 capabilities
--   阶段 4 才考虑停写 protocols
--
-- 幂等：可对任意库状态重复执行。

ALTER TABLE "providers"
  ADD COLUMN IF NOT EXISTS "capabilities" jsonb;

COMMENT ON COLUMN "providers"."capabilities" IS
  '归一后的协议与能力声明：{type, baseUrl, capabilities:{<capability>:{enabled,endpoint}}, settings}。为 NULL 时回落到 protocols 解析。';

-- 回填：把存量 asr/tts/jev 与主传输协议归一出新形状。
--
-- 只在 capabilities 为空时写，避免覆盖应用层已写入的更新值。
-- 归一规则与 packages/shared/src/types/provider-capability.ts 保持一致：
--   主传输协议按 openai > anthropic > gemini > custom 取第一个已启用且有 baseUrl 的；
--   asr → audio_transcription，tts → audio_speech，jev → decision（custom 传输）；
--   能力的 endpoint 显式覆盖原样保留（如 llama.cpp 的 /tts）。
DO $$
DECLARE
  rec RECORD;
  prot jsonb;
  primary_key text;
  primary_base text;
  transport text;
  caps jsonb := '{}'::jsonb;
  k text;
  cfg jsonb;
BEGIN
  IF to_regclass('providers') IS NULL THEN
    RETURN;
  END IF;

  FOR rec IN
    SELECT id, protocols
    FROM providers
    WHERE capabilities IS NULL AND protocols IS NOT NULL
  LOOP
    prot := rec.protocols;
    primary_key := NULL;
    caps := '{}'::jsonb;

    -- 主传输协议：按优先级找第一个 enabled=true 且有 baseUrl 的。
    --
    -- 这里遍历的是**固定优先级数组**而非 `jsonb_each` 的返回顺序：
    -- Postgres 的 jsonb 按 key 字母序存储（`tts` 会排在 `openai` 之前），
    -- 依赖遍历顺序会把主 baseUrl 取成 tts 的地址，请求就会打错路径。
    FOREACH k IN ARRAY ARRAY['openai', 'anthropic', 'gemini', 'jev'] LOOP
      cfg := prot -> k;
      IF cfg IS NOT NULL
         AND (cfg ->> 'enabled')::boolean IS TRUE
         AND coalesce(cfg ->> 'baseUrl', '') <> '' THEN
        primary_key := k;
        EXIT;
      END IF;
    END LOOP;

    CONTINUE WHEN primary_key IS NULL;

    transport := CASE primary_key
      WHEN 'openai' THEN 'openai'
      WHEN 'anthropic' THEN 'anthropic'
      WHEN 'gemini' THEN 'gemini'
      ELSE 'custom'
    END;
    primary_base := prot -> primary_key ->> 'baseUrl';

    -- 主传输协议若不是能力型键，则天然支持 chat
    IF primary_key NOT IN ('asr', 'tts', 'jev') THEN
      caps := jsonb_set(caps, '{chat}', '{"enabled":true}'::jsonb);
    END IF;

    -- 能力型协议键 → 能力绑定
    FOREACH k IN ARRAY ARRAY['asr', 'tts', 'jev'] LOOP
      cfg := prot -> k;
      IF cfg IS NOT NULL
         AND (cfg ->> 'enabled')::boolean IS TRUE
         AND coalesce(cfg ->> 'baseUrl', '') <> '' THEN
        DECLARE
          cap text := CASE k
            WHEN 'asr' THEN 'audio_transcription'
            WHEN 'tts' THEN 'audio_speech'
            ELSE 'decision'
          END;
          binding jsonb := '{"enabled":true}'::jsonb;
        BEGIN
          IF coalesce(cfg ->> 'endpoint', '') <> '' THEN
            binding := jsonb_set(binding, '{endpoint}', to_jsonb(cfg ->> 'endpoint'));
          END IF;
          caps := jsonb_set(caps, ARRAY[cap], binding);
        END;
      END IF;
    END LOOP;

    UPDATE providers
    SET capabilities = jsonb_build_object(
      'type', transport,
      'baseUrl', primary_base,
      'capabilities', caps,
      -- 协议级设置：保留 thinkingMapping / toolSchemaSanitization 等
      'settings', (prot -> primary_key) - 'endpoint'
    )
    WHERE id = rec.id;
  END LOOP;
END $$;
