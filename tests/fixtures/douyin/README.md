# 抖音只读适配测试夹具（W6）

本目录全部是**为离线测试人工构造的固定样例**，不含任何真实账号、真实 cookie、真实手机号或从线上抓取的数据；测试过程不联网、不登录、不操作真实浏览器。

## 来源

- 接口路径、公共参数与响应字段名：依据调研文档 `fish-research/douyin.md` §3（网页只读接口字段与 DOM 选择器表）与 §6（分享页视频直链）手工构造；字段命名参考旧 AuraBot 抖音模块 `site.mjs` 与 xia28 dsh-douyin-scroll 的字段自述，未拷贝其代码。
- DOM 结构：按调研文档 §3.5「DOM 选择器表」中的 `data-e2e` 锚点与搜索卡片/评论项/主页计数的最小结构手工拼写。
- 所有 id、昵称、`sec_uid`、`unique_id`、图片与视频直链都是 `fixture*` 字样或明显虚构值（图片/视频域用抖音公开 CDN 域名仅为了验证 URL 归一规则，路径均为不存在的 `fixture-*`）。
- 这些夹具只证明「我们的解析与失败分类在面对这种形状的响应时行为正确」，**不证明线上真实页面/接口现在就是这个形状**；实号待验清单见 `docs/worklog/W06.md` §8。

## 文件清单

### 接口响应（JSON）

| 文件 | 用途 | 关键点 |
| --- | --- | --- |
| `search-api.json` | 搜索接口 `/aweme/v1/web/search/item/` | 7 条 `data`：2 条有效 + 1 条重复 `aweme_id` + 1 条 `is_ads` 广告 + 1 条 `cell_room` 直播 + 2 条有效；用于验证过滤、去重与 `limit` |
| `detail-api.json` | 详情接口 `/aweme/v1/web/aweme/detail/` | `aweme_detail.aweme_id=7300000000000000001`；desc 带 hashtag、`duration=15300`ms、`play_addr.url_list[0]` 为 `playwm` 链接、`text_extra` 含重复话题、章节、音乐、统计数 |
| `comments-api.json` | 评论接口 `/aweme/v1/web/comment/list/` | 4 条：2 条有回复（replyCount 2 / 1）、1 条 replyCount 0、1 条空文本；`total=4`、`cursor=20`、`has_more=1` |
| `replies-api.json` | 楼中楼接口 `/aweme/v1/web/comment/list/reply/` | 2 条回复，创建时间倒序（201 较新、202 较旧），用于验证输出按时间升序 |
| `profile-api.json` | 他人主页接口 `/aweme/v1/web/user/profile/other/` | `user.sec_uid` 与请求目标一致；昵称/抖音号/签名/粉丝/关注/获赞/作品数 |
| `user-posts-api.json` | 主页作品 `/aweme/v1/web/aweme/post/` | 2 条正常视频 + 1 条 `cell_room` 直播（应被过滤）；`has_more=1`、`max_cursor` |
| `following-self-api.json` | 当前账号资料 `/aweme/v1/web/user/profile/self/` | `uid=90001`、`sec_uid` 为 fixture 值 |
| `following-api.json` | 关注列表 `/aweme/v1/web/user/following/list/` | 2 个用户（第 2 个 `unique_id`/`signature` 为空串）；`has_more=1`、`min_time`、`max_time`、`total=58` |
| `following-feed-api.json` | 关注更新 `/aweme/v1/web/follow/feed/` | 2 条视频 |

### 页面 HTML（DOM 兜底与内嵌状态）

| 文件 | 用途 | 关键点 |
| --- | --- | --- |
| `search.html` | 搜索结果页 DOM 兜底 | 4 类卡片：2 条正常（含时长/作者/点赞），1 条重复 `aweme_id`，1 条 `/note/` 图文；第 3 条正常卡片用于验证 `limit=3` 截断 |
| `detail-dom.html` | 详情页纯 DOM 兜底（无内嵌状态） | `data-e2e="video-desc"`、`user-info` 下作者链接、`<title>清晨的渔港 - 抖音</title>`、`og:image` |
| `detail-render-data.html` | 详情页内嵌状态兜底 | `<script id="RENDER_DATA">` 内 URL 编码 JSON，目标 `aweme_id=7300000000000000099` |
| `detail-other-id.html` | 反例：页面内嵌状态是别的视频 | 内嵌 `aweme_detail.aweme_id=7300000000000000777`；适配器必须不拿来冒充目标 |
| `comments.html` | 评论 DOM 兜底 | `data-e2e="comment-item"`，先头像空链接再文字链接；第 3 条为空文本 |
| `profile.html` | 主页 DOM 兜底 | title「海边的小鱼的主页 - 抖音」、`user-info` 内「粉丝 2.3万/关注 128/获赞 5.6万/作品 42」、抖音号、签名、头像 `og:image` |
| `user-videos.html` | 主页作品 DOM 兜底 | `a[href*="/video/"]` + `img alt`，含重复链接与 `/note/` 图文链接 |
| `share-video.html` | iesdouyin 分享页（有直链） | `_ROUTER_DATA` 内 `video.play_addr.url_list[0]` 为 `playwm` 链接，应被换成 `play` |
| `share-video-blob.html` | iesdouyin 分享页（只有 blob） | 直链为 `blob:`，必须拒绝（不能用） |

## 约定

- 所有断言与夹具一起放在 `tests/douyin-read.test.mjs`；修改夹具字段时请同步该测试。
- 新增夹具请继续使用明显虚构值，并在本文件登记来源与关键点。
