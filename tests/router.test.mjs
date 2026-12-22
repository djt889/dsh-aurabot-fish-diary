/** W9 router 离线测试：统一信封、原会话路由、真实回执、unknown 不重试、私聊审批保护。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPresenter } from '../lib/presenter/index.mjs'
import { createRouter, normalizeEnvelope, receiptIdOf, UNKNOWN_TEXT } from '../lib/router/index.mjs'
import { createFakeGateway } from './fixtures/inbound/fakes.mjs'

const config = { owner: '10001', platform: 'qq', instance: 'bot1', self: '10001' }
const clock = { now: () => 1000 }

const qqGroupEvent = {
  platform: 'qq', type: 'group', channelId: 'g-member', userId: '20002',
  bot: { id: 'bot1', selfId: 'qq-self' }, messageId: 'm1', text: 'hello', timestamp: 500,
}
const qqPrivateEvent = {
  platform: 'qq', type: 'private', userId: '10001', selfId: 'qq-self',
  bot: { id: 'bot1' }, messageId: 'm2', content: 'hi', timestamp: 501,
}
const biliEvent = {
  platform: 'bilibili', isDirect: true, userId: 'u-1', selfId: 'b-owner',
  messageId: 'm3', text: 'bili hi', timestamp: 600,
}
const douyinEvent = {
  platform: '抖音', type: 'private', userId: 'dy-peer', selfId: 'dy-self',
  messageId: 'm4', text: 'douyin hi', timestamp: 700,
}

function makeRouter(gateway, extra = {}) {
  return createRouter({ config: { ...config, ...(extra.config || {}) }, clock, presenter: createPresenter(), gateway, ...extra })
}

function done(intent, n, extra = {}) {
  return { status: 'done', requestId: `req-${n}`, action: intent.action, receipt: { id: `rcpt-${n}` }, ...extra }
}

test('router.normalizeEnvelope：QQ 群/私聊、B 站 DM、抖音 DM 统一成同一信封并保留原会话', () => {
  const router = makeRouter(createFakeGateway())
  const qqGroup = router.envelopeFromEvent(qqGroupEvent)
  assert.equal(qqGroup.platform, 'qq')
  assert.equal(qqGroup.kind, 'group')
  assert.equal(qqGroup.botId, 'bot1')
  assert.equal(qqGroup.selfId, 'qq-self')
  assert.equal(qqGroup.chatId, 'g-member')
  assert.equal(qqGroup.senderId, '20002')
  assert.equal(qqGroup.messageId, 'm1')
  assert.equal(qqGroup.text, 'hello')
  assert.equal(qqGroup.at, 500)
  assert.equal(qqGroup.senderRole, 'unknown')
  assert.deepEqual(router.targetOf(qqGroup), {
    platform: 'qq', kind: 'group', botId: 'bot1', selfId: 'qq-self', chatId: 'g-member', messageId: 'm1',
  })

  const qqPrivate = router.envelopeFromEvent(qqPrivateEvent)
  assert.equal(qqPrivate.kind, 'private')
  assert.equal(qqPrivate.chatId, '10001')
  assert.equal(qqPrivate.senderId, '10001')
  assert.equal(qqPrivate.at, 501)
  assert.equal(router.targetOf(qqPrivate).kind, 'private')

  const bili = router.envelopeFromEvent(biliEvent)
  assert.equal(bili.platform, 'bili')
  assert.equal(bili.kind, 'dm')
  assert.equal(bili.chatId, 'u-1')
  assert.equal(bili.senderId, 'u-1')
  assert.equal(bili.selfId, 'b-owner')
  assert.equal(bili.site, 'bili')
  assert.equal(router.targetOf(bili).platform, 'bili')
  assert.equal(router.targetOf(bili).chatId, 'u-1')

  const dy = router.envelopeFromEvent(douyinEvent)
  assert.equal(dy.platform, 'douyin')
  assert.equal(dy.kind, 'dm')
  assert.equal(dy.chatId, 'dy-peer')
  assert.equal(dy.selfId, 'dy-self')
  assert.equal(dy.site, 'douyin')
  assert.equal(router.targetOf(dy).chatId, 'dy-peer')

  // 已有信封被再次归一化保持幂等
  assert.deepEqual(normalizeEnvelope(bili, 999), bili)
  // 裸信封可直接给 targetOf
  assert.equal(router.targetOf({ platform: 'douyin', kind: 'dm', chatId: 'p', senderId: 'p', selfId: 's' }).chatId, 'p')
  // 时间缺失用注入 clock，不直接取系统时间
  assert.equal(router.envelopeFromEvent({ platform: 'qq', type: 'group', channelId: 'g', userId: 'u', messageId: 'x', text: '' }).at, 1000)
  assert.throws(() => router.envelopeFromEvent({ platform: 'unknown', userId: 'u' }), (e) => e.code === 'INVALID_INPUT')
  assert.throws(() => normalizeEnvelope(null), (e) => e.code === 'INVALID_INPUT')
  assert.throws(() => router.envelopeFromEvent({ platform: 'qq', type: 'group', userId: 'u' }), (e) => e.code === 'INVALID_INPUT')
})

test('router.normalizeEnvelope：入站时间缺失/非法/atKnown:false → atKnown:false（at 填注入时钟）；合法时间不添字段；回信 origin 原样透传', async () => {
  const router = makeRouter(createFakeGateway())
  // 缺时间戳：at 填注入 clock，同时记 atKnown:false（不能当成真实入站时间）
  const noAt = router.envelopeFromEvent({ platform: 'qq', type: 'group', channelId: 'g', userId: 'u', messageId: 'x', text: '' })
  assert.equal(noAt.at, 1000)
  assert.equal(noAt.atKnown, false)
  // 非法时间戳（0/负/NaN/非数字/空）同样 atKnown:false
  for (const bad of [0, -5, NaN, 'abc', null, undefined]) {
    const e = normalizeEnvelope({ platform: 'bilibili', userId: 'u-1', selfId: 'b-owner', messageId: 'm3', text: 'hi', timestamp: bad }, 2000)
    assert.equal(e.at, 2000, String(bad)); assert.equal(e.atKnown, false, String(bad))
  }
  // 显式 atKnown:false：即使带可用 at 也保持不可信
  const forced = normalizeEnvelope({ platform: 'bilibili', isDirect: true, userId: 'u-1', selfId: 'b-owner', messageId: 'm3', text: 'hi', at: 777, atKnown: false }, 2000)
  assert.equal(forced.at, 2000, '不可信的时间戳不能当入站时间用，at 换成处理时刻'); assert.equal(forced.atKnown, false)
  // 已是 atKnown:false 的信封再归一化仍保持（幂等不丢标记）
  const again = normalizeEnvelope(forced, 3000)
  assert.equal(again.at, 3000); assert.equal(again.atKnown, false)
  assert.equal(router.targetOf(again).chatId, 'u-1')
  // 合法时间戳：不带 atKnown 字段（只在不可信时出现否定标记）
  const ok = router.envelopeFromEvent(biliEvent)
  assert.equal(ok.at, 600)
  assert.equal('atKnown' in ok, false)
  assert.equal(ok.atKnown, undefined)

  // origin 透传：平台把回信交给网关时，origin.atKnown:false 必须在
  const fg = createFakeGateway()
  const r2 = makeRouter(fg)
  await r2.replyText(noAt, 'hi')
  assert.equal(fg.calls.length, 1)
  assert.equal(fg.calls[0].origin.atKnown, false)
  assert.equal(fg.calls[0].origin.at, 1000)
  await r2.replyText(router.envelopeFromEvent(qqGroupEvent), 'hi')
  assert.equal(fg.calls.length, 2)
  assert.equal(fg.calls[1].origin.atKnown, undefined)
  assert.equal('atKnown' in fg.calls[1].origin, false)
})

test('router.replyText：QQ 群/私聊走 share、平台私信走 dmReply，回执带 requestId 与目标平台', async () => {
  const gw = createFakeGateway(done)
  const router = makeRouter(gw)
  const env = router.envelopeFromEvent(qqGroupEvent)
  const r = await router.replyText(env, '你好 <b>x</b>')
  assert.equal(r.ok, true)
  assert.equal(r.receipt, 'rcpt-1')
  assert.equal(r.requestId, 'req-1')
  assert.equal(r.platform, 'qq')
  assert.deepEqual(r.target, router.targetOf(env))
  assert.equal(gw.calls.length, 1)
  const call = gw.calls[0]
  assert.equal(call.action, 'share')
  assert.equal(call.actor.userId, '20002')
  assert.equal(call.actor.role, 'unknown')
  assert.equal(call.actor.groupId, 'g-member')
  assert.equal(call.origin.kind, 'group')
  assert.equal(call.origin.chatId, 'g-member')
  assert.equal(call.origin.messageId, 'm1')
  assert.equal(call.target.platform, 'qq')
  assert.equal(call.target.kind, 'group')
  assert.equal(call.target.chatId, 'g-member')
  assert.equal(call.payload.purpose, 'reply')
  assert.equal(call.payload.text, '你好 x')
  assert.equal(call.payload.element, call.payload.text)
  assert.equal(typeof call.idempotencyKey, 'string')
  assert.ok(call.idempotencyKey.length > 10)

  // 同一来源消息 + 同一内容重放，幂等键稳定
  const again = await router.replyText(env, '你好 <b>x</b>')
  assert.equal(gw.calls[1].idempotencyKey, call.idempotencyKey)
  assert.equal(again.ok, true)

  // QQ 私聊仍回原私聊，动作同为 share（但目标 kind=private）
  const qp = router.envelopeFromEvent(qqPrivateEvent)
  const rp = await router.replyText(qp, '私聊回复')
  assert.equal(rp.ok, true)
  assert.equal(gw.calls[2].action, 'share')
  assert.equal(gw.calls[2].target.kind, 'private')
  assert.equal(gw.calls[2].target.chatId, '10001')

  // B 站/抖音私信走 dmReply，目标平台各自原会话
  const bili = router.envelopeFromEvent(biliEvent)
  const rb = await router.replyText(bili, 'bili 回复')
  assert.equal(rb.ok, true)
  assert.equal(rb.platform, 'bili')
  assert.equal(gw.calls[3].action, 'dmReply')
  assert.equal(gw.calls[3].target.platform, 'bili')
  assert.equal(gw.calls[3].target.chatId, 'u-1')

  const dy = router.envelopeFromEvent(douyinEvent)
  const rd = await router.replyText(dy, '抖音回复')
  assert.equal(rd.ok, true)
  assert.equal(rd.platform, 'douyin')
  assert.equal(gw.calls[4].action, 'dmReply')
  assert.equal(gw.calls[4].target.platform, 'douyin')
  assert.equal(gw.calls[4].target.chatId, 'dy-peer')

  // 空文本不发送
  const empty = await router.replyText(env, '   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.reason, 'INVALID_INPUT')
  assert.equal(gw.calls.length, 5)
})

test('router.replyVideo：QQ 卡片/文本走 share、平台私信走 dmSendVideo（B 站 DM 强制文本：标题+UP+链接）；卡片未发出才降级文本，unknown 不重发', async () => {
  const cardPresenter = createPresenter({ card: (v) => ({ type: 'video', url: v.url, title: v.title }) })
  // 1) B 站私信：web 发信只支持文字/图片，视频卡片发不了 → 即使有卡片构造器也强制文本（标题+UP+链接）
  let gw = createFakeGateway(done)
  let router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  let env = router.envelopeFromEvent(biliEvent)
  let r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题', author: 'UP', url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'text')
  assert.equal(gw.calls.length, 1)
  assert.equal(gw.calls[0].action, 'dmSendVideo')
  assert.equal(gw.calls[0].payload.kind, 'text')
  assert.equal(gw.calls[0].payload.card, undefined)
  assert.equal(gw.calls[0].payload.title, '视频标题')
  assert.equal(gw.calls[0].payload.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.match(gw.calls[0].payload.text, /视频标题/)
  assert.match(gw.calls[0].payload.text, /作者：UP/)
  assert.match(gw.calls[0].payload.text, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)

  // 1b) QQ 群：宿主卡片构造器注入时仍可发原生卡片（走 share）
  gw = createFakeGateway(done)
  router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  env = router.envelopeFromEvent(qqGroupEvent)
  r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题', author: 'UP', url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'card')
  assert.equal(gw.calls.length, 1)
  assert.equal(gw.calls[0].action, 'share')
  assert.equal(gw.calls[0].payload.kind, 'card')
  assert.equal(gw.calls[0].payload.card.type, 'video')
  assert.equal(gw.calls[0].payload.title, '视频标题')

  // 2) 抖音始终文本，动作 dmSendVideo
  gw = createFakeGateway(done)
  router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  env = router.envelopeFromEvent(douyinEvent)
  r = await router.replyVideo(env, { site: 'douyin', url: 'https://www.douyin.com/video/7300000000000000001', title: '抖音视频', author: '作者' })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'text')
  assert.equal(gw.calls[0].action, 'dmSendVideo')
  assert.equal(gw.calls[0].payload.kind, 'text')

  // 3) QQ 群：卡片明确失败（failed）才第二次发文本链接
  const responses = [
    { status: 'failed', requestId: 'req-a', action: 'share', reason: { code: 'CARD_UNSUPPORTED', message: '无卡片' } },
    done({ action: 'share' }, 2),
  ]
  gw = createFakeGateway((intent) => responses.shift())
  router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  env = router.envelopeFromEvent(qqGroupEvent)
  r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题' })
  assert.equal(r.ok, true)
  assert.equal(r.via, 'text')
  assert.equal(r.degraded, true)
  assert.equal(r.cardFailure, 'CARD_UNSUPPORTED')
  assert.equal(r.receipt, 'rcpt-2')
  assert.equal(gw.calls.length, 2)
  assert.equal(gw.calls[0].action, 'share')
  assert.equal(gw.calls[0].payload.kind, 'card')
  assert.equal(gw.calls[1].action, 'share')
  assert.equal(gw.calls[1].payload.kind, 'text')
  assert.match(gw.calls[1].payload.text, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
  assert.notEqual(gw.calls[0].idempotencyKey, gw.calls[1].idempotencyKey)

  // 4) 第一次返回 unknown：绝不降级重发，只调用一次
  gw = createFakeGateway(() => ({ status: 'unknown', requestId: 'req-u', action: 'share', reason: { code: 'UNKNOWN_SENT' } }))
  router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题' })
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)
  assert.equal(r.uncertain, true)
  assert.equal(r.via, 'card')
  assert.equal(r.message, UNKNOWN_TEXT)
  assert.equal(gw.calls.length, 1)

  // 5) 第一次 blocked/pending：也不降级重发
  gw = createFakeGateway(() => ({ status: 'blocked', requestId: 'req-b', action: 'share', reason: { code: 'WRITE_DISABLED', message: '自动分享未开启' } }))
  router = createRouter({ config, clock, presenter: cardPresenter, gateway: gw })
  r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'WRITE_DISABLED')
  assert.equal(gw.calls.length, 1)

  // 6) 文本模式第一次 failed：不重发
  gw = createFakeGateway(() => ({ status: 'failed', requestId: 'req-f', action: 'share', reason: { code: 'FAILED' } }))
  router = createRouter({ config, clock, presenter: createPresenter(), gateway: gw })
  r = await router.replyVideo(env, { site: 'bili', bvid: 'BV1xx411c7mD', title: '视频标题' })
  assert.equal(r.ok, false)
  assert.equal(gw.calls.length, 1)
})

test('router 回执：缺回执/unknown/抛错一律 unknown，不算已发、不重试', async () => {
  const env = normalizeEnvelope(biliEvent, 0)
  // done 但无回执
  let gw = createFakeGateway((intent) => ({ status: 'done', requestId: 'req-1', action: intent.action }))
  let router = makeRouter(gw)
  let r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)
  assert.equal(r.reason, 'UNKNOWN_SENT')
  assert.equal(r.message, UNKNOWN_TEXT)
  assert.equal(r.requestId, 'req-1')
  assert.equal(gw.calls.length, 1)

  // done 但回执是模拟/排队/空串
  for (const bad of [{ id: 'simulate-1' }, { id: 'queued-2' }, { id: '' }, { id: 'failed' }, { ok: false, id: 'x' }, { status: 'queued', id: 'x' }]) {
    gw = createFakeGateway((intent) => ({ status: 'done', requestId: 'req-x', action: intent.action, receipt: bad }))
    router = makeRouter(gw)
    r = await router.replyText(env, 'hi')
    assert.equal(r.ok, false, JSON.stringify(bad))
    assert.equal(r.unknown, true)
    assert.equal(gw.calls.length, 1)
  }

  // gateway 返回 unknown
  gw = createFakeGateway((intent) => ({ status: 'unknown', requestId: 'req-2', action: intent.action, reason: { code: 'PLATFORM_TIMEOUT', message: '' } }))
  router = makeRouter(gw)
  r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)
  assert.equal(r.reason, 'PLATFORM_TIMEOUT')
  assert.equal(r.message, UNKNOWN_TEXT)
  assert.equal(gw.calls.length, 1)

  // gateway 抛普通异常（可能已发出）
  gw = createFakeGateway(() => { throw new Error('socket hang up') })
  router = makeRouter(gw)
  r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)
  assert.equal(r.message, UNKNOWN_TEXT)
  assert.equal(gw.calls.length, 1)

  // gateway 明确 sent:false 的失败/不支持
  gw = createFakeGateway(() => { const e = new Error('抖音网页端没有评论入口'); e.code = 'PLATFORM_UNSUPPORTED'; e.sent = false; throw e })
  router = makeRouter(gw)
  r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.unknown, undefined)
  assert.equal(r.reason, 'PLATFORM_UNSUPPORTED')
  assert.equal(r.definitelyNotSent, true)
  assert.equal(gw.calls.length, 1)

  // gateway blocked/rejected 带原因，不重试
  for (const status of ['blocked', 'rejected', 'pending']) {
    gw = createFakeGateway((intent) => ({ status, requestId: 'req-3', action: intent.action, reason: { code: 'NEED_APPROVAL', message: '等待主人' } }))
    router = makeRouter(gw)
    r = await router.replyText(env, 'hi')
    assert.equal(r.ok, false)
    assert.equal(r.reason, 'NEED_APPROVAL')
    assert.equal(r.message, '等待主人')
    assert.equal(gw.calls.length, 1)
  }

  // 没有网关 / 未注册
  router = makeRouter(null)
  r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'GATEWAY_UNAVAILABLE')
  gw = createFakeGateway(() => { const e = new Error('not implemented'); e.code = 'NOT_IMPLEMENTED'; throw e })
  router = makeRouter(gw)
  r = await router.replyText(env, 'hi')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'GATEWAY_UNAVAILABLE')
  assert.equal(gw.calls.length, 1)
})

test('router.receiptIdOf：只认可信真实消息号', () => {
  assert.equal(receiptIdOf({ id: 'm1' }), 'm1')
  assert.equal(receiptIdOf({ message_id: 'abc' }), 'abc')
  assert.equal(receiptIdOf({ receipt: { id: 'rr' } }), 'rr')
  assert.equal(receiptIdOf(42), '42')
  assert.equal(receiptIdOf(['a', 'b']), 'a')
  assert.equal(receiptIdOf({ status: 'done', receipt: { id: 'z' } }), 'z')
  for (const bad of [null, undefined, '', '  ', 'simulate-1', 'queued-1', 'failed', 'unknown', 0, -1, false, true, {}, { id: '' }, { id: 'sim_x' }, { ok: false, id: 'x' }, { simulated: true, id: 'x' }, { status: 'queued', id: 'x' }, { error: 'boom', id: 'x' }, { id: 'queue-later' }]) {
    assert.equal(receiptIdOf(bad), null, JSON.stringify(bad))
  }
})

test('router 私聊审批保护：群/平台私信永远拿不到审批内容，主人私聊可直连或走网关', async () => {
  // 群消息标 privateOnly 被拒
  let gw = createFakeGateway(done)
  let router = makeRouter(gw)
  const groupEnv = router.envelopeFromEvent(qqGroupEvent)
  let r = await router.replyText(groupEnv, '审批单', { privateOnly: true })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'PRIVATE_ONLY')
  assert.equal(gw.calls.length, 0)

  // replyApproval 对群/对非主人私聊都拒绝
  r = await router.replyApproval(groupEnv, { id: 'job-1', action: 'like', target: { site: 'bili', bvid: 'BV1xx411c7mD' } })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'PRIVATE_ONLY')
  assert.equal(gw.calls.length, 0)

  const biliEnv = router.envelopeFromEvent(biliEvent)
  r = await router.replyApproval(biliEnv, { id: 'job-1', action: 'like', target: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'PRIVATE_ONLY')

  const otherPrivate = router.envelopeFromEvent({ platform: 'qq', type: 'private', userId: '99999', bot: { id: 'bot1' }, messageId: 'm9', text: 'hi' })
  r = await router.replyApproval(otherPrivate, { id: 'job-1', action: 'like', target: 'x' })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'OWNER_ONLY')
  assert.equal(gw.calls.length, 0)

  // 主人私聊：有直连 transport 时直连发，且目标就是主人 QQ 私聊
  const sent = []
  const transport = async (target, payload) => {
    sent.push({ target, payload })
    return { id: `direct-${sent.length}` }
  }
  router = makeRouter(gw, { transport })
  const ownerEnv = router.envelopeFromEvent(qqPrivateEvent)
  r = await router.replyApproval(ownerEnv, { id: 'job-2', action: 'comment', target: { site: 'douyin', url: 'https://www.douyin.com/video/7300000000000000001' }, payload: { text: '好看' }, expiresAt: Date.UTC(2026, 11, 19, 10, 0, 0) })
  assert.equal(r.ok, true)
  assert.equal(r.receipt, 'direct-1')
  assert.equal(r.kind, 'approval')
  assert.equal(r.jobId, 'job-2')
  assert.equal(sent.length, 1)
  assert.equal(sent[0].target.platform, 'qq')
  assert.equal(sent[0].target.kind, 'private')
  assert.equal(sent[0].target.chatId, '10001')
  assert.equal(sent[0].target.botId, 'bot1')
  assert.match(sent[0].payload.text, /单号：job-2/)
  assert.match(sent[0].payload.text, /动作：评论/)
  assert.match(sent[0].payload.text, /内容：好看/)
  assert.match(sent[0].payload.text, /到期：2026-12-19 18:00（北京时间）/)
  assert.equal(gw.calls.length, 0)

  // 没有 transport 时主人审批单走 gateway share，目标仍是主人私聊
  router = makeRouter(gw)
  r = await router.replyApproval(ownerEnv, { id: 'job-3', action: 'like', target: 'x' })
  assert.equal(r.ok, true)
  assert.equal(r.receipt, 'rcpt-1')
  assert.equal(gw.calls.length, 1)
  assert.equal(gw.calls[0].action, 'share')
  assert.equal(gw.calls[0].target.kind, 'private')
  assert.equal(gw.calls[0].target.chatId, '10001')
  assert.equal(gw.calls[0].payload.purpose, 'approval')
})

test('router 主人提醒与直连回执校验：发主人私聊，缺回执仍判 unknown；setTransport 可注入', async () => {
  const sent = []
  let router = makeRouter(createFakeGateway(done), {
    transport: async (target, payload) => {
      sent.push({ target, payload })
      return 77
    },
  })
  let r = await router.sendOwnerNotice('登录失效啦，主人')
  assert.equal(r.ok, true)
  assert.equal(r.receipt, '77')
  assert.equal(sent.length, 1)
  assert.deepEqual(sent[0].target, { platform: 'qq', kind: 'private', chatId: '10001', botId: 'bot1', selfId: '10001' })
  assert.equal(sent[0].payload.text, '登录失效啦，主人')

  // 缺回执 -> unknown，不算成功
  router = makeRouter(createFakeGateway(done), { transport: async () => ({}) })
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'hi', { direct: true })
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)
  assert.equal(r.message, UNKNOWN_TEXT)

  // 模拟/排队回执 -> unknown
  router = makeRouter(createFakeGateway(done), { transport: async () => ({ id: 'simulate-x' }) })
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'hi', { direct: true })
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)

  // transport 抛错 -> unknown；明确 sent:false -> 失败
  router = makeRouter(createFakeGateway(done), { transport: async () => { throw new Error('boom') } })
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'hi', { direct: true })
  assert.equal(r.ok, false)
  assert.equal(r.unknown, true)

  router = makeRouter(createFakeGateway(done), { transport: async () => { const e = new Error('拒绝'); e.code = 'REFUSED'; e.sent = false; throw e } })
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'hi', { direct: true })
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'REFUSED')
  assert.equal(r.unknown, undefined)

  // 未配置主人 -> NO_OWNER
  router = makeRouter(createFakeGateway(done), { config: { owner: '' } })
  r = await router.sendOwnerNotice('hi')
  assert.equal(r.ok, false)
  assert.equal(r.reason, 'NO_OWNER')

  // preferDirect 没有 transport 时走网关；setTransport 之后直连并绕过网关
  const gw = createFakeGateway(done)
  router = makeRouter(gw)
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'fallback', { preferDirect: true, purpose: 'fallback' })
  assert.equal(r.ok, true)
  assert.equal(gw.calls.length, 1)
  router.setTransport(async () => ({ id: 'direct-9' }))
  r = await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'fallback', { preferDirect: true, purpose: 'fallback' })
  assert.equal(r.ok, true)
  assert.equal(r.receipt, 'direct-9')
  assert.equal(gw.calls.length, 1)
})

test('R6：notify 的超长纯链接经直连不再被 2000 截断；普通正文仍按 2000 上限', async () => {
  const sent = []
  const router = makeRouter(createFakeGateway(done), {
    transport: async (target, payload) => { sent.push({ target, payload }); return 'id-' + sent.length },
  })
  const privateEnv = normalizeEnvelope(qqPrivateEvent, 0)
  const link = 'https://www.bilibili.com/video/BV1xx411c7mD?x=' + 'x'.repeat(2100)
  assert.ok(link.length > 2000 && link.length < 8192)
  const r = await router.replyText(privateEnv, link, { direct: true, privateOnly: true, purpose: 'notify' })
  assert.equal(r.ok, true)
  assert.equal(sent.length, 1)
  assert.equal(sent[0].payload.text, link, '纯链接必须原样送达，不能被 2000 截断')

  // 普通正文仍限制 2000（超出加省略号）
  const longText = '说'.repeat(2500)
  await router.replyText(privateEnv, longText, { direct: true, privateOnly: true, purpose: 'notify' })
  assert.equal(sent[1].payload.text.length, 2000)
  assert.ok(sent[1].payload.text.endsWith('…'))

  // 超过 8KB 的纯链接按码点封顶到 8192，不切代理对
  const huge = 'https://www.bilibili.com/video/BV1yy411c7mE?x=' + '😀'.repeat(8300)
  await router.replyText(privateEnv, huge, { direct: true, privateOnly: true, purpose: 'notify' })
  const payloadText = sent[2].payload.text
  assert.equal(Array.from(payloadText).length, 8192)
  assert.equal(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(payloadText), false)
})

test('宿主 bots 直连：私聊用 sendPrivateMessage（OneBot 的 sendMessage 会当群号发），群聊仍走 sendMessage', async () => {
  const calls = []
  const bot = {
    id: 'bot1', platform: 'qq', selfId: '10001',
    async sendMessage(id, arg, opts) { calls.push(['group', id, opts?.proactive]); return { id: 'g' + calls.length } },
    async sendPrivateMessage(id, arg, opts) { calls.push(['private', id, opts?.proactive]); return { id: 'p' + calls.length } },
  }
  const router = makeRouter(createFakeGateway(done), { ctx: { bots: { get: () => bot, list: () => [bot] } } })
  const r = await router.sendOwnerNotice('抖音要验证码啦')
  assert.equal(r.ok, true)
  assert.deepEqual(calls[0], ['private', '10001', true])
  await router.replyText(normalizeEnvelope(qqGroupEvent, 0), 'hi', { direct: true })
  assert.deepEqual(calls[1], ['group', 'g-member', true])
})