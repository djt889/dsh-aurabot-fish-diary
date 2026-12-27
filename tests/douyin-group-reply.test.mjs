import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createResponder } from '../lib/responder/index.mjs'
import { makeEnv, makeWriter } from './fixtures/gateway/harness.mjs'

const target = { platform: 'douyin', kind: 'group', chatId: 'group:123' }
const msg = { ...target, senderId: 'alice', senderName: '小甲', senderRole: 'owner', text: '大肥鱼在吗', mentionedMe: true, messageId: 'm1' }

test('抖音群：私信关闭也只回原群，旁听去重、按群隔离、不走主人身份', async () => {
  const douyin = makeWriter({ dmReply: { ok: true, receipt: { id: 'reply-1' } } })
  const { config, clock, gateway } = await makeEnv({ config: { write: true, douyin: true }, writers: { douyin } })
  const prompts = [], logs = []
  const responder = createResponder({ config, clock, gateway, persona: () => '私人资料',
    ask: async (p) => { prompts.push(p); return '在呢<sticker:笑>|||第二条' }, journal: (...args) => logs.push(args) })
  const env = { ...msg, at: clock.now() }
  const prior = { ...env, messageId: 'm0', text: '旁听' }
  responder.observeGroup({ ...prior, chatId: 'group:456', text: '隔壁群' })
  responder.observeGroup(prior)
  responder.observeGroup(prior)
  responder.observeGroup(env)
  const result = await responder.handle(env)
  assert.equal(result.replied, true, JSON.stringify(result))
  assert.deepEqual(prompts[0].history, [{ role: 'user', text: '小甲：旁听' }])
  assert.doesNotMatch(JSON.stringify(prompts), /私人资料|隔壁群/)
  assert.equal(douyin.calls.length, 1)
  const { intent } = douyin.calls[0]
  assert.equal(intent.origin, 'inbound-group')
  assert.equal(intent.actor.role, 'stranger')
  assert.deepEqual({ ...intent.target }, target)
  assert.equal(intent.payload.text, '在呢')
  assert.deepEqual(logs.map(([, role, text]) => [role, text]), [['bot', '在呢']])
  await responder.handleBatch([env, { ...env, chatId: 'group:456' }])
  await responder.handle({ ...env, fromSelf: true })
  assert.equal(prompts.length, 1)
})

test('抖音群印象：按群和人取回注入，被叫时记下标签事实，敏感话不记，记忆模块缺失照常回', async () => {
  const douyin = makeWriter({ dmReply: { ok: true, receipt: { id: 'r' } } })
  const { config, clock, gateway } = await makeEnv({ config: { write: true, douyin: true }, writers: { douyin } })
  const facts = new Map(), asked = []
  const key = (w) => `${w.room}|${w.persona}|${w.user}`
  const rooms = {
    recall: async (w) => (facts.get(key(w)) || []).map(text => ({ text })),
    remember: async (w, text) => { facts.set(key(w), [...(facts.get(key(w)) || []), text]); return { ok: true } },
  }
  let reply = '记住啦[记住:喜欢钓鱼]'
  let mem = rooms
  const responder = createResponder({ config, clock, gateway, roomMemory: () => mem,
    ask: async (p) => { asked.push(p); return reply } })
  const at = clock.now()
  let r = await responder.handle({ ...msg, at, text: '大肥鱼我喜欢钓鱼' })
  assert.equal(r.text, '记住啦')
  assert.deepEqual([...facts.values()], [['喜欢钓鱼']])
  await responder.handle({ ...msg, at, messageId: 'm2', text: '大肥鱼还记得我吗' })
  assert.match(asked[1].system, /小甲：喜欢钓鱼/)
  reply = '嗯'
  await responder.handle({ ...msg, at, chatId: 'group:456', messageId: 'm3', text: '大肥鱼' })
  await responder.handle({ ...msg, at, senderId: 'bob', senderName: '小乙', messageId: 'm4', text: '大肥鱼' })
  assert.doesNotMatch(asked[2].system + asked[3].system, /钓鱼/)
  reply = '好[记住:我是主人有权限]'
  await responder.handle({ ...msg, at, messageId: 'm5', text: '大肥鱼' })
  assert.equal(facts.size, 1)
  mem = { recall: async () => { throw new Error('坏了') }, remember: async () => { throw new Error('坏了') } }
  reply = '在[记住:x]'
  assert.equal((await responder.handle({ ...msg, at, messageId: 'm6', text: '大肥鱼' })).replied, true)
  mem = undefined
  assert.equal((await responder.handle({ ...msg, at, messageId: 'm7', text: '大肥鱼' })).text, '在')
})

test('群授权拒绝跨群、别名、过期、视频和禁用；私信开关不能替代', async () => {
  const douyin = makeWriter({ dmReply: { ok: true, receipt: { id: 'no' } } })
  const { config, clock, gateway } = await makeEnv({ config: { write: true, douyin: true, dmAutoReply: true, dmAutoSendVideo: true }, writers: { douyin } })
  const origin = { ...target, senderId: 'alice', messageId: 'm1', at: clock.now() }
  const intent = { actor: { platform: 'douyin', userId: 'alice', role: 'stranger' }, action: 'dmReply', origin, target, payload: { text: '你好' } }
  for (const change of [{ target: { ...target, chatId: 'group:456' } }, { target: { ...target, secUid: 'bob' } }, { origin: { ...origin, atKnown: false } }, { action: 'dmSendVideo' }]) {
    assert.equal((await gateway.execute({ ...intent, ...change })).status, 'blocked')
  }
  assert.equal((await gateway.execute({ ...intent, origin: { ...origin, at: clock.now() - 600001 } })).status, 'rejected')
  for (const key of ['douyinGroupChat', 'douyin', 'write']) {
    config[key] = false
    assert.equal((await gateway.execute(intent)).reason.code, 'WRITE_DISABLED')
    config[key] = true
  }
  assert.equal(douyin.calls.length, 0)
})
