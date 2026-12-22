/**
 * W3 / A03：跨平台身份关联。离线验收：未确认不生效、错误/过期/重放/穷举拒绝、
 * 一账号只绑一个主人、同主人多平台并存、持久化、无凭据/无明文码落盘。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { createIdentity, BIND_CODE_TTL_MS, BIND_CODE_MAX_ATTEMPTS } from '../lib/identity/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { openTempStore, tempStoreFile } from './fixtures/policy/store.mjs'

const OWNER = 'owner-qq-10001'
const OWNER_B = 'owner-qq-20002'
const BILI = 'bili-uid-1001'
const DOUYIN = 'douyin-uid-2002'

async function setup(opts = {}) {
  const clock = fakeClock(opts.start)
  const file = opts.file ?? tempStoreFile('fish-w3-identity-')
  const store = openTempStore({ clock, file })
  await store.load()
  const identity = createIdentity({ store, clock, ...(opts.deps || {}) })
  return { clock, file, store, identity }
}

async function bind(identity, input) {
  const { code } = await identity.issueBindCode(input)
  return identity.confirmBind({ ...input, code })
}

test('身份：未确认不生效；错误码拒绝；确认后 resolve/isOwnerAccount/linkedAccounts 生效且一次性', async () => {
  const { clock, store, identity } = await setup()
  const input = { ownerId: OWNER, site: 'bili', accountId: BILI }
  const issued = await identity.issueBindCode(input)
  assert.match(issued.code, /^\d{6}$/)
  assert.equal(issued.expiresAt, clock.now() + BIND_CODE_TTL_MS)

  // 只生成码、未确认：仍是陌生人
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: BILI }), { ownerId: null, role: 'stranger' })
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), false)
  assert.deepEqual(await identity.linkedAccounts(OWNER), [])

  // 错误码拒绝且不产生绑定
  const wrong = issued.code === '000000' ? '111111' : '000000'
  await assert.rejects(() => identity.confirmBind({ ...input, code: wrong }), (e) => e.code === 'INVALID_INPUT')
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), false)

  // 正确码确认
  assert.deepEqual(await identity.confirmBind({ ...input, code: issued.code }), { ok: true })
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: BILI }), { ownerId: OWNER, role: 'owner' })
  assert.deepEqual(await identity.resolve({ platform: 'bilibili', userId: BILI }), { ownerId: OWNER, role: 'owner' })
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), true)
  assert.equal(await identity.isOwnerAccount({ site: 'douyin', accountId: BILI }), false)
  const linked = await identity.linkedAccounts(OWNER)
  assert.equal(linked.length, 1)
  assert.equal(linked[0].site, 'bili')
  assert.equal(linked[0].accountId, BILI)
  assert.equal(linked[0].at, clock.now())
  assert.equal(Object.hasOwn(linked[0], 'code'), false)

  // 未绑定其他账号/未知平台/畸形入参一律陌生人
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: 'other-uid' }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.resolve({ platform: 'douyin', userId: BILI }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.resolve({ platform: 'qq', userId: OWNER }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.resolve({ platform: 'bili' }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.resolve(null), { ownerId: null, role: 'stranger' })

  // 一次性：同一确认码重放被拒
  await assert.rejects(() => identity.confirmBind({ ...input, code: issued.code }), (e) => e.code === 'INVALID_INPUT')
  await store.close()
})

test('身份：绑定码过期拒绝（EXPIRED）且不产生绑定', async () => {
  const { clock, identity } = await setup()
  const input = { ownerId: OWNER, site: 'douyin', accountId: DOUYIN }
  const { code, expiresAt } = await identity.issueBindCode(input)
  clock.set(expiresAt - 1)
  assert.deepEqual(await identity.confirmBind({ ...input, code }), { ok: true })
  // 第二个码到期
  const second = await identity.issueBindCode({ ...input, accountId: 'douyin-uid-other' })
  clock.advance(BIND_CODE_TTL_MS + 1)
  await assert.rejects(
    () => identity.confirmBind({ ownerId: OWNER, site: 'douyin', accountId: 'douyin-uid-other', code: second.code }),
    (e) => e.code === 'EXPIRED',
  )
  assert.equal(await identity.isOwnerAccount({ site: 'douyin', accountId: 'douyin-uid-other' }), false)
})

test('身份：连续错满上限后正确码也作废；重新发码会顶掉旧码', async () => {
  const { identity } = await setup()
  const input = { ownerId: OWNER, site: 'bili', accountId: BILI }
  const { code } = await identity.issueBindCode(input)
  const wrong = code === '000000' ? '111111' : '000000'
  for (let i = 0; i < BIND_CODE_MAX_ATTEMPTS; i++) {
    await assert.rejects(() => identity.confirmBind({ ...input, code: wrong }), (e) => e.code === 'INVALID_INPUT')
  }
  await assert.rejects(() => identity.confirmBind({ ...input, code }), (e) => e.code === 'INVALID_INPUT')
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), false)

  // 重新发码后旧码作废、新码可用
  const first = await identity.issueBindCode(input)
  const second = await identity.issueBindCode(input)
  if (first.code !== second.code) {
    await assert.rejects(() => identity.confirmBind({ ...input, code: first.code }), (e) => e.code === 'INVALID_INPUT')
  }
  assert.deepEqual(await identity.confirmBind({ ...input, code: second.code }), { ok: true })
})

test('身份：一个平台账号只能绑一个主人（冲突拒绝）；同主人重复确认不产生重复记录', async () => {
  const { identity } = await setup()
  const inputA = { ownerId: OWNER, site: 'bili', accountId: BILI }
  assert.deepEqual(await bind(identity, inputA), { ok: true })

  const inputB = { ownerId: OWNER_B, site: 'bili', accountId: BILI }
  const issuedB = await identity.issueBindCode(inputB)
  await assert.rejects(() => identity.confirmBind({ ...inputB, code: issuedB.code }), (e) => e.code === 'CONFLICT')
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: BILI }), { ownerId: OWNER, role: 'owner' })
  assert.deepEqual(await identity.linkedAccounts(OWNER_B), [])

  // 同一主人再发码确认：幂等成功，不重复绑定
  await bind(identity, inputA)
  const linked = await identity.linkedAccounts(OWNER)
  assert.equal(linked.length, 1)
  assert.deepEqual(await identity.linkedAccounts(OWNER_B), [])
})

test('身份：同一主人可并存 B 站与抖音账号；解绑只删自己的一条且可再次绑定', async () => {
  const { clock, identity } = await setup()
  await bind(identity, { ownerId: OWNER, site: 'bili', accountId: BILI })
  clock.advance(1000)
  await bind(identity, { ownerId: OWNER, site: 'douyin', accountId: DOUYIN })
  const linked = await identity.linkedAccounts(OWNER)
  assert.deepEqual(linked.map((b) => b.site), ['bili', 'douyin'])
  assert.deepEqual(await identity.resolve({ platform: 'douyin', userId: DOUYIN }), { ownerId: OWNER, role: 'owner' })

  // 另一个主人不能解绑别人的账号
  assert.deepEqual(await identity.revokeBind({ ownerId: OWNER_B, site: 'bili', accountId: BILI }), { removed: false })
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), true)

  assert.deepEqual(await identity.revokeBind({ ownerId: OWNER, site: 'bili', accountId: BILI }), { removed: true })
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: BILI }), false)
  assert.equal(await identity.isOwnerAccount({ site: 'douyin', accountId: DOUYIN }), true)
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: BILI }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.revokeBind({ ownerId: OWNER, site: 'bili', accountId: BILI }), { removed: false })

  // 解绑后另一主人可重新绑定
  assert.deepEqual(await bind(identity, { ownerId: OWNER_B, site: 'bili', accountId: BILI }), { ok: true })
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: BILI }), { ownerId: OWNER_B, role: 'owner' })
})

test('身份：重启后从 fish.json 读回绑定；落盘不含明文码、cookie/token 等凭据字段', async () => {
  const clock = fakeClock()
  const file = tempStoreFile('fish-w3-identity-persist-')
  const store1 = openTempStore({ clock, file })
  await store1.load()
  const id1 = createIdentity({ store: store1, clock })
  const issued = await id1.issueBindCode({ ownerId: OWNER, site: 'bili', accountId: BILI })

  // pending 只存哈希：磁盘上不出现明文码
  const afterIssue = readFileSync(file, 'utf8')
  assert.equal(afterIssue.includes(issued.code), false, '明文绑定码不应落盘')
  const pendingInFile = JSON.parse(afterIssue).identities.pending
  assert.equal(pendingInFile.length, 1)
  assert.equal(typeof pendingInFile[0].codeHash, 'string')
  assert.equal(pendingInFile[0].codeHash.length, 64)
  assert.equal(Object.hasOwn(pendingInFile[0], 'code'), false)

  await id1.confirmBind({ ownerId: OWNER, site: 'bili', accountId: BILI, code: issued.code })
  await store1.close()

  const raw = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(raw.identities.bindings.length, 1)
  assert.deepEqual(Object.keys(raw.identities.bindings[0]).sort(), ['accountId', 'at', 'method', 'ownerId', 'site'])
  assert.equal(raw.identities.pending.length, 0)
  for (const bad of ['cookie', 'SESSDATA', 'bili_jct', 'token', 'authorization']) {
    assert.equal(readFileSync(file, 'utf8').toLowerCase().includes(bad.toLowerCase()), false, `不应落盘 ${bad}`)
  }

  // 重启：同一文件新 store + 新 identity 实例
  const clock2 = fakeClock(clock.now() + 12345)
  const store2 = openTempStore({ clock: clock2, file })
  await store2.load()
  const id2 = createIdentity({ store: store2, clock: clock2 })
  assert.deepEqual(await id2.resolve({ platform: 'bili', userId: BILI }), { ownerId: OWNER, role: 'owner' })
  assert.equal((await id2.linkedAccounts(OWNER)).length, 1)
  assert.equal(await id2.isOwnerAccount({ site: 'bili', accountId: BILI }), true)
  await store2.close()
})

test('身份：绑定/解绑写可选审计（脱敏字段），审计异常不阻断主流程；非法入参拒绝', async () => {
  const events = []
  const audit = { record: async (event) => { events.push(event) } }
  const { identity } = await setup({ deps: { audit } })
  await bind(identity, { ownerId: OWNER, site: 'bili', accountId: BILI })
  assert.equal(events.length, 1)
  assert.equal(events[0].event, 'identity.bind.confirmed')
  assert.equal(events[0].site, 'bili')
  assert.equal(Object.hasOwn(events[0], 'code'), false)
  await identity.revokeBind({ ownerId: OWNER, site: 'bili', accountId: BILI })
  assert.equal(events.length, 2)
  assert.equal(events[1].event, 'identity.bind.revoked')

  // 审计抛错不影响绑定结果
  const broken = await setup({ deps: { audit: { record: async () => { throw new Error('audit down') } } } })
  assert.deepEqual(await bind(broken.identity, { ownerId: OWNER, site: 'bili', accountId: BILI }), { ok: true })
  assert.equal(await broken.identity.isOwnerAccount({ site: 'bili', accountId: BILI }), true)

  // 非法入参
  await assert.rejects(() => identity.issueBindCode({ ownerId: '', site: 'bili', accountId: BILI }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => identity.issueBindCode({ ownerId: OWNER, site: 'qq', accountId: BILI }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => identity.issueBindCode({ ownerId: OWNER, site: 'bili', accountId: '' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => identity.issueBindCode(null), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => identity.confirmBind({ ownerId: OWNER, site: 'bili', accountId: BILI, code: 'abc' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => identity.linkedAccounts(''), (e) => e.code === 'INVALID_INPUT')
})

test('身份：未注入 store/clock 时各方法仍是 NOT_IMPLEMENTED 桩（骨架期兼容）', async () => {
  const { createIdentity: create } = await import('../lib/identity/index.mjs')
  const stub = create({})
  await assert.rejects(() => stub.issueBindCode({ ownerId: OWNER, site: 'bili', accountId: BILI }), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.resolve({ platform: 'bili', userId: BILI }), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.confirmBind({ ownerId: OWNER, site: 'bili', accountId: BILI, code: '123456' }), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.linkedAccounts(OWNER), (e) => e.code === 'NOT_IMPLEMENTED')
})

test('设置页填的主人站内号（biliOwner / douyinOwner）直接认成主人；空格逗号分隔多个；别人仍是陌生人', async () => {
  const config = { owner: '10001', biliOwner: '77001', douyinOwner: '880001, MS4wLjABAAAAsecUidXYZ' }
  const { identity } = await setup({ deps: { config } })
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: '77001' }), { ownerId: '10001', role: 'owner' })
  assert.deepEqual(await identity.resolve({ platform: 'douyin', userId: '880001' }), { ownerId: '10001', role: 'owner' })
  assert.equal(await identity.isOwnerAccount({ site: 'douyin', accountId: 'MS4wLjABAAAAsecUidXYZ' }), true)
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: '880001' }), { ownerId: null, role: 'stranger' })
  assert.deepEqual(await identity.resolve({ platform: 'douyin', userId: '77001' }), { ownerId: null, role: 'stranger' })
  assert.equal(await identity.isOwnerAccount({ site: 'bili', accountId: '7700' }), false)
  // 改配置即时生效（读的是同一个 config 对象）
  config.biliOwner = ''
  assert.deepEqual(await identity.resolve({ platform: 'bili', userId: '77001' }), { ownerId: null, role: 'stranger' })
})
