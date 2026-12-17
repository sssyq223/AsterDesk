# 20. 宿主语音

> **翻译说明：** 本页是与 [英文源规格](/spec/03-runtime/20-speech) 一一对应的机器辅助翻译。代码、协议字段和标识符保持原文；如翻译与英文源事实有歧义，以英文版本为准。

> 事实来源：`packages/shared/src/types/speech.ts`、
> `packages/agent-runtime/src/speech/`、
> `apps/desktop/electron/main/services/speech-service.ts`。
> ADR：[0281-host-speech-capability](/adr/0281-host-speech-capability)。

## 1. 能力

独立于聊天流和模型选择器：

```
transcribe({ sessionId, path, mimeType?, language? }) → { text }
synthesize({ sessionId, text, voice?, format? }) → { path, mimeType, dataUrl? }
```

输入是 session scratch 文件路径。输出音频写入该 session 的 scratch。
渲染器不接收 provider 密钥。TTS `dataUrl`（同一段合成音频的有界 data URL，
大于8 MiB 时省略）是唯一允许跨 IPC 进入渲染器的音频负载，用于在应用内播放；
见 ADR 0306。输入上限25 MiB（`SPEECH_INPUT_TOO_LARGE`）。

## 2. 绑定

`AppSettings.speech` 为可选字段，不升 schema：

```
{
  transcribe?: { providerId, modelId, protocol, voice?, format?, path?, extra? }
  synthesize?: { providerId, modelId, protocol, voice?, format?, path?, extra? }
}
```

协议 id 匹配 `^[a-z][a-z0-9._-]{0,63}$`。speech 为空或缺省即未配置状态；应用界面
不再读取该绑定，调用方只有插件与显式 IPC 调用（ADR 0291）；聊天助手的
“语音回复”卡片与播放按钮是 ADR 0306 开出的产品入口。

## 3. 内置协议

| id | transcribe | synthesize |
|---|---|---|
| `openai_audio` | `POST {baseUrl}/audio/transcriptions` multipart | `POST {baseUrl}/audio/speech` JSON |
| `openai_chat_audio` | 不支持 | `POST {baseUrl}/chat/completions` + `audio:{format,voice}`；读取 `choices.0.message.audio.data` |
| `fish_audio` | 不支持 | `POST {baseUrl}/v1/tts` JSON，带 `model` 头、`text`、`format`（默认 `mp3`）、可选 `reference_id`（来自 `voice`）；返回裸音频字节 |

本地 OpenAI-Audio 兼容服务器使用 `openai_compatible` provider +
`openai_audio`。推荐模型：OpenAI `whisper-1` / `tts-1`、Groq
`whisper-large-v3`、小米 `mimo-v2.5-tts`。Fish Audio（`api.fish.audio`）使用
内置 `fish_audio` 协议：自定义 provider 的 key 填 Fish Audio key，绑定里的
模型 id（如 `s3-pro-free`）作为 `model` 头发送；baseUrl 以 `/v1` 结尾时
不会重复拼接路径段。

## 4. IPC

```
asterdesk/speech/getStatus → SpeechStatus（无密钥）
asterdesk/speech/transcribe
asterdesk/speech/synthesize
```

错误码：`SPEECH_NOT_CONFIGURED`、`SPEECH_PROTOCOL_UNSUPPORTED`、
`SPEECH_INPUT_TOO_LARGE`。网络/认证复用 `NETWORK_ERROR` /
`PROVIDER_UNAUTHORIZED`。provider 缺失或禁用返回 `NOT_FOUND`。

## 5. 插件适配器

`pi.speech.registerAdapter({ protocol, label, roles, handle })` 需要
`speech.adapter.register`（高风险）。handle 留在插件进程内。
宿主仅存元数据并调用 `speech.handle`。handle 可返回
`{ kind: "text" }`、`{ kind: "audio", mimeType, data }` 或
`{ kind: "http", call }` 由宿主用绑定密钥代发。HTTP URL
必须保持在 provider origin。内置协议 id 受保留。卸载时注销。

## 6. 产品

设置 → AI 有一张可选的**语音回复**卡片（ADR 0306），写入
`settings.speech.synthesize`（服务商、协议、模型 id、可选音色 id）。
已完成的助手回复显示播放控件，点击调用 `speech/synthesize` 并在应用内播放返回的
`dataUrl`；同一时间只播一段，再点一次停止，不自动播放。
其他语音绑定（`transcribe`、插件适配器）仍不提供设置界面（ADR 0291）。
Whisper / TTS 模型不得出现在聊天模型选择器中。

v1 不实现麦克风采集、Realtime 和 agent 工具。
