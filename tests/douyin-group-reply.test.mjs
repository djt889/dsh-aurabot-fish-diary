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
