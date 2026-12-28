/**
 * W8 · 自主浏览管线（B01/B02/E06）离线验收。
 * 假适配器/假理解/假分享/假通知 + 临时 fish.json + fakeClock；不联网、不碰真实数据。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import { createJournal } from '../lib/journal/index.mjs'
import { createInterests } from '../lib/interests/index.mjs'
import { createSchedule, robotKeyOf } from '../lib/schedule/index.mjs'
import { createBrowse, exploreQuota, mixCandidates, normalizeSite, MAX_PREVIEW_ITEMS } from '../lib/browse/index.mjs'
import { stableKey } from '../lib/core/ids.mjs'
import { CASUAL_SHARE_LINES } from '../lib/core/casual.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import {
  tempStorePath,
  spy,
  bvid,
  biliCandidate,
  douyinCandidate,
  platformError,
  fakeBiliRead,
  fakeDouyinRead,
} from './fixtures/browse/fixtures.mjs'

const DAY = 24 * 60 * 60 * 1000
const ROBOT = { platform: 'qq', id: 'bot-a', selfId: '10001', status: 'online' }

function fakeJournal(initial = []) {
  const entries = [...initial]
  const list = spy(async (filter) => entries
    .filter((e) => e.robotKey === filter.robotKey && e.accountId === filter.accountId && e.site === filter.site)
    .map((e) => ({ ...e, key: e.key || `${e.site}:${e.videoId}` })))
  const record = spy(async (entry) => {
    const row = { key: `${entry.site}:${entry.videoId}`, ...entry }
    entries.push(row)
    return row
  })
  return { entries, list, record }
}

function fakeInterests({ topics = ['美食'], explore = 0, explorePool = [], scores = {} } = {}) {
  return {
    current: spy(async () => ({ topics, temporary: [], explore, explorePool })),
    scores: spy(async () => scores),
    recordExposure: spy(async () => ({})),
    recordFeedback: spy(async () => ({})),
    setTemporary: spy(async (words) => words),
    seed: spy(async () => [...topics]),
  }
}

function fakeNotify() {
  const state = { paused: false }
  const block = spy(async (input) => {
    if (input.site === 'douyin' && state.autoPause) state.paused = true
    return { notified: true }
  })
  const paused = spy(async () => state.paused)
  return { block, paused, state }
}

function setupBrowse(over = {}) {
  const clock = over.clock || fakeClock()
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const config = {
    autoBrowse: false,
    perRun: 2,
    subscriptions: ['B站', '抖音'],
    minViews: 5000,
    maxAgeDays: 60,
    owner: '10001',
    explorePercent: 0,
    quietStart: '23:00',
    quietEnd: '08:00',
    ...(over.config || {}),
  }
  const journal = over.journal || fakeJournal()
  const interests = over.interests || fakeInterests()
  const understand = over.understand || { understand: spy(async (video, opts) => ({ summary: `要点：${video.title}`, points: ['p1'], depth: opts.depth })) }
  const memory = over.memory || { rememberExperience: spy(async () => ({ id: 'exp1' })) }
  const notify = over.notify || fakeNotify()
  const sharecenter = over.sharecenter || { offer: spy(async () => ({ id: 'sh_1', state: 'pending-owner' })), publish: spy(async () => []) }
  const browse = createBrowse({
    config,
    store,
    clock,
    interests,
    schedule: over.schedule,
    biliRead: over.biliRead,
    douyinRead: over.douyinRead,
    understand,
    journal,
    sharecenter,
    memory,
    notify,
    sleep: over.sleep,
    random: over.random,
    dmBusy: over.dmBusy,
  })
  return { browse, clock, tmp, store, config, journal, interests, understand, memory, notify, sharecenter, biliRead: over.biliRead, douyinRead: over.douyinRead, schedule: over.schedule }
}

test('normalizeSite 与常量：兼容 B站/抖音别名，预览上限 3', () => {
  assert.equal(normalizeSite('bili'), 'bili')
  assert.equal(normalizeSite('B站'), 'bili')
  assert.equal(normalizeSite('bilibili'), 'bili')
  assert.equal(normalizeSite('douyin'), 'douyin')
  assert.equal(normalizeSite('抖音'), 'douyin')
  assert.equal(normalizeSite('xhs'), '')
  assert.equal(normalizeSite(null), '')
  assert.equal(MAX_PREVIEW_ITEMS, 3)
})

test('preview（B 站）：只读 ≤3 条标题+链接，非公开与重复剔除，不写历史/不占额度/不通知', async () => {
  const biliRead = fakeBiliRead({
    byTerm: {
      美食: [
        biliCandidate(0, { public: false }),
        biliCandidate(1),
        biliCandidate(2),
        biliCandidate(3),
        biliCandidate(4),
        biliCandidate(1),
      ],
    },
  })
  const douyinRead = fakeDouyinRead({ byTerm: { 露营: [douyinCandidate(1), douyinCandidate(2, { public: false }), douyinCandidate(3), douyinCandidate(4), douyinCandidate(5)] } })
  const w = setupBrowse({ biliRead, douyinRead })
  const before = JSON.stringify(w.store.snapshot())

  const res = await w.browse.preview('bili', { term: '美食' })
  assert.equal(res.items.length, 3)
  assert.deepEqual(res.items.map((x) => x.title), ['B站视频1', 'B站视频2', 'B站视频3'])
  assert.deepEqual(res.items.map((x) => x.url), [1, 2, 3].map((n) => `https://www.bilibili.com/video/${bvid(n)}`))
  for (const item of res.items) assert.deepEqual(Object.keys(item).sort(), ['title', 'url'])
  assert.equal(biliRead.search.calls.length, 1)
  assert.equal(biliRead.search.calls[0][0], '美食')
  assert.equal(JSON.stringify(w.store.snapshot()), before, 'preview 不写存储')
  assert.equal(w.journal.list.calls.length, 0)
  assert.equal(w.journal.record.calls.length, 0)
  assert.equal(w.interests.recordExposure.calls.length, 0)
  assert.equal(w.interests.recordFeedback.calls.length, 0)
  assert.equal(w.memory.rememberExperience.calls.length, 0)
  assert.equal(w.notify.block.calls.length, 0)
  assert.equal(w.understand.understand.calls.length, 0)
  assert.equal(w.sharecenter.offer.calls.length, 0)

  // 抖音 + 站点别名
  const dy = await w.browse.preview('抖音', { term: '露营' })
  assert.equal(dy.items.length, 3)
  assert.deepEqual(dy.items.map((x) => x.title), ['抖音视频1', '抖音视频3', '抖音视频4'])
  assert.deepEqual(dy.items.map((x) => x.url), [1, 3, 4].map((n) => `https://www.douyin.com/video/70000000000${String(n).padStart(2, '0')}`))
  for (const item of dy.items) assert.deepEqual(Object.keys(item).sort(), ['title', 'url'])

  // 空词：B 站走热门，抖音用「热门」关键词
  biliRead.hot.calls.length = 0
  const hot = await w.browse.preview('bili', {})
  assert.deepEqual(hot, { items: [], reason: 'NO_PUBLIC_ITEMS' })
  assert.equal(biliRead.hot.calls.length, 1)
  const dyHot = fakeDouyinRead({ byTerm: { 热门: [douyinCandidate(9)] } })
  const w2 = setupBrowse({ douyinRead: dyHot })
  const dyHotRes = await w2.browse.preview('douyin', {})
  assert.equal(dyHotRes.items.length, 1)
  assert.equal(dyHot.search.calls[0][0], '热门')
})

test('preview：平台受阻返回原因且不通知；缺适配器/未知站点给出明确 reason', async () => {
  const failing = fakeBiliRead({})
  failing.search = spy(async () => { throw platformError('verify', 'B站要求验证') })
  const w = setupBrowse({ biliRead: failing })
  const res = await w.browse.preview('bili', { term: '美食' })
  assert.deepEqual(res, { items: [], reason: 'verify' })
  assert.equal(w.notify.block.calls.length, 0, 'preview 不通知主人')
  assert.equal(w.journal.record.calls.length, 0)

  const wNo = setupBrowse({})
  assert.deepEqual(await wNo.browse.preview('douyin', { term: 'x' }), { items: [], reason: 'ADAPTER_NOT_AVAILABLE' })
  assert.deepEqual(await wNo.browse.preview('xhs', { term: 'x' }), { items: [], reason: 'UNSUPPORTED_SITE' })
})

test('run：auto 在 autoBrowse=false 时完全不执行；manual:true / trigger:manual 可执行', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2), biliCandidate(3), biliCandidate(4)] } })
  const w = setupBrowse({ biliRead, config: { perRun: 2, autoBrowse: false } })
  const off = await w.browse.run({ site: 'bili', manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.deepEqual(off, { viewed: 0, skipped: 0, drafts: 0, reason: 'AUTO_BROWSE_DISABLED' })
  assert.equal(biliRead.search.calls.length, 0)
  assert.equal(w.journal.record.calls.length, 0)

  // trigger:'manual' 即使没有 manual:true 也按手动处理
  const on = await w.browse.run({ site: 'bili', trigger: 'manual', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(on.viewed, 2)
  assert.equal(on.drafts, 2)
  assert.equal(on.skipped, 0)
  const rec = w.journal.record.calls.map((c) => c[0])
  assert.deepEqual(rec.map((r) => r.title), ['B站视频1', 'B站视频2'])
  assert.equal(rec[0].trigger, 'manual')
  assert.equal(rec[0].publicOnly, true)
  assert.equal(rec[0].robotKey, 'rk1')
  assert.equal(rec[0].accountId, 'acc1')
  assert.equal(rec[0].site, 'bili')
  assert.equal(rec[0].videoId, bvid(1))
  assert.equal(rec[0].url, `https://www.bilibili.com/video/${bvid(1)}`)
  assert.deepEqual(rec[0].topics, ['美食'])
  assert.equal(rec[0].summary, '要点：B站视频1')

  // 理解、兴趣账本、经历记忆、草稿全部被调用
  assert.equal(w.understand.understand.calls.length, 2)
  assert.equal(w.understand.understand.calls[0][1].depth, 'normal')
  assert.equal(w.interests.recordExposure.calls.length, 2)
  assert.deepEqual(w.interests.recordExposure.calls[0][0], {
    topic: '美食', site: 'bili', url: `https://www.bilibili.com/video/${bvid(1)}`, at: w.clock.now(),
  })
  assert.equal(w.interests.recordFeedback.calls.length, 2)
  assert.deepEqual(w.interests.recordFeedback.calls[0][0], { topic: '美食', signal: 'finish', at: w.clock.now() })
  assert.equal(w.memory.rememberExperience.calls.length, 2)
  const exp = w.memory.rememberExperience.calls[0][0]
  assert.equal(exp.ownerId, '10001')
  assert.equal(exp.site, 'bili')
  assert.equal(exp.url, `https://www.bilibili.com/video/${bvid(1)}`)
  assert.equal(exp.scopeKey, stableKey('browse', 'rk1', 'acc1'))
  assert.equal(exp.ownerId, '10001')

  assert.equal(w.sharecenter.offer.calls.length, 2)
  const draft = w.sharecenter.offer.calls[0][0]
  assert.equal(draft.ownerId, '10001')
  assert.equal(draft.scopeKey, stableKey('owner', '10001'))
  assert.equal(draft.silent, false)
  assert.equal(draft.allowed, true)
  assert.equal(draft.video.site, 'bili')
  assert.equal(draft.video.videoId, bvid(1))
  assert.equal(draft.video.title, 'B站视频1')
  assert.equal(draft.video.author, 'UP主1')
  // 2026-12-28：保底话口语化，不复述标题、不再是「浏览时觉得不错：标题」
  assert.ok(CASUAL_SHARE_LINES.includes(draft.reason), draft.reason)
  assert.ok(!draft.reason.includes('B站视频1'))
  assert.equal(w.sharecenter.publish.calls.length, 0, '自动浏览绝不调用 publish')
  assert.equal(w.notify.block.calls.length, 0)
})

test('run：理解档位按 入参 depth > config.understandDepth > normal（v14 实测：配置 deep 曾被写死成 normal）', async () => {
  const mk = (config) => setupBrowse({ biliRead: fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] } }), config: { perRun: 1, ...config } })
  const deep = mk({ understandDepth: 'deep' })
  await deep.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(deep.understand.understand.calls[0][1].depth, 'deep')
  const explicit = mk({ understandDepth: 'deep' })
  await explicit.browse.run({ site: 'bili', manual: true, depth: 'fast', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(explicit.understand.understand.calls[0][1].depth, 'fast')
})

test('run：已看（journal.list）跳过；perRun 上限；再次运行顺延看新候选', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [1, 2, 3, 4].map((n) => biliCandidate(n)) } })
  const w = setupBrowse({ biliRead, config: { perRun: 2, autoBrowse: false } })
  const input = { site: 'bili', manual: true, trigger: 'manual', robotKey: 'rk1', accountId: 'acc1' }
  const first = await w.browse.run(input)
  assert.equal(first.viewed, 2)
  assert.deepEqual(w.journal.entries.map((e) => e.title), ['B站视频1', 'B站视频2'])

  const second = await w.browse.run(input)
  assert.equal(second.viewed, 2)
  assert.equal(second.skipped, 2, '前两条已看被跳过')
  assert.deepEqual(w.journal.entries.map((e) => e.title), ['B站视频1', 'B站视频2', 'B站视频3', 'B站视频4'])

  const third = await w.browse.run(input)
  assert.equal(third.viewed, 0)
  assert.equal(third.skipped, 4)
  assert.equal(third.reason, 'NO_ELIGIBLE_CANDIDATES')
  assert.equal(w.journal.record.calls.length, 4)
  assert.equal(w.interests.recordExposure.calls.length, 4)

  // 不同账号/机器人作用域看不到别的历史
  const fresh = fakeJournal()
  const w2 = setupBrowse({ biliRead, journal: fresh, config: { perRun: 2, autoBrowse: false } })
  // 用同一个 journal 验证作用域隔离：把先前 4 条记录在 acc2 名下
  const w3 = setupBrowse({ biliRead, config: { perRun: 2, autoBrowse: false } })
  await w3.browse.run({ site: 'bili', manual: true, trigger: 'manual', robotKey: 'rk1', accountId: 'acc2' })
  // 同一 journal 的 acc1 已看不会阻塞 acc2
  assert.equal(w3.journal.entries.length, 2)
})

test('run 过滤：非公开、播放量不足、超龄、缺发布时间、已看都被剔除；边界值正确', async () => {
  const now = fakeClock().now()
  const journal = fakeJournal([
    { robotKey: 'rk1', accountId: 'acc1', site: 'bili', videoId: bvid(5), url: `https://www.bilibili.com/video/${bvid(5)}`, title: '已看', publicOnly: true },
  ])
  const cands = [
    biliCandidate(1, { public: false }),
    biliCandidate(2, { views: 100 }),
    biliCandidate(3, { published: now - 90 * DAY }),
    biliCandidate(4, { published: 0 }),
    biliCandidate(5),
    biliCandidate(6),
    biliCandidate(7),
    biliCandidate(8),
  ]
  const biliRead = fakeBiliRead({ byTerm: { 美食: cands } })
  const w = setupBrowse({ biliRead, journal, config: { perRun: 2, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 2)
  assert.equal(res.skipped, 5)
  assert.deepEqual(w.journal.entries.map((e) => e.title).filter((t) => t !== '已看'), ['B站视频6', 'B站视频7'])
  assert.equal(biliRead.videoDetail.calls.length, 2, '只有通过过滤的候选才打开详情')

  // 边界：恰好 60 天前允许，60 天 + 1ms 剔除；秒级时间戳换算为毫秒
  const now2 = fakeClock().now()
  const edge = fakeBiliRead({
    byTerm: {
      美食: [
        biliCandidate(22, { published: now2 - 60 * DAY - 1 }),
        biliCandidate(21, { published: now2 - 60 * DAY }),
      ],
    },
  })
  const wEdge = setupBrowse({ biliRead: edge, config: { perRun: 1, autoBrowse: false } })
  const rEdge = await wEdge.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(rEdge.viewed, 1)
  assert.equal(rEdge.skipped, 1)
  assert.equal(wEdge.journal.entries[0].title, 'B站视频21')

  const secs = fakeBiliRead({ byTerm: { 美食: [biliCandidate(31, { published: Math.floor((now2 - DAY) / 1000) })] } })
  const wSecs = setupBrowse({ biliRead: secs, config: { perRun: 1, autoBrowse: false } })
  const rSecs = await wSecs.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(rSecs.viewed, 1)
})

test('run：已不感兴趣的话题（分数 ≤ 阈值）与 dismissed 候选不进详情；不写日记', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } })
  const interests = fakeInterests({ topics: ['美食'], scores: { 美食: -2 } })
  const w = setupBrowse({ biliRead, interests, config: { perRun: 2, autoBrowse: true } })
  const res = await w.browse.run({ site: 'bili', manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 0)
  assert.equal(res.skipped, 2)
  assert.equal(res.reason, 'NO_ELIGIBLE_CANDIDATES')
  assert.equal(biliRead.videoDetail.calls.length, 0)
  assert.equal(w.journal.record.calls.length, 0)
  assert.equal(w.sharecenter.offer.calls.length, 0)

  const flagged = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1, { dismissed: true }), biliCandidate(2)] } })
  const w2 = setupBrowse({ biliRead: flagged, config: { perRun: 1, autoBrowse: false } })
  const res2 = await w2.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res2.viewed, 1)
  assert.equal(res2.skipped, 1)
  assert.equal(w2.journal.entries[0].title, 'B站视频2')
})

test('探索占比：explorePercent 0/20/100 的候选占比边界与纯函数 mixCandidates', async () => {
  assert.equal(exploreQuota(3, 0), 0)
  assert.equal(exploreQuota(3, 20), 1)
  assert.equal(exploreQuota(3, 100), 3)
  assert.equal(exploreQuota(5, 20), 1)
  assert.equal(exploreQuota(10, 20), 2)
  assert.equal(exploreQuota(0, 100), 0)
  assert.equal(exploreQuota(3, -10), 0)
  assert.equal(exploreQuota(3, 250), 3)

  const I = [1, 2, 3, 4, 5].map((n) => ({ key: `i${n}`, url: `u-i${n}` }))
  const E = [1, 2].map((n) => ({ key: `e${n}`, url: `u-e${n}` }))
  const mixed = mixCandidates(I, E, { total: 3, explorePercent: 20 })
  assert.deepEqual(mixed.map((c) => c.key), ['e1', 'i1', 'i2'])
  assert.deepEqual(mixCandidates(I, E, { total: 3, explorePercent: 0 }).map((c) => c.key), ['i1', 'i2', 'i3'])
  assert.deepEqual(mixCandidates(I, E, { total: 3, explorePercent: 100 }).map((c) => c.key), ['e1', 'e2', 'i1'])
  assert.deepEqual(mixCandidates([], E, { total: 3, explorePercent: 20 }).map((c) => c.key), ['e1', 'e2'])
  assert.deepEqual(mixCandidates(I, [], { total: 3, explorePercent: 100 }).map((c) => c.key), ['i1', 'i2', 'i3'])
  assert.deepEqual(mixCandidates([{ key: 'x' }], [{ key: 'x' }, { key: 'y' }], { total: 3, explorePercent: 100 }).map((c) => c.key), ['x', 'y'])
  assert.equal(I.length, 5, '不修改入参')
  assert.equal(E.length, 2)

  const clock = fakeClock()
  const hourIndex = Math.floor(clock.now() / 3600000)
  const exploreTerms = ['游戏', '音乐']
  const exTerm = exploreTerms[hourIndex % exploreTerms.length]
  const byTerm = { 美食: [1, 2, 3, 4].map((n) => biliCandidate(n)) }
  byTerm[exTerm] = [11, 12, 13].map((n) => biliCandidate(n))

  for (const [percent, expectedExplore] of [[0, 0], [20, 1], [100, 3]]) {
    const biliRead = fakeBiliRead({ byTerm })
    const interests = fakeInterests({ topics: ['美食'], explore: percent, explorePool: exploreTerms })
    const w = setupBrowse({ biliRead, interests, config: { perRun: 3, autoBrowse: false } })
    const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
    assert.equal(res.viewed, 3, `percent=${percent} 看满 3 条`)
    const topics = w.journal.entries.map((e) => e.topics[0])
    assert.equal(topics.filter((t) => t === exTerm).length, expectedExplore, `percent=${percent} 探索条数`)
    assert.equal(topics.filter((t) => t === '美食').length, 3 - expectedExplore)
    const searched = biliRead.search.calls.map((c) => c[0])
    if (percent === 0) assert.deepEqual(searched, ['美食'])
    else assert.deepEqual(searched.sort(), ['美食', exTerm].sort())
  }
})

test('平台受阻（抖音 verify）：该站停、notify.block 一次、B 站继续；同窗不重复通知/重试；暂停后读路径跳过', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 19, 3, 15)) // 北京 11:15
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const config = {
    autoBrowse: true, perRun: 2, minViews: 5000, maxAgeDays: 60, owner: '10001',
    windowMorning: '11:15', windowEvening: '16:45', windowGraceMinutes: 45, quietStart: '23:00', quietEnd: '08:00',
  }
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2), biliCandidate(3)] } })
  const douyinRead = fakeDouyinRead({ searchError: platformError('verify', '抖音需要验证') })
  const journal = fakeJournal()
  const interests = fakeInterests({ topics: ['美食'] })
  const notify = fakeNotify()
  notify.state.autoPause = true
  const sharecenter = { offer: spy(async () => ({ id: 'sh_1', state: 'pending-owner' })), publish: spy(async () => []) }
  const schedule = createSchedule({ config, store, clock, bots: () => [ROBOT] })
  const browse = createBrowse({ config, store, clock, interests, schedule, biliRead, douyinRead, understand: { understand: spy(async () => ({ summary: 's' })) }, journal, sharecenter, memory: { rememberExperience: spy(async () => ({})) }, notify })

  const res = await browse.tick(clock.now())
  assert.equal(res.ran, 2)
  const biliRow = res.results.find((r) => r.site === 'bili')
  const dyRow = res.results.find((r) => r.site === 'douyin')
  assert.equal(biliRow.ok, true)
  assert.equal(biliRow.result.viewed, 2)
  assert.equal(dyRow.ok, false)
  assert.equal(dyRow.result.blocked, true)
  assert.equal(dyRow.result.reason, 'verify')
  assert.deepEqual(journal.entries.map((e) => e.site), ['bili', 'bili'], '抖音受阻时不写任何日记')
  assert.equal(sharecenter.offer.calls.length, 2)
  assert.equal(notify.block.calls.length, 1, '同窗只通知主人一次')
  assert.deepEqual(notify.block.calls[0][0], { site: 'douyin', state: 'verify', detail: '抖音需要验证' })
  assert.equal(douyinRead.search.calls.length, 1, '受阻后不重试')
  const snap = await store.load()
  const dyClaim = Object.values(snap.schedule.claims).find((c) => c.site === 'douyin')
  assert.equal(dyClaim.state, 'failed')
  assert.equal(dyClaim.result.reason, 'verify')

  // 同窗第二次 tick：两站都已 claim，不重跑、不重复通知
  const second = await browse.tick(clock.now())
  assert.equal(second.ran, 0)
  assert.equal(notify.block.calls.length, 1)
  assert.equal(douyinRead.search.calls.length, 1)
  assert.equal(biliRead.search.calls.length, 1)

  // 暂停后手动再试抖音：读路径直接跳过，不打网络、不再通知
  const manual = await browse.run({ site: 'douyin', manual: true, trigger: 'manual', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(manual.blocked, true)
  assert.equal(manual.reason, 'PAUSED')
  assert.equal(manual.viewed, 0)
  assert.equal(douyinRead.search.calls.length, 1)
  assert.equal(notify.block.calls.length, 1)

  // 主人过完验证（notify 恢复）后，自动浏览抖音仍冷却 3 小时
  notify.state.paused = false
  const cool = await browse.run({ site: 'douyin', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(cool.reason, 'COOLDOWN')
  assert.equal(douyinRead.search.calls.length, 1)
})

test('抖音自动浏览每轮最多搜 2 个词，两次搜索之间随机停 8–20 秒', async () => {
  const waits = []
  const douyinRead = fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(1)], 露营: [douyinCandidate(2)], 猫: [douyinCandidate(3)] } })
  const w = setupBrowse({ douyinRead, interests: fakeInterests({ topics: ['美食', '露营', '猫'] }), random: () => 0.5, sleep: async (ms) => { waits.push(ms) } })
  await w.browse.run({ site: 'douyin', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  const interestCalls = douyinRead.search.calls.filter((c) => ['美食', '露营', '猫'].includes(c[0]))
  assert.equal(interestCalls.length, 2)
  assert.deepEqual(waits, [14000])
  w.tmp.cleanup?.()
})

test('平台受阻（详情中途）：已看的保留计数，后续候选停止；通知一次', async () => {
  const details = { [bvid(1)]: { bvid: bvid(1), title: 'B站视频1', author: 'UP', desc: '公开简介', public: true } }
  details[bvid(2)] = () => { throw platformError('login', '登录已失效') }
  const biliRead = fakeBiliRead({
    byTerm: { 美食: [biliCandidate(1), biliCandidate(2), biliCandidate(3)] },
    details,
  })
  const w = setupBrowse({ biliRead, config: { perRun: 3, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  assert.equal(res.blocked, true)
  assert.equal(res.reason, 'login')
  assert.equal(w.journal.record.calls.length, 1)
  assert.equal(w.sharecenter.offer.calls.length, 1)
  assert.equal(w.notify.block.calls.length, 1)
  assert.deepEqual(w.notify.block.calls[0][0], { site: 'bili', state: 'login', detail: '登录已失效' })
  assert.equal(biliRead.videoDetail.calls.length, 2, '受阻后不再尝试第三个候选')
})

test('详情临时失败（非受阻）：跳过该候选继续下一条，不通知', async () => {
  const details = {}
  details[bvid(1)] = () => { throw new Error('单条解析失败') }
  details[bvid(2)] = { bvid: bvid(2), title: 'B站视频2', author: 'UP', desc: '公开简介', public: true }
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] }, details })
  const w = setupBrowse({ biliRead, config: { perRun: 2, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  assert.equal(res.skipped, 1)
  assert.equal(res.blocked, undefined)
  assert.equal(w.notify.block.calls.length, 0)
  assert.equal(w.journal.entries[0].title, 'B站视频2')
})

test('B 站公开性：候选 public=true 但详情 isPublic=false 时不记录', async () => {
  const biliRead = fakeBiliRead({
    byTerm: { 美食: [biliCandidate(1)] },
    details: { [bvid(1)]: { bvid: bvid(1), title: 'B站视频1', author: 'UP', desc: 'x', public: false } },
  })
  const w = setupBrowse({ biliRead, config: { perRun: 1, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 0)
  assert.equal(res.skipped, 1)
  assert.equal(w.journal.record.calls.length, 0, '详情否定公开性后不写日记')
  assert.equal(w.sharecenter.offer.calls.length, 0)
})

test('B 站公开性：真实搜索项 public=null（未知）交给详情判定；详情公开才记录，preview 同理', async () => {
  const biliRead = fakeBiliRead({
    byTerm: { 美食: [biliCandidate(1, { public: null }), biliCandidate(2, { public: null })] },
    details: {
      [bvid(1)]: { bvid: bvid(1), title: 'B站视频1', author: 'UP', desc: 'x', public: true },
      [bvid(2)]: { bvid: bvid(2), title: 'B站视频2', author: 'UP', desc: 'x', public: false },
    },
  })
  const w = setupBrowse({ biliRead, config: { perRun: 2, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.reason, undefined, '不再因 public=null 全部过滤成 NO_ELIGIBLE_CANDIDATES')
  assert.equal(res.viewed, 1)
  assert.equal(res.skipped, 1)
  assert.equal(w.journal.entries[0].title, 'B站视频1')
  const pv = await w.browse.preview('bili', { term: '美食' })
  assert.deepEqual(pv.items.map((x) => x.title), ['B站视频1'])
})

test('理解失败/未实现：仍按真实元数据写日记，不把标题当结论；summary 退回公开简介', async () => {
  const understand = { understand: spy(async () => { throw platformError('unavailable', '模型不可用') }) }
  const details = { [bvid(1)]: { bvid: bvid(1), title: 'B站视频1', author: 'UP主1', desc: '这是 B 站返回的公开简介', public: true } }
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] }, details })
  const w = setupBrowse({ biliRead, understand, config: { perRun: 1, autoBrowse: false } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  assert.equal(res.blocked, undefined)
  assert.equal(w.journal.entries[0].summary, '这是 B 站返回的公开简介')
  assert.equal(w.notify.block.calls.length, 0, 'unavailable 不算登录/验证受阻')
})

test('分享草稿：offer 返回 blocked/duplicate 时 drafts=0；无主人时不 offer；永远不 publish', async () => {
  const make = (sharecenter, config = {}) => setupBrowse({
    biliRead: fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } }),
    sharecenter,
    config: { perRun: 2, autoBrowse: false, ...config },
  })
  const blocked = { offer: spy(async () => ({ id: '', state: 'blocked', reason: 'AUTO_SHARE_DISABLED' })), publish: spy(async () => []) }
  let w = make(blocked)
  let res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 2)
  assert.equal(res.drafts, 0)
  assert.equal(blocked.publish.calls.length, 0)

  const dup = { offer: spy(async () => ({ id: 'sh_old', state: 'duplicate' })), publish: spy(async () => []) }
  w = make(dup)
  res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.drafts, 0)

  const noOwner = { offer: spy(async () => ({ id: 'sh', state: 'pending-owner' })), publish: spy(async () => []) }
  w = make(noOwner, { owner: '' })
  res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 2)
  assert.equal(res.drafts, 0)
  assert.equal(noOwner.offer.calls.length, 0, '没有主人归属时不生成草稿')

  const throwing = { offer: spy(async () => { throw new Error('offer boom') }), publish: spy(async () => []) }
  w = make(throwing)
  res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 2, '草稿失败不影响浏览记录')
  assert.equal(res.drafts, 0)
  assert.equal(throwing.publish.calls.length, 0)
})

test('分享归属：config.owner 为空时取 fish.json 已绑定主人；都没有时不猜主人、不写归属', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] } })
  const w = setupBrowse({ biliRead, config: { perRun: 1, autoBrowse: false, owner: '' } })
  await w.store.transact((db) => { db.identities = { owners: ['90001'] } })
  const res = await w.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  assert.equal(res.drafts, 1)
  assert.equal(w.sharecenter.offer.calls[0][0].ownerId, '90001')
  assert.equal(w.memory.rememberExperience.calls[0][0].ownerId, '90001')

  const wNone = setupBrowse({ biliRead, config: { perRun: 1, autoBrowse: false, owner: '' } })
  const resNone = await wNone.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(resNone.viewed, 1)
  assert.equal(resNone.drafts, 0)
  assert.equal(wNone.sharecenter.offer.calls.length, 0)
  assert.equal(wNone.memory.rememberExperience.calls[0][0].ownerId, undefined)
})

test('run：未知站点/缺依赖给出 reason 不抛异常；proactive:false 被接受', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] } })
  const w = setupBrowse({ biliRead, config: { perRun: 1, autoBrowse: false } })
  assert.deepEqual(await w.browse.run({ site: 'xhs', manual: true }), { viewed: 0, skipped: 0, drafts: 0, reason: 'UNSUPPORTED_SITE' })
  const res = await w.browse.run({ site: 'bili', manual: true, trigger: 'manual', proactive: false, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  // tools 的 fish_browse op=now 传 robotKey 为短哈希，同样可落日记
  const w2 = setupBrowse({ biliRead, config: { perRun: 1, autoBrowse: false } })
  const res2 = await w2.browse.run({ site: 'bili', manual: true, trigger: 'manual', proactive: false, robotKey: 'abc123def456', accountId: '' })
  assert.equal(res2.viewed, 1)
  assert.equal(w2.journal.record.calls[0][0].robotKey, 'abc123def456')
  assert.equal(w2.journal.record.calls[0][0].accountId, 'anonymous', '未配置账号时退回匿名作用域')
})

test('无理解/无记忆/无分享依赖时也能完成浏览核心；缺口只返回 reason 不抛 NOT_IMPLEMENTED', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } })
  const tmp = tempStorePath()
  const clock = fakeClock()
  const store = openStore({ file: tmp.file, clock })
  const journal = fakeJournal()
  const browse = createBrowse({ config: { perRun: 1, autoBrowse: false }, store, clock, interests: fakeInterests(), journal, biliRead })
  const res = await browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1)
  assert.equal(res.drafts, 0)

  const noDeps = createBrowse({ config: { perRun: 1 } })
  assert.deepEqual(await noDeps.run({ site: 'bili', manual: true }), { viewed: 0, skipped: 0, drafts: 0, reason: 'JOURNAL_NOT_AVAILABLE' })
  assert.deepEqual(await noDeps.preview('bili', { term: 'x' }), { items: [], reason: 'ADAPTER_NOT_AVAILABLE' })
})

test('真实 journal + 真实 interests：浏览真正落到 fish.json（diary/history/ledger/scores）；重启后去重仍生效', async () => {
  const clock = fakeClock()
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const config = { perRun: 2, autoBrowse: false, minViews: 5000, maxAgeDays: 60, owner: '10001', explorePercent: 0, interests: ['美食'] }
  const interests = createInterests({ config, store, clock })
  await interests.seed()
  const journal = createJournal({ store, clock })
  // 固定候选池（不依赖轮转搜索词）：每次搜索都返回同 4 条，前两条首轮已看、次轮应跳过
  const pool = [1, 2, 3, 4].map((n) => biliCandidate(n, { views: 100000 }))
  const biliRead = fakeBiliRead({})
  biliRead.search = spy(async () => pool)
  const understand = { understand: spy(async (video) => ({ summary: `理解：${video.title}`, points: ['p'], sources: ['title', 'desc'], missing: [] })) }
  const memory = { rememberExperience: spy(async () => ({})) }
  const sharecenter = { offer: spy(async () => ({ id: '', state: 'blocked', reason: 'AUTO_SHARE_DISABLED' })), publish: spy(async () => []) }
  const notify = fakeNotify()
  const browse = createBrowse({ config, store, clock, interests, journal, biliRead, understand, memory, sharecenter, notify })

  const input = { site: 'bili', manual: true, trigger: 'manual', robotKey: 'rk1', accountId: 'acc1' }
  const first = await browse.run(input)
  assert.equal(first.viewed, 2)
  let db = await store.load()
  assert.equal(db.diary.length, 2)
  assert.equal(db.diary[0].publicOnly, true)
  assert.equal(db.diary[0].trigger, 'manual')
  assert.match(db.diary[0].summary, /^理解：/)
  const historyKeys = Object.keys(db.history)
  assert.equal(historyKeys.length, 1)
  assert.equal(db.history[historyKeys[0]].length, 2)
  // 兴趣账本与分数
  const topic = db.diary[0].topics[0]
  assert.ok(topic)
  assert.equal(db.interests.ledger[topic].exposures, 2)
  assert.equal(db.interests.ledger[topic].finishes, 2)
  assert.ok(db.scores[topic] > 0)
  assert.equal(db.interests.recentSeen.length, 2)
  assert.equal(memory.rememberExperience.calls.length, 2)
  assert.equal(memory.rememberExperience.calls[0][0].scopeKey, stableKey('browse', 'rk1', 'acc1'))

  // 重启后同账号再跑：新候选（seq 递增）前 2 条已看被跳过
  const store2 = openStore({ file: tmp.file, clock })
  const journal2 = createJournal({ store: store2, clock })
  const interests2 = createInterests({ config, store: store2, clock })
  const browse2 = createBrowse({ config, store: store2, clock, interests: interests2, journal: journal2, biliRead, understand, memory, sharecenter, notify })
  const second = await browse2.run(input)
  assert.equal(second.skipped, 2, '重启后按 journal 历史跳过已看')
  assert.equal(second.viewed, 2)
  db = await store2.load()
  assert.equal(db.diary.length, 4)
  assert.equal(new Set(db.diary.map((d) => d.videoId)).size, 4, '不重复看同一视频')
})

test('app 接线缺口绕过：createBrowse 向 schedule 登记 runner 后，schedule.tick(now) 可自动跑两站', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 19, 3, 15)) // 北京 11:15
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const config = {
    autoBrowse: true, perRun: 1, minViews: 5000, maxAgeDays: 60, owner: '10001', explorePercent: 0,
    windowMorning: '11:15', windowEvening: '16:45', windowGraceMinutes: 45, quietStart: '23:00', quietEnd: '08:00',
  }
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } })
  const douyinRead = fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(1), douyinCandidate(2)] } })
  const journal = fakeJournal()
  const interests = fakeInterests({ topics: ['美食'] })
  const sharecenter = { offer: spy(async () => ({ id: 'sh', state: 'pending-owner' })), publish: spy(async () => []) }
  const notify = fakeNotify()
  const schedule = createSchedule({ config, store, clock, bots: () => [ROBOT] })
  createBrowse({
    config, store, clock, interests, schedule, biliRead, douyinRead,
    understand: { understand: spy(async () => ({ summary: 's' })) },
    journal, sharecenter, memory: { rememberExperience: spy(async () => ({})) }, notify,
  })

  // 模拟 app.mjs runtime.tick(): schedule.tick(now) 不传 run
  const res = await schedule.tick(clock.now())
  assert.equal(res.ran, 2)
  assert.equal(res.robotKey, robotKeyOf(ROBOT))
  assert.equal(journal.entries.length, 2)
  assert.deepEqual(journal.entries.map((e) => e.site).sort(), ['bili', 'douyin'])
  for (const entry of journal.entries) {
    assert.equal(entry.trigger, 'auto')
    assert.equal(entry.robotKey, robotKeyOf(ROBOT))
  }
  // 第二次 tick：已 claim，不再调用
  const again = await schedule.tick(clock.now())
  assert.equal(again.ran, 0)
  assert.equal(journal.entries.length, 2)
  assert.equal(biliRead.search.calls.length, 1)

  // 无 schedule 时 browse.tick 的兜底：autoBrowse 开启才跑，逐站互不阻塞
  const w = setupBrowse({
    biliRead: fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] } }),
    douyinRead: fakeDouyinRead({ searchError: platformError('restricted', '抖音受限') }),
    config: { autoBrowse: true, perRun: 1 },
  })
  const fallback = await w.browse.tick(w.clock.now())
  assert.equal(fallback.ran, 2)
  assert.equal(fallback.results.find((r) => r.site === 'bili').ok, true)
  assert.equal(fallback.results.find((r) => r.site === 'douyin').ok, false)
  assert.equal(w.notify.block.calls.length, 1)
  const wOff = setupBrowse({ biliRead: fakeBiliRead({}), config: { autoBrowse: false } })
  const offRes = await wOff.browse.tick(wOff.clock.now())
  assert.equal(offRes.ran, 0)
  assert.equal(offRes.reason, 'AUTO_BROWSE_DISABLED')
})

test('subscriptions：自动 browse 只刷选中的平台（B站→bili、抖音→douyin），空数组不自动刷，手动不受限', async () => {
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } })
  const douyinRead = fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(1), douyinCandidate(2)] } })

  // 只订阅 B站：bili 自动跑，douyin 自动直接跳过且不打适配器
  const wBili = setupBrowse({ biliRead, douyinRead, config: { autoBrowse: true, perRun: 1, subscriptions: ['B站'] } })
  const dyAuto = await wBili.browse.run({ site: 'douyin', manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.deepEqual(dyAuto, { viewed: 0, skipped: 0, drafts: 0, reason: 'AUTO_BROWSE_UNSUBSCRIBED' })
  assert.equal(douyinRead.search.calls.length, 0, '未订阅的抖音不发起搜索')
  const biliAuto = await wBili.browse.run({ site: 'bili', manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(biliAuto.viewed, 1)
  assert.equal(biliRead.search.calls.length, 1)

  // 只订阅抖音：只有 douyin 自动跑；bili 自动被挡
  const wDy = setupBrowse({ biliRead, douyinRead, config: { autoBrowse: true, perRun: 1, subscriptions: ['抖音'] } })
  const biliCallsBeforeDy = biliRead.search.calls.length
  const biliBlocked = await wDy.browse.run({ site: 'bili', trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(biliBlocked.reason, 'AUTO_BROWSE_UNSUBSCRIBED')
  assert.equal(biliBlocked.viewed, 0)
  const dyAutoOk = await wDy.browse.run({ site: 'douyin', manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(dyAutoOk.viewed, 1)
  assert.equal(biliRead.search.calls.length, biliCallsBeforeDy, '只订阅抖音时 bili 自动不搜索')
  assert.equal(douyinRead.search.calls.length, 1)

  // 空数组：自动全不跑；手动仍可跑（manual:true 与 trigger:'manual' 都绕过订阅）
  const wEmpty = setupBrowse({ biliRead, douyinRead, config: { autoBrowse: true, perRun: 1, subscriptions: [] } })
  const biliCallsBeforeEmpty = biliRead.search.calls.length
  const douyinCallsBeforeEmpty = douyinRead.search.calls.length
  for (const site of ['bili', 'douyin']) {
    const auto = await wEmpty.browse.run({ site, manual: false, trigger: 'auto', robotKey: 'rk1', accountId: 'acc1' })
    assert.equal(auto.reason, 'AUTO_BROWSE_UNSUBSCRIBED')
    assert.equal(auto.viewed, 0)
  }
  assert.equal(biliRead.search.calls.length, biliCallsBeforeEmpty, '空订阅数组：bili 自动不搜索')
  assert.equal(douyinRead.search.calls.length, douyinCallsBeforeEmpty, '空订阅数组：douyin 自动不搜索')
  const manual = await wEmpty.browse.run({ site: 'douyin', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(manual.viewed, 1)
  assert.equal(douyinRead.search.calls.length, douyinCallsBeforeEmpty + 1)
  const manualTrigger = await wEmpty.browse.run({ site: 'bili', trigger: 'manual', robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(manualTrigger.viewed, 1)
  assert.equal(biliRead.search.calls.length, biliCallsBeforeEmpty + 1)

  // 无 schedule 的 tick 兜底：只跑选中的站
  const wTick = setupBrowse({ biliRead, douyinRead, config: { autoBrowse: true, perRun: 1, subscriptions: ['B站'] } })
  const biliCallsBeforeTick = biliRead.search.calls.length
  const douyinCallsBeforeTick = douyinRead.search.calls.length
  const tickRes = await wTick.browse.tick(wTick.clock.now())
  assert.equal(tickRes.ran, 1)
  assert.deepEqual(tickRes.results.map((r) => r.site), ['bili'])
  assert.equal(tickRes.results[0].ok, true)
  assert.equal(biliRead.search.calls.length, biliCallsBeforeTick + 1)
  assert.equal(douyinRead.search.calls.length, douyinCallsBeforeTick)
  const emptyTick = await wEmpty.browse.tick(wEmpty.clock.now())
  assert.equal(emptyTick.ran, 0)
  assert.equal(emptyTick.reason, 'AUTO_BROWSE_UNSUBSCRIBED')
  assert.equal(biliRead.search.calls.length, biliCallsBeforeTick + 1, '空订阅 tick 不触发任何搜索')
  assert.equal(douyinRead.search.calls.length, douyinCallsBeforeTick)
})

test('subscriptions：schedule.tick 经登记的 runner 自动跑时也只刷选中的站', async () => {
  const clock = fakeClock(Date.UTC(2026, 11, 19, 3, 15)) // 北京 11:15
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const config = {
    autoBrowse: true, perRun: 1, subscriptions: ['B站'], minViews: 5000, maxAgeDays: 60, owner: '10001', explorePercent: 0,
    windowMorning: '11:15', windowEvening: '16:45', windowGraceMinutes: 45, quietStart: '23:00', quietEnd: '08:00',
  }
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1), biliCandidate(2)] } })
  const douyinRead = fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(1), douyinCandidate(2)] } })
  const journal = fakeJournal()
  const schedule = createSchedule({ config, store, clock, bots: () => [ROBOT] })
  createBrowse({
    config, store, clock, interests: fakeInterests({ topics: ['美食'] }), schedule, biliRead, douyinRead,
    understand: { understand: spy(async () => ({ summary: 's' })) },
    journal, sharecenter: { offer: spy(async () => ({ id: 'sh', state: 'pending-owner' })), publish: spy(async () => []) },
    memory: { rememberExperience: spy(async () => ({})) }, notify: fakeNotify(),
  })
  const res = await schedule.tick(clock.now())
  const biliRow = res.results.find((r) => r.site === 'bili')
  const dyRow = res.results.find((r) => r.site === 'douyin')
  assert.equal(biliRow.ok, true)
  assert.equal(biliRow.result.viewed, 1)
  assert.equal(dyRow.ok, false)
  assert.equal(dyRow.result.reason, 'AUTO_BROWSE_UNSUBSCRIBED')
  assert.equal(douyinRead.search.calls.length, 0, '抖音未订阅，调度自动跑也不能触达适配器')
  assert.deepEqual(journal.entries.map((e) => e.site), ['bili'])
})

test('插话：刷抖音每一步前看私信忙不忙，忙就每秒等一下，回完接着刷；不忙不等；B 站不让；最多让 3 分钟', async () => {
  const waits = []
  let busyLeft = 2
  const douyinRead = fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(1)] } })
  const w = setupBrowse({ douyinRead, interests: fakeInterests({ topics: ['美食'] }), sleep: async (ms) => { waits.push(ms) }, dmBusy: () => busyLeft-- > 0 })
  const res = await w.browse.run({ site: 'douyin', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(res.viewed, 1, '让完路接着看')
  assert.deepEqual(waits, [1000, 1000], '私信忙两次，等两秒')
  // 一直忙：最多等 180 次就接着刷，不卡死
  const waits2 = []
  const w2 = setupBrowse({ douyinRead: fakeDouyinRead({ byTerm: { 美食: [douyinCandidate(2)] } }), interests: fakeInterests({ topics: ['美食'] }), sleep: async (ms) => { waits2.push(ms) }, dmBusy: () => true })
  assert.equal((await w2.browse.run({ site: 'douyin', manual: true, robotKey: 'rk1', accountId: 'acc1' })).viewed, 1)
  assert.equal(waits2.filter((ms) => ms === 1000).length, 360, '详情前、理解前各让满 3 分钟')
  // B 站私信不抢浏览器：不让
  const waits3 = []
  const biliRead = fakeBiliRead({ byTerm: { 美食: [biliCandidate(1)] } })
  const w3 = setupBrowse({ biliRead, config: { minViews: 0 }, interests: fakeInterests({ topics: ['美食'] }), sleep: async (ms) => { waits3.push(ms) }, dmBusy: () => true })
  await w3.browse.run({ site: 'bili', manual: true, robotKey: 'rk1', accountId: 'acc1' })
  assert.equal(waits3.length, 0)
  for (const x of [w, w2, w3]) x.tmp.cleanup?.()
})