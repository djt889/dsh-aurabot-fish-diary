/**
 * W3 / A04-A06：三层记忆。离线验收：最近上下文 scopeKey 隔离与滚动窗口、
 * 经历按 owner/site/scope 过滤、共享摘要按 ownerId 隔离且有长度/敏感性过滤、
 * buildContext 对陌生人/群友返回空壳、宿主长期记忆只给查询描述、重启读回、无凭据落盘。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createMemory,
  RECENT_MAX,
  RECENT_TEXT_MAX,
  SUMMARY_MAX,
} from '../lib/memory/index.mjs'
import { stableKey } from '../lib/core/ids.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { openTempStore, tempStoreFile } from './fixtures/policy/store.mjs'

const OWNER_A = 'owner-qq-10001'
const OWNER_B = 'owner-qq-20002'
const SCOPE_A = stableKey('qq-private', 'bot', OWNER_A)
const SCOPE_A_PLATFORM = stableKey('bili-dm', 'bot', 'bili-uid-1001')
const SCOPE_B = stableKey('qq-private', 'bot', OWNER_B)

async function setup(opts = {}) {
  const clock = fakeClock(opts.start)
  const file = opts.file ?? tempStoreFile('fish-w3-memory-')
  const store = openTempStore({ clock, file })
  await store.load()
  const memory = createMemory({ store, clock, ctx: opts.ctx })
  return { clock, file, store, memory }
}

test('最近上下文：按 scopeKey 隔离、默认最近 20 条、滚动上限 40、limit 截断保持时间顺序', async () => {
  const { clock, memory } = await setup()
  for (let i = 1; i <= 45; i++) {
    clock.advance(10)
    await memory.appendRecent(SCOPE_A, { kind: 'share', text: `记录-${String(i).padStart(2, '0')}`, ref: { i } })
  }
  await memory.appendRecent(SCOPE_B, { kind: 'note', text: 'B 的记录' })
  await memory.appendRecent(SCOPE_A_PLATFORM, { text: '平台私信记录' })

  const latest = await memory.recent(SCOPE_A)
  assert.equal(latest.length, 20)
  assert.equal(latest[0].text, '记录-26')
  assert.equal(latest.at(-1).text, '记录-45')
  assert.equal(latest.at(-1).kind, 'share')
  assert.deepEqual(latest.at(-1).ref, { i: 45 })

  const all = await memory.recent(SCOPE_A, 999)
  assert.equal(all.length, RECENT_MAX)
  assert.equal(all[0].text, '记录-06', '超过滚动上限时最旧的 5 条被淘汰')
  assert.equal(all.at(-1).text, '记录-45')

  const three = await memory.recent(SCOPE_A, 3)
  assert.deepEqual(three.map((r) => r.text), ['记录-43', '记录-44', '记录-45'])
  assert.equal((await memory.recent(SCOPE_B))[0].text, 'B 的记录')
  assert.equal((await memory.recent(SCOPE_B)).length, 1)
  assert.equal((await memory.recent(SCOPE_A_PLATFORM))[0].text, '平台私信记录')
  assert.equal((await memory.recent(SCOPE_A_PLATFORM))[0].kind, 'note')
  assert.deepEqual(await memory.recent(stableKey('never-seen')), [])
})

test('最近上下文：空内容/超长/非法 scope 拒绝（INVALID_INPUT）', async () => {
  const { memory } = await setup()
  await assert.rejects(() => memory.appendRecent('', { text: 'x' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.appendRecent(SCOPE_A, { text: '   ' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.appendRecent(SCOPE_A, { text: 123 }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.appendRecent(SCOPE_A, null), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(
    () => memory.appendRecent(SCOPE_A, { text: 'a'.repeat(RECENT_TEXT_MAX + 1) }),
    (e) => e.code === 'INVALID_INPUT',
  )
  await memory.appendRecent(SCOPE_A, { text: 'a'.repeat(RECENT_TEXT_MAX) })
  // fix8 N-4：记录文本统一先脱敏再按 200 码点截断（「…」计 1 码点）。
  assert.equal((await memory.recent(SCOPE_A))[0].text, `${'a'.repeat(199)}…`)
  await assert.rejects(() => memory.recent(''), (e) => e.code === 'INVALID_INPUT')
})

test('经历：按 ownerId/site/scopeKey 过滤、limit 取最近、平台别名归一、隔离主人', async () => {
  const { clock, memory } = await setup()
  const base = [
    { ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A, url: 'https://b23.tv/a', title: 'A站1', summary: '摘要A1' },
    { ownerId: OWNER_A, site: 'bilibili', scopeKey: SCOPE_A_PLATFORM, url: 'https://b23.tv/a2', title: 'A站2', summary: '摘要A2' },
    { ownerId: OWNER_A, site: 'douyin', scopeKey: SCOPE_A, url: 'https://v.douyin.com/a', title: 'A抖1', summary: '摘要A3' },
    { ownerId: OWNER_B, site: 'bili', scopeKey: SCOPE_B, url: 'https://b23.tv/b', title: 'B站1', summary: '摘要B1' },
    { site: 'douyin', scopeKey: stableKey('public-group', 'g1'), url: '', title: '无主公开', summary: '公开' },
  ]
  for (const row of base) {
    clock.advance(5)
    await memory.rememberExperience(row)
  }
  const allA = await memory.experiences({ ownerId: OWNER_A, limit: 50 })
  assert.equal(allA.length, 3)
  assert.ok(allA.every((r) => r.ownerId === OWNER_A))
  assert.equal(allA.every((r) => r.site === 'bili' || r.site === 'douyin'), true)
  assert.equal(allA.some((r) => r.site === 'bilibili'), false, 'bilibili 归一为 bili')

  const biliA = await memory.experiences({ ownerId: OWNER_A, site: 'bilibili' })
  assert.equal(biliA.length, 2)
  assert.ok(biliA.every((r) => r.site === 'bili'))
  assert.deepEqual((await memory.experiences({ ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A_PLATFORM })).map((r) => r.title), ['A站2'])
  assert.deepEqual((await memory.experiences({ ownerId: OWNER_A, scopeKey: SCOPE_A })).map((r) => r.title), ['A站1', 'A抖1'])
  assert.deepEqual((await memory.experiences({ ownerId: OWNER_A, limit: 1 })).map((r) => r.title), ['A抖1'])
  assert.deepEqual((await memory.experiences({ ownerId: OWNER_B })).map((r) => r.title), ['B站1'])
  assert.equal((await memory.experiences({ ownerId: OWNER_A })).some((r) => r.title === 'B站1' || r.title === '无主公开'), false)
  const anon = await memory.experiences({ ownerId: null, limit: 50 })
  assert.deepEqual(anon.map((r) => r.title), ['无主公开'])
  assert.equal((await memory.experiences({ site: 'douyin', limit: 50 })).length, 2)

  // 落盘字段白名单：多传的凭据字段/未知字段被丢弃
  await memory.rememberExperience({
    ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A, url: 'https://b23.tv/x', title: 't', summary: 's',
    cookie: 'SESSDATA=leak', token: 'secret-token', extra: 'drop-me',
  })
  const row = (await memory.experiences({ ownerId: OWNER_A, limit: 1 }))[0]
  assert.deepEqual(Object.keys(row).sort(), ['at', 'ownerId', 'scopeKey', 'site', 'summary', 'title', 'url'])
  assert.equal(JSON.stringify(row).includes('SESSDATA'), false)
  assert.equal(JSON.stringify(row).includes('secret-token'), false)

  await assert.rejects(() => memory.rememberExperience({ site: 'qq', scopeKey: SCOPE_A }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.rememberExperience({ site: 'bili', scopeKey: '' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.rememberExperience(null), (e) => e.code === 'INVALID_INPUT')
})

test('共享摘要：按 ownerId 隔离、覆盖/清除、长度受限、写入前敏感性过滤', async () => {
  const { memory } = await setup()
  assert.equal(await memory.getSharedSummary(OWNER_A), '')
  assert.equal(await memory.getSharedSummary(OWNER_B), '')

  await memory.setSharedSummary(OWNER_A, '主人 A 喜欢看硬核科技和猫猫视频。')
  assert.equal(await memory.getSharedSummary(OWNER_A), '主人 A 喜欢看硬核科技和猫猫视频。')
  assert.equal(await memory.getSharedSummary(OWNER_B), '', 'A 的摘要对 B 不可见')

  await memory.setSharedSummary(OWNER_A, '更新后的摘要')
  assert.equal(await memory.getSharedSummary(OWNER_A), '更新后的摘要')
  await memory.setSharedSummary(OWNER_B, '主人 B 的摘要')
  assert.equal(await memory.getSharedSummary(OWNER_A), '更新后的摘要')
  assert.equal(await memory.getSharedSummary(OWNER_B), '主人 B 的摘要')

  // 清除
  await memory.setSharedSummary(OWNER_A, '')
  assert.equal(await memory.getSharedSummary(OWNER_A), '')
  assert.equal(await memory.getSharedSummary(OWNER_B), '主人 B 的摘要')

  // 长度边界：2000 可写，2001 拒绝
  await memory.setSharedSummary(OWNER_A, '甲'.repeat(SUMMARY_MAX))
  assert.equal((await memory.getSharedSummary(OWNER_A)).length, SUMMARY_MAX)
  await assert.rejects(() => memory.setSharedSummary(OWNER_A, '甲'.repeat(SUMMARY_MAX + 1)), (e) => e.code === 'INVALID_INPUT')
  assert.equal((await memory.getSharedSummary(OWNER_A)).length, SUMMARY_MAX, '被拒的写入不改旧摘要')
  await assert.rejects(() => memory.setSharedSummary('', 'x'), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => memory.setSharedSummary(OWNER_A, null), (e) => e.code === 'INVALID_INPUT')

  // 敏感性过滤：凭据样式串替换为 ***
  await memory.setSharedSummary(OWNER_A, 'cookie 里 SESSDATA=abc123secret; bili_jct=xyz789; Authorization: Bearer tok_123456')
  const filtered = await memory.getSharedSummary(OWNER_A)
  assert.equal(filtered.includes('abc123secret'), false)
  assert.equal(filtered.includes('xyz789'), false)
  assert.equal(filtered.includes('tok_123456'), false)
  assert.ok(filtered.includes('***'))
})

test('buildContext：主人拿 summary+本 scope recent+自己的经历+长期查询描述；群友/陌生人为空壳；不串主人', async () => {
  const { clock, memory } = await setup()
  await memory.setSharedSummary(OWNER_A, 'A 的共享摘要')
  await memory.setSharedSummary(OWNER_B, 'B 的共享摘要')
  await memory.appendRecent(SCOPE_A, { kind: 'share', text: 'A 最近聊过机器人' })
  await memory.appendRecent(SCOPE_A_PLATFORM, { kind: 'dm', text: 'A 在 B 站私信里聊过猫' })
  await memory.appendRecent(SCOPE_B, { kind: 'share', text: 'B 最近聊过旅行' })
  await memory.rememberExperience({ ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A, url: 'https://b23.tv/1', title: 'A 的经历', summary: 'A 经历摘要' })
  await memory.rememberExperience({ ownerId: OWNER_B, site: 'douyin', scopeKey: SCOPE_B, title: 'B 的经历', summary: 'B 经历摘要' })
  await memory.rememberExperience({ site: 'bili', scopeKey: SCOPE_A, title: '无主公开经历', summary: '公开' })
  clock.advance(1000)

  const ctxA = await memory.buildContext({ ownerId: OWNER_A, scopeKey: SCOPE_A })
  assert.equal(ctxA.summary, 'A 的共享摘要')
  assert.deepEqual(ctxA.recent.map((r) => r.text), ['A 最近聊过机器人'])
  assert.deepEqual(ctxA.experiences.map((e) => e.title), ['A 的经历'], '只含 A 自己的经历，按 ownerId 过滤')
  assert.equal(typeof ctxA.longTermQuery, 'object')
  assert.equal(ctxA.longTermQuery.ownerId, OWNER_A)
  assert.equal(ctxA.longTermQuery.scopeKey, SCOPE_A)
  assert.equal(typeof ctxA.longTermQuery.query, 'string')
  assert.equal(JSON.stringify(ctxA).includes('B 的共享摘要'), false)
  assert.equal(JSON.stringify(ctxA).includes('B 的经历'), false)
  assert.equal(JSON.stringify(ctxA).includes('B 最近聊过旅行'), false)
  assert.equal(JSON.stringify(ctxA).includes('A 在 B 站私信里聊过猫'), false, '别的 scope 的 recent 不进本 scope')

  const ctxPlatform = await memory.buildContext({ ownerId: OWNER_A, scopeKey: SCOPE_A_PLATFORM })
  assert.equal(ctxPlatform.summary, 'A 的共享摘要', '同一绑定主人的摘要跨平台共享')
  assert.deepEqual(ctxPlatform.recent.map((r) => r.text), ['A 在 B 站私信里聊过猫'])
  assert.deepEqual(ctxPlatform.experiences.map((e) => e.title), ['A 的经历'])

  const ctxB = await memory.buildContext({ ownerId: OWNER_B, scopeKey: SCOPE_B })
  assert.equal(ctxB.summary, 'B 的共享摘要')
  assert.deepEqual(ctxB.recent.map((r) => r.text), ['B 最近聊过旅行'])
  assert.deepEqual(ctxB.experiences.map((e) => e.title), ['B 的经历'])
  assert.equal(JSON.stringify(ctxB).includes('A 的共享摘要'), false)

  // 群友/陌生人（无已核验 ownerId）即使在主人聊过的 scope 里也只拿空壳
  const shell = { summary: '', recent: [], experiences: [], longTermQuery: null }
  assert.deepEqual(await memory.buildContext({ ownerId: null, scopeKey: SCOPE_A }), shell)
  assert.deepEqual(await memory.buildContext({ ownerId: '', scopeKey: SCOPE_A }), shell)
  assert.deepEqual(await memory.buildContext({ scopeKey: SCOPE_A }), shell)
  // ownerId 由调用方核验后传入（identity.resolve/policy）；陌生人的调用方必须传 null，见上方空壳断言
  const unknown = await memory.buildContext({ ownerId: 'stranger-uid', scopeKey: stableKey('stranger-dm') })
  assert.equal(unknown.summary, '')
  assert.deepEqual(unknown.recent, [])
  assert.deepEqual(unknown.experiences, [])
  // scopeKey 由调用方按会话隔离
  await assert.rejects(() => memory.buildContext({ ownerId: OWNER_A, scopeKey: '' }), (e) => e.code === 'INVALID_INPUT')

  // limit 生效
  for (let i = 0; i < 5; i++) {
    await memory.appendRecent(SCOPE_B, { text: `B 追加-${i}` })
    await memory.rememberExperience({ ownerId: OWNER_B, site: 'douyin', scopeKey: SCOPE_B, title: `B 追加经历-${i}` })
  }
  const limited = await memory.buildContext({ ownerId: OWNER_B, scopeKey: SCOPE_B, limit: 2 })
  assert.equal(limited.recent.length, 2)
  assert.equal(limited.experiences.length, 2)
})

test('记忆：重启后从 fish.json 读回 recent/experiences/summary；不落 cookie/token/私信凭据字段', async () => {
  const clock = fakeClock()
  const file = tempStoreFile('fish-w3-memory-persist-')
  const store1 = openTempStore({ clock, file })
  await store1.load()
  const m1 = createMemory({ store: store1, clock })
  await m1.appendRecent(SCOPE_A, { kind: 'share', text: '重启前的最近上下文' })
  await m1.rememberExperience({ ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A, url: 'https://b23.tv/p', title: '持久化经历', summary: '经历摘要' })
  await m1.setSharedSummary(OWNER_A, '持久化共享摘要')
  await store1.close()

  const rawText = readFileSync(file, 'utf8')
  for (const bad of ['SESSDATA', 'bili_jct', 'cookie', 'authorization', '"token"']) {
    assert.equal(rawText.toLowerCase().includes(bad.toLowerCase()), false, `fish.json 不应包含 ${bad}`)
  }
  assert.equal(rawText.length > 0, true)

  const clock2 = fakeClock(clock.now() + 86400000)
  const store2 = openTempStore({ clock: clock2, file })
  await store2.load()
  const m2 = createMemory({ store: store2, clock: clock2 })
  assert.deepEqual((await m2.recent(SCOPE_A)).map((r) => r.text), ['重启前的最近上下文'])
  assert.deepEqual((await m2.experiences({ ownerId: OWNER_A })).map((e) => e.title), ['持久化经历'])
  assert.equal(await m2.getSharedSummary(OWNER_A), '持久化共享摘要')
  assert.equal((await m2.buildContext({ ownerId: OWNER_A, scopeKey: SCOPE_A })).summary, '持久化共享摘要')
  await store2.close()
})

test('记忆：appendRecent/rememberExperience/setSharedSummary 入盘与读回统一脱敏（token/SESSDATA/Authorization/手机号/QQ/本地路径）', async () => {
  const clock = fakeClock()
  const file = tempStoreFile('fish-w3-memory-redact-')
  const store = openTempStore({ clock, file })
  await store.load()
  const memory = createMemory({ store, clock })
  const dirty = 'token=abc123 SESSDATA=xyz789 Authorization: Bearer auth999 手机 13800138000 QQ 10001 路径 C:\\Users\\Alice\\secret\\x.json'
  const masked = 'token=*** SESSDATA=*** Authorization: *** 手机 *** QQ *** 路径 ***'
  await memory.appendRecent(SCOPE_A, {
    kind: 'dm', text: dirty,
    ref: { url: 'https://b23.tv/1?token=ref999', cookie: 'SESSDATA=refxyz', keep: 'ok' },
  })
  await memory.rememberExperience({ ownerId: OWNER_A, site: 'bili', scopeKey: SCOPE_A, url: 'https://b23.tv/1?token=url999', title: '标题 ' + dirty, summary: dirty })
  await memory.setSharedSummary(OWNER_A, dirty)

  const secrets = ['abc123', 'xyz789', 'auth999', '13800138000', 'Alice', 'x.json', 'ref999', 'refxyz', 'url999', 'QQ 10001']
  const state = JSON.stringify(store.snapshot().memory)
  for (const secret of secrets) assert.equal(state.includes(secret), false, 'state 不应残留：' + secret)

  const recent = await memory.recent(SCOPE_A)
  assert.equal(recent[0].text, masked)
  assert.equal(recent[0].ref.keep, 'ok')
  assert.equal(recent[0].ref.cookie, '***')
  assert.equal(recent[0].ref.url, 'https://b23.tv/1?token=***')
  const exp = (await memory.experiences({ ownerId: OWNER_A }))[0]
  assert.equal(exp.title, '标题 ' + masked)
  assert.equal(exp.summary, masked)
  assert.equal(exp.url, 'https://b23.tv/1?token=***')
  assert.equal(await memory.getSharedSummary(OWNER_A), masked)
  await store.close()

  const onDisk = readFileSync(file, 'utf8')
  for (const secret of secrets) assert.equal(onDisk.includes(secret), false, 'fish.json 不应残留：' + secret)

  const store2 = openTempStore({ clock, file })
  await store2.load()
  const m2 = createMemory({ store: store2, clock })
  assert.equal((await m2.recent(SCOPE_A))[0].text, masked)
  assert.equal((await m2.experiences({ ownerId: OWNER_A }))[0].title, '标题 ' + masked)
  assert.equal(await m2.getSharedSummary(OWNER_A), masked)
  await store2.close()
})

test('N22 appendRecent 支持 entry.ownerId：裸主人号入盘即掩，行结构不增多余字段', async () => {
  const { memory, file } = await setup()
  await memory.appendRecent(SCOPE_A, { kind: 'note', text: '主人 10001 的电话 13800138000', ownerId: '10001' })
  const row = (await memory.recent(SCOPE_A))[0]
  assert.equal(row.text.includes('10001'), false)
  assert.equal(row.text.includes('13800138000'), false)
  assert.deepEqual(Object.keys(row).sort(), ['at', 'kind', 'text'])
  assert.equal(readFileSync(file, 'utf8').includes('10001'), false)
})

test('记忆：appendRecent 多传的 cookie/token 字段不落盘；未注入 store/clock 为 NOT_IMPLEMENTED 桩', async () => {
  const { file, memory } = await setup()
  await memory.appendRecent(SCOPE_A, {
    kind: 'note', text: '安全文本', cookie: 'SESSDATA=must-not-land', token: 'secret-token', authorization: 'Bearer xyz',
  })
  const raw = readFileSync(file, 'utf8')
  assert.equal(raw.includes('must-not-land'), false)
  assert.equal(raw.includes('secret-token'), false)
  assert.equal(raw.includes('Bearer xyz'), false)
  const stored = (await memory.recent(SCOPE_A))[0]
  assert.deepEqual(Object.keys(stored).sort(), ['at', 'kind', 'text'])

  const stub = createMemory({})
  await assert.rejects(() => stub.appendRecent(SCOPE_A, { text: 'x' }), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.recent(SCOPE_A), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.experiences({}), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.getSharedSummary(OWNER_A), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.buildContext({ ownerId: OWNER_A, scopeKey: SCOPE_A }), (e) => e.code === 'NOT_IMPLEMENTED')
})
