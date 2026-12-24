/** 2026-12-24 主人：刷视频要结合字幕、弹幕、评论；评论区看到好笑又贴视频的，把评论转给我，不转视频。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createBiliRead } from '../lib/adapters/bili-read.mjs'
import { createUnderstand, danmakuSample } from '../lib/understand/index.mjs'
import { createSharecenter } from '../lib/sharecenter/index.mjs'
import { openStore } from '../lib/store/index.mjs'
import { createFakeBiliFetch, callsTo } from './fixtures/bili/fake-api.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { tempStorePath, bvid } from './fixtures/browse/fixtures.mjs'

const XML = '<?xml version="1.0" encoding="UTF-8"?><i><chatid>1</chatid>'
  + '<d p="12.5,1,25,16777215,1,0,a,1,10">前方高能 &amp; 笑死</d>'
  + '<d p="3.0,1,25,16777215,1,0,b,2,10">开头就绷不住</d>'
  + '<d p="40,1,25,16777215,1,0,c,3,10"></d></i>'

test('B 站弹幕：拿 cid 读 list.so，解 XML 实体、按秒排序、丢空弹幕', async () => {
  const fake = createFakeBiliFetch({ '/x/v1/dm/list.so': { __text: XML, __headers: { 'content-type': 'text/xml' } } })
  const br = createBiliRead({ fetch: fake.fetch, clock: fake.clock })
  const got = await br.danmaku('BV1xx411c7mD')
  assert.deepEqual(got.items, [{ at: 3, text: '开头就绷不住' }, { at: 12.5, text: '前方高能 & 笑死' }])
  assert.equal(got.total, 2)
  const call = callsTo(fake, '/x/v1/dm/list.so')[0]
  assert.equal(String(call.params.oid), String(got.cid))
  assert.ok(Number(got.cid) > 0)
  assert.match(call.headers.referer, /bilibili\.com/)
})

test('B 站弹幕：接口 412 → 抛平台错误（不编造）', async () => {
  const fake = createFakeBiliFetch({ '/x/v1/dm/list.so': { __status: 412, __text: '' } })
  const br = createBiliRead({ fetch: fake.fetch, clock: fake.clock })
  await assert.rejects(() => br.danmaku('BV1xx411c7mD'))
})

test('弹幕抽样：少于上限全给，多了按时间均匀挑，带秒数', () => {
  assert.deepEqual(danmakuSample([{ at: 3.7, text: '哈哈' }]), ['3s 哈哈'])
  const many = Array.from({ length: 300 }, (_, i) => ({ at: i, text: `d${i}` }))
  const s = danmakuSample(many, 60)
  assert.equal(s.length, 60)
  assert.equal(s[0], '0s d0')
  assert.equal(s[59], '295s d295')
})

function understandWith({ danmaku, comments }) {
  const asks = []
  const biliRead = {
    async comments() { return comments },
    async danmaku() { if (danmaku instanceof Error) throw danmaku; return danmaku },
  }
  const u = createUnderstand({
    config: {},
    clock: fakeClock(),
    biliRead,
    transcript: { async subtitles() { return { text: '字幕：切菜要快', source: 'platform' } } },
    ask: async (o) => { asks.push(o); return '{"summary":"讲切菜","points":["快"]}' },
  })
  return { u, asks }
}

test('理解：B 站弹幕进资料、记来源；要评论池时带回热评在前的评论（作者/点赞），不要时不带', async () => {
  const comments = { hots: [{ text: '这刀工在超度', author: { name: '甲' }, likes: 900 }], items: [{ text: '这刀工在超度', author: { name: '甲' }, likes: 900 }, { text: '[表情包]', likes: 1 }, { text: '学会了', author: { name: '乙' }, likes: 3 }] }
  const { u, asks } = understandWith({ danmaku: { total: 2, items: [{ at: 1, text: '哈哈哈' }, { at: 5, text: '刀呢' }] }, comments })
  const v = { site: 'bili', bvid: bvid(1), url: `https://www.bilibili.com/video/${bvid(1)}`, title: '切菜' }
  const r = await u.understand(v, { depth: 'normal', commentPool: true })
  assert.ok(r.sources.includes('danmaku'))
  assert.ok(r.sources.includes('comments'))
  const data = JSON.parse(asks[0].text.split('\n')[2])
  assert.deepEqual(data.danmaku.sample, ['1s 哈哈哈', '5s 刀呢'])
  assert.match(asks[0].system, /弹幕/)
  assert.deepEqual(r.comments, [{ text: '这刀工在超度', author: '甲', likes: 900 }, { text: '学会了', author: '乙', likes: 3 }])
  const r2 = await understandWith({ danmaku: { items: [] }, comments }).u.understand(v, { depth: 'normal' })
  assert.equal(r2.comments, undefined)
  assert.ok(r2.missing.includes('danmaku:none'))
})

test('理解：弹幕读失败只记原因，不影响总结', async () => {
  const { u } = understandWith({ danmaku: Object.assign(new Error('x'), { code: 'TIMEOUT' }), comments: { items: [{ text: '好', likes: 1 }] } })
  const r = await u.understand({ site: 'bili', bvid: bvid(2), title: 't' }, { depth: 'normal' })
  assert.equal(r.summary, '讲切菜')
  assert.ok(r.missing.some((m) => m.startsWith('danmaku:error:')))
})

test('分享中心：视频那条只放视频；那句话、评论原文、作者、cid 和大肥鱼排的先后（order）交给执行器', async () => {
  const clock = fakeClock()
  const store = openStore({ file: tempStorePath().file, clock })
  const intents = []
  const gateway = { async execute(intent) { intents.push(intent); return { status: 'done', requestId: 'q1', receipt: { messageId: 'm1' } } } }
  const sc = createSharecenter({ config: { autoShare: true, owner: '10001', self: '555', quietStart: '00:00', quietEnd: '00:00' }, store, clock, gateway, router: { sendOwnerNotice: async () => ({ ok: true }) } })
  const a = await sc.offer({
    ownerId: '10001', scopeKey: 'k', reason: '切菜那段配这句太损了', allowed: true, propose: true, silent: false, autonomous: true,
    video: { site: 'bili', videoId: bvid(1), url: `https://www.bilibili.com/video/${bvid(1)}`, title: '切菜教学' },
    comment: { text: '这刀工是在切菜还是在超度', author: '网友B', likes: 1200, cid: '7450000000000000001' },
    order: ['comment', 'video', 'x'],
  })
  assert.equal(a.state, 'approved')
  await sc.publish(a.id)
  assert.ok(intents.length >= 1, '发出去了')
  const p = intents[0].payload
  assert.equal(p.comment, true)
  assert.equal(p.cid, '7450000000000000001')
  assert.equal(p.commentText, '这刀工是在切菜还是在超度')
  assert.equal(p.commentAuthor, '网友B')
  assert.equal(p.reason, '切菜那段配这句太损了')
  assert.match(p.text, /切菜教学/, '主消息是视频')
  assert.doesNotMatch(p.text, /超度/, '评论不塞进视频那条')
  assert.deepEqual(p.order, ['comment', 'video'], 'order 过了审批单字段白名单')
})

test('理解：抖音读评论时顺带读弹幕（传时长毫秒），弹幕进资料；评论池保留 cid 供转评论卡片', async () => {
  const asks = []
  const seen = []
  const douyinRead = {
    async comments(ref, opts) {
      seen.push(opts)
      return { comments: [{ cid: '7450000000000000001', text: '这刀工在超度', author: '甲', likes: 900 }], danmaku: { total: 30, items: [{ at: 3, text: '哈哈哈哈' }, { at: 9, text: '刀呢' }] } }
    },
  }
  const u = createUnderstand({ config: {}, clock: fakeClock(), douyinRead, ask: async (o) => { asks.push(o); return '{"summary":"讲切菜","points":["快"]}' } })
  const r = await u.understand({ site: 'douyin', videoId: '7300000000000000001', url: 'https://www.douyin.com/video/7300000000000000001', title: '切菜', duration: 75 }, { depth: 'normal', comments: true, commentPool: true })
  assert.equal(seen[0].danmaku.durationMs, 75000)
  assert.ok(r.sources.includes('danmaku'))
  assert.deepEqual(JSON.parse(asks[0].text.split('\n')[2]).danmaku, { total: 30, sample: ['3s 哈哈哈哈', '9s 刀呢'] })
  assert.deepEqual(r.comments, [{ text: '这刀工在超度', author: '甲', likes: 900, cid: '7450000000000000001' }])
})
