/**
 * sharecenter（W10 / D02、D03、E09）：统一分享管理、主人确认、免打扰、回执、额度、
 * 跨平台去重/合并、订阅 highlights、最近分享上下文离线验收。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSharecenter } from '../lib/sharecenter/index.mjs'
import { schema } from '../lib/sharecenter/schema.mjs'
import { FishError, ERROR_CODES } from '../lib/core/errors.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { createFakeSchema } from './helpers/fake-schema.mjs'
import {
  freshDb, memoryStore, collectingBus, fakeGateway, OWNER, MEMBER, baseConfig, sampleVideo, groupTarget,
} from './fixtures/share/fakes.mjs'

function setup(overrides = {}, extra = {}) {
  const clock = extra.clock || fakeClock()
  const store = extra.store || memoryStore(freshDb())
  const gateway = extra.gateway || fakeGateway()
  const bus = extra.bus || collectingBus()
  const config = baseConfig(overrides)
  const sc = createSharecenter({ config, store, clock, gateway, bus, ...extra.deps })
  return { clock, store, gateway, bus, sc, config }
}

async function offered(sc, video = sampleVideo(), extra = {}) {
  return sc.offer({ video, ownerId: OWNER.userId, scopeKey: 'scope-a', reason: '看起来很有意思', proposedTargets: [groupTarget('30001')], ...extra })
}

function fixedVideo(site, id, overrides = {}) {
  return site === 'bili'
    ? { site: 'bili', url: `https://www.bilibili.com/video/${id}`, title: '深海奇遇记', author: '海风观察', ...overrides }
    : { site: 'douyin', url: `https://www.douyin.com/video/${id}`, title: '深夜食堂复刻', author: '阿宽', ...overrides }
}

test('sharecenter：schema 默认安全（autoShare=false / requireOwnerConfirm=true / shareDaily=3 / shareChannels=[QQ]）', () => {
  const fields = schema(createFakeSchema())
  assert.deepEqual(Object.keys(fields).sort(), ['autoShare', 'biliShareQQ', 'douyinShareQQ', 'requireOwnerConfirm', 'shareChannels', 'shareDaily'])
  assert.equal(fields.autoShare.meta.default, false)
  assert.equal(fields.requireOwnerConfirm.meta.default, true)
  assert.equal(fields.shareDaily.meta.default, 3)
})

test('autoShare 默认关：offer 直接 blocked，不落草稿、不调网关、不提醒', async () => {
  const router = { calls: [], async replyText(env, text) { this.calls.push({ env, text }); return { ok: true, receipt: 'm1' } } }
  const { sc, store, gateway, bus } = setup({ autoShare: false }, { deps: { router } })
  const res = await offered(sc)
  assert.equal(res.state, 'blocked')
  assert.equal(res.reason, 'AUTO_SHARE_DISABLED')
  assert.equal(res.id, '')
  assert.equal(Object.keys(store.raw.shares.items).length, 0)
  assert.equal(gateway.calls.length, 0)
  assert.equal(router.calls.length, 0)
  assert.deepEqual(bus.names(), [])
  assert.deepEqual(await sc.list(), [])
})

test('offer：silent / allowed:false → blocked；坏输入 → INVALID_INPUT；不落草稿', async () => {
  const { sc, store } = setup()
  assert.equal((await offered(sc, sampleVideo(), { silent: true })).reason, 'SILENT')
  assert.equal((await offered(sc, sampleVideo(), { allowed: false })).reason, 'NOT_ALLOWED')
  assert.equal((await offered(sc, sampleVideo(), { propose: false })).reason, 'NOT_ALLOWED')
  await assert.rejects(() => sc.offer({ video: sampleVideo() }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => sc.offer({ video: sampleVideo(), ownerId: '   ' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => offered(sc, { site: 'weibo', url: 'https://weibo.com/1', title: 'x' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => offered(sc, { site: 'bili', url: 'https://example.com/video/BV1xx411c7mD', title: 'x' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => offered(sc, { site: 'douyin', url: 'not a url', title: 'x' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => sc.offer(null), { code: 'INVALID_INPUT' })
  assert.equal(Object.keys(store.raw.shares.items).length, 0)
})

test('offer：autoShare 开 → pending-owner 草稿；持久化；通过注入 router 提醒主人一次', async () => {
  const router = { calls: [], async replyText(env, text) { this.calls.push({ env, text }); return { ok: true, receipt: 'm1' } } }
  const { sc, store, gateway, bus, clock } = setup({}, { deps: { router } })
  const video = fixedVideo('bili', 'BV1xx411c7mD')
  const res = await offered(sc, video)
  assert.equal(res.state, 'pending-owner')
  assert.match(res.id, /^sh_/)
  const item = await sc.get(res.id)
  assert.equal(item.state, 'pending-owner')
  assert.equal(item.confirmed, false)
  assert.equal(item.ownerId, OWNER.userId)
  assert.equal(item.scopeKey, 'scope-a')
  assert.equal(item.reason, '看起来很有意思')
  assert.equal(item.video.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(item.video.title, '深海奇遇记')
  assert.equal(item.video.author, '海风观察')
  assert.equal(item.proposedTargets.length, 1)
  assert.equal(item.decidedAt, 0)
  assert.equal(item.deliveries.length, 0)
  assert.equal(gateway.calls.length, 0, '草稿阶段绝不调网关')
  // 主人提醒：私聊主人，文案含标题与链接
  assert.equal(router.calls.length, 1)
  assert.equal(router.calls[0].env.kind, 'private')
  assert.equal(router.calls[0].env.chatId, '20000')
  assert.equal(router.calls[0].env.selfId, '10000')
  assert.equal(router.calls[0].env.platform, 'qq')
  assert.ok(router.calls[0].text.includes('深海奇遇记'))
  assert.ok(router.calls[0].text.includes('https://www.bilibili.com/video/BV1xx411c7mD'))
  assert.equal((await sc.get(res.id)).remindedAt, clock.now())
  assert.deepEqual(bus.names(), ['share.draft'])
  assert.equal(bus.byName('share.draft')[0].payload.id, res.id)
  // 新实例（模拟重启）仍读得到同一草稿
  const reopened = createSharecenter({ config: baseConfig(), store, clock, gateway })
  const list = await reopened.list({ state: 'pending-owner' })
  assert.equal(list.length, 1)
  assert.equal(list[0].id, res.id)
  // 返回副本
  list[0].video.title = '篡改'
  assert.equal((await reopened.get(res.id)).video.title, '深海奇遇记')
})

test('主人提醒失败不影响草稿；无 router 时静默跳过', async () => {
  const router = { async replyText() { throw new Error('router offline') } }
  const { sc, store } = setup({}, { deps: { router } })
  const res = await offered(sc)
  assert.equal(res.state, 'pending-owner')
  assert.equal((await sc.get(res.id)).remindedAt, 0)
  assert.equal(Object.keys(store.raw.shares.items).length, 1)

  const noRouter = setup()
  const res2 = await offered(noRouter.sc)
  assert.equal(res2.state, 'pending-owner')
})

test('requireOwnerConfirm=true 时任何路径都不能绕过：非主人/4 级拒批；未确认 publish 拒绝且不调网关', async () => {
  const { sc, gateway, store } = setup()
  const draft = await offered(sc, sampleVideo(), {
    ownerConfirmed: true, owner: OWNER, state: 'approved', decidedAt: Date.now(), confirmed: true,
  })
  assert.equal(draft.state, 'pending-owner', '草稿里夹带主人确认字段不能绕过')
  assert.equal((await sc.get(draft.id)).confirmed, false)

  await assert.rejects(() => sc.publish(draft.id), { code: 'NEED_APPROVAL' })
  await assert.rejects(() => sc.publish(draft.id, { targets: [groupTarget('30001')] }), { code: 'NEED_APPROVAL' })
  assert.equal(gateway.calls.length, 0)

  await assert.rejects(() => sc.decide(MEMBER, draft.id, true), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.decide({ owner: false }, draft.id, true), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.decide({ owner: true, authority: 4, userId: 'o' }, draft.id, true), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.decide(null, draft.id, true), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.decide(OWNER, 'sh_missing', true), { code: 'NOT_FOUND' })
  await assert.rejects(() => sc.decide(OWNER, '', true), { code: 'INVALID_INPUT' })
  assert.equal((await sc.get(draft.id)).state, 'pending-owner')
  assert.equal((await sc.quota(OWNER.userId)).used, 0)
  assert.equal(Object.keys(store.raw.shares.items).length, 1)
})

test('requireOwnerConfirm=false：仅显式主人 ownerConfirmed 的草稿可直接 approved，否则仍需确认', async () => {
  const { sc, gateway } = setup({ requireOwnerConfirm: false })
  const d1 = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  assert.equal(d1.state, 'pending-owner')
  const d2 = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'), { ownerConfirmed: true, owner: OWNER })
  assert.equal(d2.state, 'approved')
  const it = await sc.get(d2.id)
  assert.equal(it.confirmed, true)
  assert.equal(it.decidedBy, 'owner-1')
  // 群友夹带 ownerConfirmed 无效
  const d3 = await offered(sc, fixedVideo('bili', 'BV1cc411c7cc'), { ownerConfirmed: true, owner: MEMBER })
  assert.equal(d3.state, 'pending-owner')
  const pub = await sc.publish(d2.id)
  assert.equal(pub.delivered.length, 1)
  assert.equal(gateway.calls.length, 1)
})

test('decide 接受 → approved；publish 逐目标经网关并只认 messageId 回执；重复 publish 不重发', async () => {
  const { sc, gateway, clock, store, bus } = setup()
  const video = fixedVideo('bili', 'BV1xx411c7mD', { summary: '很美的纪录片', cover: 'https://i0.hdslb.com/cover.jpg', duration: 321 })
  const draft = await offered(sc, video, { proposedTargets: [groupTarget('30001'), groupTarget('30002')] })
  const decided = await sc.decide(OWNER, draft.id, true)
  assert.deepEqual(decided, { ok: true, state: 'approved' })
  const confirmed = await sc.getConfirm(draft.id)
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.state, 'approved')
  assert.equal((await sc.get(draft.id)).decidedBy, 'owner-1')
  assert.equal((await sc.get(draft.id)).decidedAt, clock.now())

  const res = await sc.publish(draft.id)
  assert.equal(gateway.calls.length, 2)
  assert.equal(res.delivered.length, 2)
  assert.equal(res.failed.length, 0)
  assert.equal(res.state, 'delivered')
  assert.deepEqual(res.delivered.map((d) => d.messageId).sort(), ['msg-1', 'msg-2'])
  assert.deepEqual(res.delivered.map((d) => d.target.chatId).sort(), ['30001', '30002'])

  for (const [i, call] of gateway.calls.entries()) {
    assert.equal(call.action, 'share')
    assert.equal(call.approvalId, draft.id, 'approvalId 指向主人确认过的分享草稿')
    assert.equal(call.confirmToken, draft.id, 'confirmToken 与 approvalId 同值')
    assert.equal(call.actor.owner, true)
    assert.equal(call.actor.userId, OWNER.userId)
    assert.equal(call.origin.source, 'sharecenter')
    assert.equal(call.target.platform, 'qq')
    assert.equal(call.target.kind, 'group')
    assert.equal(call.target.botId, 'bot-main')
    assert.equal(call.target.selfId, '10000')
    assert.equal(call.payload.shareId, draft.id)
    assert.equal(call.payload.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
    assert.equal(call.payload.title, '深海奇遇记')
    assert.equal(call.payload.author, '海风观察')
    assert.equal(call.payload.site, 'bili')
    assert.equal(call.payload.kind, 'text')
    assert.ok(call.payload.text.includes('深海奇遇记'))
    assert.ok(call.payload.text.includes('https://www.bilibili.com/video/BV1xx411c7mD'))
    assert.match(call.idempotencyKey, /^[0-9a-f]{64}$/)
    if (i > 0) assert.notEqual(call.idempotencyKey, gateway.calls[0].idempotencyKey, '不同目标幂等键不同')
  }

  const item = await sc.get(draft.id)
  assert.equal(item.state, 'delivered')
  assert.equal(item.deliveries.length, 2)
  assert.ok(item.deliveries.every((d) => d.state === 'delivered' && d.messageId && d.requestId))
  assert.equal((await sc.getConfirm(draft.id)).ok, false)
  assert.equal((await sc.getConfirm(draft.id)).reason, 'ALREADY_DELIVERED')
  assert.equal(bus.byName('share.delivered').length, 2)
  assert.equal(bus.byName('share.delivered')[0].payload.messageId, 'msg-1')
  assert.equal(bus.byName('share.failed').length, 0)

  // 再次 publish：不再调用网关，返回已记录的真实回执
  const again = await sc.publish(draft.id)
  assert.equal(gateway.calls.length, 2)
  assert.equal(again.delivered.length, 2)
  assert.equal(again.state, 'delivered')
  // 重启后仍记住已送达，不重发
  const reopened = createSharecenter({ config: baseConfig(), store, clock, gateway })
  const third = await reopened.publish(draft.id)
  assert.equal(gateway.calls.length, 2)
  assert.equal(third.delivered.length, 2)
  assert.equal((await reopened.quota(OWNER.userId)).used, 1, '同一条多群只计一次额度')
})

test('decide 拒绝：静默不投递、不记失败、不广播失败事件；终态不可再改', async () => {
  const { sc, gateway, bus, store } = setup()
  const draft = await offered(sc)
  const rej = await sc.decide(OWNER, draft.id, false)
  assert.deepEqual(rej, { ok: true, state: 'rejected' })
  const item = await sc.get(draft.id)
  assert.equal(item.state, 'rejected')
  assert.equal(item.confirmed, false)
  assert.equal(item.decidedBy, 'owner-1')

  const pub = await sc.publish(draft.id)
  assert.deepEqual(pub, { delivered: [], failed: [], skipped: true, reason: 'REJECTED', state: 'rejected' })
  assert.equal(gateway.calls.length, 0)
  assert.equal(bus.byName('share.failed').length, 0)
  assert.equal((await sc.quota(OWNER.userId)).used, 0)
  assert.equal((await sc.get(draft.id)).deliveries.length, 0)
  assert.equal((await sc.getConfirm(draft.id)).ok, false)
  assert.equal((await sc.getConfirm(draft.id)).reason, 'REJECTED')

  const again = await sc.decide(OWNER, draft.id, true)
  assert.deepEqual(again, { ok: false, state: 'rejected', reason: 'ALREADY_REJECTED' })
  const again2 = await sc.decide(OWNER, draft.id, false)
  assert.equal(again2.ok, false)
  assert.equal(again2.state, 'rejected')
  assert.equal((await sc.get(draft.id)).state, 'rejected')
  assert.equal(Object.keys(store.raw.shares.items).length, 1)
})

test('已接受（approved）后再次 decide 返回 ok:false，不改变状态', async () => {
  const { sc } = setup()
  const draft = await offered(sc)
  assert.equal((await sc.decide(OWNER, draft.id, true)).ok, true)
  const again = await sc.decide(OWNER, draft.id, false)
  assert.deepEqual(again, { ok: false, state: 'approved', reason: 'ALREADY_DECIDED' })
  assert.equal((await sc.get(draft.id)).state, 'approved')
})

test('同一视频去重：同站同 ID（含跟踪参数/分 P 区分）不重复出草稿；已拒绝的也不再推', async () => {
  const { sc, store } = setup()
  const v1 = fixedVideo('bili', 'BV1xx411c7mD')
  const d1 = await offered(sc, v1)
  const dup = await offered(sc, { ...v1, url: v1.url + '/?spm_id_from=333.1007&vd_source=abc', title: '换个标题' })
  assert.deepEqual(dup, { id: d1.id, state: 'duplicate', reason: 'SAME_VIDEO' })
  assert.equal(Object.keys(store.raw.shares.items).length, 1)

  // 分 P 不同 → 视为不同内容
  const p2 = await offered(sc, { ...v1, url: v1.url + '?p=2', title: '第二集' })
  assert.equal(p2.state, 'pending-owner')
  assert.notEqual(p2.id, d1.id)

  // 抖音同 ID（带 query）
  const dy1 = fixedVideo('douyin', '7412345678901234567')
  const d3 = await offered(sc, dy1)
  const d4 = await offered(sc, { ...dy1, url: dy1.url + '?previous_page=app_code_link' })
  assert.deepEqual(d4, { id: d3.id, state: 'duplicate', reason: 'SAME_VIDEO' })

  // 被主人跳过的内容不再推
  await sc.decide(OWNER, d1.id, false)
  const afterReject = await offered(sc, v1)
  assert.deepEqual(afterReject, { id: d1.id, state: 'duplicate', reason: 'SAME_VIDEO' })
  assert.equal(Object.keys(store.raw.shares.items).length, 3)
})

test('跨平台相似合并：显式 canonicalId 强合并；标题+作者弱 key 只跨站点合并；同站同标题不误合并', async () => {
  const { sc, store } = setup()
  // 标题+作者相同，跨站 → 合并到同一条，并保留两个来源链接
  const bili = fixedVideo('bili', 'BV1dd411c7dd', { title: '深海奇遇记 · 第一集', author: '海风观察' })
  const d1 = await offered(sc, bili)
  const douyin = fixedVideo('douyin', '7412345678901230001', { title: '深海奇遇记  第一集！', author: '海风观察' })
  const merged = await offered(sc, douyin)
  assert.deepEqual(merged, { id: d1.id, state: 'duplicate', reason: 'CROSS_PLATFORM_MERGED' })
  const item = await sc.get(d1.id)
  assert.equal(item.sources.length, 2)
  assert.deepEqual(item.sources.map((s) => s.site).sort(), ['bili', 'douyin'])
  assert.ok(item.sources.some((s) => s.url === 'https://www.douyin.com/video/7412345678901230001'))
  assert.equal(Object.keys(store.raw.shares.items).length, 1, '相似内容只留一条草稿')

  // 同站同标题同作者但不同视频 → 不合并
  const biliSameTitle = fixedVideo('bili', 'BV1ee411c7ee', { title: '深海奇遇记 · 第一集', author: '海风观察' })
  const d2 = await offered(sc, biliSameTitle)
  assert.equal(d2.state, 'pending-owner')
  assert.notEqual(d2.id, d1.id)

  // 显式 canonicalId（强 key）：标题完全不同也合并
  const c1 = await offered(sc, fixedVideo('bili', 'BV1ff411c7ff', { title: '一个名字', canonicalId: 'series-42' }))
  const c2 = await offered(sc, fixedVideo('douyin', '7412345678901230002', { title: '另一个名字', canonicalId: 'series-42' }))
  assert.equal(c2.state, 'duplicate')
  assert.equal(c2.reason, 'CROSS_PLATFORM_MERGED')
  assert.equal(c2.id, c1.id)

  // 标题太短（规范化后 <4）不做弱 key 合并
  const s1 = await offered(sc, fixedVideo('bili', 'BV1gg411c7gg', { title: '猫', author: '阿宽' }))
  const s2 = await offered(sc, fixedVideo('douyin', '7412345678901230003', { title: '猫', author: '阿宽' }))
  assert.equal(s2.state, 'pending-owner')
  assert.notEqual(s2.id, s1.id)
})

test('共享额度：同条多群只算一次；超限拒绝不调网关；跨日重置；不同主人独立', async () => {
  const { sc, gateway, clock } = setup({ shareDaily: 2 })
  const mk = async (id, targets = [groupTarget('30001'), groupTarget('30002'), groupTarget('30003')]) => {
    const d = await offered(sc, fixedVideo('bili', id), { proposedTargets: targets })
    await sc.decide(OWNER, d.id, true)
    return d
  }
  const a = await mk('BV1aa411c7aa')
  const b = await mk('BV1bb411c7bb')
  const c = await mk('BV1cc411c7cc')

  assert.deepEqual(await sc.quota(OWNER.userId), { used: 0, limit: 2, remaining: 2, day: '2026-12-19' })
  const pa = await sc.publish(a.id)
  assert.equal(pa.delivered.length, 3, '同一条内容发 3 个群只算一次')
  assert.deepEqual(await sc.quota(OWNER.userId), { used: 1, limit: 2, remaining: 1, day: '2026-12-19' })
  const pb = await sc.publish(b.id)
  assert.equal(pb.delivered.length, 3)
  assert.equal(gateway.calls.length, 6)
  assert.equal((await sc.quota(OWNER.userId)).used, 2)

  const pc = await sc.publish(c.id)
  assert.deepEqual(pc, { delivered: [], failed: [], rejected: true, reason: 'QUOTA_EXCEEDED', state: 'approved' })
  assert.equal(gateway.calls.length, 6, '超限不调用网关')
  assert.equal((await sc.get(c.id)).state, 'approved', '被额度拦下的草稿仍保持已确认待投递')
  assert.equal((await sc.get(c.id)).deliveries.length, 0)

  // 其他主人独立额度
  const other = await sc.offer({ video: fixedVideo('bili', 'BV1dd411c7dd'), ownerId: 'owner-2', scopeKey: 'scope-x', proposedTargets: [groupTarget('30001')] })
  await sc.decide({ owner: true, userId: 'owner-2', authority: 5 }, other.id, true)
  const po = await sc.publish(other.id)
  assert.equal(po.delivered.length, 1)
  assert.equal((await sc.quota('owner-2')).used, 1)
  assert.equal((await sc.quota('owner-2')).limit, 2)

  // 跨自然日（北京时间）重置
  clock.advance(24 * 3600 * 1000)
  assert.equal((await sc.quota(OWNER.userId)).used, 0)
  const pc2 = await sc.publish(c.id)
  assert.equal(pc2.delivered.length, 3)
  assert.equal((await sc.quota(OWNER.userId)).used, 1)
})

test('同一草稿分多次投递（部分目标）不重复计额度；重复 publish 失败后成功不重复计', async () => {
  const { sc, gateway, clock } = setup({ shareDaily: 1 })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'), { proposedTargets: [groupTarget('30001'), groupTarget('30002')] })
  await sc.decide(OWNER, d.id, true)
  const r1 = await sc.publish(d.id, { targets: [groupTarget('30001')] })
  assert.equal(r1.delivered.length, 1)
  assert.equal((await sc.quota(OWNER.userId)).used, 1)
  // 额度已满，但同一草稿的剩余目标仍可继续投递
  const r2 = await sc.publish(d.id, { targets: [groupTarget('30002')] })
  assert.equal(r2.delivered.length, 1)
  assert.equal(gateway.calls.length, 2)
  assert.equal((await sc.quota(OWNER.userId)).used, 1)
  assert.equal((await sc.get(d.id)).state, 'delivered')
  // 第二条内容当天已无额度
  const e = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'))
  await sc.decide(OWNER, e.id, true)
  const re = await sc.publish(e.id)
  assert.equal(re.reason, 'QUOTA_EXCEEDED')
  assert.equal(gateway.calls.length, 2)
  clock.advance(24 * 3600 * 1000)
  assert.equal((await sc.publish(e.id)).delivered.length, 1)
})

test('done 但缺回执号 → unknown，不自动重试；确实 unknown 同样不重试', async () => {
  let mode = 'missing'
  const gateway = {
    calls: [],
    async execute(intent) {
      this.calls.push(intent)
      if (mode === 'missing') return { status: 'done', requestId: 'r1', action: 'share', receipt: {} }
      if (mode === 'blank') return { status: 'done', requestId: 'r1', action: 'share', receipt: { id: '   ' } }
      if (mode === 'unknown') return { status: 'unknown', requestId: 'r1', action: 'share', reason: { code: 'UNKNOWN_SENT', message: '结果不明' } }
      return { status: 'done', requestId: 'r9', action: 'share', receipt: { id: 'm9' } }
    },
  }
  const { sc, clock, bus } = setup({}, { gateway })
  const d1 = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d1.id, true)
  const r1 = await sc.publish(d1.id)
  assert.equal(gateway.calls.length, 1)
  assert.equal(r1.delivered.length, 0)
  assert.equal(r1.failed.length, 1)
  assert.equal(r1.failed[0].state, 'unknown')
  assert.equal(r1.failed[0].reason, 'MISSING_RECEIPT')
  assert.equal(r1.state, 'unknown')
  assert.equal((await sc.get(d1.id)).state, 'unknown')
  assert.equal((await sc.get(d1.id)).deliveries[0].messageId, '')
  assert.equal(bus.byName('share.failed')[0].payload.state, 'unknown')
  // 再次 publish、跨日再 publish：都不再调用网关
  clock.advance(24 * 3600 * 1000)
  const again = await sc.publish(d1.id)
  assert.equal(gateway.calls.length, 1)
  assert.equal(again.failed[0].state, 'unknown')
  assert.equal((await sc.getConfirm(d1.id)).ok, true, 'unknown 草稿保留确认但 publish 不会重试 unknown 目标')

  // 明确 unknown 状态
  mode = 'unknown'
  const d2 = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'))
  await sc.decide(OWNER, d2.id, true)
  const r2 = await sc.publish(d2.id)
  assert.equal(r2.failed[0].state, 'unknown')
  assert.equal(r2.failed[0].reason, 'UNKNOWN_SENT')
  assert.equal((await sc.get(d2.id)).state, 'unknown')
  assert.equal((await sc.publish(d2.id)).failed[0].state, 'unknown')
  assert.equal(gateway.calls.length, 2)

  // done + 空白回执号也按 unknown
  mode = 'blank'
  const d3 = await offered(sc, fixedVideo('bili', 'BV1cc411c7cc'))
  await sc.decide(OWNER, d3.id, true)
  const r3 = await sc.publish(d3.id)
  assert.equal(r3.failed[0].state, 'unknown')
  assert.equal(r3.failed[0].reason, 'MISSING_RECEIPT')
})

test('多目标：一个 unknown 另一个 done → partial；只保留成功回执，unknown 目标之后不再重试', async () => {
  const gateway = {
    calls: [],
    async execute(intent) {
      this.calls.push(intent)
      if (intent.target.chatId === '30001') return { status: 'unknown', requestId: 'r-u', action: 'share', reason: { code: 'UNKNOWN_SENT' } }
      return { status: 'done', requestId: 'r-ok', action: 'share', receipt: { id: 'm-ok' } }
    },
  }
  const { sc } = setup({}, { gateway })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'), { proposedTargets: [groupTarget('30001'), groupTarget('30002')] })
  await sc.decide(OWNER, d.id, true)
  const r = await sc.publish(d.id)
  assert.equal(gateway.calls.length, 2)
  assert.equal(r.delivered.length, 1)
  assert.equal(r.delivered[0].target.chatId, '30002')
  assert.equal(r.delivered[0].messageId, 'm-ok')
  assert.equal(r.failed.length, 1)
  assert.equal(r.failed[0].target.chatId, '30001')
  assert.equal(r.failed[0].state, 'unknown')
  assert.equal(r.state, 'partial')
  const again = await sc.publish(d.id)
  assert.equal(gateway.calls.length, 2, 'unknown 目标不重试')
  assert.equal(again.delivered.length, 1)
  assert.equal(again.failed.length, 1)
})

test('明确未发出（failed/blocked/rejected/not_configured/pending）可被主人再次显式 publish 重试，换新幂等键', async () => {
  const replies = []
  const gateway = {
    calls: [],
    async execute(intent) {
      this.calls.push(intent)
      return replies.shift()
    },
  }
  const { sc, clock } = setup({ shareDaily: 20 }, { gateway })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d.id, true)
  replies.push({ status: 'failed', requestId: 'r1', action: 'share', reason: { code: 'PLATFORM_ERROR', message: '发送失败' } })
  const r1 = await sc.publish(d.id)
  assert.equal(gateway.calls.length, 1)
  assert.equal(r1.failed[0].state, 'failed')
  assert.equal(r1.failed[0].reason, 'PLATFORM_ERROR')
  assert.equal(r1.state, 'failed')
  assert.equal((await sc.get(d.id)).state, 'failed')

  clock.advance(1000)
  replies.push({ status: 'done', requestId: 'r2', action: 'share', receipt: { id: 'm2' } })
  const r2 = await sc.publish(d.id)
  assert.equal(gateway.calls.length, 2)
  assert.notEqual(gateway.calls[1].idempotencyKey, gateway.calls[0].idempotencyKey, '显式重试使用新幂等键')
  assert.equal(r2.delivered[0].messageId, 'm2')
  assert.equal(r2.state, 'delivered')

  // 各种非成功状态都按「明确未发出」记 failed（不重试；等主人显式再发起）
  const statuses = [['blocked', 'WRITE_DISABLED'], ['rejected', 'INVALID_INPUT'], ['pending', 'NEED_APPROVAL'], ['not_configured', 'NOT_CONFIGURED']]
  for (const [i, [status, code]] of statuses.entries()) {
    const d2 = await offered(sc, fixedVideo('bili', 'BV1st' + i + '411c7' + String.fromCharCode(97 + i) + 'x'))
    await sc.decide(OWNER, d2.id, true)
    replies.push({ status, requestId: 'rx', action: 'share', reason: { code, message: '...' } })
    const rr = await sc.publish(d2.id)
    assert.equal(rr.failed[0].state, 'failed', `${status} 应是明确未发出的 failed`)
    assert.equal(rr.failed[0].reason, code)
    assert.equal(rr.state, 'failed')
    assert.equal((await sc.publish(d2.id)).failed.length, 1, 'failed 之后不自动重试')
  }
})

test('网关抛错：普通异常/超时 → unknown；NOT_IMPLEMENTED / NOT_CONFIGURED → failed', async () => {
  let mode = 'timeout'
  const gateway = {
    calls: [],
    async execute(intent) {
      this.calls.push(intent)
      if (mode === 'timeout') throw new Error('gateway timeout')
      if (mode === 'stub') throw new FishError(ERROR_CODES.NOT_IMPLEMENTED, 'gateway stub')
      if (mode === 'nocfg') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '未配置')
    },
  }
  const { sc } = setup({}, { gateway })
  const d1 = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d1.id, true)
  const r1 = await sc.publish(d1.id)
  assert.equal(r1.failed[0].state, 'unknown')
  assert.equal(r1.failed[0].reason, 'gateway timeout')
  assert.equal(gateway.calls.length, 1)
  assert.equal((await sc.publish(d1.id)).failed[0].state, 'unknown')
  assert.equal(gateway.calls.length, 1)

  mode = 'stub'
  const d2 = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'))
  await sc.decide(OWNER, d2.id, true)
  const r2 = await sc.publish(d2.id)
  assert.equal(r2.failed[0].state, 'failed')
  assert.equal(r2.failed[0].reason, 'NOT_IMPLEMENTED')
  mode = 'nocfg'
  const r2b = await sc.publish(d2.id)
  assert.equal(r2b.failed[0].state, 'failed')
  assert.equal(r2b.failed[0].reason, 'NOT_CONFIGURED')
})

test('免打扰：23:00–08:00（可跨午夜）不投递、不耗额度、不改状态；注入 schedule 优先', async () => {
  // 北京时间 23:30 = 15:30 UTC
  const clock = fakeClock(Date.UTC(2026, 11, 19, 15, 30, 0))
  const { sc, gateway } = setup({}, { clock })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  assert.equal((await sc.decide(OWNER, d.id, true)).state, 'approved')
  assert.equal(gateway.calls.length, 0)
  const delayed = await sc.publish(d.id)
  assert.equal(delayed.deferred, true)
  assert.equal(delayed.reason, 'QUIET_HOURS')
  assert.deepEqual(delayed.delivered, [])
  assert.equal(gateway.calls.length, 0)
  assert.equal((await sc.quota(OWNER.userId)).used, 0)
  const item = await sc.get(d.id)
  assert.equal(item.state, 'approved')
  assert.equal(item.confirmed, true)
  assert.equal(item.deliveries.length, 0)
  assert.equal((await sc.decide(OWNER, d.id, true)).ok, false, '已确认的草稿不被免打扰改状态')

  // 00:30 北京（前一天 16:30 UTC）仍然免打扰
  clock.set(Date.UTC(2026, 11, 19, 16, 30, 0))
  assert.equal((await sc.publish(d.id)).reason, 'QUIET_HOURS')
  // 07:59 北京 = 前一日 23:59 UTC
  clock.set(Date.UTC(2026, 11, 19, 23, 59, 0))
  assert.equal((await sc.publish(d.id)).reason, 'QUIET_HOURS')
  // 08:00 北京 = 00:00 UTC → 结束免打扰
  clock.set(Date.UTC(2026, 11, 20, 0, 0, 0))
  assert.equal(sc.inQuietHours(), false)
  const ok = await sc.publish(d.id)
  assert.equal(ok.delivered.length, 1)
  assert.equal(gateway.calls.length, 1)
  assert.equal((await sc.quota(OWNER.userId)).used, 1)

  // 边界：22:59 不静默、23:00 静默、23:59 静默、00:00 静默、07:59 静默、08:00 不静默
  const at = (h, m) => Date.UTC(2026, 11, 19, h - 8, m)
  assert.equal(sc.inQuietHours(at(22, 59)), false)
  assert.equal(sc.inQuietHours(at(23, 0)), true)
  assert.equal(sc.inQuietHours(at(23, 59)), true)
  assert.equal(sc.inQuietHours(at(0, 0)), true)
  assert.equal(sc.inQuietHours(at(7, 59)), true)
  assert.equal(sc.inQuietHours(at(8, 0)), false)
  assert.equal(sc.inQuietHours(at(12, 0)), false)

  // 注入的 schedule.inQuietHours 优先于本地配置
  const injected = createSharecenter({
    config: baseConfig(), store: memoryStore(freshDb()), clock: fakeClock(), gateway,
    schedule: { inQuietHours: () => true },
  })
  const d2 = await offered(injected, fixedVideo('bili', 'BV1bb411c7bb'))
  await injected.decide(OWNER, d2.id, true)
  const r = await injected.publish(d2.id)
  assert.equal(r.deferred, true)
  assert.equal(r.reason, 'QUIET_HOURS')
  // 非法 quiet 配置不会误伤（回到不静默）
  const bad = createSharecenter({ config: baseConfig({ quietStart: '25:99', quietEnd: 'bad' }), store: memoryStore(freshDb()), clock: fakeClock(), gateway })
  assert.equal(bad.inQuietHours(at(23, 30)), false)
})

test('recent(scopeKey)：只返回本作用域已送达的最近分享，另一作用域看不到；pending/rejected 不出现', async () => {
  const { sc, clock, gateway } = setup({ shareDaily: 20 })
  const idsA = []
  for (let i = 0; i < 6; i++) {
    clock.advance(60_000)
    const d = await offered(sc, fixedVideo('bili', 'BV1' + String(i).padStart(2, '0') + '411c7' + String.fromCharCode(97 + i)), { scopeKey: 'scope-a' })
    await sc.decide(OWNER, d.id, true)
    const r = await sc.publish(d.id)
    assert.equal(r.delivered.length, 1)
    idsA.push(d.id)
  }
  const idsB = []
  for (let i = 0; i < 2; i++) {
    clock.advance(60_000)
    const d = await offered(sc, { ...fixedVideo('douyin', '741234567890123100' + i), title: 'B 作用域视频' + i }, { scopeKey: 'scope-b' })
    await sc.decide(OWNER, d.id, true)
    await sc.publish(d.id)
    idsB.push(d.id)
  }
  // scope-a 里还有未确认/已拒绝的草稿
  const pending = await offered(sc, fixedVideo('bili', 'BV1zz411c7zz', { title: '还在等的' }), { scopeKey: 'scope-a' })
  const rejected = await offered(sc, fixedVideo('bili', 'BV1yy411c7yy', { title: '被跳过的' }), { scopeKey: 'scope-a' })
  await sc.decide(OWNER, rejected.id, false)

  const recentA = await sc.recent('scope-a', 10)
  assert.equal(recentA.length, 6)
  assert.deepEqual(recentA.map((r) => r.id), [...idsA].reverse(), '最近分享倒序')
  assert.ok(recentA.every((r) => r.site === 'bili' && r.url.includes('bilibili.com/video/BV1')))
  assert.ok(recentA.every((r) => r.messageIds.length === 1 && r.messageIds[0].startsWith('msg-')))
  assert.ok(recentA.every((r) => r.text.includes(r.url)))
  assert.equal(recentA.some((r) => r.id === pending.id || r.id === rejected.id), false)
  assert.equal(recentA.some((r) => idsB.includes(r.id)), false)

  // 默认 limit=5
  const top5 = await sc.recent('scope-a')
  assert.equal(top5.length, 5)
  assert.deepEqual(top5.map((r) => r.id), [...idsA].reverse().slice(0, 5))

  const recentB = await sc.recent('scope-b', 10)
  assert.deepEqual(recentB.map((r) => r.id).sort(), [...idsB].sort())
  assert.ok(recentB.every((r) => r.title.startsWith('B 作用域视频')))
  assert.equal(recentB.some((r) => idsA.includes(r.id)), false)

  assert.deepEqual(await sc.recent('scope-unknown'), [])
  assert.deepEqual(await sc.recent(''), [])
  assert.deepEqual(await sc.recent('scope-a', 0), [])
  // 未确认 publish 被拒后，pending 仍不在 recent
  await assert.rejects(() => sc.publish(pending.id), { code: 'NEED_APPROVAL' })
  assert.equal((await sc.recent('scope-a', 20)).length, 6)
  // 已送达 scope-b 的分享不影响 scope-a 的数量统计
  assert.equal(gateway.calls.length, 8)
  assert.ok(idsA.length === 6 && idsB.length === 2)
})

test('订阅 highlights 目标：仅主人可增删；publish 无 proposedTargets 时回退到订阅目标', async () => {
  // 关掉「B 站视频也发 QQ」，删光订阅后才看得出 NO_TARGET
  const { sc, gateway, store } = setup({ biliShareQQ: false })
  const privateOwner = { platform: 'qq', kind: 'private', chatId: '20000' }
  await assert.rejects(() => sc.addDestination(MEMBER, groupTarget('30001')), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.removeDestination(MEMBER, groupTarget('30001')), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.addDestination({ owner: true, authority: 3 }, groupTarget('30001')), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.addDestination(OWNER, groupTarget('99999')), { code: 'FORBIDDEN' }, '未授权群')
  await assert.rejects(() => sc.addDestination(OWNER, { platform: 'qq', kind: 'private', chatId: '99999' }), { code: 'FORBIDDEN' }, '非主人私聊')
  await assert.rejects(() => sc.addDestination(OWNER, null), { code: 'INVALID_INPUT' })
  await assert.rejects(() => sc.addDestination(OWNER, { platform: 'qq', kind: 'group', chatId: '*' }), { code: 'INVALID_INPUT' })

  const a = await sc.addDestination(OWNER, groupTarget('30001', { label: '一群' }))
  assert.equal(a.ok, true)
  assert.equal(a.duplicate, false)
  assert.equal(a.destination.label, '一群')
  const dup = await sc.addDestination(OWNER, groupTarget('30001'))
  assert.equal(dup.ok, true)
  assert.equal(dup.duplicate, true)
  const b = await sc.addDestination(OWNER, privateOwner)
  assert.equal(b.ok, true)
  assert.equal((await sc.listDestinations()).length, 2)
  assert.equal((await sc.highlights()).length, 2)
  assert.equal(store.raw.shares.destinations.length, 2)

  // 没有 proposedTargets 的草稿回退到订阅目标（顺序：先加的先发）
  const d = await sc.offer({ video: fixedVideo('bili', 'BV1aa411c7aa'), ownerId: OWNER.userId, scopeKey: 'scope-a', reason: '订阅推送' })
  await sc.decide(OWNER, d.id, true)
  const r = await sc.publish(d.id)
  assert.equal(gateway.calls.length, 2)
  assert.deepEqual(gateway.calls.map((c) => c.target.chatId), ['30001', '20000'])
  assert.equal(gateway.calls[1].target.kind, 'private')
  assert.equal(r.delivered.length, 2)

  // 删除订阅目标
  const rm = await sc.removeDestination(OWNER, groupTarget('30001'))
  assert.deepEqual(rm, { ok: true, removed: 1 })
  assert.equal((await sc.listDestinations()).length, 1)
  const rmAgain = await sc.removeDestination(OWNER, groupTarget('30001'))
  assert.equal(rmAgain.removed, 0)

  // 删光后没有目标 → NO_TARGET，不调网关
  await sc.removeDestination(OWNER, privateOwner)
  const d2 = await sc.offer({ video: fixedVideo('bili', 'BV1bb411c7bb'), ownerId: OWNER.userId, scopeKey: 'scope-a' })
  await sc.decide(OWNER, d2.id, true)
  const before = gateway.calls.length
  const r2 = await sc.publish(d2.id)
  assert.equal(r2.reason, 'NO_TARGET')
  assert.equal(r2.delivered.length, 0)
  assert.equal(gateway.calls.length, before)
})

test('publish 指定目标：不在授权群/绑定频道 → FORBIDDEN 且整次不发送；非法目标 → INVALID_INPUT', async () => {
  const { sc, gateway } = setup()
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'), { proposedTargets: [groupTarget('30001')] })
  await sc.decide(OWNER, d.id, true)
  await assert.rejects(() => sc.publish(d.id, { targets: [groupTarget('30001'), groupTarget('99999')] }), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.publish(d.id, { targets: [{ platform: 'qq', kind: 'private', chatId: '88888' }] }), { code: 'FORBIDDEN' })
  await assert.rejects(() => sc.publish(d.id, { targets: [{ platform: 'qq', kind: 'group', chatId: '10000' }] }), { code: 'FORBIDDEN' }, '机器人自己的号不是分享目标')
  await assert.rejects(() => sc.publish(d.id, { targets: ['bad'] }), { code: 'INVALID_INPUT' })
  assert.equal(gateway.calls.length, 0, '存在未授权目标时整次都不发送')
  assert.equal((await sc.quota(OWNER.userId)).used, 0)
  assert.equal((await sc.get(d.id)).state, 'approved')
  // 合法目标仍可单独投递
  const r = await sc.publish(d.id, { targets: [groupTarget('30002')] })
  assert.equal(r.delivered.length, 1)
  assert.equal(gateway.calls[0].target.chatId, '30002')
})

test('并发 publish 串行化：同一目标只发送一次', async () => {
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const gateway = {
    calls: [],
    async execute(intent) {
      this.calls.push(structuredClone(intent))
      await gate
      return { status: 'done', requestId: 'r-1', action: 'share', receipt: { id: 'm-1' } }
    },
  }
  const { sc } = setup({}, { gateway })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d.id, true)
  const p1 = sc.publish(d.id)
  const p2 = sc.publish(d.id)
  await new Promise((resolve) => setTimeout(resolve, 20))
  release()
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(gateway.calls.length, 1)
  assert.equal(r1.delivered[0].messageId, 'm-1')
  assert.equal(r2.delivered[0].messageId, 'm-1')
  assert.equal(r2.delivered.length, 1)
  assert.equal(r2.failed.length, 0)
  assert.equal((await sc.get(d.id)).deliveries.length, 1)
})

test('分享送达后记录冲浪经历（memory.rememberExperience），只记一次；memory 失败不影响送达', async () => {
  const calls = []
  const memory = { async rememberExperience(entry) { calls.push(structuredClone(entry)) } }
  const { sc, clock } = setup({}, { deps: { memory } })
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d.id, true)
  const r = await sc.publish(d.id)
  assert.equal(r.delivered.length, 1)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0], {
    ownerId: OWNER.userId, site: 'bili', scopeKey: 'scope-a',
    url: 'https://www.bilibili.com/video/BV1aa411c7aa', title: '深海奇遇记', summary: '看起来很有意思', at: clock.now(),
  })
  await sc.publish(d.id)
  assert.equal(calls.length, 1)

  const boom = { async rememberExperience() { throw new Error('memory down') } }
  const s2 = setup({}, { deps: { memory: boom } })
  const d2 = await offered(s2.sc, fixedVideo('bili', 'BV1bb411c7bb'))
  await s2.sc.decide(OWNER, d2.id, true)
  const r2 = await s2.sc.publish(d2.id)
  assert.equal(r2.delivered.length, 1)
  assert.equal((await s2.sc.get(d2.id)).state, 'delivered')

  // scopeKey 为空时不写经历（memory 要求有效作用域）
  const s3 = setup({}, { deps: { memory } })
  const d3 = await s3.sc.offer({ video: fixedVideo('bili', 'BV1cc411c7cc'), ownerId: OWNER.userId, proposedTargets: [groupTarget('30001')] })
  await s3.sc.decide(OWNER, d3.id, true)
  await s3.sc.publish(d3.id)
  assert.equal(calls.length, 1)
})

test('可选 bus/audit 事件：draft/delivered/failed，审计只写脱敏摘要', async () => {
  const audit = { events: [], async record(e) { this.events.push(e) } }
  const { sc, bus } = setup({ shareDaily: 10 }, { deps: { audit } })
  const d1 = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  await sc.decide(OWNER, d1.id, true)
  await sc.publish(d1.id)
  const d2 = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'))
  const d3 = await offered(sc, fixedVideo('bili', 'BV1cc411c7cc'))
  await sc.decide(OWNER, d2.id, false)
  assert.deepEqual(bus.names().filter((n) => n === 'share.draft'), ['share.draft', 'share.draft', 'share.draft'])
  assert.equal(bus.byName('share.failed').length, 0, '拒绝不产生失败事件')
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.ok(audit.events.some((e) => e.event === 'share.delivered' && e.action === 'share' && e.code === 'delivered'))
  const dumped = JSON.stringify(audit.events)
  assert.equal(dumped.includes('30001'), false, '审计不落群号等完整目标')
  assert.ok(d3.id && d2.id)
})

test('quota/getConfirm/list：形状与过滤；未知/空 id', async () => {
  const { sc } = setup()
  const d = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  const res = await sc.quota(OWNER.userId)
  assert.equal(res.used, 0)
  assert.equal(res.limit, 3)
  assert.equal(res.remaining, 3)
  assert.equal(res.day, '2026-12-19')
  await assert.rejects(() => sc.quota(''), { code: 'INVALID_INPUT' })
  await assert.rejects(() => sc.quota(undefined), { code: 'INVALID_INPUT' })

  assert.equal((await sc.getConfirm(d.id)).ok, false)
  assert.equal((await sc.getConfirm(d.id)).reason, 'NEED_APPROVAL')
  assert.equal((await sc.getConfirm('sh_missing')).ok, false)
  assert.equal((await sc.getConfirm('sh_missing')).reason, 'NOT_FOUND')
  assert.equal((await sc.getConfirm('')).ok, false)

  assert.equal(await sc.get('sh_missing'), null)
  assert.equal(await sc.get(''), null)
  await assert.rejects(() => sc.publish('sh_missing'), { code: 'NOT_FOUND' })
  await assert.rejects(() => sc.publish(''), { code: 'INVALID_INPUT' })
  await assert.rejects(() => sc.publish(d.id), { code: 'NEED_APPROVAL' })

  await sc.decide(OWNER, d.id, true)
  assert.equal((await sc.list({ state: 'approved' })).length, 1)
  assert.equal((await sc.list({ state: 'pending-owner' })).length, 0)
  assert.equal((await sc.list({ ownerId: 'someone-else' })).length, 0)
  assert.equal((await sc.list({ ownerId: OWNER.userId })).length, 1)
  assert.equal((await sc.list({ scopeKey: 'scope-a' })).length, 1)
  assert.equal((await sc.list({ scopeKey: 'scope-x' })).length, 0)
  assert.equal((await sc.list({ limit: 0 })).length, 0)
  await assert.rejects(() => sc.list({ limit: 'x' }), { code: 'INVALID_INPUT' })
})

test('schema 默认值直接传入 createSharecenter（不传 config 时安全默认：不自动分享、需确认、日额度 3）', async () => {
  const clock = fakeClock()
  const store = memoryStore(freshDb())
  const gateway = fakeGateway()
  const sc = createSharecenter({ store, clock, gateway })
  const d = await sc.offer({ video: fixedVideo('bili', 'BV1aa411c7aa'), ownerId: 'owner-1' })
  assert.equal(d.state, 'blocked')
  assert.equal(d.reason, 'AUTO_SHARE_DISABLED')
  assert.equal((await sc.quota('owner-1')).limit, 3)
  assert.equal(sc.inQuietHours(Date.UTC(2026, 11, 19, 15, 30)), true)
  // 只有拿到 config 默认对象（fake schema）也能如实反映
  const fakeSchema = createFakeSchema()
  const defaults = {}
  for (const [key, field] of Object.entries(schema(fakeSchema))) defaults[key] = field.meta.default
  assert.deepEqual(defaults, { autoShare: false, requireOwnerConfirm: true, shareDaily: 3, shareChannels: ['QQ', 'B站私信', '抖音私信'], biliShareQQ: true, douyinShareQQ: true })
})

test('主人提醒优先走 router.sendOwnerNotice（W9 扩展）并带 nonce；提醒失败不记 remindedAt、不影响草稿', async () => {
  const calls = []
  const router = {
    async sendOwnerNotice(text, opts) {
      calls.push({ text, opts })
      return calls.length === 1 ? { ok: true, receipt: 'n-1' } : { ok: false, reason: 'NO_TRANSPORT' }
    },
    async replyText() { throw new Error('有 sendOwnerNotice 时不应退回 replyText') },
  }
  const { sc, clock } = setup({}, { deps: { router } })
  const d1 = await offered(sc, fixedVideo('bili', 'BV1aa411c7aa'))
  assert.equal(calls.length, 1)
  assert.ok(calls[0].text.includes('深海奇遇记'))
  assert.ok(calls[0].text.includes('https://www.bilibili.com/video/BV1aa411c7aa'))
  assert.equal(calls[0].opts.nonce, `share-draft:${d1.id}`)
  assert.equal((await sc.get(d1.id)).remindedAt, clock.now())
  const d2 = await offered(sc, fixedVideo('bili', 'BV1bb411c7bb'))
  assert.equal(calls.length, 2)
  assert.equal((await sc.get(d2.id)).remindedAt, 0)
  assert.equal((await sc.get(d2.id)).state, 'pending-owner')
})

test('分享渠道：没订阅目标时按视频平台分开发给主人本人：B 站视频只发 B 站私信、抖音视频只发抖音私信，QQ 各看各的开关', async () => {
  const SEC = 'MS4wLjABAAAAtestSecUid_abcdefg'
  const run = async (config, video) => {
    const h = setup(config)
    const d = await h.sc.offer({ video, ownerId: OWNER.userId, scopeKey: 'scope-a' })
    await h.sc.decide(OWNER, d.id, true)
    const r = await h.sc.publish(d.id)
    return { r, calls: h.gateway.calls.map((c) => [c.target.platform, c.target.kind, c.target.chatId]), payloads: h.gateway.calls.map((c) => c.payload) }
  }
  const both = { biliOwner: '77001', douyinOwner: `880001 ${SEC}` }
  const b = await run(both, fixedVideo('bili', 'BV1aa411c7aa'))
  assert.deepEqual(b.calls, [['bili', 'dm', '77001'], ['qq', 'private', '20000']], 'B 站视频不进抖音私信')
  assert.equal(b.r.delivered.length, 2)
  assert.equal(b.payloads[0].site, 'bili')
  assert.equal(b.payloads[0].videoId, 'BV1aa411c7aa')
  assert.ok('cover' in b.payloads[0], '执行器要拿封面发卡片')
  const dy = await run(both, fixedVideo('douyin', '7300000000000000001'))
  assert.deepEqual(dy.calls, [['douyin', 'dm', SEC], ['qq', 'private', '20000']], '抖音视频不进 B 站私信')
  // 各自关掉 QQ：只发本平台私信；另一边的开关不影响
  assert.deepEqual((await run({ ...both, biliShareQQ: false }, fixedVideo('bili', 'BV1bb411c7bb'))).calls, [['bili', 'dm', '77001']])
  assert.deepEqual((await run({ ...both, biliShareQQ: false }, fixedVideo('douyin', '7300000000000000002'))).calls, [['douyin', 'dm', SEC], ['qq', 'private', '20000']])
  assert.deepEqual((await run({ ...both, douyinShareQQ: false }, fixedVideo('douyin', '7300000000000000003'))).calls, [['douyin', 'dm', SEC]])
  // 旧键 shareChannels 不再起作用
  assert.deepEqual((await run({ ...both, shareChannels: ['QQ'] }, fixedVideo('bili', 'BV1cc411c7cc'))).calls, [['bili', 'dm', '77001'], ['qq', 'private', '20000']])
  // 抖音只有数字 uid（打不开主页）且关了 QQ → 没有目标
  const none = await run({ douyinOwner: '880001', douyinShareQQ: false }, fixedVideo('douyin', '7300000000000000004'))
  assert.equal(none.r.reason, 'NO_TARGET')
  assert.equal(none.calls.length, 0)
})

test('分享渠道：设置里没填主人站内号时，用面板里绑定过的主人号', async () => {
  const SEC = 'MS4wLjABAAAAboundSecUid_xyz'
  const { sc, gateway, store } = setup({ biliShareQQ: false, douyinShareQQ: false })
  await store.transact((db) => {
    db.identities = { owners: [OWNER.userId], pending: [], bindings: [
      { ownerId: OWNER.userId, site: 'bili', accountId: '77002', at: 1, method: 'code' },
      { ownerId: OWNER.userId, site: 'douyin', accountId: SEC, at: 1, method: 'code' },
    ] }
  })
  for (const v of [fixedVideo('bili', 'BV1dd411c7dd'), fixedVideo('douyin', '7300000000000000009')]) {
    const d = await sc.offer({ video: v, ownerId: OWNER.userId, scopeKey: 'scope-a' })
    await sc.decide(OWNER, d.id, true)
    await sc.publish(d.id)
  }
  assert.deepEqual(gateway.calls.map((c) => [c.target.platform, c.target.chatId]), [['bili', '77002'], ['douyin', SEC]])
})
