/**
 * 配置片段聚合：每个键只有一个归属模块；所有写/私信/分享/自动浏览开关默认关。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildConfig, configOwners, CONFIG_FRAGMENTS } from '../lib/config/index.mjs'
import { createFakeSchema } from './helpers/fake-schema.mjs'

test('配置 schema：键唯一、默认值安全', () => {
  const Schema = createFakeSchema()
  const owners = configOwners(Schema)
  const config = buildConfig(Schema)
  assert.equal(config.kind, 'intersect')
  assert.equal(Object.keys(config.fields).length, Object.keys(config.defaults).length)
  assert.equal(Object.keys(owners).length, Object.keys(config.defaults).length)
  assert.deepEqual(Object.keys(owners).sort(), Object.keys(config.defaults).sort())

  // v0.1 既有 18 个键
  for (const key of ['platform', 'instance', 'self', 'owner', 'groups', 'bili', 'biliOwner', 'douyin', 'write', 'daily', 'requests', 'reply', 'topics', 'auto', 'share', 'shareGroup', 'shareChannel']) {
    assert.ok(Object.hasOwn(owners, key), `缺少既有配置键：${key}`)
  }
  // 2026-12-23 主人：点赞、投币这类互动默认开，只看开关；取关、弹幕和其它自动触发的开关仍默认关
  // 2026-12-24：B 站、抖音的点赞 / 收藏 / 评论 / 关注分开设，同样默认开
  const OWNER_ON = ['write', 'comment', 'replyComment', 'follow', 'like', 'favorite', 'coin', 'autoAct', 'biliLike', 'biliFavorite', 'biliComment', 'biliFollow', 'douyinLike', 'douyinFavorite', 'douyinComment', 'douyinFollow']
  for (const key of OWNER_ON) assert.equal(config.defaults[key], true, `${key} 默认必须开`)
  for (const key of ['reply', 'auto', 'share', 'douyin', 'browserEnabled', 'unfollow', 'danmaku', 'dmAutoReply', 'dmAutoSendVideo', 'dmAutoCollectSticker', 'autoCollectSticker', 'autoShare', 'autoBrowse', 'vision', 'coinEnabled', 'danmakuEnabled', 'douyinWriteExperimentalFollow', 'douyinWriteExperimentalUnfollow', 'douyinWriteExperimentalReply']) {
    assert.equal(config.defaults[key], false, `${key} 默认必须为 false`)
  }
  // 兜底：任何默认开启的布尔键都必须在显式白名单里（只允许安全提醒/降级说明/主人确认，不是业务写开关）
  // biliShareQQ / douyinShareQQ 只决定分享要不要同时发到主人自己的 QQ
  // dmListen 已不是开关（一直挂着听），旧存档值不生效
  const SAFE_DEFAULT_ON = ['requireOwnerConfirm', 'notifyOwnerOnBlock', 'fallbackEnabled', 'biliShareQQ', 'douyinShareQQ', 'dmListen', 'douyinGroupChat', ...OWNER_ON]
  // 2026-12-28 主人：点赞评论不要 QQ 发；旧键线上存成 true，换新键默认关
  assert.equal(config.defaults.autoActReportQQ, false)
  assert.equal(config.defaults.autoActReport, false)
  assert.equal(config.defaults.douyinGroupChat, true)
  assert.equal(config.defaults.douyinGroupChimeIn, 0)
  for (const [key, value] of Object.entries(config.defaults)) {
    if (value === true) assert.ok(SAFE_DEFAULT_ON.includes(key), `${key} 默认开启但不在安全白名单里`)
  }
  assert.equal(config.defaults.douyinMaxCommentLength, 1000, '抖音评论长度上限默认 1000（数值键，不是开关）')
  assert.equal(config.defaults.coins, 1)
  assert.equal(config.defaults.requireOwnerConfirm, true)
  assert.equal(config.defaults.notifyOwnerOnBlock, true, '仅安全提醒默认开，不是业务写开关')
  assert.equal(config.defaults.approvalTtlSeconds, 600)
  assert.equal(config.defaults.windowMorning, '11:15')
  assert.equal(config.defaults.windowEvening, '16:45')
  assert.equal(config.defaults.quietStart, '23:00')
  assert.equal(config.defaults.quietEnd, '08:00')
  assert.equal(config.defaults.understandDepth, 'normal')
  assert.deepEqual(config.defaults.subscriptions, ['B站', '抖音'])
  assert.equal(config.defaults.groupQueryRank, 1)
  // 旧数据迁移：留空自动找网上冲浪数据目录，不猜、不写死路径。
  assert.equal(config.defaults.surfDir, '')
  // 降级：用户明确要求默认开（只是说明与通知，不触达平台写）；模板多条且占位符齐全。
  // 这两个键只在 fallback/schema.mjs 声明一次；responder（W9）只读取同一组键，不再占键。
  assert.equal(config.defaults.fallbackEnabled, true, '降级说明默认开启（用户决定）')
  assert.ok(Array.isArray(config.defaults.fallbackTemplates) && config.defaults.fallbackTemplates.length >= 4)
  for (const holder of ['{site}', '{action}', '{link}', '{content}']) {
    assert.ok(config.defaults.fallbackTemplates.every((tpl) => tpl.includes(holder)), `每条默认模板都应含 ${holder}`)
  }
  assert.ok(config.defaults.fallbackTemplates.some((tpl) => tpl.includes('{reason}')), '至少部分默认模板带 {reason}')
  assert.equal(Object.keys(owners).length, 103, '配置键总数 103（自主评论私聊开关新键 1 项 + 抖音群聊、插话概率与每日上限 3 项 + 80 + 每轮按条数/按时间 2 项 + 活跃度/群友档位 2 项 + 分平台转发 QQ 2 项 + 私信表情自动收藏 1 项 + 评论区表情包开关/每日上限 2 项 + 私信连发合并等待 1 项 + 挂着听私信 1 项 + B 站 / 抖音分开的点赞收藏评论关注 8 项）')
  assert.deepEqual(config.defaults.shareChannels, ['QQ', 'B站私信', '抖音私信'], '旧键保留默认值，已不起作用')
  assert.equal(config.defaults.douyinOwner, '')
})

test('配置归属：每个片段有 configModule 且键不跨片段重复', () => {
  const Schema = createFakeSchema()
  const seen = new Map()
  for (const [module, fragment] of CONFIG_FRAGMENTS) {
    const fields = fragment(Schema)
    assert.ok(module && typeof module === 'string')
    for (const key of Object.keys(fields)) {
      assert.equal(seen.has(key), false, `${key} 同时归 ${seen.get(key)} 与 ${module}`)
      seen.set(key, module)
    }
  }
  assert.equal(seen.get('groupSearchRank'), 'policy')
  assert.equal(seen.get('coin'), 'gateway')
  assert.equal(seen.get('autoBrowse'), 'schedule')
  assert.equal(seen.get('autoShare'), 'sharecenter')
  assert.equal(seen.get('dmAutoReply'), 'responder')
  assert.equal(seen.get('fallbackEnabled'), 'fallback')
  assert.equal(seen.get('fallbackTemplates'), 'fallback')
  assert.equal(seen.get('coinEnabled'), 'biliWrite')
  assert.equal(seen.get('danmakuEnabled'), 'biliWrite')
  assert.equal(seen.get('douyinWriteExperimentalFollow'), 'douyinWrite')
  assert.equal(seen.get('douyinWriteExperimentalUnfollow'), 'douyinWrite')
  assert.equal(seen.get('douyinWriteExperimentalReply'), 'douyinWrite')
  assert.equal(seen.get('douyinMaxCommentLength'), 'douyinWrite')
  assert.equal(seen.get('surfDir'), 'migrate')
})

test('设置分组：按页签分（常用/自己刷视频/B 站/抖音/群友/高级）；旧键与换算键隐藏；每项都有大白话标题', async () => {
  const { SECTIONS, CONFIG_SECTIONS, LEGACY_HIDDEN } = await import('../lib/config/index.mjs')
  const { DERIVED_KEYS } = await import('../lib/config/derive.mjs')
  const hiddenKey = (k) => LEGACY_HIDDEN.has(k) || DERIVED_KEYS.has(k)
  const { LABELS, CHOICES } = await import('../lib/config/labels.mjs')
  const Schema = createFakeSchema()
  const config = buildConfig(Schema)
  const owners = configOwners(Schema)
  assert.deepEqual(config.list.map((s) => s.meta.description), SECTIONS.map((s) => s.title))
  const seen = new Set()
  for (const s of SECTIONS) for (const key of s.fields) { assert.equal(seen.has(key), false, key); seen.add(key) }
  assert.deepEqual([...seen].sort(), Object.keys(owners).sort())
  // 可见分组全部是页签，顺序固定；总闸放在常用第一项
  const tabs = SECTIONS.filter((s) => s.fields.some((k) => !hiddenKey(k)))
  assert.deepEqual(tabs.map((s) => s.title), ['常用', '自己刷视频', 'B 站', '抖音', '群友', '高级'])
  // 2026-12-22 设置精简：可见项控制在 35 以内（不算高级页）；2026-12-24 平台分开设后放宽到 40
  const visible = tabs.filter((s) => s.title !== '高级').flatMap((s) => s.fields.filter((k) => !hiddenKey(k)))
  assert.ok(visible.length <= 40, `常用几页共 ${visible.length} 项`)
  for (const s of SECTIONS) if (!s.tab) assert.ok(s.fields.every(hiddenKey), s.title)
  for (const s of tabs) { assert.equal(s.tab, true, s.title); assert.ok(s.hint, s.title); assert.equal(s.fold, undefined, s.title) }
  assert.equal(SECTIONS[0].fields[0], 'write')
  // 宿主 configSections 校验：title 是字符串、fields 是字符串数组
  for (const s of CONFIG_SECTIONS) { assert.equal(typeof s.title, 'string'); assert.ok(s.fields.every((k) => typeof k === 'string')) }
  // 每个可见键都有大白话标题，并实际用到 schema 上
  for (const key of seen) {
    const meta = config.fields[key].meta
    if (hiddenKey(key)) { assert.equal(meta.hidden, true, key); continue }
    assert.ok(LABELS[key], `${key} 缺大白话标题`)
    assert.equal(meta.title, LABELS[key][0], key)
    assert.ok(meta.title.length <= 12, `${key} 标题太长，细节放说明里`)
    assert.equal(meta.visibleWhen, undefined, key)
  }
  // 下拉项：选项值覆盖原默认值，默认值不变
  assert.equal(config.fields.write.kind, 'union')
  assert.deepEqual(config.fields.write.meta.items.map((n) => n.meta.value), [false, true])
  assert.equal(config.defaults.write, true)
  assert.equal(config.defaults.understandDepth, 'normal')
  assert.equal(config.defaults.coins, 1)
  for (const [key, opts] of Object.entries(CHOICES)) assert.ok(opts.some(([v]) => v === config.defaults[key]), key)
  // 勾选框：分享渠道、刷哪些平台不再手打，默认值都在选项里
  const { MULTI } = await import('../lib/config/labels.mjs')
  for (const [key, opts] of Object.entries(MULTI)) {
    const f = config.fields[key]
    assert.equal(f.kind, 'array', key)
    assert.equal(f.meta.role, 'checkbox', key)
    assert.deepEqual(f.meta.item.meta.items.map((n) => n.meta.value), opts.map(([v]) => v), key)
    assert.ok(config.defaults[key].every((v) => opts.some(([o]) => o === v)), key)
  }
  // 平台不串
  const where = (k) => SECTIONS.find((s) => s.fields.includes(k)).title
  for (const k of ['douyin', 'douyinOwner', 'douyinLike', 'douyinFavorite', 'douyinComment', 'douyinFollow', 'autoCollectSticker', 'dmAutoCollectSticker']) assert.equal(where(k), '抖音')
  for (const k of ['coin', 'danmaku', 'biliOwner', 'biliLike', 'biliFavorite', 'biliComment', 'biliFollow']) assert.equal(where(k), 'B 站')
  for (const k of ['autoAct', 'autoShare', 'dmAutoReply']) assert.equal(where(k), '常用')
  // 2026-12-24 主人：不要额外开关，平台的事放平台页
  for (const k of ['like', 'favorite', 'comment', 'replyComment', 'follow', 'unfollow', 'dmAutoSendVideo', 'dmListen', 'autoActReport']) assert.equal(hiddenKey(k), true, k)
  assert.equal(where('autoActReportQQ'), '高级')
  assert.equal(where('browseEveryHours'), '自己刷视频')
})
test('QQ 绑定留空时自动取宿主唯一机器人与 5 级主人；填了的不覆盖；多机器人不猜', async () => {
  const { inferQqBinding, hostAwareConfig, withHostDefaults } = await import('../lib/config/host-defaults.mjs')
  const bot = { platform: 'qq', id: 'bot-a', selfId: '20001' }
  const ctx = {
    bots: { list: () => [bot, { platform: 'sandbox', id: 'sb', selfId: '1' }] },
    root: { config: { owners: [{ platform: 'qq', userId: '30004', role: 4 }, { platform: 'qq', userId: '30005', role: 5 }] } },
  }
  const r = inferQqBinding({ platform: 'qq', instance: '', self: '', owner: '' }, ctx)
  assert.deepEqual(r.values, { platform: 'qq', instance: 'bot-a', self: '20001', owner: '30005' })
  assert.deepEqual(r.source, { platform: 'config', instance: 'host', self: 'host', owner: 'host' })
  // 显式填写优先
  assert.equal(inferQqBinding({ owner: '40000' }, ctx).values.owner, '40000')
  // 主人绑定到别的机器人时不采用
  const other = { ...ctx, root: { config: { owners: [{ platform: 'qq', userId: '30005', role: 5, botId: 'bot-z' }] } } }
  assert.equal(inferQqBinding({}, other).values.owner, '')
  // 两个 QQ 机器人时不猜实例
  const two = { ...ctx, bots: { list: () => [bot, { platform: 'qq', id: 'bot-b', selfId: '20002' }] } }
  assert.equal(inferQqBinding({}, two).values.instance, '')
  assert.equal(inferQqBinding({}, two).source.instance, 'missing')
  // 活视图：机器人晚上线也能读到；原对象不被修改；其它键原样
  const live = []
  const lateCtx = { bots: { list: () => live }, root: { config: { owners: [{ platform: 'qq', userId: '30005' }] } } }
  const raw = { platform: 'qq', instance: '', self: '', owner: '', write: true }
  const view = hostAwareConfig(raw, lateCtx)
  assert.equal(view.instance, '')
  live.push(bot)
  assert.equal(view.instance, 'bot-a')
  assert.equal(view.owner, '30005')
  assert.equal(view.write, true)
  assert.equal(raw.instance, '')
  assert.equal({ ...view }.self, '20001')
  // 宿主取不到时原样返回（离线测试不受影响）
  const plain = { owner: '' }
  assert.equal(hostAwareConfig(plain, {}), plain)
  assert.deepEqual(withHostDefaults({ owner: '' }, { bots: { list: () => { throw new Error('x') } } }), { owner: '', platform: 'qq' })
})
