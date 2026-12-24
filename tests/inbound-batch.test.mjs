/** 私信连发合并（入站侧）：等安静 3 秒 / 最多 30 秒、同会话合一批、每条记 done、游标到最后一条、重启不重回、信号入口。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createInbound, BATCH_QUIET_MS, BATCH_MAX_MS } from '../lib/inbound/index.mjs'
import { hash12 } from '../lib/core/ids.mjs'
import { createFakeStore, createFakeBus } from './fixtures/inbound/fakes.mjs'

/** 假时钟 + 假定时器：advance(ms) 把到点的定时器按顺序触发。 */
function fakeTime(start = 100000) {
  const timers = []
  const clock = { t: start, now: () => clock.t }
  function setTimer(fn, ms) {
    const row = { fn, due: clock.t + ms, done: false }
    timers.push(row)
    return () => { row.done = true }
  }
  async function advance(ms) {
    const end = clock.t + ms
    for (;;) {
      const next = timers.filter((r) => !r.done && r.due <= end).sort((a, b) => a.due - b.due)[0]
      if (!next) break
      clock.t = next.due
      next.done = true
      next.fn()
    }
    clock.t = end
  }
  return { clock, setTimer, advance, live: () => timers.filter((r) => !r.done).length }
}

function batchResponder(result = { handled: true, replied: true, receipt: 'rcpt-b', requestId: 'req-b' }) {
  const calls = []
  return {
    calls,
    async handle(env) { calls.push([env]); return typeof result === 'function' ? result([env]) : result },
    async handleBatch(envs) { calls.push(envs); return typeof result === 'function' ? result(envs) : result },
  }
}

const bili = (id, at, extra = {}) => ({ platform: 'bili', kind: 'dm', botId: 'b-self', selfId: 'b-self', chatId: 'u-owner', senderId: 'u-owner', messageId: id, text: `话${id}`, at, site: 'bili', ...extra })
const douyin = (id, at, extra = {}) => ({ platform: 'douyin', kind: 'dm', botId: 'dy-self', selfId: 'dy-self', chatId: 'd-owner', senderId: 'd-owner', messageId: id, text: `话${id}`, at, site: 'douyin', ...extra })

function make(opts = {}) {
  const time = opts.time || fakeTime()
  const store = opts.store || createFakeStore()
  const responder = opts.responder || batchResponder()
  const bus = createFakeBus()
  const inbound = createInbound({ config: opts.config || {}, store, clock: time.clock, responder, bus, setTimer: time.setTimer, ...(opts.deps || {}) })
  return { inbound, responder, store, bus, time }
}

test('常量：安静 3 秒、最多 30 秒', () => {
  assert.equal(BATCH_QUIET_MS, 3000)
  assert.equal(BATCH_MAX_MS, 30000)
})

for (const [name, mk] of [['B 站', bili], ['抖音', douyin]]) {
  test(`${name}：连发 3 条，安静 3 秒后合成一批只交一次、顺序按时间；每条记 done、游标到最后一条`, async () => {
    const w = make()
    // 故意乱序到达，按 at 排
    assert.equal((await w.inbound.offer(mk('m2', 2000))).status, 'pending')
    await w.time.advance(2000)
    await w.inbound.offer(mk('m1', 1000))
    await w.time.advance(2000)
    await w.inbound.offer(mk('m3', 3000))
    // 重复读到同一条：不进批
    assert.equal((await w.inbound.offer(mk('m3', 3000))).duplicate, true)
    await w.time.advance(2999)
    assert.equal(w.responder.calls.length, 0, '没安静够 3 秒不处理')
    await w.time.advance(1)
    await w.inbound.flush()
    assert.equal(w.responder.calls.length, 1)
    assert.deepEqual(w.responder.calls[0].map((e) => e.messageId), ['m1', 'm2', 'm3'])
    const recs = Object.values(w.store.raw.inbox.processed)
    assert.equal(recs.length, 3)
    for (const r of recs) {
      assert.equal(r.status, 'done')
      assert.equal(r.replied, true)
      assert.equal(r.receipt, 'rcpt-b')
    }
    const cur = Object.values(w.store.raw.inbox.cursors)
    assert.equal(cur.length, 1)
    assert.equal(cur[0].lastMessageHash, hash12('m3'))
    assert.equal(cur[0].lastAt, 3000)
    assert.equal(w.bus.events.filter((e) => e.name === 'inbound.message').length, 3)
    assert.equal(w.bus.events.filter((e) => e.name === 'inbound.reply').length, 1, '只回了一句，回执事件一次')
    // 处理完再读到：判重复
    assert.equal((await w.inbound.offer(mk('m1', 1000))).duplicate, true)
  })
}

test('30 秒上限：一直有新消息也不无限等，到点先处理已收到的，后来的进下一批', async () => {
  const w = make({ config: { dmBatchQuietSeconds: 8 } })
  for (let i = 0; i < 6; i++) {
    await w.inbound.offer(bili(`k${i}`, 1000 + i))
    await w.time.advance(6000) // 先改回 8 秒安静：每 6 秒一条，永远等不到
  }
  // 第 0 条在 t0，30 秒到点时已收 k0..k4（k5 在 t0+30s 之后才到）
  for (let i = 0; i < 20 && !w.responder.calls.length; i++) await new Promise((r) => setImmediate(r))
  assert.equal(w.responder.calls.length, 1)
  assert.deepEqual(w.responder.calls[0].map((e) => e.messageId), ['k0', 'k1', 'k2', 'k3', 'k4'])
  // k5 自己一批，安静后单独处理（单条走 handle）
  await w.time.advance(8000)
  await w.inbound.flush()
  assert.equal(w.responder.calls.length, 2)
  assert.deepEqual(w.responder.calls[1].map((e) => e.messageId), ['k5'])
})

test('不同会话各攒各的；单条照旧走 handle', async () => {
  const w = make()
  await w.inbound.offer(bili('a1', 1))
  await w.inbound.offer(douyin('b1', 2))
  await w.time.advance(8000)
  await w.inbound.flush()
  assert.equal(w.responder.calls.length, 2)
  assert.deepEqual(w.responder.calls.map((c) => c.length), [1, 1])
})

test('回复失败/结果不明：每条记同一状态，不重发；重启后同批消息判重复', async () => {
  const store = createFakeStore()
  const w = make({ store, responder: batchResponder({ handled: true, replied: false, unknown: true, reason: 'UNKNOWN_SENT' }) })
  await w.inbound.offer(bili('u1', 1))
  await w.inbound.offer(bili('u2', 2))
  await w.inbound.flush()
  assert.deepEqual(Object.values(store.raw.inbox.processed).map((r) => r.status), ['unknown', 'unknown'])
  const w2 = make({ store })
  assert.equal((await w2.inbound.offer(bili('u1', 1))).duplicate, true)
  assert.equal((await w2.inbound.offer(bili('u2', 2))).duplicate, true)
  await w2.inbound.flush()
  assert.equal(w2.responder.calls.length, 0, '不重发')
})

test('处理中途重启：批已占位（processing）后新进程读到同批消息不重复回', async () => {
  const store = createFakeStore()
  let release
  const hang = { calls: [], handle: async () => ({}), handleBatch: (envs) => { hang.calls.push(envs); return new Promise((r) => { release = r }) } }
  const w = make({ store, responder: hang })
  await w.inbound.offer(bili('p1', 1))
  await w.inbound.offer(bili('p2', 2))
  await w.time.advance(8000)
  await new Promise((r) => setImmediate(r))
  assert.equal(hang.calls.length, 1)
  assert.deepEqual(Object.values(store.raw.inbox.processed).map((r) => r.status), ['processing', 'processing'])
  // 「新进程」：同一个 store
  const w2 = make({ store })
  assert.equal((await w2.inbound.offer(bili('p1', 1))).duplicate, true)
  assert.equal((await w2.inbound.offer(bili('p2', 2))).duplicate, true)
  await w2.inbound.flush()
  assert.equal(w2.responder.calls.length, 0)
  release({ handled: true, replied: true, receipt: 'late' })
  await w.inbound.flush()
})

test('dmBatchQuietSeconds=0：来一条回一条（立即处理，不等）', async () => {
  const w = make({ config: { dmBatchQuietSeconds: 0 } })
  const r = await w.inbound.offer(bili('z1', 1))
  assert.equal(r.status, 'done')
  assert.equal(w.responder.calls.length, 1)
  assert.equal(w.time.live(), 0)
})

test('回复流程不会合并（没有 handleBatch）时退回逐条，每条各回', async () => {
  const calls = []
  const w = make({ responder: { async handle(env) { calls.push(env.messageId); return { handled: true, replied: true } } } })
  await w.inbound.offer(bili('x1', 1))
  await w.inbound.offer(bili('x2', 2))
  await w.inbound.flush()
  assert.deepEqual(calls, ['x1', 'x2'])
})

test('stop：还在等的批先处理掉再停，不丢', async () => {
  const w = make()
  await w.inbound.offer(bili('s1', 1))
  await w.inbound.stop()
  assert.equal(w.responder.calls.length, 1)
})

test('轮询读到的消息也进合并等待；新消息信号 wake() 清节流立刻读一次，读到的同样合批', async () => {
  const time = fakeTime()
  let reads = 0
  const msgs = [{ messageId: 'w1', senderId: 'd-owner', chatId: 'd-owner', text: '[发了一个表情包]', at: 50 }]
  const reader = () => { reads++; return { messages: msgs } }
  const ctx = { platformAccounts: { async withPage(site, read) { return read({}) } } }
  const accounts = { async list() { return [{ site: 'douyin', uid: 'dy-self' }] } }
  const w = make({ time, config: { dmAutoReply: true }, deps: { ctx, accounts, douyinReader: reader, douyinEveryMs: 180000 } })
  const s = await w.inbound.pollOnce(time.clock.now())
  assert.equal(s.sites.douyin.ingested, 1)
  assert.equal(w.responder.calls.length, 0, '先攒着')
  // 节流期内普通轮询不读；信号来了 wake 强制读
  msgs.push({ messageId: 'w2', senderId: 'd-owner', chatId: 'd-owner', text: '这个好好笑', at: 60 })
  await w.inbound.pollOnce(time.clock.now() + 1000)
  assert.equal(reads, 1)
  await w.inbound.wake()
  assert.equal(reads, 2)
  await time.advance(8000)
  await w.inbound.flush()
  assert.equal(w.responder.calls.length, 1)
  assert.deepEqual(w.responder.calls[0].map((e) => e.messageId), ['w1', 'w2'])
  // 私信功能全关时 wake 不读平台
  const off = make({ config: {}, deps: { ctx, accounts, douyinReader: reader } })
  assert.deepEqual(await off.inbound.wake(), { woke: false, reason: 'dm_off' })
})
