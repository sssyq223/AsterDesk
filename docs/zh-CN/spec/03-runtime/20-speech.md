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

协议 id 匹配 `^[a-z][a-z0-9._-]{0,63}$`。speech 为空或缺省即未配置状态。
插件和显式 IPC 调用保留该能力；个人助手语音消息使用独立音频配置（ADR 0306）。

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

个人助手设置 → **语音**独立配置 endpoint、API key、内置协议、模型 id 和可选音色 id，
不依赖聊天 Provider 或模型选择器；移除全局音频入口及其设置搜索项。
主页仅显示服务摘要、启用开关与当前音色；服务配置使用小弹窗，音色库使用大弹窗。
配置和收藏跨助手会话共用。可选 `enabled` 在旧记录中缺省为 true；false 在服务商查找、
网络请求或 scratch 写入前拒绝新的助手合成，不删除密钥、收藏或历史音频。
宿主加密保存配置和密钥；公开读取仅返回配置和 `hasKey`。留空密钥保留原值；
已有密钥时更换 endpoint 必须重新输入密钥。清除配置同时清除密钥。
除回环地址外要求 HTTPS，配置写入串行执行。

页面显示服务摘要与默认音色，编辑弹窗中的改动仅在保存后生效。同一加密记录可保存
最多 32 个具名音色，名称不超过 80 字符，唯一 ID 不超过 64 字符。提供列表时，
`voice` 必须属于 `voices`；默认项留空则使用服务默认行为。旧单音色配置仍可读取，
编辑时呈现为一个音色。删除默认音色会清空默认项。运行时与反向 RPC 宿主策略分别
校验助手身份，仅可信个人助手可调用 `send_voice`，普通会话不能通过工具入口绕过。
服务弹窗仅编辑连接配置；音色库大弹窗提供 Fish 公共音色搜索、收藏、公开样音试听和默认选择，
内容独立滚动，底部操作固定；关闭时停止试听、恢复入口焦点，Esc 不关闭父层助手设置。
发现请求由宿主固定访问公共接口，不发送密钥；查询有参数限制和超时，样音限定 HTTPS、
精确官方存储域名和路径。兼容官方 R2 签名 URL，按需重新获取，不持久化限时地址。
收藏导入接受有大小限制的 JSON 数组，兼容 id/name 与 _id/title，按 ID 合并并拒绝超限数据。
语音条跟随助手气泡的背景和文字主题色，不带外层背景气泡。
只有个人助手获得内置 `send_voice({ text })`；运行时目录与宿主分别校验助手身份。
文本须非空且不超过 16,000 字符，拒绝其他参数。助手可自主选择文字、语音或两者，
未配置或合成失败返回工具错误。普通文字回复不再附加转语音控件。

音频保存到会话 scratch，最大 25,000,000 字节。成功结果为版本化
`VoiceMessageResult`：`kind: "voice_message"`、`version: 1`、`path`、白名单
`mimeType` 和 `text`。消息保留 `toolResult.structuredResult`，并兼容读取
`toolResult.details`。不存音频字节或凭据；失败或无效结果不显示可播放消息。

`asterdesk/audio/configGet`、`asterdesk/audio/configSet` 管理配置。
`asterdesk/audio/readVoiceMessage` 仅接收会话和消息身份，返回
`app-file://voice/<sessionId>/<messageId>`。播放前重新读取成功消息，校验真实路径
位于对应会话 scratch、生成文件名、MIME 和大小；支持 GET/HEAD 和字节范围。
拒绝任意路径、外部符号链接、缺失文件或超限音频。

点击播放已保存文件，不重新合成、不自动播放。同一时间只播一段；暂停后可从原位置
继续。切换消息、会话或卸载时停止并作废旧请求。播放前只读取本地媒体元数据以显示
总时长；读取失败显示占位，不阻止播放。播放中由媒体进度事件驱动剩余时间倒计时，
暂停冻结、继续递减、播完恢复总时长。元数据读取完成或卸载时移除事件和媒体来源，
迟到结果不得更新其他消息。右键可显示或隐藏朗读文本并复制。
清除配置或重启后，已保存消息仍可播放。插件语音契约保持兼容。
本功能不增加麦克风采集或 Realtime。
