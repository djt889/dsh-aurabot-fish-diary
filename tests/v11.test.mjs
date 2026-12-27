/**
 * v1.1（2026-12-21 主人反馈）离线验收：
 *  - 网关 autonomy 通道：只放行机器人自己 + autoAct 开 + 白名单动作；群友/主人申请仍逐条审批；投币等永不自主。
 *  - autoact：模型决定、每日上限、最小间隔、同视频不重复、评论去重与内容把关、做完私聊主人。
 *  - 调度间隔模式：每 N 小时一槽；失败窗口 30 分钟后重试一次；14 天前的调度记录清理。
 *  - notify.resume 清掉该站提醒冷却。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createGateway, isAutonomyIntent, AUTONOMY_ACTIONS } from '../lib/gateway/index.mjs'
import { createAutoAct, commentProblem } from '../lib/autoact/index.mjs'
import { openStore } from '../lib/store/index.mjs'
import { createSchedule } from '../lib/schedule/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'
import { makeEnv, makeWriter, commentIntent, MEMBER, OWNER } from './fixtures/gateway/harness.mjs'

const MIN = 60 * 1000
const bj = (y, m, d, h, mi = 0) => Date.UTC(y, m - 1, d, h - 8, mi)

const SELF = { platform: 'qq', userId: 'fish-self', role: 'self', autonomy: true }
function autoIntent(over = {}) {
  return {
    action: 'like',
    actor: SELF,
    origin: { kind: 'autonomy', platform: 'fish', reason: '好看' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: 'https://www.bilibili.com/video/BV1xx4114111' },
    accountRef: { site: 'bili', uid: '1001' },
    idempotencyKey: 'auto-like-1',
    autonomy: true,
    ...over,
  }
}

test('isAutonomyIntent：缺任一条件都不放行；白名单不含弹幕/取关/分享/私信', () => {
  const cfg = { autoAct: true }
  assert.equal(isAutonomyIntent(autoIntent(), 'like', cfg), true)
  assert.equal(isAutonomyIntent(autoIntent(), 'like', { autoAct: false }), false)
  assert.equal(isAutonomyIntent(autoIntent({ autonomy: false }), 'like', cfg), false)
  assert.equal(isAutonomyIntent(autoIntent({ actor: { ...SELF, role: 'member' } }), 'like', cfg), false)
  assert.equal(isAutonomyIntent(autoIntent({ actor: MEMBER }), 'like', cfg), false)
  assert.equal(isAutonomyIntent(autoIntent({ actor: OWNER }), 'like', cfg), false)
  assert.equal(isAutonomyIntent(autoIntent({ origin: { kind: 'group' } }), 'like', cfg), false)
  assert.equal(isAutonomyIntent(autoIntent({ approvalId: 'job_x' }), 'like', cfg), false)
  // 2026-12-23 起投币也只看开关
  assert.equal(isAutonomyIntent(autoIntent({ action: 'coin' }), 'coin', cfg), true)
  // 2026-12-25 起回复别人回她 / @ 她的评论也走自主通道
  assert.equal(isAutonomyIntent(autoIntent({ action: 'replyComment' }), 'replyComment', cfg), true)
  for (const a of ['danmaku', 'unfollow', 'share', 'dmReply']) {
    assert.equal(AUTONOMY_ACTIONS.has(a), false, a)
    assert.equal(isAutonomyIntent(autoIntent({ action: a }), a, cfg), false, a)
  }
})

test('网关：autoAct 开 + 总闸 + 分项 → 自主点赞直接执行；autoAct 关 → 仍要审批；群友申请不受影响', async () => {
  const bili = makeWriter({ like: { ok: true, receipt: { id: 'like-1' } }, comment: { ok: true, receipt: { id: 'rp-1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()

  // autoAct 关：自主意图也只能 pending
  const r0 = await env.gateway.execute(autoIntent({ idempotencyKey: 'a0' }))
  assert.equal(r0.status, 'pending')
  assert.equal(bili.calls.length, 0)

  env.config.autoAct = true
  const r1 = await env.gateway.execute(autoIntent({ idempotencyKey: 'a1' }))
  assert.equal(r1.status, 'done', JSON.stringify(r1.reason || {}))
  assert.equal(bili.calls.length, 1)

  // 分项关 → blocked，不执行
  env.config.like = false
  const r2 = await env.gateway.execute(autoIntent({ idempotencyKey: 'a2' }))
  assert.equal(r2.status, 'blocked')
  assert.equal(r2.reason.code, 'WRITE_DISABLED')
  assert.equal(bili.calls.length, 1)
  assert.equal(r2.fallback, undefined, '自主互动失败不走降级发言')

  // 群友评论申请：autoAct 开着也要审批
  const r3 = await env.gateway.execute(commentIntent({ idempotencyKey: 'm1' }))
  assert.equal(r3.status, 'pending')
  assert.equal(r3.reason.code, 'NEED_APPROVAL')

  // 自主投币：永不放行
  env.config.coinEnabled = true
  const r4 = await env.gateway.execute(autoIntent({ action: 'coin', payload: { count: 1 }, idempotencyKey: 'a4' }))
  assert.notEqual(r4.status, 'done')
})

function makeAutoAct({ config = {}, decision, execute, douyinWrite } = {}) {
  const clock = fakeClock(bj(2026, 12, 21, 10, 0))
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const calls = []
  const owner = []
  const gateway = {
    async execute(intent) {
      calls.push(intent)
      return execute ? execute(intent) : { status: 'done', receipt: { id: 'r' + calls.length } }
    },
  }
  const ask = async () => JSON.stringify(typeof decision === 'function' ? decision() : decision ?? { like: true, favorite: false, follow: false, comment: '', why: '画面很舒服' })
  const notify = { async owner(input) { owner.push(input); return { notified: true } } }
  const cfg = { autoAct: true, write: true, like: true, favorite: true, comment: true, follow: true, autoActGapMinutes: 3, ...config }
  const autoact = createAutoAct({ config: cfg, clock, store, gateway, ask, notify, douyinWrite })
  return { autoact, calls, owner, clock, store, cfg }
}

const VIDEO = { site: 'bili', videoId: 'BV1ab411c7de', url: 'https://www.bilibili.com/video/BV1ab411c7de', title: '做饭视频', author: '阿鱼', authorId: '777' }

test('autoact：模型说点赞就点赞，点赞不私聊主人；同一视频不重复点；间隔内不动手', async () => {
  const t = makeAutoAct()
  await t.store.load?.()
  const r1 = await t.autoact.afterView(VIDEO, { summary: '一道家常菜' })
  assert.deepEqual(r1.done.map((x) => [x.action, x.ok]), [['like', true]])
  assert.equal(t.calls[0].autonomy, true)
  assert.equal(t.calls[0].actor.role, 'self')
  assert.equal(t.calls[0].origin.kind, 'autonomy')
  assert.equal(t.owner.length, 0, '点一下的动作不发 QQ 通知')

  // 间隔内：不动手
  t.clock.advance(1 * MIN)
  const r2 = await t.autoact.afterView({ ...VIDEO, videoId: 'BV1zz411c7zz', url: 'https://www.bilibili.com/video/BV1zz411c7zz' })
  assert.equal(r2.skipped, 'gap')

  // 过了间隔，同一视频：不重复点赞
  t.clock.advance(10 * MIN)
  const r3 = await t.autoact.afterView(VIDEO)
  assert.equal(r3.done.length, 0)
  assert.equal(t.calls.length, 1)
  assert.equal(t.autoact.today().total, 1)
})

test('autoact：开关全关或总闸关 → 什么都不做，也不问模型', async () => {
  let asked = 0
  const t = makeAutoAct({ config: { autoAct: false }, decision: () => { asked++; return { like: true } } })
  assert.equal((await t.autoact.afterView(VIDEO)).skipped, 'off')
  const t2 = makeAutoAct({ config: { write: false }, decision: () => { asked++; return { like: true } } })
  assert.equal((await t2.autoact.afterView(VIDEO)).skipped, 'off')
  assert.equal(asked, 0)
})

test('autoact：每日上限、评论上限；坏评论不发；重复评论不发', async () => {
  let n = 0
  const t = makeAutoAct({
    config: { autoActDaily: 3, autoActComments: 1, autoActGapMinutes: 1 },
    decision: () => ({ like: true, comment: '最后那一下翻锅太帅了，学到了' + (n++ > 5 ? '' : ''), why: '好看' }),
  })
  const step = () => t.clock.advance(5 * MIN)
  const vids = ['BV1aa411c7aa', 'BV1bb411c7bb', 'BV1cc411c7cc', 'BV1dd411c7dd'].map((id) => ({ ...VIDEO, videoId: id, url: 'https://www.bilibili.com/video/' + id }))
  const r1 = await t.autoact.afterView(vids[0])
  assert.deepEqual(r1.done.filter((x) => x.ok).map((x) => x.action).sort(), ['comment', 'like'])
  step()
  const r2 = await t.autoact.afterView(vids[1])
  assert.deepEqual(r2.done.filter((x) => x.ok).map((x) => x.action), ['like'], '评论已到每日 1 条上限')
  step()
  const r3 = await t.autoact.afterView(vids[2])
  assert.equal(r3.skipped, 'daily', '总数 3 已满')
  assert.equal(t.autoact.today().total, 3)

  assert.equal(commentProblem('看这里 https://x.com'), 'link')
  assert.equal(commentProblem('@阿鱼 你看这个转场'), '', '@ 人交给模型自己定')
  assert.equal(commentProblem('我是AI觉得不错'), 'self-reveal')
  assert.equal(commentProblem('支持！'), 'empty-praise')
  assert.equal(commentProblem('结尾那段转场处理得好自然'), '')
})

test('autoact：投币只看开关，只在 B 站、按设置的个数投，每天有上限', async () => {
  const t = makeAutoAct({ config: { coin: true, coins: 1, autoActCoins: 1, autoActGapMinutes: 1 }, decision: { coin: true, why: '做得太用心了' } })
  assert.deepEqual(t.autoact.allowedActions('douyin').includes('coin'), false)
  const r1 = await t.autoact.afterView(VIDEO)
  assert.deepEqual(r1.done.map((x) => [x.action, x.ok]), [['coin', true]])
  assert.equal(t.calls[0].action, 'coin')
  assert.deepEqual(t.calls[0].payload, { coins: 1 })
  t.clock.advance(5 * MIN)
  const r2 = await t.autoact.afterView({ ...VIDEO, videoId: 'BV1zz411c7zz', url: 'https://www.bilibili.com/video/BV1zz411c7zz' })
  assert.equal(r2.done.length, 0, '投币已到每日上限')
  // 每次投 0 个就等于关
  assert.equal(makeAutoAct({ config: { coin: true, coins: 0 } }).autoact.allowedActions('bili').includes('coin'), false)
})

test('autoact：平台拦截后本轮停手；模型不可用就什么都不做', async () => {
  const t = makeAutoAct({
    decision: { like: true, favorite: true, comment: '', why: 'x' },
    execute: () => ({ status: 'blocked', reason: { code: 'RISK_CONTROL' } }),
  })
  const r = await t.autoact.afterView(VIDEO)
  assert.equal(t.calls.length, 1, '第一个被风控拦下后不再继续收藏')
  assert.equal(r.done[0].ok, false)
  assert.equal(t.owner.length, 0)

  const t2 = makeAutoAct()
  const a2 = createAutoAct({ config: t2.cfg, clock: t2.clock, store: t2.store, gateway: { execute: async () => { throw new Error('不该调') } } })
  assert.equal((await a2.afterView(VIDEO)).skipped, 'no-decision')
})

function setupSchedule(config = {}, at = bj(2026, 12, 21, 9, 30)) {
  const clock = fakeClock(at)
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const schedule = createSchedule({ config: { autoBrowse: true, ...config }, store, clock, bots: () => [{ platform: 'qq', id: 'bot-a', selfId: '10001', status: 'online' }] })
  return { clock, store, schedule }
}

test('调度间隔模式：每 4 小时一槽（6 槽 × 2 站），整槽都可补跑；0 回到两窗', () => {
  const { schedule } = setupSchedule({ browseEveryHours: 4 })
  const plan = schedule.plan(bj(2026, 12, 21, 9, 30))
  assert.equal(plan.length, 12)
  const slot = plan.find((s) => s.site === 'bili' && bj(2026, 12, 21, 9, 30) >= s.startAt && bj(2026, 12, 21, 9, 30) < s.endAt)
  assert.ok(slot)
  assert.equal(slot.startAt, bj(2026, 12, 21, 8, 0))
  assert.equal(slot.endAt, bj(2026, 12, 21, 12, 0))
  const { schedule: two } = setupSchedule({ browseEveryHours: 0 })
  assert.equal(two.plan(bj(2026, 12, 21, 9, 30)).length, 4)
})

test('调度：失败窗口 30 分钟后重试一次，第二次失败不再跑；成功的不重跑', async () => {
  const { schedule, clock } = setupSchedule({ browseEveryHours: 4 })
  const slot = schedule.plan(clock.now()).find((s) => s.site === 'bili' && clock.now() >= s.startAt && clock.now() < s.endAt)
  assert.equal((await schedule.claim(slot)).claimed, true)
  await schedule.complete(slot, { ok: false, reason: 'net' })
  assert.equal((await schedule.claim(slot)).claimed, false, '刚失败，未到 30 分钟')
  clock.advance(31 * MIN)
  const again = await schedule.claim(slot)
  assert.equal(again.claimed, true)
  assert.equal(again.retry, true)
  await schedule.complete(slot, { ok: false, reason: 'net' })
  clock.advance(31 * MIN)
  assert.equal((await schedule.claim(slot)).claimed, false, '只重试一次')

  const other = schedule.plan(clock.now()).find((s) => s.site === 'douyin' && clock.now() >= s.startAt && clock.now() < s.endAt)
  await schedule.claim(other)
  await schedule.complete(other, { ok: true })
  clock.advance(31 * MIN)
  assert.equal((await schedule.claim(other)).claimed, false)
})

test('调度：14 天前的 claim 记录在下次 claim 时被清掉', async () => {
  const { schedule, clock, store } = setupSchedule({ browseEveryHours: 4 }, bj(2026, 12, 1, 9, 0))
  const old = schedule.plan(clock.now()).find((s) => s.site === 'bili' && clock.now() >= s.startAt && clock.now() < s.endAt)
  await schedule.claim(old)
  await schedule.complete(old, { ok: true })
  clock.set(bj(2026, 12, 21, 9, 0))
  const now = schedule.plan(clock.now()).find((s) => s.site === 'bili' && clock.now() >= s.startAt && clock.now() < s.endAt)
  await schedule.claim(now)
  const claims = Object.values(store.snapshot().schedule.claims)
  assert.equal(claims.length, 1)
  assert.ok(claims[0].windowKey.startsWith('2026-12-21'))
})

test('工单：新建时顺手清掉 30 天前的终态单，进行中的单不动', async () => {
  const env = await makeEnv({ writers: {} })
  const keep = await env.jobs.create({ action: 'like', actor: MEMBER, origin: { platform: 'qq', kind: 'group', chatId: 'g1' }, target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' }, accountRef: { site: 'bili', uid: '1001' }, idempotencyKey: 'p-keep' })
  const gone = await env.jobs.create({ action: 'like', actor: MEMBER, origin: { platform: 'qq', kind: 'group', chatId: 'g1' }, target: { site: 'bili', kind: 'video', bvid: 'BV1yy4114111' }, accountRef: { site: 'bili', uid: '1001' }, idempotencyKey: 'p-gone' })
  await env.jobs.reject(OWNER, gone.id)
  env.clock.advance(31 * 86400 * 1000)
  await env.jobs.create({ action: 'like', actor: MEMBER, origin: { platform: 'qq', kind: 'group', chatId: 'g1' }, target: { site: 'bili', kind: 'video', bvid: 'BV1zz4114111' }, accountRef: { site: 'bili', uid: '1001' }, idempotencyKey: 'p-new' })
  const ids = Object.keys(env.store.snapshot().jobs)
  assert.equal(ids.includes(gone.id), false)
  assert.equal(ids.includes(keep.id), true)
  assert.equal(ids.length, 2)
})

test('2026-12-24 B 站 / 抖音开关分开：网关和 autoact 按平台读，没有分平台键时用旧共用键；主人私信视频点赞不看 autoAct', async () => {
  const { switchKey, derivedConfig } = await import('../lib/config/derive.mjs')
  assert.equal(switchKey({ biliLike: false, like: true }, 'like', 'bili'), 'biliLike')
  assert.equal(switchKey({ like: true }, 'like', 'bili'), 'like', '旧配置兜底')
  assert.equal(switchKey({ douyinComment: true }, 'replyComment', 'douyin'), 'douyinComment', '回复评论跟评论走')
  assert.equal(switchKey({ douyinFollow: true }, 'unfollow', 'douyin'), 'douyinFollow', '取关跟关注走')
  assert.equal(switchKey({ biliLike: true }, 'coin', 'bili'), 'coin')
  // 不要额外开关：看视频跟着回私信；抖音实验开关跟着抖音关注 / 评论
  const d = derivedConfig({ dmAutoReply: true, dmAutoSendVideo: false, douyinFollow: true, follow: false, douyinComment: false, replyComment: true })
  assert.equal(d.dmAutoSendVideo, true)
  assert.equal(d.douyinWriteExperimentalFollow, true)
  assert.equal(d.douyinWriteExperimentalUnfollow, true)
  assert.equal(d.douyinWriteExperimentalReply, false)

  const bili = makeWriter({ like: { ok: true, receipt: { id: 'like-b' } } })
  const douyin = makeWriter({ like: { ok: true, receipt: { id: 'like-d' } } })
  const env = await makeEnv({ writers: { bili, douyin } })
  env.openAll()
  Object.assign(env.config, { autoAct: true, biliLike: false, douyinLike: true })
  const dyTarget = { site: 'douyin', kind: 'video', awemeId: '7300000000000000001', url: 'https://www.douyin.com/video/7300000000000000001' }
  const rb = await env.gateway.execute(autoIntent({ idempotencyKey: 's1' }))
  assert.equal(rb.status, 'blocked', 'B 站点赞关了')
  assert.equal(rb.reason.code, 'WRITE_DISABLED')
  const rd = await env.gateway.execute(autoIntent({ idempotencyKey: 's2', target: dyTarget, accountRef: { site: 'douyin' } }))
  assert.equal(rd.status, 'done', JSON.stringify(rd.reason || {}))
  assert.equal(bili.calls.length + douyin.calls.length, 1)
  const caps = env.gateway.capabilitiesBySite()
  assert.equal(caps.bili.like.supported, false)
  assert.equal(caps.douyin.like.supported, true)

  // autoAct 关：自己刷视频的点赞要审批；主人私信发来的视频点赞照样直接点
  env.config.autoAct = false
  const ownerDm = { kind: 'autonomy', via: 'ownerDm', platform: 'fish', reason: '主人私信发来的视频' }
  assert.equal((await env.gateway.execute(autoIntent({ idempotencyKey: 's3', target: dyTarget, accountRef: { site: 'douyin' } }))).status, 'pending')
  assert.equal((await env.gateway.execute(autoIntent({ idempotencyKey: 's4', target: dyTarget, accountRef: { site: 'douyin' }, origin: ownerDm }))).status, 'done')
  assert.equal(isAutonomyIntent(autoIntent({ action: 'comment', origin: ownerDm }), 'comment', env.config), false, '只放行点赞')

  // autoact：只给模型这个平台开着的动作
  const asked = []
  const aa = createAutoAct({ config: { autoAct: true, write: true, biliLike: false, biliFavorite: true, douyinLike: true }, clock: fakeClock(), store: openStore({ file: tempStorePath().file, clock: fakeClock() }), ask: async ({ text }) => { asked.push(text); return '{"why":"一般"}' } })
  await aa.afterView({ site: 'bili', videoId: 'BV1xx4114111', url: 'u1', title: 't' }, { summary: 's' })
  await aa.afterView({ site: 'douyin', videoId: '7300000000000000001', url: 'u2', title: 't' }, { summary: 's' })
  assert.match(asked[0], /收藏/)
  assert.doesNotMatch(asked[0], /"点赞"/)
  assert.match(asked[1], /"点赞"/)
})
test('抖音评论区有人回她：10 分钟一轮、每条通知只看一次；模型说回才回，走自主通道带 nid；打开开关才告诉主人', async () => {
  let reads = 0
  const item = (id, text, at) => ({ id, awemeId: '7712642678416018698', commentId: 'c' + id, from: { nickname: '小鱼崽' }, text, videoTitle: '跳舞', at, link: 'https://www.douyin.com/video/7712642678416018698' })
  let replies = ['{"reply":"哈哈被你发现了，下次带你一起跳","why":"接得住"}', '{"reply":"","why":"客套"}']
  const douyinWrite = {
    async readMentions() {
      reads++
      const now = bj(2026, 12, 21, 10, 0)
      return { ok: true, items: [item('1', '你酸了就直说～', now - 60 * MIN), item('2', '路过', now - 30 * MIN), item('9', '老通知', now - 3 * 24 * 60 * MIN)] }
    },
  }
  const t = makeAutoAct({ config: { douyinComment: true, autoActReportQQ: true }, douyinWrite, decision: () => JSON.parse(replies.shift() || '{}') })
  const r1 = await t.autoact.checkReplies()
  assert.equal(reads, 1)
  assert.deepEqual(r1.done.map((x) => [x.id, x.ok]), [['1', true], ['2', false]], '老通知不回、模型不想回就不回')
  assert.equal(t.calls.length, 1)
  const intent = t.calls[0]
  assert.equal(intent.action, 'replyComment')
  assert.equal(intent.autonomy, true)
  assert.equal(intent.origin.kind, 'autonomy')
  assert.deepEqual(intent.payload, { text: '哈哈被你发现了，下次带你一起跳', rootRpid: 'c1', nid: '1' })
  assert.equal(t.owner.length, 1)
  assert.match(t.owner[0].text, /小鱼崽.*你酸了就直说/)
  // 10 分钟内不再拉
  assert.equal((await t.autoact.checkReplies()).skipped, 'interval')
  // 过 10 分钟再拉：都看过了，不再问模型、不再发
  t.clock.advance(11 * MIN)
  const r3 = await t.autoact.checkReplies()
  assert.equal(reads, 2)
  assert.deepEqual(r3.done, [])
  assert.equal(t.calls.length, 1)
  // 开关关：不拉
  const off = makeAutoAct({ config: { douyinComment: false }, douyinWrite })
  assert.equal((await off.autoact.checkReplies()).skipped, 'off-or-busy')
  // 默认（含旧键 autoActReport=true 的老存档）：回了也不私聊
  replies = ['{"reply":"哈哈被你发现了，下次带你一起跳","why":"接得住"}']
  const quiet = makeAutoAct({ config: { douyinComment: true, autoActReport: true }, douyinWrite, decision: () => JSON.parse(replies.shift() || '{}') })
  assert.equal((await quiet.autoact.checkReplies()).done[0].ok, true)
  assert.equal(quiet.owner.length, 0)
})

test('动手记录：成功失败都记（失败带原因码），带标题、链接、评论原文、理由；回评论记原文和回复；最多留 14 天', async () => {
  let fail = false
  const t = makeAutoAct({
    decision: () => ({ like: true, favorite: true, comment: '最后那一下翻锅太帅了，学到了', why: '手法利落' }),
    execute: (intent) => (fail && intent.action === 'favorite' ? { status: 'failed', reason: { code: 'RATE_LIMITED' } } : { status: 'done' }),
  })
  await t.autoact.afterView(VIDEO, { summary: '一道家常菜' })
  let log = t.store.snapshot().autoact.log
  assert.equal(log.length, 1)
  assert.equal(log[0].title, '做饭视频')
  assert.equal(log[0].url, VIDEO.url)
  assert.equal(log[0].comment, '最后那一下翻锅太帅了，学到了')
  assert.equal(log[0].why, '手法利落')
  assert.deepEqual(log[0].actions.map((a) => [a.action, a.ok]), [['like', true], ['favorite', true], ['comment', true]])
  assert.equal(t.owner.length, 0, '默认评论也不私聊')
  // 失败也记
  fail = true
  t.clock.advance(10 * MIN)
  await t.autoact.afterView({ ...VIDEO, videoId: 'BV1zz411c7zz', url: 'https://www.bilibili.com/video/BV1zz411c7zz' })
  log = t.store.snapshot().autoact.log
  assert.equal(log.length, 2)
  const fav = log[1].actions.find((a) => a.action === 'favorite')
  assert.equal(fav.ok, false)
  assert.equal(fav.code, 'RATE_LIMITED')
  // 15 天后再动手：旧的被清掉
  fail = false
  t.clock.advance(15 * 86400 * 1000)
  await t.autoact.afterView({ ...VIDEO, videoId: 'BV1yy411c7yy', url: 'https://www.bilibili.com/video/BV1yy411c7yy' })
  assert.equal(t.store.snapshot().autoact.log.length, 1)
})
