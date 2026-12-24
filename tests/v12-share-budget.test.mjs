/**
 * 2026-12-22 主人反馈：
 *  - 分享不用先问主人：大肥鱼看完自己判断值不值得分享，值得就直接发给主人；一般般的不发。
 *  - 每轮刷视频可以按条数（1-20）或按分钟（到点看完手上这条就停）。
 *  - 设置精简：档位换算上限、双层开关合成一个。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import { createBrowse, MAX_PER_RUN } from '../lib/browse/index.mjs'
import { createAutoAct } from '../lib/autoact/index.mjs'
import { createSharecenter } from '../lib/sharecenter/index.mjs'
import { derivedConfig, LEVELS } from '../lib/config/derive.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath, spy, bvid, biliCandidate, fakeBiliRead } from './fixtures/browse/fixtures.mjs'

function fakeJournal() {
  const entries = []
  return {
    entries,
    list: spy(async () => entries.map((e) => ({ ...e, key: `${e.site}:${e.videoId}` }))),
    record: spy(async (entry) => { entries.push(entry); return entry }),
  }
}

function setup({ config = {}, autoact, sharecenter, biliRead, understand, clock } = {}) {
  clock = clock || fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  const cfg = { autoBrowse: true, perRun: 3, subscriptions: ['B站'], minViews: 0, maxAgeDays: 60, owner: '10001', explorePercent: 0, quietStart: '00:00', quietEnd: '00:00', ...config }
  sharecenter = sharecenter || { offer: spy(async () => ({ id: 'sh_1', state: 'approved' })), publish: spy(async () => ({ delivered: [] })) }
  const browse = createBrowse({
    config: cfg,
    store,
    clock,
    interests: { current: async () => ({ topics: ['美食'], explore: 0, explorePool: [] }), scores: async () => ({}), recordExposure: async () => ({}), recordFeedback: async () => ({}) },
    biliRead: biliRead || fakeBiliRead({ byTerm: { 美食: [1, 2, 3, 4, 5].map((n) => biliCandidate(n)) } }),
    understand: understand || { understand: async (v) => ({ summary: `要点：${v.title}`, points: [] }) },
    journal: fakeJournal(),
    sharecenter,
    memory: { rememberExperience: async () => ({}) },
    notify: { block: async () => ({}), paused: async () => false },
    autoact,
  })
  return { browse, sharecenter, clock, store, config: cfg }
}

test('自主转评论：模型挑中评论才 offer(autonomous, comment) 并直接 publish；没挑中就不转；手动刷不转；理解时要了评论池', async () => {
  const picks = { [bvid(1)]: true, [bvid(2)]: false, [bvid(3)]: true }
  const autoact = { afterView: spy(async (v, u) => ({ done: [], ...(picks[v.videoId] ? { forward: { text: `评论${v.title}`, author: '网友', likes: 9, why: `推荐${v.title}` } } : {}), seen: u.comments })) }
  const opts = []
  const understand = { understand: async (v, o) => { opts.push(o); return { summary: `要点：${v.title}`, points: [], comments: [{ text: '好笑', likes: 1 }] } } }
  const w = setup({ autoact, understand, config: { autoShare: true } })
  const res = await w.browse.run({ site: 'bili', robotKey: 'rk', accountId: 'acc' })
  assert.equal(res.viewed, 3)
  assert.equal(w.sharecenter.offer.calls.length, 2)
  for (const [draft] of w.sharecenter.offer.calls) {
    assert.equal(draft.autonomous, true)
    assert.match(draft.reason, /^推荐/)
    assert.match(draft.comment.text, /^评论/)
    assert.equal(draft.comment.likes, 9)
  }
  assert.equal(opts[0].comments, true)
  assert.equal(opts[0].commentPool, true)
  assert.deepEqual(autoact.afterView.calls[0][1].comments, [{ text: '好笑', likes: 1 }])
  assert.deepEqual(w.sharecenter.publish.calls.map((c) => c[0]), ['sh_1', 'sh_1'])
  assert.equal(res.drafts, 2)

  // 主人手动让它刷：不自主互动也不分享（旧行为：只生成草稿）
  const w2 = setup({ autoact, sharecenter: { offer: spy(async () => ({ id: 'sh', state: 'pending-owner' })), publish: spy(async () => ({})) } })
  await w2.browse.run({ site: 'bili', manual: true, robotKey: 'rk', accountId: 'acc' })
  assert.equal(w2.sharecenter.publish.calls.length, 0)
})

test('sharecenter：autonomous 草稿直接 approved（decidedBy=self），不发待确认提醒；普通草稿仍待确认', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  const sent = []
  const router = { sendOwnerNotice: async (text) => { sent.push(text); return { ok: true, receipt: { id: 'n1' } } } }
  const sc = createSharecenter({ config: { autoShare: true, requireOwnerConfirm: true, owner: '10001', self: '555' }, store, clock, router })
  const video = (n) => ({ site: 'bili', videoId: bvid(n), url: `https://www.bilibili.com/video/${bvid(n)}`, title: `视频${n}` })
  const a = await sc.offer({ ownerId: '10001', scopeKey: 'k', reason: '好看', video: video(1), allowed: true, propose: true, silent: false, autonomous: true })
  assert.equal(a.state, 'approved')
  const item = await sc.get(a.id)
  assert.equal(item.confirmed, true)
  assert.equal(item.decidedBy, 'self')
  assert.equal(sent.length, 0)
  const b = await sc.offer({ ownerId: '10001', scopeKey: 'k', reason: '好看', video: video(2), allowed: true, propose: true, silent: false })
  assert.equal(b.state, 'pending-owner')
})

test('autoact：autoShare 开时就算动手开关全关也让模型判断转视频还是转评论；挑中的评论带 cid 原样带回；越界编号/开关关都不转', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  let asked = null
  let reply = '{"like":false,"favorite":false,"follow":false,"comment":"","comment_pick":2,"comment_why":"切菜那段配这句太损了","why":"好笑"}'
  const ask = async ({ text }) => { asked = text; return reply }
  const aa = createAutoAct({ config: { autoShare: true, autoAct: false, write: false }, clock, store, ask })
  const v = { site: 'bili', videoId: bvid(1), url: 'u', title: '做饭' }
  const comments = [{ text: '[表情包]', likes: 5 }, { text: '第一条', author: 'A', likes: 3 }, { text: '这刀工是在切菜还是在超度', author: 'B', likes: 1200, cid: '7450000000000000001' }]
  const r = await aa.afterView(v, { summary: 's', comments })
  assert.deepEqual(r.forward, { text: '这刀工是在切菜还是在超度', author: 'B', likes: 1200, cid: '7450000000000000001', why: '切菜那段配这句太损了' })
  assert.equal(r.share, undefined, '转了评论就不再转视频')
  assert.match(asked, /评论区/)
  assert.doesNotMatch(asked, /\[表情包\]/, '纯表情不给模型挑')
  // 编号越界：不转
  reply = reply.replace('"comment_pick":2', '"comment_pick":7')
  assert.equal((await aa.afterView({ ...v, videoId: bvid(3) }, { summary: 's', comments })).forward, undefined)
  // 没读到评论：照样问要不要转视频；模型说值得就转视频
  reply = '{"share":true,"share_why":"这个切菜手法你肯定想学","comment_pick":0,"why":"好看"}'
  const r3 = await aa.afterView({ ...v, videoId: bvid(4) }, { summary: 's' })
  assert.equal(r3.forward, undefined)
  assert.equal(r3.share, true)
  assert.equal(r3.shareWhy, '这个切菜手法你肯定想学')
  assert.doesNotMatch(asked, /评论区/)
  // autoShare 关：有评论也不转
  reply = '{"like":false,"share":true,"comment_pick":2,"comment_why":"x","why":"好笑"}'
  const aa2 = createAutoAct({ config: { autoShare: false, autoAct: true, write: true, like: true }, clock, store, ask })
  const r2 = await aa2.afterView({ ...v, videoId: bvid(2) }, { summary: 's', comments })
  assert.equal(r2.forward, undefined)
  assert.equal(r2.share, undefined)
})

test('每轮按条数：perRun 上限放宽到 20；按时间：到点就停', async () => {
  assert.equal(MAX_PER_RUN, 20)
  const many = fakeBiliRead({ byTerm: { 美食: Array.from({ length: 12 }, (_, i) => biliCandidate(i + 1)) } })
  const w = setup({ config: { perRun: 8 }, biliRead: many })
  assert.equal((await w.browse.run({ site: 'bili', robotKey: 'rk', accountId: 'acc' })).viewed, 8)

  // 按时间：每看一条耗 4 分钟，设 10 分钟 → 看 3 条（第 3 条开始时 8 分钟 < 10）
  const clock = fakeClock()
  const slow = { understand: async (v) => { clock.advance(4 * 60 * 1000); return { summary: v.title, points: [] } } }
  const w2 = setup({ clock, config: { browseBy: 'minutes', browseMinutes: 10 }, biliRead: fakeBiliRead({ byTerm: { 美食: Array.from({ length: 12 }, (_, i) => biliCandidate(i + 1)) } }), understand: slow })
  assert.equal((await w2.browse.run({ site: 'bili', robotKey: 'rk', accountId: 'acc' })).viewed, 3)
})

test('设置精简：档位换算上限，合并的开关跟随主开关，主键没设时用原值', () => {
  const c = derivedConfig({ autoActLevel: 'low', groupLevel: 'high', coin: true, coinEnabled: false, douyin: false, browserEnabled: true, follow: true, douyinWriteExperimentalFollow: false, groupQueryRank: 3, understandDepth: 'deep' })
  assert.equal(c.autoActDaily, LEVELS.autoActLevel.low.autoActDaily)
  assert.equal(c.autoActGapMinutes, 10)
  assert.equal(c.viewDaily, LEVELS.groupLevel.high.viewDaily)
  assert.equal(c.coinEnabled, true)
  assert.equal(c.browserEnabled, false)
  assert.equal(c.douyinWriteExperimentalFollow, true)
  assert.equal(c.groupSearchRank, 3)
  assert.equal(c.groupRequestRank, 3)
  assert.equal(c.visionFrames, 3)
  // 正常档 = 旧默认值，升级后行为不变
  assert.deepEqual(LEVELS.autoActLevel.normal, { autoActDaily: 12, autoActComments: 3, autoActFollows: 2, autoActCoins: 2, autoActGapMinutes: 3 })
  // 没有主键（旧调用 / 离线测试）：原样
  const raw = derivedConfig({ viewDaily: 1, coinEnabled: true })
  assert.equal(raw.viewDaily, 1)
  assert.equal(raw.coinEnabled, true)
  // 写入仍落到原对象
  const base = { autoActLevel: 'normal' }
  const view = derivedConfig(base)
  view.autoActLevel = 'high'
  assert.equal(base.autoActLevel, 'high')
  assert.equal(view.autoActDaily, 20)
})
