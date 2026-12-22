/**
 * W8 · 兴趣与话题成长（B05）离线验收。
 * 全部用临时 fish.json + fakeClock；不联网、不读写真实数据。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import {
  createInterests,
  BASE_INTERESTS,
  DISLIKE_THRESHOLD,
  LEARN_THRESHOLD,
  SCORE_HALF_LIFE_MS,
  TEMPORARY_TTL_MS,
  decayScore,
} from '../lib/interests/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'

const DAY = 24 * 60 * 60 * 1000

function setup(config = {}) {
  const clock = fakeClock()
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const interests = createInterests({ config, store, clock })
  return { clock, tmp, store, interests }
}

test('base：13 个公开基础兴趣常量，seed 幂等并跨重启保留', async () => {
  assert.equal(BASE_INTERESTS.length, 13)
  assert.equal(new Set(BASE_INTERESTS).size, 13)
  for (const word of BASE_INTERESTS) assert.equal(typeof word, 'string')

  const { clock, tmp, interests } = setup()
  const seeded = await interests.seed()
  assert.deepEqual(seeded, [...BASE_INTERESTS])
  assert.deepEqual(await interests.seed(), seeded, 'seed 幂等，不重复不覆盖')

  // 重启：同一 fish.json 重新打开
  const store2 = openStore({ file: tmp.file, clock })
  const interests2 = createInterests({ config: {}, store: store2, clock })
  const cur = await interests2.current()
  assert.deepEqual(cur.topics, [...BASE_INTERESTS])
  assert.deepEqual(cur.temporary, [])
  assert.equal(cur.explore, 20)
  assert.deepEqual(cur.explorePool, [...BASE_INTERESTS], '没有关注话题时，13 个基础话题都是探索池')
})

test('四类来源合并：临时优先，人格/主人/13 基础全部并入；探索池排除已关注话题', async () => {
  const { clock, interests } = setup({
    interests: ['美食'],
    personaInterests: { 小绘: ['独立游戏'] },
    explorePercent: 35,
  })
  await interests.seed()
  const t0 = clock.now()
  await interests.setTemporary(['露营'], { at: t0, ttlMs: 60 * 60 * 1000 })
  const cur = await interests.current({ personaId: '小绘' })
  assert.equal(cur.topics[0], '露营', '临时话题优先')
  for (const topic of ['独立游戏', '美食', ...BASE_INTERESTS]) {
    assert.ok(cur.topics.includes(topic), `话题应包含 ${topic}`)
  }
  assert.equal(new Set(cur.topics).size, cur.topics.length, '合并去重')
  assert.deepEqual(cur.temporary, ['露营'])
  assert.equal(cur.explore, 35)
  assert.deepEqual(cur.sources.self, ['独立游戏'])
  assert.deepEqual(cur.sources.owner, ['美食'])
  assert.ok(!cur.explorePool.includes('独立游戏'))
  assert.ok(!cur.explorePool.includes('美食'))
  assert.ok(!cur.explorePool.includes('露营'))
  assert.ok(cur.explorePool.every((t) => BASE_INTERESTS.includes(t)))

  const other = await interests.current({ personaId: '别的人格' })
  assert.deepEqual(other.sources.self, [], '人格专属兴趣不串人格')
  assert.ok(!other.topics.includes('独立游戏'))
})

test('临时话题：默认 24 小时 TTL，到期后 current 不再返回且从存储清掉', async () => {
  const { clock, store, interests } = setup()
  await interests.setTemporary(['露营', ' 露营 ', '夜跑'])
  assert.equal(TEMPORARY_TTL_MS, DAY)
  clock.advance(TEMPORARY_TTL_MS - 60 * 1000)
  let cur = await interests.current()
  assert.deepEqual(cur.temporary, ['露营', '夜跑'])
  assert.ok(cur.topics.includes('夜跑'))

  clock.advance(2 * 60 * 1000)
  cur = await interests.current()
  assert.deepEqual(cur.temporary, [])
  assert.ok(!cur.topics.includes('夜跑'))
  const db = await store.load()
  assert.deepEqual(db.interests.temporary, [], '过期临时话题已清理')

  // 自定义 TTL 与清空
  const t = clock.now()
  await interests.setTemporary(['三天话题'], { at: t, ttlMs: 3 * DAY })
  clock.advance(2 * DAY)
  assert.deepEqual((await interests.current()).temporary, ['三天话题'])
  clock.advance(2 * DAY)
  assert.deepEqual((await interests.current()).temporary, [])
  assert.deepEqual(await interests.setTemporary([]), [])
})

test('曝光/点击/完成账本：单次曝光或点击不足以永久改标签，完成+喜欢才学得', async () => {
  const { clock, store, interests } = setup()
  await interests.recordExposure({ topic: '独立游戏', site: 'bili', url: 'https://www.bilibili.com/video/BV1W8XX00001' })
  let scores = await interests.scores()
  assert.ok(scores['独立游戏'] > 0 && scores['独立游戏'] < 0.1, '曝光只加极小正向')
  let cur = await interests.current()
  assert.ok(!cur.topics.includes('独立游戏'), '一次曝光不改标签')
  assert.ok(!cur.sources.learned.includes('独立游戏'))

  await interests.recordFeedback({ topic: '独立游戏', signal: 'click' })
  scores = await interests.scores()
  assert.ok(Math.abs(scores['独立游戏'] - 0.32) < 1e-6, '曝光 0.02 + 点击 0.3')
  assert.ok(scores['独立游戏'] < LEARN_THRESHOLD)
  cur = await interests.current()
  assert.ok(!cur.topics.includes('独立游戏'), '一次点击不足以永久改标签')

  await interests.recordFeedback({ topic: '独立游戏', signal: 'finish' })
  scores = await interests.scores()
  assert.ok(Math.abs(scores['独立游戏'] - 1.32) < 1e-6)
  cur = await interests.current()
  assert.ok(cur.topics.includes('独立游戏'))
  assert.ok(cur.sources.learned.includes('独立游戏'))
  assert.ok(cur.explorePool.every((t) => t !== '独立游戏'))

  const db = await store.load()
  assert.equal(db.interests.ledger['独立游戏'].exposures, 1)
  assert.equal(db.interests.ledger['独立游戏'].clicks, 1)
  assert.equal(db.interests.ledger['独立游戏'].finishes, 1)
  assert.equal(db.interests.recentSeen.length, 1)
  assert.equal(db.interests.recentSeen[0].topic, '独立游戏')
  assert.equal(db.interests.recentSeen[0].url, 'https://www.bilibili.com/video/BV1W8XX00001')

  await interests.recordFeedback({ topic: '独立游戏', signal: 'like' })
  cur = await interests.current()
  assert.ok(cur.recentLiked.some((row) => row.topic === '独立游戏'), '最近喜欢')
  assert.ok((Number(clock.now()) - cur.recentLiked[0].at) === 0)
})

test('时间衰减：7 天半衰期，分数与学习标签随假时钟衰减；再次反馈按衰减后的分累加', async () => {
  assert.equal(SCORE_HALF_LIFE_MS, 7 * DAY)
  assert.equal(decayScore(1, 7 * DAY), 0.5)
  assert.equal(decayScore(-2, 7 * DAY), -1)
  const { clock, interests } = setup()
  await interests.recordFeedback({ topic: '冷知识', signal: 'finish' })
  assert.ok((await interests.current()).sources.learned.includes('冷知识'))
  clock.advance(7 * DAY)
  let scores = await interests.scores()
  assert.ok(Math.abs(scores['冷知识'] - 0.5) < 1e-3)
  clock.advance(7 * DAY)
  scores = await interests.scores()
  assert.ok(Math.abs(scores['冷知识'] - 0.25) < 1e-3)
  const cur = await interests.current()
  assert.ok(!cur.topics.includes('冷知识'), '衰减到阈值以下不再是学习话题')
  assert.ok(!cur.sources.learned.includes('冷知识'))

  await interests.recordFeedback({ topic: '冷知识', signal: 'like' })
  scores = await interests.scores()
  assert.ok(Math.abs(scores['冷知识'] - 2.25) < 1e-3, '旧分先衰减再加 2.0')
})

test('跳过/不感兴趣：skip 与 dislike 记负分；非法反馈类型拒绝', async () => {
  const { interests } = setup()
  for (let i = 0; i < 4; i++) await interests.recordFeedback({ topic: '标题党', signal: 'skip' })
  let scores = await interests.scores()
  assert.ok(scores['标题党'] <= DISLIKE_THRESHOLD, '多次跳过进入不感兴趣阈值')
  await interests.recordFeedback({ topic: '广告', signal: 'dislike' })
  scores = await interests.scores()
  assert.equal(scores['广告'], -2)
  await assert.rejects(
    () => interests.recordFeedback({ topic: '广告', signal: 'not-a-signal' }),
    (error) => error.code === 'INVALID_INPUT',
  )
  await assert.rejects(() => interests.recordExposure({ topic: '  ' }), (error) => error.code === 'INVALID_INPUT')
})

test('隐私边界：只把话题/信号/公开链接写进 interests 与 scores，不存聊天原文等附加字段', async () => {
  const { store, interests } = setup()
  await interests.recordExposure({
    topic: '美食',
    site: 'bili',
    url: 'https://www.bilibili.com/video/BV1W8XX00001',
    text: '私密聊天原文-不应出现',
    message: 'secret-message',
  })
  await interests.recordFeedback({ topic: '美食', signal: 'like', note: '私密聊天原文-不应出现', raw: 'secret' })
  const raw = JSON.stringify(await store.load())
  assert.ok(!raw.includes('私密聊天原文'))
  assert.ok(!raw.includes('secret-message'))
  assert.ok(!/cookie|token/i.test(JSON.stringify((await store.load()).interests)))
})

test('explorePercent 夹取到 0–100，非法配置回退 20；分数与学习记录跨重启读回', async () => {
  for (const [value, expected] of [[-5, 0], [0, 0], [20, 20], [100, 100], [250, 100], ['abc', 20]]) {
    const { interests } = setup({ explorePercent: value })
    assert.equal((await interests.current()).explore, expected, `explorePercent=${String(value)}`)
  }
  const clock = fakeClock()
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const a = createInterests({ config: {}, store, clock })
  await a.seed()
  await a.recordFeedback({ topic: '独立游戏', signal: 'like' })
  const store2 = openStore({ file: tmp.file, clock })
  const b = createInterests({ config: {}, store: store2, clock })
  const cur = await b.current()
  assert.ok(cur.topics.includes('独立游戏'))
  assert.ok(cur.sources.learned.includes('独立游戏'))
  assert.equal((await b.scores())['独立游戏'], 2)
})

test('写操作在 store 缺失时给出 NOT_CONFIGURED，而不是崩在 undefined 上', async () => {
  const interests = createInterests({ config: {} })
  await assert.rejects(() => interests.seed(), (error) => error.code === 'NOT_CONFIGURED')
})
