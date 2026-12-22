# tests/fixtures/media —— W7 离线测试夹具

全部为离线构造，不含任何真实账号数据、Cookie、私信或从实号下载的媒体；测试不联网。

| 文件 | 来源 / 构造方式 | 用途 |
| --- | --- | --- |
| `frame-a.jpg` | 1×1 最小合法 JPEG（公开通用测试像素） | 假 `captureFrames` 的 JPEG 帧字节 |
| `frame-b.jpg` / `frame-c.jpg` | 在同一最小 JPEG 的 EOI 前插入不同 COM 注释段，仅用于得到不同字节/哈希 | 多帧、库上限清理、去重测试 |
| `frame-c.png` | 8 字节 PNG 签名 + 文本，不是完整可解码 PNG | 模型层 `sniffImage` 接受 PNG 的测试 |
| `frame-bad.bin` | 文本 `not an image...` | 非图片数据必须被丢弃 |
| `audio-sample.bin` | `ID3` 头 + 文本，不是真实音频 | 假 ASR 的输入字节（假 ASR 不解码） |
| `subtitle-bili-manual.json` | 按 B 站播放器字幕 `body:[{from,to,content}]` 公开文档字段构造（bili.md §2「视频字幕」行：`/x/player/wbi/v2` → `subtitle_url` JSON 的 `body[].content`；语言 `zh-CN`） | 平台人工字幕归一化/导出 |
| `subtitle-bili-auto.json` | 同上，`language:'ai-zh'`、`automatic:true`（自动字幕） | 自动字幕识别/导出 |
| `subtitle-bili-empty.json` | `{text:'', segments:[]}` | 空字幕按无字幕处理 |
| `video-bili.json` | 按公开字段名构造的 B 站视频详情（title/desc/stat/comments），非真实抓包 | understand 三档测试输入 |
| `video-douyin.json` | 按公开字段名构造的抖音视频详情（文案/统计/热评），非真实抓包 | understand 抖音输入、无字幕通道测试 |

说明：平台调研（`fish-research/bili.md`、`douyin.md`，2026-12-19）结论是抖音网页端没有可用的字幕轨参考实现、B 站字幕需要 WBI 签名的 `/x/player/wbi/v2` + 再拉 `subtitle_url`；这些网络细节归 W5/W6 适配器，W7 只消费归一化后的 `{text,segments,language,automatic}` 或 `null`。真实响应形状仍待实号验证。
