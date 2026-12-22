/**
 * journal（W10 / D01）：冲浪日记与浏览历史离线验收。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createJournal } from '../lib/journal/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { memoryStore, freshDb } from './fixtures/share/fakes.mjs'

const BV1 = 'BV1xx411c7mD'
const BV2 = 'BV1Ab411c7xY'
const DY1 = 'https://www.douyin.com/video/7412345678901234567'

function baseEntry(overrides = {}) {
  return {
    robotKey: 'qq:10000',
    accountId: 'uid-1001',
    site: 'bili',
    url: `https://www.bilibili.com/video/${BV1}`,
    title: '深海奇遇记',
    author: '海风观察',
    summary: '潜入深海看鲸落',
    topics: ['深海', '鲸落', '深海'],
    trigger: 'auto',
    ...overrides,
  }
}

function setup(start) {
  const clock = fakeClock(start)
  const store = memoryStore(freshDb())
  const journal = createJournal({ store, clock })
  return { clock, store, journal }
}

test('journal：真实观看 record 后可查，带来源标题链接/触发方式/时间', async () => {
  const { journal, clock } = setup()
  const t0 = clock.now()
  const entry = await journal.record(baseEntry())
  assert.match(entry.id, /^jd_/)
  assert.equal(entry.site, 'bili')
  assert.equal(entry.videoId, BV1)
  assert.equal(entry.url, `https://www.bilibili.com/video/${BV1}`)
  assert.equal(entry.title, '深海奇遇记')
  assert.equal(entry.author, '海风观察')
  assert.equal(entry.trigger, 'auto')
  assert.equal(entry.at, t0)
  assert.equal(entry.publicOnly, false, '未给严格公开证据时 publicOnly 为 false')
  assert.deepEqual(entry.topics, ['深海', '鲸落'])

  const list = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.equal(list.length, 1)
  assert.equal(list[0].id, entry.id)
  const got = await journal.get(entry.id)
  assert.equal(got.id, entry.id)
  assert.equal(await journal.get('jd_missing'), null)
})

test('journal：list 按 robotKey+accountId 隔离，换号/换机器人不可见', async () => {
  const { journal } = setup()
  const a = await journal.record(baseEntry())
  const otherRobotSameAccount = await journal.record(baseEntry({ robotKey: 'qq:20000' }))
  const b = await journal.record(baseEntry({ accountId: 'uid-2002', url: `https://www.bilibili.com/video/${BV2}`, title: '山间晨雾' }))
  const dy = await journal.record(baseEntry({ site: 'douyin', url: DY1, title: '深夜食堂复刻', author: '阿宽', trigger: 'dm' }))

  const mine = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.deepEqual(mine.map((e) => e.id).sort(), [a.id, dy.id].sort(), '只看到本机器人+本账号的记录')
  const other = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-2002' })
  assert.deepEqual(other.map((e) => e.id), [b.id])
  const otherRobot = await journal.list({ robotKey: 'qq:20000', accountId: 'uid-1001' })
  assert.deepEqual(otherRobot.map((e) => e.id), [otherRobotSameAccount.id], '同账号不同 robotKey 也只看到自己的')
  assert.notEqual(otherRobotSameAccount.id, a.id)

  // 未指定 robotKey 时，按 accountId 列出（调用方明确只要该账号时使用）
  const allRobots = await journal.list({ accountId: 'uid-1001' })
  assert.equal(allRobots.length, 3)
  assert.ok(allRobots.every((e) => e.accountId === 'uid-1001'))

  // site / since / limit 过滤
  const dyList = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001', site: 'douyin' })
  assert.equal(dyList.length, 1)
  assert.equal(dyList[0].site, 'douyin')
  assert.equal(dyList[0].trigger, 'dm')
  assert.equal((await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001', since: Date.now() + 1 })).length, 0)
  assert.equal((await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001', limit: 1 })).length, 1)
  assert.equal((await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001', limit: 0 })).length, 0)
})

test('journal：试读绝不进历史（preview 入口不存在；带 preview 标记的 record 被拒且不落盘）', async () => {
  const { journal, store } = setup()
  assert.equal(Object.hasOwn(journal, 'preview'), false, 'journal 不提供 preview 写入入口')
  const before = JSON.stringify(store.raw.diary)
  await assert.rejects(() => journal.record(baseEntry({ preview: true })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ trigger: 'preview' })), { code: 'INVALID_INPUT' })
  assert.equal(JSON.stringify(store.raw.diary), before)
  assert.deepEqual(await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' }), [])
  assert.deepEqual(store.raw.history, {})
})

test('journal：同一视频重复观看合并（跟踪参数/分P由链接决定），不重复占条目', async () => {
  const { journal, clock, store } = setup()
  const first = await journal.record(baseEntry({ trigger: 'auto' }))
  clock.advance(60_000)
  const again = await journal.record(baseEntry({
    url: `https://www.bilibili.com/video/${BV1}/?spm_id_from=333.1007&vd_source=abc`,
    trigger: 'manual',
    title: '深海奇遇记（重制）',
    publicOnly: true,
  }))
  assert.equal(again.id, first.id, '同一 BV 保留同一个条目 id')
  assert.equal(again.trigger, 'manual')
  assert.equal(again.title, '深海奇遇记（重制）')
  assert.equal(again.publicOnly, true, '严格正向公开证据由调用方显式给出')
  assert.equal(again.at, clock.now())
  assert.equal((await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })).length, 1)

  // 分 P 是不同条目
  const p2 = await journal.record(baseEntry({ url: `https://www.bilibili.com/video/${BV1}?p=2`, title: '第二集' }))
  assert.notEqual(p2.id, first.id)
  assert.equal(p2.videoId, BV1)
  assert.equal(p2.url, `https://www.bilibili.com/video/${BV1}?p=2`)
  assert.equal((await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })).length, 2)

  // 历史桶同步：bucket 内每条只出现一次
  const bucket = store.raw.history[first.scopeKey]
  assert.equal(bucket.length, 2)
  assert.equal(new Set(bucket.map((e) => e.id)).size, 2)
})

test('journal：抖音链接规范化与隔离；不同账号/站点的相同标题不合并', async () => {
  const { journal } = setup()
  const dy = await journal.record(baseEntry({ site: 'douyin', url: DY1 + '?previous_page=app_code_link', title: '深夜食堂复刻', author: '阿宽', trigger: 'manual' }))
  assert.equal(dy.videoId, '7412345678901234567')
  assert.equal(dy.url, 'https://www.douyin.com/video/7412345678901234567')
  const dy2 = await journal.record(baseEntry({ site: 'douyin', url: 'https://www.douyin.com/video/7412345678901234567', title: '深夜食堂复刻' }))
  assert.equal(dy2.id, dy.id)

  const another = await journal.record(baseEntry({ site: 'douyin', url: 'https://www.douyin.com/video/7412345678901234999', title: '深夜食堂复刻' }))
  assert.notEqual(another.id, dy.id)
})

test('journal：markInvalid 后仍可读并标 invalid；未知 id 抛 NOT_FOUND', async () => {
  const { journal, clock } = setup()
  const entry = await journal.record(baseEntry())
  clock.advance(5_000)
  await journal.markInvalid(entry.id, '视频已被删除')
  const got = await journal.get(entry.id)
  assert.equal(got.invalid, true)
  assert.equal(got.invalidReason, '视频已被删除')
  assert.equal(got.invalidAt, clock.now())
  const list = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.equal(list.length, 1)
  assert.equal(list[0].invalid, true, 'invalid 条目不删除，仍可读')
  await assert.rejects(() => journal.markInvalid('jd_missing', 'x'), { code: 'NOT_FOUND' })
  // 再次真实观看后可恢复为有效
  await journal.record(baseEntry())
  assert.equal((await journal.get(entry.id)).invalid, false)
})

test('N1 入盘脱敏：author/topics/invalidReason 里的凭据、手机号、本地路径都掩码', async () => {
  const { journal } = setup()
  const entry = await journal.record(baseEntry({
    author: 'SESSDATA=abc123 作者 13800138000',
    topics: ['token=' + 'a'.repeat(32), '正常话题'],
  }))
  assert.equal(entry.author.includes('abc123'), false)
  assert.equal(entry.author.includes('13800138000'), false)
  assert.ok(entry.author.includes('作者'))
  assert.ok(entry.topics.includes('正常话题'))
  assert.equal(entry.topics.join(' ').includes('a'.repeat(32)), false)
  await journal.markInvalid(entry.id, 'SESSDATA=abc123 C:\\secret\\x 13800138000')
  const got = await journal.get(entry.id)
  assert.equal(got.invalidReason.includes('abc123'), false)
  assert.equal(got.invalidReason.includes('13800138000'), false)
  assert.equal(got.invalidReason.includes('C:\\secret'), false)
})

test('journal：参数校验（缺 robotKey/accountId、坏站点、坏链接、坏触发方式、坏时间）', async () => {
  const { journal } = setup()
  await assert.rejects(() => journal.record(baseEntry({ robotKey: '' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ accountId: '' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ site: 'xiaohongshu' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ url: 'ftp://www.bilibili.com/video/BV1xx411c7mD' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ url: 'https://example.com/video/1' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ trigger: 'push' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(baseEntry({ at: 'yesterday' })), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.record(null), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.list({}), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.list({ accountId: 'u', site: 'weibo' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.list({ accountId: 'u', limit: 'many' }), { code: 'INVALID_INPUT' })
  await assert.rejects(() => journal.markInvalid('', 'x'), { code: 'INVALID_INPUT' })
})

test('journal：字段清洗（控制字符剥离、超长截断、敏感字段不入库）', async () => {
  const { journal, store } = setup()
  const entry = await journal.record(baseEntry({
    title: '标\u0000题\u202e' + '长'.repeat(300),
    author: '作者'.repeat(100),
    summary: '摘要'.repeat(800),
    topics: Array.from({ length: 30 }, (_, i) => 't' + i),
    cookie: 'SESSDATA=abc; bili_jct=def',
    token: 'secret-token',
    raw: { privateMessage: '私信原文' },
  }))
  assert.equal(entry.title.includes('\u0000'), false)
  assert.equal(entry.title.length, 200)
  assert.equal(entry.author.length, 100)
  assert.equal(entry.summary.length, 1000)
  assert.equal(entry.topics.length, 12)
  const dumped = JSON.stringify(store.raw)
  assert.equal(dumped.includes('SESSDATA'), false)
  assert.equal(dumped.includes('secret-token'), false)
  assert.equal(dumped.includes('私信原文'), false)
})

test('journal：重启（新实例）后仍可读；返回副本不可被外部篡改', async () => {
  const clock = fakeClock()
  const store = memoryStore(freshDb())
  const journal = createJournal({ store, clock })
  const entry = await journal.record(baseEntry())
  const reopened = createJournal({ store, clock })
  const list = await reopened.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.equal(list[0].id, entry.id)
  list[0].title = '被篡改'
  list[0].topics.push('x')
  const got = await reopened.get(entry.id)
  assert.equal(got.title, '深海奇遇记')
  assert.deepEqual(got.topics, ['深海', '鲸落'])
  got.summary = '篡改'
  assert.equal((await reopened.get(entry.id)).summary, '潜入深海看鲸落')
})

test('journal：v0.1 旧 diary 行保留不删；列表只返回新形状条目', async () => {
  const db = freshDb()
  db.diary.push({ day: '2026-12-18', site: 'bili', account: 'uid-1001', topic: '旧日记', url: 'https://www.bilibili.com/video/BV1old411c7mA', summary: '旧摘要', status: 'recorded' })
  const clock = fakeClock()
  const store = memoryStore(db)
  const journal = createJournal({ store, clock })
  const entry = await journal.record(baseEntry())
  const list = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.deepEqual(list.map((e) => e.id), [entry.id])
  assert.equal(store.raw.diary.length, 2, '旧行原样保留给 W15 迁移')
  assert.equal(store.raw.diary[0].topic, '旧日记')
})

test('journal：单作用域历史最多 200 条，超出淘汰最旧', async () => {
  const clock = fakeClock()
  const store = memoryStore(freshDb())
  const j = createJournal({ store, clock })
  let firstId = ''
  for (let i = 0; i < 205; i++) {
    clock.advance(1000)
    const bv = 'BV' + String(i).padStart(10, '0')
    const row = await j.record(baseEntry({ url: `https://www.bilibili.com/video/${bv}`, title: `第${i}条` }))
    if (i === 0) firstId = row.id
  }
  const all = await j.list({ robotKey: 'qq:10000', accountId: 'uid-1001', limit: 200 })
  assert.equal(all.length, 200)
  assert.equal(all.some((e) => e.id === firstId), false, '最旧的 5 条被淘汰')
  assert.equal(all[0].title, '第204条')
  assert.equal(all[199].title, '第5条')
  const buckets = Object.values(store.raw.history)
  assert.equal(buckets.length, 1)
  assert.equal(buckets[0].length, 200)
})

test('journal：title/summary/url 入盘与读回统一脱敏；vd_source=32hex 与普通链接保留', async () => {
  const { journal, store } = setup()
  const dirty = 'token=abc123 SESSDATA=xyz789 Authorization: Bearer auth999 手机 13800138000 QQ 10001 路径 C:\\Users\\Alice\\secret\\x.json'
  const masked = 'token=*** SESSDATA=*** Authorization: *** 手机 *** QQ *** 路径 ***'
  const short = 'https://b23.tv/Xy9?vd_source=0123456789abcdef0123456789abcdef&token=url999'
  const row = await journal.record(baseEntry({ url: short, title: dirty, summary: dirty }))
  assert.equal(row.title, masked)
  assert.equal(row.summary, masked)
  assert.equal(row.url, 'https://b23.tv/Xy9?vd_source=0123456789abcdef0123456789abcdef&token=***', '普通追踪参数保留，凭据参数被掩')
  const secrets = ['abc123', 'xyz789', 'auth999', '13800138000', 'Alice', 'x.json', 'QQ 10001', 'url999']
  const state = JSON.stringify(store.raw)
  for (const secret of secrets) assert.equal(state.includes(secret), false, 'state 不应残留：' + secret)
  const got = await journal.get(row.id)
  assert.equal(got.title, masked)
  assert.equal(got.summary, masked)
  assert.equal(got.url, row.url)
  const listed = await journal.list({ robotKey: 'qq:10000', accountId: 'uid-1001' })
  assert.equal(listed[0].title, masked)
  assert.equal(listed[0].summary, masked)

  // 规范 B 站链接里的 BV 号与普通中文保持原样
  const clean = await journal.record(baseEntry({ url: `https://www.bilibili.com/video/${BV2}`, title: '山间晨雾 2026', summary: '订单号 123456789 和数量 10086' }))
  assert.equal(clean.url, `https://www.bilibili.com/video/${BV2}`)
  assert.equal(clean.title, '山间晨雾 2026')
  assert.equal(clean.summary, '订单号 123456789 和数量 10086')
})

test('stripPromo：日记摘要里的站外推广句被丢掉，正文和 B 站/抖音链接保留', async () => {
  const { stripPromo } = await import('../lib/journal/index.mjs')
  assert.equal(stripPromo('UP 主在山里做了一锅饭。想要更多 AI 工具请访问 go.toter.me 了解。'), 'UP 主在山里做了一锅饭。')
  assert.equal(stripPromo('讲了做饭。\n关注公众号领资料！'), '讲了做饭。')
  assert.equal(stripPromo('原视频 https://www.bilibili.com/video/BV1xx411c7mD 很好看。'), '原视频 https://www.bilibili.com/video/BV1xx411c7mD 很好看。')
  assert.equal(stripPromo('一只猫在睡觉'), '一只猫在睡觉')
})