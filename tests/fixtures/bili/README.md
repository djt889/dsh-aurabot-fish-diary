# B 站只读测试夹具（W5）

来源与状态：

- 所有 JSON 都是**根据公开文档结构手工构造的离线文档样本**，未调用真实接口、未使用真实账号/cookie，**未实号验证**（字段口径来自下列公开文档，是否与 2026-12 当前线上响应完全一致仍需实号确认）。
- 字段结构参考：`pskdje/bilibili-API-collect`（`SocialSisterYi/bilibili-API-collect` 的公开复刻，main 分支 raw 文档）里的
  `docs/video/info.md`（view，含 `state`、`is_upower_exclusive`、`rights.pay`、`rights.ugc_pay`、`is_chargeable_season` 等字段语义）、
  `docs/video/player.md`（player v2 / playurl）、`docs/video/videostream_url.md`、
  `docs/comment/list.md`、`docs/comment/likes.md`、`docs/user/info.md`、`docs/user/space.md`、`docs/relation/follow.md`、
  `docs/dynamic/*`、`docs/message/msg.md`；以及上游 `vendor/bilibili-browse-64e30a7`（CC BY-NC-SA 4.0）里
  `test/public-video.test.mjs` 与解析代码所体现的结构；本仓调研笔记 `fish-research/bili.md`（§ 公开视频/播放流/评论/字幕）。
- 标题、昵称、数字、rpid、aid、bvid、URL 均为虚构，仅用于验证解析/归一化/错误分类。

## 公开性（public）夹具口径

真实 B 站 `view` 与 `popular` 列表项带 `state`：`0` 为开放浏览；负数（`-4` 待审/锁定、`-40` 定时发布等）或非 0 不公开。付费/充电专属即使 `state:0` 也不公开：
`is_upower_exclusive === true`、`rights.pay === 1`、`rights.ugc_pay === 1`、`is_chargeable_season === true`。
`isPublic(info)` 按此判定；`public/isPublic/visibility/rights.isPublic` 仅作显式兼容（不是真实字段）。搜索结果项没有 `state`，候选 `public` 为 `null`（未知），由 W8 按详情 `isPublic(detail)` 决定。

| 夹具 | 用途 | 期望 `public` |
|:---|---|---|
| `view-multi.json` / `view-single.json` / `view-av.json` | `state: 0` 的正常详情 | `true` |
| `view-state-negative.json` | `state: -4`（待审核/锁定） | `false` |
| `view-state-scheduled.json` | `state: -40`（定时发布） | `false` |
| `view-upower.json` | `state: 0` + `is_upower_exclusive: true`（充电专属） | `false` |
| `view-pay.json` | `state: 0` + `rights.pay: 1` | `false` |
| `view-ugc-pay.json` | `state: 0` + `rights.ugc_pay: 1` | `false` |
| `view-season.json` | `state: 0` + `is_chargeable_season: true`（充电专属合集） | `false` |
| `view-private.json` | 业务码 `62012`（仅 UP 主可见） | 抛 `restricted` |
| `popular.json` | 3 条热门，均 `state: 0` | `true` |
| `popular-mixed.json` | 热门列表：`state 0` / `-4` / `-40` / `state 0 + 充电专属` / 无 `state` | `[true, false, false, false, null]` |
| `search.json` | 搜索项**没有 `state`** | `null`（未知，不设 false） |
| `space-videos.json` | 空间投稿夹具没有 `state` | `null`（未知）；测试里另注入 state 0/-4 验证按 `isPublic` |

## 其它仍属假设、待实号确认的字段

- 用户主页使用 `/x/web-interface/card`，空间投稿使用 `/x/space/wbi/arc/search`（WBI 签名）；
- 字幕条目 `ai_type`/`is_lock` 语义、字幕 body `from/to` 单位为秒（浮点）；
- `playurl` dash 流条目的 `baseUrl`/`backupUrl`/`bandwidth` 字段拼写；
- `videoshot` 雪碧图 `index[0]` 不计入 `times`（沿用上游 `index.slice(1)`）；
- `state` 的负数取值（`-4`/`-40` 等）依据 bilibili-API-collect `video/info` 文档；其它负数/正数一律按非公开处理，待实号抽样确认。
- CDN 白名单：`hdslb.com`、`bilibili.com`、`bilivideo.com`、`bilivideo.cn`、`biliimg.com`、**`akamaized.net`**（海外 CDN，如 `upos-hz-mirrorakam.akamaized.net`，已纳入）。
- `fake-api.mjs` 提供离线假 fetch（按 hostname+pathname 路由，记录所有请求）；任何未登记的地址会直接抛错，以保证测试不联网。
