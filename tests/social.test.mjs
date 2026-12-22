/**
 * W11 · 社交关系与互动账本（C19）离线验收。
 * 临时 fish.json + 假时钟 + 假总线；不联网、不读写真实数据目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { createSocial, sanitizePreview } from '../lib/social/index.mjs'
import { createBus } from '../lib/core/bus.mjs'
import { openStore, emptyFishV2 } from '../lib/store/index.mjs'
import { fakeClock, tempDir } from './helpers/fakes.mjs'

const OWNER = 'owner-10001'
const OTHER = 'owner-20002'
const BVID = 'BV1GJ411x7h7'
const BVID2 = 'BV1xx4114111'

async function openTemp(clock = fakeClock()) {
  const dir = tempDir('fish-w11-social-')
  const file = join(dir, 'fish.json')
  const store = openStore({ file, clock })
  await store.load()
  return { store, clock, file }
}

const waitTick = () => new Promise((resolve) => setTimeout(resolve, 20))

function ev(over = {}) {
  return { ownerId: OWNER, site: 'bili', kind: 'follow', targetId: '999000111', targetName: '小鲸鱼', receiptId: 'r-1', at: 1000, ...over }
}

test('空 store / 无 deps：方法齐全、不抛错；查询为空、摘要温和、同步为 0', async () => {
  const s = createSocial({})
  for (const name of ['record', 'query', 'relation', 'syncFollowings', 'summary', 'prefer', 'disliked', 'recordFromJob', 'attach']) {
    assert.equal(typeof s[name], 'function', name)
  }
  const r = await s.record(ev())
  assert.equal(r.recorded, false)
  assert.deepEqual(await s.query({ ownerId: OWNER }), [])
  assert.equal(await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'x' }), null)
  assert.deepEqual(await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [] }), { ok: false, added: 0, removed: 0, following: 0, addedIds: [], removedIds: [] })
  assert.equal(await s.summary({ ownerId: OWNER }), '还没有社交互动的记录呢。')
  // fish.json 的 social 命名空间仍是默认形状（空对象），构造不写盘
  const { store, clock, file } = await openTemp()
  assert.deepEqual((await store.load()).social, emptyFishV2(clock).social)
  assert.deepEqual(Object.keys((await store.load()).social).sort(), ['favorites', 'follows', 'likes', 'relations'])
  void file
})

test('record follow：入账并更新 query / relation；落盘可被新实例读回（持久化）', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const r = await s.record(ev({ at: clock.now(), requesterOrigin: { platform: 'qq', label: '小明', chatId: 'g1', userId: '333' } }))
  assert.equal(r.recorded, true)

  const rows = await s.query({ ownerId: OWNER, site: 'bili' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].kind, 'follow')
  assert.equal(rows[0].targetId, '999000111')
  assert.equal(rows[0].targetName, '小鲸鱼')
  assert.equal(rows[0].receiptId, 'r-1')
  assert.equal(rows[0].at, clock.now())
  // origin 只留安全别名，不存聊天的 ID
  assert.deepEqual(rows[0].requestedBy, { platform: 'qq', label: '小明' })
  assert.equal(JSON.stringify(rows).includes('333'), false)
  assert.equal(JSON.stringify(rows).includes('g1'), false)

  const rel = await s.relation({ ownerId: OWNER, site: 'bili', targetId: '999000111' })
  assert.equal(rel.following, true)
  assert.equal(rel.liked, false)
  assert.equal(rel.favorited, false)
  assert.equal(rel.targetName, '小鲸鱼')
  assert.equal(rel.lastActionAt, clock.now())

  // 新实例（模拟重启）从 fish.json 读回
  const s2 = createSocial({ store, clock })
  const rows2 = await s2.query({ ownerId: OWNER, site: 'bili' })
  assert.equal(rows2.length, 1)
  assert.equal((await s2.relation({ ownerId: OWNER, site: 'bili', targetId: '999000111' })).following, true)
  // 未记录过的目标 → null（不编造 false）
  assert.equal(await s2.relation({ ownerId: OWNER, site: 'bili', targetId: '其他' }), null)
})

test('record like/favorite/comment/replyComment/coin/danmaku：各记各的、relation 标志与收藏夹/投币数正确', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  await s.record(ev({ kind: 'like', targetId: BVID, targetName: '视频甲', receiptId: 'like-1', at: 1100 }))
  await s.record(ev({ kind: 'favorite', targetId: BVID, targetName: '视频甲', folderId: '12345', receiptId: 'fav-1', at: 1200 }))
  await s.record(ev({ kind: 'comment', targetId: BVID, targetName: '视频甲', receiptId: '2631645000000000001', contentPreview: '讲得真好', at: 1300 }))
  await s.record(ev({ kind: 'replyComment', targetId: BVID2, targetName: '视频乙', receiptId: '2631645000000000002', contentPreview: '谢谢分享', at: 1400 }))
  await s.record(ev({ kind: 'coin', targetId: BVID, targetName: '视频甲', coins: 2, receiptId: 'bili:coin:x:2:ok', at: 1500 }))
  await s.record(ev({ kind: 'danmaku', targetId: BVID, targetName: '视频甲', receiptId: '778899001122', contentPreview: '好看！', at: 1600 }))

  const rel = await s.relation({ ownerId: OWNER, site: 'bili', targetId: BVID })
  assert.equal(rel.liked, true)
  assert.equal(rel.favorited, true)
  assert.equal(rel.folderId, '12345')
  assert.equal(rel.commented, true)
  assert.equal(rel.replied, false)
  assert.equal(rel.coined, true)
  assert.equal(rel.coins, 2)
  assert.equal(rel.danmaku, 1)
  assert.equal(rel.following, false)
  const rel2 = await s.relation({ ownerId: OWNER, site: 'bili', targetId: BVID2 })
  assert.equal(rel2.replied, true)
  assert.equal(rel2.liked, false)

  const all = await s.query({ ownerId: OWNER, site: 'bili' })
  assert.deepEqual(all.map((e) => e.kind), ['danmaku', 'coin', 'replyComment', 'comment', 'favorite', 'like'])
  const comments = await s.query({ ownerId: OWNER, kind: 'comment' })
  assert.equal(comments.length, 1)
  assert.equal(comments[0].contentPreview, '讲得真好')
  const replies = await s.query({ ownerId: OWNER, kind: 'replyComment' })
  assert.equal(replies.length, 1)
  const favs = await s.query({ ownerId: OWNER, kind: 'favorite' })
  assert.equal(favs[0].folderId, '12345')
  const byTarget = await s.query({ ownerId: OWNER, targetId: BVID2 })
  assert.equal(byTarget.length, 1)
  // limit / since / until
  assert.deepEqual((await s.query({ ownerId: OWNER, limit: 2 })).map((e) => e.at), [1600, 1500])
  assert.deepEqual((await s.query({ ownerId: OWNER, since: 1200, until: 1400 })).map((e) => e.at), [1400, 1300, 1200])
  // 投币/评论等 rerun 事件不会自动重试或撤回，账本是累计值
  await s.record(ev({ kind: 'coin', targetId: BVID, coins: 1, receiptId: 'bili:coin:x:1:ok', at: 1700 }))
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: BVID })).coins, 3)
})

test('只记录 done：status/state 非 done、ok:false、uncertain、definitelyNotSent 的假事件一律不入账', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const bads = [
    { status: 'unknown' }, { status: 'failed' }, { status: 'running' }, { status: 'pending' },
    { state: 'unknown' }, { state: 'failed' }, { ok: false }, { uncertain: true }, { uncertain: true }, { definitelyNotSent: true },
  ]
  for (const b of bads) {
    const r = await s.record(ev(b))
    assert.equal(r.recorded, false, JSON.stringify(b))
  }
  assert.equal((await s.query({ ownerId: OWNER })).length, 0)
  assert.equal(await s.relation({ ownerId: OWNER, site: 'bili', targetId: '999000111' }), null)
  // 参数不合法也不写
  for (const bad of [{ kind: 'nope' }, { site: '' }, { ownerId: '' }, { targetId: '' }, { kind: 'dm', targetId: 'x' }]) {
    const r = await s.record(ev(bad))
    assert.equal(r.recorded, false, JSON.stringify(bad))
  }
  assert.equal((await s.query({ ownerId: OWNER })).length, 0)
})

test('取消关注更新关系：follow → unfollow 后 following=false，关注历史仍在 query 里', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  await s.record(ev({ at: 1000, receiptId: 'r-1' }))
  await s.record(ev({ kind: 'unfollow', at: 2000, receiptId: 'r-2' }))
  const rel = await s.relation({ ownerId: OWNER, site: 'bili', targetId: '999000111' })
  assert.equal(rel.following, false)
  assert.equal(rel.lastActionAt, 2000)
  const rows = await s.query({ ownerId: OWNER, kind: 'follow' })
  assert.equal(rows.length, 1)
  assert.equal((await s.query({ ownerId: OWNER, kind: 'unfollow' })).length, 1)
  // 再关注 → true
  await s.record(ev({ at: 3000, receiptId: 'r-3' }))
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: '999000111' })).following, true)
})

test('幂等去重：同一 jobId / receiptId / id 重复 record 只入账一次', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const r1 = await s.record(ev({ jobId: 'job-1', receiptId: '2631645000000000001', kind: 'comment', targetId: BVID, at: 1000 }))
  const r2 = await s.record(ev({ jobId: 'job-1', receiptId: '2631645000000000001', kind: 'comment', targetId: BVID, at: 1000 }))
  assert.equal(r1.recorded, true)
  assert.equal(r2.recorded, false)
  assert.equal(r2.duplicate, true)
  assert.equal((await s.query({ ownerId: OWNER, kind: 'comment' })).length, 1)
  // 同一 receiptId + kind + target 但没 jobId 也去重
  await s.record(ev({ kind: 'follow', targetId: 'u-9', receiptId: 'same-r', at: 1200 }))
  const r3 = await s.record(ev({ kind: 'follow', targetId: 'u-9', receiptId: 'same-r', at: 1300 }))
  assert.equal(r3.recorded, false)
  assert.equal(r3.duplicate, true)
  // 同一 receiptId 不同 target（不同目标）不去重
  const r4 = await s.record(ev({ kind: 'follow', targetId: 'u-10', receiptId: 'same-r', at: 1400 }))
  assert.equal(r4.recorded, true)
})

test('隔离：按 ownerId + site 分开；别人的记录、别的站点互不可见', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  await s.record(ev({ ownerId: OWNER, site: 'bili', kind: 'follow', targetId: 'u-1', targetName: 'B站的人', receiptId: 'a1' }))
  await s.record(ev({ ownerId: OTHER, site: 'bili', kind: 'follow', targetId: 'u-2', targetName: '别人关注的', receiptId: 'b1' }))
  await s.record(ev({ ownerId: OWNER, site: 'douyin', kind: 'like', targetId: 'aw-1', targetName: '抖音视频', receiptId: 'a2' }))
  assert.deepEqual((await s.query({ ownerId: OWNER, site: 'bili' })).map((e) => e.targetId), ['u-1'])
  assert.deepEqual((await s.query({ ownerId: OWNER, site: 'douyin' })).map((e) => e.targetId), ['aw-1'])
  assert.deepEqual((await s.query({ ownerId: OWNER })).map((e) => e.site).sort(), ['bili', 'douyin'])
  assert.deepEqual((await s.query({ ownerId: OTHER })).map((e) => e.targetId), ['u-2'])
  // 缺 ownerId → 空，不泄
  assert.deepEqual(await s.query({ site: 'bili' }), [])
  assert.deepEqual(await s.query({ ownerId: 'nobody' }), [])
  // relation 同样隔离
  assert.equal((await s.relation({ ownerId: OTHER, site: 'bili', targetId: 'u-1' })), null)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'douyin', targetId: 'u-1' })), null)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u-1' })).followed, undefined)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u-1' })).following, true)
  // summary 也隔离
  const sumOther = await s.summary({ ownerId: OTHER })
  assert.ok(sumOther.includes('别人关注的'))
  assert.equal(sumOther.includes('B站的人'), false)
  assert.equal((await s.summary({ ownerId: OWNER })).includes('别人关注的'), false)
})

test('syncFollowings：added / removed 算对；幂等；空 rows 全移除；按 ownerId+site 隔离', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  // 已有：A(手动关注)、B(平台同步)、C(手动关注)；另有一个抖音关注和别人的关注不受影响
  await s.record(ev({ kind: 'follow', targetId: 'A', targetName: '甲', receiptId: 'rA' }))
  await s.record(ev({ ownerId: OWNER, site: 'douyin', kind: 'follow', targetId: 'DY', receiptId: 'rDY' }))
  await s.record(ev({ ownerId: OTHER, kind: 'follow', targetId: 'X', receiptId: 'rX' }))

  const r1 = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [{ id: 'A', name: '甲（新名）' }, { id: 'B', name: '乙' }, { id: 'D', name: '丁' }], at: 5000 })
  assert.equal(r1.ok, true)
  assert.equal(r1.added, 2) // B、D
  assert.equal(r1.removed, 0)
  assert.equal(r1.following, 3) // A、B、D
  assert.deepEqual(r1.addedIds, ['B', 'D'])

  // 第二次同样 rows：幂等
  const r2 = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [{ id: 'A', name: '甲' }, { id: 'B' }, { id: 'D' }], at: 6000 })
  assert.equal(r2.added, 0)
  assert.equal(r2.removed, 0)
  assert.equal(r2.following, 3)

  // 平台返回里没了 A 和 D，多了 E → removed 2, added 1
  const r3 = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [{ id: 'B', name: '乙' }, { id: 'E', name: '戊' }, { id: 'E' }], at: 7000 })
  assert.equal(r3.added, 1)
  assert.equal(r3.removed, 2)
  assert.equal(r3.following, 2)
  assert.deepEqual(r3.addedIds, ['E'])
  assert.deepEqual(r3.removedIds.sort(), ['A', 'D'])

  // 关系与查询反映同步结果
  const relA = await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'A' })
  assert.equal(relA.following, false)
  assert.equal(relA.targetName, '甲')
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'B' })).following, true)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'E' })).following, true)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'douyin', targetId: 'DY' })).following, true)
  assert.equal((await s.relation({ ownerId: OTHER, site: 'bili', targetId: 'X' })).following, true)

  // 空 rows → 当前全部移除
  const r4 = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [], at: 8000 })
  assert.equal(r4.removed, 2)
  assert.equal(r4.following, 0)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'B' })).following, false)
  // 空 rows 再次：removed 0（不再重复计）
  const r5 = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [], at: 9000 })
  assert.equal(r5.removed, 0)
  // 非法入参
  let thew = false
  try { await s.syncFollowings({ site: 'bili', rows: [] }) } catch (e) { thew = e.code === 'INVALID_INPUT' }
  assert.equal(thew, true)
})

test('summary：中文短句列出关注/点赞/收藏/评论/投币/弹幕/谁让关注/推荐/不喜欢，且过滤敏感', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  await s.record(ev({ kind: 'follow', targetId: 'u-1', targetName: '小鲸鱼', receiptId: 'f1', requesterOrigin: { platform: 'qq', label: '小明' } }))
  await s.record(ev({ kind: 'favorite', targetId: BVID, targetName: '视频甲', folderId: '12345', receiptId: 'v1' }))
  await s.record(ev({ kind: 'like', targetId: BVID, targetName: '视频甲', receiptId: 'l1' }))
  await s.record(ev({ kind: 'comment', targetId: BVID, targetName: '视频甲', receiptId: 'c1', contentPreview: '这里是评论正文不应该进摘要' }))
  await s.record(ev({ kind: 'danmaku', targetId: BVID, targetName: '视频甲', receiptId: 'd1', contentPreview: '弹幕正文' }))
  await s.record(ev({ kind: 'coin', targetId: BVID, targetName: '视频甲', coins: 1, receiptId: 'co1' }))
  await s.record(ev({ kind: 'recommend', targetId: BVID2, targetName: '视频乙', requestedBy: { platform: 'qq', label: '小红' } }))
  await s.prefer({ ownerId: OWNER, site: 'bili', targetId: 'topic-1', targetName: '恐怖猎奇视频' })
  const text = await s.summary({ ownerId: OWNER, site: 'bili' })
  for (const needle of ['正在关注（1）：小鲸鱼', '收藏过（1）：视频甲', '点过赞（1）', '评论/回复过（1', '投过币（1', '发过弹幕（1', '谁让我关注的：小明', '推荐过的：视频乙（小红 推荐）', '不太喜欢的：恐怖猎奇视频']) {
    assert.ok(text.includes(needle), '摘要缺少：' + needle)
  }
  // 不把评论/弹幕原文搬进摘要
  assert.equal(text.includes('这里是评论正文不应该进摘要'), false)
  assert.equal(text.includes('弹幕正文'), false)
  // 别的站点/别人的摘要为空或不同
  assert.equal(await s.summary({ ownerId: OWNER, site: 'douyin' }), '还没有社交互动的记录呢。')
  assert.equal(await s.summary({ ownerId: OTHER, site: 'bili' }), '还没有社交互动的记录呢。')

  // 敏感目标名被隐去；敏感内容不入摘要
  await s.record(ev({ kind: 'follow', targetId: 'u-2', targetName: 'SESSDATA=abc123 泄漏', receiptId: 'f2' }))
  const text2 = await s.summary({ ownerId: OWNER, site: 'bili' })
  assert.equal(text2.includes('abc123'), false)
  assert.ok(text2.includes('SESSDATA=***'))
})

test('不喜欢偏好持久化：prefer 落盘 → 新实例 disliked 仍在；可取消；summary 反映', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const p = await s.prefer({ ownerId: OWNER, site: 'bili', targetId: 'topic-2', targetName: '八卦猎奇' })
  assert.equal(p.ok, true)
  assert.equal(p.preference.disliked, true)
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'topic-2' })).disliked, true)
  const list = await s.disliked({ ownerId: OWNER })
  assert.equal(list.length, 1)
  assert.equal(list[0].targetId, 'topic-2')
  assert.equal(list[0].targetName, '八卦猎奇')

  // 新实例（重读 fish.json）
  const s2 = createSocial({ store, clock })
  assert.deepEqual((await s2.disliked({ ownerId: OWNER, site: 'bili' })).map((x) => x.targetId), ['topic-2'])
  assert.ok((await s2.summary({ ownerId: OWNER })).includes('不太喜欢的：八卦猎奇'))
  // 隔离：别人看不到
  assert.deepEqual(await s2.disliked({ ownerId: OTHER }), [])

  // 取消不喜欢
  const off = await s2.prefer({ ownerId: OWNER, site: 'bili', targetId: 'topic-2', diskliked: false, disliked: false })
  assert.equal(off.preference.disliked, false)
  assert.deepEqual(await s2.disliked({ ownerId: OWNER }), [])
  // 校验
  assert.equal((await s2.prefer({ ownerId: '', site: 'bili', targetId: 'x' })).ok, false)
  assert.equal((await s2.prefer({ ownerId: OWNER, site: 'bili', targetId: '' })).ok, false)
})

test('不存私信原文与凭据：长文本只留 ≤120 字脱敏预览，未知 kind（dm 等）不入账，事件里没有 payload', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const long = '这是一条很长很长的评论。'.repeat(40) + ' SESSDATA=supersecretcookie token=abc123 bili_jct=zzz'
  await s.record(ev({ kind: 'comment', targetId: BVID, receiptId: 'c9', contentPreview: long, text: long, payload: { text: long } }))
  await s.record(ev({ kind: 'dm', targetId: 'u-1', contentPreview: '私信原文不应入账', receiptId: 'dm1' }))
  const rows = await s.query({ ownerId: OWNER })
  assert.equal(rows.length, 1)
  const prev = rows[0].contentPreview
  assert.ok(prev.length <= 120, '预览必须 ≤120 字：' + prev.length)
  assert.equal(prev.includes('supersecretcookie'), false)
  assert.equal(prev.includes('abc123'), false)
  assert.equal(prev.includes('zzz'), false)
  const fishText = await (await store.load()).social
  const raw = JSON.stringify(fishText)
  assert.equal(raw.includes('supersecretcookie'), false)
  assert.equal(raw.includes('私信原文不应入账'), false)
  assert.equal(raw.includes('bili_jct=zzz'), false)
  assert.equal(raw.includes('"payload"'), false)
  assert.equal((await s.summary({ ownerId: OWNER })).includes('很长很长的评论'), false)
  // 纯函数脱敏
  const safe = sanitizePreview('token=SECRET123 正常文字')
  assert.equal(safe.includes('SECRET123'), false)
  assert.ok(safe.includes('正常文字'))
})

test('N2 入账脱敏复用 redactText：contentPreview 的 token/手机号/路径与 targetName 的凭据都掩，正常中文保留', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const r = await s.record(ev({
    kind: 'comment',
    targetName: 'token=abc123 正常作者',
    contentPreview: '联系方式13800138000 token=abc123 C:\\Users\\Bob\\secret\\x 正常评论',
    receiptId: 'r-n2',
  }))
  assert.equal(r.recorded, true)
  const raw = JSON.stringify((await store.load()).social)
  for (const secret of ['abc123', '13800138000', 'Bob']) assert.equal(raw.includes(secret), false, 'social 不应残留：' + secret)
  assert.ok(raw.includes('正常评论'))
  assert.ok(raw.includes('正常作者'))
})

// ── 网关工单入账 / 总线接线 ──────────────────────────────────────────────

function doneJob(over = {}) {
  return {
    id: 'job-done-1',
    state: 'done',
    action: 'comment',
    actor: { role: 'member', userId: '20002', platform: 'qq', nickname: '小群友' },
    origin: { platform: 'qq', kind: 'group', chatId: '9000123', senderId: '20002' },
    target: { site: 'bili', kind: 'video', bvid: BVID, url: 'https://www.bilibili.com/video/' + BVID },
    payload: { text: '群友想发的评论内容ABC' },
    accountRef: { site: 'bili', uid: '1001' },
    requestId: 'req-1',
    idempotencyKey: 'k1',
    receipt: { id: '2631645000000000101', at: 1700000000000, url: 'https://www.bilibili.com/video/' + BVID },
    ...over,
  }
}

test('recordFromJob：只认 done 且 receipt.id 非空；映射 target/owner/requestedBy；unknown/failed/running/receipt 空不入账', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock, config: { owner: '10001' } })
  const r = await s.recordFromJob(doneJob())
  assert.equal(r.recorded, true)
  assert.equal(r.event.kind, 'comment')
  assert.equal(r.event.targetId, BVID)
  assert.equal(r.event.receiptId, '2631645000000000101')
  assert.equal(r.event.jobId, 'job-done-1')
  assert.equal(r.event.at, 1700000000000)
  assert.equal(r.event.ownerId, '10001', '成员发起的动作归主人账本（config.owner）')
  assert.deepEqual(r.event.requestedBy, { platform: 'qq', label: '小群友' })
  assert.equal(r.event.contentPreview, '群友想发的评论内容ABC')
  const raw = JSON.stringify(await s.query({ ownerId: '10001' }))
  assert.equal(raw.includes('9000123'), false, 'origin 的 chatId 不入账')
  assert.equal(raw.includes('"payload"'), false)

  // 不入账的工单
  for (const patch of [
    { state: 'unknown' }, { state: 'failed' }, { state: 'running' }, { state: 'rejected' }, { state: 'expired' },
    { receipt: undefined }, { receipt: {} }, { receipt: { id: '' } },
  ]) {
    const bad = await s.recordFromJob(doneJob({ id: 'job-bad-' + JSON.stringify(patch), ...patch }))
    assert.equal(bad.recorded, false, JSON.stringify(patch))
  }
  assert.equal((await s.query({ ownerId: '10001' })).length, 1)

  // 同一个 done job 再次入账 → 幂等
  const again = await s.recordFromJob(doneJob())
  assert.equal(again.recorded, false)
  assert.equal(again.duplicate, true)
  assert.equal((await s.query({ ownerId: '10001' })).length, 1)
})

test('recordFromJob：follow 工单（target.uid）与 replyComment/favorite/coin 的映射；owner 角色 actor 自身 uid 兜底', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock, config: { owner: '10001' } })
  const ownerActor = { role: 'owner', userId: '10001', platform: 'qq', owner: true }
  await s.recordFromJob(doneJob({ id: 'j-follow', action: 'follow', actor: ownerActor, target: { site: 'bili', kind: 'user', uid: '999000111', name: '小鲸鱼' }, payload: {}, receipt: { id: 'bili:relation:1001:999000111:follow:ok', at: 10 } }))
  await s.recordFromJob(doneJob({ id: 'j-reply', action: 'replyComment', actor: ownerActor, payload: { text: '谢谢', rootRpid: '1', parentRpid: '2' }, receipt: { id: '2631645000000000200', at: 20 } }))
  await s.recordFromJob(doneJob({ id: 'j-fav', action: 'favorite', actor: ownerActor, payload: { folderId: '12345' }, receipt: { id: 'bili:favorite:170001:12345:ok', at: 30 } }))
  await s.recordFromJob(doneJob({ id: 'j-coin', action: 'coin', actor: ownerActor, payload: { coins: 2 }, receipt: { id: 'bili:coin:BV1GJ411x7h7:2:ok', at: 40 } }))
  const relU = await s.relation({ ownerId: '10001', site: 'bili', targetId: '999000111' })
  assert.equal(relU.following, true)
  assert.equal(relU.targetName, '小鲸鱼')
  const relV = await s.relation({ ownerId: '10001', site: 'bili', targetId: BVID })
  assert.equal(relV.favorited, true)
  assert.equal(relV.folderId, '12345')
  assert.equal(relV.replied, true)
  assert.equal(relV.coins, 2)
  const rows = await s.query({ ownerId: '10001' })
  assert.deepEqual(rows.map((e) => e.kind), ['coin', 'favorite', 'replyComment', 'follow'])
  // owner 角色、没有 config 时用 actor.userId 当 ownerId
  const s2 = createSocial({ store, clock })
  const r2 = await s2.recordFromJob(doneJob({ id: 'j-own', actor: { role: 'owner', userId: '77777', platform: 'qq' }, receipt: { id: 'r-own-1', at: 50 } }))
  assert.equal(r2.event.ownerId, '77777')
  // 成员且没有任何 owner 配置 → 退回 'owner'，不把群友 uid 当主人
  const s3 = createSocial({ store, clock })
  const r3 = await s3.recordFromJob(doneJob({ id: 'j-member', actor: { role: 'member', userId: '20002', platform: 'qq' }, receipt: { id: 'r-mem-1', at: 60 } }))
  assert.equal(r3.event.ownerId, 'owner')
  assert.equal((await s.query({ ownerId: '20002' })).length, 0)
})

test('attach(bus)：createSocial({bus}) 自动订阅 job.done；unknown/failed 不入账；重复 attach 不重复；detach 停订', async () => {
  const { store, clock } = await openTemp()
  const bus = createBus()
  const s = createSocial({ store, clock, bus, config: { owner: '10001' } })
  assert.equal(s.attached(), true)
  bus.emit('job.done', { job: doneJob({ id: 'j-bus-1', receipt: { id: 'r-b1', at: 100 } }) })
  await waitTick()
  assert.equal((await s.query({ ownerId: '10001' })).length, 1)
  assert.equal((await s.query({ ownerId: '10001' }))[0].receiptId, 'r-b1')

  // 未成功终态不触发 job.done，自然不入账；即使被塞进 job.done 也会因 state 被忽略
  bus.emit('job.unknown', { job: doneJob({ id: 'j-bus-2', state: 'unknown', receipt: { id: 'r-b2', at: 200 } }) })
  bus.emit('job.failed', { job: doneJob({ id: 'j-bus-3', state: 'failed', receipt: { id: 'r-b3', at: 300 } }) })
  bus.emit('job.done', { job: doneJob({ id: 'j-bus-4', state: 'unknown', receipt: { id: 'r-b4', at: 400 } }) })
  await waitTick()
  assert.equal((await s.query({ ownerId: '10001' })).length, 1)

  // 重复 attach 同一总线：不重复订阅（连续 emit 仍只入账一次）
  s.attach(bus)
  s.attach(bus)
  bus.emit('job.done', { job: doneJob({ id: 'j-bus-5', action: 'like', target: { site: 'bili', kind: 'video', bvid: BVID, name: '视频甲' }, receipt: { id: 'r-b5', at: 500 } }) })
  await waitTick()
  const likes = await s.query({ ownerId: '10001', kind: 'like' })
  assert.equal(likes.length, 1)
  assert.equal((await s.query({ ownerId: '10001' })).length, 2)

  // detach 后不再入账
  s.detach()
  assert.equal(s.attached(), false)
  bus.emit('job.done', { job: doneJob({ id: 'j-bus-6', receipt: { id: 'r-b6', at: 600 } }) })
  await waitTick()
  assert.equal((await s.query({ ownerId: '10001' })).length, 2)

  // 没有 bus 时手动 attach
  const s2 = createSocial({ store, clock, config: { owner: '10001' } })
  assert.equal(s2.attached(), false)
  const off = s2.attach(bus)
  assert.equal(s2.attached(), true)
  bus.emit('job.done', { job: doneJob({ id: 'j-bus-7', receipt: { id: 'r-b7', at: 700 } }) })
  await waitTick()
  assert.equal((await s2.query({ ownerId: '10001' })).length, 3)
  off()
  assert.equal(s2.attached(), false)
})

test('record(kind:dislike) 与 prefer 等价；recommend 记入摘要但不影响 relation 的互动标志', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  await s.record(ev({ kind: 'dislike', targetId: 'topic-9', targetName: '标题党', at: 1000 }))
  assert.deepEqual((await s.disliked({ ownerId: OWNER })).map((x) => x.targetId), ['topic-9'])
  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'topic-9' })).disliked, true)
  const r = await s.record(ev({ kind: 'recommend', targetId: BVID2, targetName: '好视频', at: 1100, requestedBy: { platform: 'qq', label: '小红' } }))
  assert.equal(r.recorded, true)
  const rel = await s.relation({ ownerId: OWNER, site: 'bili', targetId: BVID2 })
  assert.equal(rel, null, '推荐记录不是互动关系')
  const text = await s.summary({ ownerId: OWNER })
  assert.ok(text.includes('推荐过的：好视频（小红 推荐）'))
  assert.ok(text.includes('不太喜欢的：标题党'))
  assert.equal((await s.query({ ownerId: OWNER, kind: 'recommend' })).length, 1)
})

test('R4 平台昵称入盘前脱敏：手机号/凭据样式一律掩码；历史原始值也按同口径展示', async () => {
  const { store, clock } = await openTemp()
  const s = createSocial({ store, clock })
  const rows = [
    { id: 'u1', name: '小鲸鱼' },
    { id: 'u2', name: '手机号13800138000' },
    { id: 'u3', name: 'SESSDATA=sessdataValue42' },
    { id: 'u4', name: 'token: abc123456' },
  ]
  const r = await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows, at: 5000 })
  assert.equal(r.ok, true)
  assert.equal(r.following, 4)

  assert.equal((await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u1' })).targetName, '小鲸鱼', '正常昵称原样保留')
  const phone = (await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u2' })).targetName
  assert.equal(phone.includes('13800138000'), false, '昵称里的手机号必须掩掉')
  assert.ok(phone.includes('***'))
  const cookie = (await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u3' })).targetName
  assert.equal(cookie.includes('sessdataValue42'), false, '昵称里的 cookie 必须掩掉')
  assert.ok(cookie.includes('SESSDATA=***'))

  // 落盘同样不含原文（担心昵称是别人起的名字，就可能带凭据样式）。
  const db = await store.load()
  assert.equal(JSON.stringify(db.social.follows).includes('13800138000'), false)
  assert.equal(JSON.stringify(db.social.follows).includes('sessdataValue42'), false)

  // 历史遗留的原始值：下一次同步（平台没给名字）也按同口径收回。
  await store.transact((db2) => {
    const key = `${OWNER}|bili|u1`
    db2.social.follows[key].targetName = '老名字 13800138000'
    db2.social.relations[key].targetName = '老名字 13800138000'
  })
  await s.syncFollowings({ ownerId: OWNER, site: 'bili', rows: [{ id: 'u1' }], at: 6000 })
  const fixed = (await s.relation({ ownerId: OWNER, site: 'bili', targetId: 'u1' })).targetName
  assert.equal(fixed.includes('13800138000'), false, '历史原文不得被原样带出')
  assert.equal(fixed.includes('***'), true)
})
