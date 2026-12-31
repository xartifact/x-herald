# 固定实例测试与请求追踪

先用管理员账号登录 CLI。多工作区部署建议显式选择工作区。省略时仍查询默认工作区。命令行的 `--workspace` 优先于环境变量，通用 `api` 命令的 `-H` 可覆盖同名头。作用域管理接口在响应头返回 `X-Workspace-Id`。

```bash
x-herald workspaces list
export X_HERALD_WORKSPACE_ID="$WORKSPACE_ID"
x-herald workspaces get "$WORKSPACE_ID"
x-herald groups list --page-size 20
x-herald api GET /api/keys -H "x-workspace-id: $WORKSPACE_ID" --query pageSize=20
```

## 固定实例

管理员 JWT 和虚拟密钥必须同时有效。使用工作区内已启用的接入模型名，虚拟密钥必须允许该模型。匹配的规则必须直接指向该实例或包含它的组。默认路由、潜在模型重写和复合分流规则均不可用于此测试。实例禁用、熔断或请求失败时停止，不重试、不切换。请求计入原密钥的限流、用量和费用。

```bash
curl -iN "$X_HERALD_URL/api/model-groups/instances/$INSTANCE_ID/chat/completions" \
  -H "Authorization: Bearer $X_HERALD_TOKEN" \
  -H "X-Herald-Test-Key: $X_HERALD_API_KEY" \
  -H "X-Workspace-Id: $X_HERALD_WORKSPACE_ID" \
  -H 'Content-Type: application/json' \
  -d '{"model":"benchmark","stream":true,"messages":[{"role":"user","content":"Say hello"}]}'
```

## 对照一次请求

从普通响应或 SSE 的响应头读取 `X-Herald-Request-Id`，也可在日志详情复制网关请求 ID。日志行 ID 仅标识一次候选尝试。网关会覆盖客户端传入的同名头。

```bash
x-herald logs request "$REQUEST_ID"
x-herald api GET "/api/logs/requests/$REQUEST_ID"
```

查询需要管理权限和原工作区。日志异步写入，流尚未结束时可能为 pending。没有日志、日志过期或工作区不匹配均可能返回 404。鉴权失败等在日志创建前结束的请求没有尝试记录。路由失败且没有出站时 `outbound=false`。按候选顺序检查 `attempts` 的模型、供应商、实例、协议、重试次数、状态和 `parameters`。用 `finalAttemptId` 定位最终命中，`failedOver` 表示切换过候选。缺失或裁剪的正文对应 unknown。仅比较允许的字段，无需额外启用正文留存。

OpenAI Chat Completions 同协议回归覆盖 thinking、reasoning_effort、temperature、top_p、logprobs 和 top_logprobs，以及普通和 SSE 响应中的概率、推理内容、指纹和缓存用量。上游未提供的概率保持缺失或 null。显式参数映射和跨协议转换可能改变字段。max_tokens 与 max_completion_tokens 分别比较，不能据此假定两个预算语义一致。

## 能力探测

```bash
x-herald probe "$INSTANCE_ID" benchmark --checks thinking,sse,tools,json,vision,logprobs,fim
```

使用上面的凭据变量。每项一次，thinking 分别请求开启和关闭，共最多八次推理，每次最多 128 个输出 token，客户端超时 20 秒。探测结果包括声明值、时间、请求 ID 和 HTTP 状态。多组实例缺少明确覆盖值时声明为 null。仅在样例满足条件时报告 supported。拒绝指定参数可报告 unsupported，忽略参数、限流、权限错误或超时归为 unknown。固定实例 FIM 使用管理端 POST `/api/model-groups/instances/:id/completions`，按 OpenAI 文本补全协议转发到上游 `/v1/completions`。随机字符串只出现在 suffix 的测试断言中，只有 `choices[0].text` 与它完全一致才报告支持。缺少端点、返回普通对话、未按要求补全都归为 unknown。结果仅供能力判断，不能证明模型权重来源，也不会修改配置。
