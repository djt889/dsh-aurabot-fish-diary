# 鱼游记 · 从旧版本/「网上冲浪」迁移（W15 / E10）

本文写清楚两件事：

1. 旧的 `fish.json`（v0.1，无 `version` 或 `version: 1`）升级到 v2（`migrateFishV1`）；
2. 从「网上冲浪」旧独立插件（`bilibili-browse`）的数据目录里，把**账号旧的浏览日记/历史、旧帧、抖音浏览器资料**接进鱼游记（`dryRunSurf` / `applySurf` / `rollback`）。

对应代码：`lib/migrate/index.mjs`；测试：`tests/migrate.test.mjs`。迁移全程离线、不联网、不登录、不发任何消息。

> 一句话顺序：**先停旧插件 → 只读清点（dry-run）→ 主人核对 → 显式确认后再搬（先完整备份）→ 要退就回滚**。旧数据目录永不被删除。

---

## 1. 先停旧插件（必做）

「网上冲浪」和鱼游记都会接管 B 站/抖音的账号服务与浏览器资料，**不能同时启用、更不能同时写 `fish.json`**：

1. 停用并卸载旧的「网上冲浪」（`bilibili-browse`）以及任何旧的独立 B 站插件；至少确保它不再启动、不再接管账号服务；
2. 确认宿主里 B 站 / `platform-accounts` 的服务现在只由鱼游记提供（鱼游记 `inject` 为空，自提供 `bilibili` / `platform-accounts` / `fish`）；
3. 再启用鱼游记，并在宿主里确认旧插件没有残留进程或面板在写同一个 `fish.json`；
4. 只在停用旧插件之后，才执行本迁移。迁移过程中旧插件若被宿主重新拉起，必须立即停手（本模块不提供跨进程锁）。

说明：旧独立插件的残留目录**不需要**、也**不应该**先删掉；下面的步骤只读它、并把它完整备份进鱼游记数据目录。

---

## 2. 数据在哪、映射到哪

旧数据目录 `surfDir` 由 `lib/app.mjs` 传给 `createMigrate`（当前是 `dataDir/../plugins-data/aurabot/v2/data/modules/shangxueink/bilibili-browse`）；本模块只接受调用方给它的目录，不去搜别处。

鱼游记数据目录 `dataDir`（宿主通过 `ctx.dataDir()` 给出），`fish.json` 在 `dataDir/fish.json`。

| 旧数据（`surfDir` 内） | 新位置 / 处理 | 说明 |
| --- | --- | --- |
| `fish.json`（旧版，在 `dataDir`） | `dataDir/fish.json` v2 + 备份 `dataDir/backups/fish-v1-<at>.json` | `migrateFishV1`；未知顶层键、旧 `accounts`、类型不符的旧值进 `meta.legacy` 留证，不丢；`migrations.v1 = {at, backup, fromVersion}` |
| `account-<sha256(JSON.stringify([platform,selfId]))>.json` | 清点出账号、历史、投递、待决计数；`history[]` 逐条导入 W10 日记 | 账号作用域 `legacy-surf:<旧 account key>`（旧数据只有机器人 key、没有 B 站 uid）。旧条目映射：`bvid`（或 url 里的 `BV…`）→ `videoId`；`part` 正整数否则 1 → `url = https://www.bilibili.com/video/<bvid>[?p=n]`、`key = bili:<bvid>[#p<n>]`；`title`≤200、`author`≤100、`summary` 取 `thought ?? visual ?? desc`（≤1000 字符）；`at` 有效正数否则迁移时刻；`trigger='auto'`、`publicOnly=false`（保守，旧数据没有公开证据）。坏 bvid 记 `skipped`，`record` 抛错记 `failed`，不中断其余条目 |
| `legacy/journal.json` | 只计数归档，不导入 | 清点结果 `legacy = {history, deliveries}` 与 `journal.legacy` |
| `deliveries[]` / `pending[]`（账号文件内） | 只计数归档 | 报告 `deliveries = {found, imported: 0, note}`、`counts.deliveries/pending`；旧分享回执不写 W10 分享账本、不重发 |
| `frames-<key>/*.jpg`、`*.jpg.json` | `dataDir/frames/surf-legacy/<key>/…` 原文件名原样复制 | W7 帧库根现在是 `dataDir/frames`；`surf-legacy/` 为只读归档目录，W7 索引暂不收录它（见未验证项） |
| `legacy/<32hex>.jpg`、`.jpg.json` | `dataDir/frames/surf-legacy/legacy/…` | 同上 |
| `profiles/<站点>/…`（浏览器资料，含登录态） | `<profileRoot>/<站点>/…`，`profileRoot = 传入的 opt.profileRoot ?? join(dataDir, 'browser')` | 原样目录整棵复制（不解析内容、不改写、不进 `fish.json`）。**默认只搬「抖音」**（`DEFAULT_PROFILE_SITES`）；`sites: ['抖音','小红书',…]` 可扩充；未选站点不搬。W1 侧规则一致：`join(profileRoot\|\|join(dataDir,'browser'), 站点中文名)` |

> 为什么默认没有「B站」：实机旧数据目录 `<AuraBot 数据目录>\v2\data\plugins\@aurabot-plugin\bilibili-browse\profiles\` 下只有 `抖音\`（1517 个文件、115 个子目录，共 1632 项）和 `小红书\`（392 个文件、121 个子目录，共 513 项），没有 `B站\`；B 站登录由 `ctx.createPlatformAccountBackend()` 管理，不存在可搬的旧浏览器资料。证据见 `docs/worklog/fix4-fallback.md` §#19。
| `settings.json` 或 `config.json`（可选，旧插件设置本无固定文件） | 只在 `migrations.surf.report.settings` 里报告 | 白名单键：`robotKey/accountUid/douyinUid/subscriptions/keywords/perRun/minViews/minDuration/maxAgeDays/vision/visionFrames/shotLibrary/shareLimit/autoContext/shareHistory/autoShare/autoBrowse`；`subscriptions` 只保留受支持的平台名 `['B站','抖音','小红书','小黑盒','红果短剧']` 并按此顺序排列；缺省默认 `['B站']`。**只报告，绝不自动写入或打开任何鱼游记开关**（不写 W8 `interests`/`schedule`，不动 `config`） |
| `migration.json` | 报告在 `migrations.surf.report.migration`（`{migrated, hasInterests, keywords}`） | 旧兴趣关键词只报告，不导入 W8 |

搬完后 `fish.json` 内新增的只有：W10 日记行 + `history` 分桶副本 + `migrations.surf` 报告（和/或 `migrations.v1`）。任何 cookie、token、浏览器资料内容与文件名都不会写进 `fish.json`、报告或日志。

---

## 3. 第一步：只读清点（dry-run）

```js
// runtime.migrate 来自 lib/app.mjs：createMigrate({ store, clock, dataDir, surfDir })
const scan = await runtime.migrate.dryRunSurf()
```

`dryRunSurf()` 全程**只读**，不创建目录、不写任何文件，返回：

- `exists`：旧目录是否存在（不存在也安全返回空清点 + 中文 `notes`）
- `accounts[]`：每个 `account-*.json` 的 `key`、`platform`、`selfId`、`history`、`deliveries`、`pending`、`migrated`、`day`、`lastRun`、`corrupt`；`account-<sha256>.json` 文件名 |
- `journal`：`{present, accounts, history, deliveries, pending, legacy}` 合计
- `frames`（图片总数）、`frameDirs[]`（`{key, images, meta, bytes}`）、`legacy`（`{history, deliveries}`）
- `profiles[]`：`{site, files, bytes, defaultCopy}`（只列目录/文件数量与字节数，**不读文件内容、不列文件名**）
- `settings`：`{present, keys, values, subscriptions, defaultSubscriptions, note}`
- `migration`：`migration.json` 摘要或 `null`
- `notes[]`：中文提示（损坏的 account JSON 会记 `corrupt: true` 并提示，不抛错）

清点结果就是给主人看的「将搬什么、有多少」凭据；请把它保存或截图，与 `applySurf` 报告核对。

旧目录不存在、文件损坏都不应让面板报错：清点会把它们记在返回值与 `notes` 里。

---

## 4. 第二步：主人确认后显式搬（apply）

`applySurf` **从不自动运行**（启动、面板、定时都不调用它）。必须由主人明确同意后，以代码显式传入 `confirm: true`：

```js
const res = await runtime.migrate.applySurf({ confirm: true })
// 可选：{ confirm: true, profileroot… 见下 }
// { confirm: true, profileRoot: '自定义浏览器资料根', sites: ['抖音', '小红书'] }
```

安全门（任一不满足就**什么都不写**并返回 `{applied: false, reason}`）：

| 情形 | 返回的 `reason` |
| --- | --- |
| 未显式 `confirm: true`（`{}`、`false`、`'yes'`、`1` 都算未确认） | `confirm-required` |
| `surfDir` 为空或不存在 | `no-surf-dir` |
| `dataDir` 为空（无 store 且无 dataDir） | `no-data-dir` |
| 上次已成功搬过（`migrations.surf.status === 'applied'`，幂等） | `already-applied`（带上一次的 `report.counts` 与 `backup`） |
| 旧目录里没有任何账号/帧/资料/设置可搬 | `nothing-to-migrate` |
| 目标目录会落在旧数据目录里面（自相写） | `target-inside-surf-dir` |

确认后按以下顺序执行（任一步失败都**自动撤销**本条已做的改动并抛 `FishError(INTERNAL)`）：

1. **完整备份旧目录**：整棵 `surfDir` 逐字节复制到 `dataDir/backups/surf-<at>/payload/`，再回读逐文件比较 `manifest`（`{path, bytes, sha256}` 排序）一致后写 `backups/surf-<at>/manifest.json`；不一致就清掉半成品、抛 `surf-backup-failed` / `surf-backup-mismatch`，旧目录与 `fish.json` 均未被改动。（同一毫秒重复会得到 `surf-<at>-2` 等名字，不覆盖旧备份。）
2. **快照已有目标**：`dataDir/browser/<站点>`（或自定义根下）与 `dataDir/frames/surf-legacy` 若已存在，先整棵存到 `backups/surf-<at>/target-before/<profile-hex 或 frames-surf-legacy>/`，并记 `replaced: true`；不存在记 `replaced: false`。
3. **复制浏览器资料**：默认只搬 `profiles/抖音/`；`profileRoot = resolve(opts.profileRoot || join(dataDir, 'browser'))`；先删目标再整棵原样复制。旧 `profiles/小红书/` 等不搬。
4. **复制旧帧**：`frames-<key>/` 各目录与 `legacy/` 下 `<32位十六进制>.jpg(.json)` 复制到 `dataDir/frames/surf-legacy/`（同名 `<key>` 子目录与 `legacy/`）。
5. **导入旧历史**：有 store 时用真实 W10 `createJournal({store, clock})`，逐账号逐条 `record()`（`robotKey=accountId='legacy-surf:<旧 account key>'`）；`createdDiaryIds` 记下所有新建行 id 以便回滚；无 store 时只归档并加一条 note「未配置存储，旧历史仅完整归档，未导入日记」。
6. **写报告**：`fish.json` 的 `migrations.surf = report`（状态 `applied`，含 `at/backup/surfDir/profileRoot/sites/counts/accounts/profiles/frames/history/deliveries/settings/migration/createdDiaryIds/notes`）。报告里 `accounts[].key` 只留前 12 位（去标识细节）。

返回 `{applied: true, at, backup, report}`（`backup` 是目录名 `surf-<at>`）。幂等：再调一次只会得到 `already-applied`，不会新增备份、不会重复导入。

`report.counts` 字段：`accounts`、`historyFound`、`historyImported`、`historySkipped`、`historyFailed`、`deliveries`、`pending`、`framesFound`、`framesCopied`、`profilesFound`、`profilesCopied`、`profileFiles`；`report.profiles[] = {site, files, bytes, copied, dst, replaced}`（**不含** `Cookies` 等文件名）；`report.frames = {images, meta, dst, copied}`；`report.history = {found, imported, skipped, failed, scopes:[{robotKey, accountId, imported, ...}]}`。

**旧数据目录全程只读不改；本模块永不删除 `surfDir` 或其中任何文件。**

---

## 5. 回滚步骤

`runtime.migrate.rollback(target = 'auto')`：

| 调用 | 作用 |
| --- | --- |
| `rollback('surf')` | 撤掉最近一次 `applied` 的旧插件迁移：新建目标删除，被覆盖目标从 `backups/surf-<at>/target-before/` 拷回，删除 `createdDiaryIds` 对应的日记行与 `history` 分桶镜像并清空桶，`migrations.surf` 置 `{status:'rolled-back', rolledBackAt, removedDiaryRows, backup, counts, note}`；旧数据目录与备份保留。返回 `{restored: true, target: 'surf', backup, removedDiaryRows, at}` |
| `rollback('fish')` | 撤掉最近一次 fish v0.1→v2：先把当前 v2 另存为 `backups/fish-v2-before-rollback-<at>.json` 安全副本，再把 `migrations.v1.backup`（或当前是 v2 但无记录时的最新 `fish-v1-*.json`）逐字节写回 `fish.json`（原子写 + 回读比对）。返回 `{restored: true, target: 'fish', backup, safety}`；当前若已是旧版 v1 则返回 `{restored: false, target: 'fish', reason: 'no-backup'}`（no-op） |
| `rollback('auto')` | 若 `migrations.surf.status === 'applied'` 先撤 `surf`；否则若 fish 是 v2 且有 v1 备份就撤 `fish`；再没有返回 `{restored: false, target: 'auto', reason: 'nothing-to-rollback'}` |

人工回滚步骤（推荐顺序）：

1. 停用鱼游记（至少先停所有面板/工具入口的写入），避免边撤边写；
2. 先读一遍 `fish.json` 的 `migrations.surf` 与 `migrations.v1`，确认 `backup` 目录存在且 `backups/surf-<at>/manifest.json` 完整；
3. `await runtime.migrate.rollback('surf')` → 检查 `browser/抖音` 消失或已还原旧内容、`frames/surf-legacy` 消失或还原、日记里 `legacy-surf:*` 的旧导入行消失；
4. 需要连 `fish.json` 一起退回旧版时：`await runtime.migrate.rollback('fish')`；
5. **重启鱼游记或重新加载 store**：`rollback('fish')` 直接写文件，而 W2 `openStore` 在内存里有快照缓存；不重启的话后续写入可能把 v2 快照写回。`rollback('surf')` 走 `store.transact`，在进程内即生效，但同样建议复查后重启一次；
6. 手动核验：旧数据目录原样还在（与备份 `payload` 可逐字节比），`fish.json` 不含 `FAKE-COOKIE` 类凭据，回滚后旧插件即可按原样再启用（先停鱼游记）。

若 `backups/surf-<at>/` 被人工清掉了：`rollbackSurf` 仍会删除新建目标（`target-before` 不存在就当新建处理），被覆盖目标无法还原，所以**不要手动删除 `backups/`**。`rollback` 只是「恢复最后一次已应用的迁移」；重复调用在已经回滚的状态下是 no-op（`restored: false` 带 reason）。回滚后可以再次 `applySurf({confirm: true})`（会得到新的备份目录名并重新导入）。

失败自动撤销（`applySurf` 抛错时）：删除已导入的 `createdDiaryIds` 日记行与桶镜像、按 `target-before` 还原/删除文件目标；`backups/surf-<at>/` 保留供人工取证恢复；原始错误若已是 `FishError` 原样抛出，否则包成 `FishError(INTERNAL, details.reason='apply-failed')`。

---

## 6. fish.json v0.1 → v2（`migrateFishV1`）

- `await runtime.migrate.migrateFishV1({ dryRun: true })`：只读，不建 `backups/`、不改文件；返回 `{migrated:false, dryRun:true, wouldMigrate:true, fromVersion, toVersion:2, at, counts}` 或 `{migrated:false, reason:'no-file'|'empty'|'already-v2', version?}`。
- `await runtime.migrate.migrateFishV1()`：`fish.json` 不存在→`no-file`；空/纯空白→`empty`；损坏 JSON→抛 `FishError(INTERNAL, details.reason='corrupt-json')` 且原文件保留；`version === 2`→`already-v2`（不备份不写）；其他版本→抛 `unsupported-version`。
- 正常 v1（无 `version` 或 `version: 1`）：调 W2 `migrateV1(raw, clock)` 纯函数生成 v2，先用 `validateV2` 校验（`version=2`、`diary` 为数组、`history/jobs/inbox/scores/seen` 为对象、旧 `history/inbox/diary/scores/seen` 值深度相等、旧 `jobs` 的行只要合法对象就还在、类型不符的旧值与未知旧顶层键必须留在 `meta.legacy` 且深等）——校验不过就**不写盘**、不建备份、抛带 `details.reason` 的 `INTERNAL`；
- 通过后：备份原件到 `dataDir/backups/fish-v1-<at>.json`（用 `wx` 独占创建、`0600`、回读逐字节比对；同毫秒重名 `-2`、`-3`…），再在 `fish.json` 同目录写临时文件（`wx`、回读比对）→ `rename` 原子替换 → 再读回复核，失败则写回原字节并抛错；
- 新文件 `migrations.v1 = {at, backup, fromVersion}`，`meta.updatedAt = at`；返回 `{migrated:true, fromVersion, toVersion:2, at, backup, backupPath, counts}`；
- 幂等：已经是 v2 再调就是 `already-v2`，不产生新备份。
- 备份名规则与 W2 `openStore.load()` 自动迁移一致（`fish-v1-<at>.json`）：如果 W2 先自动迁了，这里只是 no-op；如果这里先迁了，W2 读到的是 v2。

> 注：`app.mjs` 的 `createMigrate` 只传 `{store, clock, dataDir, surfDir}`；测试可用可选 `migrateV1` 依赖注入坏结果来验证「校验不过不写盘」。

---

## 7. 安全与边界

- **不删除旧数据**：`surfDir` 永不被删除或修改；`rollback` 删除/替换的只是鱼游记 `dataDir` 内的目标（`browser/<站点>`、`frames/surf-legacy`）；`backups/` 不自动清理（由主人手动管理）。
- **凭据不进日志/`fish.json`**：扫描 `profiles` 只取文件名/大小，不读内容；备份是原样字节流；报告与返回值不含 cookie 内容也不含浏览器资料文件名；写进 `fish.json` 的 `migrations.surf` 只含站点名、文件数、字节数。
- **不自动打开开关**：旧 `autoShare:true`、订阅、关键词、`vision` 等只在报告中列出；本包不新增任何配置键，也不写 W8 `interests`/`schedule` 或 W4 `jobs`。
- **保守的历史导入**：`publicOnly:false`、`trigger:'auto'`；不导入旧投递/回执、不重发；旧条目坏 bvid 跳过并计数。
- **单写者**：`fish.json` 只由 W2 store 写（回退时用原子文件写）；迁移必须先停旧插件（见第 1 节）。
- **不联网**：不给 `applySurf` 传 `profileRoot`/`sites` 之外的东西；不登录、不启动浏览器、不读真实数据目录（测试都在临时目录里）。

---

## 8. 未验证项（实号/实机待验，离线测试覆盖不到）

| 项 | 现状 | 需要谁验 |
| --- | --- | --- |
| 真实本机「网上冲浪」数据目录 | 只做过离线 fixture 的 `dryRunSurf`；未对真实目录执行（不读真实数据目录约束） | 主人/发布前在本机只读跑一次 `dryRunSurf`，核对计数后再决定 `applySurf({confirm:true})`；`applySurf` 前必须主人确认 |
| 旧插件真实数据形状变体 | 兼容 `account-<sha256>.json`、`frames-<key>`、`legacy/`、`profiles/`、`settings.json`/`config.json`、`migration.json`；若实机有别的文件（如 `image/`、自定义缓存），不在映射内只进备份 | 清点时核对 `notes` 与备份 manifest |
| 浏览器资料真实路径与锁 | 默认 `join(dataDir,'browser')`，W1 约定 `join(profileRoot\|\|join(dataDir,'browser'), 站点中文名)` 并计划导出 `profileDirFor(site)`；W1 目前仍是桩，未联调 | W1 + 主人实机验证；若 W1 目录规则改变，用 `applySurf({profileRoot})` 或改默认（同步测试） |
| 抖音「Cookies」实际文件名/大小写 | 测试用占位名 `Cookies` 验证整目录原样复制；真实 Chrome 资料目录可能含锁文件/大缓存，复制时旧插件必须已停用 | 主人实机确认；大目录复制耗时未测 |
| W7 帧库索引 | 旧帧只归档到 `dataDir/frames/surf-legacy/`，不写 `fish.json.frames.items`，W7 `list/get` 暂看不到它们 | 需 W7 后续提供归档导入器（或按 key 索引） |
| W8 关键词/兴趣、W10 分享账本 | 旧关键词/订阅只报告不导入；旧 deliveries 只归档计数 | 若主人要迁移，由 W8/W10 后续决定；当前不做 |
| 旧历史账号作用域 | `legacy-surf:<旧 account key>`，没有旧→新 B 站 uid 映射；W10 列表需带该 accountId 才看得到 | W10/W14 已在 `legacy-surf:` 上显示「旧网上冲浪记录」（lead 已通知）；主人验收时确认 |
| W1/W2 先后触发 | W2 `openStore.load()` 自身也会把 v1 自动迁移并备份；W15 的 `migrateFishV1` 与之幂等，但真实启动顺序未在宿主里实跑 | 集成时由 lead 在宿主里验一次（应无重复备份、结果一致） |
| 全量测试 | 我的 18 项全绿；`node tests/run.mjs` 全量仍受其他进行中的 WP 影响（不属 W15） | lead 发布前跑全绿 |
| 版本号/README/CHANGES 整合 | 未改 `package.json`/`CHANGES.md`/`README.md`/`index.mjs`；当前三者版本一致为 0.1.0 | lead 发布窗口批准后更新合并 |
| `client/` 目录 | 当前工作树没有 `client/`（W14 待建）；打包跳 missing、`check-release` 记 warning | lead 发布整合时处理 |
| `THIRD_PARTY` MANIFEST | 实际只有 `LICENSE` 与 `UPSTREAM-METADATA.txt`，没有 `MANIFEST.sha256`；校验按现状：LICENSE 与根逐字节一致、元数据固定上游提交 | lead 发布整合时处理 |
