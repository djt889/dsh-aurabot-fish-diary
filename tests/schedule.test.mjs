/**
 * W8 · 调度与免打扰（E07/E08）离线验收：两窗、45 分钟宽限边界、跨午夜免打扰、
 * 并发 claim 只成功一次、多机器人固定选一个、两站各自 claim、跨重启/跨天。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import { createSchedule, robotKeyOf, SITES } from '../lib/schedule/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'

const MIN = 60 * 1000
const DAY = 24 * 60 * MIN
/** 北京时间 → UTC 毫秒。 */
const bj = (y, m, d, h, mi = 0, s = 0) => Date.UTC(y, m - 1, d, h - 8, mi, s)
const DEFAULT_MORNING = bj(2026, 12, 19, 11, 15)
const DEFAULT_EVENING = bj(2026, 12, 19, 16, 45)

function setup({ config = {}, bots } = {}) {
  const clock = fakeClock(DEFAULT_MORNING)
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const schedule = createSchedule({
    config: { autoBrowse: false, ...config },
    store,
    clock,
    bots: typeof bots === 'function' ? bots : () => bots || [],
    ask: config.ask,
  })
  return { clock, tmp, store, schedule }
}

const ROBOT_A = { platform: 'qq', id: 'bot-a', selfId: '10001', status: 'online' }
const ROBOT_B = { platform: 'qq', id: 'bot-b', selfId: '10002', status: 'online' }

test('plan：默认 11:15 / 16:45 北京时间两窗 × 两站，宽 45 分钟', () => {
  const { schedule } = setup()
  const plan = schedule.plan(DEFAULT_MORNING)
  assert.equal(plan.length, 4)
  const morning = plan.filter((s) => s.windowKey === '2026-12-19/morning')
  assert.equal(morning.length, 2)
  assert.deepEqual(morning.map((s) => s.site).sort(), [...SITES].sort())
  for (const slot of morning) {
    assert.equal(slot.startAt, DEFAULT_MORNING)
    assert.equal(slot.endAt, DEFAULT_MORNING + 45 * MIN)
    assert.equal(slot.windowKey, '2026-12-19/morning')
    assert.equal(slot.windowId, `2026-12-19/morning/${slot.site}`)
  }
  const evening = plan.filter((s) => s.windowKey === '2026-12-19/evening')
  assert.equal(evening.length, 2)
  for (const slot of evening) {
    assert.equal(slot.startAt, DEFAULT_EVENING)
    assert.equal(slot.endAt, DEFAULT_EVENING + 45 * MIN)
  }
})

test('宽限边界：11:15 开始、11:59 可补跑、12:00 不再补跑；窗口之前也不跑', () => {
  const { schedule } = setup()
  const slot = schedule.plan(DEFAULT_MORNING).find((s) => s.windowKey === '2026-12-19/morning' && s.site === 'bili')
  const open = (t) => t >= slot.startAt && t < slot.endAt
  assert.equal(open(DEFAULT_MORNING - 1), false)
  assert.equal(open(DEFAULT_MORNING), true)
  assert.equal(open(bj(2026, 12, 19, 11, 59, 59)), true)
  assert.equal(open(bj(2026, 12, 19, 12, 0, 0)), false, '12:00 整已出宽限')
  assert.equal(open(bj(2026, 12, 19, 12, 30, 0)), false)
})

test('可配置窗口与宽限；非法 HH:MM / 负数宽限回退默认', () => {
  const { schedule } = setup({ config: { windowMorning: '09:30', windowEvening: '21:05', windowGraceMinutes: 10 } })
  const plan = schedule.plan(bj(2026, 12, 19, 8, 0))
  const morning = plan.find((s) => s.windowKey === '2026-12-19/morning' && s.site === 'bili')
  const evening = plan.find((s) => s.windowKey === '2026-12-19/evening' && s.site === 'douyin')
  assert.equal(morning.startAt, bj(2026, 12, 19, 9, 30))
  assert.equal(morning.endAt, morning.startAt + 10 * MIN)
  assert.equal(evening.startAt, bj(2026, 12, 19, 21, 5))
  assert.equal(evening.endAt, evening.startAt + 10 * MIN)

  const bad = setup({ config: { windowMorning: '25:99', windowEvening: 'abc', windowGraceMinutes: -3 } }).schedule
  const fallback = bad.plan(DEFAULT_MORNING)
  const fm = fallback.find((s) => s.windowKey === '2026-12-19/morning' && s.site === 'bili')
  const fe = fallback.find((s) => s.windowKey === '2026-12-19/evening' && s.site === 'bili')
  assert.equal(fm.startAt, DEFAULT_MORNING)
  assert.equal(fe.startAt, DEFAULT_EVENING)
  assert.equal(fm.endAt - fm.startAt, 0, '负宽限夹到 0 分钟（不补跑）')
})

test('北京时间跨日：UTC 仍是前一天时，按北京自然日生成 windowKey', () => {
  const { schedule } = setup()
  // UTC 2026-12-19 20:00 = 北京 2026-12-20 04:00
  const plan = schedule.plan(Date.UTC(2026, 11, 19, 20, 0))
  assert.ok(plan.every((s) => s.windowKey.startsWith('2026-12-20/')))
})

test('免打扰 23:00–08:00 跨午夜判定与边界；可配置时段', () => {
  const { schedule } = setup()
  assert.equal(schedule.inQuietHours(bj(2026, 12, 19, 22, 59)), false)
  assert.equal(schedule.inQuietHours(bj(2026, 12, 19, 23, 0)), true)
  assert.equal(schedule.inQuietHours(bj(2026, 12, 20, 0, 0)), true)
  assert.equal(schedule.inQuietHours(bj(2026, 12, 20, 7, 59)), true)
  assert.equal(schedule.inQuietHours(bj(2026, 12, 20, 8, 0)), false)
  assert.equal(schedule.inQuietHours(bj(2026, 12, 20, 12, 0)), false)
  // 默认时钟（11:15）不传参也走时钟
  assert.equal(schedule.inQuietHours(), false)

  const custom = setup({ config: { quietStart: '22:00', quietEnd: '06:00' } }).schedule
  assert.equal(custom.inQuietHours(bj(2026, 12, 19, 21, 59)), false)
  assert.equal(custom.inQuietHours(bj(2026, 12, 19, 22, 30)), true)
  assert.equal(custom.inQuietHours(bj(2026, 12, 20, 5, 59)), true)
  assert.equal(custom.inQuietHours(bj(2026, 12, 20, 6, 0)), false)
  const none = setup({ config: { quietStart: '08:00', quietEnd: '08:00' } }).schedule
  assert.equal(none.inQuietHours(bj(2026, 12, 20, 3, 0)), false, 'start==end 不设免打扰')
  // 非跨午夜白天时段
  const noon = setup({ config: { quietStart: '12:00', quietEnd: '14:00' } }).schedule
  assert.equal(noon.inQuietHours(bj(2026, 12, 20, 12, 30)), true)
  assert.equal(noon.inQuietHours(bj(2026, 12, 20, 14, 0)), false)
  assert.equal(noon.inQuietHours(bj(2026, 12, 20, 11, 59)), false)
})

test('pickRobot：只选在线且 id/selfId 齐全的机器人，固定排序不随机漂移', async () => {
  const bots = [
    { platform: 'qq', id: 'bot-off', selfId: '10003', status: 'offline' },
    { platform: 'qq', id: 'bot-no-self', selfId: '', status: 'online' },
    { platform: 'qq', id: 'bot-no-id', selfId: '10004', status: 'online' },
    null,
    ROBOT_B,
    ROBOT_A,
  ]
  const { schedule } = setup({ bots })
  const first = await schedule.pickRobot()
  assert.deepEqual(first, { platform: 'qq', id: 'bot-a', selfId: '10001' })
  for (let i = 0; i < 5; i++) assert.deepEqual(await schedule.pickRobot(), first)
  assert.equal(robotKeyOf(first), robotKeyOf(ROBOT_A))
  assert.equal(robotKeyOf(first), JSON.stringify(['qq', 'bot-a', '10001']))

  assert.equal(await setup({ bots: [] }).schedule.pickRobot(), null)
  assert.equal(await setup({ bots: [{ platform: 'qq', id: 'x', selfId: 'y', status: 'offline' }] }).schedule.pickRobot(), null)
  assert.equal(await setup({ bots: () => { throw new Error('bots boom') } }).schedule.pickRobot(), null)
})

test('claim 并发 10 次只成功 1 次；同窗不同机器人也被挡住（多机器人只跑一个）', async () => {
  const { clock, store, schedule } = setup({ bots: [ROBOT_A, ROBOT_B] })
  const slot = schedule.plan(clock.now()).find((s) => s.site === 'bili')
  const input = { ...slot, robotKey: robotKeyOf(ROBOT_A) }
  const results = await Promise.all(Array.from({ length: 10 }, () => schedule.claim(input)))
  assert.equal(results.filter((r) => r.claimed === true).length, 1, '10 次并发只成功 1 次')
  assert.equal(results.filter((r) => r.claimed === false).length, 9)
  for (const r of results.filter((x) => !x.claimed)) assert.equal(r.reason, 'ALREADY_CLAIMED')

  // 另一个机器人在同一 windowId 上取不到
  const other = await schedule.claim({ ...slot, robotKey: robotKeyOf(ROBOT_B) })
  assert.equal(other.claimed, false)
  // 落盘键含 robotKey 与 windowId
  const db = await store.load()
  const keys = Object.keys(db.schedule.claims)
  assert.equal(keys.length, 1)
  assert.deepEqual(JSON.parse(keys[0]), [robotKeyOf(ROBOT_A), slot.windowId])
  assert.equal(db.schedule.claims[keys[0]].state, 'claimed')
})

test('两站各自 claim：同窗 B 站与抖音互不阻塞', async () => {
  const { clock, schedule } = setup()
  const plan = schedule.plan(clock.now())
  const robotKey = robotKeyOf(ROBOT_A)
  const bili = plan.find((s) => s.windowId === '2026-12-19/morning/bili')
  const douyin = plan.find((s) => s.windowId === '2026-12-19/morning/douyin')
  assert.equal((await schedule.claim({ ...bili, robotKey })).claimed, true)
  assert.equal((await schedule.claim({ ...douyin, robotKey })).claimed, true)
  assert.equal((await schedule.claim({ ...bili, robotKey })).claimed, false)
})

test('complete 记录结果并阻止同窗重跑；失败也是终态（不重试）', async () => {
  const { clock, store, schedule } = setup()
  const slot = schedule.plan(clock.now()).find((s) => s.site === 'bili')
  const robotKey = robotKeyOf(ROBOT_A)
  assert.equal((await schedule.claim({ ...slot, robotKey })).claimed, true)
  await schedule.complete({ windowKey: slot.windowKey, site: slot.site }, { ok: true, reason: '', viewed: 2, drafts: 1 })
  let db = await store.load()
  const row = Object.values(db.schedule.claims)[0]
  assert.equal(row.state, 'done')
  assert.equal(row.result.ok, true)
  assert.equal(row.result.viewed, 2)
  assert.equal(row.result.drafts, 1)
  assert.equal(db.schedule.slots[slot.windowId].ok, true)
  assert.equal(db.schedule.slots[slot.windowId].viewed, 2)
  assert.equal((await schedule.claim({ ...slot, robotKey })).reason, 'ALREADY_DONE')

  const failSlot = schedule.plan(clock.now()).find((s) => s.site === 'douyin')
  assert.equal((await schedule.claim({ ...failSlot, robotKey })).claimed, true)
  await schedule.complete({ ...failSlot, robotKey }, { ok: false, reason: 'verify' })
  db = await store.load()
  const failed = Object.values(db.schedule.claims).find((c) => c.site === 'douyin')
  assert.equal(failed.state, 'failed')
  assert.equal(failed.result.ok, false)
  assert.equal(failed.result.reason, 'verify')
  const again = await schedule.claim({ ...failSlot, robotKey })
  assert.equal(again.claimed, false, '失败后到窗口结束不再跑')
  assert.equal(again.reason, 'ALREADY_DONE')
})

test('重启后同窗 claim 仍在（不重复跑）；跨天新窗可跑', async () => {
  const clock = fakeClock(DEFAULT_MORNING)
  const tmp = tempStorePath()
  const config = { autoBrowse: true }
  const store1 = openStore({ file: tmp.file, clock })
  const s1 = createSchedule({ config, store: store1, clock, bots: () => [ROBOT_A] })
  const slot = s1.plan(clock.now()).find((s) => s.site === 'bili')
  const robotKey = robotKeyOf(ROBOT_A)
  assert.equal((await s1.claim({ ...slot, robotKey })).claimed, true)
  await s1.complete({ ...slot, robotKey }, { ok: true })

  // 重启：新 store / 新 schedule 实例读同一个 fish.json
  const store2 = openStore({ file: tmp.file, clock })
  const s2 = createSchedule({ config, store: store2, clock, bots: () => [ROBOT_A] })
  const re = await s2.claim({ ...slot, robotKey })
  assert.equal(re.claimed, false)
  assert.equal(re.reason, 'ALREADY_DONE')

  // 跨天：明天 11:15 新窗
  clock.set(bj(2026, 12, 20, 11, 15))
  const nextDay = s2.plan(clock.now()).find((s) => s.windowKey === '2026-12-20/morning' && s.site === 'bili')
  assert.equal((await s2.claim({ ...nextDay, robotKey })).claimed, true)
  // 同一天下午新窗也可跑
  clock.set(DEFAULT_EVENING)
  const evening = s2.plan(clock.now()).find((s) => s.windowKey === '2026-12-19/evening' && s.site === 'bili')
  assert.equal((await s2.claim({ ...evening, robotKey })).claimed, true)
})

test('tick：autoBrowse 默认关不执行；窗口外不执行；无在线机器人不执行', async () => {
  let runs = 0
  const run = async () => { runs++; return { viewed: 1 } }
  const off = setup({ bots: [ROBOT_A] })
  let res = await off.schedule.tick(DEFAULT_MORNING, run)
  assert.equal(res.ran, 0)
  assert.equal(res.reason, 'AUTO_BROWSE_DISABLED')
  assert.equal(runs, 0)

  const on = setup({ config: { autoBrowse: true }, bots: [ROBOT_A] })
  res = await on.schedule.tick(DEFAULT_MORNING - 1, run)
  assert.equal(res.ran, 0)
  res = await on.schedule.tick(bj(2026, 12, 19, 12, 0), run)
  assert.equal(res.ran, 0)
  assert.equal(runs, 0)

  const nobody = setup({ config: { autoBrowse: true }, bots: [] })
  res = await nobody.schedule.tick(DEFAULT_MORNING, run)
  assert.equal(res.ran, 0)
  assert.equal(res.reason, 'NO_ONLINE_ROBOT')
  assert.equal(runs, 0)
})

test('tick：窗口内两站各跑一次并落 claim；同窗第二次 tick 不再跑；跨重启不再跑', async () => {
  const { clock, tmp, schedule } = setup({ config: { autoBrowse: true }, bots: [ROBOT_A, ROBOT_B] })
  const called = []
  const run = async (slot) => {
    called.push(slot)
    return { viewed: slot.site === 'bili' ? 2 : 1, drafts: 1 }
  }
  const first = await schedule.tick(clock.now(), run)
  assert.equal(first.ran, 2)
  assert.equal(first.robotKey, robotKeyOf(ROBOT_A))
  assert.deepEqual(called.map((s) => s.site).sort(), ['bili', 'douyin'])
  for (const slot of called) {
    assert.equal(slot.robotKey, robotKeyOf(ROBOT_A))
    assert.equal(slot.windowKey, '2026-12-19/morning')
    assert.deepEqual(slot.robot, { platform: 'qq', id: 'bot-a', selfId: '10001' })
  }
  assert.ok(first.results.every((r) => r.claimed === true && r.ok === true))

  const second = await schedule.tick(clock.now(), run)
  assert.equal(second.ran, 0)
  assert.equal(called.length, 2, '同窗不重复跑')
  assert.ok(second.results.every((r) => r.claimed === false && r.reason === 'ALREADY_DONE'))

  // 重启后同一窗口仍不跑
  const store2 = openStore({ file: tmp.file, clock })
  const s2 = createSchedule({ config: { autoBrowse: true }, store: store2, clock, bots: () => [ROBOT_A] })
  const third = await s2.tick(clock.now(), run)
  assert.equal(third.ran, 0)
  assert.equal(called.length, 2)
})

test('tick：一个平台抛错/受阻不阻止另一平台；失败平台本窗不重试；下午新窗两站可再次跑', async () => {
  const { clock, schedule } = setup({ config: { autoBrowse: true }, bots: [ROBOT_A] })
  const called = []
  let failDouyin = true
  const run = async (slot) => {
    called.push(slot.site)
    if (slot.site === 'douyin' && failDouyin) throw new Error('抖音验证拦住了')
    return { viewed: 1 }
  }
  const res = await schedule.tick(clock.now(), run)
  assert.equal(res.ran, 2)
  const biliRow = res.results.find((r) => r.site === 'bili')
  const dyRow = res.results.find((r) => r.site === 'douyin')
  assert.equal(biliRow.ok, true)
  assert.equal(dyRow.ok, false)
  assert.match(dyRow.result.reason, /验证/)
  assert.deepEqual(called.sort(), ['bili', 'douyin'])

  // 同窗再 tick：两站都已 claim，不再调用
  failDouyin = false
  const again = await schedule.tick(clock.now(), run)
  assert.equal(again.ran, 0)
  assert.equal(called.length, 2)
  const snap = await schedule.tick(clock.now(), run)
  assert.equal(snap.ran, 0)

  // 下午新窗：两站重新可跑（失败只停本窗）
  clock.set(DEFAULT_EVENING)
  const evening = await schedule.tick(clock.now(), run)
  assert.equal(evening.ran, 2)
  assert.equal(called.length, 4)
  assert.ok(evening.results.every((r) => r.ok === true))
})

test('tick：setRunner 登记的自动浏览执行函数在 app 风格 schedule.tick(now) 下生效', async () => {
  const { clock, schedule } = setup({ config: { autoBrowse: true }, bots: [ROBOT_A] })
  const called = []
  schedule.setRunner(async (slot) => {
    called.push(slot.windowId)
    return { viewed: 1 }
  })
  const res = await schedule.tick(clock.now())
  assert.equal(res.ran, 2)
  assert.deepEqual(called.sort(), ['2026-12-19/morning/bili', '2026-12-19/morning/douyin'])
  // 显式 run 优先于已登记函数
  const explicit = []
  clock.set(DEFAULT_EVENING)
  const res2 = await schedule.tick(clock.now(), async (slot) => { explicit.push(slot.windowId); return { viewed: 0 } })
  assert.equal(res2.ran, 2)
  assert.equal(explicit.length, 2)
  assert.equal(called.length, 2)

  const none = setup({ config: { autoBrowse: true }, bots: [ROBOT_A] }).schedule
  assert.equal((await none.tick(DEFAULT_MORNING)).reason, 'NO_RUNNER')
})

test('tick：窗口被配置到免打扰时段时静默不跑（默认 23:00–08:00）', async () => {
  const { schedule } = setup({ config: { autoBrowse: true, windowMorning: '23:30', windowGraceMinutes: 45 }, bots: [ROBOT_A] })
  let runs = 0
  const res = await schedule.tick(bj(2026, 12, 19, 23, 40), async () => { runs++; return { viewed: 1 } })
  assert.equal(res.ran, 0)
  assert.equal(res.reason, 'QUIET_HOURS')
  assert.equal(runs, 0)
  // 白天窗口不受影响
  const { schedule: day } = setup({ config: { autoBrowse: true }, bots: [ROBOT_A] })
  const ok = await day.tick(DEFAULT_MORNING, async () => ({ viewed: 1 }))
  assert.equal(ok.ran, 2)
})

test('day rollover in claim: 前一天 claim 不阻塞次日同名窗口', async () => {
  const { clock, schedule } = setup()
  const robotKey = robotKeyOf(ROBOT_A)
  const day1 = schedule.plan(clock.now()).find((s) => s.site === 'bili' && s.window === 'morning')
  assert.equal((await schedule.claim({ ...day1, robotKey })).claimed, true)
  clock.set(DEFAULT_MORNING + DAY)
  const day2 = schedule.plan(clock.now()).find((s) => s.site === 'bili' && s.window === 'morning')
  assert.notEqual(day2.windowKey, day1.windowKey)
  assert.equal((await schedule.claim({ ...day2, robotKey })).claimed, true)
})

test('她自己决定（browseEveryHours=-1）：说想刷就跑、说不想就不跑、同一小时只问一次、满 6 轮不再问', async () => {
  const answers = []
  const asks = []
  const ask = async (a) => { asks.push(a); return answers.shift() ?? '' }
  const { schedule } = setup({ config: { autoBrowse: true, browseEveryHours: -1, ask }, bots: [ROBOT_A] })
  const run = async () => ({ viewed: 1 })
  const at = (h, mi = 5) => bj(2026, 12, 19, h, mi)

  answers.push('{"go":false,"why":"刚睡醒，先发会儿呆"}')
  assert.equal((await schedule.tick(at(9), run)).reason, 'SELF_NOT_NOW')
  assert.equal((await schedule.tick(at(9, 30), run)).ran, 0, '同一小时说过不想，不再问')
  assert.equal(asks.length, 1)
  assert.ok(asks[0].maxTokens >= 512)

  answers.push('```json\n{"go":true,"why":"有点无聊"}\n```')
  assert.equal((await schedule.tick(at(10), run)).ran, 2, '想刷：两站各跑一次')
  assert.equal((await schedule.tick(at(10, 40), run)).ran, 0, '这小时跑过了，不再问')
  assert.equal(asks.length, 2)

  answers.push('听不懂的回答')
  assert.equal((await schedule.tick(at(11), run)).ran, 0, '解析不了就当不刷')

  for (let h = 12; h < 17; h++) { answers.push('{"go":true}'); await schedule.tick(at(h), run) }
  const before = asks.length
  assert.equal((await schedule.tick(at(18), run)).ran, 0, '满 6 轮')
  assert.equal(asks.length, before, '满了就不再问模型')
})
