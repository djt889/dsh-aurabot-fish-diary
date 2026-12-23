/**
 * 刷视频时收藏评论区表情包（2026-12-24 主人：「抖音收藏表情，可以设置成自己在评论区或者各种地方看，如果看到喜欢的」）。
 *  - 解析：带 sticker 的评论被挑出；纯文字、小黄脸 [笑哭] 不算；纯贴纸评论（text 为空）不再被丢。
 *  - douyinWrite.collectCommentSticker：页面菜单优先，没入口退回页内调收藏接口；只点一次，unknown 也不重点。
 *  - autoact：同一次模型调用里挑 0~1 个；开关关、write=false 不动；每天上限、每轮 1 个、按贴纸 id 去重；成功记活动、告诉主人。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCommentsPayload, commentSticker } from '../lib/adapters/douyin/parse.mjs'
import { createDouyinWrite } from '../lib/adapters/douyin-write.mjs'
import { createAutoAct } from '../lib/autoact/index.mjs'
import { openStore } from '../lib/store/index.mjs'
import { fakePlatformAccounts, fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'

const VIDEO_ID = '7123456789012345678'
const IMG = (n) => `https://p3-sign.douyinpic.com/tos-cn-o-0812/st${n}~tplv-sticker.webp?s=sticker_comment`
// 照真实接口返回的形状（this-is-y.top 抓包笔记）：id 是 19 位数字，id_str 才是准的
const stickerRaw = (n) => ({ id: 7384655816948711000 + n, id_str: `738465581694871${1000 + n}`, width: 200, height: 200, static_url: { uri: `tos-cn-o-0812/st${n}`, url_list: [IMG(n)] }, animate_url: { uri: `tos-cn-o-0812/an${n}`, url_list: [] }, sticker_type: 2 })
const SID = (n) => `738465581694871${1000 + n}`

test('解析：带贴纸的评论带出 sticker（id 用 id_str）；纯文字/小黄脸不算；纯贴纸空文字也保留', () => {
  const data = parseCommentsPayload({
    comments: [
      { cid: '1', text: '求图', content_type: 3, digg_count: 9, sticker: stickerRaw(1) },
      { cid: '2', text: '', content_type: 3, sticker: stickerRaw(2) },
      { cid: '3', text: '哈哈哈[笑哭][捂脸]', content_type: 1, image_list: null },
      { cid: '4', text: '普通评论', content_type: 1 },
      { cid: '5', text: '只有数字 id 且超出安全整数', sticker: { id: 7384655816948711487, static_url: { url_list: [IMG(5)] } } },
      { cid: '6', text: '没图', sticker: { id_str: '123', static_url: { url_list: [] } } },
      { cid: '7', text: '', content_type: 1 },
    ],
  })
  assert.deepEqual(data.comments.map((c) => c.cid), ['1', '2', '3', '4', '5', '6'])
  assert.deepEqual(data.comments[0].sticker, { id: SID(1), uri: 'tos-cn-o-0812/st1', url: IMG(1), animated: false, name: null })
  assert.equal(data.comments[1].text, '[表情包]')
  assert.equal(data.comments[1].sticker.id, SID(2))
  for (const i of [2, 3, 4, 5]) assert.equal(data.comments[i].sticker, undefined, data.comments[i].text)
  assert.equal(commentSticker({ sticker: { id: 42, static_url: { url_list: ['javascript:alert(1)'] } } }), null, '非 http 图不要')
  assert.equal(commentSticker({ sticker: { id: 42, static_url: { url_list: [IMG(9)] } } }).id, '42', '安全整数 id 可用')
})

/* ───── douyinWrite.collectCommentSticker ───── */

function makeWriter(opt = {}) {
  const st = { gotos: [], hovers: [], clicks: [], api: 0, evals: [] }
  const page = {
    goto: async (u) => { st.gotos.push(u) },
    hover: async (sel) => { st.hovers.push(sel) },
    click: async (sel) => { st.clicks.push(sel) },
    waitForResponse: async () => { if (opt.resp === undefined) throw new Error('timeout'); return opt.resp },
    url: () => `https://www.douyin.com/video/${VIDEO_ID}`,
    evaluate: async (script) => {
      const s = String(script)
      if (s.startsWith('/*fish-write:snapshot')) return { url: `https://www.douyin.com/video/${VIDEO_ID}`, guard: opt.guard || {}, video: { scope: true, ids: [VIDEO_ID] } }
      if (s.includes('sticker/collect/')) { st.api++; return opt.api ?? { ok: true, code: 0 } }
      if (s.includes('comment-item')) return opt.found ?? true
      if (s.includes('data-fish-collect')) return opt.menu ?? ''
      if (s.includes('表情收藏成功')) return opt.toast === true
      return { url: `https://www.douyin.com/video/${VIDEO_ID}`, guard: opt.guard || {}, video: { scope: true, ids: [VIDEO_ID] } }
    },
  }
  const accounts = fakePlatformAccounts({ page })
  const writer = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30, confirmTimeoutMs: 30, panelWaitMs: 1 })
  return { writer, st, accounts }
}
const INTENT = (n = 1) => ({ target: { videoId: VIDEO_ID }, payload: { sticker: { id: SID(n), uri: `tos-cn-o-0812/st${n}`, url: IMG(n) } } })

test('collectCommentSticker：评论区菜单有「添加到表情」就点它，接口 status_code=0 算成功；同一个贴纸不再碰页面', async () => {
  const { writer, st } = makeWriter({ menu: 'ok', resp: { ok: true, method: 'POST', body: { status_code: 0 } } })
  const r = await writer.collectCommentSticker(INTENT())
  assert.equal(r.ok, true)
  assert.equal(r.route, 'menu')
  assert.equal(r.receipt.id, `sticker:${SID(1)}`)
  assert.deepEqual(st.gotos, [`https://www.douyin.com/video/${VIDEO_ID}`])
  assert.deepEqual(st.clicks, ['[data-fish-collect="1"]'])
  assert.equal(st.api, 0, '有页面入口就不调接口')
  assert.equal((await writer.collectCommentSticker(INTENT())).ok, true)
  assert.equal(st.gotos.length, 1, '去重：同一贴纸 id 只做一次')
})

test('collectCommentSticker：网页评论区没有入口 → 页内调收藏接口一次；没结果/错误码 → unknown 不重试', async () => {
  {
    const { writer, st } = makeWriter({ menu: '' })
    const r = await writer.collectCommentSticker(INTENT(2))
    assert.equal(r.ok, true); assert.equal(r.route, 'api'); assert.equal(st.api, 1)
    assert.equal(st.clicks.length, 0)
  }
  {
    const { writer, st } = makeWriter({ found: false, api: { ok: false, code: null, timeout: true } })
    const r = await writer.collectCommentSticker(INTENT(3))
    assert.equal(r.ok, false); assert.equal(r.uncertain, true); assert.equal(r.code, 'UNKNOWN_SENT')
    assert.equal(st.hovers.length, 0, '评论区没找到这张图就不悬停')
    await writer.collectCommentSticker(INTENT(3))
    assert.equal(st.api, 1, 'unknown 也只试一次')
  }
  {
    const { writer } = makeWriter({ api: { ok: true, code: 8 } })
    assert.equal((await writer.collectCommentSticker(INTENT(4))).uncertain, true, '发出去后平台回错误码也不敢说没收上')
  }
  {
    const { writer, st } = makeWriter({ menu: 'ok' })
    const r = await writer.collectCommentSticker(INTENT(5))
    assert.equal(r.uncertain, true, '点了菜单没反馈 → unknown')
    assert.equal(st.api, 0, '点过菜单就不再补调接口')
  }
})

test('collectCommentSticker：参数不对不碰浏览器；验证码/登录页确定没点', async () => {
  const { writer, accounts } = makeWriter()
  assert.equal((await writer.collectCommentSticker({ target: { videoId: VIDEO_ID }, payload: { sticker: { id: 'abc' } } })).code, 'INVALID_INPUT')
  assert.equal((await writer.collectCommentSticker({ target: { url: 'https://example.com/x' }, payload: { sticker: { id: '1' } } })).code, 'INVALID_INPUT')
  assert.equal(accounts.calls.length, 0)
  const g = makeWriter({ guard: { captcha: true } })
  const r = await g.writer.collectCommentSticker(INTENT(6))
  assert.equal(r.definitelyNotSent, true)
  assert.equal(g.st.api, 0)
})

/* ───── autoact：挑表情包 ───── */

const bj = (y, m, d, h, mi = 0) => Date.UTC(y, m - 1, d, h - 8, mi)
const VIDEO = { site: 'douyin', videoId: VIDEO_ID, url: `https://www.douyin.com/video/${VIDEO_ID}`, title: '猫猫视频', author: '阿鱼' }

function makeAct({ config = {}, decision, comments, collect, see } = {}) {
  const clock = fakeClock(bj(2026, 12, 24, 10, 0))
  const tmp = tempStorePath()
  const store = openStore({ file: tmp.file, clock })
  const t = { asks: [], reads: 0, collects: [], records: [], owner: [], sees: 0, gateway: [] }
  const comm = comments ?? ((n0) => ({ hot: [], comments: [
    { cid: 'a', text: '求图', likes: 3, sticker: { id: SID(n0), uri: `u${n0}`, url: IMG(n0) } },
    { cid: 'b', text: '[表情包]', likes: 50, sticker: { id: SID(n0 + 1), uri: `u${n0 + 1}`, url: IMG(n0 + 1) } },
    { cid: 'c', text: '哈哈[笑哭]', likes: 99 },
  ] }))
  let page = 0
  const deps = {
    config: { autoAct: true, write: true, like: false, favorite: false, comment: false, follow: false, autoCollectSticker: true, ...config },
    clock, store,
    gateway: { async execute(i) { t.gateway.push(i); return { status: 'done', receipt: { id: 'g' } } } },
    ask: async (input) => { t.asks.push(input); return JSON.stringify(typeof decision === 'function' ? decision(input) : decision ?? { sticker: 1, why: '好玩' }) },
    notify: { async owner(x) { t.owner.push(x) } },
    douyinRead: { async comments() { t.reads++; return comm(10 * ++page) } },
    douyinWrite: { async collectCommentSticker(intent) { t.collects.push(intent); return collect ? collect(intent) : { ok: true, receipt: { id: `sticker:${intent.payload.sticker.id}` } } } },
    social: { async record(e) { t.records.push(e); return { ok: true, recorded: true } } },
  }
  if (see) deps.seeImage = async () => { t.sees++; return '一只猫翻白眼' }
  return { autoact: createAutoAct(deps), t, clock, store, deps }
}

test('autoact：评论区表情包在同一次模型调用里挑（按点赞排序），收藏成功记活动、告诉主人', async () => {
  const w = makeAct({ see: true })
  const r = await w.autoact.afterView(VIDEO, { summary: '猫' }, { round: {} })
  assert.equal(w.t.asks.length, 1, '不新增模型调用')
  const data = JSON.parse(w.t.asks[0].text.split('\n').slice(1).join('\n'))
  assert.equal(data.评论区表情包.length, 2, '小黄脸评论不是候选')
  assert.equal(data.评论区表情包[0].点赞, 50, '点赞多的排前面')
  assert.equal(data.评论区表情包[0].画面, '一只猫翻白眼')
  assert.equal(w.t.sees, 2)
  assert.deepEqual(r.done.map((x) => [x.action, x.ok]), [['collectSticker', true]])
  assert.equal(w.t.collects[0].payload.sticker.id, SID(11), '模型选的 1 号 = 点赞最多那个')
  assert.equal(w.t.collects[0].target.videoId, VIDEO_ID)
  assert.equal(w.t.records[0].kind, 'collectSticker')
  assert.equal(w.t.records[0].targetId, SID(11))
  assert.match(w.t.owner[0].text, /收藏了评论区的一个表情包（一只猫翻白眼）/)
  assert.equal(w.autoact.today().sticker, 1)
  assert.equal(w.autoact.today().total, 0, '表情包单独计数，不占点赞评论的总额度')
})

test('autoact：模型填 0 或乱填编号 → 不收；没有贴纸评论 → 照常只问动作', async () => {
  for (const sticker of [0, 9, 'x']) {
    const w = makeAct({ decision: { sticker } })
    await w.autoact.afterView(VIDEO, {}, { round: {} })
    assert.equal(w.t.collects.length, 0, String(sticker))
  }
  const w = makeAct({ comments: () => ({ comments: [{ cid: 'z', text: '[赞][赞]', likes: 1 }] }) })
  const r = await w.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(w.t.asks.length, 0, '没候选、也没别的动作 → 不问模型')
  assert.equal(r.skipped, 'off', '这里点赞评论等分项都关着')
})

test('autoact：开关关 / write=false / B 站 / 没传 round → 不翻评论也不收', async () => {
  for (const config of [{ autoCollectSticker: false }, { write: false }]) {
    const w = makeAct({ config })
    await w.autoact.afterView(VIDEO, {}, { round: {} })
    assert.equal(w.t.reads, 0, JSON.stringify(config)); assert.equal(w.t.collects.length, 0)
  }
  const b = makeAct()
  await b.autoact.afterView({ ...VIDEO, site: 'bili', videoId: 'BV1ab411c7de', url: 'https://www.bilibili.com/video/BV1ab411c7de' }, {}, { round: {} })
  assert.equal(b.t.reads, 0, 'B 站网页没有收藏表情')
  const n = makeAct()
  await n.autoact.afterView(VIDEO, {})
  assert.equal(n.t.reads, 0, '不是自动刷的一轮（没 round）不翻评论')
})

test('autoact：每轮最多 1 个；每天上限；收过的贴纸 id 不再当候选', async () => {
  const w = makeAct({ config: { autoCollectStickerDaily: 2 } })
  const round = {}
  await w.autoact.afterView(VIDEO, {}, { round })
  await w.autoact.afterView({ ...VIDEO, videoId: '7123456789012345679', url: 'https://www.douyin.com/video/7123456789012345679' }, {}, { round })
  assert.equal(w.t.collects.length, 1, '同一轮第二个视频不再收')
  assert.equal(w.t.reads, 1, '本轮收过了也不再翻评论')

  // 新一轮：第二页评论里有和上一轮相同的贴纸 id → 不作候选
  const w2 = makeAct({ config: { autoCollectStickerDaily: 2 }, comments: () => ({ comments: [{ cid: 'a', text: '', likes: 1, sticker: { id: SID(1), uri: 'u', url: IMG(1) } }] }) })
  await w2.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(w2.t.collects.length, 1)
  await w2.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(w2.t.collects.length, 1, '同一贴纸 id 只收一次')
  assert.equal(w2.t.asks.length, 1, '候选都收过了就不问模型')

  // 每天上限：2 个后今天不再翻评论
  const w3 = makeAct({ config: { autoCollectStickerDaily: 2 } })
  for (let i = 0; i < 4; i++) await w3.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(w3.t.collects.length, 2)
  assert.equal(w3.t.reads, 2, '额度满了连评论都不翻')
  w3.clock.advance(24 * 3600 * 1000)
  await w3.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(w3.t.collects.length, 3, '第二天额度恢复')
})

test('autoact：结果不明也算收过（不重试、占额度）；确定没点的不占；失败不记活动', async () => {
  const w = makeAct({ collect: () => ({ ok: false, uncertain: true, code: 'UNKNOWN_SENT' }) })
  const r = await w.autoact.afterView(VIDEO, {}, { round: {} })
  assert.deepEqual(r.done.map((x) => [x.action, x.ok, x.code]), [['collectSticker', false, 'UNKNOWN_SENT']])
  assert.equal(w.t.records.length, 0)
  assert.equal(w.t.owner.length, 0)
  assert.equal(w.autoact.today().sticker, 1)
  // 下一轮同样的评论页：结果不明的那个不再出现在候选里
  const seenIds = []
  w.deps.douyinRead.comments = async () => ({ comments: [{ cid: 'a', text: '', likes: 1, sticker: { id: SID(11), uri: 'u', url: IMG(11) } }, { cid: 'b', text: '', likes: 1, sticker: { id: SID(12), uri: 'u', url: IMG(12) } }] })
  w.deps.douyinWrite.collectCommentSticker = async (i) => { seenIds.push(i.payload.sticker.id); return { ok: true } }
  await w.autoact.afterView(VIDEO, {}, { round: {} })
  assert.deepEqual(seenIds, [SID(12)])

  const p = makeAct({ collect: () => ({ ok: false, definitelyNotSent: true, code: 'PLATFORM_VERIFY_REQUIRED' }) })
  await p.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(p.autoact.today().sticker || 0, 0, '确定没点：不占额度')
})

test('autoact：读评论出错 → 本轮不再翻；动作被平台拦了 → 本轮不收表情', async () => {
  const w = makeAct()
  w.deps.douyinRead.comments = async () => { w.t.reads++; throw new Error('verify') }
  const round = {}
  await w.autoact.afterView(VIDEO, {}, { round })
  await w.autoact.afterView(VIDEO, {}, { round })
  assert.equal(w.t.reads, 1)

  const b = makeAct({ config: { like: true }, decision: { like: true, sticker: 1 } })
  b.deps.gateway.execute = async () => ({ status: 'blocked', reason: { code: 'PLATFORM_VERIFY_REQUIRED' } })
  await b.autoact.afterView(VIDEO, {}, { round: {} })
  assert.equal(b.t.collects.length, 0)
})
