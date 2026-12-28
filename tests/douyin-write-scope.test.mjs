// 2026-12-28 抖音视频页改版：/video/<id> 独立页没有 feed-active-video 了，点赞/收藏 25 次全卡在「没确认到是这条视频」。
// 这里用极简假 DOM 真跑页面快照脚本，确认新结构能认出作用域和按钮状态；再测适配器对「按钮收起」走页面内点击。
import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { buildSnapshotScript, buildClickAwaitScript } from '../lib/adapters/douyin-write/scripts.mjs'
import { SELECTORS } from '../lib/adapters/douyin-write/selectors.mjs'

const VID = '7723800713821928950'

/** 假元素：按「选择器原文」查子元素（脚本里用到的选择器都是固定串，够用）。 */
function el({ attrs = {}, size = [100, 40], display = 'block', text = '', kids = {} } = {}) {
  return {
    attrs, size, display, text, kids,
    getAttribute(k) { return k in this.attrs ? this.attrs[k] : null },
    getBoundingClientRect() { return { width: this.size[0], height: this.size[1], top: 0, left: 0 } },
    querySelectorAll(sel) { return this.kids[sel] || [] },
    querySelector(sel) { return (this.kids[sel] || [])[0] || null },
    get innerText() { return this.text },
  }
}

function runSnapshot({ url, docKids }) {
  const u = new URL(url)
  const document = { title: '抖音', body: { innerText: '' }, querySelectorAll: (s) => docKids[s] || [], querySelector: (s) => (docKids[s] || [])[0] || null }
  const ctx = { document, location: { href: url, pathname: u.pathname }, window: { getComputedStyle: (e) => ({ display: e.display, visibility: 'visible', opacity: '1' }) } }
  return vm.runInNewContext(buildSnapshotScript({ awemeId: VID, secUid: null, want: 'like', selectors: SELECTORS }), ctx)
}

/** 2026-12-28 实号结构：唯一 video-detail；沉浸模式下互动区 display:none，按钮 0×0；状态在 data-e2e-state。 */
function detailPage({ digg = 'video-player-no-digged', collect = 'video-player-no-collect', details = 1, size = [0, 0] } = {}) {
  const diggEl = el({ attrs: { 'data-e2e': 'video-player-digg', 'data-e2e-state': digg, class: 'xYz12abc' }, size })
  const colEl = el({ attrs: { 'data-e2e': 'video-player-collect', 'data-e2e-state': collect, class: 'q8Wm3Lk' }, size })
  const detail = el({ attrs: { 'data-e2e': 'video-detail' }, size: [1128, 1469], kids: { [SELECTORS.like[0]]: [diggEl], [SELECTORS.collect[0]]: [colEl] } })
  return { '[data-e2e="video-detail"]': Array.from({ length: details }, () => detail) }
}

test('新版视频页：唯一 video-detail 当作用域，收起的点赞/收藏按钮也能认出「没点过」', () => {
  const f = runSnapshot({ url: `https://www.douyin.com/video/${VID}`, docKids: detailPage() })
  assert.equal(f.video.scope, true)
  assert.equal(f.video.scopeKind, 'detail')
  assert.equal(f.video.scopeSelector, '[data-e2e="video-detail"]')
  assert.deepEqual({ ...f.like }, { found: true, state: 'no', selector: SELECTORS.like[0], hidden: true })
  assert.equal(f.collect.state, 'no')
  assert.equal(f.collect.hidden, true)
})

test('新版视频页：data-e2e-state 已赞/已收藏 → yes；按钮可见时 hidden=false', () => {
  const f = runSnapshot({ url: `https://www.douyin.com/video/${VID}`, docKids: detailPage({ digg: 'video-player-digged', collect: 'video-player-collect', size: [48, 48] }) })
  assert.equal(f.like.state, 'yes')
  assert.equal(f.like.hidden, false)
  assert.equal(f.collect.state, 'yes')
})

test('不是目标视频的地址、或页面上有两个详情容器：不认作用域（宁可不点）', () => {
  assert.equal(runSnapshot({ url: 'https://www.douyin.com/video/1234567890123456789', docKids: detailPage() }).video.scope, false)
  assert.equal(runSnapshot({ url: `https://www.douyin.com/video/${VID}`, docKids: detailPage({ details: 2 }) }).video.scope, false)
  const f = runSnapshot({ url: `https://www.douyin.com/user/self?modal_id=${VID}`, docKids: detailPage() })
  assert.equal(f.video.scope, true, '弹窗地址 modal_id=<id> 也算目标视频')
})

test('旧版 feed-active-video 仍然优先，作用域选择器带 vid', () => {
  const diggEl = el({ attrs: { 'data-e2e': 'video-player-digg', class: 'video-player-no-digged' } })
  const feed = el({ attrs: { 'data-e2e': 'feed-active-video', 'data-e2e-vid': VID }, kids: { [SELECTORS.like[0]]: [diggEl] } })
  const f = runSnapshot({ url: `https://www.douyin.com/video/${VID}`, docKids: { '[data-e2e="feed-active-video"]': [feed], ...detailPage() } })
  assert.equal(f.video.scopeKind, 'feed')
  assert.equal(f.video.scopeSelector, `[data-e2e="feed-active-video"][data-e2e-vid="${VID}"]`)
  assert.equal(f.like.state, 'no')
  assert.equal(f.like.hidden, false)
})

test('页面内点击脚本只在作用域里找按钮', async () => {
  let clicked = 0
  const btn = { click() { clicked++ }, scrollIntoView() {} }
  const scope = { querySelector: (s) => (s === SELECTORS.like[0] ? btn : null) }
  const document = { querySelector: (s) => (s === '[data-e2e="video-detail"]' ? scope : null) }
  const window = {}
  const ctx = { document, window, setTimeout, clearTimeout, Promise, location: { href: '' } }
  const miss = await vm.runInNewContext(buildClickAwaitScript({ selector: SELECTORS.like[0], scope: '[data-e2e="nope"]', endpoints: ['/commit/item/digg/'], timeoutMs: 10 }), ctx)
  assert.equal(miss.clicked, false)
  assert.equal(miss.reason, 'element-not-found')
  assert.equal(clicked, 0)
})
