/**
 * 2026-12-28 主人：分享活人感不够——别是「我刚在抖音刷到《…》（作者），顺手评论了「…」。原因：…」这种报告腔。
 *  - autoact 提示词：口语、8~40 字、可分两条（||）、偶尔问一句；禁报告腔；最近几条已发的话给模型看让它别重样
 *  - 自主动手后告知主人（autoActReportQQ 打开时）不再有「原因：」「刷到《标题》」
 *  - 保底话口语随机几种，不复述标题；执行器按 || 拆两条短消息
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAutoAct } from '../lib/autoact/index.mjs'
import { openStore } from '../lib/store/index.mjs'
import { CASUAL_SHARE_LINES, REPORT_OPENERS, pickOne, splitNote, echoesComment } from '../lib/core/casual.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'
import { makeAppRuntime } from './helpers/app-fixtures.mjs'

const V = { site: 'douyin', videoId: '7300000000000000009', url: 'https://www.douyin.com/video/7300000000000000009', title: '橘猫偷吃火腿肠全过程', author: '猫猫日记' }

test('提示词：口语短句、可分两条、可提问；禁报告腔；最近已发的话进资料', async () => {
  const clock = fakeClock()
  let system = ''
  let text = ''
  const aa = createAutoAct({
    config: { autoShare: true }, clock, store: openStore({ file: tempStorePath().file, clock }),
    ask: async (a) => { system = a.system; text = a.text; return '{"share":true,"share_why":"笑死||这猫跟你一个德行","comment_pick":0}' },
  })
  const r = await aa.afterView(V, { summary: '猫偷火腿肠' }, { recentLines: ['这个你看看', '哈哈哈你看这个'] })
  assert.match(system, /8 到 40 个字/)
  assert.match(system, /\|\|/)
  assert.match(system, /带个问题/)
  assert.match(system, /不要写「原因：」/)
  assert.match(system, /不要复述标题/)
  // 2026-12-28：先定视频味道，评论只挑对味的；转评论后的话是视频的感受，不复述/不评价评论
  assert.match(system, /是什么味道/)
  assert.match(system, /不挑吐槽制作/)
  assert.match(system, /不许评价这条评论本身/)
  assert.doesNotMatch(system, /「这评论绝了」「他说得好对」）；/)
  assert.match(text, /你最近发给主人的话/)
  assert.match(text, /哈哈哈你看这个/)
  assert.equal(r.shareWhy, '笑死||这猫跟你一个德行')
})

test('自主动手告知主人：没有「原因：」「刷到《标题》（作者）」报告腔', async () => {
  const clock = fakeClock()
  const owner = []
  const aa = createAutoAct({
    config: { autoAct: true, write: true, comment: true, douyinComment: true, autoActReportQQ: true },
    clock, store: openStore({ file: tempStorePath().file, clock }),
    gateway: { async execute() { return { status: 'done', receipt: { id: 'c1' } } } },
    notify: { async owner(x) { owner.push(x); return { notified: true } } },
    ask: async () => '{"comment":"火腿肠：我明明藏得很好","why":"猫的表情太心虚了"}',
  })
  await aa.afterView(V, { summary: '猫偷火腿肠' })
  assert.equal(owner.length, 1)
  const t = owner[0].text
  assert.doesNotMatch(t, /原因：|刷到《|（猫猫日记）|顺手评论了/)
  assert.ok(REPORT_OPENERS.some((x) => t.startsWith(x)), t)
  assert.match(t, /评论了句「火腿肠：我明明藏得很好」/)
  assert.match(t, /猫的表情太心虚了/)
})

test('保底话：口语几种、按视频稳定挑、不复述标题；|| 拆两条，最多两条', () => {
  assert.ok(CASUAL_SHARE_LINES.length >= 5)
  for (const line of CASUAL_SHARE_LINES) assert.doesNotMatch(line, /原因|浏览时觉得不错|《/)
  assert.equal(pickOne(CASUAL_SHARE_LINES, 'a'), pickOne(CASUAL_SHARE_LINES, 'a'))
  const many = new Set(Array.from({ length: 30 }, (_, i) => pickOne(CASUAL_SHARE_LINES, `v${i}`)))
  assert.ok(many.size >= 3, '不同视频开头会换')
  assert.deepEqual(splitNote('笑死 || 这猫跟你一个德行||第三条'), ['笑死', '这猫跟你一个德行'])
  assert.deepEqual(splitNote(''), [])
})

test('echoesComment：去空白/标点/[表情码] 后连着 4 字一样算复述；叠字语气不算', () => {
  assert.equal(echoesComment('一抿就脱骨 这评论给我看饿了', '感觉一抿就脱骨'), true, '主人截图那句')
  assert.equal(echoesComment('一，抿 就[笑哭]脱', '感觉一抿就脱骨'), true, '标点空白表情码都去掉再比')
  assert.equal(echoesComment('我真的会哭', '女主每天来15分钟，就为了陪他'), false)
  assert.equal(echoesComment('一抿就', '感觉一抿就脱骨'), false, '三个字不算')
  assert.equal(echoesComment('哈哈哈哈哈', '哈哈哈哈哈哈笑死'), false, '叠字语气不算复述')
  assert.equal(echoesComment('', '感觉一抿就脱骨'), false)
  assert.equal(echoesComment('AI的技术', 'ai的技术已经够强了'), true, '大小写不敏感')
})

test('执行器：那句话用 || 分两条短消息发（抖音私信，幂等键各不同）', async () => {
  const { runtime, clock } = await makeAppRuntime({ write: true, autoShare: true, accountUid: '12345' })
  const dms = []
  runtime.douyinWrite.shareVideo = async () => ({ ok: true, receipt: { id: 'share:1', at: clock.now() } })
  runtime.douyinWrite.sendDm = async (intent) => { dms.push([intent.payload.text, intent.idempotencyKey]); return { ok: true } }
  const target = { platform: 'douyin', kind: 'dm', chatId: 'MS4wLjABAAAAownerSecUid' }
  await runtime.store.transact((db) => {
    if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
    if (!db.shares.items) db.shares.items = {}
    db.shares.items.h1 = { id: 'h1', state: 'approved', confirmed: true, ownerId: '10001', targets: [target] }
    return true
  })
  const r = await runtime.gateway.execute({
    action: 'share', approvalId: 'h1', target, idempotencyKey: 'h1',
    payload: { shareId: 'h1', site: 'douyin', videoId: V.videoId, url: V.url, title: V.title, text: V.url, reason: '笑死||这猫跟你一个德行' },
    actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' },
  })
  assert.equal(r.status, 'done')
  assert.deepEqual(dms.map((x) => x[0]), ['笑死', '这猫跟你一个德行'])
  assert.notEqual(dms[0][1], dms[1][1])
})
