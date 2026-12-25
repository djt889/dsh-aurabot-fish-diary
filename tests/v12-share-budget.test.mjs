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

test('自主分享：视频是主体，评论区好笑的顺带一起 offer；只挑了评论不转；手动刷不转；理解时要了评论池，弹幕交给 autoact', async () => {
  // 1：转视频带评论；2：只挑了评论（视频不转）→ 不转；3：只转视频
  const picks = { [bvid(1)]: { share: true, shareWhy: '推荐1', forward: { text: '评论1', author: '网友', likes: 9 } }, [bvid(2)]: { forward: { text: '评论2' } }, [bvid(3)]: { share: true, shareWhy: '推荐3' } }
  const autoact = { afterView: spy(async (v) => ({ done: [], ...(picks[v.videoId] || {}) })) }
  const opts = []
  const understand = { understand: async (v, o) => { opts.push(o); return { summary: `要点：${v.title}`, points: [], comments: [{ text: '好笑', likes: 1 }], danmaku: ['3s 哈哈哈'] } } }
  const w = setup({ autoact, understand, config: { autoShare: true } })
  const res = await w.browse.run({ site: 'bili', robotKey: 'rk', accountId: 'acc' })
  assert.equal(res.viewed, 3)
  assert.equal(w.sharecenter.offer.calls.length, 2)
  const [[d1], [d3]] = w.sharecenter.offer.calls
  assert.equal(d1.autonomous, true)
  assert.equal(d1.reason, '推荐1')
  assert.deepEqual(d1.comment, { text: '评论1', author: '网友', likes: 9 })
  assert.equal(d1.video.videoId, bvid(1))
  assert.equal(d3.reason, '推荐3')
  assert.equal(d3.comment, undefined)
  assert.equal(opts[0].comments, true)
  assert.equal(opts[0].commentPool, true)
  assert.deepEqual(autoact.afterView.calls[0][1].comments, [{ text: '好笑', likes: 1 }])
  assert.deepEqual(autoact.afterView.calls[0][1].danmaku, ['3s 哈哈哈'])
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

test('autoact：autoShare 开时就算动手开关全关也让模型判断转不转；转视频时挑中的评论带 cid 顺带带回；只挑评论/越界编号/开关关都不转评论；弹幕给模型看', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  let asked = null
  let system = ''
  let reply = '{"like":false,"favorite":false,"follow":false,"comment":"","share":true,"share_why":"切菜那段弹幕都在刷刀呢","comment_pick":2,"order":["comment","video","bad","why","comment"],"why":"好笑"}'
  const ask = async (a) => { asked = a.text; system = a.system; return reply }
  const aa = createAutoAct({ config: { autoShare: true, autoAct: false, write: false }, clock, store, ask })
  const v = { site: 'douyin', videoId: bvid(1), url: 'u', title: '做饭' }
  const comments = [{ text: '[表情包]', likes: 5 }, { text: '第一条', author: 'A', likes: 3 }, { text: '这刀工是在切菜还是在超度', author: 'B', likes: 1200, cid: '7450000000000000001' }]
  const r = await aa.afterView(v, { summary: 's', comments, danmaku: ['12s 刀呢', '13s 哈哈哈哈'] })
  assert.equal(r.share, true, '视频照转')
  assert.equal(r.shareWhy, '切菜那段弹幕都在刷刀呢')
  assert.deepEqual(r.order, ['comment', 'video', 'why'], '先后由模型排，丢掉不认识的和重复的')
  assert.deepEqual(r.forward, { text: '这刀工是在切菜还是在超度', author: 'B', likes: 1200, cid: '7450000000000000001' })
  assert.match(asked, /评论区/)
  assert.match(system, /order/, '提示词里让它自己排先后')
  assert.match(system, /弹幕、评论区三样都看了/, '画面、弹幕、评论三样都看')
  assert.match(system, /大多数时候留空什么都不说/, '转了评论那句话可以不说')
  assert.match(system, /不要说「在抖音看到」/, '不交代来源')
  assert.match(asked, /12s 刀呢/, '弹幕进了资料')
  assert.doesNotMatch(asked, /\[表情包\]/, '纯表情不给模型挑')
  assert.match(system, /B 站转不了评论/)
  // B 站没有评论卡片：模型挑了也不转，想提就写进那句话
  assert.equal((await aa.afterView({ ...v, site: 'bili', videoId: bvid(7) }, { summary: 's', comments })).forward, undefined)
  // order 里没列评论、没列那句话：只转视频，评论和那句话都不发
  reply = '{"share":true,"share_why":"好看","comment_pick":2,"order":["video"],"why":"好看"}'
  const r0 = await aa.afterView({ ...v, videoId: bvid(6) }, { summary: 's', comments })
  assert.equal(r0.share, true)
  assert.equal(r0.forward, undefined)
  assert.equal(r0.shareWhy, '')
  // 转评论、那句话留空：什么都不说，不拿内部的 why 顶上
  reply = '{"share":true,"share_why":"","comment_pick":2,"why":"这条评论太好笑了"}'
  const rq = await aa.afterView({ ...v, videoId: bvid(8) }, { summary: 's', comments })
  assert.equal(rq.forward.cid, '7450000000000000001')
  assert.equal(rq.shareWhy, '', '留空就不说话')
  // 只挑了评论、视频不转：评论也不转（评论只跟着视频走）
  reply = '{"share":false,"comment_pick":2,"why":"好笑"}'
  const r1 = await aa.afterView({ ...v, videoId: bvid(5) }, { summary: 's', comments })
  assert.equal(r1.share, undefined)
  assert.equal(r1.forward, undefined)
  // 编号越界：不转
  reply = '{"share":true,"comment_pick":7,"why":"好笑"}'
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

test('autoact 送梗：模型挑的梗（最多 2 个、去重、太短的丢掉）交给梗百科 submit；梗百科没装或出错都不影响刷视频', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  let system = ''
  const ask = async (a) => { system = a.system; return '{"share":false,"memes":["遥遥领先","遥遥领先","a","尊嘟假嘟","第三个"],"why":"好笑"}' }
  const got = []
  const mv = { submit: async (x) => { got.push(x); return { action: 'review' } } }
  const v = { site: 'bili', videoId: bvid(3), url: 'https://www.bilibili.com/video/x', title: '手机发布会' }
  const aa = createAutoAct({ config: { autoShare: true }, clock, store, ask, memeVault: () => mv })
  await aa.afterView(v, { summary: 's' })
  assert.match(system, /memes/)
  assert.deepEqual(got.map((x) => x.title), ['遥遥领先', '尊嘟假嘟'])
  assert.deepEqual([got[0].from, got[0].url, got[0].evidence], ['fish-diary', v.url, '手机发布会'])
  const none = createAutoAct({ config: { autoShare: true }, clock, store, ask, memeVault: () => null })
  assert.ok(Array.isArray((await none.afterView(v, { summary: 's' })).done))
  const bad = createAutoAct({ config: { autoShare: true }, clock, store, ask, memeVault: () => ({ submit: async () => { throw new Error('x') } }) })
  assert.ok(Array.isArray((await bad.afterView(v, { summary: 's' })).done))
})
