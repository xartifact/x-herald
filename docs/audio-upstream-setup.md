# 语音上游配置记录

## 拓扑

```
客户端 ──► x-herald :5005/api/v1 ──┬─► 5090-Llama.cpp :8080  (moying5090, RTX 5090)
                                    └─► x99-Llama.cpp  :8090  (x99-arch-server, RTX 2070)
```

两组各两个实例，`priority` 决定首选顺序：

| 组                | category | priority 0             | priority 1                |
| ----------------- | -------- | ---------------------- | ------------------------- |
| `voxcpm2-tts`     | tts      | `voxcpm2-tts`（5090）  | `voxcpm2-x99`（x99）      |
| `lfm3-omni-2b-q8` | asr      | `lfm3-omni-x99`（x99） | `lfm3-omni-2b-q8`（5090） |

## 变更

1. x99 router 监听地址 `127.0.0.1` → `0.0.0.0`（`~/.config/systemd/user/llama-router.service`，已备份），
   否则网关无法从容器外访问 `:8090`。
2. 新增 provider `x99-Llama.cpp`，三个协议同指向 `http://100.80.110.125:8090/v1`。
3. 新增实例 `voxcpm2-x99`(actualModelName `voxcpm2`)、`lfm3-omni-x99`(actualModelName `lfm3-omni`)。
4. TTS 组重排：5090 为首选，x99 为后备。

## 实测

| 项               | 结果                                                     |
| ---------------- | -------------------------------------------------------- |
| TTS 双上游在线   | 200，`audio/wav` 48 kHz 单声道，2.37 s                   |
| ASR 双上游在线   | 200，`transcript.text.done` 形状，1.5 s                  |
| 关闭 5090 后 TTS | 200，自动切 x99（3.01 s）                                |
| 关闭 5090 后 ASR | 200，自动切 x99（`cached_tokens: 59` 证明是 x99 冷启动） |
| 恢复 5090        | enabled=true                                             |

## 已知问题

- **ASR 响应不是 OpenAI 规范**：返回 `{"type":"transcript.text.done","text":…}`，
  客户端按 `json.text` 解析虽可用，但 `usage` 是 token 口径混进语音账单。见 issue #6。
- x99 的 `--models-max 2` 会在 OCR/TTS/ASR 之间驱逐，冷启动约 3 s；
  网关超时策略不应把 3 s 内判为故障。
- x99 上 `--offline` 已开启：不会再有模型被自动下载（2026-11-23 删除 Qwythos 时加固）。

## llama.cpp Router 的状态与冷启动

把供应商的 OpenAI 基址设为路由器的 `/v1` 地址。进入供应商的「同步模型」，检查上游预设名称及音视频能力。选择需要的预设并同步到对应模型组，保持模型 ID 原样。语音合成使用 `/api/v1/audio/speech`，图像和视频输入使用 `/api/v1/chat/completions` 中的 `image_url` 与 `input_video`。

- 管理员可在列表中确认加载或卸载。加载可能驱逐其他空闲模型，卸载可能被忙碌的上游拒绝。上游开始加载或下载时，弹窗每 2.5 秒刷新一次，也可点击「刷新状态」。加载失败时请检查上游日志和模型文件。
- 管理 API 为 `POST /api/providers/:id/models/lifecycle`，请求体示例为 `{"model":"lfm3-omni","action":"load"}`。卸载用 `unload`。只允许操作供应商当前清单中声明可操作状态的模型。返回 202 表示上游接受了操作，最终状态请查询 `GET /api/providers/:id/models` 的 `data[].loadStatus` 和 `loadFailed`。
- 通过弹窗新同步的 Router 实例会标记为 `routerModel`。多模态能力路由在同组有多个候选时优先已加载且明确支持当前输入的实例。目录快照最多使用 5 秒，查询超时或不可用时保留既有顺序。未加载的模型仍可冷启动，部分模型在加载后才报告完整视频能力。已有实例保留既有配置。打开「模型组」中的实例编辑器，在「计费与能力」切换「优先使用已加载的多模态模型」并保存，可随时启用或关闭。使用 API 时，在实例原有的完整 `config` 中合并 `routerModel: true` 或 `false`，再用 `PUT /api/model-groups/instances/:id` 提交该 `config`，避免覆盖超时等其他设置。无需删除实例。
- CPU 推理、大图和视频会拉长首字节时间。先实测冷启动和完整推理耗时，再按实例配置首字节超时并为整个请求预留总预算。实测 CPU 冷启动时 30 秒可能不足。请同时检查反向代理和客户端的时限。
