/**
 * W13 voice 测试（离线）：按场景取宿主人格 / 无服务降级；模板单次替换与转义；
 * 群内不替换主人私有变量；不同群/私聊风格互相隔离。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createVoice } from '../lib/voice/index.mjs'

const groupA = { platform: 'qq', kind: 'group', chatId: 'gA', botId: 'bot1' }
const groupB = { platform: 'qq', kind: 'group', chatId: 'gB', botId: 'bot1' }
const ownerDm = { platform: 'qq', kind: 'private', chatId: '10001', botId: 'bot1' }
const strangerDm = { platform: 'bili', kind: 'dm', chatId: 'u9', botId: 'b1' }

test('personaFor：优先宿主 persona 服务，不同 scope 得到对应人格', async () => {
  const seen = []
  const persona = {
    async forScope(scope) {
      seen.push(scope)
      return scope.kind === 'group' ? { id: 'p-group-' + scope.chatId, name: '群聊小助手', prompt: '轻松群友口吻' }
        : { id: 'p-private', name: '大肥鱼', prompt: '对主人亲近' }
    },
  }
  const voice = createVoice({ ctx: { persona }, config: {} })
  const a = await voice.personaFor(groupA)
  const b = await voice.personaFor(groupB)
  const c = await voice.personaFor(ownerDm)
  assert.equal(a.source, 'host')
  assert.equal(a.name, '群聊小助手')
  assert.equal(a.id, 'p-group-gA')
  assert.equal(b.id, 'p-group-gB')
  assert.notEqual(a.id, b.id)
  assert.equal(c.name, '大肥鱼')
  assert.equal(seen.length, 3)
  assert.equal(seen[0].chatId, 'gA')
})

test('personaFor：没有 ctx.persona 时尝试 ctx.get("persona")；都没有则本地降级', async () => {
  const svc = { resolve: () => ({ name: '阿鱼' }) }
  const voice = createVoice({ ctx: { get: (name) => (name === 'persona' ? svc : null) }, config: {} })
  const p = await voice.personaFor(groupA)
  assert.equal(p.name, '阿鱼')
  assert.equal(p.source, 'host')

  const local = createVoice({ ctx: {}, config: {} })
  const g1 = await local.personaFor(groupA)
  const g2 = await local.personaFor(groupB)
  const dm = await local.personaFor(ownerDm)
  assert.equal(g1.source, 'local')
  assert.notEqual(g1.id, g2.id)
  assert.notEqual(g1.prompt, dm.prompt)
  assert.match(g1.prompt, /群友/)
  assert.match(dm.prompt, /主人/)
  const dm2 = await local.personaFor(strangerDm)
  assert.match(dm2.prompt, /不透露主人/)
})

test('personaFor：宿主服务抛错或无有效返回值时降级，不阻断', async () => {
  const voice = createVoice({ ctx: { persona: { forScope() { throw new Error('boom') }, get() { return null } } }, config: {} })
  const p = await voice.personaFor(groupA)
  assert.equal(p.source, 'local')
  assert.ok(p.name)
})

test('compose：模板变量单次替换、转义尖括号、去控制符/双向符，未知占位符保留', async () => {
  const voice = createVoice({ ctx: {}, config: {} })
  const out = await voice.compose('{title} / {author} / {missing}', {
    title: '<b>标题</b>\u202e\u0007',
    author: 'UP主{other}',
    other: '不应展开',
  }, groupA)
  assert.equal(out, '＜b＞标题＜/b＞ / UP主{other} / {missing}')
  assert.doesNotMatch(out, /[\u0000-\u001f\u202e]/)
  assert.ok(!out.includes('不应展开'))
})

test('compose：群/dm 场景屏蔽主人私有变量；主人私聊可用；结果截断 2000', async () => {
  const voice = createVoice({ ctx: {}, config: {} })
  const tpl = '公开：{title}，私有：{summary}'
  const vars = { title: '视频', summary: '主人今天心情不好' }
  assert.equal(await voice.compose(tpl, vars, groupA), '公开：视频，私有：')
  assert.equal(await voice.compose(tpl, vars, strangerDm), '公开：视频，私有：')
  assert.equal(await voice.compose(tpl, vars, ownerDm), '公开：视频，私有：主人今天心情不好')
  const long = await voice.compose('{x}', { x: 'a'.repeat(600) }, groupA)
  assert.equal(long.length, 500)
  const huge = await voice.compose('a'.repeat(3000), {}, groupA)
  assert.equal(huge.length, 2000)
})

test('styleGuide：不同场景给出不同边界提示，群内明确不谈主人私事/别的群', async () => {
  const persona = { forScope: (s) => ({ id: s.kind, name: s.kind === 'group' ? '群鱼' : '家鱼' }) }
  const voice = createVoice({ ctx: { persona }, config: {} })
  const g = await voice.styleGuide(groupA)
  const d = await voice.styleGuide(ownerDm)
  const s = await voice.styleGuide(strangerDm)
  assert.match(g, /公开场合/)
  assert.match(g, /不提主人的私事/)
  assert.match(g, /别的群/)
  assert.match(d, /私有场合/)
  assert.match(d, /私有摘要/)
  assert.match(s, /平台私信/)
  assert.notEqual(g, d)
  // 只有被声明为私有的变量名在群内会被清空；普通变量不做内容审查
  assert.equal(await voice.compose('{x}', { x: 'gB 的消息' }, groupA), 'gB 的消息')
})
