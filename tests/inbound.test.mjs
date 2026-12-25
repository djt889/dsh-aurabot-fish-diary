/** W9 inbound 离线测试：幂等去重、游标持久化/重启不重复、B 站/抖音轮询、blocked 只通知一次、宿主钩子。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createInbound } from '../lib/inbound/index.mjs'
import { hash12 } from '../lib/core/ids.mjs'
import { createFakeStore, createFakeBus } from './fixtures/inbound/fakes.mjs'
import { fakeClock } from './helpers/fakes.mjs'

const biliFixture = JSON.parse(readFileSync(new URL('./fixtures/inbound/bili-inbox.json', import.meta.url), 'utf8'))
const douyinFixture = JSON.parse(readFileSync(new URL('./fixtures/inbound/douyin-inbox.json', import.meta.url), 'utf8'))

function recordingResponder(result) {
  const handled = []
  return {
    handled,
    async handle(env) {
      handled.push(env)
      if (typeof result === 'function') return result(env, handled.length)
      return result ?? { handled: true, replied: true, receipt: 'rcpt-1', requestId: 'req-1' }
    },
  }
}

function biliEvent(overrides = {}) {
  return {
    platform: 'bili', kind: 'dm', botId: 'b-owner', selfId: 'b-owner', chatId: '90001',
    senderId: '90001', messageId: 'm1', text: '你好', at: 1000, site: 'bili', ...overrides,
  }
}

function makeInbound(opts = {}) {
  const responder = opts.responder || recordingResponder()
  const bus = opts.bus || createFakeBus()
  const inbound = createInbound({
    ctx: opts.ctx,
    // 这些用例测读取与去重，不测合并等待：默认来一条处理一条（合并见 inbound-batch.test.mjs）
    config: { dmBatchQuietSeconds: 0, ...(opts.config || {}) },
    store: 'store' in opts ? opts.store : createFakeStore(),
    clock: opts.clock || { now: () => 5000 },
    responder,
    bus,
    accounts: opts.accounts,
    biliRead: opts.biliRead,
    douyinReader: opts.douyinReader,
    douyinPeek: opts.douyinPeek,
    douyinEveryMs: opts.douyinEveryMs,
    random: opts.random,
    sleep: opts.sleep,
  })
  return { inbound, responder, bus }
}

test('inbound.ingest：同消息重复 ingest 只处理一次；平台+账号+会话+消息号共同决定去重；游标与回执落盘', async () => {
  const store = createFakeStore()
  const responder = recordingResponder({ handled: true, replied: true, receipt: 'rcpt-9', requestId: 'req-9' })
  const bus = createFakeBus()
  const inbound = createInbound({ config: {}, store, clock: { now: () => 5000 }, responder, bus })
  const ev = biliEvent()

  const first = await inbound.ingest(ev)
  assert.equal(first.accepted, true)
  assert.equal(first.duplicate, false)
  assert.equal(first.handled, true)
  assert.equal(first.replied, true)
  assert.equal(first.receipt, 'rcpt-9')
  assert.equal(first.requestId, 'req-9')
  assert.equal(first.status, 'done')

  const second = await inbound.ingest(ev)
  assert.equal(second.accepted, false)
  assert.equal(second.duplicate, true)
  assert.equal(second.status, 'done')
  assert.equal(responder.handled.length, 1)

  // 同消息号但不同会话 / 不同账号 / 不同平台都应分别接受
  assert.equal((await inbound.ingest(biliEvent({ chatId: '90002', senderId: '90002' }))).accepted, true)
  assert.equal((await inbound.ingest(biliEvent({ selfId: 'b-other', botId: 'b-other' }))).accepted, true)
  assert.equal((await inbound.ingest({ platform: 'douyin', kind: 'dm', botId: 'dy', selfId: 'dy', chatId: 'p', senderId: 'p', messageId: 'm1', text: 'hi', at: 1000 })).accepted, true)
  assert.equal(responder.handled.length, 4)

  // 缺消息号 / 自身消息 / 坏事件不进入处理
  const before = responder.handled.length
  assert.deepEqual(await inbound.ingest(biliEvent({ messageId: '' })), { accepted: false, reason: 'missing_message_id' })
  assert.deepEqual(await inbound.ingest(biliEvent({ senderId: 'b-owner' })), { accepted: false, reason: 'self_message' })
  const bad = await inbound.ingest(null)
  assert.equal(bad.accepted, false)
  assert.equal(bad.reason, 'invalid_envelope')
  assert.equal(responder.handled.length, before)

  // 持久化：processed 幂等键、cursors 游标、状态
  const inbox = store.raw.inbox
  assert.equal(Object.keys(inbox.processed).length, 4)
  const cursorKeys = Object.keys(inbox.cursors)
  assert.equal(cursorKeys.length, 4)
  const cursors = await inbound.cursors()
  assert.equal(Object.keys(cursors).length, 4)
  const stored = inbox.processed[Object.keys(inbox.processed).find((k) => inbox.processed[k].messageHash === hash12('m1') && inbox.processed[k].platform === 'bili' && inbox.processed[k].chatHash === hash12('90001'))]
  // fix8 N-2：入站持久层不存对方 chatId / messageId 明文。
  assert.equal(stored.chatId, undefined)
  assert.equal(stored.messageId, undefined)
  assert.equal(JSON.stringify(inbox).includes('90001'), false)
  assert.equal(JSON.stringify(inbox).includes('m1'), false)
  assert.equal(stored.status, 'done')
  assert.equal(stored.replied, true)
  assert.equal(stored.receipt, 'rcpt-9')
  assert.equal(stored.requestId, 'req-9')
  assert.equal(stored.reason, undefined)

  // 事件：每条被接受的消息都有 inbound.message；有真实回执才发 inbound.reply
  const msgEvents = bus.events.filter((e) => e.name === 'inbound.message')
  const replyEvents = bus.events.filter((e) => e.name === 'inbound.reply')
  assert.equal(msgEvents.length, 4)
  assert.equal(replyEvents.length, 4)
  assert.equal(msgEvents[0].payload.envelope, undefined)
  assert.equal(msgEvents[0].payload.platform, 'bili')
  assert.equal(msgEvents[0].payload.kind, 'dm')
  assert.equal(typeof msgEvents[0].payload.senderHash, 'string')
  assert.equal(msgEvents[0].payload.senderHash.length, 12)
  assert.equal(msgEvents[0].payload.messageId, undefined)
  assert.equal(msgEvents[0].payload.messageHash, hash12('m1'))
  assert.equal(typeof msgEvents[0].payload.chars, 'number')
  assert.equal(msgEvents[0].payload.text, undefined)
  assert.equal(JSON.stringify(replyEvents[0].payload).includes('envelope'), false)
  assert.equal(msgEvents[0].payload.requestId, 'req-9')
  assert.equal(msgEvents[0].payload.replied, true)
  assert.equal(replyEvents[0].payload.receipt, 'rcpt-9')
})

test('inbound 状态分流：handled=false→ignored、unknown→unknown、replied=false 不记 done；无回执不发 inbound.reply', async () => {
  const responder = recordingResponder((env) => {
    if (env.messageId === 'm-ignored') return { handled: false, reason: 'no_action' }
    if (env.messageId === 'm-unknown') return { handled: true, replied: false, reason: 'UNKNOWN_SENT', unknown: true }
    if (env.messageId === 'm-boom') throw Object.assign(new Error('boom'), { code: 'E_TEST' })
    return { handled: true, replied: true, receipt: 'rcpt-ok', requestId: 'req-ok' }
  })
  const bus = createFakeBus()
  const store = createFakeStore()
  const inbound = createInbound({ config: {}, store, clock: { now: () => 5000 }, responder, bus })

  let r = await inbound.ingest(biliEvent({ messageId: 'm-ignored' }))
  assert.equal(r.accepted, true)
  assert.equal(r.handled, false)
  assert.equal(r.replied, false)
  assert.equal(r.status, 'ignored')

  r = await inbound.ingest(biliEvent({ messageId: 'm-unknown' }))
  assert.equal(r.accepted, true)
  assert.equal(r.replied, false)
  assert.equal(r.status, 'unknown')
  assert.equal(r.reason, 'UNKNOWN_SENT')

  r = await inbound.ingest(biliEvent({ messageId: 'm-boom' }))
  assert.equal(r.accepted, true)
  assert.equal(r.handled, false)
  assert.equal(r.reason, 'E_TEST')
  assert.equal(r.status, 'ignored')

  r = await inbound.ingest(biliEvent({ messageId: 'm-ok' }))
  assert.equal(r.status, 'done')
  assert.equal(r.receipt, 'rcpt-ok')
  assert.equal(bus.events.filter((e) => e.name === 'inbound.reply').length, 1)
  assert.equal(bus.events.filter((e) => e.name === 'inbound.message').length, 4)
  const statuses = Object.values(store.raw.inbox.processed).map((p) => p.status).sort()
  assert.deepEqual(statuses, ['done', 'ignored', 'ignored', 'unknown'])

  // responder 缺失也不崩
  const noResponder = createInbound({ config: {}, store: createFakeStore(), clock: { now: () => 5000 }, bus: createFakeBus() })
  r = await noResponder.ingest(biliEvent({ messageId: 'm-none' }))
  assert.equal(r.accepted, true)
  assert.equal(r.reason, 'responder_unavailable')
})

test('inbound 重启不重复：同一 store 新建实例后旧消息仍判 duplicate；store 未实现时退回内存去重不死循环', async () => {
  const store = createFakeStore()
  const responder1 = recordingResponder()
  const inbound1 = createInbound({ config: {}, store, clock: { now: () => 5000 }, responder: responder1, bus: createFakeBus() })
  assert.equal((await inbound1.ingest(biliEvent({ messageId: 'm-restart' }))).accepted, true)

  // 模拟重启：新实例、新 responder，同一持久化 store
  const responder2 = recordingResponder()
  const inbound2 = createInbound({ config: {}, store, clock: { now: () => 6000 }, responder: responder2, bus: createFakeBus() })
  const dup = await inbound2.ingest(biliEvent({ messageId: 'm-restart' }))
  assert.equal(dup.accepted, false)
  assert.equal(dup.duplicate, true)
  assert.equal(dup.status, 'done')
  assert.equal(responder2.handled.length, 0)
  // 原实例游标仍在
  assert.equal(Object.keys(await inbound2.cursors()).length, 1)

  // store.transact 抛 NOT_IMPLEMENTED：进程内去重仍生效
  const stubStore = {
    async transact() {
      const e = new Error('store not implemented')
      e.code = 'NOT_IMPLEMENTED'
      throw e
    },
  }
  const responder3 = recordingResponder()
  const inbound3 = createInbound({ config: {}, store: stubStore, clock: { now: () => 5000 }, responder: responder3, bus: createFakeBus() })
  assert.equal((await inbound3.ingest(biliEvent({ messageId: 'm-mem' }))).duplicate, false)
  const dupMem = await inbound3.ingest(biliEvent({ messageId: 'm-mem' }))
  assert.equal(dupMem.duplicate, true)
  assert.equal(responder3.handled.length, 1)

  // store 抛其它错误：明确失败，不执行 responder
  const brokenStore = {
    async transact() {
      throw new Error('disk full')
    },
  }
  const responder4 = recordingResponder()
  const inbound4 = createInbound({ config: {}, store: brokenStore, clock: { now: () => 5000 }, responder: responder4, bus: createFakeBus() })
  const failed = await inbound4.ingest(biliEvent({ messageId: 'm-broken' }))
  assert.deepEqual(failed, { accepted: false, reason: 'store_error' })
  assert.equal(responder4.handled.length, 0)
})

test('inbound.pollOnce B 站：newSessions 夹具入站、跳过自己发的、二次轮询不重复、新消息继续入站、游标推进', async () => {
  const state = JSON.parse(JSON.stringify(biliFixture))
  const calls = { newSessions: 0, history: [], sendText: 0 }
  const account = {
    messages: {
      async newSessions() {
        calls.newSessions++
        return state
      },
      async history(peer) {
        calls.history.push(peer)
        return []
      },
      async sendText() {
        calls.sendText++
      },
      async sendImage() {
        calls.sendText++
      },
      async recall() {
        calls.sendText++
      },
    },
  }
  const ctx = {
    bilibili: { accounts: () => ['70002'], account: (uid) => ({ ...account, uid }) },
    logger: { warn() {} },
  }
  const { inbound, responder, bus } = makeInbound({ ctx, config: { bili: '70002' } })
  const first = await inbound.pollOnce(1766000005000)
  assert.equal(first.ingested, 1)
  assert.equal(first.duplicates, 0)
  assert.deepEqual(first.sites.bili, { available: true, fetched: 1, ingested: 1, duplicates: 0 })
  assert.equal(first.sites.douyin.available, false)
  assert.equal(first.sites.douyin.reason, 'douyin_inbox_unavailable')
  assert.equal(responder.handled.length, 1)
  assert.equal(calls.newSessions, 1)
  assert.equal(calls.sendText, 0)
  const env = responder.handled[0]
  assert.equal(env.platform, 'bili')
  assert.equal(env.kind, 'dm')
  assert.equal(env.botId, '70002')
  assert.equal(env.selfId, '70002')
  assert.equal(env.chatId, '90001')
  assert.equal(env.senderId, '90001')
  assert.equal(env.messageId, 'bili-msg-1')
  assert.equal(env.text.includes('BV1xx411c7mD'), true)
  assert.equal(env.at, 1766000000000)
  assert.equal(bus.events.filter((e) => e.name === 'inbound.message').length, 1)

  // 二次轮询：拉到同样 1 条，但判重复，不再调用 responder
  const second = await inbound.pollOnce(1766000006000)
  assert.equal(second.ingested, 0)
  assert.equal(second.duplicates, 1)
  assert.equal(second.sites.bili.fetched, 1)
  assert.equal(second.sites.bili.duplicates, 1)
  assert.equal(responder.handled.length, 1)

  // 新消息追加：只处理新消息
  state.sessions[0].messages.push({ id: 'bili-msg-2', senderId: '90001', text: '第二条新消息', at: 1766000002000 })
  const third = await inbound.pollOnce(1766000007000)
  assert.equal(third.ingested, 1)
  assert.equal(third.duplicates, 1)
  assert.equal(responder.handled.length, 2)
  assert.equal(responder.handled[1].messageId, 'bili-msg-2')
  const cursors = await inbound.cursors()
  const key = Object.keys(cursors).find((k) => cursors[k].chatHash === hash12('90001'))
  assert.equal(cursors[key].chatId, undefined)
  assert.equal(cursors[key].lastMessageId, undefined)
  assert.equal(cursors[key].lastMessageHash, hash12('bili-msg-2'))
  assert.equal(cursors[key].lastAt, 1766000002000)
  assert.equal(cursors[key].accountId, undefined)
  assert.equal(cursors[key].accountHash, hash12('70002'))
})

test('inbound.pollOnce B 站：仅 history 的平铺消息也能读；真实 SDK 只有 sendText/sendImage/recall 时如实不可用', async () => {
  // 只有 history()，返回平铺消息（含自己发的）
  const messages = [
    { id: 'h1', senderId: '90001', text: '历史消息一', at: 1000 },
    { id: 'h-own', senderId: '70002', text: '自己发的', at: 1001 },
    { id: 'h2', senderId: '90001', text: '历史消息二', at: 1002 },
  ]
  const ctx1 = {
    bilibili: {
      accounts: () => ['70002'],
      account: () => ({ messages: { async history() { return { messages } } } }),
    },
  }
  let w = makeInbound({ ctx: ctx1, config: { bili: '70002' } })
  let out = await w.inbound.pollOnce(2000)
  assert.equal(out.ingested, 2)
  assert.equal(out.sites.bili.available, true)
  assert.deepEqual(w.responder.handled.map((e) => e.messageId), ['h1', 'h2'])

  // 真实 SDK beta.48：messages 只有 sendText/sendImage/recall，不得伪造入站
  const realShapeCtx = {
    bilibili: {
      accounts: () => ['70002'],
      account: () => ({ messages: { async sendText() {}, async sendImage() {}, async recall() {} } }),
    },
  }
  const w2 = makeInbound({ ctx: realShapeCtx, config: { bili: '70002' } })
  out = await w2.inbound.pollOnce(2000)
  assert.equal(out.ingested, 0)
  assert.equal(out.sites.bili.available, false)
  assert.equal(out.sites.bili.reason, 'bili_messages_inbox_unavailable')
  assert.equal(w2.responder.handled.length, 0)

  // 没有任何账号服务 / 没有账号绑定
  let w3 = makeInbound({ ctx: undefined })
  out = await w3.inbound.pollOnce(2000)
  assert.equal(out.ingested, 0)
  assert.equal(out.sites.bili.reason, 'bilibili_unavailable')
  assert.equal(out.sites.douyin.reason, 'douyin_inbox_unavailable')
  let w4 = makeInbound({ ctx: { bilibili: { accounts: () => [], account: () => null } } })
  out = await w4.inbound.pollOnce(2000)
  assert.equal(out.sites.bili.reason, 'no_bound_account')

  // ctx.get('bilibili') 取服务也可用
  const viaGet = {
    get(name) {
      if (name !== 'bilibili') return null
      return { accounts: () => ['70002'], account: () => ({ messages: { async history() { return { messages: [{ id: 'g1', senderId: '90001', text: 'hi', at: 1 }] } } } }) }
    },
  }
  w = makeInbound({ ctx: viaGet })
  out = await w.inbound.pollOnce(2000)
  assert.equal(out.ingested, 1)
})

test('inbound.pollOnce 抖音：经平台账号 withPage 读取私信（跳过自己），无 reader 或页面抛错不崩', async () => {
  const siteCalls = []
  const fakePage = { async evaluate() { return null } }
  const ctx = {
    platformAccounts: {
      async withPage(site, read, signal, onBlocked) {
        siteCalls.push(site)
        return read(fakePage)
      },
    },
  }
  const accounts = { async list() { return [{ site: 'douyin', uid: 'dy-self', nickname: '大肥鱼的抖音' }] } }
  let w = makeInbound({ ctx, accounts, douyinReader: () => JSON.parse(JSON.stringify(douyinFixture)) })
  let out = await w.inbound.pollOnce(3000)
  assert.equal(out.ingested, 1)
  assert.deepEqual(out.sites.douyin, { available: true, fetched: 1, ingested: 1, duplicates: 0 })
  assert.equal(siteCalls[0], '抖音')
  assert.equal(w.responder.handled.length, 1)
  const env = w.responder.handled[0]
  assert.equal(env.platform, 'douyin')
  assert.equal(env.kind, 'dm')
  assert.equal(env.botId, 'dy-self')
  assert.equal(env.chatId, 'peer-d')
  assert.equal(env.senderId, 'peer-d')
  assert.equal(env.messageId, 'douyin-msg-1')
  assert.equal(env.text.includes('7300000000000000001'), true)
  // 二次轮询不重复
  out = await w.inbound.pollOnce(4000)
  assert.equal(out.ingested, 0)
  assert.equal(out.duplicates, 1)

  // 只用 accounts.withPage（站点名传 'douyin'）也能工作；conversations 结构也支持
  const calls2 = []
  const accounts2 = {
    async list() { return [{ site: 'douyin', uid: 'dy-self' }] },
    async withPage(site, read) {
      calls2.push(site)
      return read(fakePage)
    },
  }
  const reader2 = () => ({ conversations: [{ peerId: 'peer-x', messages: [{ id: 'cx1', senderId: 'peer-x', text: 'hi', at: 1000 }, { id: 'cx-own', fromSelf: true, text: 'own', at: 1001 }] }] })
  w = makeInbound({ accounts: accounts2, douyinReader: reader2 })
  out = await w.inbound.pollOnce(3000)
  assert.equal(calls2[0], 'douyin')
  assert.equal(out.ingested, 1)
  assert.equal(w.responder.handled[0].chatId, 'peer-x')

  // 有 reader 但没有平台账号服务
  w = makeInbound({ douyinReader: () => ({ messages: [] }) })
  out = await w.inbound.pollOnce(3000)
  assert.equal(out.sites.douyin.available, false)
  assert.equal(out.sites.douyin.reason, 'platform_accounts_unavailable')

  // 页面读取抛普通异常：pollOnce 不崩，本次 ingested=0
  w = makeInbound({ ctx, accounts, douyinReader: () => { throw new Error('dom changed') } })
  out = await w.inbound.pollOnce(3000)
  assert.equal(out.ingested, 0)
  assert.equal(out.sites.douyin.available, false)
  assert.equal(out.sites.douyin.reason, 'douyin_read_failed')
  assert.equal(w.responder.handled.length, 0)
})

test('inbound.peekDouyin：未读变多才点进会话读（先随机等几秒）；角标正常时兜底轮询拉长到 15 分钟', async () => {
  const fakePage = { async evaluate() { return null } }
  const reads = []
  const ctx = {
    platformAccounts: {
      async withPage(site, read) { return read(fakePage) },
    },
  }
  const accounts = { async list() { return [{ site: 'douyin', uid: 'dy-self' }] } }
  let unread = 0
  const peek = async () => unread
  peek.ready = () => true
  const reader = (page, opt) => { reads.push(opt?.now ?? 0); return JSON.parse(JSON.stringify(douyinFixture)) }
  const waits = []
  const w = makeInbound({
    ctx, accounts, douyinReader: reader, douyinPeek: peek, douyinEveryMs: 180000,
    random: () => 0.5, sleep: async (ms) => { waits.push(ms) },
  })
  // 未读没变：只看一眼角标，不点进会话
  assert.deepEqual(await w.inbound.peekDouyin(), { peeked: true, unread: 0, triggered: false })
  assert.equal(reads.length, 0)
  // 未读变多：等几秒再读，消息进来
  unread = 1
  const hit = await w.inbound.peekDouyin()
  assert.equal(hit.triggered, true)
  assert.equal(waits.length, 1)
  assert.ok(waits[0] >= 500 && waits[0] <= 1500, `随机等待 ${waits[0]}ms 不在 0.5~1.5 秒`)
  assert.equal(reads.length, 1)
  assert.equal(w.responder.handled.length, 1)
  // 未读保持不变：不再点进去
  await w.inbound.peekDouyin()
  assert.equal(reads.length, 1)
  // 刚跳回停靠页（-2）：这次不算数，不把基线改成 0，下次读到同样的未读数也不会误触发
  unread = -2
  assert.deepEqual(await w.inbound.peekDouyin(), { peeked: true, unread: -2, triggered: false, reason: 'parked' })
  unread = 1
  assert.equal((await w.inbound.peekDouyin()).triggered, false)
  assert.equal(reads.length, 1)
  // 角标读得到时，到点的兜底轮询被拉长到 15 分钟，不会 3 分钟就点进会话
  const out = await w.inbound.pollOnce(Number(reads[0]) + 200000)
  assert.equal(out.sites.douyin.reason, 'douyin_throttled')

  // 找不到私信入口（-1）：不接管，兜底轮询照旧 3 分钟
  unread = -1
  const w2 = makeInbound({ ctx, accounts, douyinReader: reader, douyinPeek: peek, douyinEveryMs: 180000, sleep: async () => {} })
  assert.deepEqual(await w2.inbound.peekDouyin(), { peeked: true, unread: -1, triggered: false, reason: 'no_entry' })
  await w2.inbound.pollOnce(1000)
  const out2 = await w2.inbound.pollOnce(1000 + 200000)
  assert.equal(out2.sites.douyin.available, true)

  // 浏览器正被写动作占着（BUSY）：当次放弃，不报错
  const busy = async () => { const e = new Error('忙'); e.code = 'BUSY'; throw e }
  busy.ready = () => true
  const w3 = makeInbound({ ctx, accounts, douyinReader: reader, douyinPeek: busy })
  assert.deepEqual(await w3.inbound.peekDouyin(), { peeked: false, reason: 'BUSY' })
  // 掉登录：歇 30 分钟，不反复去撞
  let hits = 0
  const logout = async () => { hits++; const e = new Error('要登录'); e.kind = 'login'; throw e }
  logout.ready = () => true
  const w4 = makeInbound({ ctx, accounts, douyinReader: reader, douyinPeek: logout })
  await w4.inbound.peekDouyin()
  assert.deepEqual(await w4.inbound.peekDouyin(), { peeked: false, reason: 'paused' })
  assert.equal(hits, 1)
  // 没配 peek 时直接跳过
  assert.deepEqual(await makeInbound({ ctx, accounts }).inbound.peekDouyin(), { peeked: false, reason: 'no_peek' })
})

test('挂着听：WS 大帧触发读主人私信，心跳不触发；WS 正常时角标 2–3 分钟看一次，断了退回 8–15 秒', async () => {
  const clock = fakeClock()
  const watch = { alive: true, open: true, openedAt: clock.now(), lastHeartbeatAt: clock.now(), lastSignalAt: 0, signals: 0 }
  const reads = []
  const peeks = []
  const fakePage = {}
  const ctx = {
    platformAccounts: { async withPage(site, read) { return read(fakePage) } },
    intervals: {},
    setInterval(fn, ms, name) { this.intervals[name] = fn; return () => {} },
    logger: { warn() {} },
  }
  const peek = async () => { peeks.push(clock.now()); return 0 }
  peek.ready = () => true
  peek.listen = async () => watch
  const reader = () => { reads.push(clock.now()); return { messages: [] } }
  const w = makeInbound({
    ctx, clock, config: { dmAutoReply: true }, accounts: { async list() { return [] } },
    douyinReader: reader, douyinPeek: peek, douyinEveryMs: 180000, random: () => 0, sleep: async () => {},
  })
  await w.inbound.start()
  const tick = async () => { ctx.intervals['fish-inbound-douyin-peek'](); await new Promise((r) => setTimeout(r, 0)); await w.inbound.flush() }
  // 第一次：读角标并装上监听
  await tick()
  assert.equal(peeks.length, 1)
  assert.equal(w.inbound.listenStatus().healthy, true)
  // WS 正常：心跳在跳，下一次读角标至少 2 分钟后
  for (let i = 0; i < 20; i++) { clock.advance(3000); watch.lastHeartbeatAt = clock.now(); await tick() }
  assert.equal(peeks.length, 1, '60 秒内不再读角标')
  assert.equal(reads.length, 0, '心跳不触发读')
  // 大帧来了：下一个 tick 就去读
  watch.lastSignalAt = clock.now(); watch.signals = 1
  await tick()
  await new Promise((r) => setTimeout(r, 0))
  assert.equal(reads.length, 1, '大帧触发读一次')
  // 同一个信号不重复读
  clock.advance(3000); await tick()
  assert.equal(reads.length, 1)
  // 自己读私信刚结束 5 秒内冒出来的帧（我们读/发产生的回显）不算
  watch.lastSignalAt = clock.now()
  assert.deepEqual(await w.inbound.onSignal(), { triggered: false, reason: 'own_read' })
  // WS 断了：退回 8–15 秒读角标
  watch.open = false
  clock.advance(200000); await tick()
  const n = peeks.length
  clock.advance(9000); await tick()
  assert.equal(peeks.length, n + 1, 'WS 断开后 8 秒多就再读角标')
  assert.equal(w.inbound.listenStatus().healthy, false)
  // 连着但 2 分钟没有任何帧：也算不健康
  watch.open = true
  clock.advance(130000)
  assert.equal(w.inbound.listenStatus().healthy, false)
  await w.inbound.stop()
})

test('挂着听：读私信自己一小时跳页到上限就停掉盯角标，听信号读限成 2 分钟一次，兜底 5 分钟读；刷视频的跳页不算', async () => {
  const clock = fakeClock()
  const watch = { alive: true, open: true, openedAt: clock.now(), lastHeartbeatAt: clock.now(), lastSignalAt: 0, signals: 0 }
  // 浏览器总跳页数：刷视频也会让它涨，但只有私信读写期间涨的才算私信的
  let navs = 0
  let perRead = 2
  const fakePage = { navStats: () => ({ count: navs, limit: 20, over: navs >= 20 }) }
  const warns = []
  const reads = []
  const ctx = { platformAccounts: { async withPage(site, read) { return read(fakePage) } }, logger: { warn: (m) => warns.push(m) } }
  const peek = async () => 0
  peek.ready = () => true
  peek.listen = async () => watch
  const w = makeInbound({
    ctx, clock, accounts: { async list() { return [] } },
    douyinReader: () => { reads.push(clock.now()); navs += perRead; return { messages: [] } }, douyinPeek: peek, douyinEveryMs: 180000, sleep: async () => {},
  })
  // 刷视频跳了 30 次：浏览器总数早过 20，私信照样能读
  navs = 30
  await w.inbound.peekDouyin()
  clock.advance(10000)
  watch.lastSignalAt = clock.now()
  assert.equal((await w.inbound.onSignal()).triggered, true)
  assert.equal(reads.length, 1)
  assert.equal(w.inbound.listenStatus().navOver, false, '刷视频的跳页不占私信额度')
  // 这次读私信把跳页数顶到上限
  perRead = 18
  clock.advance(10000)
  watch.lastSignalAt = clock.now()
  assert.equal((await w.inbound.onSignal()).triggered, true)
  assert.equal(reads.length, 2)
  assert.equal(w.inbound.listenStatus().navOver, true)
  assert.equal(warns.filter((m) => m.includes('跳页')).length, 1, '到上限报一次警')
  // 超限后：不读角标；信号照样读，但 2 分钟内只读一次（2026-12-24 🔥 被停掉的信号拖成过期）
  assert.deepEqual(await w.inbound.peekDouyin(), { peeked: false, reason: 'nav_limit' })
  clock.advance(10000)
  watch.lastSignalAt = clock.now()
  perRead = 0
  assert.equal((await w.inbound.onSignal()).triggered, true)
  assert.equal(reads.length, 3)
  clock.advance(10000)
  watch.lastSignalAt = clock.now()
  assert.equal((await w.inbound.onSignal()).triggered, false, '2 分钟内第二个信号先攒着')
  clock.advance(120000)
  assert.equal((await w.inbound.onSignal()).triggered, true, '攒着的信号 2 分钟后照读')
  assert.equal(reads.length, 4)
  // 兜底轮询缩到 5 分钟，短于网关 10 分钟的过期线
  assert.equal((await w.inbound.pollOnce(clock.now() + 200000)).sites.douyin.reason, 'douyin_throttled')
  await w.inbound.pollOnce(clock.now() + 300000)
  assert.equal(reads.length, 5, '5 分钟后照样读私信')
  // 一小时窗口滑过去、计数回落：恢复主动跳页
  clock.advance(3600001)
  await w.inbound.pollOnce(clock.now() + 1800000)
  assert.equal(w.inbound.listenStatus().navOver, false)
})

test('挂着听：读私信撞上浏览器忙（正在刷视频）不等 15 分钟，3–5 秒后只重读抖音一次；等重读期间 busy() 为真，刷视频据此让路', async () => {
  const clock = fakeClock()
  const watch = { alive: true, open: true, openedAt: clock.now(), lastHeartbeatAt: clock.now(), lastSignalAt: 0, signals: 0 }
  let busy = false
  const reads = []
  const ctx = {
    platformAccounts: {
      async withPage(site, read) {
        if (busy) { const e = new Error('忙'); e.code = 'BUSY'; throw e }
        return read({})
      },
    },
    intervals: {},
    setInterval(fn, ms, name) { this.intervals[name] = fn; return () => {} },
    logger: { warn() {} },
  }
  const peek = async () => 0
  peek.ready = () => true
  peek.listen = async () => watch
  const w = makeInbound({
    ctx, clock, config: { dmAutoReply: true }, accounts: { async list() { return [] } },
    douyinReader: () => { reads.push(clock.now()); return { messages: [] } }, douyinPeek: peek, douyinEveryMs: 180000, random: () => 0, sleep: async () => {},
  })
  await w.inbound.start()
  const tick = async () => { ctx.intervals['fish-inbound-douyin-peek'](); for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0)) }
  await tick() // 装上监听
  // 信号来了，但浏览器被刷视频占着：没读成
  busy = true
  clock.advance(10000)
  watch.lastSignalAt = clock.now(); watch.signals = 1
  assert.equal((await w.inbound.onSignal()).triggered, true)
  assert.equal(reads.length, 0)
  assert.equal(w.inbound.busy(), true, '有私信等着重读：刷视频要让路')
  // 刷视频让出浏览器了，3 秒内还不重试
  busy = false
  clock.advance(2900); await tick()
  assert.equal(reads.length, 0)
  // 到点只重读抖音一次
  clock.advance(200); await tick()
  assert.equal(reads.length, 1, '3 秒后重读')
  assert.equal(w.inbound.busy(), false, '读完了不再拦着刷视频')
  clock.advance(15000); await tick()
  assert.equal(reads.length, 1, '读成了就不再重试')
  await w.inbound.stop()
})

test('inbound blocked 状态发 account.blocked 仅一次（冷却内去重、跨恢复后可再次提醒）；普通读取异常不崩', async () => {
  let mode = 'verify'
  let newSessionsCalls = 0
  const account = {
    messages: {
      async newSessions() {
        newSessionsCalls++
        if (mode === 'verify') {
          const e = new Error('需要滑块验证')
          e.kind = 'verify'
          throw e
        }
        if (mode === 'boom') throw new Error('boom')
        return { sessions: [] }
      },
    },
  }
  const ctx = { bilibili: { accounts: () => ['70002'], account: () => account }, logger: { warn() {} } }
  const clock = { now: () => 100000 }
  const { inbound, bus } = makeInbound({ ctx, config: { bili: '70002', notifyCooldownHours: 1 }, clock })
  let out = await inbound.pollOnce(100000)
  assert.equal(out.ingested, 0)
  assert.deepEqual(out.sites.bili, { available: false, blocked: 'verify', notified: true, reason: 'verify' })
  let blockedEvents = bus.events.filter((e) => e.name === 'account.blocked')
  assert.equal(blockedEvents.length, 1)
  assert.deepEqual(blockedEvents[0].payload, { site: 'bili', state: 'verify', at: 100000 })

  // 冷却内重复 blocked：不再发通知
  out = await inbound.pollOnce(100000 + 1000)
  assert.equal(out.sites.bili.notified, false)
  assert.equal(bus.events.filter((e) => e.name === 'account.blocked').length, 1)

  // 超过冷却时间（1 小时）再次 blocked：再提醒一次
  out = await inbound.pollOnce(100000 + 3600001)
  assert.equal(out.sites.bili.notified, true)
  assert.equal(bus.events.filter((e) => e.name === 'account.blocked').length, 2)

  // 普通异常：本次 available=false 原因 bili_read_failed，不当作 blocked，不崩
  mode = 'boom'
  out = await inbound.pollOnce(100000 + 3600002)
  assert.equal(out.sites.bili.available, false)
  assert.equal(out.sites.bili.reason, 'bili_read_failed')
  assert.equal(bus.events.filter((e) => e.name === 'account.blocked').length, 2)

  // 恢复可用：清掉 blocked；再坏时重新提醒
  mode = 'ok'
  out = await inbound.pollOnce(100000 + 3600003)
  assert.equal(out.sites.bili.available, true)
  assert.equal(out.sites.bili.ingested, 0)
  mode = 'verify'
  out = await inbound.pollOnce(100000 + 3600004)
  assert.equal(out.sites.bili.notified, true)
  assert.equal(bus.events.filter((e) => e.name === 'account.blocked').length, 3)

  // 抖音 onBlocked('login') 回调：同样进入 blocked 并只通知一次
  let dyMode = 'login'
  const ctx2 = {
    platformAccounts: {
      async withPage(site, read, signal, onBlocked) {
        if (dyMode === 'login') {
          onBlocked('login')
          const e = new Error('需要登录')
          e.kind = 'login'
          throw e
        }
        return { messages: [] }
      },
    },
  }
  const w2 = makeInbound({ ctx: ctx2, douyinReader: () => ({ messages: [] }), clock: { now: () => 200000 } })
  out = await w2.inbound.pollOnce(200000)
  assert.equal(out.sites.douyin.blocked, 'login')
  assert.equal(out.sites.douyin.notified, true)
  const dyEvents = w2.bus.events.filter((e) => e.name === 'account.blocked')
  assert.equal(dyEvents.length, 1)
  assert.deepEqual(dyEvents[0].payload, { site: 'douyin', state: 'login', at: 200000 })
  out = await w2.inbound.pollOnce(200001)
  assert.equal(out.sites.douyin.notified, false)
  assert.equal(w2.bus.events.filter((e) => e.name === 'account.blocked').length, 1)
  dyMode = 'ok'
  out = await w2.inbound.pollOnce(200002)
  assert.equal(out.sites.douyin.available, true)
  assert.equal(out.sites.douyin.ingested, 0)
})

test('inbound.start/stop：挂中间件与 message 钩子只接平台私信、不吞 next、入队去重；注册轮询并在 stop 释放', async () => {
  const ctx = {
    mw: null,
    handlers: {},
    interval: null,
    intervals: {},
    disposed: { mw: false, on: false, interval: false },
    middleware(fn) {
      this.mw = fn
      return () => {
        this.disposed.mw = true
      }
    },
    on(name, fn) {
      this.handlers[name] = fn
      return () => {
        this.disposed.on = true
      }
    },
    setInterval(fn, ms, name) {
      this.interval = { fn, ms, name }
      this.intervals[name] = { fn, ms, name }
      return () => {
        this.disposed.interval = true
      }
    },
    logger: { warn() {} },
  }
  const { inbound, responder } = makeInbound({ ctx })
  const started = await inbound.start()
  assert.equal(started.started, true)
  assert.deepEqual(started.hooks, { middleware: true, message: true, poll: true, peek: true })
  assert.equal(ctx.intervals['fish-inbound-poll'].ms, 60000)
  assert.equal(ctx.intervals['fish-inbound-douyin-peek'].ms, 3000)
  const again = await inbound.start()
  assert.deepEqual(again, { started: false, reason: 'already_started' })

  let nextCalls = 0
  const next = () => {
    nextCalls++
    return 'next-result'
  }
  // QQ 群/私聊消息不归 inbound 管，直接放行
  assert.equal(ctx.mw({ platform: 'qq', type: 'group', channelId: 'g', userId: 'u', messageId: 'q1', text: 'hi' }, next), 'next-result')
  assert.equal(ctx.mw({ platform: 'qq', type: 'private', userId: 'u', messageId: 'q2', text: 'hi' }, next), 'next-result')
  // B 站私信会话（v0.1 宿主形状）：不阻塞 next，异步入队
  const biliSession = { platform: 'bilibili', isDirect: true, userId: 'u-1', selfId: 'b-owner', messageId: 'bm-1', text: '私信', timestamp: 1000 }
  assert.equal(ctx.mw(biliSession, next), 'next-result')
  // ctx.on('message') 同一会话：去重后只处理一次
  assert.equal(ctx.mw({ ...biliSession, kind: undefined }, next), 'next-result')
  ctx.handlers.message(biliSession)
  // 缺消息号的会话不调度
  ctx.mw({ platform: 'bilibili', isDirect: true, userId: 'u-2', selfId: 'b-owner', text: 'no id' }, next)
  await inbound.flush()
  assert.equal(nextCalls, 5)
  assert.equal(responder.handled.length, 1)
  assert.equal(responder.handled[0].platform, 'bili')
  assert.equal(responder.handled[0].messageId, 'bm-1')

  // 抖音会话经 message 钩子入站
  ctx.handlers.message({ platform: 'douyin', type: 'private', userId: 'dy-peer', selfId: 'dy-self', messageId: 'dm-1', text: '抖音私信', timestamp: 1000 })
  await inbound.flush()
  assert.equal(responder.handled.length, 2)
  assert.equal(responder.handled[1].platform, 'douyin')
  assert.equal(responder.handled[1].kind, 'dm')

  // 轮询定时器可执行（空环境不崩）
  ctx.interval.fn()
  await new Promise((resolve) => setTimeout(resolve, 5))

  await inbound.stop()
  assert.deepEqual(ctx.disposed, { mw: true, on: true, interval: true })
  // stop 之后不再调度
  ctx.mw(biliSession, next)
  ctx.handlers.message({ ...biliSession, messageId: 'bm-after-stop' })
  await inbound.flush()
  assert.equal(responder.handled.length, 2)
  // 再次 stop 幂等
  await inbound.stop()

  // 没有任何宿主钩子也能 start/stop
  const bare = makeInbound({ ctx: {} })
  const bareStarted = await bare.inbound.start()
  assert.equal(bareStarted.started, true)
  assert.deepEqual(bareStarted.hooks, { middleware: false, message: false, poll: false })
  await bare.inbound.stop()
})

test('inbound 轮询门控：私信功能都关时定时回调不拉平台接口；开启 dmAutoReply 后才真的低频轮询（60s）', async () => {
  let calls = 0
  const account = { messages: { async newSessions() { calls++; return { sessions: [] } } } }
  const makeCtx = () => ({
    bilibili: { accounts: () => ['70002'], account: () => account },
    interval: null,
    intervals: {},
    setInterval(fn, ms, name) { this.interval = { fn, ms, name }; this.intervals[name] = { fn, ms, name }; return () => {} },
    logger: { warn() {} },
  })
  // 默认开关（dmAutoReply/dmAutoSendVideo 皆非 true）：到点也不轮询
  const ctx1 = makeCtx()
  const w1 = makeInbound({ ctx: ctx1, config: {} })
  await w1.inbound.start()
  assert.equal(ctx1.intervals['fish-inbound-poll'].ms, 60000)
  ctx1.intervals['fish-inbound-poll'].fn()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 0)
  assert.equal(w1.responder.handled.length, 0)
  await w1.inbound.stop()
  // 开启 dmAutoReply：到点才真的轮询
  const ctx2 = makeCtx()
  const w2 = makeInbound({ ctx: ctx2, config: { dmAutoReply: true } })
  await w2.inbound.start()
  ctx2.intervals['fish-inbound-poll'].fn()
  await new Promise((resolve) => setTimeout(resolve, 5))
  assert.equal(calls, 1)
  await w2.inbound.stop()
})

test('inbound.pollOnce B 站真实形状：session_list/talker_id、fetch_session_msgs 的 msg_key/sender_uid/msg_type/content；只收对方发给自己的用户单聊，跳过撤回与自己发的', async () => {
  const sessionList = {
    session_list: [
      { talker_id: '90001', session_type: 1, max_seqno: '1766000000001000', ack_seqno: '0', unread_count: 6 },
      { talker_id: 'grp-1', session_type: 2, max_seqno: '10', ack_seqno: '0', unread_count: 1 },
    ],
  }
  const historyMessages = {
    '90001': [
      { msg_key: '90071966000000000001', msg_seqno: '1766000000001000', sender_uid: '90001', receiver_type: 1, receiver_id: '70002', msg_type: 1, msg_status: 0, timestamp: 1766000000000, content: JSON.stringify({ content: '真实形状的私信 https://www.bilibili.com/video/BV1xx411c7mD' }) },
      { msg_key: '90071966000000000002', msg_seqno: '1766000000001001', sender_uid: '90001', receiver_id: '70002', msg_type: 7, msg_status: 0, timestamp: 1766000001000, title: '分享视频标题', author: 'UP主', bvid: 'BV1xx411c7mD', jump_url: 'https://www.bilibili.com/video/BV1xx411c7mD' },
      { msg_key: '90071966000000000003', msg_seqno: '1766000000001002', sender_uid: '90001', receiver_id: '70002', msg_type: 1, msg_status: 1, timestamp: 1766000002000, content: JSON.stringify({ content: '已撤回的消息' }) },
      { msg_key: '90071966000000000004', msg_seqno: '1766000000001003', sender_uid: '90001', receiver_id: '70002', msg_type: 5, msg_status: 0, timestamp: 1766000003000, content: JSON.stringify('90071966000000000001') },
      { msg_key: '90071966000000000005', msg_seqno: '1766000000001004', sender_uid: '70002', receiver_id: '90001', msg_type: 1, msg_status: 0, timestamp: 1766000004000, content: JSON.stringify({ content: '自己发的不收' }) },
      { msg_key: '90071966000000000006', msg_seqno: '1766000000001005', sender_uid: '90001', receiver_id: '70099', msg_type: 1, msg_status: 0, timestamp: 1766000005000, content: JSON.stringify({ content: '发给别人的不收' }) },
    ],
  }
  const peers = []
  const ctx = {
    bilibili: {
      accounts: () => ['70002'],
      account: () => ({
        messages: {
          async newSessions() { return sessionList },
          async history(peer) { peers.push(peer); return { messages: historyMessages[peer] || [] } },
        },
      }),
    },
  }
  const w = makeInbound({ ctx, config: { bili: '70002' } })
  const out = await w.inbound.pollOnce(1766000010000)
  assert.deepEqual(peers, ['90001'])
  assert.equal(out.ingested, 2)
  assert.equal(out.sites.bili.available, true)
  assert.equal(w.responder.handled.length, 2)
  const first = w.responder.handled[0]
  assert.equal(first.platform, 'bili')
  assert.equal(first.kind, 'dm')
  assert.equal(first.chatId, '90001')
  assert.equal(first.senderId, '90001')
  assert.equal(first.messageId, '90071966000000000001')
  assert.equal(first.text, '真实形状的私信 https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(first.at, 1766000000000)
  const card = w.responder.handled[1]
  assert.equal(card.messageId, '90071966000000000002')
  assert.match(card.text, /分享视频：分享视频标题/)
  assert.match(card.text, /UP：UP主/)
  assert.match(card.text, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
})

test('inbound 时间戳缺失/非法：B 站与抖音私信信封 at 用轮询时刻并标 atKnown:false；合法时间戳不带该字段', async () => {
  // B 站：消息没有 timestamp / timestamp 为 0 / 正常时间戳
  const sessionList = { session_list: [{ talker_id: '90001', session_type: 1, max_seqno: '3', ack_seqno: '0', unread_count: 3 }] }
  const historyMessages = {
    '90001': [
      { msg_key: 'k-1', msg_seqno: '1', sender_uid: '90001', receiver_type: 1, receiver_id: '70002', msg_type: 1, msg_status: 0, content: JSON.stringify({ content: '没有时间戳' }) },
      { msg_key: 'k-2', msg_seqno: '2', sender_uid: '90001', receiver_id: '70002', msg_type: 1, msg_status: 0, timestamp: 0, content: JSON.stringify({ content: '零时间戳' }) },
      { msg_key: 'k-3', msg_seqno: '3', sender_uid: '90001', receiver_id: '70002', msg_type: 1, msg_status: 0, timestamp: 1766000000000, content: JSON.stringify({ content: '有时间戳' }) },
      // 真实 B 站接口给的是秒（2026-12-22 实号：不换算会被网关当成 1970 年判过期）
      { msg_key: 'k-4', msg_seqno: '4', sender_uid: '90001', receiver_id: '70002', msg_type: 1, msg_status: 0, timestamp: 1766000005, content: JSON.stringify({ content: '秒级时间戳' }) },
    ],
  }
  const ctx = {
    bilibili: {
      accounts: () => ['70002'],
      account: () => ({ messages: { async newSessions() { return sessionList }, async history(peer) { return { messages: historyMessages[peer] || [] } } } }),
    },
  }
  const w = makeInbound({ ctx, config: { bili: '70002' } })
  const out = await w.inbound.pollOnce(1766000010000)
  assert.equal(out.ingested, 4)
  const byId = (list, id) => list.find((e) => e.messageId === id)
  const a = byId(w.responder.handled, 'k-1')
  const b = byId(w.responder.handled, 'k-2')
  const c = byId(w.responder.handled, 'k-3')
  // 缺时间戳/零时间戳：atKnown:false；再次归一化时 at 换成处理时刻（clock 5000），不会伪装成真实入站时间
  assert.equal(a.atKnown, false); assert.equal(a.at, 5000)
  assert.equal(b.atKnown, false); assert.equal(b.at, 5000)
  assert.equal(c.at, 1766000000000); assert.equal('atKnown' in c, false)
  assert.equal(byId(w.responder.handled, 'k-4').at, 1766000005000)

  // 抖音：at 为 0 / 缺省 / 合法
  const accounts = {
    async list() { return [{ site: 'douyin', uid: 'dy-self', nickname: '大肥鱼的抖音' }] },
    async withPage(site, read) { return read({}) },
  }
  const reader = () => ({
    conversations: [{
      peerId: 'peer-x',
      messages: [
        { id: 'd-1', senderId: 'peer-x', text: '零时间', at: 0 },
        { id: 'd-2', senderId: 'peer-x', text: '没时间' },
        { id: 'd-3', senderId: 'peer-x', text: '有时间', at: 1700 },
      ],
    }],
  })
  const w2 = makeInbound({ accounts, douyinReader: reader })
  const out2 = await w2.inbound.pollOnce(9000)
  assert.equal(out2.ingested, 3)
  const d1 = byId(w2.responder.handled, 'd-1')
  const d2 = byId(w2.responder.handled, 'd-2')
  const d3 = byId(w2.responder.handled, 'd-3')
  assert.equal(d1.atKnown, false); assert.equal(d1.at, 5000)
  assert.equal(d2.atKnown, false); assert.equal(d2.at, 5000)
  assert.equal(d3.at, 1700); assert.equal('atKnown' in d3, false)
})

test('inbound 非文字私信：B 站图片(2)/表情(6) 变成一句话并带图片地址；抖音表情的 media 透传到信封', async () => {
  const sessionList = { session_list: [{ talker_id: '90001', session_type: 1, max_seqno: '3', ack_seqno: '0', unread_count: 3 }] }
  const msgs = [
    { msg_key: 'p-1', msg_seqno: '1', sender_uid: '90001', receiver_id: '70002', msg_type: 2, msg_status: 0, timestamp: 1766000000000, content: JSON.stringify({ url: 'https://i0.hdslb.com/bfs/im/a.png', height: 10, width: 10 }) },
    { msg_key: 'p-2', msg_seqno: '2', sender_uid: '90001', receiver_id: '70002', msg_type: 6, msg_status: 0, timestamp: 1766000001000, content: JSON.stringify({ url: 'https://i0.hdslb.com/bfs/emote/b.gif', height: 10, width: 10 }) },
    { msg_key: 'p-3', msg_seqno: '3', sender_uid: '90001', receiver_id: '70002', msg_type: 6, msg_status: 0, timestamp: 1766000002000, content: JSON.stringify({ url: 'javascript:alert(1)' }) },
  ]
  const ctx = { bilibili: { accounts: () => ['70002'], account: () => ({ messages: { async newSessions() { return sessionList }, async history() { return { messages: msgs } } } }) } }
  const w = makeInbound({ ctx, config: { bili: '70002' } })
  await w.inbound.pollOnce(1766000010000)
  const got = w.responder.handled.map((e) => [e.text, e.media])
  assert.deepEqual(got, [
    ['[发了一张图片]', { type: 'image', url: 'https://i0.hdslb.com/bfs/im/a.png' }],
    ['[发了一个表情包]', { type: 'sticker', url: 'https://i0.hdslb.com/bfs/emote/b.gif' }],
    ['[发了一个表情包]', { type: 'sticker' }],
  ])

  const dyCtx = { platformAccounts: { async withPage(site, read) { return read({}) } } }
  const dyAccounts = { async list() { return [{ site: 'douyin', uid: 'dy-self' }] } }
  const reader = () => ({ messages: [{ messageId: 'd-1', senderId: 'peer-d', chatId: 'peer-d', text: '[发了一个表情：比心]', at: 2500, media: { type: 'sticker', url: 'https://p3.douyinpic.com/s.gif', name: '比心', messageId: 'd-1', junk: 'x' } }] })
  const w2 = makeInbound({ ctx: dyCtx, accounts: dyAccounts, douyinReader: reader })
  await w2.inbound.pollOnce(3000)
  assert.equal(w2.responder.handled[0].text, '[发了一个表情：比心]')
  assert.deepEqual(w2.responder.handled[0].media, { type: 'sticker', url: 'https://p3.douyinpic.com/s.gif', name: '比心', messageId: 'd-1' }, '信封只留白名单字段')
})
