/**
 * 2026-12-28 主人：转发的评论里带的表情包、图片没转出来。
 *  - 解析：评论配图 image_list 也带出来（纯图没字的评论不再被丢）
 *  - 评论池（understand / autoact）：带表情/配图的评论留下，给模型看时标「[配图]」「[表情:名字]」
 *  - 分享执行器：抖音评论卡片发成后把图补发（sendSticker 的 file 上传）；QQ 没评论卡片，只发图不贴原文
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { parseCommentsPayload, commentImages } from '../lib/adapters/douyin/parse.mjs'
import { commentLabel, commentMediaOf, sendCommentMediaDouyin } from '../lib/understand/comment-media.mjs'
import { createUnderstand } from '../lib/understand/index.mjs'
import { createAutoAct } from '../lib/autoact/index.mjs'
import { openStore } from '../lib/store/index.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath } from './fixtures/browse/fixtures.mjs'
import { makeAppRuntime } from './helpers/app-fixtures.mjs'

const PIC = (n) => `https://p3-sign.douyinpic.com/tos-cn-i-0813/pic${n}~tplv.jpeg`
const STK = 'https://p3-sign.douyinpic.com/tos-cn-o-0812/st1~tplv-sticker.webp'
const imageRaw = (n) => ({ origin_url: { uri: `pic${n}`, url_list: [PIC(n)] }, medium_url: { url_list: [] } })

test('解析：image_list 配图带出 images（只认 http，最多 3 张）；纯图没字的评论标 [图片] 不丢', () => {
  const data = parseCommentsPayload({
    comments: [
      { cid: '1', text: '我家猫也这样', image_list: [imageRaw(1), imageRaw(2)] },
      { cid: '2', text: '', image_list: [imageRaw(3)] },
      { cid: '3', text: '', image_list: [{ origin_url: { url_list: ['javascript:x'] } }] },
      { cid: '4', text: '没图', image_list: null },
    ],
  })
  assert.deepEqual(data.comments.map((c) => c.cid), ['1', '2', '4'])
  assert.deepEqual(data.comments[0].images, [PIC(1), PIC(2)])
  assert.equal(data.comments[1].text, '[图片]')
  assert.equal(data.comments[2].images, undefined)
  assert.equal(commentImages({ image_list: [1, 2, 3, 4, 5].map(imageRaw) }).length, 3)
})

test('标注：纯图评论也有字给模型看；commentMediaOf 认 sticker/images 与已整理的 media', () => {
  assert.equal(commentLabel({ text: '', sticker: { url: STK, name: '狗头' } }), '[表情:狗头]')
  assert.equal(commentLabel({ text: '笑死', images: [PIC(1)] }), '笑死 [配图]')
  assert.deepEqual(commentMediaOf({ sticker: { url: STK }, images: [PIC(1), 'ftp://x'] }), [{ type: 'sticker', url: STK }, { type: 'image', url: PIC(1) }])
  assert.deepEqual(commentMediaOf({ media: [{ type: 'image', url: PIC(2) }, { type: 'image', url: 'javascript:1' }] }), [{ type: 'image', url: PIC(2) }])
})

test('理解：评论池保留带图/带表情的评论（含纯图），图地址带上；纯占位没图的照旧丢', async () => {
  const douyinRead = {
    async comments() {
      return { comments: [
        { cid: '7450000000000000001', text: '这刀工在超度', author: '甲', likes: 900 },
        { cid: '7450000000000000002', text: '[图片]', author: '乙', likes: 50, images: [PIC(1)] },
        { cid: '7450000000000000003', text: '[表情包]', author: '丙', likes: 9, sticker: { url: STK, name: '狗头' } },
        { cid: '7450000000000000004', text: '[表情包]', author: '丁', likes: 1 },
      ] }
    },
  }
  const u = createUnderstand({ config: {}, clock: fakeClock(), douyinRead, ask: async () => '{"summary":"讲切菜","points":["快"]}' })
  const r = await u.understand({ site: 'douyin', videoId: '7300000000000000001', url: 'https://www.douyin.com/video/7300000000000000001', title: '切菜', duration: 30 }, { depth: 'normal', comments: true, commentPool: true })
  assert.equal(r.comments.length, 3)
  assert.deepEqual(r.comments[1], { text: '', author: '乙', likes: 50, cid: '7450000000000000002', images: [PIC(1)] })
  assert.deepEqual(r.comments[2].sticker, { url: STK, name: '狗头' })
})

test('autoact：纯图评论进候选，模型看到「[配图]」；挑中它时 forward 带上 media', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  let seen = null
  const autoact = createAutoAct({
    config: { autoAct: true, write: true, autoShare: true, interests: ['猫'] },
    clock, store,
    gateway: { async execute() { return { status: 'done' } } },
    ask: async (o) => { seen = o.text; return '{"share":true,"share_why":"这图绝了","comment_pick":1}' },
  })
  const r = await autoact.afterView({ site: 'douyin', videoId: '7300000000000000001', url: 'https://www.douyin.com/video/7300000000000000001', title: '猫' }, {
    summary: '猫', comments: [{ text: '', author: '乙', likes: 50, cid: '7450000000000000002', images: [PIC(1)] }],
  })
  assert.match(String(seen), /\[配图\]/)
  assert.equal(r.forward.text, '[配图]')
  assert.deepEqual(r.forward.media, [{ type: 'image', url: PIC(1) }])
})

test('sendCommentMediaDouyin：每张图一次 sendSticker({file})，幂等键各带序号；下载失败的跳过记原因', async () => {
  const calls = []
  const writer = { async sendSticker(intent) { calls.push(intent); return { ok: true } } }
  const saved = { [PIC(1)]: 'C:/tmp/a.jpg', [PIC(2)]: '' }
  const out = await sendCommentMediaDouyin(writer, { target: { chatId: 'S' }, idempotencyKey: 'k' }, [{ type: 'image', url: PIC(1) }, { type: 'image', url: PIC(2) }], { save: async (u) => saved[u] })
  assert.deepEqual(out, [{ ok: true }, { ok: false, code: 'DOWNLOAD_FAILED' }])
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].payload, { file: 'C:/tmp/a.jpg' })
  assert.equal(calls[0].idempotencyKey, 'k:img0')
})

test('分享执行器：抖音评论卡片发成后补发评论里的图；卡片没发成不补；QQ 发图不贴评论原文', async () => {
  const realFetch = globalThis.fetch
  globalThis.fetch = async () => new Response(Buffer.from('GIF89a'), { status: 200, headers: { 'content-type': 'image/gif' } })
  try {
    const sent = []
    const bot = {
      id: 'bot1', platform: 'qq',
      async internal() { return null },
      async sendPrivateMessage(id, content) { sent.push(content); return { id: `qq-${sent.length}` } },
    }
    const { runtime, clock } = await makeAppRuntime({ write: true, autoShare: true, accountUid: '12345' }, { bots: [bot] })
    const share = async (target, payload, key) => {
      await runtime.store.transact((db) => {
        if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
        if (!db.shares.items) db.shares.items = {}
        db.shares.items[key] = { id: key, state: 'approved', confirmed: true, ownerId: '10001', targets: [target] }
        return true
      })
      return await runtime.gateway.execute({
        action: 'share', approvalId: key, target, payload: { shareId: key, ...payload },
        actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' }, idempotencyKey: key,
      })
    }
    const URL = 'https://www.douyin.com/video/7300000000000000001'
    const dyComment = { site: 'douyin', videoId: '7300000000000000001', url: URL, title: '猫', text: '《猫》\n' + URL, comment: true, cid: '7450000000000000002', commentText: '[配图]', commentMedia: [{ type: 'image', url: PIC(1) }] }
    const used = []
    let card = { ok: true, receipt: { id: 'cshare:1', at: clock.now() } }
    runtime.douyinWrite.shareComment = async () => { used.push('ccard'); return card }
    runtime.douyinWrite.shareVideo = async () => { used.push('card'); return { ok: true, receipt: { id: 'share:1', at: clock.now() } } }
    runtime.douyinWrite.sendDm = async () => { used.push('dm'); return { ok: true } }
    runtime.douyinWrite.sendSticker = async (intent) => { used.push(['img', /\.gif$/.test(intent.payload.file)]); return { ok: true } }
    const dy = { platform: 'douyin', kind: 'dm', chatId: 'MS4wLjABAAAAownerSecUid' }
    assert.equal((await share(dy, dyComment, 'img-dy')).status, 'done')
    assert.deepEqual(used, ['ccard', ['img', true]], 'commentMedia 过了审批单字段白名单，卡片后补图')
    used.length = 0
    card = { ok: false, uncertain: true, definitelyNotSent: false, code: 'UNKNOWN_SENT', message: '不确定' }
    assert.equal((await share(dy, dyComment, 'img-dy-unknown')).status, 'unknown')
    assert.deepEqual(used, ['ccard'], '卡片不确定就不补图')

    const qq = { platform: 'qq', kind: 'private', botId: 'bot1', chatId: '10001' }
    assert.equal((await share(qq, { ...dyComment, order: ['video', 'comment'] }, 'img-qq')).status, 'done')
    const imgs = sent.filter((c) => Array.isArray(c) && c.some((x) => x.type === 'image' && String(x.data.file).startsWith('base64://')))
    assert.equal(imgs.length, 1, 'QQ 收到评论里的图')
    assert.ok(!sent.some((c) => typeof c === 'string' && c.includes('[配图]')), '不贴评论原文')
  } finally { globalThis.fetch = realFetch }
})
