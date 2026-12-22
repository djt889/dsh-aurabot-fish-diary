/**
 * W13 notify 测试（离线）：主人提醒只走私聊、冷却去重、风控暂停/恢复、免打扰排队补发。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import { createNotify } from '../lib/notify/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'

function setup(overrides = {}) {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  const calls = []
  let mode = 'ok'
  const router = {
    async replyText(env, text, opts) {
      if (mode === 'throw') throw new Error('transport boom SESSDATA=secret')
      if (mode === 'fail') return { ok: false, reason: 'NO_TRANSPORT' }
      calls.push({ env, text, opts })
      return { ok: true, receipt: { id: 'm_' + calls.length } }
    },
  }
  const config = {
    platform: 'qq', instance: 'bot-inst', self: '555000', owner: '10001',
    notifyOwnerOnBlock: true, notifyCooldownHours: 24, quietStart: '23:00', quietEnd: '08:00',
    ...overrides,
  }
  const notify = createNotify({ config, clock, store, router })
  return { clock, store, router, notify, calls, setMode: (m) => { mode = m } }
}

test('notify 方法与默认开关', async () => {
  const { notify } = setup()
  for (const m of ['block', 'pause', 'resume', 'paused', 'pending', 'flush', 'view', 'retryFailed']) {
    assert.equal(typeof notify[m], 'function', m)
  }
  assert.equal(await notify.paused('bili'), false)
  assert.deepEqual(await notify.pending(), [])
})

test('block 只私聊主人：文案要求电脑完成登录/验证，不含 cookie/token', async () => {
  const { notify, calls, clock } = setup()
  const r = await notify.block({ site: 'bili', state: 'login', detail: 'cookie=abc SESSDATA=leak' })
  assert.equal(r.paused, true)
  assert.equal(r.notified, true)
  assert.equal(calls.length, 1)
  const { env, text, opts } = calls[0]
  assert.equal(env.platform, 'qq')
  assert.equal(env.kind, 'private')
  assert.equal(env.chatId, '10001')
  assert.equal(opts.direct, true)
  assert.equal(opts.privateOnly, true)
  assert.match(text, /电脑/)
  assert.match(text, /登录|扫码/)
  assert.match(text, /不会自动绕过/)
  assert.doesNotMatch(text, /cookie|SESSDATA|token|leak/i)
  assert.equal(await notify.paused('bili'), true)
  assert.equal(await notify.paused('douyin'), false)
  const dump = JSON.stringify(await notify.view())
  assert.doesNotMatch(dump, /SESSDATA|leak|cookie/i)
  void clock
})

test('同站点同状态冷却内只提醒一次，不同状态/站点独立；24h 后可再次提醒', async () => {
  const { notify, calls, clock } = setup()
  await notify.block({ site: 'bili', state: 'login' })
  let r = await notify.block({ site: 'bili', state: 'login' })
  assert.equal(r.notified, false)
  assert.equal(r.deduped, true)
  assert.equal(r.paused, true)
  assert.equal(calls.length, 1)
  // 不同状态不受影响
  r = await notify.block({ site: 'bili', state: 'verify' })
  assert.equal(r.notified, true)
  assert.equal(calls.length, 2)
  assert.match(calls[1].text, /电脑|验证/)
  // 不同站点不受影响
  r = await notify.block({ site: 'douyin', state: 'login' })
  assert.equal(r.notified, true)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].env.chatId, '10001')
  // 冷却结束后再次提醒
  clock.advance(24 * 3600 * 1000 - 1)
  r = await notify.block({ site: 'bili', state: 'login' })
  assert.equal(r.notified, false)
  clock.advance(1)
  r = await notify.block({ site: 'bili', state: 'login' })
  assert.equal(r.notified, true)
  assert.equal(calls.length, 4)
})

test('notifyOwnerOnBlock=false：只暂停不提醒', async () => {
  const { notify, calls } = setup({ notifyOwnerOnBlock: false })
  const r = await notify.block({ site: 'douyin', state: 'verify' })
  assert.equal(r.notified, false)
  assert.equal(r.disabled, true)
  assert.equal(r.paused, true)
  assert.equal(calls.length, 0)
  assert.equal(await notify.paused('douyin'), true)
})

test('发送失败/路由异常不抛出：暂停保留并进入待发队列，flush 补发且只补一次', async () => {
  const { notify, calls, clock, setMode, store } = setup()
  setMode('throw')
  let r = await notify.block({ site: 'bili', state: 'verify' })
  assert.equal(r.paused, true)
  assert.equal(r.notified, false)
  assert.equal(r.pending, true)
  assert.equal(await notify.paused('bili'), true)
  assert.equal((await notify.pending()).length, 1)
  assert.equal(store.snapshot().notices.log.at(-1).reason, 'send-failed', '排队要记下没发出的原因')
  // 待发时再次 block 不重复排队
  r = await notify.block({ site: 'bili', state: 'verify' })
  assert.equal((await notify.pending()).length, 1)
  // 仍未恢复路由：flush 不发
  setMode('fail')
  let f = await notify.flush()
  assert.equal(f.sent, 0)
  assert.equal((await notify.pending()).length, 1)
  // 路由恢复：补发成功并出队
  setMode('ok')
  clock.advance(60 * 1000)
  f = await notify.flush()
  assert.equal(f.sent, 1)
  assert.equal(f.pending, 0)
  assert.equal((await notify.pending()).length, 0)
  assert.equal(calls.length, 1)
  // 冷却内不重复
  clock.advance(60 * 1000)
  f = await notify.flush()
  assert.equal(f.sent, 0)
  assert.equal(calls.length, 1)
  // 提醒失败时的异常信息不落盘
  const dump = JSON.stringify(await notify.view())
  assert.doesNotMatch(dump, /boom|SESSDATA/)
})

test('免打扰时段（北京时间 23:00–08:00）不发送，先排队，过点 flush 补发', async () => {
  // 北京 23:30 = UTC 15:30
  const { notify, calls, clock } = setup({ quietStart: '23:00', quietEnd: '08:00' })
  clock.set(Date.UTC(2026, 11, 19, 15, 30, 0))
  let r = await notify.block({ site: 'bili', state: 'login' })
  assert.equal(r.notified, false)
  assert.equal(r.pending, true)
  assert.equal(calls.length, 0)
  // 北京 07:59 仍免打扰
  clock.set(Date.UTC(2026, 11, 19, 23, 59, 0))
  let f = await notify.flush()
  assert.equal(f.sent, 0)
  assert.equal(calls.length, 0)
  // 北京 08:05 补发
  clock.set(Date.UTC(2026, 11, 20, 0, 5, 0))
  f = await notify.flush()
  assert.equal(f.sent, 1)
  assert.equal(f.pending, 0)
  assert.equal(calls.length, 1)
})

test('resume 清除暂停与该站未发提醒；pause 主动暂停；非法站点抛 FishError', async () => {
  const { notify, calls, clock } = setup()
  await notify.pause('douyin', '手动')
  assert.equal(await notify.paused('douyin'), true)
  await notify.resume('douyin')
  assert.equal(await notify.paused('douyin'), false)
  // 排队后恢复：不补发旧提醒
  clock.set(Date.UTC(2026, 11, 19, 15, 30, 0))
  await notify.block({ site: 'bili', state: 'login' })
  assert.equal((await notify.pending()).length, 1)
  await notify.resume('bili')
  assert.equal(await notify.paused('bili'), false)
  assert.equal((await notify.pending()).length, 0)
  clock.set(Date.UTC(2026, 11, 20, 0, 5, 0))
  const f = await notify.flush()
  assert.equal(f.sent, 0)
  assert.equal(calls.length, 0)
  await assert.rejects(() => notify.block({ site: 'kuaishou', state: 'login' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => notify.pause(''), (e) => e.code === 'INVALID_INPUT')
})

test('无主人号：只暂停、不发送、进待发队列；不猜群', async () => {
  const { notify, calls } = setup({ owner: '' })
  const r = await notify.block({ site: 'bili', state: 'restricted' })
  assert.equal(r.paused, true)
  assert.equal(r.notified, false)
  assert.equal(calls.length, 0)
  assert.equal((await notify.pending()).length, 1)
})

test('重复状态冷却由存储记录驱动（重建实例仍去重）', async () => {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  const calls = []
  const router = { async replyText(env, text) { calls.push(text); return { ok: true, receipt: { id: 'm1' } } } }
  const config = { platform: 'qq', instance: 'bi', self: '555', owner: '10001', notifyOwnerOnBlock: true, notifyCooldownHours: 2, quietStart: '00:00', quietEnd: '00:00' }
  const a = createNotify({ config, clock, store, router })
  await a.block({ site: 'bili', state: 'failed' })
  assert.equal(calls.length, 1)
  const b = createNotify({ config, clock, store, router })
  const r = await b.block({ site: 'bili', state: 'failed' })
  assert.equal(r.notified, false)
  assert.equal(r.deduped, true)
  assert.equal(calls.length, 1)
  clock.advance(2 * 3600 * 1000)
  const r2 = await b.block({ site: 'bili', state: 'failed' })
  assert.equal(r2.notified, true)
  assert.equal(calls.length, 2)
})

test('owner()：只私聊主人、同 dedupeKey 只发一次、失败如实记 failed 去重、空文本拒绝', async () => {
  const { notify, calls, store, clock, setMode } = setup()
  const text = '【鱼游记】有一件写操作没做成，已按降级话术说明，没有重试。\n平台：B站　动作：评论\n状态：sent 已在原会话说明'
  const r = await notify.owner({ text, kind: 'fallback', dedupeKey: 'fallback:req-1', data: { id: 'req-1' } })
  assert.equal(r.notified, true)
  assert.equal(r.deduped, false)
  assert.deepEqual(r.receipt, { id: 'm_1' })
  assert.equal(calls.length, 1)
  const { env, text: sentText, opts } = calls[0]
  assert.equal(env.platform, 'qq')
  assert.equal(env.kind, 'private')
  assert.equal(env.chatId, '10001')
  assert.equal(opts.direct, true, '直连主人私聊，不进群')
  assert.equal(opts.privateOnly, true, '只允许主人私聊')
  assert.equal(opts.purpose, 'notify')
  assert.ok(typeof opts.idempotencyKey === 'string' && opts.idempotencyKey.length > 0)
  assert.equal(sentText, text)
  const sent = store.snapshot().notices.ownerSent['fallback:req-1']
  assert.ok(sent && sent.at === clock.now())
  assert.deepEqual(sent.receipt, { id: 'm_1' })
  assert.equal(sent.linkDelivered, true)

  // 同一 dedupeKey 再调：deduped，不重发，回执保留
  const r2 = await notify.owner({ text, kind: 'fallback', dedupeKey: 'fallback:req-1' })
  assert.equal(r2.notified, true)
  assert.equal(r2.deduped, true)
  assert.deepEqual(r2.receipt, { id: 'm_1' })
  assert.equal(calls.length, 1)
  // 不同 key → 再发
  const r3 = await notify.owner({ text: '另一件事', dedupeKey: 'fallback:req-2' })
  assert.equal(r3.notified, true)
  assert.equal(r3.deduped, false)
  assert.equal(calls.length, 2)
  // 无 dedupeKey → 不去重，每次照发
  const r4 = await notify.owner({ text: '没有去重键' })
  assert.equal(r4.notified, true)
  assert.equal(calls.length, 3)

  // 空文本 / 全空白 / 只剩控制字符 → empty-text，不调用 router
  for (const t of ['', '   ', '\u0000\u200b']) {
    const bad = await notify.owner({ text: t, dedupeKey: 'fallback:bad' })
    assert.equal(bad.notified, false)
    assert.equal(bad.reason, 'empty-text')
  }
  assert.equal(calls.length, 3)
  // 文案清洗控制字符、压空白、截断到 800 字
  const long = await notify.owner({ text: '啊'.repeat(900), dedupeKey: 'fallback:long' })
  assert.equal(long.notified, true)
  assert.equal(calls[3].text.length, 800)

  // R9：router 返回失败 → notified:false，同时如实落一条 failed 去重记录；之后同 key 直调不重发（防重复轰炸），状态如实
  setMode('fail')
  const f1 = await notify.owner({ text: '失败重试', dedupeKey: 'fallback:fail' })
  assert.equal(f1.notified, false)
  assert.equal(f1.reason, 'NO_TRANSPORT')
  const failedRec = store.snapshot().notices.ownerSent['fallback:fail']
  assert.ok(failedRec && failedRec.at === clock.now(), '失败也要留去重记录，避免重复发')
  assert.equal(failedRec.failed, true)
  assert.equal(failedRec.reason, 'NO_TRANSPORT')
  assert.equal(failedRec.linkDelivered, false)
  setMode('ok')
  const f2 = await notify.owner({ text: '失败重试', dedupeKey: 'fallback:fail' })
  assert.equal(f2.notified, false, '失败记录在，不谎报已通知')
  assert.equal(f2.deduped, true)
  assert.equal(f2.failed, true)
  assert.equal(f2.linkDelivered, false)
  assert.equal(calls.length, 4, '失败之后没有再发出一条')

  // router 抛错 → notified:false（不冒泡、不带异常原文），同样落 failed 记录且不重发
  setMode('throw')
  const th = await notify.owner({ text: '抛错', dedupeKey: 'fallback:throw' })
  assert.equal(th.notified, false)
  assert.equal(th.reason, 'send-failed')
  assert.equal(store.snapshot().notices.ownerSent['fallback:throw'].failed, true)
  setMode('ok')
  const th2 = await notify.owner({ text: '抛错', dedupeKey: 'fallback:throw' })
  assert.equal(th2.deduped, true)
  assert.equal(th2.notified, false)
  assert.equal(calls.length, 4)
})

test('owner() N6：800 字内优先截正文、链接整行保留；链接本身超长另发一条只含链接，仍同一次降级', async () => {
  const { notify, calls } = setup()
  // 正文超长 + 普通链接：一条消息，正文截断，链接完整保留。
  const url = 'https://www.bilibili.com/video/BV1xx411c7mD?x=' + 'b'.repeat(500)
  const text = '正'.repeat(1200) + '\n原链接：' + url + '\n结尾'
  const r = await notify.owner({ text, dedupeKey: 'fallback:n6-a' })
  assert.equal(r.notified, true)
  assert.equal(r.linkDelivered, true)
  assert.equal(calls.length, 1)
  assert.ok(calls[0].text.length <= 800, 'primary len ' + calls[0].text.length)
  assert.ok(calls[0].text.includes('原链接：' + url), '链接整行保留')

  // 链接本身超过 800：正文先发一条，再单独发一条只含链接；去重后不重发。
  const huge = 'https://www.bilibili.com/video/BV1yy411c7mE?x=' + 'c'.repeat(900)
  const r2 = await notify.owner({ text: '说明一\n原链接：' + huge + '\n说明二', dedupeKey: 'fallback:n6-b' })
  assert.equal(r2.notified, true)
  assert.equal(r2.linkDelivered, true)
  assert.equal(calls.length, 3)
  assert.equal(calls[2].text, huge, '第二条只含完整链接')
  // R12：正文与「超长链接补发」两条消息不能共用同一个幂等键，否则按 key 去重的直连通道会吞掉补发。
  assert.ok(calls[1].opts && calls[2].opts, '两条消息都要带 opts')
  assert.notEqual(calls[1].opts.idempotencyKey, calls[2].opts.idempotencyKey)
  assert.match(calls[2].opts.idempotencyKey, /./)
  assert.equal(r2.deduped, false)
  const r3 = await notify.owner({ text: '说明一\n原链接：' + huge + '\n说明二', dedupeKey: 'fallback:n6-b' })
  assert.equal(r3.deduped, true)
  assert.equal(r3.linkDelivered, true)
  assert.equal(calls.length, 3)
})

test('owner() R11：800 字截断按码点走，emoji 代理对不会被切成半个', async () => {
  const { notify, calls } = setup()
  const loneSurrogate = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  const r = await notify.owner({ text: '😀'.repeat(900), dedupeKey: 'fallback:emoji' })
  assert.equal(r.notified, true)
  assert.equal(calls.length, 1)
  const sent = calls[0].text
  assert.equal(Array.from(sent).length, 800, '按码点刚好 800')
  assert.equal(sent.length, 1600, '按 UTF-16 是 1600 个码元')
  assert.equal(loneSurrogate.test(sent), false, '没有半个 emoji')
  if (typeof sent.isWellFormed === 'function') assert.equal(sent.isWellFormed(), true)
})

test('owner()：通知正文敏感信息脱敏（Cookie/cookie/SESSDATA/csrf/token/access_key/authorization/Bearer/msToken/ttwid/sessionid 与长 hex/base64 → ***）', async () => {
  const { notify, calls } = setup()
  const hex = '0123456789abcdef0123456789abcdef'
  const b64 = 'A0bcde12fGhijklmnopqrstuvwxyz01234567=='
  const raw = '主人看：Cookie: hdr_leak_1，cookie=ck_leak_2 SESSDATA=sd_leak_3 csrf=cf_leak_4 token=tk_leak_5 access_key=ak_leak_6 authorization=Bearer au_leak_8 msToken=ms_leak_9 ttwid=tt_leak_10 sessionid=si_leak_11 Bearer br_leak_12 长串 ticket=' + hex + ' 和 sign=' + b64 + '。'
  const r = await notify.owner({ text: raw, kind: 'fallback', dedupeKey: 'fallback:redact' })
  assert.equal(r.notified, true)
  assert.equal(calls.length, 1)
  const sent = calls[0].text
  assert.equal(calls[0].env.chatId, '10001')
  for (const sec of ['hdr_leak_1', 'ck_leak_2', 'sd_leak_3', 'cf_leak_4', 'tk_leak_5', 'ak_leak_6', 'au_leak_8', 'ms_leak_9', 'tt_leak_10', 'si_leak_11', 'br_leak_12', hex, b64]) {
    assert.ok(!sent.includes(sec), '主人通知不应含敏感串：' + sec)
  }
  assert.ok(sent.includes('主人看：'))
  assert.ok(sent.includes('Cookie: ***'))
  assert.ok(sent.includes('cookie=***'))
  assert.ok(sent.includes('SESSDATA=***'))
  assert.ok(sent.includes('csrf=***'))
  assert.ok(sent.includes('token=***'))
  assert.ok(sent.includes('access_key=***'))
  assert.ok(sent.includes('authorization=***'))
  assert.ok(sent.includes('Bearer ***'))
  assert.ok(sent.includes('msToken=***'))
  assert.ok(sent.includes('ttwid=***'))
  assert.ok(sent.includes('sessionid=***'))
  assert.ok(sent.includes('***'))
  // 正常文案原样保留
  const p = await notify.owner({ text: '正常通知：B站 评论 失败，请主人看看～', dedupeKey: 'fallback:redact-2' })
  assert.equal(p.notified, true)
  assert.ok(calls[1].text.includes('正常通知：B站 评论 失败，请主人看看～'))
})

test('owner() 并发同 dedupeKey 只发一次：在发中的等待者拿到同一结果（deduped），失败/抛错大家一并 settle 并落 failed 记录、不卡死后续', async () => {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  const config = { platform: 'qq', instance: 'bot-inst', self: '555000', owner: '10001', notifyOwnerOnBlock: true, notifyCooldownHours: 24, quietStart: '23:00', quietEnd: '08:00' }
  const calls = []
  let gate = null
  let mode = 'ok'
  const router = {
    async replyText(env, text) {
      calls.push({ env, text })
      if (gate) await gate
      if (mode === 'throw') throw new Error('boom')
      if (mode === 'fail') return { ok: false, reason: 'NO_TRANSPORT' }
      return { ok: true, receipt: { id: 'm_' + calls.length } }
    },
  }
  const notify = createNotify({ config, clock, store, router })
  const tick = () => new Promise((r) => setTimeout(r, 5))
  let release = null

  // 1) 三个并发同 key：只发一次，其余等同一结果并标 deduped
  gate = new Promise((r) => { release = r })
  const p1 = notify.owner({ text: '并发通知一', dedupeKey: 'fallback:race-1' })
  const p2 = notify.owner({ text: '并发通知一', dedupeKey: 'fallback:race-1' })
  const p3 = notify.owner({ text: '并发通知一', dedupeKey: 'fallback:race-1' })
  await tick()
  assert.equal(calls.length, 1, '在发中只发一次')
  release(); gate = null
  const [a, b, c] = await Promise.all([p1, p2, p3])
  assert.equal(a.notified, true); assert.equal(a.deduped, false); assert.deepEqual(a.receipt, { id: 'm_1' })
  assert.equal(b.notified, true); assert.equal(b.deduped, true); assert.deepEqual(b.receipt, { id: 'm_1' })
  assert.equal(c.notified, true); assert.equal(c.deduped, true); assert.deepEqual(c.receipt, { id: 'm_1' })
  assert.equal(calls.length, 1)
  // 发完之后再来同 key：从存储去重，仍 deduped
  const after = await notify.owner({ text: '并发通知一', dedupeKey: 'fallback:race-1' })
  assert.equal(after.notified, true); assert.equal(after.deduped, true); assert.equal(calls.length, 1)
  assert.equal(store.snapshot().notices.ownerSent['fallback:race-1'].linkDelivered, true)

  // 2) 并发中返送失败：大家一并 settle 为 notified:false；R9 如实落 failed 记录，之后同 key 不重发
  gate = new Promise((r) => { release = r })
  mode = 'fail'
  const q1 = notify.owner({ text: '并发通知二', dedupeKey: 'fallback:race-2' })
  const q2 = notify.owner({ text: '并发通知二', dedupeKey: 'fallback:race-2' })
  await tick()
  assert.equal(calls.length, 2)
  release(); gate = null
  const [f1, f2] = await Promise.all([q1, q2])
  assert.equal(f1.notified, false); assert.equal(f1.reason, 'NO_TRANSPORT')
  assert.equal(f2.notified, false); assert.equal(f2.reason, 'NO_TRANSPORT')
  const race2 = store.snapshot().notices.ownerSent['fallback:race-2']
  assert.equal(race2.failed, true)
  assert.equal(race2.linkDelivered, false)
  mode = 'ok'
  const retry = await notify.owner({ text: '并发通知二', dedupeKey: 'fallback:race-2' })
  assert.equal(retry.notified, false); assert.equal(retry.deduped, true); assert.equal(retry.failed, true)
  assert.equal(calls.length, 2)

  // 3) 并发中路由抛错：不冒泡、不卡死后续同 key，同样落 failed 记录且不重发
  gate = new Promise((r) => { release = r })
  mode = 'throw'
  const t1 = notify.owner({ text: '并发通知三', dedupeKey: 'fallback:race-3' })
  const t2 = notify.owner({ text: '并发通知三', dedupeKey: 'fallback:race-3' })
  await tick()
  assert.equal(calls.length, 3)
  release(); gate = null
  const [e1, e2] = await Promise.all([t1, t2])
  assert.equal(e1.notified, false); assert.equal(e1.reason, 'send-failed')
  assert.equal(e2.notified, false); assert.equal(e2.reason, 'send-failed')
  assert.equal(store.snapshot().notices.ownerSent['fallback:race-3'].failed, true)
  mode = 'ok'
  const again = await notify.owner({ text: '并发通知三', dedupeKey: 'fallback:race-3' })
  assert.equal(again.notified, false); assert.equal(again.deduped, true)
  assert.equal(calls.length, 3)

  // 4) 无 dedupeKey：并发各自发，不串行
  gate = new Promise((r) => { release = r })
  const n1 = notify.owner({ text: '无键甲' })
  const n2 = notify.owner({ text: '无键乙' })
  await tick()
  assert.equal(calls.length, 5, '无去重键各自发送')
  release(); gate = null
  const [x1, x2] = await Promise.all([n1, n2])
  assert.equal(x1.notified, true); assert.equal(x2.notified, true)
  assert.equal(calls.length, 5)
})

test('owner() B8：多条超长链接逐条单发，全部送达才 linkDelivered=true，失败/截断逐条如实', async () => {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  const calls = []
  let failAt = -1
  const router = {
    async replyText(env, text) {
      calls.push(text)
      if (calls.length === failAt) return { ok: false, reason: 'NO_TRANSPORT' }
      return { ok: true, receipt: { id: 'm_' + calls.length } }
    },
  }
  const config = { platform: 'qq', instance: 'bi', self: '555', owner: '10001', quietStart: '00:00', quietEnd: '00:00' }
  const notify = createNotify({ config, clock, store, router })
  const link1 = 'https://www.bilibili.com/video/BV1aa411c7mA?x=' + 'a'.repeat(900)
  const link2 = 'https://www.bilibili.com/video/BV1bb411c7mB?x=' + 'b'.repeat(900)

  const r1 = await notify.owner({ text: '说明\n原链接：' + link1 + '\n中间说明\n原链接：' + link2 + '\n结尾', dedupeKey: 'fallback:b8-ok' })
  assert.equal(r1.notified, true)
  assert.equal(calls.length, 3, '正文一条 + 每条超长链接各一条')
  assert.equal(calls[1], link1)
  assert.equal(calls[2], link2)
  assert.equal(r1.linkDelivered, true)
  assert.deepEqual(r1.links, [{ url: link1, delivered: true }, { url: link2, delivered: true }])
  assert.deepEqual(store.snapshot().notices.ownerSent['fallback:b8-ok'].links, r1.links)

  failAt = calls.length + 2 // 下一条通知：正文成功，第一条链接发送失败
  const r2 = await notify.owner({ text: '说明\n原链接：' + link1 + '\n中间说明\n原链接：' + link2, dedupeKey: 'fallback:b8-link-fail' })
  assert.equal(r2.notified, true)
  assert.equal(r2.linkDelivered, false, '有一条链接没送到就不能说完整送达')
  assert.equal(r2.linkFailed, 'NO_TRANSPORT')
  assert.deepEqual(r2.links, [{ url: link1, delivered: false }, { url: link2, delivered: false }])
  const rec2 = store.snapshot().notices.ownerSent['fallback:b8-link-fail']
  assert.equal(rec2.linkDelivered, false)
  assert.deepEqual(rec2.links, r2.links)

  const huge = 'https://www.bilibili.com/video/BV1cc411c7mC?x=' + 'c'.repeat(9000)
  const before = calls.length
  const r3 = await notify.owner({ text: '说明\n原链接：' + huge, dedupeKey: 'fallback:b8-trunc' })
  assert.equal(r3.notified, true)
  assert.equal(calls.length, before + 2)
  assert.equal(r3.linkDelivered, false)
  assert.equal(r3.linkTruncated, true)
  // N2：按 UTF-8 字节截到 8KB，links[].url 与实际发出、落盘的都必须是截断后的值，并标 truncated。
  const cut = r3.links[0].url
  assert.equal(r3.links[0].truncated, true)
  assert.equal(r3.links[0].delivered, false)
  assert.equal(Buffer.byteLength(cut, 'utf8') <= 8192, true)
  assert.equal(Buffer.byteLength(huge, 'utf8') > 8192, true)
  assert.equal(cut.startsWith('https://www.bilibili.com/video/BV1cc411c7mC?x=cc'), true)
  assert.equal(huge.startsWith(cut), true)
  assert.equal(cut.length, 8192, '纯 ASCII 链接按字节截到 8192')
  assert.equal(calls[before + 1], cut, '实际发出的链接就是截断后的值')
  assert.deepEqual(r3.links, [{ url: cut, delivered: false, truncated: true }])
  assert.deepEqual(store.snapshot().notices.ownerSent['fallback:b8-trunc'].links, r3.links)
})

test('owner() N2：8KB 上限按 UTF-8 字节计，中文/emoji 多字节链接截在码点边界且不超限', async () => {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  const calls = []
  const router = { async replyText(env, text) { calls.push(text); return { ok: true, receipt: { id: 'm_' + calls.length } } } }
  const config = { platform: 'qq', instance: 'bi', self: '555', owner: '10001', quietStart: '00:00', quietEnd: '00:00' }
  const notify = createNotify({ config, clock, store, router })
  // 全角中文 3 字节 + emoji 4 字节：按码点算 8000 字看似没超，按字节已远超 8KB。
  const raw = 'https://www.bilibili.com/video/BV1dd411c7mD?x=' + '鱼'.repeat(3000) + '😀'.repeat(100)
  assert.equal([...raw].length < 8192, true)
  assert.equal(Buffer.byteLength(raw, 'utf8') > 8192, true)
  const r = await notify.owner({ text: '说明\n原链接：' + raw, dedupeKey: 'fallback:b8-utf8' })
  assert.equal(r.notified, true)
  assert.equal(r.linkTruncated, true)
  const cut = r.links[0].url
  assert.equal(r.links[0].truncated, true)
  assert.equal(r.links[0].delivered, false)
  assert.equal(Buffer.byteLength(cut, 'utf8') <= 8192, true)
  assert.equal(Buffer.byteLength(cut, 'utf8') > 8192 - 4, true, '尽量贴近上限，不是按字符数截')
  assert.equal(cut.includes('\uFFFD'), false, '不产生替换字符（没有切坏多字节）')
  assert.equal(raw.startsWith(cut), true)
  // 截断后从后往前能拼回的码点必须仍是原串前缀且不超 8192 字节。
  assert.equal(Buffer.byteLength(raw.slice(0, cut.length), 'utf8'), Buffer.byteLength(cut, 'utf8'))
  assert.equal(raw.slice(cut.length, cut.length + 1), '鱼', '下一个完整字符应超出上限')
  assert.equal(calls.includes(cut), true)
  assert.deepEqual(r.links, [{ url: cut, delivered: false, truncated: true }])
  const rec = store.snapshot().notices.ownerSent['fallback:b8-utf8']
  assert.deepEqual(rec.links, r.links)
})

test('owner() N3：发送 15s 超时按失败处理（不永久卡住、不假成功），并进入 B6 有限重试', async () => {
  const clock = fakeClock()
  const store = openStore({ file: null, clock })
  let hang = true
  let calls = 0
  const router = {
    replyText() {
      calls++
      if (hang) return new Promise(() => {}) // 永不返回：模拟宿主发送挂死
      return Promise.resolve({ ok: true, receipt: { id: 'm_ok' } })
    },
  }
  const config = { platform: 'qq', instance: 'bi', self: '555', owner: '10001', quietStart: '00:00', quietEnd: '00:00' }
  // 用 40ms 覆盖 15s 默认值，避免测试真等；默认值本身通过常量存在断言。
  const notify = createNotify({ config, clock, store, router, sendTimeoutMs: 40 })
  const t0 = Date.now()
  const r = await notify.owner({ text: '重启收口说明', kind: 'restart', dedupeKey: 'restart-timeout', retryable: true })
  const cost = Date.now() - t0
  assert.equal(r.notified, false)
  assert.equal(r.failed, true)
  assert.equal(r.reason, 'send-timeout')
  assert.equal(r.attempts, 1)
  assert.equal(cost < 2000, true, '超时后立即返回，不等挂死的 Promise')
  const rec = store.snapshot().notices.ownerSent['restart-timeout']
  assert.equal(rec.failed, true)
  assert.equal(rec.reason, 'send-timeout')
  assert.equal(rec.linkDelivered, false)
  assert.equal(rec.text, '重启收口说明', '失败正文留档供下次启动有限重试')
  // 后续恢复正常：B6 重试能成功，说明超时没把记录搞坏
  hang = false
  const retried = await notify.retryFailed('restart-')
  assert.equal(retried.tried, 1)
  assert.equal(retried.notified, 1)
  assert.equal(calls, 2)
})

test('owner() B6：重启收口通知失败可有限重试，成功后不再重复', async () => {
  const { notify, calls, store, setMode } = setup()
  const key = 'restart-job-1'
  setMode('fail')
  const first = await notify.owner({ text: '重启收口说明', kind: 'restart', dedupeKey: key, retryable: true })
  assert.equal(first.notified, false)
  assert.equal(first.failed, true)
  assert.equal(first.attempts, 1)
  const rec1 = store.snapshot().notices.ownerSent[key]
  assert.equal(rec1.failed, true)
  assert.equal(rec1.text, '重启收口说明', '失败正文留档供下次启动重试')

  // 进程内直调（没有 retryFailed）仍然被失败记录挡住，避免失败风暴中途反复打扰
  const blocked = await notify.owner({ text: '重启收口说明', kind: 'restart', dedupeKey: key, retryable: true })
  assert.equal(blocked.notified, false)
  assert.equal(blocked.deduped, true)
  assert.equal(calls.length, 0)

  // 下次启动：retryFailed 重试成功
  setMode('ok')
  const retried = await notify.retryFailed('restart-')
  assert.equal(retried.tried, 1)
  assert.equal(retried.notified, 1)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].text, '重启收口说明')
  const rec2 = store.snapshot().notices.ownerSent[key]
  assert.equal(rec2.failed, undefined)
  assert.equal(rec2.linkDelivered, true)

  // 再下一次启动：成功记录直接去重，不重发
  const again = await notify.retryFailed('restart-')
  assert.equal(again.tried, 0)
  assert.equal(calls.length, 1)
})

test('owner() B6：连续 3 次失败后停止自动重试，视图日志如实标注「通知失败」', async () => {
  const { notify, calls, store, setMode } = setup()
  const key = 'restart-job-2'
  setMode('fail')
  const a = await notify.owner({ text: '重启收口说明', kind: 'restart', dedupeKey: key, retryable: true })
  assert.equal(a.attempts, 1)
  const b = await notify.retryFailed('restart-')
  assert.equal(b.tried, 1)
  assert.equal(b.items[0].attempts, 2)
  assert.equal(b.items[0].exhausted, undefined)
  const c = await notify.retryFailed('restart-')
  assert.equal(c.tried, 1)
  assert.equal(c.items[0].attempts, 3)
  assert.equal(c.items[0].exhausted, true)
  assert.equal(c.exhausted, 1)
  const rec = store.snapshot().notices.ownerSent[key]
  assert.equal(rec.failed, true)
  assert.equal(rec.exhausted, true)
  assert.equal(rec.exhaustedNotified, true, 'N1：耗尽告警标记随第三次失败一起落盘')
  assert.equal(rec.attempts, 3)
  assert.equal(calls.length, 0, '全程没发出去，没有假成功')

  const view = await notify.view()
  const failedLogs = view.log.filter((l) => l.event === 'notify.failed')
  assert.equal(failedLogs.length, 1, '面板通知日志里只记一条通知失败')
  assert.match(failedLogs[0].text, /通知失败/)
  assert.match(failedLogs[0].text, /3 次/)

  // N1 第四次启动：已耗尽且已告警 → 直接跳过，不计 tried、不返回 items、不重复写日志/不重复告警
  const d = await notify.retryFailed('restart-')
  assert.equal(d.tried, 0)
  assert.equal(d.items.length, 0)
  assert.equal(d.exhausted, 0)
  assert.equal(calls.length, 0)
  const view2 = await notify.view()
  assert.equal(view2.log.filter((l) => l.event === 'notify.failed').length, 1)
  // 旧记录（已 exhausted 但没有 exhaustedNotified 标记）：首次遇到仍如实报一次，同时补写标记；再下一次跳过
  await store.transact((db) => { delete db.notices.ownerSent[key].exhaustedNotified; return true })
  const legacy = await notify.retryFailed('restart-')
  assert.equal(legacy.tried, 1)
  assert.equal(legacy.exhausted, 1)
  assert.equal(legacy.items[0].notified, false)
  assert.equal(legacy.items[0].exhausted, true)
  assert.equal(store.snapshot().notices.ownerSent[key].exhaustedNotified, true)
  const afterLegacy = await notify.retryFailed('restart-')
  assert.equal(afterLegacy.tried, 0)
  assert.equal(afterLegacy.items.length, 0)
  assert.equal(calls.length, 0)
})
