---
name: model-instance-config
description: Use when a model request fails or behaves unexpectedly because of a model_instance's config — e.g. OpenAI SDK sends `role: developer` and an upstream (X-AIO, some OpenAI-compatible endpoints) rejects it with `400 [invalid_request_error] ... unknown variant 'developer'`; or thinking-mode 400 `reasoning_content must be passed back` needing `patchMissingReasoningContent`; or upstream chat template rejects `reasoning_effort` levels (`400 ... reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh`) needing `parameterTransforms`; or per-instance timeouts / retries / custom headers need tuning. Also for reading or updating any `model_instances.config` key (roleMapping, patchMissingReasoningContent, parameterTransforms, timeoutConfig, retryConfig, customHeaders, etc.) on the gateway admin API without touching the database directly.
---

# Model Instance Config (CLI)

Update `model_instances.config` through the x-herald management API via the CLI — **no direct database access**.

Requires an admin JWT (`x-herald auth login` / `X_HERALD_TOKEN`). All commands below are the real CLI tree
(`x-herald instances --help`); there is **no** `instances config` / `config-set` subcommand — use
`instances update <id> --config '<json>'`.

## When to Use

- `400 [invalid_request_error] ... unknown variant \`developer\`` from an OpenAI-compatible upstream after an OpenAI-role request.
  **Fix**: set `roleMapping = {"developer": "system"}` on the affected instance(s).
- `400 [invalid_request_error] The reasoning_content ... must be passed back to the API` (Kimi/DeepSeek thinking models).
  **Fix**: set `patchMissingReasoningContent = true`.
- `400 provider_error: reasoning_effort "medium" is not supported by the chat template, supported levels: low, high, xhigh`
  (llama.cpp / Qwen-style templates that lack `medium`; clients like pi default to `medium`, Codex sends `medium`).
  **Fix**: add a `parameterTransforms` rule mapping `reasoning.effort` to an accepted level (see below).
- Tuning per-instance `timeoutConfig`, `retryConfig`, `customHeaders`, `capabilityOverrides`, etc.
- Inspecting which instance config is active before diagnosing a routing issue.

## Prerequisites

```bash
export X_HERALD_URL=${X_HERALD_URL:-https://x-herald.ts.xartifact.dev}
x-herald auth login          # or X_HERALD_TOKEN=<jwt> / --token <jwt>
x-herald auth whoami         # tokenSource: flag|env|config|none
```

`--api-key` / `X_HERALD_API_KEY` is a **virtual key** for `/api/v1` only and cannot call the admin API.

## Locate the instance(s) and read current config

```bash
# All model instances with provider, groupIds, enabled, config
x-herald groups instances | jq -r '.[] | select(.provider.name=="5090-Llama.cpp" and .enabled)
  | [.id,.name,.config] | @tsv'

# Fallback arbitrary endpoint
x-herald api GET /api/model-groups/instances
```

## Update config (whole-object replace)

`instances update <id> --config '<json>'` **replaces the entire `config` object** — it does not deep-merge.
Read the current `config`, merge your keys with `jq`, then write it back:

```bash
ID=<instanceId>
OLD=$(x-herald groups instances | jq -c --arg id "$ID" '.[] | select(.id==$id) | .config // {}')

# 1) Backup the whole gateway config first (one file, restores everything)
x-herald config export > ~/.config/x-herald/xh-backups/$(date +%Y%m%d-%H%M%S)-before.json

# 2) Merge and write
NEW=$(jq -c '. + {"roleMapping":{"developer":"system"}}' <<<"$OLD")
x-herald instances update "$ID" --config "$NEW"
```

To remove a key: `jq -c 'del(.roleMapping)'`. Rollback: re-run `instances update "$ID" --config "$OLD"`,
or restore everything with `x-herald config import --file-body "$(cat backup.json)"`.

## Parameter transforms (`parameterTransforms`)

Array of `{ when?, action }` rules applied to the adapted upstream request body (egress `adaptOpenAIRequest`).
Conditions use dotted paths on the standard request (`reasoning.effort`, `messages`, …).

```json
{
  "when": { "paramName": "reasoning.effort", "operator": "eq", "value": "medium" },
  "action": { "type": "add", "targetParam": "reasoning.effort", "value": "high" }
}
```

- `when.operator`: `eq` | `ne` | `exists` | `not_exists` (omit `when` = always).
- `action.type`: `add` (sets/overwrites `targetParam`; `value` literal or `expression`) | `remove` | `rename` | `transform` (`expression` returning string).
- Matching is exact string equality: `"medium"` matches `reasoning.effort === "medium"`; the incoming wire field
  `reasoning_effort` arrives as standard `reasoning.effort`, and egress re-emits `reasoning_effort`.

### Recipe: map unsupported effort levels

For upstreams accepting only `low, high, xhigh` (e.g. llama.cpp Qwen4 template on provider `5090-Llama.cpp`):

```json
{
  "parameterTransforms": [
    { "when": { "paramName": "reasoning.effort", "operator": "eq", "value": "medium" },
      "action": { "type": "add", "targetParam": "reasoning.effort", "value": "high" } },
    { "when": { "paramName": "reasoning.effort", "operator": "eq", "value": "minimal" },
      "action": { "type": "add", "targetParam": "reasoning.effort", "value": "low" } },
    { "when": { "paramName": "reasoning.effort", "operator": "eq", "value": "max" },
      "action": { "type": "add", "targetParam": "reasoning.effort", "value": "xhigh" } },
    { "when": { "paramName": "reasoning.effort", "operator": "eq", "value": "ultra" },
      "action": { "type": "add", "targetParam": "reasoning.effort", "value": "xhigh" } }
  ]
}
```

- The error itself lists `supported levels: ...` — map only the rejected defaults (`medium` is enough for pi
  and Codex; `minimal`/`max`/`ultra` are cheap defensive extras).
- **Applies per instance.** Find every enabled instance of that provider and also every enabled group it routes
  into; write the rule to each that can receive the request.
- Alternative for a single-off upstream: strip the field so the template uses its default —
  `{"when":{"paramName":"reasoning.effort","operator":"exists"},"action":{"type":"remove","targetParam":"reasoning.effort"}}`
  — but this discards client control of `low`/`xhigh`, so prefer the explicit mapping above.
- **Passthrough caveat**: transforms run on the adapter path (`adaptOpenAIRequest`). If
  `GATEWAY_SAME_PROTOCOL_PASSTHROUGH` is enabled, same-protocol requests are copied verbatim and transforms
  do not apply. Check `/api/settings` (or gateway env) before relying on it.
- Do **not** patch the gateway globally for one upstream's template — keep it instance-scoped.

### Verify after writing

```bash
KEY=<virtual-key for /api/v1>
curl -sS -X POST "$X_HERALD_URL/api/v1/chat/completions" \
  -H "Authorization: Bearer $KEY" -H 'content-type: application/json' \
  -d '{"model":"Small","messages":[{"role":"user","content":"hi"}],"reasoning_effort":"medium","max_tokens":8}'
# before: 400 provider_error "not supported by the chat template"; after: 200
```

## Notes

- **Config is per-instance.** X-AIO routes share one upstream Rust deserializer, so all enabled X-AIO instances
  that can receive OpenAI `developer` requests should each be configured (one `instances update` per instance).
- Config keys replace at the top level: writing `roleMapping` replaces the whole object; writing `parameterTransforms`
  replaces the whole array. Read-modify-write with `jq` first.
- The CLI does **not** modify schema/DDL — only `model_instances.config` via the admin API.
