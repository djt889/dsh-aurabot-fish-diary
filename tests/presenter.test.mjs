/** W9 presenter 离线测试：清洗、卡片/文本降级、URL 白名单、审批单卡片。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPresenter } from '../lib/presenter/index.mjs'

test('presenter.sanitize：清洗控制字符/HTML/双向符/零宽字符并截断超长', () => {
  const p = createPresenter()
  const dirty = '  <script>alert(1)</script>标题\u0000\u001b[31m\u202e反转\u200b零宽\u2066隔离  '
  const clean = p.sanitize(dirty, 40)
  assert.equal(clean.includes('<'), false)
  assert.equal(clean.includes('>'), false)
  assert.equal(clean.includes('\u202e'), false)
  assert.equal(clean.includes('\u200b'), false)
  assert.equal(clean.includes('\u0000'), false)
  assert.equal(clean.includes('\u001b'), false)
  assert.match(clean, /标题/)
  const long = '长'.repeat(50)
  const cut = p.sanitize(long, 10)
  assert.equal(cut.length, 10)
  assert.ok(cut.endsWith('…'))
  assert.equal(p.sanitize(null), '')
  assert.equal(p.sanitize('a\n\tb'), 'a b')
})

test('presenter.video：B 站有原生卡片时用 card，标题/作者超长被截断，URL/封面只收 http(s)', () => {
  const cardCalls = []
  const p = createPresenter({ card: (v) => { cardCalls.push(v); return { type: 'video', ...v } } })
  const out = p.video({
    site: 'bili',
    bvid: 'BV1xx411c7mD',
    title: '<b>' + '标'.repeat(200) + '</b>',
    author: '作'.repeat(100),
    url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    cover: 'javascript:alert(1)',
    covers: ['data:image/png;base64,xx', 'https://i0.hdslb.com/a.jpg'],
    duration: 3723,
  })
  assert.equal(out.kind, 'card')
  assert.equal(cardCalls.length, 1)
  assert.ok(out.title.length <= 120)
  assert.ok(out.author.length <= 60)
  assert.equal(out.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.deepEqual(out.covers, ['https://i0.hdslb.com/a.jpg'])
  assert.equal(out.duration, '1:02:03')
  assert.match(out.text, /^《/)
  assert.match(out.text, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
  // opts.card===false 强制文本（B 站 web 私信发不了视频卡片，标题+UP+链接）
  const forced = p.video({ site: 'bili', bvid: 'BV1xx411c7mD', title: '私信视频', author: 'UP主' }, { card: false })
  assert.equal(forced.kind, 'text')
  assert.equal(forced.card, undefined)
  assert.equal(cardCalls.length, 1)
  assert.match(forced.text, /私信视频/)
  assert.match(forced.text, /作者：UP主/)
  assert.match(forced.text, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
})

test('presenter.video：无卡片/卡片构造抛错时降级文本；抖音永远文本；bvid 可补 URL', () => {
  const plain = createPresenter({ plain: (text) => ({ type: 'text', text }) })
  const bili = plain.video({ site: 'bili', bvid: 'BV1xx411c7mD', title: '普通视频', author: 'UP', cover: 'https://i0.hdslb.com/c.jpg' })
  assert.equal(bili.kind, 'text')
  assert.equal(bili.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(bili.cover, 'https://i0.hdslb.com/c.jpg')

  const brokenCard = createPresenter({ card: () => { throw new Error('card failed') } }).video({ site: 'bili', bvid: 'BV1xx411c7mD', title: 'x' })
  assert.equal(brokenCard.kind, 'text')

  let cardCalled = false
  const dy = createPresenter({ card: () => { cardCalled = true; return { type: 'video' } } }).video({
    site: 'douyin',
    url: 'https://www.douyin.com/video/7300000000000000001',
    title: '抖音视频',
    author: '作者',
  })
  assert.equal(cardCalled, false)
  assert.equal(dy.kind, 'text')
  assert.match(dy.text, /抖音视频/)
  assert.match(dy.text, /https:\/\/www\.douyin\.com\/video\/7300000000000000001/)
  assert.equal(plain.video({}).title, '（无标题视频）')
})

test('presenter.video：拒绝 javascript:/data:/带凭据 URL，不进入文本', () => {
  const p = createPresenter({ card: () => ({}) })
  const bad = p.video({ site: 'bili', title: '坏链接', url: 'javascript:alert(1)' })
  assert.equal(bad.kind, 'text')
  assert.equal(bad.url, '')
  assert.equal(bad.text.includes('javascript'), false)

  const bad2 = p.video({ site: 'bili', title: '带凭据', url: 'https://user:' + 'secret' + '@www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(bad2.url, '')
  const bad3 = p.video({ site: 'douyin', title: 'data 链接', url: 'data:text/html,hi' })
  assert.equal(bad3.url, '')
})

test('presenter.text：经 plain 包装并清洗不可信文本', () => {
  const p = createPresenter({ plain: (text) => ({ type: 'text', text }) })
  const out = p.text('你好\u0000<script>x</script>\u202e世界')
  assert.equal(out.type, 'text')
  assert.equal(/[<>]/.test(out.text), false)
  assert.equal(out.text.includes('\u202e'), false)
  assert.match(out.text, /你好/)
  assert.match(out.text, /世界/)
})

test('presenter.approvalCard：含单号/动作/对象/内容/北京时间到期；不可信内容被清洗', () => {
  const p = createPresenter()
  const job = {
    id: 'job-001',
    action: 'comment',
    target: { site: 'bili', bvid: 'BV1xx411c7mD', url: 'https://www.bilibili.com/video/BV1xx411c7mD' },
    payload: { text: '不错的视频\u202e<script>alert(1)</script>' + '哈'.repeat(400) },
    expiresAt: Date.UTC(2026, 11, 19, 10, 30, 0),
  }
  const card = p.approvalCard(job)
  assert.equal(card.kind, 'approval')
  assert.equal(card.jobId, 'job-001')
  assert.match(card.text, /待主人确认/)
  assert.match(card.text, /单号：job-001/)
  assert.match(card.text, /动作：评论/)
  assert.match(card.text, /对象：B 站 · BV BV1xx411c7mD · https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
  assert.match(card.text, /内容：不错的视频/)
  assert.match(card.text, /到期：2026-12-19 18:30（北京时间）/)
  assert.equal(/[<>]/.test(card.text), false)
  assert.equal(card.text.includes('\u202e'), false)
  assert.ok(card.text.length < 500)
  assert.throws(() => p.approvalCard(null), (e) => e.code === 'INVALID_INPUT')
  assert.match(p.approvalCard({ id: 'j2', action: 'weirdAction', target: 'x' }).text, /动作：weirdAction/)
  assert.match(p.approvalCard({ id: 'j3', action: 'like', target: 'x' }).text, /动作：点赞/)
})

test('fix9 V8-5 video 封面展示版脱敏：sign/w_rid/wts/token 等参数掩码，普通封面与卡片同净', () => {
  const p = createPresenter({ card: (c) => ({ ...c }) })
  const out = p.video({
    site: 'bili', title: '标题', url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    cover: 'https://i0.hdslb.com/cover.jpg?sign=abcdef1234&w_rid=xyz9876&wts=1720000000',
    covers: ['https://i0.hdslb.com/a.jpg?token=tk9abc123', 'https://i0.hdslb.com/plain.jpg'],
  })
  for (const leak of ['abcdef1234', 'xyz9876', '1720000000', 'tk9abc123']) {
    assert.equal(JSON.stringify(out).includes(leak), false, '展示输出不得残留：' + leak)
  }
  assert.ok(out.cover.includes('***'), 'cover 应为脱敏版')
  assert.equal(out.covers.includes('https://i0.hdslb.com/plain.jpg'), true, '普通封面保留')
  assert.equal(out.covers.length, 2)
  assert.equal(JSON.stringify(out.card).includes('abcdef1234'), false, '交给卡片的封面同净')
})

test('fix9 V8-6 approvalCard 文本与目标 redactText：手机/凭据/签名参数不原样，jobId 与标签原样', () => {
  const p = createPresenter()
  const card = p.approvalCard({
    id: 'job-p9',
    action: 'comment',
    target: {
      site: 'bili', bvid: 'BV1xx411c7mD',
      url: 'https://www.bilibili.com/video/BV1xx411c7mD?sign=abcdef1234&t=1',
      note: '联系 13800138000',
    },
    payload: { text: '我的手机 13800138000，Cookie: ck9abc123; token=tk9abc123' },
    expiresAt: Date.UTC(2026, 11, 19, 10, 30, 0),
  })
  assert.equal(card.kind, 'approval')
  assert.equal(card.jobId, 'job-p9')
  for (const leak of ['13800138000', 'ck9abc123', 'tk9abc123', 'abcdef1234']) {
    assert.equal(card.text.includes(leak), false, '审批单文本不得残留：' + leak)
  }
  assert.ok(card.text.includes('***'))
  assert.match(card.text, /单号：job-p9/)
  assert.match(card.text, /动作：评论/)
  assert.match(card.text, /内容：/)
})
