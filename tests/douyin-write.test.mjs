/**
 * W12 · 抖音写适配离线测试（tests/douyin-write.test.mjs）。
 * 全部离线：假 platformAccounts + 自己的假页面；不联网、不读真实 cookie/浏览器资料、不登录、不操作实号。
 *
 * 假页面的约定：page.evaluate(script) 按脚本头部的 /*fish-write:<op>* / 与 base64 参数标记分派，
 * 模拟真实页面脚本的返回形状。适配器发出的 evaluate 次数、点击次数都在 ops/clickCalls 里精确断言，
 * 用来证明「没有内部重试、点一次就停」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  createDouyinWrite, ALL_ACTIONS, UNSUPPORTED_ACTIONS, DEFAULT_ACTIONS, EXPERIMENTAL_ACTIONS,
  FAILURE_KINDS, KIND_TO_CODE, SELECTORS, ENDPOINTS, videoUrl, userUrl, mentionNoticeUrl,
} from '../lib/adapters/douyin-write.mjs'
import * as scripts from '../lib/adapters/douyin-write/scripts.mjs'
import { fail, classifyGuard, classifyResponse, classifyThrown, classifyBlocked, parseResponseJson } from '../lib/adapters/douyin-write/classify.mjs'
import { validateReplyText, normalizeMention, buildDraft } from '../lib/adapters/douyin-write/notices.mjs'
import { PLATFORM_FAILURE_CODES } from '../lib/fallback/index.mjs'
import { fakePlatformAccounts, fakeClock } from './helpers/fakes.mjs'

const VIDEO_ID = '7123456789012345678'
const VIDEO_ID2 = '7123456789012345679'
const SEC_UID = 'MS4wLjABAAAAfishTestSecUid123'
const VIDEO = { site: 'douyin', awemeId: VIDEO_ID }
const USER = { site: 'douyin', secUid: SEC_UID }

/* ───────────────────────── 假页面 ───────────────────────── */

function decodeScript(script) {
  const m = /^\/\*fish-write:([a-z-]+)\*\/\n\/\*args:([A-Za-z0-9+/=]+)\*\//.exec(script)
  if (!m) throw new Error('bad script marker: ' + String(script).slice(0, 80))
  return { op: m[1], arg: JSON.parse(Buffer.from(m[2], 'base64').toString('utf8')) }
}

function okBody(extra = {}) {
  return JSON.stringify({ status_code: 0, status_msg: 'ok', ...extra })
}

function makeResponse(over = {}) {
  return { status: 200, headers: {}, bodyText: okBody(), ...over }
}

/** 模拟抖音页面的假对象（同一场景多轮快照用可变闭包状态）。 */
function fakeDouyin(opt = {}) {
  const st = {
    url: opt.url ?? 'https://www.douyin.com/',
    guard: { captcha: false, sms: false, risk: false, rate: false, login: false, restricted: false, signedIn: true, ...(opt.guard || {}) },
    videoScope: opt.videoScope ?? true,
    like: { found: true, state: 'no', selector: SELECTORS.like[0], ...(opt.like || {}) },
    collect: { found: true, state: 'no', selector: SELECTORS.collect[0], ...(opt.collect || {}) },
    commentIcon: opt.commentIcon ?? true,
    commentOpen: opt.commentOpen ?? false,
    editorAfterOpen: opt.editorAfterOpen ?? true,
    editorAfterReply: opt.editorAfterReply ?? true,
    panelClicked: false,
    replyMode: false,
    editorText: opt.editorText ?? '',
    sendFound: opt.sendFound ?? true,
    reply: { found: true, reason: '', selector: '[data-fish-w="reply"]', ...(opt.reply || {}) },
    noticeEntry: opt.noticeEntry ?? true,
    noticeRow: opt.noticeRow ?? true,
    atNames: opt.atNames ?? [],
    lastAt: '',
    mentions: [],
    replyLost: opt.replyLost ?? false,
    boxOnly: opt.boxOnly ?? false,
    follow: { found: true, state: 'no', selector: SELECTORS.followBtn[0], ...(opt.follow || {}) },
    timeouts: { digg: false, collect: false, publish: false, follow: false, ...(opt.timeouts || {}) },
    noFlip: { digg: false, collect: false, follow: false, ...(opt.noFlip || {}) },
    flipDelay: { digg: 0, ...(opt.flipDelay || {}) },
    pendingFlip: null,
    responses: { ...(opt.responses || {}) },
    postClickGuard: { ...(opt.postClickGuard || {}) },
    insertMismatch: opt.insertMismatch ?? false,
    inputWrong: opt.inputWrong ?? false,
    throwOn: { ...(opt.throwOn || {}) },
    clickReturnsFalse: opt.clickReturnsFalse ?? false,
    clickThrows: opt.clickThrows ?? false,
    notice: opt.notice,
    onGoto: opt.onGoto,
  }
  const ops = []
  const clickCalls = []
  const inserted = []
  const evalScripts = []

  function currentKind(arg) {
    const ends = arg.endpoints || []
    if (ends.some((e) => e.includes('/commit/item/digg/'))) return 'digg'
    if (ends.some((e) => e.includes('/aweme/v1/web/aweme/collect/'))) return 'collect'
    if (ends.some((e) => e.includes('/comment/publish'))) return 'publish'
    if (ends.some((e) => e.includes('/commit/follow/user/') || e.includes('/relation/follow/'))) return 'follow'
    return 'other'
  }

  async function doAwait(arg) {
    const kind = currentKind(arg)
    if (kind === 'other') throw new Error('假页面没见过的端点：' + JSON.stringify(arg.endpoints))
    if (kind === 'publish') st.editorText = ''
    const timeout = st.timeouts[kind] === true
    if (timeout) {
      const pg = st.postClickGuard[kind]
      if (pg) Object.assign(st.guard, pg)
      return { got: false, timeout: true }
    }
    const resp = st.responses[kind] || (kind === 'publish'
      ? makeResponse({ bodyText: okBody({ comment: { cid: '9001' } }) })
      : makeResponse())
    let sc = null
    try { sc = JSON.parse(resp.bodyText).status_code } catch { sc = null }
    if (sc === 0) {
      if (kind === 'digg' && st.noFlip.digg !== true) {
        if ((st.flipDelay.digg || 0) > 0) st.pendingFlip = { key: 'like', left: st.flipDelay.digg }
        else st.like.state = 'yes'
      }
      if (kind === 'collect' && st.noFlip.collect !== true) st.collect.state = 'yes'
      if (kind === 'follow' && st.noFlip.follow !== true) st.follow.state = st.follow.state === 'yes' ? 'no' : 'yes'
    }
    return { got: true, response: resp }
  }

  const page = {
    async goto(url) {
      ops.push({ op: 'goto', arg: url })
      st.url = url
      if (st.onGoto) st.onGoto(url, st)
      if (st.throwOn.goto) throw st.throwOn.goto
    },
    async evaluate(script) {
      const { op, arg } = decodeScript(script)
      ops.push({ op, arg })
      evalScripts.push(script)
      if (st.throwOn[op]) throw st.throwOn[op]
      switch (op) {
        case 'snapshot': {
          if (st.pendingFlip) {
            st.pendingFlip.left -= 1
            if (st.pendingFlip.left <= 0) { st[st.pendingFlip.key].state = 'yes'; st.pendingFlip = null }
          }
          const m = /\/video\/(\d+)/.exec(st.url)
          const onVideo = m ? m[1] : null
          const editorVisible = st.replyMode ? st.editorAfterReply : (st.commentOpen || (st.panelClicked && st.editorAfterOpen))
          const editorSelector = '.comment-input-inner-container [contenteditable="true"]'
          return {
            url: st.url,
            title: '',
            guard: { ...st.guard },
            video: { scope: st.videoScope && !!onVideo, ids: onVideo ? [onVideo] : [], ...(opt.scopeSelector && onVideo ? { scopeKind: 'detail', scopeSelector: opt.scopeSelector } : {}) },
            like: { found: st.like.found, state: st.like.state, selector: st.like.found ? st.like.selector : null, hidden: st.like.hidden === true },
            collect: { found: st.collect.found, state: st.collect.state, selector: st.collect.found ? st.collect.selector : null, hidden: st.collect.hidden === true },
            comment: {
              iconFound: st.commentIcon,
              iconSelector: st.commentIcon ? SELECTORS.commentIcon[0] : null,
              editorFound: editorVisible,
              editorSelector: editorVisible ? editorSelector : null,
              editorText: st.editorText,
              editorEmpty: st.editorText === '',
              listFound: editorVisible || st.panelClicked,
              ...(st.boxOnly && !editorVisible ? { containerFound: true, containerSelector: '.comment-input-inner-container' } : {}),
            },
            user: {
              secUid: (/\/user\/([^/?#]+)/.exec(st.url) || [])[1] || null,
              followBtn: { found: st.follow.found, state: st.follow.state, selector: st.follow.found ? st.follow.selector : null, text: '' },
            },
          }
        }
        case 'click': {
          if (st.clickReturnsFalse) return { clicked: false, reason: 'not-visible' }
          if (String(arg.selector).includes('feed-comment-icon')) st.panelClicked = true
          onClicked(arg.selector)
          return { clicked: true }
        }
        case 'mark-send':
          return { found: st.sendFound, selector: st.sendFound ? '[data-fish-w="send"]' : null, via: 'text' }
        case 'mark-reply': {
          if (arg.step === 'entry') return st.noticeEntry ? { found: true, selector: '[data-fish-w="notice"]' } : { found: false, reason: 'notice-entry-not-found' }
          if (arg.step === 'row') return st.noticeRow ? { found: true, selector: '[data-fish-w="notice-row"]' } : { found: false, reason: 'notice-not-found' }
          if (arg.step === 'at') {
            if (!st.atNames.includes(arg.name)) return { found: false, reason: 'at-user-not-found' }
            st.lastAt = arg.name
            return { found: true, selector: '[data-fish-w="at"]' }
          }
          return { found: st.reply.found, reason: st.reply.reason, selector: st.reply.found ? st.reply.selector : null }
        }
        case 'insert': {
          if (st.insertMismatch) { st.editorText = '别的字'; return { found: true, textNow: '别的字', matched: false, via: 'fallback' } }
          st.editorText = arg.text
          return { found: true, textNow: arg.text, matched: true, via: 'execCommand' }
        }
        case 'read-editor':
          return arg.detail
            ? { found: true, text: st.editorText, mentions: [...st.mentions], replyTo: st.replyMode && !st.replyLost ? '回复@小鱼崽: 原话' : '' }
            : { found: true, text: st.editorText }
        case 'clear-editor':
          st.editorText = ''
          return { cleared: true, text: '' }
        case 'arm':
          return { armed: true }
        case 'await':
          return doAwait(arg)
        case 'click-await':
          return { clicked: true, ...(await doAwait(arg)) }
        case 'notices':
          return st.notice ?? { status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 0, notice_list_v2: [] }) }
        default:
          throw new Error('假页面没见过的脚本 op：' + op)
      }
    },
  }

  if (opt.withClick) {
    page.click = async (selector) => {
      clickCalls.push(selector)
      ops.push({ op: 'page.click', arg: selector })
      if (st.clickThrows) throw new Error('click helper failed')
      if (String(selector).includes('feed-comment-icon')) st.panelClicked = true
      onClicked(selector)
    }
  }
  if (opt.withInput) {
    page.insertText = async (text) => {
      inserted.push(text)
      st.editorText = st.inputWrong ? '输入法给错了字' : st.editorText + text
    }
  }
  function onClicked(selector) {
    if (selector === '[data-fish-w="reply"]') st.replyMode = true
    if (String(selector).includes('comment-input-inner-container')) st.panelClicked = true
    if (selector === '[data-fish-w="notice-row"]') st.url = `https://www.douyin.com/user/self?modal_id=${VIDEO_ID}`
    if (selector === '[data-fish-w="at"]') st.mentions.push(`@${st.lastAt}`)
  }
  return { page, st, ops, clickCalls, inserted, evalScripts }
}

function makeWriter(opt = {}) {
  const fake = opt.fake || fakeDouyin(opt.page || {})
  const clock = fakeClock()
  const accounts = opt.accounts || fakePlatformAccounts({ page: fake.page })
  const deps = {
    platformAccounts: accounts,
    clock,
    sleep: async () => {},
    pollMs: 10,
    openWaitMs: 50,
    editorWaitMs: 30,
    confirmWaitMs: 30,
    responseTimeoutMs: 100,
    ...(opt.deps || {}),
  }
  const writer = createDouyinWrite(deps)
  return { writer, fake, accounts, clock, deps }
}

function opNames(fake) {
  return fake.ops.map((o) => o.op)
}

function countOp(fake, name) {
  return fake.ops.filter((o) => o.op === name).length
}

function withPageCount(accounts) {
  return accounts.calls.filter((c) => c[0] === 'withPage').length
}

const LIKE_INTENT = { action: 'like', target: VIDEO, requestId: 'req-like-1' }
const FAV_INTENT = { action: 'favorite', target: VIDEO, requestId: 'req-fav-1' }
const COMMENT_INTENT = { action: 'comment', target: VIDEO, payload: { text: ' 好可爱的一条视频！\n下次还来 ' }, requestId: 'req-comment-1' }

/* ───────────────────────── 1. 形状与能力 ───────────────────────── */

test('默认只注册 like/favorite/comment 三个执行器；actions 保留六个且不含 coin/danmaku', () => {
  const w = createDouyinWrite({})
  const ex = w.executors()
  assert.deepEqual(Object.keys(ex).sort(), ['comment', 'favorite', 'like'])
  for (const k of Object.keys(ex)) {
    assert.equal(typeof ex[k].execute, 'function')
    assert.equal(ex[k].site, 'douyin')
  }
  assert.equal(typeof w.probe, 'function')
  for (const a of ['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment']) assert.ok(w.actions.includes(a), a)
  assert.ok(!w.actions.includes('coin'))
  assert.ok(!w.actions.includes('danmaku'))
  assert.ok(!w.actions.includes('reply'))
  assert.deepEqual([...UNSUPPORTED_ACTIONS], ['coin', 'danmaku'])
  assert.deepEqual([...DEFAULT_ACTIONS], ['like', 'favorite', 'comment'])
  assert.deepEqual([...EXPERIMENTAL_ACTIONS], ['follow', 'unfollow', 'replyComment'])
  assert.deepEqual(Object.keys(ex).filter((k) => k === 'coin' || k === 'danmaku'), [])
})

test('实验默认关：follow/unfollow/replyComment 的 probe 为 false（missing-entry/PLATFORM_UNSUPPORTED），executors 不注册', () => {
  const w = createDouyinWrite({})
  for (const a of EXPERIMENTAL_ACTIONS) {
    const r = w.probe(a, a === 'follow' || a === 'unfollow' ? USER : VIDEO)
    assert.equal(r.supported, false, a)
    assert.equal(r.kind, 'missing-entry', a)
    assert.equal(r.code, 'PLATFORM_UNSUPPORTED', a)
    assert.match(r.reason, /实号验证/)
    assert.equal(w.probe(a, { site: 'douyin', awemeId: VIDEO_ID, secUid: SEC_UID }).supported, false)
  }
  const ex = w.executors()
  assert.equal(ex.follow, undefined)
  assert.equal(ex.unfollow, undefined)
  assert.equal(ex.replyComment, undefined)
  assert.deepEqual(w.experimental, { follow: false, unfollow: false, replyComment: false })
})

test('deps.experimental / config 开启实验：注册全部六个（仍无 coin/danmaku），probe 支持', () => {
  const w = createDouyinWrite({ experimental: true })
  const ex = w.executors()
  assert.deepEqual(Object.keys(ex).sort(), ['comment', 'favorite', 'follow', 'like', 'replyComment', 'unfollow'])
  assert.ok(!('coin' in ex) && !('danmaku' in ex))
  assert.deepEqual(w.probe('follow', USER), { supported: true, action: 'follow' })
  assert.deepEqual(w.probe('unfollow', USER), { supported: true, action: 'unfollow' })
  assert.deepEqual(w.probe('replyComment', VIDEO), { supported: true, action: 'replyComment' })
  // 仍不支持的动作恒 false
  assert.equal(w.probe('coin', VIDEO).supported, false)
  assert.equal(w.probe('danmaku', VIDEO).supported, false)
  // 只开一部分：config.douyinWrite.experimental 对象
  const w2 = createDouyinWrite({ config: { douyinWrite: { experimental: { follow: true } } } })
  assert.deepEqual(Object.keys(w2.executors()).sort(), ['comment', 'favorite', 'follow', 'like'])
  assert.equal(w2.probe('unfollow', USER).supported, false)
  assert.equal(w2.probe('replyComment', VIDEO).supported, false)
  // 平铺配置键
  const w3 = createDouyinWrite({ config: { douyinWriteExperimentalReply: true } })
  assert.deepEqual(Object.keys(w3.executors()).sort(), ['comment', 'favorite', 'like', 'replyComment'])
  assert.ok(!('follow' in w3.executors()))
  // config.douyinWriteExperimentalFollow 会同时打开 follow/unfollow？只开 follow；unfollow 单独开
  const w4 = createDouyinWrite({ config: { douyinWriteExperimentalFollow: true, douyinWriteExperimentalUnfollow: true } })
  assert.ok('follow' in w4.executors() && 'unfollow' in w4.executors())
  assert.ok(!('replyComment' in w4.executors()))
})

test('probe：coin/danmaku 恒 supported:false（unsupported/PLATFORM_UNSUPPORTED），不受实验开关影响，永不进 executors', async () => {
  for (const deps of [{}, { experimental: true }]) {
    const w = createDouyinWrite(deps)
    for (const a of ['coin', 'danmaku']) {
      const r = w.probe(a, VIDEO)
      assert.equal(r.supported, false)
      assert.equal(r.kind, 'unsupported')
      assert.equal(r.code, 'PLATFORM_UNSUPPORTED')
      assert.ok(typeof r.reason === 'string' && r.reason.length > 0)
      assert.equal(w.executors()[a], undefined)
      // 即使硬把 action 塞进已注册的 execute，也必须明确拒绝、不碰账号服务
      const accounts = fakePlatformAccounts({ page: fakeDouyin().page })
      const ww = createDouyinWrite({ platformAccounts: accounts })
      const res = await ww.executors().like.execute({ action: a, target: VIDEO, payload: {} })
      assert.equal(res.ok, false)
      assert.equal(res.code, 'PLATFORM_UNSUPPORTED')
      assert.equal(res.definitelyNotSent, true)
      assert.equal(res.uncertain, undefined)
      assert.equal(accounts.calls.length, 0)
    }
  }
})

test('probe：只做静态校验，不碰 page / platformAccounts；非法动作与目标返回 supported:false', () => {
  const accounts = fakePlatformAccounts({ page: fakeDouyin().page })
  const w = createDouyinWrite({ platformAccounts: accounts })
  assert.deepEqual(w.probe('like', VIDEO), { supported: true, action: 'like' })
  assert.deepEqual(w.probe('like', { awemeId: VIDEO_ID }), { supported: true, action: 'like' })
  assert.deepEqual(w.probe('like', { site: '抖音', url: `https://www.douyin.com/video/${VIDEO_ID}` }), { supported: true, action: 'like' })
  assert.deepEqual(w.probe('like', { url: `https://www.douyin.com/video/${VIDEO_ID}?from=web` }), { supported: true, action: 'like' })
  assert.deepEqual(w.probe('like', { url: `https://www.douyin.com/discover?modal_id=${VIDEO_ID}` }), { supported: true, action: 'like' })
  assert.deepEqual(w.probe('favorite', { awemeId: 7123456789012 }), { supported: true, action: 'favorite' })
  assert.deepEqual(w.probe('comment', VIDEO), { supported: true, action: 'comment' })
  // 非法：站点 / 协议 / 域名 / 短链 / 编号 / 不一致 / 未知动作
  for (const t of [
    { site: 'bili', awemeId: VIDEO_ID },
    { url: `http://www.douyin.com/video/${VIDEO_ID}` },
    { url: 'https://v.douyin.com/abc123/' },
    { url: `https://www.bilibili.com/video/${VIDEO_ID}` },
    { url: 'https://www.douyin.com/video/123' },
    { awemeId: '71234abc' },
    { awemeId: VIDEO_ID, url: `https://www.douyin.com/video/${VIDEO_ID2}` },
    { awemeId: 71234567890123456789 },
    {},
    null,
    'not-an-object',
  ]) {
    const r = w.probe('like', t)
    assert.equal(r.supported, false, JSON.stringify(t))
    assert.equal(r.kind, 'invalid', JSON.stringify(t))
    assert.equal(r.code, 'INVALID_INPUT', JSON.stringify(t))
    assert.ok(r.reason.length > 0)
  }
  const unknown = w.probe('share', VIDEO)
  assert.equal(unknown.supported, false)
  assert.equal(unknown.code, 'PLATFORM_UNSUPPORTED')
  // 实验开启时非法目标同样 invalid
  const wx = createDouyinWrite({ experimental: true })
  for (const t of [{}, { uid: 12345 }, { secUid: 'short' }, { url: 'https://www.douyin.com/user/short' }, { secUid: SEC_UID, url: 'https://www.douyin.com/user/MS4wLjABAAAAotherOther99' }]) {
    const r = wx.probe('follow', t)
    assert.equal(r.supported, false, JSON.stringify(t))
    assert.equal(r.kind, 'invalid')
  }
  assert.equal(wx.probe('follow', { url: `https://www.douyin.com/user/${SEC_UID}?x=1` }).supported, true)
  // 全程没有碰账号服务
  assert.equal(accounts.calls.length, 0)
})

/* ───────────────────────── 2. 失败码 / 脚本静态 ───────────────────────── */

test('失败码与 fallback 的 PLATFORM_FAILURE_CODES 对齐；七类失败齐全；时间/unknown 语义正确', () => {
  assert.deepEqual([...FAILURE_KINDS], ['captcha', 'login', 'missing-entry', 'risk', 'timeout', 'unknown', 'rejected'])
  for (const kind of [...FAILURE_KINDS.filter((k) => k !== 'unknown'), 'unsupported', 'unavailable']) {
    // 确定未发必须显式 stage:'pre'（点击/发请求之前）
    const r = fail(kind, '原因', { stage: 'pre' })
    assert.equal(r.ok, false, kind)
    assert.equal(r.definitelyNotSent, true, kind)
    assert.equal(r.uncertain, undefined, kind)
    assert.equal(r.kind, kind)
    assert.match(r.code, /^[A-Za-z][A-Za-z0-9_]{0,39}$/, kind)
    assert.ok(r.code in PLATFORM_FAILURE_CODES, `${kind} -> ${r.code} 不在 PLATFORM_FAILURE_CODES`)
  }
  // 缺省 stage（不传/非 pre）：按 post 保守，即使 kind 是 captcha/timeout 也一律 unknown/UNKNOWN_SENT
  for (const kind of [...FAILURE_KINDS.filter((k) => k !== 'unknown'), 'unsupported', 'unavailable', 'invalid', 'target']) {
    for (const r of [fail(kind, '缺省阶段'), fail(kind, '阶段不是 pre', { stage: '' }), fail(kind, '阶段拼错', { stage: 'click' })]) {
      assert.equal(r.ok, false, kind)
      assert.equal(r.uncertain, true, kind)
      assert.equal(r.definitelyNotSent, false, kind)
      assert.equal(r.kind, 'unknown', kind)
      assert.equal(r.code, 'UNKNOWN_SENT', kind)
    }
  }
  // 限流也是风控类，但用更精确的 code
  const rate = fail('risk', '太快了', { code: 'PLATFORM_RATE_LIMITED', stage: 'pre' })
  assert.equal(rate.code, 'PLATFORM_RATE_LIMITED')
  assert.equal(rate.kind, 'risk')
  assert.ok(rate.code in PLATFORM_FAILURE_CODES)
  // 点击前的超时：确定未发，用 PLATFORM_UNAVAILABLE（fallback 归 blocked，不会说成 unknown）
  const pre = fail('timeout', '没发出去', { stage: 'pre' })
  assert.equal(pre.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(pre.definitelyNotSent, true)
  assert.equal(pre.uncertain, undefined)
  assert.notEqual(PLATFORM_FAILURE_CODES[pre.code], 'unknown')
  // 点击后（sent:true 或 stage:'post'）：一律 unknown/UNKNOWN_SENT + uncertain:true + definitelyNotSent:false，
  // 不再把 kind 叫成 timeout，更不许说「没发出去」
  for (const r of [fail('timeout', '点过了', { sent: true }), fail('unknown', '没回执', { sent: true }), fail('unknown', '没回执'), fail('timeout', '点过了', { stage: 'post' }), fail('captcha', '点过了', { stage: 'post' }), fail('rejected', '点过了', { stage: 'post' }), fail('timeout', '缺省阶段'), fail('captcha', '缺省阶段'), fail('rejected', '缺省阶段')]) {
    assert.equal(r.ok, false)
    assert.equal(r.uncertain, true)
    assert.equal(r.definitelyNotSent, false)
    assert.equal(r.kind, 'unknown')
    assert.equal(r.code, 'UNKNOWN_SENT')
    assert.equal(PLATFORM_FAILURE_CODES[r.code], 'unknown')
  }
  // stage:'pre' 但 sent:true 同时给了：按已发保守
  const preSent = fail('risk', '又点过又说没点', { stage: 'pre', sent: true })
  assert.equal(preSent.kind, 'unknown')
  assert.equal(preSent.code, 'UNKNOWN_SENT')
  assert.equal(preSent.definitelyNotSent, false)
  assert.equal(preSent.uncertain, true)
  // 显式 stage:'pre'（点击/发请求之前的失败）才确定未发；超时归 PLATFORM_UNAVAILABLE
  const preGuard = fail('captcha', '还没点', { stage: 'pre' })
  assert.equal(preGuard.kind, 'captcha')
  assert.equal(preGuard.code, 'PLATFORM_VERIFY')
  assert.equal(preGuard.definitelyNotSent, true)
  assert.equal(preGuard.uncertain, undefined)
  const preTime = fail('timeout', '还没点', { stage: 'pre' })
  assert.equal(preTime.kind, 'timeout')
  assert.equal(preTime.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(preTime.definitelyNotSent, true)
  assert.equal(fail('invalid', '本地问题', { stage: 'pre' }).definitelyNotSent, true)
  // 本地校验/目标不可用不属于平台失败码（不降级）
  for (const kind of ['invalid', 'target']) {
    const r = fail(kind, '本地问题', { stage: 'pre' })
    assert.equal(r.definitelyNotSent, true)
    assert.ok(!(r.code in PLATFORM_FAILURE_CODES), `${kind} 不应触发降级`)
  }
  // 缺省 stage 时本地失败同样按 post 保守成 unknown（不再自称确定未发）
  for (const kind of ['invalid', 'target']) {
    const r = fail(kind, '本地问题')
    assert.equal(r.definitelyNotSent, false)
    assert.equal(r.uncertain, true)
    assert.equal(r.code, 'UNKNOWN_SENT')
  }
  assert.equal(KIND_TO_CODE.captcha, 'PLATFORM_VERIFY')
  assert.equal(KIND_TO_CODE.login, 'PLATFORM_LOGIN')
  assert.equal(KIND_TO_CODE['missing-entry'], 'PLATFORM_NO_UI')
  assert.equal(KIND_TO_CODE.risk, 'PLATFORM_RESTRICTED')
  assert.equal(KIND_TO_CODE.unknown, 'UNKNOWN_SENT')
  assert.equal(KIND_TO_CODE.rejected, 'PLATFORM_REFUSED')
  assert.equal(KIND_TO_CODE.unsupported, 'PLATFORM_UNSUPPORTED')
})

test('classifyGuard（点击前 pre 口径）：风控/限流优先于验证，验证优先于登录；classifyBlocked 映射 withPage 状态', () => {
  assert.equal(classifyGuard({}, 'pre'), null)
  assert.equal(classifyGuard(null, 'pre'), null)
  const cases = [
    [{ captcha: true }, 'captcha', 'PLATFORM_VERIFY'],
    [{ sms: true }, 'captcha', 'PLATFORM_VERIFY'],
    [{ captcha: true, sms: true }, 'captcha', 'PLATFORM_VERIFY'],
    [{ risk: true }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ restricted: true }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ rate: true }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ login: true }, 'login', 'PLATFORM_LOGIN'],
    [{ rate: true, captcha: true }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ risk: true, captcha: true }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ captcha: true, login: true }, 'captcha', 'PLATFORM_VERIFY'],
  ]
  for (const [guard, kind, code] of cases) {
    const r = classifyGuard(guard, 'pre')
    assert.equal(r.kind, kind, JSON.stringify(guard))
    assert.equal(r.code, code, JSON.stringify(guard))
    assert.equal(r.definitelyNotSent, true)
    assert.match(r.message, /[\u4e00-\u9fff]/)
  }
  assert.equal(classifyGuard({ sms: true }, 'pre').message.includes('短信'), true)
  assert.equal(classifyGuard({ captcha: true }, 'pre').message.includes('滑块'), true)
  assert.equal(classifyGuard({ rate: true }, 'pre').code, 'PLATFORM_RATE_LIMITED')
  assert.equal(classifyBlocked('verify', 'pre').code, 'PLATFORM_VERIFY')
  assert.equal(classifyBlocked('captcha', 'pre').code, 'PLATFORM_VERIFY')
  assert.equal(classifyBlocked('login', 'pre').code, 'PLATFORM_LOGIN')
  assert.equal(classifyBlocked('restricted', 'pre').code, 'PLATFORM_RESTRICTED')
  assert.equal(classifyBlocked('rate_limit', 'pre').code, 'PLATFORM_RATE_LIMITED')
  assert.equal(classifyBlocked('nonsense', 'pre'), null)
})

test('classifyGuard / classifyBlocked 点击之后（缺省 stage 或 post）：命中守卫一律 unknown/UNKNOWN_SENT 不确定，不再说确定未发', () => {
  for (const guard of [{ captcha: true }, { sms: true }, { risk: true }, { restricted: true }, { rate: true }, { login: true }]) {
    for (const r of [classifyGuard(guard), classifyGuard(guard, 'post')]) {
      assert.equal(r.ok, false, JSON.stringify(guard))
      assert.equal(r.kind, 'unknown', JSON.stringify(guard))
      assert.equal(r.code, 'UNKNOWN_SENT', JSON.stringify(guard))
      assert.equal(r.uncertain, true, JSON.stringify(guard))
      assert.equal(r.definitelyNotSent, false, JSON.stringify(guard))
      assert.match(r.detail, /^post-guard:/)
    }
  }
  assert.equal(classifyGuard({}), null)
  assert.equal(classifyGuard({}, 'post'), null)
  for (const s of ['verify', 'captcha', 'login', 'auth', 'restricted', 'risk', 'rate_limit', 'rate-limit']) {
    for (const r of [classifyBlocked(s), classifyBlocked(s, 'post')]) {
      assert.equal(r.kind, 'unknown', s)
      assert.equal(r.code, 'UNKNOWN_SENT', s)
      assert.equal(r.uncertain, true, s)
      assert.equal(r.definitelyNotSent, false, s)
      assert.match(r.detail, /^post-blocked:/)
    }
  }
  assert.equal(classifyBlocked('nonsense'), null)
})

test('classifyResponse（只读 pre 口径）：响应头/HTTP/非 JSON/status_code/status_msg 逐项分类', () => {
  const cases = [
    [{ status: 200, headers: { 'x-tt-verify-passport-decision': '1' }, bodyText: okBody() }, 'captcha', 'PLATFORM_VERIFY'],
    [{ status: 200, headers: { 'X-Vc-Bdturing-Parameters': 'x' }, bodyText: okBody() }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 401, headers: {}, bodyText: '' }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 403, headers: {}, bodyText: '' }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 429, headers: {}, bodyText: '' }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ status: 503, headers: {}, bodyText: '' }, 'unavailable', 'PLATFORM_UNAVAILABLE'],
    [{ status: 400, headers: {}, bodyText: '' }, 'rejected', 'PLATFORM_REFUSED'],
    [{ status: 200, headers: {}, bodyText: '' }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 200, headers: {}, bodyText: '<html>oops</html>' }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ foo: 1 }) }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 8, status_msg: 'x' }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2190008 }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '操作频繁，请稍后再试' }) }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '请先完成验证' }) }, 'captcha', 'PLATFORM_VERIFY'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '当前环境异常，存在风险' }) }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 12, status_msg: '请先登录' }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 3, status_msg: '评论已删除' }) }, 'rejected', 'PLATFORM_REFUSED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 0, comment: { cid: '1' } }) }, null, null],
  ]
  for (const [resp, kind, code] of cases) {
    const r = classifyResponse(resp, 'pre')
    if (kind === null) { assert.equal(r, null, JSON.stringify(resp)); continue }
    assert.equal(r.ok, false)
    assert.equal(r.kind, kind, JSON.stringify(resp))
    assert.equal(r.code, code, JSON.stringify(resp))
    assert.equal(r.definitelyNotSent, true)
    assert.equal(r.uncertain, undefined)
    assert.match(r.code, /^[A-Za-z][A-Za-z0-9_]{0,39}$/)
    assert.ok(r.code in PLATFORM_FAILURE_CODES || r.kind === 'unavailable')
  }
  const rejected = classifyResponse({ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 3, status_msg: '评论已删除' }) }, 'pre')
  assert.match(rejected.message, /评论已删除/)
  // parseResponseJson 兼容 response.json 与 bodyText
  assert.deepEqual(parseResponseJson({ json: { status_code: 0 } }), { status_code: 0 })
  assert.deepEqual(parseResponseJson({ bodyText: '{"a":1}' }), { a: 1 })
  assert.equal(parseResponseJson({ bodyText: '' }), null)
  assert.equal(parseResponseJson(null), null)
})

test('classifyResponse（已发出 post 或缺省）：只有明确拒单才确定未发；5xx/空体/非 JSON/缺 status_code 一律 unknown 不确定', () => {
  const ambiguous = [
    [{ status: 503, headers: {}, bodyText: '' }, 'http-503'],
    [{ status: 502, headers: {}, bodyText: '<html>bad gateway</html>' }, 'http-502'],
    [{ status: 500, headers: {}, bodyText: JSON.stringify({ status_code: 0 }) }, 'http-500'],
    [{ status: 200, headers: {}, bodyText: '' }, 'empty-body'],
    [{ status: 200, headers: {}, bodyText: '<html>oops</html>' }, 'non-json'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ foo: 1 }) }, 'no-status-code'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: null }) }, 'no-status-code'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 'x' }) }, 'no-status-code'],
  ]
  for (const [resp, detail] of ambiguous) {
    for (const r of [classifyResponse(resp), classifyResponse(resp, 'post')]) {
      assert.equal(r.ok, false, detail)
      assert.equal(r.kind, 'unknown', detail)
      assert.equal(r.code, 'UNKNOWN_SENT', detail)
      assert.equal(r.uncertain, true, detail)
      assert.equal(r.definitelyNotSent, false, detail)
      assert.equal(r.detail, detail)
    }
  }
  // 没拿到响应对象（缺省 post）：也是 unknown，不是 risk
  for (const r of [classifyResponse(null), classifyResponse(undefined), classifyResponse({}, 'post')]) {
    assert.equal(r.kind, 'unknown')
    assert.equal(r.code, 'UNKNOWN_SENT')
    assert.equal(r.uncertain, true)
    assert.equal(r.definitelyNotSent, false)
  }
  // 平台明确拒单/拦截的信号（拦截头、HTTP 401/403/429/4xx、非 0 业务 status_code）即使已发出也确定未发
  const refused = [
    [{ status: 200, headers: { 'x-tt-verify-passport-decision': '1' }, bodyText: okBody() }, 'captcha', 'PLATFORM_VERIFY'],
    [{ status: 200, headers: { 'X-Vc-Bdturing-Parameters': 'x' }, bodyText: okBody() }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 401, headers: {}, bodyText: '' }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 403, headers: {}, bodyText: '' }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 429, headers: {}, bodyText: '' }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ status: 400, headers: {}, bodyText: '' }, 'rejected', 'PLATFORM_REFUSED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 8, status_msg: 'x' }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2190008 }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '操作频繁，请稍后再试' }) }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '请先完成验证' }) }, 'captcha', 'PLATFORM_VERIFY'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '当前环境异常，存在风险' }) }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 12, status_msg: '请先登录' }) }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 3, status_msg: '评论已删除' }) }, 'rejected', 'PLATFORM_REFUSED'],
  ]
  for (const [resp, kind, code] of refused) {
    for (const r of [classifyResponse(resp), classifyResponse(resp, 'post')]) {
      assert.equal(r.ok, false, JSON.stringify(resp))
      assert.equal(r.kind, kind, JSON.stringify(resp))
      assert.equal(r.code, code, JSON.stringify(resp))
      assert.equal(r.definitelyNotSent, true, JSON.stringify(resp))
      assert.equal(r.uncertain, undefined, JSON.stringify(resp))
    }
  }
  assert.equal(classifyResponse({ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 0, comment: { cid: '1' } }) }), null)
  const rejected = classifyResponse({ status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 3, status_msg: '评论已删除' }) })
  assert.match(rejected.message, /评论已删除/)
  // classifyThrown：点过之后（或缺省默认 post）一律 uncertain；显式 pre 且没点过才按 kind/blocked/message 归类
  assert.equal(classifyThrown(new Error('boom'), { clicked: true }).uncertain, true)
  assert.equal(classifyThrown(new Error('boom'), { clicked: true }).code, 'UNKNOWN_SENT')
  assert.equal(classifyThrown(new Error('boom'), { clicked: true }).definitelyNotSent, false)
  for (const r of [
    classifyThrown(new Error('x'), {}),
    classifyThrown(new Error('x'), { blocked: 'verify' }),
    classifyThrown(Object.assign(new Error('x'), { kind: 'timeout' }), {}),
    classifyThrown(new Error('x'), { stage: 'click' }),
    classifyThrown(new Error('x'), { clicked: false }, 'post'),
    classifyThrown(new Error('x'), { clicked: true }, 'pre'),
  ]) {
    assert.equal(r.kind, 'unknown')
    assert.equal(r.code, 'UNKNOWN_SENT')
    assert.equal(r.uncertain, true)
    assert.equal(r.definitelyNotSent, false)
  }
  const th = (error, state = {}) => classifyThrown(error, state, 'pre')
  assert.equal(th(new Error('x'), { blocked: 'verify' }).code, 'PLATFORM_VERIFY')
  assert.equal(th(new Error('x'), { blocked: 'verify' }).kind, 'captcha')
  assert.equal(th(new Error('x'), { blocked: 'login' }).code, 'PLATFORM_LOGIN')
  assert.equal(th(new Error('x'), { blocked: 'restricted' }).code, 'PLATFORM_RESTRICTED')
  assert.equal(th(Object.assign(new Error('x'), { kind: 'timeout' }), {}).code, 'PLATFORM_UNAVAILABLE')
  assert.equal(th(Object.assign(new Error('x'), { kind: 'timeout' }), {}).kind, 'timeout')
  assert.equal(th(new Error('x'), {}).kind, 'unavailable')
  assert.equal(th(new Error('x'), {}).definitelyNotSent, true)
  assert.equal(th(new Error('x'), {}).uncertain, undefined)
  assert.equal(th(new Error('需要验证码')).kind, 'captcha')
  assert.equal(th(Object.assign(new Error('x'), { kind: 'captcha' })).code, 'PLATFORM_VERIFY')
  assert.equal(th(Object.assign(new Error('x'), { code: 'PLATFORM_VERIFY' })).code, 'PLATFORM_VERIFY')
})

test('所有页面脚本可解析、marker/参数可解码；不读取 cookie/localStorage', () => {
  const builders = [
    ['snapshot', scripts.buildSnapshotScript({ awemeId: VIDEO_ID, secUid: SEC_UID, want: 'comment', selectors: SELECTORS })],
    ['click', scripts.buildClickScript({ selector: '[data-e2e="feed-comment-icon"]' })],
    ['arm', scripts.buildArmScript({ selector: 'x', endpoints: ['/a/'], timeoutMs: 10, confirmTexts: [], confirmTimeoutMs: 10 })],
    ['await', scripts.buildAwaitScript({ selector: 'x', endpoints: ['/a/'], timeoutMs: 10 })],
    ['click-await', scripts.buildClickAwaitScript({ selector: 'x', endpoints: ['/a/'], timeoutMs: 10 })],
    ['insert', scripts.buildInsertScript({ selector: 'x', text: '你好\n世界' })],
    ['read-editor', scripts.buildReadEditorScript({ selector: 'x' })],
    ['clear-editor', scripts.buildClearEditorScript({ selector: 'x' })],
    ['mark-send', scripts.buildMarkSendScript({ selectors: SELECTORS })],
    ['mark-reply', scripts.buildMarkReplyScript({ commentId: '555' })],
    ['notices', scripts.buildNoticesScript({ url: mentionNoticeUrl(20), limit: 20 })],
  ]
  assert.deepEqual(builders.map((b) => b[0]), [...scripts.SCRIPT_OPS])
  for (const [op, src] of builders) {
    assert.equal(typeof src, 'string')
    assert.doesNotThrow(() => new Function(src), op)
    const dec = decodeScript(src)
    assert.equal(dec.op, op)
    assert.equal(typeof dec.arg, 'object')
    assert.ok(!src.includes('document.cookie'), op)
    assert.ok(!src.includes('localStorage'), op)
    assert.ok(!src.includes('sessionStorage'), op)
  }
  assert.equal(decodeScript(builders[0][1]).arg.awemeId, VIDEO_ID)
  assert.equal(decodeScript(builders[1][1]).arg.selector, '[data-e2e="feed-comment-icon"]')
  assert.equal(decodeScript(builders[5][1]).arg.text, '你好\n世界')
  assert.equal(decodeScript(builders[9][1]).arg.commentId, '555')
  // 选择器表：关键锚点与调研一致；关注只用 data-e2e 锚点
  assert.equal(SELECTORS.like[0], '[data-e2e="video-player-digg"]')
  assert.equal(SELECTORS.collect[0], '[data-e2e="video-player-collect"]')
  assert.equal(SELECTORS.followBtn[0], '[data-e2e="user-info-follow-btn"]')
  assert.ok(!SELECTORS.followBtn.join(' ').includes('has-text'))
  assert.equal(ENDPOINTS.like[0], '/commit/item/digg/')
  assert.equal(ENDPOINTS.favorite[0], '/aweme/v1/web/aweme/collect/')
  assert.equal(ENDPOINTS.comment[0], '/aweme/v1/web/comment/publish')
  assert.ok(ENDPOINTS.follow.includes('/commit/follow/user/'))
  assert.equal(videoUrl(VIDEO_ID), `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(userUrl(SEC_UID), `https://www.douyin.com/user/${SEC_UID}`)
  assert.match(mentionNoticeUrl(20), /notice_group=960/)
  assert.match(mentionNoticeUrl(20), /count=20/)
})

/* ───────────────────────── 3. 点赞 like ───────────────────────── */

test('点赞成功（无 page.click）：snapshot → click-await → 确认快照；回执 like:<id>', async () => {
  const { writer, fake, clock } = makeWriter({})
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `like:${VIDEO_ID}`)
  assert.equal(res.receipt.url, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(res.receipt.at, clock.now())
  assert.equal(res.already, undefined)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click-await', 'snapshot'])
  assert.equal(countOp(fake, 'click-await'), 1)
  const ca = fake.ops.find((o) => o.op === 'click-await')
  assert.equal(ca.arg.selector, '[data-e2e="video-player-digg"]')
  assert.deepEqual(ca.arg.endpoints, ['/commit/item/digg/'])
  assert.equal(fake.st.like.state, 'yes')
  assert.equal(fake.ops[0].arg, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(fake.clickCalls.length, 0)
})

test('2026-12-28 新版视频页：点赞按钮收起（hidden）时不用 page.click，走页面内点击并带作用域，只点一次', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true, scopeSelector: '[data-e2e="video-detail"]', like: { hidden: true }, collect: { hidden: true } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(fake.clickCalls.length, 0, '收起的按钮真实鼠标点不到，不该用 page.click')
  assert.equal(countOp(fake, 'click-await'), 1)
  const ca = fake.ops.find((o) => o.op === 'click-await')
  assert.equal(ca.arg.scope, '[data-e2e="video-detail"]')
  const fav = await writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(fav.ok, true, JSON.stringify(fav))
  assert.equal(fake.clickCalls.length, 0)
})

test('点赞已赞：不点，返回 already:true 与 already:like:<id> 回执', async () => {
  const { writer, fake } = makeWriter({ page: { like: { state: 'yes' } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.already, true)
  assert.equal(res.receipt.id, `already:like:${VIDEO_ID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot'])
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.equal(countOp(fake, 'arm'), 0)
})

test('点赞状态认不出：不点，missing-entry/PLATFORM_NO_UI，确定未发', async () => {
  const { writer, fake } = makeWriter({ page: { like: { state: null } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(res.uncertain, undefined)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot'])
  assert.equal(fake.ops[1].arg.awemeId, VIDEO_ID)
})

test('点赞找不到按钮：轮询到时限后 missing-entry，不点（上限 = floor(openWaitMs/pollMs)+1 次快照）', async () => {
  const { writer, fake } = makeWriter({ page: { like: { found: false } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(countOp(fake, 'snapshot'), 6) // 50/10+1
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.equal(countOp(fake, 'arm'), 0)
})

test('点赞没找到目标视频作用域：不点（怕点到别的视频），missing-entry', async () => {
  const { writer, fake } = makeWriter({ page: { videoScope: false } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.detail, 'video-scope-missing')
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.equal(fake.clickCalls.length, 0)
})

test('点赞时被重定向离开目标视频页：unavailable（确定未发），不点', async () => {
  const { writer, fake } = makeWriter({ page: { onGoto: (url, st) => { st.url = 'https://www.douyin.com/jingxuan' } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unavailable')
  assert.equal(res.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('页面守卫：滑块/短信/风控/账号受限/限流/登录各自分类，立即停手（只 1 次快照）', async () => {
  const cases = [
    [{ captcha: true }, 'captcha', 'PLATFORM_VERIFY'],
    [{ sms: true }, 'captcha', 'PLATFORM_VERIFY'],
    [{ risk: true }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ restricted: true }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ rate: true }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ login: true }, 'login', 'PLATFORM_LOGIN'],
  ]
  for (const [guard, kind, code] of cases) {
    const { writer, fake } = makeWriter({ page: { guard } })
    const res = await writer.executors().like.execute(LIKE_INTENT)
    assert.equal(res.ok, false, JSON.stringify(guard))
    assert.equal(res.kind, kind, JSON.stringify(guard))
    assert.equal(res.code, code, JSON.stringify(guard))
    assert.equal(res.definitelyNotSent, true, JSON.stringify(guard))
    assert.equal(res.uncertain, undefined, JSON.stringify(guard))
    assert.equal(countOp(fake, 'snapshot'), 1, JSON.stringify(guard))
    assert.equal(countOp(fake, 'click-await'), 0, JSON.stringify(guard))
    assert.equal(fake.clickCalls.length, 0)
    assert.match(res.message, /[\u4e00-\u9fff]/)
  }
})

test('点赞响应分类：验证头/风控头/HTTP/状态码/拒绝文案，平台明确拒单，确定未发', async () => {
  const cases = [
    [{ headers: { 'x-tt-verify-passport-decision': '1' } }, 'captcha', 'PLATFORM_VERIFY'],
    [{ headers: { 'X-Vc-Bdturing-Parameters': 'x' } }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 401, bodyText: '' }, 'login', 'PLATFORM_LOGIN'],
    [{ status: 403, bodyText: '' }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ status: 429, bodyText: '' }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ status: 400, bodyText: '' }, 'rejected', 'PLATFORM_REFUSED'],
    [{ bodyText: JSON.stringify({ status_code: 8, status_msg: 'x' }) }, 'login', 'PLATFORM_LOGIN'],
    [{ bodyText: JSON.stringify({ status_code: 2190008 }) }, 'login', 'PLATFORM_LOGIN'],
    [{ bodyText: JSON.stringify({ status_code: 2, status_msg: '操作频繁，请稍后再试' }) }, 'risk', 'PLATFORM_RATE_LIMITED'],
    [{ bodyText: JSON.stringify({ status_code: 2, status_msg: '请先完成验证' }) }, 'captcha', 'PLATFORM_VERIFY'],
    [{ bodyText: JSON.stringify({ status_code: 2, status_msg: '当前环境异常，存在风险' }) }, 'risk', 'PLATFORM_RESTRICTED'],
    [{ bodyText: JSON.stringify({ status_code: 3, status_msg: '该内容已删除' }) }, 'rejected', 'PLATFORM_REFUSED'],
  ]
  for (const [resp, kind, code] of cases) {
    const { writer, fake } = makeWriter({ page: { responses: { digg: makeResponse(resp) } } })
    const res = await writer.executors().like.execute(LIKE_INTENT)
    assert.equal(res.ok, false, JSON.stringify(resp))
    assert.equal(res.kind, kind, JSON.stringify(resp))
    assert.equal(res.code, code, JSON.stringify(resp))
    assert.equal(res.definitelyNotSent, true, JSON.stringify(resp))
    assert.equal(res.uncertain, undefined, JSON.stringify(resp))
    assert.equal(countOp(fake, 'click-await'), 1, JSON.stringify(resp))
  }
})

test('点赞响应不确定（5xx/空体/非 JSON/缺 status_code）：已点过 → unknown/UNKNOWN_SENT，绝不说没发出去', async () => {
  const cases = [
    [{ status: 502, bodyText: '' }, 'http-502'],
    [{ status: 503, bodyText: '<html>bad</html>' }, 'http-503'],
    [{ bodyText: '' }, 'empty-body'],
    [{ bodyText: '<html>blocked</html>' }, 'non-json'],
    [{ bodyText: JSON.stringify({ foo: 1 }) }, 'no-status-code'],
  ]
  for (const [resp, detail] of cases) {
    const { writer, fake, accounts } = makeWriter({ page: { responses: { digg: makeResponse(resp) } } })
    const res = await writer.executors().like.execute(LIKE_INTENT)
    assert.equal(res.ok, false, JSON.stringify(resp))
    assert.equal(res.kind, 'unknown', JSON.stringify(resp))
    assert.equal(res.code, 'UNKNOWN_SENT', JSON.stringify(resp))
    assert.equal(res.uncertain, true, JSON.stringify(resp))
    assert.equal(res.definitelyNotSent, false, JSON.stringify(resp))
    assert.equal(res.detail, detail, JSON.stringify(resp))
    assert.equal(countOp(fake, 'click-await'), 1, JSON.stringify(resp))
    assert.equal(withPageCount(accounts), 1, JSON.stringify(resp)) // 不重试
  }
})

test('点赞 status_code=0 但按钮没翻成已赞：unknown/UNKNOWN_SENT（不确定），不重复点', async () => {
  const { writer, fake } = makeWriter({ page: { noFlip: { digg: true } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(res.detail, 'state-not-flipped')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.ok(countOp(fake, 'snapshot') >= 2)
})

test('点赞按钮延迟翻转：确认轮询直到状态变成已赞才算成功', async () => {
  const { writer, fake } = makeWriter({ page: { flipDelay: { digg: 2 } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `like:${VIDEO_ID}`)
  assert.equal(countOp(fake, 'snapshot'), 3) // 初始 1 + 确认轮询 2
  assert.equal(countOp(fake, 'click-await'), 1)
})

test('点赞点击后没等到响应：unknown/UNKNOWN_SENT（不确定），只点一次、不重试', async () => {
  const { writer, fake } = makeWriter({ page: { timeouts: { digg: true } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(res.detail, 'timeout')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(fake.clickCalls.length, 0)
  assert.equal(countOp(fake, 'snapshot'), 2) // 初始 + 超时后查守卫
  assert.equal(countOp(fake, 'arm'), 0)
})

test('点赞点击后没响应、随后页面弹出验证：unknown/UNKNOWN_SENT（不确定），不再说确定未发', async () => {
  const { writer, fake } = makeWriter({ page: { timeouts: { digg: true }, postClickGuard: { digg: { captcha: true } } } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(res.detail, 'post-guard:captcha')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(countOp(fake, 'snapshot'), 2)
})

test('点赞（有 page.click）：arm → page.click 一次 → await；回执 like:<id>', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `like:${VIDEO_ID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'arm', 'page.click', 'await', 'snapshot'])
  assert.deepEqual(fake.clickCalls, ['[data-e2e="video-player-digg"]'])
  const arm = fake.ops.find((o) => o.op === 'arm')
  assert.equal(arm.arg.selector, '[data-e2e="video-player-digg"]')
  assert.deepEqual(arm.arg.endpoints, ['/commit/item/digg/'])
  const aw = fake.ops.find((o) => o.op === 'await')
  assert.deepEqual(aw.arg.endpoints, ['/commit/item/digg/'])
})

test('点赞 page.click 抛错（点击后异常）：unknown 不确定，不补点第二次', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true, clickThrows: true } })
  const res = await writer.executors().like.execute(LIKE_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(fake.clickCalls.length, 1)
  assert.equal(countOp(fake, 'await'), 0)
  assert.equal(countOp(fake, 'click-await'), 0)
})

/* ───────────────────────── 4. 幂等 ───────────────────────── */

test('幂等：同 idempotencyKey 的成功结果复用，不再开页面；换 key 才重新执行', async () => {
  const { writer, fake, accounts } = makeWriter({})
  const intent = { ...LIKE_INTENT, idempotencyKey: 'idem-like-1' }
  const r1 = await writer.executors().like.execute(intent)
  const r2 = await writer.executors().like.execute(intent)
  assert.deepEqual(r2, r1)
  assert.equal(withPageCount(accounts), 1)
  assert.equal(countOp(fake, 'goto'), 1)
  const r3 = await writer.executors().like.execute({ ...intent, idempotencyKey: 'idem-like-2' })
  assert.equal(r3.ok, true)
  assert.equal(withPageCount(accounts), 2)
  assert.equal(countOp(fake, 'goto'), 2)
})

test('幂等：明确未发出的失败不缓存（下次会重新尝试）；不确定的结果同 key 复用不重复点击', async () => {
  const blocked = makeWriter({ page: { guard: { captcha: true } } })
  const intent = { ...LIKE_INTENT, idempotencyKey: 'idem-fail-1' }
  const f1 = await blocked.writer.executors().like.execute(intent)
  const f2 = await blocked.writer.executors().like.execute(intent)
  assert.equal(f1.ok, false)
  assert.equal(f2.ok, false)
  assert.equal(withPageCount(blocked.accounts), 2)
  assert.equal(countOp(blocked.fake, 'snapshot'), 2)
  // unknown 结果缓存：同 key 不再点第二次
  const unk = makeWriter({ page: { timeouts: { digg: true } } })
  const intent2 = { ...LIKE_INTENT, idempotencyKey: 'idem-unknown-1' }
  const u1 = await unk.writer.executors().like.execute(intent2)
  const u2 = await unk.writer.executors().like.execute(intent2)
  assert.equal(u1.uncertain, true)
  assert.deepEqual(u2, u1)
  assert.equal(withPageCount(unk.accounts), 1)
  assert.equal(countOp(unk.fake, 'click-await'), 1)
})

/* ───────────────────────── 5. 收藏 favorite ───────────────────────── */

test('收藏成功：接口 status_code=0 + 按钮变成已收藏；端点 /aweme/v1/web/aweme/collect/', async () => {
  const { writer, fake } = makeWriter({})
  const res = await writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `favorite:${VIDEO_ID}`)
  assert.equal(res.receipt.url, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click-await', 'snapshot'])
  const ca = fake.ops.find((o) => o.op === 'click-await')
  assert.equal(ca.arg.selector, '[data-e2e="video-player-collect"]')
  assert.deepEqual(ca.arg.endpoints, ['/aweme/v1/web/aweme/collect/'])
  assert.equal(fake.st.collect.state, 'yes')
})

test('收藏已收藏：不点，already:true 与 already:favorite:<id> 回执', async () => {
  const { writer, fake } = makeWriter({ page: { collect: { state: 'yes' } } })
  const res = await writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.already, true)
  assert.equal(res.receipt.id, `already:favorite:${VIDEO_ID}`)
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot'])
})

test('收藏状态不明 / 找不到收藏按钮：不点、missing-entry', async () => {
  const a = makeWriter({ page: { collect: { state: null } } })
  const ra = await a.writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'missing-entry')
  assert.equal(ra.code, 'PLATFORM_NO_UI')
  assert.equal(ra.definitelyNotSent, true)
  assert.equal(countOp(a.fake, 'click-await'), 0)
  const b = makeWriter({ page: { collect: { found: false } } })
  const rb = await b.writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'missing-entry')
  assert.equal(rb.code, 'PLATFORM_NO_UI')
  assert.equal(countOp(b.fake, 'snapshot'), 6)
  assert.equal(countOp(b.fake, 'click-await'), 0)
})

test('收藏响应限流/风控：risk 分类；收藏点击后超时：uncertain timeout', async () => {
  const a = makeWriter({ page: { responses: { collect: makeResponse({ bodyText: JSON.stringify({ status_code: 2, status_msg: '操作太频繁' }) }) } } })
  const ra = await a.writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'risk')
  assert.equal(ra.code, 'PLATFORM_RATE_LIMITED')
  assert.equal(ra.definitelyNotSent, true)
  assert.equal(countOp(a.fake, 'click-await'), 1)
  const b = makeWriter({ page: { responses: { collect: makeResponse({ headers: { 'x-vc-bdturing-parameters': '1' } }) } } })
  const rb = await b.writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(rb.kind, 'risk')
  assert.equal(rb.code, 'PLATFORM_RESTRICTED')
  const c = makeWriter({ page: { timeouts: { collect: true } } })
  const rc = await c.writer.executors().favorite.execute(FAV_INTENT)
  assert.equal(rc.ok, false)
  assert.equal(rc.kind, 'unknown')
  assert.equal(rc.code, 'UNKNOWN_SENT')
  assert.equal(rc.uncertain, true)
  assert.equal(rc.definitelyNotSent, false)
  assert.equal(countOp(c.fake, 'click-await'), 1)
})

/* ───────────────────────── 6. 评论 comment ───────────────────────── */

test('评论成功：snapshot → 点评论入口 → snapshot → insert → mark-send → click-await；回执是 cid，正文原样输入', async () => {
  const { writer, fake, clock } = makeWriter({})
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '9001')
  assert.equal(res.receipt.url, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(res.receipt.at, clock.now())
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click', 'snapshot', 'insert', 'mark-send', 'click-await'])
  // 评论入口只点一次；正文原样（带空格与换行，不 trim）
  const click = fake.ops.find((o) => o.op === 'click')
  assert.equal(click.arg.selector, '[data-e2e="feed-comment-icon"]')
  assert.equal(countOp(fake, 'click'), 1)
  const insert = fake.ops.find((o) => o.op === 'insert')
  assert.equal(insert.arg.text, ' 好可爱的一条视频！\n下次还来 ')
  assert.ok(insert.arg.selector.includes('comment-input'))
  const send = fake.ops.find((o) => o.op === 'click-await')
  assert.equal(send.arg.selector, '[data-fish-w="send"]')
  assert.deepEqual(send.arg.endpoints, ['/aweme/v1/web/comment/publish'])
  assert.equal(fake.st.editorText, '') // 发送前被清（模拟发布）
  assert.equal(fake.clickCalls.length, 0)
})

test('评论输入框本来就展开：不点评论图标，直接输入发送', async () => {
  const { writer, fake } = makeWriter({ page: { commentOpen: true } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '9001')
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'insert', 'mark-send', 'click-await'])
  assert.equal(countOp(fake, 'click'), 0)
})

test('评论入口点了但输入框一直不出现：missing-entry，不输入不发送', async () => {
  const { writer, fake } = makeWriter({ page: { editorAfterOpen: false } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.detail, 'editor-missing-after-open')
  assert.equal(countOp(fake, 'click'), 1)
  assert.equal(countOp(fake, 'insert'), 0)
  assert.equal(countOp(fake, 'mark-send'), 0)
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('评论入口和输入框都找不到：missing-entry，不点不发', async () => {
  const { writer, fake } = makeWriter({ page: { commentIcon: false } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.detail, 'comment-icon-missing')
  assert.equal(countOp(fake, 'click'), 0)
  assert.equal(countOp(fake, 'insert'), 0)
  assert.equal(countOp(fake, 'snapshot'), 6)
})

test('评论框里的字和想写的不一样：清掉残留、missing-entry、不按发送', async () => {
  const { writer, fake } = makeWriter({ page: { insertMismatch: true } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.detail, 'editor-mismatch')
  assert.equal(res.definitelyNotSent, true)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click', 'snapshot', 'insert', 'clear-editor'])
  assert.equal(countOp(fake, 'mark-send'), 0)
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('找不到发送按钮：清掉已输入的字、missing-entry、不发送', async () => {
  const { writer, fake } = makeWriter({ page: { sendFound: false } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.detail, 'send-button-missing')
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click', 'snapshot', 'insert', 'mark-send', 'clear-editor'])
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('评论入参校验：空/空白/超长/控制字符/非字符串/缺目标 → INVALID_INPUT，不打开页面', async () => {
  const bad = [
    { target: VIDEO, payload: {} },
    { target: VIDEO, payload: { text: '' } },
    { target: VIDEO, payload: { text: '   \n\t ' } },
    { target: VIDEO, payload: { text: 12345 } },
    { target: VIDEO, payload: { text: 'a'.repeat(1001) } },
    { target: VIDEO, payload: { text: '你好\u0007世界' } },
    { target: VIDEO, payload: { text: '你好\u0000' } },
    { target: VIDEO, payload: { text: 'x'.repeat(1000) + '\u001f' } },
    { target: { awemeId: '123' }, payload: { text: '你好' } },
    { target: { site: 'bili', awemeId: VIDEO_ID }, payload: { text: '你好' } },
    { payload: { text: '你好' } },
    { target: VIDEO },
    { target: VIDEO, payload: null },
  ]
  for (const b of bad) {
    const { writer, accounts } = makeWriter({})
    const res = await writer.executors().comment.execute({ action: 'comment', ...b })
    assert.equal(res.ok, false, JSON.stringify(b))
    assert.equal(res.kind, 'invalid', JSON.stringify(b))
    assert.equal(res.code, 'INVALID_INPUT', JSON.stringify(b))
    assert.equal(res.definitelyNotSent, true, JSON.stringify(b))
    assert.equal(res.uncertain, undefined, JSON.stringify(b))
    assert.equal(accounts.calls.length, 0, JSON.stringify(b))
  }
  // 上限 1000 本身合法（用测试假页面发送，不联网）
  const { writer } = makeWriter({})
  const ok = await writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '好'.repeat(1000) } })
  assert.equal(ok.ok, true)
  assert.equal(ok.receipt.id, '9001')
  // 换行与 tab 允许
  const ok2 = await makeWriter({}).writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '第一行\n第二行\t尾巴' } })
  assert.equal(ok2.ok, true)
})

test('评论里带 @：真 @（打「@昵称」→ 候选框点一字不差的人 → 核对字和 @ 名单）后才发送', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true, withInput: true, commentOpen: true, atNames: ['小鱼崽'] } })
  const res = await writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '你好 @小鱼崽 一起看' } })
  assert.equal(res.ok, true)
  // 选中 @ 后抖音自己补空格，后面的正文少打一个
  assert.deepEqual(fake.inserted, ['你好 ', '@小鱼崽', '一起看'])
  assert.ok(fake.clickCalls.includes('[data-fish-w="at"]'))
  assert.equal(fake.clickCalls.at(-1), '[data-fish-w="send"]')
  // payload.at 也算：接在正文后面
  const b = makeWriter({ page: { withClick: true, withInput: true, commentOpen: true, atNames: ['大肥鱼'] } })
  const rb = await b.writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '快来', at: '大肥鱼' } })
  assert.equal(rb.ok, true)
  assert.deepEqual(b.fake.inserted, ['快来', ' ', '@大肥鱼'])
  // 候选里没有这个人：清掉不发
  const c = makeWriter({ page: { withClick: true, withInput: true, commentOpen: true, atNames: ['小小鱼崽'] } })
  const rc = await c.writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '@小鱼崽 看这里' } })
  assert.equal(rc.ok, false)
  assert.equal(rc.detail, 'at-user-not-found')
  assert.equal(rc.definitelyNotSent, true)
  assert.equal(countOp(c.fake, 'arm'), 0)
  assert.equal(countOp(c.fake, 'clear-editor'), 1)
  // 没有真实输入能力（只能页面内塞字）时不发假 @
  const d = makeWriter({ page: { commentOpen: true } })
  const rd = await d.writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '@小鱼崽 看这里' } })
  assert.equal(rd.ok, false)
  assert.equal(rd.detail, 'no-real-input')
  assert.equal(countOp(d.fake, 'click-await'), 0)
  // 只给 secUid 认不出人；昵称带空格不合法：不打开页面
  for (const payload of [{ text: '普通文字', mentionSecUid: SEC_UID }, { text: '普通文字', at: '两个 词' }]) {
    const e = makeWriter({})
    const re = await e.writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload })
    assert.equal(re.code, 'INVALID_INPUT', JSON.stringify(payload))
    assert.equal(e.accounts.calls.length, 0)
  }
  // 邮箱样式的 @ 不在词首，不算 @
  const email = await makeWriter({}).writer.executors().comment.execute({ action: 'comment', target: VIDEO, payload: { text: '我的邮箱是 fish@example.com' } })
  assert.equal(email.ok, true)
})

test('评论区开着但编辑器没挂出来：先点一下输入区，不再点评论图标（2026-12-25 实号修复）', async () => {
  const { writer, fake } = makeWriter({ page: { boxOnly: true } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, true)
  const clicks = fake.ops.filter((o) => o.op === 'click').map((o) => o.arg.selector)
  assert.deepEqual(clicks, ['.comment-input-inner-container'])
})
test('评论发布超时且页面无守卫：unknown/UNKNOWN_SENT（不确定），不清输入框、不重试', async () => {
  const { writer, fake } = makeWriter({ page: { timeouts: { publish: true } } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(res.detail, 'timeout')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(countOp(fake, 'click'), 1) // 只点了评论入口一次
  assert.equal(countOp(fake, 'clear-editor'), 0) // 不确定时不乱清编辑器，避免页面状态被改
  assert.equal(countOp(fake, 'snapshot'), 3) // 等待编辑器 2 次 + 超时后查守卫 1 次
})

test('评论发布超时、随后页面出现验证：unknown/UNKNOWN_SENT（不确定），不清输入框、不重试', async () => {
  const { writer, fake } = makeWriter({ page: { timeouts: { publish: true }, postClickGuard: { publish: { captcha: true } } } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.definitelyNotSent, false)
  assert.equal(res.detail, 'post-guard:captcha')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(countOp(fake, 'clear-editor'), 0) // 不确定时不乱清输入框（假页在发布时自己会把 editorText 清掉，这里只看我们没再清）
})

test('评论 status_code=0 但没给 cid：unknown 不确定（不重发、不清理）', async () => {
  const { writer, fake } = makeWriter({ page: { responses: { publish: makeResponse({ bodyText: JSON.stringify({ status_code: 0, status_msg: 'ok' }) }) } } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'unknown')
  assert.equal(res.code, 'UNKNOWN_SENT')
  assert.equal(res.uncertain, true)
  assert.equal(res.detail, 'missing-cid')
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(countOp(fake, 'clear-editor'), 0)
})

test('评论 cid 字段容错：comment.cid / comment.coment_id / comement 等拼写与 data 嵌套都算回执；空 cid 仍 unknown', async () => {
  const cases = [
    [{ status_code: 0, comment: { cid: '7701' } }, '7701'],
    [{ status_code: 0, comment: { cid: 7702 } }, '7702'],
    [{ status_code: 0, comment: { coment_id: '7703' } }, '7703'],
    [{ status_code: 0, comment: { comment_id: '7704' } }, '7704'],
    [{ status_code: 0, coment: { cid: '7705' } }, '7705'],
    [{ status_code: 0, coment: { coment_id: '7706' } }, '7706'],
    [{ status_code: 0, data: { coment: { cid: '7707' } } }, '7707'],
    [{ status_code: 0, data: { comment: { comment_id: '7708' } } }, '7708'],
    [{ status_code: 0, comment_id: '7709' }, '7709'],
  ]
  for (const [body, want] of cases) {
    const { writer, fake } = makeWriter({ page: { commentOpen: true, responses: { publish: makeResponse({ bodyText: JSON.stringify(body) }) } } })
    const res = await writer.executors().comment.execute(COMMENT_INTENT)
    assert.equal(res.ok, true, JSON.stringify(body))
    assert.equal(res.receipt.id, want, JSON.stringify(body))
    assert.equal(countOp(fake, 'click-await'), 1)
  }
  for (const body of [{ status_code: 0, comment: { cid: '' } }, { status_code: 0, comment: { cid: null } }, { status_code: 0, data: { coment: {} } }]) {
    const { writer } = makeWriter({ page: { commentOpen: true, responses: { publish: makeResponse({ bodyText: JSON.stringify(body) }) } } })
    const res = await writer.executors().comment.execute(COMMENT_INTENT)
    assert.equal(res.ok, false, JSON.stringify(body))
    assert.equal(res.kind, 'unknown')
    assert.equal(res.code, 'UNKNOWN_SENT')
    assert.equal(res.uncertain, true)
    assert.equal(res.detail, 'missing-cid')
  }
})

test('评论平台拒绝（status_code 非 0）：按文案分类并清掉输入框，确定未发', async () => {
  const { writer, fake } = makeWriter({ page: { responses: { publish: makeResponse({ bodyText: JSON.stringify({ status_code: 2, status_msg: '操作太频繁，请稍后再试' }) }) } } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'risk')
  assert.equal(res.code, 'PLATFORM_RATE_LIMITED')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(countOp(fake, 'click-await'), 1)
  assert.equal(countOp(fake, 'clear-editor'), 1)
  assert.equal(fake.st.editorText, '')
  // 普通拒绝 → rejected/PLATFORM_REFUSED
  const b = makeWriter({ page: { responses: { publish: makeResponse({ bodyText: JSON.stringify({ status_code: 9, status_msg: '内容不符合规范' }) }) } } })
  const rb = await b.writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'rejected')
  assert.equal(rb.code, 'PLATFORM_REFUSED')
  assert.match(rb.message, /内容不符合规范/)
})

test('评论真实输入路径（有 page.click + insertText）：点击聚焦一次、insertText 收到原文、回读校验通过', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true, withInput: true, commentOpen: true } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '9001')
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'page.click', 'read-editor', 'mark-send', 'arm', 'page.click', 'await'])
  assert.equal(fake.clickCalls.length, 2)
  assert.ok(fake.clickCalls[0].includes('comment-input'))
  assert.equal(fake.clickCalls[1], '[data-fish-w="send"]')
  assert.deepEqual(fake.inserted, [' 好可爱的一条视频！\n下次还来 '])
  const arm = fake.ops.find((o) => o.op === 'arm')
  assert.deepEqual(arm.arg.endpoints, ['/aweme/v1/web/comment/publish'])
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('评论真实输入后回读不一致：清理并放弃（missing-entry），不按发送', async () => {
  const { writer, fake } = makeWriter({ page: { withClick: true, withInput: true, commentOpen: true, inputWrong: true } })
  const res = await writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_NO_UI')
  assert.equal(res.detail, 'editor-mismatch')
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'page.click', 'read-editor', 'clear-editor'])
  assert.equal(countOp(fake, 'mark-send'), 0)
  assert.equal(countOp(fake, 'arm'), 0)
  assert.equal(countOp(fake, 'await'), 0)
})

/* ───────────────────────── 7. 楼中楼回复 replyComment（实验） ───────────────────────── */

test('实验关：即使把 replyComment 硬塞给已注册的 execute 也不做（PLATFORM_UNSUPPORTED，不碰账号服务）', async () => {
  const { writer, accounts } = makeWriter({})
  const res = await writer.executors().like.execute({ action: 'replyComment', target: VIDEO, payload: { text: '谢谢喜欢', rootRpid: '555' } })
  assert.equal(res.ok, false)
  assert.equal(res.kind, 'missing-entry')
  assert.equal(res.code, 'PLATFORM_UNSUPPORTED')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(accounts.calls.length, 0)
  // 投币/弹幕同理
  for (const action of ['coin', 'danmaku']) {
    const r = await writer.executors().like.execute({ action, target: VIDEO, payload: {} })
    assert.equal(r.ok, false)
    assert.equal(r.code, 'PLATFORM_UNSUPPORTED')
    assert.equal(accounts.calls.length, 0)
  }
})

const REPLY_PAYLOAD = { text: '谢谢喜欢', rootRpid: '555', nid: '7715714109379412770' }
const linkedPublish = (cid = '777', replyId = '555') => makeResponse({ bodyText: JSON.stringify({ status_code: 0, comment: { cid } }), reqBody: JSON.stringify({ reply_id: replyId, text: '谢谢喜欢' }) })

test('楼中楼回复（实验开）：个人页 →「通知」→ 那条通知 → 找评论点回复 → 输入 → 核对还在回复状态 → 发送；cid + reply_id 关联才算成功', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, responses: { publish: linkedPublish() } } })
  const res = await writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: REPLY_PAYLOAD })
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '777')
  assert.equal(res.receipt.url, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(fake.ops[0].arg, 'https://www.douyin.com/user/self')
  const steps = fake.ops.filter((o) => o.op === 'mark-reply').map((o) => o.arg.step)
  assert.deepEqual(steps, ['entry', 'row', 'comment'])
  assert.equal(fake.ops.find((o) => o.arg?.step === 'row').arg.nid, '7715714109379412770')
  assert.equal(fake.ops.find((o) => o.arg?.step === 'comment').arg.commentId, '555')
  const clicks = fake.ops.filter((o) => o.op === 'click').map((o) => o.arg.selector)
  assert.deepEqual(clicks, ['[data-fish-w="notice"]', '[data-fish-w="notice-row"]', '[data-fish-w="reply"]'])
  assert.ok(fake.ops.some((o) => o.op === 'read-editor' && o.arg.detail === true))
  assert.equal(countOp(fake, 'click-await'), 1)
})

test('楼中楼回复：输入后不在回复状态了（怕发成新评论）→ 清掉不发', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, replyLost: true } })
  const res = await writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: REPLY_PAYLOAD })
  assert.equal(res.ok, false)
  assert.equal(res.detail, 'reply-mode-lost')
  assert.equal(res.definitelyNotSent, true)
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.equal(countOp(fake, 'clear-editor'), 1)
})

test('楼中楼回复：响应没带 reply_id 关联（或关联到别的评论）→ unknown 不确定', async () => {
  for (const reqBody of [undefined, JSON.stringify({ reply_id: '999' }), JSON.stringify({ text: '谢谢喜欢' })]) {
    const publishResponse = makeResponse({ bodyText: JSON.stringify({ status_code: 0, comment: { cid: '777' } }), ...(reqBody ? { reqBody } : {}) })
    const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, responses: { publish: publishResponse } } })
    const res = await writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: REPLY_PAYLOAD })
    assert.equal(res.ok, false, String(reqBody))
    assert.equal(res.kind, 'unknown', String(reqBody))
    assert.equal(res.code, 'UNKNOWN_SENT', String(reqBody))
    assert.equal(res.detail, 'reply-link-unconfirmed', String(reqBody))
    assert.equal(countOp(fake, 'click-await'), 1)
  }
  const a = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, responses: { publish: makeResponse({ bodyText: JSON.stringify({ status_code: 0, comment: { cid: '778', reply_id: '555' } }) }) } } })
  const ra = await a.writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: REPLY_PAYLOAD })
  assert.equal(ra.ok, true)
  assert.equal(ra.receipt.id, '778')
})

test('楼中楼回复：找不到「通知」/ 那条通知 / 那条评论 / 回复按钮 → missing-entry，不输入不发送', async () => {
  const cases = [
    [{ noticeEntry: false }, 'notice-entry-not-found'],
    [{ noticeRow: false }, 'notice-not-found'],
    [{ reply: { found: false, reason: 'comment-not-found' } }, 'comment-not-found'],
    [{ reply: { found: false, reason: 'reply-trigger-not-found' } }, 'comment-not-found'],
  ]
  for (const [page, detail] of cases) {
    const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, ...page } })
    const res = await writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: REPLY_PAYLOAD })
    assert.equal(res.ok, false, detail)
    assert.equal(res.kind, 'missing-entry', detail)
    assert.equal(res.detail, detail)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(countOp(fake, 'insert'), 0)
    assert.equal(countOp(fake, 'click-await'), 0)
  }
})

test('楼中楼回复：缺评论编号 → INVALID_INPUT 不打开页面；编号可来自 target.commentId；回复里可以 @ 人', async () => {
  const a = makeWriter({ deps: { experimental: true } })
  for (const payload of [{ text: '谢谢喜欢' }, { text: '谢谢喜欢', rootRpid: 'bad id!' }, { text: '', rootRpid: '555' }]) {
    const r = await a.writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload })
    assert.equal(r.code, 'INVALID_INPUT', JSON.stringify(payload))
  }
  assert.equal(a.accounts.calls.length, 0)
  const b = makeWriter({ deps: { experimental: true }, page: { commentOpen: true, responses: { publish: makeResponse({ bodyText: JSON.stringify({ status_code: 0, comment: { cid: '779' } }), reqBody: JSON.stringify({ reply_to_reply_id: '556' }) }) } } })
  const r5 = await b.writer.executors().replyComment.execute({ action: 'replyComment', target: { ...VIDEO, commentId: '556' }, payload: { text: '谢谢喜欢' } })
  assert.equal(r5.ok, true)
  assert.equal(r5.receipt.id, '779')
  assert.equal(b.fake.ops.find((o) => o.arg?.step === 'comment').arg.commentId, '556')
  const c = makeWriter({ deps: { experimental: true }, page: { withClick: true, withInput: true, commentOpen: true, atNames: ['阿鱼'], responses: { publish: linkedPublish('780') } } })
  const r6 = await c.writer.executors().replyComment.execute({ action: 'replyComment', target: VIDEO, payload: { ...REPLY_PAYLOAD, text: '谢谢 @阿鱼' } })
  assert.equal(r6.ok, true)
  assert.deepEqual(c.fake.inserted, ['谢谢 ', '@阿鱼'])
})
/* ───────────────────────── 8. 关注 / 取关（实验） ───────────────────────── */

test('关注（实验开）：接口 0 + 按钮从「关注」变「已关注」→ 回执 follow:<secUid>；点击配置了确认弹层文案', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true } })
  const res = await writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `follow:${SEC_UID}`)
  assert.equal(res.receipt.url, `https://www.douyin.com/user/${SEC_UID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click-await', 'snapshot'])
  assert.equal(fake.ops[0].arg, `https://www.douyin.com/user/${SEC_UID}`)
  const ca = fake.ops.find((o) => o.op === 'click-await')
  assert.equal(ca.arg.selector, '[data-e2e="user-info-follow-btn"]')
  assert.ok(ca.arg.endpoints.includes('/commit/follow/user/'))
  assert.ok(ca.arg.confirmTexts.includes('取消关注'))
  assert.equal(fake.st.follow.state, 'yes')
})

test('关注已关注：already:true 与 already:follow:<secUid>，不点', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { follow: { state: 'yes' } } })
  const res = await writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(res.ok, true)
  assert.equal(res.already, true)
  assert.equal(res.receipt.id, `already:follow:${SEC_UID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot'])
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('取关（实验开）：按钮「已关注」→ 点一次 → 接口 0 且按钮变未关注 → 回执 unfollow:<secUid>', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { follow: { state: 'yes' } } })
  const res = await writer.executors().unfollow.execute({ action: 'unfollow', target: USER })
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, `unfollow:${SEC_UID}`)
  assert.deepEqual(opNames(fake), ['goto', 'snapshot', 'click-await', 'snapshot'])
  assert.equal(fake.st.follow.state, 'no')
  assert.equal(countOp(fake, 'click-await'), 1)
})

test('取关时本来就没关注：already:true 与 already:unfollow:<secUid>，不点', async () => {
  const { writer, fake } = makeWriter({ deps: { experimental: true }, page: { follow: { state: 'no' } } })
  const res = await writer.executors().unfollow.execute({ action: 'unfollow', target: USER })
  assert.equal(res.ok, true)
  assert.equal(res.already, true)
  assert.equal(res.receipt.id, `already:unfollow:${SEC_UID}`)
  assert.equal(countOp(fake, 'click-await'), 0)
})

test('关注状态不明 / 找不到关注按钮 / 没打开主页：不点，missing-entry 或 unavailable', async () => {
  const a = makeWriter({ deps: { experimental: true }, page: { follow: { state: null } } })
  const ra = await a.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'missing-entry')
  assert.equal(ra.code, 'PLATFORM_NO_UI')
  assert.equal(countOp(a.fake, 'click-await'), 0)
  const b = makeWriter({ deps: { experimental: true }, page: { follow: { found: false } } })
  const rb = await b.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'missing-entry')
  assert.equal(countOp(b.fake, 'snapshot'), 6)
  assert.equal(countOp(b.fake, 'click-await'), 0)
  const c = makeWriter({ deps: { experimental: true }, page: { onGoto: (url, st) => { st.url = 'https://www.douyin.com/' } } })
  const rc = await c.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(rc.ok, false)
  assert.equal(rc.kind, 'unavailable')
  assert.equal(rc.code, 'PLATFORM_UNAVAILABLE')
})

test('关注点击后超时：unknown（不确定）；关注状态没翻转：unknown；点击前页面验证：captcha 确定未发', async () => {
  const a = makeWriter({ deps: { experimental: true }, page: { timeouts: { follow: true } } })
  const ra = await a.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'unknown')
  assert.equal(ra.code, 'UNKNOWN_SENT')
  assert.equal(ra.uncertain, true)
  assert.equal(ra.definitelyNotSent, false)
  assert.equal(ra.detail, 'timeout')
  assert.equal(countOp(a.fake, 'click-await'), 1)
  const b = makeWriter({ deps: { experimental: true }, page: { noFlip: { follow: true } } })
  const rb = await b.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'unknown')
  assert.equal(rb.code, 'UNKNOWN_SENT')
  assert.equal(rb.uncertain, true)
  const c = makeWriter({ deps: { experimental: true }, page: { guard: { captcha: true } } })
  const rc = await c.writer.executors().follow.execute({ action: 'follow', target: USER })
  assert.equal(rc.ok, false)
  assert.equal(rc.kind, 'captcha')
  assert.equal(rc.code, 'PLATFORM_VERIFY')
  assert.equal(rc.definitelyNotSent, true)
  assert.equal(countOp(c.fake, 'snapshot'), 1)
})

test('关注/取关目标非法：INVALID_INPUT，不打开页面（数字 uid、非抖音链接、值不一致）', async () => {
  const { writer, accounts } = makeWriter({ deps: { experimental: true } })
  for (const target of [{}, { uid: 12345 }, { secUid: 'short' }, { url: 'https://www.douyin.com/user/short' }, { url: 'https://www.bilibili.com/user/' + SEC_UID }, { secUid: SEC_UID, url: 'https://www.douyin.com/user/MS4wLjABAAAAotherOther99' }, { site: 'bili', secUid: SEC_UID }]) {
    const res = await writer.executors().follow.execute({ action: 'follow', target })
    assert.equal(res.ok, false, JSON.stringify(target))
    assert.equal(res.kind, 'invalid', JSON.stringify(target))
    assert.equal(res.code, 'INVALID_INPUT', JSON.stringify(target))
    assert.equal(res.definitelyNotSent, true)
  }
  assert.equal(accounts.calls.length, 0)
})

/* ───────────────────────── 9. withPage 层与异常 ───────────────────────── */

test('withPage 被拦（verify/login）：不打开页面，分类 captcha/login，确定未发', async () => {
  for (const [state, kind, code] of [['verify', 'captcha', 'PLATFORM_VERIFY'], ['login', 'login', 'PLATFORM_LOGIN']]) {
    const page = fakeDouyin()
    const accounts = fakePlatformAccounts({ state, page: page.page })
    const writer = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {} })
    const res = await writer.executors().like.execute(LIKE_INTENT)
    assert.equal(res.ok, false, state)
    assert.equal(res.kind, kind, state)
    assert.equal(res.code, code, state)
    assert.equal(res.definitelyNotSent, true, state)
    assert.equal(res.uncertain, undefined, state)
    assert.equal(page.ops.length, 0)
    assert.equal(withPageCount(accounts), 1)
  }
})

test('没有 platformAccounts（或缺少 withPage）：unavailable/PLATFORM_UNAVAILABLE，不抛错', async () => {
  for (const deps of [{}, { platformAccounts: {} }, { platformAccounts: { withPage: null } }]) {
    const writer = createDouyinWrite({ ...deps, clock: fakeClock() })
    const res = await writer.executors().like.execute(LIKE_INTENT)
    assert.equal(res.ok, false)
    assert.equal(res.kind, 'unavailable')
    assert.equal(res.code, 'PLATFORM_UNAVAILABLE')
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.uncertain, undefined)
    // 读通知同样给明确结果
    const mention = await writer.readMentions()
    assert.equal(mention.ok, false)
    assert.equal(mention.kind, 'unavailable')
    assert.deepEqual(mention.items, [])
  }
})

test('点击前抛错：goto 失败归为确定未发（timeout→PLATFORM_UNAVAILABLE；普通错→unavailable）', async () => {
  const a = makeWriter({ page: { throwOn: { goto: Object.assign(new Error('too slow'), { kind: 'timeout' }) } } })
  const ra = await a.writer.executors().like.execute(LIKE_INTENT)
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'timeout')
  assert.equal(ra.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(ra.definitelyNotSent, true)
  assert.equal(ra.uncertain, undefined)
  assert.equal(countOp(a.fake, 'click-await'), 0)
  const b = makeWriter({ page: { throwOn: { goto: new Error('net down') } } })
  const rb = await b.writer.executors().like.execute(LIKE_INTENT)
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'unavailable')
  assert.equal(rb.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(rb.definitelyNotSent, true)
  // 第一次快照就抛（还没点）→ 确定未发
  const c = makeWriter({ page: { throwOn: { snapshot: new Error('evaluate failed') } } })
  const rc = await c.writer.executors().like.execute(LIKE_INTENT)
  assert.equal(rc.ok, false)
  assert.equal(rc.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(rc.definitelyNotSent, true)
  assert.equal(countOp(c.fake, 'click-await'), 0)
})

test('点击后抛错（页面内 click-await / arm 后的 await 抛错）：uncertain unknown/UNKNOWN_SENT，不重试', async () => {
  const a = makeWriter({ page: { throwOn: { 'click-await': new Error('evaluate failed') } } })
  const ra = await a.writer.executors().like.execute(LIKE_INTENT)
  assert.equal(ra.ok, false)
  assert.equal(ra.kind, 'unknown')
  assert.equal(ra.code, 'UNKNOWN_SENT')
  assert.equal(ra.uncertain, true)
  assert.equal(ra.definitelyNotSent, false)
  assert.equal(countOp(a.fake, 'click-await'), 1)
  assert.equal(countOp(a.fake, 'snapshot'), 1)
  const b = makeWriter({ page: { withClick: true, throwOn: { await: new Error('evaluate failed') } } })
  const rb = await b.writer.executors().like.execute(LIKE_INTENT)
  assert.equal(rb.ok, false)
  assert.equal(rb.kind, 'unknown')
  assert.equal(rb.code, 'UNKNOWN_SENT')
  assert.equal(rb.uncertain, true)
  assert.deepEqual(b.fake.clickCalls, ['[data-e2e="video-player-digg"]'])
  assert.equal(countOp(b.fake, 'await'), 1)
  // 发送前（insert）抛错：还没点发送 → 确定未发
  const c = makeWriter({ page: { throwOn: { insert: new Error('evaluate failed') } } })
  const rc = await c.writer.executors().comment.execute(COMMENT_INTENT)
  assert.equal(rc.ok, false)
  assert.equal(rc.uncertain, undefined)
  assert.equal(rc.code, 'PLATFORM_UNAVAILABLE')
  assert.equal(countOp(c.fake, 'click-await'), 0)
})

test('所有失败结果字段不变量：code 合法、uncertain 与 definitelyNotSent 互斥、回执 id 合法', async () => {
  const scenarios = [
    { page: { guard: { captcha: true } } },
    { page: { like: { state: null } } },
    { page: { timeouts: { digg: true } } },
    { page: { noFlip: { digg: true } } },
    { page: { responses: { digg: makeResponse({ status: 429, bodyText: '' }) } } },
    { page: { withClick: true, clickThrows: true } },
  ]
  for (const sc of scenarios) {
    const { writer } = makeWriter(sc)
    const res = await writer.executors().like.execute(LIKE_INTENT)
    if (res.ok === true) continue
    assert.equal(typeof res.code, 'string')
    assert.match(res.code, /^[A-Za-z][A-Za-z0-9_]{0,39}$/)
    assert.ok(!(res.uncertain === true && res.definitelyNotSent === true), 'uncertain 与 definitelyNotSent 不能同时为 true')
    assert.equal(typeof res.message, 'string')
    assert.ok(res.message.length > 0 && res.message.length <= 200)
    assert.equal(typeof res.kind, 'string')
  }
  // 成功/已存在的回执 id 符合网关 receipt 规则（非禁用前缀、≤200 字符）
  const okScenarios = [
    [{}, LIKE_INTENT],
    [{ page: { like: { state: 'yes' } } }, LIKE_INTENT],
    [{ page: { collect: { state: 'yes' } } }, FAV_INTENT],
    [{}, COMMENT_INTENT],
    [{ page: { commentOpen: true } }, COMMENT_INTENT],
  ]
  const badPrefix = /^(null|undefined|none|false|ok|unknown|simulat|queu|skip|cancel|cancl|error|fail)/i
  for (const [sc, intent] of okScenarios) {
    const { writer } = makeWriter(sc)
    const res = await writer.executors()[intent.action].execute(intent)
    assert.equal(res.ok, true)
    assert.equal(typeof res.receipt.id, 'string')
    assert.ok(res.receipt.id.length > 0 && res.receipt.id.length <= 200)
    assert.ok(!badPrefix.test(res.receipt.id), res.receipt.id)
    assert.ok(res.receipt.at > 0)
    assert.match(res.receipt.url, /^https:\/\/www\.douyin\.com\//)
  }
})

/* ───────────────────────── 10. C15 @ 通知：只读 + 草稿 ───────────────────────── */

function noticePayload(list, extra = {}) {
  return JSON.stringify({ status_code: 0, status_msg: 'ok', notice_list_v2: list, ...extra })
}
const MENTION_1 = {
  id: '90001',
  aweme_id: VIDEO_ID,
  cid: '555',
  content: '@大肥鱼 这个鱼竿好用吗？',
  create_time: 1797650000,
  from_user: { uid: '88001', nickname: '钓鱼的小李' },
}
const MENTION_2 = {
  notice_id: '90002',
  comment: { cid: '556', content: '@大肥鱼 下次带我去', aweme: { aweme_id: VIDEO_ID2 } },
  user: { user_id: '88002', nick_name: '周末去钓鱼' },
  timestamp: 1797650000000,
}

test('readMentions：成功解析 items + 待主人确认 drafts；只调用 1 次 notices 脚本，绝不点击/输入/发送', async () => {
  const { writer, fake, accounts } = makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: noticePayload([MENTION_1, MENTION_2], { unread_count: 2 }) } } })
  const res = await writer.readMentions({ limit: 20 })
  assert.equal(res.ok, true)
  assert.equal(res.items.length, 2)
  assert.equal(res.drafts.length, 2)
  assert.equal(res.unread, 2)
  assert.match(res.notice, /不会自动发/)
  assert.deepEqual(opNames(fake), ['notices'])
  assert.equal(countOp(fake, 'click'), 0)
  assert.equal(countOp(fake, 'insert'), 0)
  assert.equal(countOp(fake, 'click-await'), 0)
  assert.equal(countOp(fake, 'arm'), 0)
  assert.equal(countOp(fake, 'goto'), 0)
  assert.equal(withPageCount(accounts), 1)
  assert.equal(accounts.calls[0][1], '抖音')
  const arg = fake.ops[0].arg
  assert.match(arg.url, /notice_group=960/)
  assert.doesNotMatch(arg.url, /is_mark_read/)
  assert.match(arg.url, /count=20/)
  // 第一条：平铺字段
  const it = res.items[0]
  assert.equal(it.id, '90001')
  assert.equal(it.type, 'mention')
  assert.equal(it.awemeId, VIDEO_ID)
  assert.equal(it.commentId, '555')
  assert.deepEqual(it.from, { uid: '88001', nickname: '钓鱼的小李' })
  assert.equal(it.text, '@大肥鱼 这个鱼竿好用吗？')
  assert.equal(it.at, 1797650000000) // 秒 → 毫秒
  assert.equal(it.link, `https://www.douyin.com/video/${VIDEO_ID}`)
  // 第二条：嵌套 comment/aweme/user 结构
  const it2 = res.items[1]
  assert.equal(it2.id, '90002')
  assert.equal(it2.awemeId, VIDEO_ID2)
  assert.equal(it2.commentId, '556')
  assert.equal(it2.from.nickname, '周末去钓鱼')
  assert.equal(it2.from.uid, '88002')
  assert.equal(it2.at, 1797650000000)
  // 草稿：一律待主人确认、不自动发
  for (const d of res.drafts) {
    assert.equal(d.state, 'pending-owner-confirm')
    assert.equal(d.requiresOwnerConfirm, true)
    assert.equal(d.autoSend, false)
    assert.equal(d.action, 'replyComment')
    assert.equal(d.replyText, '')
    assert.match(d.link, /^https:\/\/www\.douyin\.com\/video\//)
  }
  assert.equal(res.drafts[0].target.commentId, '555')
  assert.equal(res.drafts[0].target.awemeId, VIDEO_ID)
  assert.equal(res.drafts[0].payload.rootRpid, '555')
  assert.equal(res.drafts[0].originalText, '@大肥鱼 这个鱼竿好用吗？')
  assert.equal(res.drafts[0].id, 'draft:90001')
  assert.equal(res.items[0].draft.id, 'draft:90001')
})

test('readMentions：空通知列表 ok:true；非 JSON / 登录失效 / 风控文案 / HTTP 拦截 / 被拦都返回明确的 ok:false', async () => {
  const empty = await makeWriter({}).writer.readMentions()
  assert.equal(empty.ok, true)
  assert.deepEqual(empty.items, [])
  assert.deepEqual(empty.drafts, [])
  assert.equal(empty.unread, null)
  // 非 JSON
  const a = await makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: '<html>verify</html>' } } }).writer.readMentions()
  assert.equal(a.ok, false)
  assert.equal(a.kind, 'risk')
  assert.deepEqual(a.items, [])
  // 空 body
  const a2 = await makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: '' } } }).writer.readMentions()
  assert.equal(a2.ok, false)
  // 登录失效 status_code=8
  const b = await makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 8 }) } } }).writer.readMentions()
  assert.equal(b.ok, false)
  assert.equal(b.kind, 'login')
  // 限流文案
  const c = await makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: JSON.stringify({ status_code: 2, status_msg: '操作频繁，请稍后再试' }) } } }).writer.readMentions()
  assert.equal(c.ok, false)
  assert.equal(c.kind, 'risk')
  // HTTP 403
  const d = await makeWriter({ page: { notice: { status: 403, headers: {}, bodyText: '' } } }).writer.readMentions()
  assert.equal(d.ok, false)
  assert.equal(d.kind, 'risk')
  // 页面不在抖音/网络不通（status 0）
  const e = await makeWriter({ page: { notice: { status: 0, error: 'not-douyin-origin', bodyText: '' } } }).writer.readMentions()
  assert.equal(e.ok, false)
  assert.equal(e.kind, 'unavailable')
  // withPage 被拦（verify）
  const page = fakeDouyin()
  const accounts = fakePlatformAccounts({ state: 'verify', page: page.page })
  const w = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {} })
  const f = await w.readMentions()
  assert.equal(f.ok, false)
  assert.equal(f.kind, 'captcha')
  assert.deepEqual(f.items, [])
  assert.equal(page.ops.length, 0)
  // 所有失败都不带 drafts
  for (const r of [a, a2, b, c, d, e, f]) assert.deepEqual(r.drafts, [])
})

test('draftReply：合法生成待确认草稿（不发送、不入队）；空/超长/控制字符文本被拒；不触页面', async () => {
  const { writer, fake, accounts } = makeWriter({})
  const mention = normalizeMention(MENTION_1, 0)
  const r = writer.draftReply(mention, '这个鱼竿偏软，适合小鲫鱼～')
  assert.equal(r.ok, true)
  assert.equal(r.draft.state, 'pending-owner-confirm')
  assert.equal(r.draft.autoSend, false)
  assert.equal(r.draft.requiresOwnerConfirm, true)
  assert.equal(r.draft.action, 'replyComment')
  assert.equal(r.draft.target.commentId, '555')
  assert.equal(r.draft.payload.text, '这个鱼竿偏软，适合小鲫鱼～')
  assert.equal(r.draft.payload.rootRpid, '555')
  assert.equal(r.draft.replyText, '这个鱼竿偏软，适合小鲫鱼～')
  assert.equal(r.draft.link, `https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(r.draft.originalText, '@大肥鱼 这个鱼竿好用吗？')
  assert.match(r.notice, /不会自动发送/)
  assert.equal(fake.ops.length, 0)
  assert.equal(accounts.calls.length, 0)
  const bad = [
    [mention, ''],
    [mention, '  \n '],
    [mention, '好'.repeat(1001)],
    [mention, '你好\u0007'],
    [null, '你好'],
    [mention, 123],
  ]
  for (const [m, t] of bad) {
    const rb = writer.draftReply(m, t)
    assert.equal(rb.ok, false, String(t))
    assert.equal(rb.error, 'INVALID_INPUT')
    assert.ok(rb.message.length > 0)
  }
  assert.equal(fake.ops.length, 0)
  assert.equal(accounts.calls.length, 0)
  // 纯函数草稿/校验也可单独用
  assert.equal(validateReplyText('   ').length > 0, true)
  const draft = buildDraft(mention, '好的', 123)
  assert.equal(draft.autoSend, false)
  assert.equal(draft.createdAt, 123)
  // 通知里抽查：normalizeMention 对异常输入返回 null
  assert.equal(normalizeMention(null), null)
  assert.equal(normalizeMention('x'), null)
})

/* ───────────── 私信（分享给主人用） ───────────── */

function fakeDmPage(opt = {}) {
  const st = { editor: '', sent: [], clicks: [], gotos: [], typed: [], at: opt.at ?? 0 }
  const page = {
    goto: async (url) => { st.gotos.push(url) },
    click: async (sel) => { st.clicks.push(sel) },
    insertText: async (text) => { st.editor += opt.mangle ? text + '错' : text },
    type: async (sel, key) => {
      st.typed.push(key)
      if (key === '\n' && opt.lands !== false) st.sent.push({ id: '7450000000000000001', mine: true, text: st.editor, at: st.at })
      st.editor = ''
    },
    evaluate: async (script) => {
      const s = String(script)
      if (s.includes('data-fish-dm')) return opt.noButton ? false : true
      if (s.includes('ChatHeaderuser')) return { ready: true, head: opt.head ?? '测试主人', title: '测试主人的抖音 - 抖音' }
      // pending：前几轮只有本地回显（脚本把 serverId -1 记成空 id）
      if (s.includes('__reactFiber')) return st.sent.length && opt.pending > 0 && opt.pending-- ? st.sent.map((m) => ({ ...m, id: '' })) : st.sent
      if (s.includes('execCommand')) { st.editor = ''; return true }
      return st.editor + '\u200b'
    },
  }
  return { page, st }
}

function makeDmWriter(opt = {}) {
  const fake = fakeDmPage(opt)
  const accounts = fakePlatformAccounts({ page: fake.page })
  const clock = fakeClock()
  fake.st.at = clock.now()
  const writer = createDouyinWrite({ platformAccounts: accounts, clock, sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30, confirmTimeoutMs: 30 })
  return { writer, fake, accounts }
}

const DM = (text = '给你看个好玩的视频 https://www.bilibili.com/video/BV1xx411c7mD', extra = {}) => ({
  action: 'share', target: { platform: 'douyin', kind: 'dm', chatId: SEC_UID }, payload: { text }, idempotencyKey: 'dm-k1', ...extra,
})

test('sendDm：打开主页 → 私信 → 核对聊天头 → 输入 → 回车；聊天里读到自己这条才算成功，回执是 serverId；同 key 不重发', async () => {
  const { writer, fake } = makeDmWriter()
  const r = await writer.sendDm(DM('第一行\n第二行'))
  assert.equal(r.ok, true)
  assert.equal(r.receipt.id, '7450000000000000001')
  // 跳页打开会话，发完跳回停靠页，别停在会话页把之后的消息秒标已读
  assert.deepEqual(fake.st.gotos, [userUrl(SEC_UID), 'https://www.douyin.com/user/self'])
  assert.deepEqual(fake.st.clicks, ['[data-fish-dm="open"]', SELECTORS.dmEditor ?? '.editor-kit-container[contenteditable="true"]'])
  assert.equal(fake.st.sent[0].text, '第一行 第二行', '换行会被抖音当成发送，先压成空格')
  assert.deepEqual(fake.st.typed, ['\n'])
  const again = await writer.sendDm(DM('第一行\n第二行'))
  assert.equal(again.ok, true)
  assert.equal(fake.st.typed.length, 1, '同一个幂等键不再碰页面')
})

test('sendDm：发错人 / 没私信按钮 / 输入对不上 → 确定没发、没按回车；按了回车却没看到 → unknown 且不重发', async () => {
  // 2026-12-22 实号：刚读完私信浏览器还被占着，回复第一次就失败；点发送前的忙/没起来要等一下再试
  {
    const { writer, fake, accounts } = makeDmWriter()
    const real = accounts.withPage
    let n = 0
    accounts.withPage = async (...a) => { if (++n === 1) throw Object.assign(new Error('抖音 正在使用'), { code: 'BUSY' }); return await real(...a) }
    const r = await writer.sendDm(DM('忙一下再发', { idempotencyKey: 'busy-1' }))
    assert.equal(r.ok, true)
    assert.equal(n, 2)
    assert.equal(fake.st.typed.length, 1)
  }
  const wrong = makeDmWriter({ head: '别人' })
  const r1 = await wrong.writer.sendDm(DM())
  assert.equal(r1.ok, false); assert.equal(r1.definitelyNotSent, true); assert.deepEqual(wrong.fake.st.typed, [])
  const nobtn = makeDmWriter({ noButton: true })
  const r2 = await nobtn.writer.sendDm(DM())
  assert.equal(r2.definitelyNotSent, true); assert.equal(nobtn.fake.st.clicks.length, 0)
  const mangled = makeDmWriter({ mangle: true })
  const r3 = await mangled.writer.sendDm(DM())
  assert.equal(r3.definitelyNotSent, true); assert.deepEqual(mangled.fake.st.typed, [])
  const lost = makeDmWriter({ lands: false })
  const r4 = await lost.writer.sendDm(DM())
  assert.equal(r4.ok, false); assert.notEqual(r4.definitelyNotSent, true); assert.equal(r4.code, 'UNKNOWN_SENT')
  await lost.writer.sendDm(DM())
  assert.equal(lost.fake.st.typed.length, 1, '结果不明也不重发')
  // 只有数字 uid 打不开主页
  const r5 = await makeDmWriter().writer.sendDm(DM('hi', { target: { platform: 'douyin', kind: 'dm', chatId: '880001' }, idempotencyKey: 'dm-k5' }))
  assert.equal(r5.definitelyNotSent, true)
})

test('sendDm：回显先没有 serverId（还在发），过几轮才拿到 id → 等到真 id 才算成功，只按一次回车', async () => {
  const opt = { pending: 2 }
  const { writer, fake } = makeDmWriter(opt)
  const r = await writer.sendDm(DM('慢一点的回显', { idempotencyKey: 'slow-echo' }))
  assert.equal(r.ok, true)
  assert.equal(r.receipt.id, '7450000000000000001')
  assert.equal(opt.pending, 0, '两轮没 id 的回显都等过去了')
  assert.deepEqual(fake.st.typed, ['\n'])
  // 一直只有回显（serverId -1）：服务器没确认，判结果不明，不重按回车（2026-12-24 实号：主人没收到）
  const stuck = makeDmWriter({ pending: 1e9 })
  const r2 = await stuck.writer.sendDm(DM('一直没回 id', { idempotencyKey: 'stuck-echo' }))
  assert.equal(r2.ok, false)
  assert.equal(r2.code, 'UNKNOWN_SENT')
  assert.deepEqual(stuck.fake.st.typed, ['\n'])
})

/* ───────────── 分享卡片（视频页分享面板） ───────────── */

function makeShareWriter(opt = {}) {
  const st = { gotos: [], hovers: 0, clicks: [], button: opt.button ?? '分享', flips: opt.flips !== false }
  const page = {
    goto: async (url) => { st.gotos.push(url) },
    hover: opt.noHover ? undefined : async () => { st.hovers += 1 },
    click: async (sel) => { st.clicks.push(sel); if (st.flips) st.button = '捎句话' },
    waitForResponse: async () => (opt.response ?? null),
    evaluate: async (script) => {
      const s = String(script)
      if (s.includes('video-share-icon-container')) return opt.noIcon ? false : true
      if (s.includes('__reactFiber$')) return st.hovers >= (opt.panelAfter ?? 1) && !opt.notInPanel ? st.button : ''
      if (s.includes('data-fish-share="1"')) return st.button
      return null
    },
  }
  if (opt.noHover) delete page.hover
  const accounts = fakePlatformAccounts({ page })
  const writer = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, confirmTimeoutMs: 30, panelWaitMs: 0 })
  return { writer, st, accounts }
}

const SHARE = (extra = {}) => ({
  action: 'share', target: { platform: 'douyin', kind: 'dm', chatId: SEC_UID },
  payload: { site: 'douyin', videoId: '7300000000000000001', text: '看这个' }, idempotencyKey: 'share-k1', ...extra,
})

test('shareVideo：打开视频页 → 悬停分享 → 按 secUid 找到主人那行点「分享」→ 按钮变「捎句话」算成功；同 key 不重发', async () => {
  const { writer, st } = makeShareWriter({ panelAfter: 2 })
  const r = await writer.shareVideo(SHARE())
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(st.gotos, [videoUrl('7300000000000000001')])
  assert.equal(st.hovers, 2, '第一次悬停没弹面板就再试')
  assert.deepEqual(st.clicks, ['[data-fish-share="1"]'])
  const again = await writer.shareVideo(SHARE())
  assert.equal(again.ok, true)
  assert.equal(st.clicks.length, 1, '同一个幂等键不再点')
  // 发送接口回了 200 也算成功，哪怕按钮没来得及变
  const resp = makeShareWriter({ flips: false, response: { ok: true, status: 200, method: 'POST' } })
  assert.equal((await resp.writer.shareVideo(SHARE())).ok, true)
  // 已经是「捎句话」：之前分享过，不再点
  const done = makeShareWriter({ button: '捎句话' })
  assert.equal((await done.writer.shareVideo(SHARE())).ok, true)
  assert.equal(done.st.clicks.length, 0)
})

test('shareVideo：点之前失败（没分享按钮/面板里没有主人/不能悬停/目标不对）→ 确定没发；点了没反应 → unknown 不重点', async () => {
  for (const opt of [{ noIcon: true }, { notInPanel: true }, { noHover: true }]) {
    const { writer, st } = makeShareWriter(opt)
    const r = await writer.shareVideo(SHARE())
    assert.equal(r.ok, false, JSON.stringify(opt))
    assert.equal(r.definitelyNotSent, true, JSON.stringify(opt))
    assert.equal(st.clicks.length, 0)
  }
  const bad = makeShareWriter()
  assert.equal((await bad.writer.shareVideo(SHARE({ target: { platform: 'douyin', chatId: '880001' }, idempotencyKey: 'x1' }))).definitelyNotSent, true, '数字 uid 认不出人')
  assert.equal((await bad.writer.shareVideo(SHARE({ payload: { site: 'bili', videoId: 'BV1xx411c7mD' }, idempotencyKey: 'x2' }))).definitelyNotSent, true)
  assert.equal(bad.accounts.calls.length, 0, '参数不对不开浏览器')
  const lost = makeShareWriter({ flips: false })
  const r = await lost.writer.shareVideo(SHARE())
  assert.equal(r.ok, false)
  assert.notEqual(r.definitelyNotSent, true)
  assert.equal(r.code, 'UNKNOWN_SENT')
  await lost.writer.shareVideo(SHARE())
  assert.equal(lost.st.clicks.length, 1, '结果不明也不重点')
})

test('readOwnerDm：只打开设置里主人的会话读文字消息，标出自己发的；没开私信回复或没填 secUid 就不读', async () => {
  const fake = fakeDmPage()
  fake.st.sent.push({ id: 'm1', mine: false, text: '主人说的话', at: 5000 }, { id: 'm2', mine: true, text: '鱼回的话', at: 6000 }, { id: 'm3', mine: false, text: '', at: 7000 })
  const config = { douyin: true, douyinGroupChat: false, dmAutoReply: true, douyinOwner: `880001 ${SEC_UID}` }
  const writer = createDouyinWrite({ platformAccounts: fakePlatformAccounts({ page: fake.page }), clock: fakeClock(), config, sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30 })
  assert.equal(writer.readOwnerDm.ready(), true)
  const out = await writer.readOwnerDm(fake.page)
  assert.deepEqual(fake.st.gotos, [userUrl(SEC_UID), 'https://www.douyin.com/user/self'], '数字 uid 打不开主页，只开 secUid；读完回停靠页')
  assert.deepEqual(out.messages.map((m) => [m.messageId, m.fromSelf, m.senderId]), [['m1', false, SEC_UID], ['m2', true, SEC_UID]])
  // 实号：主人发的也标 isMyMessage=true；填了主人数字 uid 就按 sender 判断
  const real = fakeDmPage()
  real.st.sent.push({ id: 'r1', mine: true, sender: '880001', text: 'hi', at: 1 }, { id: 'r2', mine: true, sender: '990632', text: '鱼说的', at: 2 })
  assert.deepEqual((await writer.readOwnerDm(real.page)).messages.map((m) => [m.messageId, m.fromSelf]), [['r1', false], ['r2', true]])
  // 聊天头对不上（打开的不是主人）：一条都不读
  const wrong = fakeDmPage({ head: '别人' })
  wrong.st.sent.push({ id: 'x', mine: false, text: '陌生人', at: 1 })
  assert.deepEqual((await writer.readOwnerDm(wrong.page)).messages, [])
  for (const c of [{ ...config, dmAutoReply: false }, { ...config, douyin: false }, { ...config, douyinOwner: '880001' }]) {
    assert.equal(createDouyinWrite({ config: c }).readOwnerDm.ready(), false)
  }
})

/** 停在停靠页的假页面：带顶栏私信入口，弹层里有（或没有）主人那一行。 */
function fakeParkedPage(opt = {}) {
  const PARK = 'https://www.douyin.com/user/self'
  const st = { url: PARK, gotos: [], clicks: [], panel: false, chat: false, sent: opt.sent || [] }
  const page = {
    url: () => st.url,
    goto: async (u) => { st.gotos.push(u); st.url = u; st.panel = false; st.chat = false },
    click: async (sel) => {
      st.clicks.push(sel)
      if (sel === '[data-e2e="im-entry"]') { st.panel = !st.panel; if (!st.panel && !opt.editorSticks) st.chat = false }
      if (sel === '[data-fish-im="row"]') st.chat = true
      if (sel === '[data-fish-dm="open"]') st.chat = true
    },
    evaluate: async (script) => {
      const s = String(script)
      if (s.includes('data-fish-im')) return st.panel && opt.row !== false ? '测试主人' : ''
      if (s.startsWith('!!document')) return st.chat
      if (s.includes('im-entry')) return 0
      if (s.includes('data-fish-dm')) return true
      if (s.includes('ChatHeaderuser')) return { ready: st.chat, head: opt.head ?? '测试主人', title: '测试主人的抖音 - 抖音' }
      if (s.includes('__reactFiber')) return st.chat ? st.sent : []
      return ''
    },
  }
  return { page, st }
}

test('readOwnerDm 页内弹层：停在停靠页时点顶栏私信入口、按 sec_uid 认出主人那一行，读完关弹层，一次都不跳页', async () => {
  const config = { douyin: true, douyinGroupChat: false, dmAutoReply: true, douyinOwner: SEC_UID }
  const fake = fakeParkedPage({ sent: [{ id: 'm1', mine: false, text: '在吗', at: 1 }] })
  const writer = createDouyinWrite({ config, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30 })
  const out = await writer.readOwnerDm(fake.page)
  assert.deepEqual(out.messages.map((m) => m.messageId), ['m1'])
  assert.deepEqual(fake.st.gotos, [], '页内读完不跳页')
  assert.deepEqual(fake.st.clicks, ['[data-e2e="im-entry"]', '[data-fish-im="row"]', '[data-e2e="im-entry"]'])
  // 关弹层后编辑器还在（会把之后的消息秒标已读）：跳回停靠页
  const sticky = fakeParkedPage({ editorSticks: true, sent: [{ id: 'm1', mine: false, text: '在吗', at: 1 }] })
  await writer.readOwnerDm(sticky.page)
  assert.deepEqual(sticky.st.gotos, ['https://www.douyin.com/user/self'])
})

test('readOwnerDm 页内弹层失败就退回跳页：弹层里找不到主人 / 聊天头对不上，都改走主页 → 私信，读完回停靠页', async () => {
  const config = { douyin: true, douyinGroupChat: false, dmAutoReply: true, douyinOwner: SEC_UID }
  const writer = createDouyinWrite({ config, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30 })
  for (const opt of [{ row: false }, { head: '别人' }]) {
    const fake = fakeParkedPage({ ...opt, sent: [{ id: 'm1', mine: false, text: '在吗', at: 1 }] })
    const out = await writer.readOwnerDm(fake.page)
    assert.deepEqual(fake.st.gotos, [userUrl(SEC_UID), 'https://www.douyin.com/user/self'], JSON.stringify(opt))
    assert.equal(fake.st.clicks.filter((c) => c === '[data-e2e="im-entry"]').length, 2, '弹层打开过就要关掉')
    // 聊天头对不上时跳页那条路也核对不过，一条都不读；找不到行时跳页能读到
    assert.equal(out.messages.length, opt.head ? 0 : 1, JSON.stringify(opt))
  }
})

test('peekUnread.listen：装上 WS 监听；第一次装上没看到连接就刷新一次停靠页，下一次读角标跳过；不支持就返回 null（一直开着，没有开关）', async () => {
  const PARK = 'https://www.douyin.com/user/self'
  const config = { douyin: true, dmAutoReply: true, douyinOwner: SEC_UID }
  const writer = createDouyinWrite({ config, clock: fakeClock() })
  const watch = { alive: true, open: false, openedAt: 0, lastSignalAt: 0 }
  const asked = []
  const st = { gotos: [] }
  const page = {
    url: () => PARK,
    goto: async (u) => { st.gotos.push(u) },
    evaluate: async () => 3,
    watchWs: async (o) => { asked.push(o); return watch },
  }
  assert.equal(await writer.peekUnread.listen(page), watch)
  assert.deepEqual(asked, [{ match: 'frontier-im', minBytes: 200 }])
  assert.deepEqual(st.gotos, [PARK], '装上前已连好的 WS 看不到，刷新一次让页面重连')
  assert.equal(await writer.peekUnread(page), -2, '刚刷新，角标还没渲染')
  assert.equal(await writer.peekUnread(page), 3)
  await writer.peekUnread.listen(page)
  assert.deepEqual(st.gotos, [PARK], '只刷新一次')
  assert.equal(await writer.peekUnread.listen({ url: () => PARK }), null)
})

test('peekUnread：不在停靠页（多半在刷视频）同一页停够 30 秒才跳回并返回 -2；停靠页上才读角标；没有私信入口返回 -1', async () => {
  const config = { douyin: true, dmAutoReply: true, douyinOwner: SEC_UID }
  const clock = fakeClock()
  const writer = createDouyinWrite({ config, clock })
  const PARK = 'https://www.douyin.com/user/self'
  const make = (entry) => {
    const st = { gotos: [], url: 'https://www.douyin.com/user/self/xxx' }
    return {
      st,
      page: {
        url: () => st.url,
        goto: async (u) => { st.gotos.push(u); st.url = u },
        evaluate: async (s) => (String(s).includes('im-entry') ? entry : null),
      },
    }
  }
  // 停在别的页：可能正在刷视频，先不拽走；同一页停够 30 秒再回停靠页，这次不读角标
  const a = make(2)
  assert.equal(await writer.peekUnread(a.page), -2)
  assert.deepEqual(a.st.gotos, [], '刚到这页，不打断')
  clock.advance(20000)
  a.st.url = 'https://www.douyin.com/video/1'
  assert.equal(await writer.peekUnread(a.page), -2)
  clock.advance(20000)
  assert.equal(await writer.peekUnread(a.page), -2)
  assert.deepEqual(a.st.gotos, [], '还在换页（刷着），不打断')
  clock.advance(10000)
  assert.equal(await writer.peekUnread(a.page), -2)
  assert.deepEqual(a.st.gotos, [PARK])
  // 下一次已在停靠页：读出真实未读数，不再跳转
  assert.equal(await writer.peekUnread(a.page), 2)
  assert.deepEqual(a.st.gotos, [PARK])
  // 已经在停靠页：不再跳转
  const b = make(0)
  b.st.url = PARK
  assert.equal(await writer.peekUnread(b.page), 0)
  assert.deepEqual(b.st.gotos, [])
  // 找不到私信入口（没登录/页面改版）：-1，调用方退回定时轮询
  const c = make(-1)
  c.st.url = PARK
  assert.equal(await writer.peekUnread(c.page), -1)
  assert.equal(writer.peekUnread.ready(), true)
  assert.equal(createDouyinWrite({ config: { ...config, dmAutoReply: false } }).peekUnread.ready(), true, '只开群聊也盯未读')
  assert.equal(createDouyinWrite({ config: { ...config, dmAutoReply: false, douyinGroupChat: false } }).peekUnread.ready(), false)
})

/* ───────────── 私信非文字消息与收藏表情（2026-12-23） ───────────── */

test('douyinDmText：分享卡片带标准链接；表情/续火花/图片给一句话和媒体；认不出的不收', async () => {
  const { douyinDmText } = await import('../lib/adapters/douyin-write.mjs')
  const share = douyinDmText({ type: 8, awemeId: VIDEO_ID, title: '猫猫【翻车】', author: '小王' })
  assert.equal(share.text, `[分享了一个视频] 《猫猫 翻车》 作者：小王 https://www.douyin.com/video/${VIDEO_ID}`)
  assert.equal(share.media, undefined)
  assert.equal(douyinDmText({ aweType: 800 }).text, '[分享了一个视频] （没拿到视频链接）')
  assert.deepEqual(douyinDmText({ type: 5, name: '比心', url: 'https://p3.douyinpic.com/s.gif' }), { text: '[发了一个表情：比心]', media: { type: 'sticker', url: 'https://p3.douyinpic.com/s.gif', name: '比心' } })
  assert.deepEqual(douyinDmText({ aweType: 507, url: 'javascript:alert(1)' }), { text: '[发了一个表情包]', media: { type: 'sticker' } })
  assert.equal(douyinDmText({ dom: 'emoji', name: '续火花' }).text, '[续火花：续火花]')
  assert.deepEqual(douyinDmText({ aweType: 2702, url: 'https://p3.douyinpic.com/i.jpg' }), { text: '[发了一张图片]', media: { type: 'image', url: 'https://p3.douyinpic.com/i.jpg' } })
  assert.equal(douyinDmText({ dom: 'audio' }).text, '[发了一段语音]')
  assert.deepEqual(douyinDmText({ text: '你好' }), { text: '你好' })
  assert.equal(douyinDmText({ type: 99 }), null, '认不出又没字的消息不交给回复流程')
  assert.equal(douyinDmText(null), null)
})

test('readOwnerDm：表情/图片/分享卡片也收，带 media 和消息号；文字照旧', async () => {
  const fake = fakeDmPage()
  fake.st.sent.push(
    { id: 's1', mine: false, text: '', at: 1, type: 5, name: '比心', url: 'https://p3.douyinpic.com/s.gif', stickerId: '777' },
    { id: 'v1', mine: false, text: '', at: 2, type: 8, awemeId: VIDEO_ID, title: '猫' },
    { id: 'i1', mine: false, text: '', at: 3, aweType: 2702, url: 'https://p3.douyinpic.com/i.jpg' },
    { id: 'x1', mine: false, text: '', at: 4, type: 99 },
  )
  const config = { douyin: true, dmAutoReply: true, douyinOwner: SEC_UID }
  const writer = createDouyinWrite({ platformAccounts: fakePlatformAccounts({ page: fake.page }), clock: fakeClock(), config, sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30 })
  const out = (await writer.readOwnerDm(fake.page)).messages
  assert.deepEqual(out.map((m) => m.messageId), ['s1', 'v1', 'i1'])
  assert.equal(out[0].text, '[发了一个表情：比心]')
  assert.deepEqual(out[0].media, { type: 'sticker', url: 'https://p3.douyinpic.com/s.gif', name: '比心', messageId: 's1', stickerId: '777' })
  assert.ok(out[1].text.endsWith(`https://www.douyin.com/video/${VIDEO_ID}`))
  assert.equal(out[1].media, undefined)
  assert.equal(out[2].media.type, 'image')
})

function makeCollectWriter(opt = {}) {
  const fake = fakeDmPage()
  const st = { hovers: [], marks: 0, menus: 0, waits: [] }
  const base = fake.page.evaluate
  fake.page.hover = async (sel) => { st.hovers.push(sel) }
  fake.page.waitForResponse = async (part) => { st.waits.push(part); if (opt.resp === undefined) throw new Error('timeout'); return opt.resp }
  fake.page.evaluate = async (script) => {
    const s = String(script)
    if (s.includes('data-fish-sticker')) { st.marks++; return opt.mark ?? 'ok' }
    if (s.includes('data-fish-collect')) { st.menus++; return opt.menu ?? 'ok' }
    if (s.includes('收藏成功')) return opt.toast === true
    return base(script)
  }
  const accounts = fakePlatformAccounts({ page: fake.page })
  const writer = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30, confirmTimeoutMs: 30, panelWaitMs: 1 })
  return { writer, fake, st, accounts }
}
const COLLECT = (messageId = '7450000000000000009') => ({ action: 'collectSticker', target: { platform: 'douyin', kind: 'dm', chatId: SEC_UID }, payload: { messageId } })

test('collectSticker：悬停表情 → 点「添加到表情」，接口 status_code=0 才算成功；同一条消息只点一次', async () => {
  const { writer, fake, st } = makeCollectWriter({ resp: { ok: true, method: 'POST', body: { status_code: 0 } } })
  const r = await writer.collectSticker(COLLECT())
  assert.equal(r.ok, true)
  assert.equal(r.receipt.id, 'sticker:7450000000000000009')
  assert.deepEqual(st.hovers, ['[data-fish-sticker="1"]'])
  assert.deepEqual(st.waits, ['sticker/collect'])
  assert.deepEqual(fake.st.clicks, ['[data-fish-dm="open"]', '[data-fish-collect="1"]'])
  const again = await writer.collectSticker(COLLECT())
  assert.equal(again.ok, true)
  assert.equal(fake.st.clicks.length, 2, '同一条表情不再碰页面')
})

test('collectSticker：点了没反馈 → unknown 且不重点；页面提示成功也算；菜单没入口/不是表情 → 确定没点', async () => {
  {
    const { writer, fake } = makeCollectWriter()
    const r = await writer.collectSticker(COLLECT('m-unknown'))
    assert.equal(r.ok, false); assert.equal(r.uncertain, true); assert.equal(r.code, 'UNKNOWN_SENT')
    const again = await writer.collectSticker(COLLECT('m-unknown'))
    assert.equal(again.uncertain, true)
    assert.equal(fake.st.clicks.filter((c) => c.includes('collect')).length, 1, 'unknown 也只点一次')
  }
  {
    const { writer } = makeCollectWriter({ resp: { ok: true, method: 'POST', body: { status_code: 8 } } })
    const r = await writer.collectSticker(COLLECT('m-code'))
    assert.equal(r.uncertain, true, '点过之后平台报错也不敢说没收上')
  }
  {
    const { writer } = makeCollectWriter({ toast: true })
    assert.equal((await writer.collectSticker(COLLECT('m-toast'))).ok, true)
  }
  {
    const { writer, fake, st } = makeCollectWriter({ menu: '' })
    const r = await writer.collectSticker(COLLECT('m-menu'))
    assert.equal(r.definitelyNotSent, true); assert.equal(r.code, 'PLATFORM_NO_UI')
    assert.equal(st.hovers.length, 3)
    assert.equal(fake.st.clicks.some((c) => c.includes('collect')), false)
    // 确定没点的失败不缓存：下次还能再试
    await writer.collectSticker(COLLECT('m-menu'))
    assert.equal(st.hovers.length, 6)
  }
  {
    const { writer } = makeCollectWriter({ menu: 'already' })
    const r = await writer.collectSticker(COLLECT('m-already'))
    assert.equal(r.ok, true); assert.equal(r.already, true)
  }
  {
    const { writer } = makeCollectWriter({ mark: 'not-sticker' })
    assert.equal((await writer.collectSticker(COLLECT('m-text'))).code, 'INVALID_INPUT')
  }
  {
    const { writer, accounts } = makeCollectWriter()
    assert.equal((await writer.collectSticker(COLLECT('bad id!'))).code, 'INVALID_INPUT')
    assert.equal((await writer.collectSticker({ target: { chatId: '12345678' }, payload: { messageId: 'm1' } })).code, 'INVALID_INPUT')
    assert.equal(accounts.calls.length, 0, '参数不对就不碰浏览器')
  }
})

/* ───── shareComment：评论自己的分享面板（面板未实号核对，按视频分享面板的样子认人） ───── */

function makeCommentShareWriter(opt = {}) {
  const VID = '7300000000000000001'
  const st = { gotos: [], clicks: [], marks: [], button: opt.button ?? '分享' }
  const page = {
    goto: async (url) => { st.gotos.push(url) },
    click: async (sel) => { st.clicks.push(sel); if (sel === '[data-fish-share="1"]' && opt.flips !== false) st.button = '捎句话' },
    waitForResponse: async () => (opt.response ?? null),
    url: () => `https://www.douyin.com/video/${VID}`,
    evaluate: async (script) => {
      const s = String(script)
      if (s.startsWith('/*fish-write:snapshot')) return { url: `https://www.douyin.com/video/${VID}`, guard: opt.guard || {}, video: { scope: true, ids: [VID] } }
      if (s.includes('comment-item')) { st.marks.push(s); return opt.found ?? 'ok' }
      if (s.includes('__reactFiber$')) return st.clicks.includes('[data-fish-cshare="1"]') && !opt.notInPanel ? st.button : ''
      if (s.includes('data-fish-share="1"')) return st.button
      return { url: `https://www.douyin.com/video/${VID}`, guard: opt.guard || {}, video: { scope: true, ids: [VID] } }
    },
  }
  const accounts = fakePlatformAccounts({ page })
  const writer = createDouyinWrite({ platformAccounts: accounts, clock: fakeClock(), sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30, confirmTimeoutMs: 30, panelWaitMs: 0 })
  return { writer, st }
}
const CSHARE = (extra = {}) => ({
  action: 'share', target: { platform: 'douyin', kind: 'dm', chatId: SEC_UID },
  payload: { videoId: '7300000000000000001', cid: '7450000000000000001', commentText: '这刀工是在切菜还是在超度[捂脸]' }, idempotencyKey: 'cshare-k1', ...extra,
})

test('shareComment：打开视频页 → 按 cid 找到那条评论点它的「分享」→ 面板里按 secUid 点主人那行 → 按钮变「捎句话」算成功；同 key 不重发', async () => {
  const { writer, st } = makeCommentShareWriter()
  const r = await writer.shareComment(CSHARE())
  assert.equal(r.ok, true, JSON.stringify(r))
  assert.deepEqual(st.gotos, ['https://www.douyin.com/video/7300000000000000001'])
  assert.deepEqual(st.clicks, ['[data-fish-cshare="1"]', '[data-fish-share="1"]'])
  assert.match(st.marks[0], /7450000000000000001/)
  assert.match(st.marks[0], /这刀工是在切菜还是在超度"/, '原文兜底去掉了 [捂脸] 这类表情码')
  assert.equal((await writer.shareComment(CSHARE())).ok, true)
  assert.equal(st.clicks.length, 2, '同一个幂等键不再点')
  // 之前就分享过（面板里已是「捎句话」）：不再点
  const done = makeCommentShareWriter({ button: '捎句话' })
  assert.equal((await done.writer.shareComment(CSHARE())).ok, true)
  assert.deepEqual(done.st.clicks, ['[data-fish-cshare="1"]'])
})

test('shareComment：点发送之前失败（没找到评论/没分享按钮/面板里没有主人/参数不对）→ 确定没发；点了没反应 → unknown 不重点', async () => {
  for (const opt of [{ found: '' }, { found: 'no-button' }, { notInPanel: true }]) {
    const { writer, st } = makeCommentShareWriter(opt)
    const r = await writer.shareComment(CSHARE())
    assert.equal(r.ok, false, JSON.stringify(opt))
    assert.equal(r.definitelyNotSent, true, JSON.stringify(opt))
    assert.equal(st.clicks.includes('[data-fish-share="1"]'), false)
  }
  for (const bad of [{ target: { platform: 'douyin', chatId: '12345' } }, { payload: { videoId: 'x', cid: '7450000000000000001' } }, { payload: { videoId: '7300000000000000001', commentText: '短' } }]) {
    const { writer, st } = makeCommentShareWriter()
    const r = await writer.shareComment(CSHARE(bad))
    assert.equal(r.definitelyNotSent, true, JSON.stringify(bad))
    assert.equal(st.gotos.length, 0)
  }
  const { writer, st } = makeCommentShareWriter({ flips: false })
  const r = await writer.shareComment(CSHARE())
  assert.equal(r.ok, false)
  assert.equal(r.uncertain, true)
  assert.equal((await writer.shareComment(CSHARE())).uncertain, true)
  assert.equal(st.clicks.filter((c) => c === '[data-fish-share="1"]').length, 1, '不确定也不再点')
  // 发送接口回了就算成功，哪怕按钮没来得及变
  assert.equal((await makeCommentShareWriter({ flips: false, response: { ok: true, status: 200, method: 'POST' } }).writer.shareComment(CSHARE())).ok, true)
})

test('sendSticker：抖音表情按名字点面板，回执要 type 5 且名字对上；QQ 图片走上传，确认框收件人不对就取消不发', async () => {
  const mk = (opt = {}) => {
    const clock = fakeClock()
    const st = { clicks: [], uploads: [], sent: [], cancel: 0 }
    const page = {
      goto: async () => {},
      click: async (sel) => {
        st.clicks.push(sel)
        if (sel === '[data-fish-emo="1"]') st.sent.push({ id: '7723072168812643882', mine: true, type: 5, name: '比心', at: clock.now() })
        if (sel === '[data-fish-up="1"]') st.sent.push({ id: '7723072979084756521', mine: true, type: 27, aweType: 2702, at: clock.now() })
      },
      upload: async (sel, file) => { st.uploads.push([sel, file]) },
      evaluate: async (script) => {
        const s = String(script)
        if (s.includes('data-fish-dm')) return true
        if (s.includes('ChatHeaderuser')) return { ready: true, head: '测试主人', title: '测试主人的抖音 - 抖音' }
        if (s.includes('data-fish-emo')) return s.includes('"比心"')
        if (s.includes('data-fish-up')) return opt.other ? 'other' : (s.includes('"测试主人"') ? 'ok' : '')
        if (s.includes('取消')) { st.cancel++; return true }
        if (s.includes('__reactFiber')) return st.sent
        return ''
      },
    }
    const writer = createDouyinWrite({ platformAccounts: fakePlatformAccounts({ page }), clock, sleep: async () => {}, pollMs: 10, openWaitMs: 30, editorWaitMs: 30, confirmTimeoutMs: 30, panelWaitMs: 30 })
    return { writer, st }
  }
  const S = (payload, key) => ({ action: 'sticker', target: { platform: 'douyin', kind: 'dm', chatId: SEC_UID }, payload, idempotencyKey: key })
  const a = mk()
  const r1 = await a.writer.sendSticker(S({ name: '比心' }, 's1'))
  assert.equal(r1.ok, true); assert.equal(r1.receipt.id, '7723072168812643882')
  const r2 = await a.writer.sendSticker(S({ name: '不存在的表情' }, 's2'))
  assert.equal(r2.definitelyNotSent, true, '面板里没有这个名字：没点')
  const b = mk()
  const r3 = await b.writer.sendSticker(S({ file: 'C:/tmp/sticker-x.jpg' }, 's3'))
  assert.equal(r3.ok, true); assert.equal(r3.receipt.id, '7723072979084756521')
  assert.deepEqual(b.st.uploads, [['input.semi-upload-hidden-input', 'C:/tmp/sticker-x.jpg']])
  const c = mk({ other: true })
  const r4 = await c.writer.sendSticker(S({ file: 'C:/tmp/sticker-x.jpg' }, 's4'))
  assert.equal(r4.definitelyNotSent, true); assert.equal(c.st.cancel, 1); assert.ok(!c.st.clicks.includes('[data-fish-up="1"]'))
  const r5 = await c.writer.sendSticker(S({ file: 'C:/evil.exe' }, 's5'))
  assert.equal(r5.definitelyNotSent, true, '只收图片文件')
})

test('通知真实结构（2026-12-25 实号 960 组）：notice_list_v2 空就读 notice_list；评论包两层；赞/关注没评论编号被滤掉', async () => {
  const real = {
    status_code: 0,
    notice_list_v2: [],
    notice_list: [
      { nid_str: '7715714109379412999', type: 41, create_time: 1797650000, aweme_id: VIDEO_ID },
      {
        nid_str: '7715714109379412770', type: 31, create_time: 1797650001, aweme_id: VIDEO_ID,
        comment: {
          comment: { cid: '7715714109379412770', text: '空气都在给我当伴舞，你酸了就直说～', aweme_id: VIDEO_ID, user: { nickname: '小鱼崽', uid: '2517234551897034' } },
          aweme: { aweme_id: VIDEO_ID, desc: '跳个舞\n#日常' },
          comment_type: 2,
        },
      },
    ],
  }
  const { writer } = makeWriter({ page: { notice: { status: 200, headers: {}, bodyText: JSON.stringify(real) } } })
  const res = await writer.readMentions()
  assert.equal(res.ok, true)
  assert.equal(res.items.length, 1)
  const it = res.items[0]
  assert.equal(it.id, '7715714109379412770')
  assert.equal(it.commentId, '7715714109379412770')
  assert.equal(it.awemeId, VIDEO_ID)
  assert.deepEqual(it.from, { uid: '2517234551897034', nickname: '小鱼崽' })
  assert.equal(it.text, '空气都在给我当伴舞，你酸了就直说～')
  assert.equal(it.videoTitle, '跳个舞 #日常')
  assert.equal(it.at, 1797650001000)
})
