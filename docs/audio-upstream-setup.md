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
