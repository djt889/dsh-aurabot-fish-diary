import test from 'node:test'
import assert from 'node:assert/strict'
import { createInbound } from '../lib/inbound/index.mjs'
import { makeAppRuntime } from './helpers/app-fixtures.mjs'

const at = 1800000000000
const event = (messageId, extra = {}) => ({
  platform: 'douyin', kind: 'group', chatId: 'group:101', senderName: '小蓝', senderId: '123', selfId: '999',
  messageId: String(messageId), text: '大肥鱼在吗', at, ...extra,
})

test('抖音混合收件箱：群和私信分开，普通消息旁听；跳过自己、过期、缺身份、串群和重复消息', async () => {
  const seen = [], calls = []
  const conversations = [
    { peerId: 'group:101', kind: 'group', messages: [
      event(1, { text: '晚安' }), event(2, { text: '在吗', mentionedMe: true }), event(3), event(3),
      event(4, { senderId: '999' }), event(5, { fromSelf: true }), event(6, { at: at - 172800001 }),
      event(7, { at: undefined }), event(8, { senderId: '' }), event(9, { chatId: 'group:102' }),
    ] },
    { peerId: '主人', messages: [{ messageId: '1', senderId: '主人', at, text: '你好' }] },
  ]
  const inbound = createInbound({ config: { douyin: true, dmAutoReply: true, dmBatchQuietSeconds: 0, douyinUid: '999' },
    clock: { now: () => at }, accounts: { withPage: (_, read) => read({}) }, douyinReader: () => ({ conversations }),
    responder: { observeGroup: e => seen.push(e), handle: e => { calls.push(e); return { replied: true } } },
  })
  await inbound.pollOnce(at, ['douyin'])
  await inbound.pollOnce(at, ['douyin'])
  assert.deepEqual(seen.map(e => e.messageId), ['1', '2', '3'])
  assert.deepEqual(calls.map(e => [e.kind, e.messageId, e.chatId]), [['group', '2', 'group:101'], ['group', '3', 'group:101'], ['dm', '1', '主人']])
  assert.equal(calls[0].senderName, '小蓝')
})

test('抖音群聊：每日 30 次分群计，重启也有效，不确定占名额不重发，明确没发退名额', async () => {
  const db = {}
  let time = at, calls = 0
  const make = () => createInbound({ config: { douyin: true }, store: { transact: fn => fn(db) }, clock: { now: () => time },
    responder: { handle() { calls++; return calls === 1 ? { unknown: true } : calls === 2 ? { replied: false } : { replied: true } } },
  })
  const inbound = make()
  assert.equal((await inbound.ingest(event(1))).status, 'unknown')
  assert.equal((await inbound.ingest(event(1))).duplicate, true)
  for (let i = 2; i <= 31; i++) await inbound.ingest(event(i))
  assert.equal(calls, 31)
  assert.equal((await make().ingest(event(32))).reason, 'group_daily_limit')
  assert.equal((await make().ingest(event(32, { chatId: 'group:102' }))).replied, true)
  time += 86400000
  assert.equal((await make().ingest(event(33, { at: time }))).replied, true)
  assert.ok(!JSON.stringify(db).includes('小蓝'))
})

test('抖音群聊：每日上限可调，填 0 不限次数但照样记数', async () => {
  const db = {}
  const config = { douyin: true, douyinGroupDailyMax: 2 }
  const make = () => createInbound({ config, store: { transact: fn => fn(db) }, clock: { now: () => at },
    responder: { handle: () => ({ replied: true }) },
  })
  for (let i = 1; i <= 2; i++) assert.equal((await make().ingest(event(i))).replied, true)
  assert.equal((await make().ingest(event(3))).reason, 'group_daily_limit')
  config.douyinGroupDailyMax = 0
  for (let i = 4; i <= 40; i++) assert.equal((await make().ingest(event(i))).replied, true)
  assert.deepEqual(Object.values(db.inbox.groupReplies).map(r => r.count), [39])
})

test('抖音群聊：概率最高三成，开关关掉连已排队的消息也不回', async () => {
  let roll = 0.3, calls = 0
  const config = { douyin: true, douyinGroupChimeIn: 1 }
  const inbound = createInbound({ config, clock: { now: () => at }, random: () => roll,
    responder: { handle() { calls++; return { replied: true } } },
  })
  await inbound.ingest(event(1, { text: '路过' }))
  assert.equal(calls, 0)
  roll = 0.29
  await inbound.ingest(event(2, { text: '路过' }))
  await inbound.offer(event(3))
  config.douyinGroupChat = false
  await inbound.flush()
  assert.equal((await inbound.ingest(event(4))).accepted, false)
  assert.equal(calls, 1)
})

test('抖音群聊接线：私信关着也能回原群，旁听和回复写各自的群流水，不进主人私聊', async () => {
  const logs = [], sent = [], prompts = []
  const { runtime, host, clock } = await makeAppRuntime({ dmAutoReply: false }, { ask: async input => { prompts.push(input); return '来啦' } })
  host.chat = { logChat: (...args) => logs.push(args) }
  runtime.douyinWrite.sendDm = async intent => { sent.push(intent); return { ok: true, receipt: { id: 'm101', at: clock.now() } } }
  await runtime.inbound.ingest(event(1, { at: clock.now(), text: '桃子甜' }))
  await runtime.inbound.ingest(event(2, { at: clock.now(), text: '西瓜甜', chatId: 'group:102' }))
  const result = await runtime.inbound.ingest(event(3, { at: clock.now(), senderName: '小绿' }))
  assert.equal(result.replied, true, JSON.stringify(result))
  assert.deepEqual(sent.map(i => i.target.chatId), ['group:101'])
  assert.deepEqual(logs.map(row => row[0]), ['group:101#douyin/999', 'group:102#douyin/999', 'group:101#douyin/999', 'group:101#douyin/999'])
  assert.match(JSON.stringify(prompts), /桃子甜/)
  assert.match(JSON.stringify(prompts), /小绿/)
  assert.doesNotMatch(JSON.stringify(prompts), /西瓜甜/)
  assert.equal(host.sent.length, 0)
})
