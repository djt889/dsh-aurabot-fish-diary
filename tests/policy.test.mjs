/**
 * W3 / A08：权限与配额。离线验收：
 * - classify：主人（仅 QQ 私聊 5 级或显式绑定平台账号）/授权群成员/陌生人；群内主人不豁免
 * - allowed/guard：门槛矩阵、门槛 0 关闭、主人专属能力不下群、FORBIDDEN 文案与 policy.blocked
 * - consume/peek：每人/每群日配额、request 每人每群、跨群共享个人额度、跨日重置、并发不超发
 * - withQuerySlot：非主人全局互斥 + 结束冷却 1500ms、失败回滚不扣额、忙/冷却/配额拒绝不扣额、主人直接执行
 * - 持久化与 usage 键哈希（不落原始 QQ 号/群号）
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import {
  createPolicy,
  CAPABILITIES,
  QUERY_COOLDOWN_MS,
} from '../lib/policy/index.mjs'
import { createIdentity } from '../lib/identity/index.mjs'
import { createFakeSchema } from './helpers/fake-schema.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { openTempStore, tempStoreFile } from './fixtures/policy/store.mjs'

const OWNER = '50001'
const GROUP = 'g-1001'
const GROUP2 = 'g-1002'
const GROUP_OTHER = 'g-9999'
const A = 'u-20001'
const B = 'u-20002'

function baseConfig(extra = {}) {
  return { platform: 'qq', owner: OWNER, groups: [GROUP, GROUP2], ...extra }
}

async function setup(config = {}, opts = {}) {
  const clock = fakeClock(opts.start)
  const file = opts.file ?? tempStoreFile('fish-w3-policy-')
  const store = openTempStore({ clock, file })
  await store.load()
  const identity = createIdentity({ store, clock })
  const events = []
  const bus = { emit: (name, payload) => { events.push([name, payload]); return 1 } }
  const cfg = { ...baseConfig(), ...config }
  const policy = createPolicy({ config: cfg, store, clock, identity, bus })
  async function bind(ownerId, site, accountId) {
    const { code } = await identity.issueBindCode({ ownerId, site, accountId })
    return identity.confirmBind({ ownerId, site, accountId, code })
  }
  return { clock, file, store, identity, policy, events, config: cfg, bind }
}

const ownerActor = (policy, userId = OWNER) => policy.classify({ platform: 'qq', userId, authority: 5 })
const memberActor = (policy, userId = A, groupId = GROUP, authority = 2) =>
  policy.classify({ platform: 'qq', userId, groupId, authority })
const strangerActor = (policy, userId = A) => policy.classify({ platform: 'qq', userId, authority: 5 })

test('分类：主人仅限 QQ 私聊 5 级；群内一律按群友口径；授权群 1-5 级为成员；其余陌生人', async () => {
  const { policy } = await setup()
  assert.deepEqual(policy.classify({ platform: 'qq', userId: OWNER, authority: 5 }), { role: 'owner', userId: OWNER, authority: 5 })
  assert.deepEqual(policy.classify({ platform: 'qq', userId: OWNER, authority: 4 }), { role: 'stranger', userId: OWNER, authority: 4 })
  assert.deepEqual(policy.classify({ platform: 'qq', userId: OWNER }), { role: 'stranger', userId: OWNER, authority: 0 })
  assert.deepEqual(policy.classify({ platform: 'qq', userId: A, authority: 5 }), { role: 'stranger', userId: A, authority: 5 })

  // 主人在授权群里也只是群友，不豁免门槛与配额
  assert.deepEqual(policy.classify({ platform: 'qq', userId: OWNER, groupId: GROUP, authority: 5 }), {
    role: 'member', userId: OWNER, groupId: GROUP, authority: 5,
  })
  for (let authority = 1; authority <= 5; authority++) {
    assert.deepEqual(memberActor(policy, A, GROUP, authority), { role: 'member', userId: A, groupId: GROUP, authority })
  }
  assert.deepEqual(policy.classify({ platform: 'qq', userId: A, groupId: GROUP, authority: 0 }), {
    role: 'stranger', userId: A, groupId: GROUP, authority: 0,
  })
  assert.deepEqual(policy.classify({ platform: 'qq', userId: A, groupId: GROUP, authority: 9 }), {
    role: 'member', userId: A, groupId: GROUP, authority: 5,
  })
  // 非授权群、缺 userId、未知平台都是陌生人
  assert.equal(policy.classify({ platform: 'qq', userId: A, groupId: GROUP_OTHER, authority: 5 }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'qq', userId: '', groupId: GROUP, authority: 5 }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'discord', userId: A, groupId: GROUP, authority: 5 }).role, 'stranger')
  assert.equal(policy.classify({}).role, 'stranger')
  assert.equal(policy.classify(null).role, 'stranger')

  // 配置了主人 QQ 时，不能靠自报 ownerId 提权
  assert.equal(policy.classify({ platform: 'qq', userId: A, authority: 5, ownerId: A }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'qq', userId: OWNER, authority: 5, ownerId: OWNER }).role, 'owner')

  // 平台私信：未绑定是陌生人；显式绑定后才是主人（无需 QQ 5 级），且仅限该账号
  assert.equal(policy.classify({ platform: 'bili', userId: 'b-1001' }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'douyin', userId: 'd-2001' }).role, 'stranger')
})

test('分类：绑定 B 站/抖音账号后平台私信判主人；解绑即失效；配置无 QQ 主人时可用已核验 ownerId', async () => {
  const { policy, identity, bind } = await setup()
  await bind(OWNER, 'bili', 'b-1001')
  await bind(OWNER, 'douyin', 'd-2001')
  assert.deepEqual(policy.classify({ platform: 'bili', userId: 'b-1001' }), { role: 'owner', userId: 'b-1001', authority: 0 })
  assert.equal(policy.classify({ platform: 'bilibili', userId: 'b-1001' }).role, 'owner')
  assert.equal(policy.classify({ platform: 'douyin', userId: 'd-2001' }).role, 'owner')
  assert.equal(policy.classify({ platform: 'bili', userId: 'b-other' }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'douyin', userId: 'b-1001' }).role, 'stranger')
  assert.equal(policy.allowed(policy.classify({ platform: 'bili', userId: 'b-1001' }), CAPABILITIES.OWNER), true)

  await identity.revokeBind({ ownerId: OWNER, site: 'bili', accountId: 'b-1001' })
  assert.equal(policy.classify({ platform: 'bili', userId: 'b-1001' }).role, 'stranger')
  assert.equal(policy.classify({ platform: 'douyin', userId: 'd-2001' }).role, 'owner')
  assert.equal(policy.allowed(policy.classify({ platform: 'bili', userId: 'b-1001' }), CAPABILITIES.QUERY), false)

  // 未配置 QQ 主人号：调用方核验后传 ownerId 的口径
  const noOwner = await setup({ owner: '' })
  assert.equal(noOwner.policy.classify({ platform: 'qq', userId: 'u-any', authority: 5 }).role, 'stranger')
  assert.equal(noOwner.policy.classify({ platform: 'qq', userId: 'u-any', authority: 5, ownerId: 'owner-resolved' }).role, 'owner')
  assert.equal(noOwner.policy.classify({ platform: 'qq', userId: 'u-any', authority: 4, ownerId: 'owner-resolved' }).role, 'stranger')
})

test('权限矩阵：owner / 授权群成员 / 陌生人 × query/search/request/view/owner', async () => {
  const { policy } = await setup()
  const o = ownerActor(policy)
  const oInGroup = memberActor(policy, OWNER, GROUP, 5)
  const m = memberActor(policy, A, GROUP, 1)
  const s = strangerActor(policy)
  const sGroup = policy.classify({ platform: 'qq', userId: A, groupId: GROUP_OTHER, authority: 5 })
  assert.deepEqual(
    Object.values(CAPABILITIES).map((c) => policy.allowed(o, c)),
    [true, true, true, true, true],
    '主人私聊全部能力放行（含审批/私有摘要/改配置/私有日记的 owner 能力）',
  )
  assert.deepEqual(
    [CAPABILITIES.QUERY, CAPABILITIES.SEARCH, CAPABILITIES.REQUEST, CAPABILITIES.VIEW].map((c) => policy.allowed(oInGroup, c)),
    [true, true, true, true],
  )
  assert.equal(policy.allowed(oInGroup, CAPABILITIES.OWNER), false, '主人在群里也不给主人专属能力')
  for (const c of [CAPABILITIES.QUERY, CAPABILITIES.SEARCH, CAPABILITIES.REQUEST, CAPABILITIES.VIEW]) {
    assert.equal(policy.allowed(m, c), true, `默认门槛 1 时群友可用 ${c}`)
    assert.equal(policy.allowed(s, c), false, `陌生人不可用 ${c}`)
    assert.equal(policy.allowed(sGroup, c), false, `非授权群不可用 ${c}`)
  }
  assert.equal(policy.allowed(m, CAPABILITIES.OWNER), false)
  assert.equal(policy.allowed(s, CAPABILITIES.OWNER), false)
  assert.equal(policy.allowed(m, 'bogus'), false)
  assert.equal(policy.allowed(ownerActor(policy), 'bogus'), false)
  assert.equal(policy.allowed({ ...m, groupId: '' }, CAPABILITIES.QUERY), false)
})

test('门槛矩阵：groupQueryRank(含 view)/groupSearchRank/groupRequestRank；0 关闭对应能力；超界钳制', async () => {
  const { policy } = await setup({ groupQueryRank: 3, groupSearchRank: 2, groupRequestRank: 4 })
  const allowedAt = (authority) => {
    const actor = memberActor(policy, A, GROUP, authority)
    return {
      query: policy.allowed(actor, CAPABILITIES.QUERY),
      view: policy.allowed(actor, CAPABILITIES.VIEW),
      search: policy.allowed(actor, CAPABILITIES.SEARCH),
      request: policy.allowed(actor, CAPABILITIES.REQUEST),
      owner: policy.allowed(actor, CAPABILITIES.OWNER),
    }
  }
  assert.deepEqual(allowedAt(1), { query: false, view: false, search: false, request: false, owner: false })
  assert.deepEqual(allowedAt(2), { query: false, view: false, search: true, request: false, owner: false })
  assert.deepEqual(allowedAt(3), { query: true, view: true, search: true, request: false, owner: false })
  assert.deepEqual(allowedAt(4), { query: true, view: true, search: true, request: true, owner: false })
  assert.deepEqual(allowedAt(5), { query: true, view: true, search: true, request: true, owner: false })

  // 门槛 0 = 关闭该类群内能力，不影响其他类
  const q0 = await setup({ groupQueryRank: 0 })
  const mq0 = memberActor(q0.policy, A, GROUP, 5)
  assert.equal(q0.policy.allowed(mq0, CAPABILITIES.QUERY), false)
  assert.equal(q0.policy.allowed(mq0, CAPABILITIES.VIEW), false)
  assert.equal(q0.policy.allowed(mq0, CAPABILITIES.SEARCH), true)
  assert.equal(q0.policy.allowed(mq0, CAPABILITIES.REQUEST), true)
  assert.equal(q0.policy.allowed(ownerActor(q0.policy), CAPABILITIES.QUERY), true, '主人私聊不受群门槛影响')
  assert.deepEqual(await q0.policy.consume('view', mq0), { allowed: false, reason: '当前等级暂不可用该工具。' })

  const s0 = await setup({ groupSearchRank: 0 })
  const ms0 = memberActor(s0.policy, A, GROUP, 5)
  assert.equal(s0.policy.allowed(ms0, CAPABILITIES.SEARCH), false)
  assert.equal(s0.policy.allowed(ms0, CAPABILITIES.QUERY), true)
  assert.equal(s0.policy.allowed(ms0, CAPABILITIES.REQUEST), true)
  assert.equal(s0.policy.allowed(ms0, CAPABILITIES.VIEW), true)

  const r0 = await setup({ groupRequestRank: 0 })
  const mr0 = memberActor(r0.policy, A, GROUP, 5)
  assert.equal(r0.policy.allowed(mr0, CAPABILITIES.REQUEST), false)
  assert.equal(r0.policy.allowed(mr0, CAPABILITIES.SEARCH), true)
  assert.equal(r0.policy.allowed(mr0, CAPABILITIES.QUERY), true)

  // 门槛超过 5 视为 5（只有 5 级可用）
  const high = await setup({ groupQueryRank: 9 })
  assert.equal(high.policy.allowed(memberActor(high.policy, A, GROUP, 4), CAPABILITIES.QUERY), false)
  assert.equal(high.policy.allowed(memberActor(high.policy, A, GROUP, 5), CAPABILITIES.QUERY), true)
})

test('guard：允许不抛；拒绝抛 FORBIDDEN + 分场景文案；触发 policy.blocked 事件', async () => {
  const { policy, events } = await setup({ groupSearchRank: 3 })
  const o = ownerActor(policy)
  const m = memberActor(policy, A, GROUP, 1)
  const s = strangerActor(policy)
  assert.equal(policy.guard(o, CAPABILITIES.OWNER), undefined)
  assert.equal(policy.guard(o, CAPABILITIES.SEARCH), undefined)
  assert.equal(policy.guard(m, CAPABILITIES.QUERY), undefined)
  assert.equal(events.length, 0, '放行不发 blocked 事件')

  assert.throws(() => policy.guard(s, CAPABILITIES.QUERY), (e) => {
    assert.equal(e.name, 'FishError')
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '仅限已绑定的主人私聊或授权群。')
    return true
  })
  assert.throws(() => policy.guard(policy.classify({ platform: 'qq', userId: A, groupId: GROUP_OTHER, authority: 5 }), CAPABILITIES.SEARCH), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '仅限已绑定的主人私聊或授权群。')
    return true
  })
  assert.throws(() => policy.guard(m, CAPABILITIES.SEARCH), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '当前等级暂不可用该工具。')
    return true
  })
  assert.throws(() => policy.guard(m, CAPABILITIES.OWNER), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '该工具仅限绑定主人私聊。')
    return true
  })
  assert.throws(() => policy.guard(memberActor(policy, OWNER, GROUP, 5), CAPABILITIES.OWNER), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '该工具仅限绑定主人私聊。')
    return true
  })
  assert.equal(events.length, 5)
  assert.ok(events.every(([name, payload]) => name === 'policy.blocked' && payload.capability && payload.role))
  assert.equal(JSON.stringify(events).includes(A), false, 'blocked 事件不带原始账号')
})

test('搜索配额：每人每日 3 & 每群每日 10；个人额度跨群共享；群额度按群独立；超限不扣额', async () => {
  const { policy, clock, config } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  const b = memberActor(policy, B, GROUP, 2)
  assert.deepEqual(await policy.peek(a), { search: 0, view: 0, request: 0 })
  assert.deepEqual(await policy.consume('search', a), { allowed: true, remaining: 2 })
  assert.deepEqual(await policy.consume('search', a), { allowed: true, remaining: 1 })
  assert.deepEqual(await policy.consume('search', a), { allowed: true, remaining: 0 })
  assert.deepEqual(await policy.consume('search', a), { allowed: false, reason: '今日搜索次数已用完，请明天再来。' })
  assert.deepEqual(await policy.peek(a), { search: 3, view: 0, request: 0 }, '被拒的调用不扣额')

  // B 不受 A 的个人额度影响（群额度默认 10）
  assert.deepEqual(await policy.consume('search', b), { allowed: true, remaining: 2 })
  assert.deepEqual(await policy.peek(b), { search: 1, view: 0, request: 0 })

  // 个人额度跨群共享
  config.searchDaily = 2
  config.searchGroupDaily = 10
  const { policy: p2 } = await setup({ searchDaily: 2, searchGroupDaily: 10 })
  assert.equal((await p2.consume('search', memberActor(p2, A, GROUP, 2))).allowed, true)
  assert.equal((await p2.consume('search', memberActor(p2, A, GROUP2, 2))).allowed, true)
  const third = await p2.consume('search', memberActor(p2, A, GROUP2, 2))
  assert.deepEqual(third, { allowed: false, reason: '今日搜索次数已用完，请明天再来。' })

  // 群额度：每人额度够但群额度先到，文案是群级；先判个人还是群？A 已用 1 次，群上限 2 时第三人被群挡
  const { policy: p3 } = await setup({ searchDaily: 10, searchGroupDaily: 2 })
  const a3 = memberActor(p3, A, GROUP, 2)
  const b3 = memberActor(p3, B, GROUP, 2)
  assert.equal((await p3.consume('search', a3)).allowed, true)
  assert.equal((await p3.consume('search', b3)).allowed, true)
  assert.deepEqual(await p3.consume('search', a3), { allowed: false, reason: '本群今日搜索次数已用完，请明天再来。' })
  assert.deepEqual(await p3.peek(a3), { search: 1, view: 0, request: 0 })
  // 同群别人也被群额度挡；另一群不受影响
  assert.deepEqual(await p3.consume('search', memberActor(p3, 'u-other', GROUP, 3)), { allowed: false, reason: '本群今日搜索次数已用完，请明天再来。' })
  assert.equal((await p3.consume('search', memberActor(p3, A, GROUP2, 2))).allowed, true)

  // 跨日重置（北京时间日）
  clock.advance(24 * 60 * 60 * 1000)
  assert.deepEqual(await policy.peek(a), { search: 0, view: 0, request: 0 }, '跨日 peek 归零')
  assert.equal((await policy.consume('search', a)).allowed, true)
  assert.equal((await policy.peek(a)).search, 1)
})

test('看视频配额：默认每人 5、每群 20；与搜索额度分开计数；配置 0 关闭', async () => {
  const { policy } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  for (let i = 0; i < 5; i++) assert.equal((await policy.consume('view', a)).allowed, true, `第 ${i + 1} 次看视频`)
  assert.deepEqual(await policy.consume('view', a), { allowed: false, reason: '今日看视频次数已用完，请明天再来。' })
  assert.deepEqual(await policy.peek(a), { search: 0, view: 5, request: 0 }, '看视频不占搜索额度')
  assert.equal((await policy.consume('search', a)).allowed, true)
  assert.deepEqual(await policy.peek(a), { search: 1, view: 5, request: 0 })

  const { policy: p2 } = await setup({ viewDaily: 10, viewGroupDaily: 2 })
  const a2 = memberActor(p2, A, GROUP, 2)
  assert.equal((await p2.consume('view', a2)).allowed, true)
  assert.equal((await p2.consume('view', memberActor(p2, B, GROUP, 2))).allowed, true)
  assert.deepEqual(await p2.consume('view', a2), { allowed: false, reason: '本群今日看视频次数已用完，请明天再来。' })

  const closed = await setup({ viewGroupDaily: 0 })
  assert.deepEqual(await closed.policy.consume('view', memberActor(closed.policy, A, GROUP, 2)), { allowed: false, reason: '该功能暂未开放。' })
  assert.deepEqual(await closed.policy.consume('search', memberActor(closed.policy, A, GROUP, 2)).then((r) => r.allowed), true)

  const closed2 = await setup({ searchDaily: 0 })
  assert.deepEqual(await closed2.policy.consume('search', memberActor(closed2.policy, A, GROUP, 2)), { allowed: false, reason: '该功能暂未开放。' })
  assert.deepEqual(await closed2.policy.peek(memberActor(closed2.policy, A, GROUP, 2)), { search: 0, view: 0, request: 0 })
})

test('互动申请配额：每人每群每日 requests（默认 5）；不同群/不同人独立；跨日重置；与搜索/看视频互不影响', async () => {
  const { policy, clock } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  for (let i = 0; i < 5; i++) {
    const r = await policy.consume('request', a)
    assert.equal(r.allowed, true, `第 ${i + 1} 次申请`)
    assert.equal(r.remaining, 4 - i)
  }
  assert.deepEqual(await policy.consume('request', a), { allowed: false, reason: '今日申请已达上限，请明日再试。' })
  assert.deepEqual(await policy.peek(a), { search: 0, view: 0, request: 5 })
  assert.deepEqual(await policy.peek(memberActor(policy, B, GROUP, 2)), { search: 0, view: 0, request: 0 })
  // 同人在另一个群有独立额度；同群另一人有独立额度
  assert.equal((await policy.consume('request', memberActor(policy, A, GROUP2, 2))).allowed, true)
  assert.equal((await policy.consume('request', memberActor(policy, B, GROUP, 2))).allowed, true)
  // 与搜索额度互不影响
  assert.equal((await policy.consume('search', a)).allowed, true)

  // requests 可配；0 关闭
  const { policy: p2 } = await setup({ requests: 1 })
  const a2 = memberActor(p2, A, GROUP, 2)
  assert.equal((await p2.consume('request', a2)).allowed, true)
  assert.deepEqual(await p2.consume('request', a2), { allowed: false, reason: '今日申请已达上限，请明日再试。' })

  const closed = await setup({ requests: 0 })
  assert.deepEqual(await closed.policy.consume('request', memberActor(closed.policy, A, GROUP, 2)), { allowed: false, reason: '该功能暂未开放。' })

  clock.advance(24 * 60 * 60 * 1000)
  assert.equal((await policy.consume('request', a)).allowed, true)
  assert.deepEqual(await policy.peek(a), { search: 0, view: 0, request: 1 })
})

test('默认配额（配置只给 owner/groups）：search 3/群10、view 5/群20、requests 5', async () => {
  {
    const { policy } = await setup()
    const a = memberActor(policy, A, GROUP, 2)
    let ok = 0
    for (let i = 0; i < 6; i++) if ((await policy.consume('search', a)).allowed) ok++
    assert.equal(ok, 3)
  }
  {
    const { policy } = await setup()
    let ok = 0
    for (let i = 0; i < 12; i++) if ((await policy.consume('search', memberActor(policy, `g-${i}`, GROUP, 2))).allowed) ok++
    assert.equal(ok, 10, '每群每日搜索默认 10')
  }
  {
    const { policy } = await setup()
    let ok = 0
    for (let i = 0; i < 8; i++) if ((await policy.consume('view', memberActor(policy, A, GROUP, 2))).allowed) ok++
    assert.equal(ok, 5, '每人每日看视频默认 5')
  }
  {
    const { policy } = await setup()
    let ok = 0
    for (let i = 0; i < 25; i++) if ((await policy.consume('view', memberActor(policy, `v-${i}`, GROUP, 2))).allowed) ok++
    assert.equal(ok, 20, '每群每日看视频默认 20')
  }
  {
    const { policy } = await setup()
    let ok = 0
    for (let i = 0; i < 8; i++) if ((await policy.consume('request', memberActor(policy, A, GROUP, 2))).allowed) ok++
    assert.equal(ok, 5, '每人每群每日申请默认 5（core.requests）')
  }
})

test('consume：主人不计数直接放行；陌生人/门槛不足返回 false+文案且不扣额；未知类型 INVALID_INPUT', async () => {
  const { policy } = await setup({ groupSearchRank: 4 })
  const o = ownerActor(policy)
  for (const kind of ['search', 'view', 'request']) assert.deepEqual(await policy.consume(kind, o), { allowed: true })
  assert.deepEqual(await policy.peek(o), { search: 0, view: 0, request: 0 })

  const s = strangerActor(policy)
  for (const kind of ['search', 'view', 'request']) {
    assert.deepEqual(await policy.consume(kind, s), { allowed: false, reason: '仅限已绑定的主人私聊或授权群。' })
  }
  const low = memberActor(policy, 'u-low', GROUP, 2)
  assert.deepEqual(await policy.consume('search', low), { allowed: false, reason: '当前等级暂不可用该工具。' })
  assert.equal((await policy.consume('search', memberActor(policy, 'u-high', GROUP, 4))).allowed, true)
  assert.deepEqual(await policy.peek(low), { search: 0, view: 0, request: 0 })

  await assert.rejects(() => policy.consume('bogus', o), (e) => e.code === 'INVALID_INPUT')
})

test('并发 consume：10 个并发搜索只成功 3 次（个人上限），不超发；失败不扣额', async () => {
  const { policy, store } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  const results = await Promise.all(Array.from({ length: 10 }, () => policy.consume('search', a)))
  assert.equal(results.filter((r) => r.allowed).length, 3)
  assert.equal(results.filter((r) => !r.allowed).length, 7)
  assert.ok(results.filter((r) => !r.allowed).every((r) => r.reason === '今日搜索次数已用完，请明天再来。'))
  assert.deepEqual(await policy.peek(a), { search: 3, view: 0, request: 0 })

  // usage 只保留当日、键是哈希；不落原始 QQ 号/群号
  const usage = store.snapshot().usage
  assert.equal(Object.keys(usage).length, 1)
  const dayBucket = usage[Object.keys(usage)[0]]
  const keys = Object.keys(dayBucket)
  assert.equal(keys.length, 2, '一个人键 + 一个群键')
  assert.ok(keys.some((k) => k.startsWith('u:')) && keys.some((k) => k.startsWith('g:')))
  const raw = JSON.stringify(usage)
  assert.equal(raw.includes(A), false)
  assert.equal(raw.includes(GROUP), false)
  for (const bucket of Object.values(dayBucket)) {
    assert.deepEqual(Object.keys(bucket).sort(), ['request', 'search', 'view'])
    assert.ok(Object.values(bucket).every((n) => typeof n === 'number'))
  }
})

test('withQuerySlot：成功扣一次；同一时刻第二个被 BUSY 拒绝；结束冷却 1500ms 内 COOLDOWN；被拒不扣额', async () => {
  const { policy, clock } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  const b = memberActor(policy, B, GROUP, 2)

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const p1 = policy.withQuerySlot(async () => { await gate; return 'first' }, { actor: a, kind: 'search' })
  // 立即发起第二个（同一用户与不同用户都被全局锁挡住）
  await assert.rejects(() => policy.withQuerySlot(async () => 'nope', { actor: a, kind: 'search' }), (e) => {
    assert.equal(e.code, 'BUSY')
    assert.equal(e.message, '当前查询较多，请稍后再试。')
    return true
  })
  await assert.rejects(() => policy.withQuerySlot(async () => 'nope', { actor: b, kind: 'view' }), (e) => e.code === 'BUSY')
  release()
  assert.equal(await p1, 'first')
  assert.deepEqual(await policy.peek(a), { search: 1, view: 0, request: 0 }, 'BUSY 被拒不扣额')
  assert.deepEqual(await policy.peek(b), { search: 0, view: 0, request: 0 })

  // 结束后的冷却期内（1500ms）拒绝，且不扣额
  const t0 = clock.now()
  await assert.rejects(() => policy.withQuerySlot(async () => 'too-soon', { actor: a, kind: 'search' }), (e) => {
    assert.equal(e.code, 'COOLDOWN')
    assert.equal(e.message, '查询太快，请稍后再试。')
    return true
  })
  clock.set(t0 + QUERY_COOLDOWN_MS - 1)
  await assert.rejects(() => policy.withQuerySlot(async () => 'still-cold', { actor: a, kind: 'search' }), (e) => e.code === 'COOLDOWN')
  assert.deepEqual(await policy.peek(a), { search: 1, view: 0, request: 0 }, '冷却被拒不扣额')

  clock.set(t0 + QUERY_COOLDOWN_MS)
  assert.equal(await policy.withQuerySlot(async () => 'second', { actor: a, kind: 'search' }), 'second')
  assert.equal((await policy.peek(a)).search, 2)
  // 换用户也要等冷却（全局串行）
  await assert.rejects(() => policy.withQuerySlot(async () => 'b', { actor: b, kind: 'search' }), (e) => e.code === 'COOLDOWN')
  clock.advance(QUERY_COOLDOWN_MS)
  assert.equal(await policy.withQuerySlot(async () => 'b-ok', { actor: b, kind: 'search' }), 'b-ok')
  assert.equal((await policy.peek(b)).search, 1)

  // 配额不足：QUOTA_EXCEEDED，task 不执行、不扣额；不足导致的拒绝不设冷却
  const { policy: p2, clock: c2 } = await setup({ searchDaily: 1 })
  const a2 = memberActor(p2, A, GROUP, 2)
  assert.equal(await p2.withQuerySlot(async () => 'once', { actor: a2, kind: 'search' }), 'once')
  c2.advance(QUERY_COOLDOWN_MS)
  let called = false
  await assert.rejects(() => p2.withQuerySlot(async () => { called = true; return 'x' }, { actor: a2, kind: 'search' }), (e) => {
    assert.equal(e.code, 'QUOTA_EXCEEDED')
    assert.equal(e.message, '今日搜索次数已用完，请明天再来。')
    return true
  })
  assert.equal(called, false, '配额不足时任务不得执行')
  assert.deepEqual(await p2.peek(a2), { search: 1, view: 0, request: 0 })

  const { policy: p3 } = await setup({ searchDaily: 0 })
  await assert.rejects(() => p3.withQuerySlot(async () => 'x', { actor: memberActor(p3, A, GROUP, 2), kind: 'search' }), (e) => {
    assert.equal(e.code, 'QUOTA_EXCEEDED')
    assert.equal(e.message, '该功能暂未开放。')
    return true
  })
})

test('withQuerySlot：任务抛错回滚配额（不扣额）、释放锁但仍进入结束冷却；之后可重试', async () => {
  const { policy, clock } = await setup()
  const a = memberActor(policy, A, GROUP, 2)
  assert.equal(await policy.withQuerySlot(async () => 'ok', { actor: a, kind: 'search' }), 'ok')
  clock.advance(QUERY_COOLDOWN_MS)
  assert.deepEqual(await policy.peek(a), { search: 1, view: 0, request: 0 })

  await assert.rejects(() => policy.withQuerySlot(async () => { throw new Error('boom') }, { actor: a, kind: 'search' }), /boom/)
  assert.deepEqual(await policy.peek(a), { search: 1, view: 0, request: 0 }, '失败调用回滚，不扣额')
  // 锁已释放（否则是 BUSY），处于结束冷却
  await assert.rejects(() => policy.withQuerySlot(async () => 'next', { actor: a, kind: 'search' }), (e) => e.code === 'COOLDOWN')
  clock.advance(QUERY_COOLDOWN_MS)
  assert.equal(await policy.withQuerySlot(async () => 'retry', { actor: a, kind: 'search' }), 'retry')
  assert.deepEqual(await policy.peek(a), { search: 2, view: 0, request: 0 })

  // view 失败回滚同样生效
  clock.advance(QUERY_COOLDOWN_MS)
  await assert.rejects(() => policy.withQuerySlot(async () => { throw new Error('view-boom') }, { actor: a, kind: 'view' }), /view-boom/)
  assert.deepEqual(await policy.peek(a), { search: 2, view: 0, request: 0 })
  clock.advance(QUERY_COOLDOWN_MS)
  assert.equal(await policy.withQuerySlot(async () => 'view-ok', { actor: a, kind: 'view' }), 'view-ok')
  assert.deepEqual(await policy.peek(a), { search: 2, view: 1, request: 0 })
})

test('withQuerySlot：主人私聊不占锁、不计数、不受冷却与配额/门槛影响；无权限抛 FORBIDDEN', async () => {
  const { policy, clock: _clock } = await setup({ searchDaily: 0, groupQueryRank: 0, groupSearchRank: 0 })
  const o = ownerActor(policy)

  // 主人查询正常扣额配置为 0 也能执行
  assert.equal(await policy.withQuerySlot(async () => 'owner-1', { actor: o, kind: 'search' }), 'owner-1')
  assert.equal(await policy.withQuerySlot(async () => 'owner-2', { actor: o, kind: 'search' }), 'owner-2', '主人无冷却')
  assert.deepEqual(await policy.peek(o), { search: 0, view: 0, request: 0 }, '主人不计数')

  // 群员任务进行中（占锁），主人仍可直接执行
  const { policy: p2 } = await setup({ searchDaily: 5, groupSearchRank: 1 })
  const o2 = ownerActor(p2)
  const a2 = memberActor(p2, A, GROUP, 2)
  let release
  const gate = new Promise((resolve) => { release = resolve })
  const p1 = p2.withQuerySlot(async () => { await gate; return 'member-done' }, { actor: a2, kind: 'search' })
  assert.equal(await p2.withQuerySlot(async () => 'owner-bypass', { actor: o2, kind: 'view' }), 'owner-bypass')
  assert.deepEqual(await p2.peek(o2), { search: 0, view: 0, request: 0 })
  release()
  assert.equal(await p1, 'member-done')
  // 群员冷却中，主人仍不受影响
  assert.equal(await p2.withQuerySlot(async () => 'owner-again', { actor: o2, kind: 'search' }), 'owner-again')
  await assert.rejects(() => p2.withQuerySlot(async () => 'x', { actor: a2, kind: 'search' }), (e) => e.code === 'COOLDOWN')

  // 陌生人 / 门槛不足：FORBIDDEN，任务不执行、不占锁不扣额
  const { policy: p3 } = await setup({ groupSearchRank: 3 })
  let ran = false
  await assert.rejects(() => p3.withQuerySlot(async () => { ran = true }, { actor: strangerActor(p3), kind: 'search' }), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '仅限已绑定的主人私聊或授权群。')
    return true
  })
  await assert.rejects(() => p3.withQuerySlot(async () => { ran = true }, { actor: memberActor(p3, A, GROUP, 2), kind: 'search' }), (e) => {
    assert.equal(e.code, 'FORBIDDEN')
    assert.equal(e.message, '当前等级暂不可用该工具。')
    return true
  })
  assert.equal(ran, false)
  // 无权限被拒不触发冷却：高等级群员马上能执行；request 不是查询槽类型
  assert.equal(await p3.withQuerySlot(async () => 'high-ok', { actor: memberActor(p3, A, GROUP, 3), kind: 'search' }), 'high-ok')
  await assert.rejects(() => p3.withQuerySlot(async () => 'x', { actor: ownerActor(p3), kind: 'request' }), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => p3.withQuerySlot('not-a-fn', { actor: ownerActor(p3), kind: 'search' }), (e) => e.code === 'INVALID_INPUT')
})

test('配额门槛 0 关闭 + withQuerySlot 重新开放后无冷却残留（配置热改）', async () => {
  const { policy, config } = await setup({ groupSearchRank: 1, searchDaily: 1, searchGroupDaily: 5 })
  const a = memberActor(policy, A, GROUP, 2)
  config.searchDaily = 0
  await assert.rejects(() => policy.withQuerySlot(async () => 'x', { actor: a, kind: 'search' }), (e) => {
    assert.equal(e.code, 'QUOTA_EXCEEDED')
    assert.equal(e.message, '该功能暂未开放。')
    return true
  })
  assert.deepEqual(await policy.peek(a), { search: 0, view: 0, request: 0 })
  config.searchDaily = 1
  assert.equal(await policy.withQuerySlot(async () => 'now-open', { actor: a, kind: 'search' }), 'now-open', '关闭拒绝不应留下冷却')
  assert.deepEqual(await policy.peek(a), { search: 1, view: 0, request: 0 })
})

test('配额持久化：重启后从 fish.json 读回当日用量；usage 键哈希、不落原始账号/群号', async () => {
  const clock = fakeClock()
  const file = tempStoreFile('fish-w3-policy-persist-')
  const store1 = openTempStore({ clock, file })
  await store1.load()
  const p1 = createPolicy({ config: baseConfig(), store: store1, clock })
  const a = memberActor(p1, A, GROUP, 2)
  assert.equal((await p1.consume('search', a)).allowed, true)
  assert.equal((await p1.consume('view', a)).allowed, true)
  assert.equal((await p1.consume('request', a)).allowed, true)
  await store1.close()

  const raw = readFileSync(file, 'utf8')
  const usage = JSON.parse(raw).usage
  assert.equal(Object.keys(usage).length, 1)
  assert.equal(raw.includes(A), false, 'usage 不落原始 QQ 号')
  assert.equal(raw.includes(OWNER), false)
  assert.equal(raw.includes(GROUP), false, 'usage 不落原始群号')

  // 重启：同一文件新 store + 新 policy
  const store2 = openTempStore({ clock, file })
  await store2.load()
  const p2 = createPolicy({ config: baseConfig(), store: store2, clock })
  const a2 = memberActor(p2, A, GROUP, 2)
  assert.deepEqual(await p2.peek(a2), { search: 1, view: 1, request: 1 })
  assert.equal((await p2.consume('search', a2)).remaining, 1, '重启后接着当天额度扣减')

  // 跨日重启后归零
  const clockNext = fakeClock(clock.now() + 24 * 60 * 60 * 1000)
  const store3 = openTempStore({ clock: clockNext, file })
  await store3.load()
  const p3 = createPolicy({ config: baseConfig(), store: store3, clock: clockNext })
  assert.deepEqual(await p3.peek(memberActor(p3, A, GROUP, 2)), { search: 0, view: 0, request: 0 })
  assert.equal((await p3.consume('search', memberActor(p3, A, GROUP, 2))).allowed, true)
  await store2.close()
  await store3.close()
})

test('配置片段：policy 仅 7 个键及安全默认值（groupQueryRank 1 / groupSearchRank 1 / groupRequestRank 1 / 3 / 10 / 5 / 20）', async () => {
  // 直接检查 policy 自己的 schema 片段，不依赖其他工作包当前是否已解决键冲突
  const { configModule: policyModule, schema: policySchema } = await import('../lib/policy/schema.mjs')
  assert.equal(policyModule, 'policy')
  const Schema = createFakeSchema()
  const fields = policySchema(Schema)
  const defaults = Object.fromEntries(Object.entries(fields).map(([key, def]) => [key, def.meta.default]))
  const expected = {
    groupQueryRank: 1,
    groupSearchRank: 1,
    groupRequestRank: 1,
    searchDaily: 3,
    searchGroupDaily: 10,
    viewDaily: 5,
    viewGroupDaily: 20,
  }
  assert.deepEqual(defaults, expected)
  assert.deepEqual(Object.keys(fields).sort(), Object.keys(expected).sort())
  for (const [key, def] of Object.entries(fields)) {
    assert.equal(def.kind, 'number', `${key} 为数字配置`)
    assert.equal(typeof def.meta.title, 'string')
    assert.ok(def.meta.title.length > 0)
  }
})

test('未注入 store/clock 时保持 NOT_IMPLEMENTED 桩（骨架期兼容）', async () => {
  const stub = createPolicy({})
  assert.throws(() => stub.classify({}), (e) => e.code === 'NOT_IMPLEMENTED')
  assert.throws(() => stub.allowed(null, CAPABILITIES.QUERY), (e) => e.code === 'NOT_IMPLEMENTED')
  assert.throws(() => stub.guard(null, CAPABILITIES.QUERY), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.consume('search', null), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.peek(null), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => stub.withQuerySlot(async () => {}, { actor: null, kind: 'search' }), (e) => e.code === 'NOT_IMPLEMENTED')
})
