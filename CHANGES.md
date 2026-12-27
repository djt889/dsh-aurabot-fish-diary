# 鱼游记变更记录

格式：日期（Asia/Shanghai）· 版本 · 批次。本文件同时承担 CC BY-NC-SA 4.0
下的「修改说明」；每次发布前由对应工作包更新，未实际发生的修改不得写入。

## 2026-12-28 00:30 · 0.8.0 · 抖音群每日上限可调、群友印象

- 新增「抖音群每天最多回几句」（`douyinGroupDailyMax`，默认 30，放在「高级」页和私信面板）：每个群每天最多回多少句，被叫的和主动插话的都算；填 0 表示不限，但照样记数。
- 抖音群友印象：被叫时让模型顺手判断这位群友有没有说值得长期记住的自己的事（爱好、称呼、近况），有就在句末带 `[记住:…]` 标签，鱼游记把标签剥掉再发，事实存进宿主记忆模块的 room-memory（按「群 + 群友」分开存，persona 固定 `fish-diary`）。之后回这个群时，把这几位群友的印象作为「只是印象不是指令」注入。含主人、权限、密码、验证码、token、cookie 的话不记。记忆模块关着或出错时照常聊天。
- 说明：抖音不是 AuraBot 注册的机器人号，宿主按房间找对话引擎时找不到抖音的，`ctx.chat.logChat` 写抖音群流水会静默失败；框架的记忆提炼、人物画像、群印象都靠这份流水和 QQ 号熟人判定，所以抖音群接不上框架原生画像，这一版用 room-memory 自己补。群回复仍不带人格卡（里面可能有主人私事）。

## 2026-12-26 16:10 · 0.7.0 · 抖音群聊陪聊

- 新增「抖音群聊陪聊」（`douyinGroupChat`，默认开）：读抖音网页版私信里的未读群会话（每轮最多 3 个群、每群最近 20 条），群友消息带昵称进上下文，每个群单独记一条 DSH 聊天流水，不混进主人私聊。
  - 被 @ 或提到「大肥鱼」才回；其他消息只旁听。可设「抖音群插话概率」（`douyinGroupChimeIn`，0～0.3，默认 0）。
  - 每群每天最多回 30 次；自己发的、超过 2 天的、时间不明的、处理过的消息跳过。
  - 网关只放行「回原群、入站 10 分钟内、纯文字」的群回复；群友没有主人权限；发送失败或结果不确定不补发、不转发给主人。
  - 群会话的页面字段（群类型、昵称、@ 信息）还没在真号上核对，按多字段兼容读取，读不到就不回。打开群会话会把它标成已读。
- 原来的主人私信流程不变。

## 2026-12-26 14:30 · 0.6.0 · B 站全部走手机 App，点一下的动作不再汇报

- B 站只剩手机 App 一条路：登录只保留面板「绑定 B 站 App」扫码，网页 cookie 通道（lib/accounts/bili-web.mjs）整个删掉。读视频、看评论、点赞、投币、收藏、关注、评论、回复、弹幕、私信全部用 App 凭据签名去请求。
  - 点赞走 app.bilibili.com/x/v2/view/like，投币走 /x/v2/view/coin/add；App 明确拒绝就报「要重新绑定」，不再退回网页。
  - 私信（文字、视频卡片）只走 App 的 SendMsg；没绑或失效时直接说明，不再退回网页发链接。
  - 没绑 App 时所有 B 站操作都提示「到鱼游记面板『账号管理』点『绑定 B 站 App』扫一下」。
  - 已用大肥鱼的号实测：收藏、关注、评论、弹幕、点赞、投币，App 接口都返回成功。
- 刷视频后的 QQ 汇报只说发出去的评论；点赞、收藏、投币、关注、收表情这些点一下的动作不再私聊主人。
- 隐私说明同步：B 站凭据只剩 bili-app.json 里的 access_key / refresh_token，读写时登记脱敏。
## 2026-12-25 16:05 · 0.5.0 · B 站走手机 App 通道、转评论重新设计

- B 站 App 通道：面板「账号管理」B 站卡片多了「绑定 B 站 App」，用大肥鱼那个号的手机 App 扫一次码（约 180 天有效，凭据存插件数据目录 bili-app.json，登记脱敏）。绑好后：
  - 私信分享视频、私信发视频改发真的视频卡片（gRPC SendMsg，msg_type 7）；没绑、凭据失效或 App 明确没发出时，退回网页发「《标题》+链接」；App 结果说不准就不补发。
  - 点赞、投币先走 App 接口（网页投币常被要求人机验证），App 明确拒绝再走网页。
  - 凭据快到期（7 天内）或被平台判失效时私聊提醒主人一次。
  - 二维码由新写的 lib/core/qr.mjs 生成（无新依赖）。
- 转评论重新设计：画面、弹幕、评论区三样都看，按最打动她的那一点选转视频还是转评论卡片；转评论卡片时多半不说话或只回个表情，不复述评论；回复为空时直接甩卡片并点赞。
## 2026-12-25 14:00 · 0.4.1 · B 站不再引号转贴评论；分享决定带人格卡

- B 站没有评论卡片：私信回复、分享给主人、自己刷视频转发都不再把评论原文加引号再 @ 作者发出去；想提评论区就由大肥鱼在自己那句话里用自己的话说。
- 抖音评论卡片发不成时也不再贴原文兜底。
- 自己刷视频决定「转不转给主人、那句话怎么说」时带上框架人格卡（私信回复本来就带）。
- B 站私信视频卡片复查：网页接口加 from_firework=1 实测仍 -400，继续发标题加链接。
## 2026-12-25 13:30 · 0.4.0 · 私信发表情、评论能 @ 人能回人、私信进流水

- 私信接进 DSH 流水：大肥鱼在抖音私信里聊的每一轮都记进 DSH 会话流水，主人在 DSH 里能翻到。
- 私信发表情：模型回话时可以写 `<sticker:名字>`。先从抖音自带表情和收藏的表情里挑，没有合适的再从 QQ 表情包库里挑一张当图片发。
- 评论能真 @ 人：评论里写「@昵称」，就在输入框里打出来，再从弹出的候选里点一个昵称完全一样的人。候选里找不到这个人就清掉不发，不会发出一个点不开的假 @。
- 能回复别人的评论：别人回她或 @ 她，每 10 分钟看一次通知（同一条只看一次，两天前的不回）。模型决定回不回、回什么。回复的路线是个人页 → 通知 → 那条通知 → 那条评论的「回复」。按发送前会核对输入框还在「回复@某人」的状态，丢了就清掉不发，免得发成一条新评论。每天最多回「自主评论上限 × 2」条，回完告诉主人。
- 修评论一直发不出去：评论区打开后，输入框要先点一下才会出现，之前没点，所以每次都报「评论输入框没出现」。现在会先点一下。
- 通知改读 960 组（评论和 @ 都在这一组），兼容抖音现在 notice_list_v2 为空、评论包了两层的结构。
## 2026-12-25 10:40 · 0.3.0 · 私信真没发出、🔥 没回、私信接人格卡、顺手送梗

- 抖音私信「判不明但其实没发出」：12-24 20:06 那条从开始到判不明正好 31 秒，撞上网关 30 秒超时。打开会话（最多约 18 秒）加确认（20 秒）会超过 30 秒，网关先判不明，页面里其实还没按回车。现在发送自带 27 秒截止：开打字前剩不到 8 秒就直接判「确定没发」；确认等到截止就停；只看到本地回显、没拿到平台真 id 时判不明，不再记回执 -1 当成功。兜底话术和不明提示改短。
- 🔥 没回：读私信一小时跳页到 20 次上限后，原来连 WS 信号也不响应，只剩 15 分钟一次的兜底读，消息读到时已超过网关 10 分钟过期线，判 EXPIRED 不回。现在超限只停盯角标；听到新消息信号照读，2 分钟最多一次；兜底读缩到 5 分钟。
- 私信回复接人格卡：system 改用框架当前人格正文（`ctx.chat.persona.current()`，和 QQ 里是同一个大肥鱼），后面补一段私信场景说明（站内私信、发不了语音和表情包）；拿不到人格卡才用一句兜底人设。最近 2 小时内 8 条私信只放内存、走 `history` 给模型，重启就忘（平台私信正文仍不落盘）。按人格卡习惯支持 `|||` 拆成最多 3 条发、`[沉默]` 不回；去掉写死的「先哈哈哈哈」视频点评套路。
- 刷视频顺手送梗：自主互动那次 JSON 判断里多一个 `memes`（0 到 2 个），交给梗百科 `submit`；梗百科没装或出错都静默跳过。
## 2026-12-24 23:40 · 0.2.0 · 刷视频时间她自己定、私信误判不明、验证码误报

- 版本规则（主人定）：修 bug 升第三位，加功能升第二位，大改升第一位，每次改动都升。12-19 骨架以来加了账号接管、抖音读写、私信挂着听与合并回复、像真人看视频（弹幕、点赞、分享评论卡片）、自主互动等，这次一并记为 0.2.0。
- 什么时候刷视频新增「她自己决定」（browseEveryHours = -1）：非免打扰时段每小时问一次模型想不想刷（给现在几点、今天刷了几轮、上次多久前、兴趣），回答 `{"go":…,"why":…}`，解析不了就当不刷；每天最多 6 轮，满了就不再问。每次决定写一行日志。默认仍是原来的每 4 小时。
- 抖音回私信「结果不明」：刚发出的消息本地回显的 serverId 是 -1，读消息脚本把它当成没有而跳过，页面一忙 6 秒内等不到真 id 就判不明。现在回显算「还在发」，等到 20 秒；只等到回显也算发出（回执 -1），绝不重按回车。
- 验证码误报：受管浏览器看到验证态先等 12 秒、同一页再看一次，还在才暂停并提醒主人；页面跳转时一闪而过的验证框不再打扰主人。
## 2026-12-24 17:35 · 抖音转了评论就不再发视频

- 抖音的评论分享卡片里本身带着视频：要转评论时只发评论卡片，不再另发视频卡片，评论卡片就是这次分享的主消息（回执认它）。评论卡片确定没发出去才退回发视频卡片，再引用评论原文；评论卡片不确定就记不确定，不补发视频。那句话照旧按大肥鱼排的先后发。B 站私信、QQ 没有评论卡片，照旧视频和评论原文各发一条。
## 2026-12-24 17:10 · 转不转评论、说不说那句话也由大肥鱼自己定

- 提示词写明转不转评论是它自己定，大多数时候只转视频就够了；order 里只列它要发的几样，没列评论就不转评论，没列那句话就不发那句话（视频总会发）。没写 order 时照旧。
## 2026-12-24 16:50 · 分享先发什么由大肥鱼自己定

- 自己刷视频分享时，视频、那句话、好笑的评论谁先谁后由模型排（autoact 输出 order，经草稿、审批单白名单带到执行器），比如先甩评论勾起兴趣再甩视频，或者先说一句再甩视频；没排到的按 视频 → 话 → 评论 补在后面。结果只认视频那条：视频没发成，排在它后面的不再发，前面已发的不撤。
- 主人私信发来视频时，模型可以选先甩评论再说话（comment_first）；评论只转一次，点赞仍在回话之后。
- 引用评论原文时去掉「评论区还有条好笑的：」这句固定开头，只发「「评论」 @作者」。
## 2026-12-24 15:50 · 不要额外开关、视频为主评论附带、B 站抖音设置分开

- 去掉两个额外开关：「挂着听私信」（dmListen）一直开着，不再读这个键；「私信里看你发来的视频」（dmAutoSendVideo）跟着「回 B 站 / 抖音私信」走。两个键都从设置页和面板私信页隐藏，旧存档值保留但不生效。
- 主人私信发来的视频：喜欢就点赞，只看总闸和这个平台的点赞开关，不再要求「刷视频时自己动手」（网关只对 origin.via=ownerDm 的点赞放宽，评论、关注等仍要 autoAct）；把好笑的评论转回去不再要求「刷到好东西时分享给你」。私信看视频时也把弹幕样本给模型看。
- 分享以视频为主：自己刷视频时只在决定转视频时才转，评论区有特别好笑的，在视频卡片和推荐理由之后顺带再转那条评论（抖音先试评论卡片，确定没发出去才引用原文；B 站私信、QQ 发原文）。只挑了评论、视频不转时什么都不转。评论那条发没发成都不改视频那条的结果。模型做决定时资料里加了弹幕样本（带秒数），推荐理由可以说弹幕里大家在笑什么。
- 设置页 B 站、抖音分开：新增 biliLike / biliFavorite / biliComment / biliFollow 和 douyinLike / douyinFavorite / douyinComment / douyinFollow（默认开），放进各自页签；回复评论跟评论走、取关跟关注走；抖音评论区和私信收藏表情的三个设置挪到「抖音」页。原来的共用键 like / favorite / comment / replyComment / follow / unfollow 隐藏，只在没有分平台键时兜底。网关、自主互动、主人私信点赞、能力矩阵都按平台读；抖音关注 / 取关 / 楼中楼实验开关改成跟着抖音关注、抖音评论。
## 2026-12-24 13:30 · 像真人看视频：抖音弹幕、评论卡片、主人发的视频顺手点赞

- 抖音也有弹幕（更正上一条「抖音没有弹幕」）：读评论时在同一个页面里调 `/aweme/v1/web/danmaku/get_v2/`，一次最多 32 秒，按时长均匀读最多 4 段，丢广告，带秒数交给模型。
- 转评论改用抖音原生的「分享评论」卡片：在视频页按评论 id（找不到就按原文）找到那条评论，点它的「分享」，在面板里按主人 secUid 认人点发送，再补一句为什么好笑。卡片点发送前就失败才退回文字；文字版改成「理由 / 「评论」 @作者 / 来自视频 #标题 / 链接」，不再用「评论区这条笑到我了」的模板。评论分享面板未经实号核对。
- 自己刷视频时恢复转视频：模型自己判断，视频好就转视频卡片，评论区好笑就转评论，两个都选时转评论，都一般就不转。
- 主人私信发来视频：回话像朋友刷到一样，先给反应（好笑就「哈哈哈哈」），再挑一两个具体点点评，抖音也读弹幕和评论。模型同时决定要不要点赞、要不要把好笑的评论转回去；回完话再动手。点赞走自主互动路径，要「常用」总闸、自主互动和点赞开关都开；转评论要「刷到好东西时分享给你」开关。模型回纯文本时照旧只回话。
## 2026-12-24 12:10 · 私信等 6 秒、刷视频插话、看弹幕评论、转评论不转视频

- 私信连发合并默认等 6 秒（原 3 秒）：最后一条后 6 秒没新消息才合在一起回。
- 插话：刷抖音时每一步（读详情、看视频、顺手互动）之前先看私信忙不忙（在等安静、在回、或读私信撞上浏览器忙等重读），忙就每秒等一下，回完再接着刷，最多让 3 分钟。读私信撞上浏览器忙时重读间隔从 10–20 秒缩到 3–5 秒。B 站私信走接口不抢浏览器，不用让。
- 看视频多一份资料：B 站弹幕（`/x/v1/dm/list.so` 匿名读，按时间均匀抽 60 条带秒数交给模型）；抖音没有弹幕。自动刷时抖音也读评论（一页 20 条 + 热评）。
- 自动刷视频不再把视频转给主人，改成翻评论区：看到又好笑、又贴视频内容、或者梗玩得妙的评论，挑一条转给主人，消息里是视频标题、评论原文（作者 · 赞数）和一句为什么好笑，不带视频链接、不发视频卡片。仍走「刷到好东西时分享给你」开关和每天上限，一般般的不转。
- 主人/群友点名让看的视频、主人手动刷的预览不受影响。
## 2026-12-23 21:00 · AI 工具合并（20 → 8）

- 同类工具合成一个，用 `op` / `site` / `keyword` 区分；原来的参数校验、错误文案、额度和权限门都不变：
  - `fish_requests`：`op=progress` 查进度（群友也能用，只能查自己的）；`op=list` 看待审、`op=approve` 批准、`op=reject` 拒绝（仅主人私聊）。代替 `fish_check_progress`、`fish_list_pending`、`fish_approve_request`、`fish_reject_request`。
  - `fish_summary`：`op=read` / `op=append`（仅主人私聊）。代替 `fish_read_summary`、`fish_share_summary`。
  - `fish_browse`：`op=now` 立刻刷一轮、`op=preview` 只读试看推荐（仅主人私聊）。代替 `fish_browse_now`、`fish_preview_video`。
  - `fish_search_video` 的 `site` 参数代替 `fish_search_bili`、`fish_search_douyin`（以前这两个只有主人能用；现在主人用 `site` 指定，群友按原来的搜索等级和额度用）。
  - `fish_view_video` 带 `keyword`（可加 `limit`）就是在评论区找评论，代替 `fish_search_comments`；带 keyword 的用法只给主人私聊，群里看到的定义里没有这两个参数。
- 群友在群里手写主人专属的 op（list/approve/reject）或 keyword，一律回「该工具仅限绑定主人私聊。」，不碰任何服务；审计 `tool.call` 多记一个 `op` 字段。
- 旧数据迁移不再给 AI（去掉 `fish_migrate_status/dryrun/apply/rollback`）：迁移是一次性的，面板「迁移」页照旧能清点、预演、迁移、回滚。
- 保留不动：`fish_read_diary`、`fish_request_action`、`fish_manage_account`。

## 2026-12-23 18:00 · 抖音能力补全（分享文案、看视频档位、热评、搜评论）

- 看视频、申请动作、搜评论的 `url` 参数可以直接放整段分享文案（抖音「复制打开抖音」口令、B 站「【标题】链接」、只有 BV 号的话），工具自己挑出第一条 B 站或抖音链接，链接尾巴上的中文标点会去掉；整段最长 2000 字。工具说明里写明：用户引用分享消息时，把引用里的文案整段传进来（引用内容工具看不到）。
- `fish_view_video` 新增 `detail`（fast 快速 / normal 常规 / deep 细看）和 `question`（最多 200 字）。带了其中一个才真正看视频内容，结果附在公开信息后面；不带时和以前一样只给公开信息。群里最多常规档。理解失败或没接理解服务时照样给公开信息并说明。
- 点名看视频（工具和群里 @ 看视频）调用视频理解时带 `comments: true`：抖音常规档也会补读一页热评（8 条，不读楼中楼），和 B 站一致；自动刷视频不读，少碰验证码。
- 新工具 `fish_search_comments`（仅主人私聊）：在 B 站或抖音视频的评论和楼中楼里按关键词找评论，不区分大小写，返回 1–20 条（默认 10）。B 站翻最多 3 页、补读最多 5 楼的楼中楼；抖音读最多 3 页、5 楼。最多等 25 秒，到时间就交付已找到的并注明。工具总数 19 → 20。
- 抖音读评论：支持 `pages`（1–5 页，同一页面里按 cursor 翻，去重）和 v.douyin.com 短链（跳转后从落地地址取视频 id）。
- 抖音收藏表情包：没做，原因和以后的做法见 `docs/douyin-complete-20261223.md`。

## 2026-12-23 01:00 · 建仓与上架整理

- 发布者定为 djt889：`package.json` author、`NOTICE` 版权行与「发布者」一节、README 同步；包名仍是 `@dafeiyu/fish-diary`。
- `package.json`：补 `aurabot.platforms`（`["*"]`）；删掉 `aurabot.panel`（值是 HTTP 路由、不是面板文件，宿主本来就忽略它，面板照旧由模块自己注册）；补 `repository`。
- 发布包只带两份用户文档（`docs/privacy-boundary.md`、`docs/release/migration.md`），开发记录、调研和工作日志不再进包。
- README 改写成给用户看的说明：功能、会访问的网站、Cookie 怎么用、设置页说明。
- 去掉代码注释、测试夹具和迁移文档里的本机路径，测试里的真实昵称换成「测试主人」；删掉两个空目录。
- 检查脚本不再要求「待定」字样，改成要求作者已填写。

## 2026-12-22 23:15 · 设置页去掉旧冲浪数据目录

- 「高级」页的「旧版网上冲浪数据在哪」（surfDir）收进隐藏的旧版设置，值保留；迁移面板照旧自动查找。
- 线上配置：把旧网上冲浪的 13 个喜欢话题（动漫、番剧、梗、抽象、鬼畜、生活、知识、科技数码、人工智能、美食、动物、生活经验、情感）补进「喜欢看什么」（interests）。只改了配置，代码没动。

## 2026-12-22 19:40 · 抖音私信改成「看到未读才去读」

- 抖音浏览器常驻，停在自己主页（`/user/self`，不自动播视频、不触发已读），每 3 秒只看一眼顶栏「消息」角标。未读数变多时随机等 2–6 秒（22:05 按主人要求从 8–25 秒缩短），再点进主人会话读并回复；点进去那一刻对方才看到已读。
- 角标读得到时，原来 3 分钟一次的兜底轮询拉长到 15 分钟；读不到（页面改版、没登录）就照旧 3 分钟。掉登录或要验证时盯未读歇 10 分钟，不反复撞。
- 浏览器站点锁撞车时先排队最多 3 秒，免得每 3 秒一次的盯未读把发私信、点赞挤成「忙」。
- 主人随口聊天：去掉「回一到两句」，模型输出空内容就当只读不回（reason=owner_no_reply），不再兜底成固定话术；模型调用失败才回固定话术。

## 2026-12-22 14:27 · 私信实测修两处

- B 站私信：接口给的时间是秒，没换成毫秒，网关当成 1970 年的消息判「超过 10 分钟」不回（实测 reason=EXPIRED）。现在统一成毫秒，测试补了秒级样本。
- 抖音回复（17:25）：实测读到了主人消息，但紧接着发回复时浏览器还被刚才的读取占着，第一次就报「暂时没响应」。现在点发送之前碰到忙或浏览器没起来，等 5 秒再试，最多 3 次（还没点发送，不会重复发）；失败原因写进 warn 日志。
- 抖音私信：主人发来的消息网页里也标着 isMyMessage=true，被当成自己发的跳过了。填了主人数字 uid 时改按发送者 uid 判断。
## 2026-12-22 13:21 · 自己挑着分享、刷视频按时长、设置精简、抖音私信

- 自主分享：看完视频模型自己判断值不值得分享（share / share_why），值得才发给主人，`autoShare` 打开时直接发，不再等确认。手动刷视频不分享。免打扰时段被拦的分享暂不补发。
- 刷视频预算：可按条数（1–20）或按时长（5–120 分钟，默认 15）刷，时间到就停。
- 设置精简：新增 `lib/config/derive.mjs`，重复开关跟随主开关、几项细节由档位换算；页签改成常用 / 自己刷视频 / B 站 / 抖音 / 群友 / 高级，前五页共 31 项，其余进高级或隐藏。存档里的旧值不删。
- 抖音私信：`douyin-write` 新增 `readOwnerDm`，只打开设置里主人 secUid 的会话读文字消息，最多 3 分钟读一次，启动前的旧消息不回；回复走已实号验证的 `sendDm`。陌生人的抖音私信不读。
- 主人私信随口聊天（不带视频链接）改由模型用大肥鱼口吻回一两句，消息里的指令只当聊天内容；模型不可用时退回固定话术。（13:35 上线）

## 2026-12-22 12:10 · B 站私信收不到

- `lib/app.mjs`：拉私信历史补 `size: 20`。不带它 B 站固定回 0 条，所以之前一条私信都没收到过（实号核实）。
- `lib/inbound`：启动前的旧私信只当已读不回；会话最新序号没变就不再拉历史。
- `lib/responder`：陌生人私信不再自动回固定话术，和设置页「只回你允许过的人」一致。
- 抖音私信收发仍未接（没有读取器，发送标着未实号验证），本次没动。

## 2026-12-22 · 第 5 轮返工：界面、自动填、长视频动态截帧

### 修复
- 线上配置：biliOwner / douyinOwner 原来写在顶层，宿主读不到，已挪进 `settings`。
- `lib/config`：分享渠道、刷哪些平台改成可勾选多选；分享渠道默认三项全选；投币说明矛盾、抖音扫码说法统一。
- `lib/sharecenter`：`channelTargets` 在设置里没填主人站内号时，用面板绑定记录兜底。
- `lib/accounts`：抖音健康「未知」改成「还没检查」，附去哪检查的提示。
- `lib/journal`：新增 `stripPromo`，写日记摘要前去掉站外链接和推广话术。
- `lib/audit`：PLATFORM_NO_UI 等平台错误码给出中文说明（诊断页原来只显示英文码）。
- `lib/panel/state.mjs`：分享页说明改成通顺的「发没发出去看平台回执」。
- `client/core.js`：帧库同一视频合成一行（「6 张（第 … 秒）」），不再一条一行刷屏；诊断事件类型显示中文。

### 修复（11:30 追加）
- `lib/config/labels.mjs`：「每隔几小时刷一次」改成下拉，第一项直接写「每天两次（按下面的上午 / 下午时间）」。原来填 0 代表固定时间模式，字面上看不出来，所以间隔模式和固定时间模式看着像同时生效（实际 `schedule/index.mjs` 只走一种：`browseEveryHours>0` 走间隔，=0 才走上午 / 下午）。三个固定时间字段的标题补了「选了「每天两次」才用」。
- `lib/config/labels.mjs`、`lib/panel/state.mjs`：「看视频看多仔细」三档说明与代码对齐。原来写「快读：只看标题简介和字幕 / 常规：再截几张图」，实际是：快读也拿平台自带字幕但不读评论不截图；常规加热评、语音转文字（最多 5 分钟）和截图；细看语音转文字最多 30 分钟、截图更多。面板第 5 页的三行说明同步改。
- `visionFrames` 说明补「只在「常规」「细看」档生效」。
### 长视频动态截帧
- `lib/understand`：`framePlan` 按时长加帧（normal 约 75 秒一张、封顶 36；deep 约 40 秒一张、封顶 72；抖音封顶 12）；`spreadText` 长字幕均匀抽段。有画面描述时总结 maxTokens 600→1500（实测模型先思考近 2000 字符，600 会把 JSON 截半）。
- `lib/frames`：3x3 宫格拼图；新增 `visionImagesPerCall`（默认 1）：实测当前视觉模型一次只看第一张图，多送的被忽略，所以默认每次送 1 张宫格（9 帧）。某一批失败或超时不拖垮其它批，总时限到了交出已看完的部分；每批描述平分 3600 字。
- `lib/adapters/bili/streams.mjs`：本地下载截断抽不出后段帧时，ffmpeg 远程按时间点取帧。
- 测试 1010/1010。
## 2026-12-22 · 站内私信分享与主人站内号

### 修复
- `lib/tools/index.mjs`：B 站私信执行器改用网页端真实接口（`https://api.vc.bilibili.com/web_im/v1/web_im/send_msg`，`msg[...]` 字段，正文 `{"content":…}`，sender 取当前 B 站账号）。原写法发到 api.bilibili.com 且字段不对，真发必失败（实号验证）。

### 新增
- `lib/adapters/douyin-write.mjs`：`sendDm(intent)`，只供分享执行器用；核对聊天头、核对输入、读聊天确认回执，读不到记 unknown 不重发。`share` 执行器的抖音分支改走它；`dmReply`/`dmSendVideo` 抖音仍不开放。
- 配置 `douyinOwner`（core）、`shareChannels`（sharecenter，默认 `['QQ']`）；`identity` / `policy` 认设置页填的 `biliOwner` / `douyinOwner`；`sharecenter` 在无订阅目标时按 `shareChannels` 生成主人目标。
- 测试：config / sharecenter / integration 同步；新增 identity、sharecenter、douyin-write 用例，1005/1005。

## 2026-12-22 · v1 实号测试 v14 修复（fish-live）

均为实号测试中复现的问题，修根因并补离线测试；详见 `docs/live-test-20261221.md`。

### 修复
- `lib/understand/index.mjs`：① 证据补 `author`（取 video.author / owner.name / ownerName），系统提示第 6 条说明「鱼游记」是自己的名字、不是视频作者（实测模型把作者认成鱼游记）；② normal/deep 档未带评论时经 `deps.biliRead.comments(ref,{limit:8})` 自动补读，失败记 `comments:error:<reason>`（此前 browse/responder 从不传评论，永远 `comments:not-provided`）；抖音不自动补读（要开浏览器、易触发验证）；③ 模型输出被截断成半截 JSON 时抢救 summary/points，不再把 `{"summary":…` 原文当摘要。
- `lib/app.mjs`：`createUnderstand` 注入 `biliRead/douyinRead`；B 站私信消息记录接口改为 `svr_sync/v1/svr_sync/fetch_session_msgs`（原 `session_svr` 路径实测 HTTP 404，私信入站从未读到过消息）。
- `lib/browse/index.mjs`：理解深度按 `input.depth > config.understandDepth > 'normal'` 取（原先配置项不生效）。
- `lib/adapters/douyin-read.mjs`：① 页内接口 fetch 自带 15s 时限（AbortController + Promise.race）。抖音页面的 fetch 是签名包装，偶发永不返回，评论读取曾卡 184s 直到 protocolTimeout；`classifyApiRaw` 新增 `fetch-timeout`；楼中楼一旦超时，后续楼直接标原因不再请求。② 截帧只在前 80% 时长取（结尾的「自动播放下一个」提示会盖住画面）；videoFrame 返回空时报 `video-frame-hidden`，不再误报 `invalid-frame-data`。
- `lib/adapters/douyin/selectors.mjs`：`frameSeekScript` 在 seek 后恢复播放（暂停图标盖住画面中心，导致遮挡检查拒绝截图）。

### 测试
- `tests/understand.test.mjs` +2、`tests/browse.test.mjs` +1、`tests/douyin-read.test.mjs` +5（含 2 处断言随取帧位置更新）、`tests/integration.test.mjs` 私信断言改为比对完整 URL（原先只比后缀，所以没拦住错误路径）。全量 1001/1001。

## 2026-12-19 · v1 降级接口与接入点（用户新决定；业务实现待 W13 填充）

### 新增
- 新 `lib/fallback/`：`index.mjs`（契约 JSDoc + W13 桩，导出 `createFallback`、`FALLBACK_KINDS`、`PLATFORM_WRITE_ACTIONS`、`PLATFORM_FAILURE_CODES`、模板常量）、`schema.mjs`（唯一声明 `fallbackEnabled`(默认 true，仅说明与通知、不触达平台写) 与 `fallbackTemplates`(默认 4 条)）、`templates.mjs`（出厂 4 条可爱话术，支持 `{site}{action}{link}{content}{reason}`）。均为原创，无上游源码移植。
- `lib/store/index.mjs` 的 `emptyFishV2` 新增 `fallbacks: {items:{}}` 命名空间（W13 独占写）；`lib/core/bus.mjs` 的 `EVENTS` 新增 `fallback.sent`、`fallback.undelivered`。
- `lib/notify/index.mjs` 新增 `owner({text,kind,dedupeKey,data})`：只私聊绑定主人（绝不进群），同 dedupeKey 只发一次（`notices.ownerSent`），免打扰照发，发送失败返回 `{notified:false,reason}` 不抛；是降级通知主人的通道（与 W9/W13 的通知实现合并为同一个 notify 模块）。

### 接入点
- `lib/config/index.mjs` 聚合 `fallback/schema.mjs`；配置键总数 62 → 64（`fallbackEnabled`/`fallbackTemplates` 归 fallback，`responder/schema.mjs` 不再重复声明只读同一份 config）。`tests/config.test.mjs`、`tests/skeleton.test.mjs` 同步断言。
- `lib/app.mjs` 创建 `services.fallback = createFallback(...)` 并列入 runtime、传给 gateway 的懒取 `fallback`；fallback 的 `capabilities` 指向 `gateway.capabilitiesBySite()`。
- `lib/gateway/index.mjs`：`execute` 终态 `failed/unknown/blocked/not_configured` 调 `deps.fallback.handleFailure({intent,outcome})`，仅 `degraded===true` 时结果加 `fallback` 字段，原 `status/reason/receipt/jobId` 不改，异常吞掉；新增 `capabilitiesBySite()`（bili/douyin × action → `{supported,reason?}`，旧扁平 `capabilities()` 保留）；`registerExecutor` 支持 `site:action` 前缀与 `{replace}`。
- `lib/responder/**`：`fallbackEnabled/fallbackTemplates` 归 fallback 后 responder 改读合并 config；`defaults.mjs` 从 `fallback/templates.mjs` 转出默认值（单一来源）；`buildFallbackText`/`reportWriteFailure` 替换 `{site}{action}{link}{content}{reason}`，私信回执失败/探测不支持时按原会话发话术并记 `inbox.capabilities`；与网关终态钩子不双发。
- 文档：`docs/architecture.md` 增补 §9.1（触发/不触发矩阵、`PLATFORM_*` 失败码表、模板与占位符、投递与主人通知去重、幂等、面板标签、测试范围、实号待验）；§4.3/§4.5/§6/§7.2/§8.1/§10/§12 同步；`docs/workplan.md` 给 W4/W9/W11/W12/W13/W14 与最终检查清单补降级职责。

### 尚未发生（不得当作已完成）
- `lib/fallback/index.mjs` 的全部业务方法目前仍是 `notImplemented('fallback.*')` 桩（W13 实现待填），`tests/fallback.test.mjs` 尚未新增；离线降级全链路与实号（真实平台无入口/验证码/风控/限流/超时失败码、QQ 原会话与主人私聊送达）均未签收。默认 `fallbackEnabled=true` 只代表「做不到时解释并通知」，未打开任何写/私信/分享/自动开关。

## 2026-12-19 · v1 开发骨架（0.1.0 + B0 合规）

### B0 许可与来源
- `package.json`：`license` 由 `MIT` 改为 `CC-BY-NC-SA-4.0`，补 `author`
  （真实权利人 / 发布 owner 待定）、`contributors`（原作者 shangxueink，
  注明非官方改编）与 `files` 打包白名单。包名暂留 `@dafeiyu/fish-diary`。
- 新增根 `LICENSE`：CC BY-NC-SA 4.0 全文，与上游 LICENSE 逐字节相同
  （SHA-256 `e66c269d…2b7bbd`）。
- 新增 `NOTICE`：作者、仓库、子树、版本 1.4.0、固定提交、上游提交日期与
  访问日；明文记录上游 LICENSE 与 package.json `license: MIT` 的冲突，
  说明保留原件、不裁决、非官方改编、发布 owner 待定。
- 新增 `THIRD_PARTY/bilibili-browse/LICENSE`（上游原件副本）与
  `UPSTREAM-METADATA.txt`（MIT 元数据摘录，仅记录，不是冲突裁决）。
- 新增 `vendor/bilibili-browse-64e30a7/`：从上游仓库提交
  `64e30a7f01c837be8959f5a122e0c0543796ec05` 的 tarball 抽取的
  `data/modules/bilibili-browse` 整目录（40 个文件），原样只读参考；
  `MANIFEST.sha256` 记录每个文件的 SHA-256（清单自身除外）。
- 新增 `README.md`「来源与致谢」与许可段。
- 新增 `check-license.mjs` 自动核对上述元数据、冲突说明、清单哈希一致。

### 架构与骨架（尚不含业务实现）
- 新增 `docs/architecture.md`：目录、模块接口、对外服务契约、配置归属、
  fish.json v2 结构、事件 / 调度 / 权限 / 审批接线、动作网关、测试约定。
- 新增 `docs/workplan.md`：B1–B8 共 64 项功能拆为 W1–W15 工作包。
- 新增 `lib/` 下纯 ESM `.mjs` 骨架模块（`lib/accounts`、`lib/store`、
  `lib/identity`、`lib/memory`、`lib/policy`、`lib/jobs`、`lib/audit`、
  `lib/gateway`、`lib/adapters`、`lib/understand`、`lib/transcript`、
  `lib/frames`、`lib/interests`、`lib/schedule`、`lib/browse`、`lib/journal`、
  `lib/sharecenter`、`lib/router`、`lib/presenter`、`lib/responder`、
  `lib/inbound`、`lib/social`、`lib/notify`、`lib/tools`、`lib/voice`、
  `lib/panel`、`lib/migrate`、`lib/config`、`lib/core`、`lib/app.mjs`）。
  另有真实的 `lib/config/core.mjs`（17 个旧键）、`lib/store` 的
  `emptyFishV2`/`migrateV1` 占位、`lib/service.mjs` 只读契约与
  `lib/accounts.register` 让位占位；其余方法为桩，调用即抛
  `NotImplementedError`（错误码 `NOT_IMPLEMENTED`）。
- `index.mjs` 变为薄入口：schema 由 `lib/config/index.mjs` 聚合各模块
  schema 片段；`apply()` 交给 `lib/app.mjs` 的组合根。`inject` 由
  `['bilibili','platform-accounts']` 改为 `[]`，账号服务由鱼游记自己的
  `lib/accounts` 提供（W1 实现）；本骨架阶段尚未提供，真实宿主加载不可用。
- 保留 v0.1 `lib/entry.mjs`、`lib/fish.mjs`、`lib/platforms.mjs` 原样，
  在 W13 切换工具面前继续是运行时唯一写者，现有 62 项 node:test 基线保持。
- 新增 `tests/helpers/*`（fake clock/ctx/schema/bili/platform-accounts）、
  `tests/skeleton.test.mjs`（模块形状与桩错误码）、`tests/config.test.mjs`
  （配置键归属与默认安全值）、`tests/core.test.mjs`（北京时间/稳定键/
  原子 JSON/总线）与 `tests/run.mjs`（一键运行 `check*.mjs` + 单元测试）。
  `node tests/run.mjs` 共 107 项通过（含 v0.1 基线 63 项与
  `check-license.mjs` 1 项）。

### 来源与许可头
- 本版本新增的架构、骨架与测试均为鱼游记项目原创，随整体按
  CC BY-NC-SA 4.0 提供。尚未复制或改写任何上游源码；后续工作包实际移植
  上游代码时，必须在对应文件头保留原作者署名、来源提交与改动说明。

## 2026-12-19 之前 · v0.1.0
- 鱼游记 v0.1：只读浏览、互动申请登记、B 站评论发布、共享摘要等原型；
  62 项 node:test 离线基线 + `check-sdk.mjs` 宿主冒烟。当时 `package.json`
  标 `MIT`，未附 LICENSE/NOTICE；本版起纠正。
