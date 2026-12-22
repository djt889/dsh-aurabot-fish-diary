/**
 * W11 · B 站写适配离线验收（C06/C08/C10/C12/C14/C16/C17）。
 * 不联网、不登录、不读真实 cookie：平台响应全部由本文件的假 bili / 假 biliRequest 提供，
 * 结构依据 tests/fixtures/bili-write/*.json 与 lib/adapters/bili-write/common.mjs 文件头的出处。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createBiliWrite, createBiliAt, HARD_MAX, normalizeNotificationPage, buildBiliDraft } from '../lib/adapters/bili-write.mjs'
import { classifyBiliError, fromBiliError, POST_STAGE_NOT_SENT_CODES } from '../lib/adapters/bili-write/common.mjs'
import { fakeBili, fakeClock } from './helpers/fakes.mjs'
import { PlatformError } from '../lib/core/errors.mjs'

const fixture = (name) => JSON.parse(readFileSync(new URL('./fixtures/bili-write/' + name, import.meta.url), 'utf8'))
const COMMENT_OK = fixture('comment-ok.json')
const COMMENT_ERRORS = fixture('comment-errors.json')
const FOLLOW = fixture('follow.json')
const MSGFEED = fixture('msgfeed-at.json')

const UID = '1001'
const OWN_UID = '999000111'
const BVID = 'BV1GJ411x7h7'

function delivery(message, outcome = 'rejected', apiCode) {
  const e = new Error(message)
  e.name = 'DeliveryError'
  e.outcome = outcome
  if (apiCode !== undefined) e.apiCode = apiCode
  return e
}

function biliError(message, biliCode) {
  const e = new Error(message)
  e.name = 'BilibiliError'
  e.biliCode = biliCode
  return e
}

function intent(action, over = {}) {
  return {
    requestId: 'req_test',
    jobId: 'job_test',
    action,
    actor: { role: 'owner', userId: '10001', platform: 'qq', owner: true },
    origin: { platform: 'qq', kind: 'private' },
    target: { site: 'bili', kind: 'video', bvid: BVID },
    payload: {},
    accountRef: { site: 'bili', uid: UID },
    idempotencyKey: 'k-' + action,
    ...over,
  }
}

// ── 假 B 站：记录每一次调用，绝不联网 ─────────────────────────────────────

function makeBili({ accounts = [UID], following = false, onCreate, onReply, onInternal } = {}) {
  const state = { following }
  const calls = []
  const bili = fakeBili({
    accounts,
    handlers: {
      internal: async (action, params, uid) => {
        if (onInternal) {
          const custom = await onInternal(action, params, uid, state)
          if (custom !== undefined) return custom
        }
        if (action === 'isFollowing') return state.following
        if (action === 'followUser') { state.following = true; return true }
        if (action === 'unfollowUser') { state.following = false; return true }
        throw new Error('离线假 B 站未提供 internal 处理：' + action)
      },
      commentCreate: async (input) => {
        if (onCreate) return onCreate(input)
        return { rpid: COMMENT_OK.sdkResult.rpid }
      },
      commentReply: async (input) => {
        if (onReply) return onReply(input)
        return { rpid: '2631645000000000099' }
      },
    },
  })
  // fakeBili 自带的 calls 已记录 comments.*/internal；再包一层方便断言
  return { bili, state, calls: bili.calls }
}

const internalCalls = (calls, action) => calls.filter((c) => c[0] === 'internal' && c[2] === action)
const commentCalls = (calls, which) => calls.filter((c) => c[0] === (which === 'reply' ? 'comments.reply' : 'comments.create'))

// ── probe / 执行器注册 ────────────────────────────────────────────────────

test('无通道时：只有 SDK 四个执行器；like/favorite/coin/danmaku probe 不支持且有原因，executors() 不含它们', async () => {
  const { bili } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock() })
  assert.deepEqual(Object.keys(w.executors()).sort(), ['comment', 'follow', 'replyComment', 'unfollow'])
  assert.deepEqual([...w.actions].sort(), ['coin', 'comment', 'danmaku', 'favorite', 'follow', 'like', 'replyComment', 'unfollow'])
  for (const action of ['like', 'favorite', 'coin', 'danmaku']) {
    const p = await w.probe(action, { site: 'bili', bvid: BVID })
    assert.equal(p.supported, false, action)
    assert.ok(typeof p.reason === 'string' && p.reason.length > 0, action + ' 需要原因')
    assert.equal(w.executors()[action], undefined, action + ' 不应注册')
  }
  // 支持的动作：合法目标 true；坏目标 false
  assert.deepEqual(await w.probe('comment', { site: 'bili', bvid: BVID }), { supported: true })
  assert.deepEqual(await w.probe('replyComment', { site: 'bili', url: 'https://www.bilibili.com/video/' + BVID }), { supported: true })
  assert.deepEqual(await w.probe('follow', { site: 'bili', uid: '999000111' }), { supported: true })
  assert.deepEqual(await w.probe('unfollow', { site: 'bili', url: 'https://space.bilibili.com/999000111' }), { supported: true })
  const badProbe = await w.probe('comment', { site: 'bili', bvid: 'BV123' })
  assert.equal(badProbe.supported, false)
  assert.equal(badProbe.kind, 'invalid')
  assert.equal(badProbe.code, 'INVALID_INPUT')
  assert.equal((await w.probe('follow', { site: 'bili', uid: 'abc' })).supported, false)
  assert.equal((await w.probe('share', { site: 'bili' })).supported, false)
  // probe 是纯本地判断：没有触发任何平台调用
  assert.equal(bili.calls.length, 0)
})

test('无 bili 时：四个 SDK 动作也不支持；有 bili 无 biliRequest 时 like/favorite 仍不支持', async () => {
  const empty = createBiliWrite({})
  assert.deepEqual(Object.keys(empty.executors()), [])
  assert.equal((await empty.probe('comment', { site: 'bili', bvid: BVID })).supported, false)
  const { bili } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock() })
  assert.equal((await w.probe('like', { site: 'bili', bvid: BVID })).supported, false)
  assert.equal((await w.probe('favorite', { site: 'bili', bvid: BVID })).supported, false)
})

test('有 biliRequest：like/favorite 注册并支持；coin/danmaku 默认关（实验/未验证），打开后才注册', async () => {
  const { bili } = makeBili()
  const web = async () => ({ code: 0, data: {} })
  const off = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
  assert.deepEqual(Object.keys(off.executors()).sort(), ['comment', 'favorite', 'follow', 'like', 'replyComment', 'unfollow'])
  const pc = await off.probe('coin', { site: 'bili', bvid: BVID })
  assert.equal(pc.supported, false)
  assert.match(pc.reason, /实验|没打开|没有打开/)
  const pd = await off.probe('danmaku', { site: 'bili', bvid: BVID })
  assert.equal(pd.supported, false)
  assert.match(pd.reason, /验证/)
  assert.equal(off.executors().coin, undefined)
  assert.equal(off.executors().danmaku, undefined)

  const on = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web, config: { coinEnabled: true, danmakuEnabled: true } })
  assert.deepEqual(Object.keys(on.executors()).sort(), ['coin', 'comment', 'danmaku', 'favorite', 'follow', 'like', 'replyComment', 'unfollow'])
  assert.deepEqual(await on.probe('coin', { site: 'bili', bvid: BVID }), { supported: true })
  assert.deepEqual(await on.probe('danmaku', { site: 'bili', bvid: BVID }), { supported: true })
})

// ── 关注 / 取关（C06） ───────────────────────────────────────────────────

test('follow：未关注 → isFollowing 读、followUser 写一次、再读回确认 → ok + 回执 id；无重试', async () => {
  const { bili, calls } = makeBili({ following: false })
  const clock = fakeClock()
  const w = createBiliWrite({ bili, clock })
  const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', kind: 'user', uid: '999000111' } }))
  assert.equal(res.ok, true)
  assert.match(res.receipt.id, /999000111/)
  assert.equal(res.receipt.at, clock.now())
  assert.equal(res.receipt.url, 'https://space.bilibili.com/999000111')
  assert.equal(internalCalls(calls, 'followUser').length, 1)
  assert.deepEqual(internalCalls(calls, 'followUser')[0][3], { uid: '999000111' })
  assert.equal(internalCalls(calls, 'isFollowing').length, 2)
  assert.equal(calls.length, 3)
})

test('follow 幂等：已经关注 → 不调用 followUser，返回带 idempotent 的回执', async () => {
  const { bili, calls } = makeBili({ following: true })
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
  assert.equal(res.ok, true)
  assert.equal(res.idempotent, true)
  assert.ok(res.receipt.id)
  assert.equal(internalCalls(calls, 'followUser').length, 0)
  assert.equal(internalCalls(calls, 'isFollowing').length, 1)
})

test('unfollow：已关注 → unfollowUser 写一次 → 读回未关注 → ok；再次 unfollow 幂等', async () => {
  const { bili, calls } = makeBili({ following: true })
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const t = { site: 'bili', kind: 'user', mid: '999000111' }
  const r1 = await w.executors().unfollow.execute(intent('unfollow', { target: t }))
  assert.equal(r1.ok, true)
  assert.match(r1.receipt.id, /unfollow/)
  assert.equal(internalCalls(calls, 'unfollowUser').length, 1)
  const before = calls.length
  const r2 = await w.executors().unfollow.execute(intent('unfollow', { target: t }))
  assert.equal(r2.ok, true)
  assert.equal(r2.idempotent, true)
  assert.equal(internalCalls(calls, 'unfollowUser').length, 1, '第二次不应再发')
  assert.ok(calls.length > before, '幂等分支仍要读一次当前关系')
})

test('follow 目标校验：缺 UID/坏 UID → definitelyNotSent INVALID_INPUT，且没有任何平台调用', async () => {
  const { bili, calls } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock() })
  for (const target of [{ site: 'bili', kind: 'user' }, { site: 'bili', uid: 'abc' }, { site: 'bili', uid: '0' }]) {
    const res = await w.executors().follow.execute(intent('follow', { target }))
    assert.equal(res.ok, false)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.code, 'INVALID_INPUT')
    assert.equal(res.uncertain, undefined)
  }
  assert.equal(calls.length, 0)
})

test('follow：发送前读状态失败 → definitelyNotSent + 分类码（登录/验证码/风控/限流），不调用 followUser', async () => {
  const cases = [
    [biliError('账号未登录 (Code: -101)', -101), 'PLATFORM_LOGIN', 'login'],
    [delivery('验证码错误 (Code: -105)', 'rejected', -105), 'PLATFORM_VERIFY', 'captcha'],
    [biliError('风控校验失败 (Code: -352)', -352), 'PLATFORM_RESTRICTED', 'risk'],
    [biliError('请求过于频繁，请稍后再试 (Code: -799)', -799), 'PLATFORM_RATE_LIMITED', 'risk'],
    [Object.assign(new Error('network down'), { name: 'TimeoutError' }), 'PLATFORM_UNAVAILABLE', 'unavailable'],
  ]
  for (const [err, code, category] of cases) {
    const { bili, calls } = makeBili({ onInternal: (action) => { if (action === 'isFollowing') throw err } })
    const w = createBiliWrite({ bili, clock: fakeClock() })
    const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
    assert.equal(res.ok, false, code)
    assert.equal(res.definitelyNotSent, true, code)
    assert.equal(res.code, code)
    assert.equal(res.category, category)
    assert.equal(internalCalls(calls, 'followUser').length, 0, code + ' 不应发出')
    assert.equal(internalCalls(calls, 'isFollowing').length, 1, code + ' 不重试')
  }
})

test('follow：写请求被平台明确拒绝（BilibiliError）→ definitelyNotSent + 分类码，只尝试一次', async () => {
  for (const row of FOLLOW.errors) {
    const { bili, calls } = makeBili({
      following: false,
      onInternal: (action) => { if (action === 'followUser') throw biliError(row.message, row.biliCode) },
    })
    const w = createBiliWrite({ bili, clock: fakeClock() })
    const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
    assert.equal(res.ok, false)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.code, row.expectCode, row.message)
    assert.equal(internalCalls(calls, 'followUser').length, 1, '不重试')
    // 写失败后读回一次核对（不是重试写）
    assert.equal(internalCalls(calls, 'isFollowing').length, 2)
    assert.ok(!String(res.message).includes('Code:'), '诊断尾巴不外露')
  }
})

test('follow：写请求抛普通网络错误/超时 → 读回未变 → uncertain(UNKNOWN_SENT)，绝不重试', async () => {
  for (const err of [new Error('socket hang up'), Object.assign(new Error('timed out'), { name: 'TimeoutError' })]) {
    const { bili, calls } = makeBili({
      following: false,
      onInternal: (action) => { if (action === 'followUser') throw err },
    })
    const w = createBiliWrite({ bili, clock: fakeClock() })
    const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
    assert.equal(res.ok, false)
    assert.equal(res.uncertain, true)
    assert.equal(res.code, 'UNKNOWN_SENT')
    assert.equal(res.category, 'unknown')
    assert.equal(internalCalls(calls, 'followUser').length, 1)
    assert.equal(calls.length, 3, '读前 + 写一次 + 读回一次')
  }
})

test('follow：写请求超时但读回已是关注 → 按平台事实记成功并标注 confirmedAfterError', async () => {
  const { bili, state, calls } = makeBili({
    following: false,
    onInternal: (action) => {
      if (action === 'followUser') { state.following = true; throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) }
    },
  })
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const res = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
  assert.equal(res.ok, true)
  assert.match(res.receipt.id, /confirmed/)
  assert.equal(res.meta.confirmedAfterError, true)
  assert.equal(internalCalls(calls, 'followUser').length, 1)
})

test('follow：写成功但读回不一致/读回抛错 → uncertain，不重试', async () => {
  const { bili, calls } = makeBili({
    following: false,
    onInternal: (action) => {
      if (action === 'followUser') return true // 返回成功但状态没变
    },
  })
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const r1 = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
  assert.equal(r1.ok, false)
  assert.equal(r1.uncertain, true)
  assert.equal(internalCalls(calls, 'followUser').length, 1)

  const m2 = makeBili({
    following: false,
    onInternal: (action) => {
      if (action === 'followUser') return true
      if (action === 'isFollowing') throw new Error('read failed')
    },
  })
  // 第一次 isFollowing 也抛错 → 发送前失败
  const w2 = createBiliWrite({ bili: m2.bili, clock: fakeClock() })
  const r2 = await w2.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
  assert.equal(r2.ok, false)
  assert.equal(r2.definitelyNotSent, true)
  assert.equal(r2.code, 'PLATFORM_UNAVAILABLE')
})

test('follow：写成功、读回抛错 → uncertain；账号选择（accountRef 不存在 → 登录；多账号未指定 → 输入错）', async () => {
  let reads = 0
  const m = makeBili({
    following: false,
    onInternal: (action) => {
      if (action === 'isFollowing') { reads += 1; if (reads === 1) return false; throw new Error('read failed') }
      if (action === 'followUser') return true
    },
  })
  const w = createBiliWrite({ bili: m.bili, clock: fakeClock() })
  const r = await w.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '999000111' } }))
  assert.equal(r.ok, false)
  assert.equal(r.uncertain, true)
  assert.equal(m.calls.filter((c) => c[2] === 'followUser').length, 1)

  const multi = makeBili({ accounts: ['1001', '1002'] })
  const wm = createBiliWrite({ bili: multi.bili, clock: fakeClock() })
  const rm = await wm.executors().follow.execute(intent('follow', { accountRef: undefined, target: { site: 'bili', uid: '999000111' } }))
  assert.equal(rm.definitelyNotSent, true)
  assert.equal(rm.code, 'INVALID_INPUT')
  // 指定了不存在的账号
  const rw = await wm.executors().follow.execute(intent('follow', { accountRef: { site: 'bili', uid: '9999' }, target: { site: 'bili', uid: '999000111' } }))
  assert.equal(rw.definitelyNotSent, true)
  assert.equal(rw.code, 'PLATFORM_LOGIN')
  assert.equal(multi.calls.length, 0)
})

// ── 评论 / 回复评论（C12） ────────────────────────────────────────────────

test('comment：入参精确 {bvid,text}，rpid 作为回执；调用恰好一次', async () => {
  const { bili, calls } = makeBili()
  const clock = fakeClock()
  const w = createBiliWrite({ bili, clock })
  const res = await w.executors().comment.execute(intent('comment', {
    target: { site: 'bili', kind: 'video', url: 'https://www.bilibili.com/video/' + BVID + '?p=1' },
    payload: { text: '  这个视频讲得真好呀\n第二行  ' },
  }))
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, COMMENT_OK.sdkResult.rpid)
  assert.equal(res.receipt.at, clock.now())
  assert.equal(res.receipt.url, 'https://www.bilibili.com/video/' + BVID)
  assert.equal(calls.length, 1)
  assert.deepEqual(commentCalls(calls, 'create')[0][2], { bvid: BVID, text: '  这个视频讲得真好呀\n第二行  ' })
  assert.equal(commentCalls(calls, 'reply').length, 0)
})

test('replyComment：入参精确 {bvid,text,rootRpid,parentRpid}，rpid 作为回执', async () => {
  const { bili, calls } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const res = await w.executors().replyComment.execute(intent('replyComment', {
    payload: { text: '谢谢分享', rootRpid: '2500000001', parentRpid: '2500000002' },
  }))
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '2631645000000000099')
  assert.equal(calls.length, 1)
  assert.deepEqual(commentCalls(calls, 'reply')[0][2], { bvid: BVID, text: '谢谢分享', rootRpid: '2500000001', parentRpid: '2500000002' })
})

test('comment 发送前参数错：空文本 / 坏 BV / 回评缺编号 → definitelyNotSent INVALID_INPUT，0 次平台调用', async () => {
  const { bili, calls } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock() })
  const cases = [
    ['comment', { target: { site: 'bili', bvid: BVID }, payload: { text: '   ' } }],
    ['comment', { target: { site: 'bili', bvid: BVID }, payload: {} }],
    ['comment', { target: { site: 'bili', bvid: 'BV123' }, payload: { text: '你好' } }],
    ['comment', { target: { site: 'bili', bvid: 'av170001' }, payload: { text: '你好' } }],
    ['comment', { target: { site: 'bili', bvid: BVID }, payload: { text: 'x'.repeat(1001) } }],
    ['replyComment', { target: { site: 'bili', bvid: BVID }, payload: { text: '你好' } }],
    ['replyComment', { target: { site: 'bili', bvid: BVID }, payload: { text: '你好', rootRpid: 'abc', parentRpid: '1' } }],
    ['replyComment', { target: { site: 'bili', bvid: BVID }, payload: { text: '你好', parentRpid: '0', rootRpid: '0' } }],
  ]
  for (const [action, over] of cases) {
    const res = await w.executors()[action].execute(intent(action, over))
    assert.equal(res.ok, false, action)
    assert.equal(res.definitelyNotSent, true, action)
    assert.equal(res.code, 'INVALID_INPUT', action)
    assert.equal(res.uncertain, undefined, action)
  }
  assert.equal(calls.length, 0)
})

test('comment：SDK 缺 rpid / DeliveryError unknown → uncertain(UNKNOWN_SENT)；调用一次', async () => {
  const m1 = makeBili({ onCreate: () => ({}) })
  const w1 = createBiliWrite({ bili: m1.bili, clock: fakeClock() })
  const r1 = await w1.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
  assert.equal(r1.ok, false)
  assert.equal(r1.uncertain, true)
  assert.equal(r1.code, 'UNKNOWN_SENT')
  assert.equal(commentCalls(m1.calls, 'create').length, 1)

  const m2 = makeBili({ onCreate: () => { throw delivery('评论提交结果未知，请在站内核对视频评论区', 'unknown') } })
  const w2 = createBiliWrite({ bili: m2.bili, clock: fakeClock() })
  const r2 = await w2.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
  assert.equal(r2.uncertain, true)
  assert.equal(r2.code, 'UNKNOWN_SENT')
  assert.equal(commentCalls(m2.calls, 'create').length, 1)
})

test('comment：平台 rejected（带 apiCode 的 DeliveryError）→ definitelyNotSent + 对应分类码（fixture 全表）', async () => {
  for (const row of COMMENT_ERRORS.cases.filter((c) => c.outcome === 'rejected')) {
    const m = makeBili({ onCreate: () => { throw delivery(row.message, 'rejected', row.apiCode) } })
    const w = createBiliWrite({ bili: m.bili, clock: fakeClock() })
    const res = await w.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
    assert.equal(res.ok, false, row.name)
    assert.equal(res.definitelyNotSent, true, row.name)
    assert.equal(res.code, row.expectCode, row.name)
    assert.equal(commentCalls(m.calls, 'create').length, 1, row.name + ' 不重试')
  }
})

test('comment：发送前校验错误（空文本/找不到视频/目标评论已删）→ definitelyNotSent 且不重试', async () => {
  const cases = [
    [delivery('评论正文为空', 'rejected'), 'INVALID_INPUT'],
    [delivery('无效的视频 BV 号', 'rejected'), 'INVALID_INPUT'],
    [delivery('找不到目标视频', 'rejected'), 'TARGET_UNAVAILABLE'],
    [delivery('目标评论已删除或不可见', 'rejected'), 'TARGET_UNAVAILABLE'],
  ]
  for (const [err, code] of cases) {
    const m = makeBili({ onCreate: () => { throw err } })
    const w = createBiliWrite({ bili: m.bili, clock: fakeClock() })
    const res = await w.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
    assert.equal(res.ok, false)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.code, code)
    assert.equal(commentCalls(m.calls, 'create').length, 1)
  }
})

test('comment：普通网络错误/超时 → uncertain；账号无 comments 接口 → PLATFORM_UNSUPPORTED', async () => {
  for (const err of [new Error('ECONNRESET'), Object.assign(new Error('timed out'), { name: 'TimeoutError' })]) {
    const m = makeBili({ onCreate: () => { throw err } })
    const w = createBiliWrite({ bili: m.bili, clock: fakeClock() })
    const res = await w.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
    assert.equal(res.uncertain, true)
    assert.equal(res.code, 'UNKNOWN_SENT')
  }
  const fake = { accounts: () => [UID], account: () => ({}) }
  const w2 = createBiliWrite({ bili: fake, clock: fakeClock() })
  const r2 = await w2.executors().comment.execute(intent('comment', { payload: { text: '你好呀' } }))
  assert.equal(r2.definitelyNotSent, true)
  assert.equal(r2.code, 'PLATFORM_UNSUPPORTED')
})

// ── 点赞（C08） ───────────────────────────────────────────────────────────

function makeWeb(script = {}) {
  const calls = []
  const fn = async (path, params, opts) => {
    calls.push({ path, params: { ...params }, opts: { ...opts } })
    const handler = script[path]
    if (typeof handler === 'function') return handler(params, opts, calls)
    if (handler !== undefined) return handler
    return { code: 0, message: '0', data: {} }
  }
  fn.calls = calls
  return fn
}

test('like：先读 has/like → POST like → 读回 true → ok；路径/参数/方法精确，无重试', async () => {
  let liked = false
  const web = makeWeb({
    '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: liked ? 1 : 0 } }),
    '/x/web-interface/archive/like': (p, o) => { liked = o.form.like === 1; return { code: 0, data: null } },
  })
  const { bili } = makeBili()
  const clock = fakeClock()
  const w = createBiliWrite({ bili, clock, biliRequest: web })
  const res = await w.executors().like.execute(intent('like'))
  assert.equal(res.ok, true)
  assert.match(res.receipt.id, /^bili:like:/)
  assert.equal(res.receipt.at, clock.now())
  assert.deepEqual(web.calls.map((c) => c.path), ['/x/web-interface/archive/has/like', '/x/web-interface/archive/like', '/x/web-interface/archive/has/like'])
  assert.deepEqual(web.calls[0].opts, { signed: false, method: 'GET', accountUid: UID })
  assert.deepEqual(web.calls[0].params, { bvid: BVID })
  assert.deepEqual(web.calls[1].opts, { signed: false, method: 'POST', form: { bvid: BVID, like: 1 }, accountUid: UID })
  assert.deepEqual(web.calls[1].params, {})
})

test('like：已点赞 → 幂等成功，不调用写接口', async () => {
  const web = makeWeb({ '/x/web-interface/archive/has/like': { code: 0, data: { like: 1 } } })
  const { bili } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
  const res = await w.executors().like.execute(intent('like'))
  assert.equal(res.ok, true)
  assert.equal(res.idempotent, true)
  assert.equal(web.calls.length, 1)
})

test('like：写返回 -401 验证码 / -352 风控 / -101 未登录 → definitelyNotSent + 分类码；写成功但读回没变 → uncertain', async () => {
  const cases = [
    [{ code: -401, message: '请求被拦截' }, 'PLATFORM_VERIFY', 'captcha'],
    [{ code: -352, message: '风控校验失败' }, 'PLATFORM_RESTRICTED', 'risk'],
    [{ code: -412, message: '请求被拦截' }, 'PLATFORM_RESTRICTED', 'risk'],
    [{ code: -101, message: '账号未登录' }, 'PLATFORM_LOGIN', 'login'],
    [{ code: -799, message: '请求过于频繁' }, 'PLATFORM_RATE_LIMITED', 'risk'],
  ]
  for (const [reply, code, category] of cases) {
    const web = makeWeb({
      '/x/web-interface/archive/has/like': { code: 0, data: { like: 0 } },
      '/x/web-interface/archive/like': reply,
    })
    const { bili } = makeBili()
    const w = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
    const res = await w.executors().like.execute(intent('like'))
    assert.equal(res.ok, false, code)
    assert.equal(res.definitelyNotSent, true, code)
    assert.equal(res.code, code)
    assert.equal(res.category, category)
    assert.equal(web.calls.filter((c) => c.path.endsWith('/like') && c.opts.method === 'POST').length, 1, '写只发一次')
  }
  // 写成功但读回仍未点赞 → uncertain
  const web2 = makeWeb({
    '/x/web-interface/archive/has/like': { code: 0, data: { like: 0 } },
    '/x/web-interface/archive/like': { code: 0, data: null },
  })
  const m = makeBili()
  const w2 = createBiliWrite({ bili: m.bili, clock: fakeClock(), biliRequest: web2 })
  const r2 = await w2.executors().like.execute(intent('like'))
  assert.equal(r2.uncertain, true)
  assert.equal(r2.code, 'UNKNOWN_SENT')
  assert.equal(web2.calls.filter((c) => c.opts.method === 'POST').length, 1)
})

test('like：写请求抛超时 → 读回核对；读回已点赞算成功，读回未点赞算 uncertain；发送前读失败算 definitelyNotSent', async () => {
  let liked = false
  const web = makeWeb({
    '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: liked ? 1 : 0 } }),
    '/x/web-interface/archive/like': () => { liked = true; throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) },
  })
  const m = makeBili()
  const w = createBiliWrite({ bili: m.bili, clock: fakeClock(), biliRequest: web })
  const r1 = await w.executors().like.execute(intent('like'))
  assert.equal(r1.ok, true)
  assert.equal(r1.meta.confirmedAfterError, true)
  assert.equal(web.calls.filter((c) => c.opts.method === 'POST').length, 1, '写不重试')

  const web2 = makeWeb({
    '/x/web-interface/archive/has/like': { code: 0, data: { like: 0 } },
    '/x/web-interface/archive/like': () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) },
  })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2 })
  const r2 = await w2.executors().like.execute(intent('like'))
  assert.equal(r2.uncertain, true)
  assert.equal(r2.code, 'UNKNOWN_SENT')
  assert.equal(web2.calls.filter((c) => c.opts.method === 'POST').length, 1)

  const web3 = makeWeb({ '/x/web-interface/archive/has/like': { code: -412, message: '请求被拦截' } })
  const w3 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web3 })
  const r3 = await w3.executors().like.execute(intent('like'))
  assert.equal(r3.definitelyNotSent, true)
  assert.equal(r3.code, 'PLATFORM_RESTRICTED')
  assert.equal(web3.calls.length, 1)
})

test('like/favorite/follow：写成功但平台读接口晚一两秒才更新 → 等一下重读确认 ok；只重读不重写', async () => {
  let reads = 0
  const waits = []
  const sleep = async (ms) => { waits.push(ms) }
  const web = makeWeb({
    '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: reads++ >= 2 ? 1 : 0 } }),
    '/x/web-interface/archive/like': { code: 0, data: null },
  })
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, sleep })
  const res = await w.executors().like.execute(intent('like'))
  assert.equal(res.ok, true)
  assert.equal(web.calls.filter((c) => c.opts.method === 'POST').length, 1, '写只发一次')
  assert.equal(waits.length, 2)

  let favReads = 0
  const web2 = makeWeb({
    '/x/v2/fav/video/favoured': () => ({ code: 0, data: { favoured: favReads++ >= 2 } }),
    '/x/v3/fav/resource/deal': { code: 0, data: null },
  })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2, sleep })
  const r2 = await w2.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' }, payload: { folderId: '12345' } }))
  assert.equal(r2.ok, true)
  assert.equal(web2.calls.filter((c) => c.opts.method === 'POST').length, 1)

  let rel = 0
  const m = makeBili({ onInternal: (action) => { if (action === 'isFollowing') return rel++ >= 2; if (action === 'followUser') return true } })
  const w3 = createBiliWrite({ bili: m.bili, clock: fakeClock(), sleep })
  const r3 = await w3.executors().follow.execute(intent('follow', { target: { site: 'bili', uid: '2001' } }))
  assert.equal(r3.ok, true)
  assert.equal(internalCalls(m.calls, 'followUser').length, 1)
})
test('danmaku：WBI 签名失败（发请求之前）→ definitelyNotSent，不报「不确定」', async () => {
  const { PlatformError } = await import('../lib/core/errors.mjs')
  const web = makeWeb({
    '/x/web-interface/view': { code: 0, data: { aid: 1, cid: 2 } },
    '/x/v2/dm/post': () => { throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false }) },
  })
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, config: { danmakuEnabled: true } })
  const res = await w.executors().danmaku.execute(intent('danmaku', { payload: { text: '好看' } }))
  assert.equal(res.ok, false)
  assert.equal(res.definitelyNotSent, true)
  assert.equal(res.code, 'PLATFORM_UNAVAILABLE')
})
// ── 收藏（C10） ───────────────────────────────────────────────────────────

test('favorite：指定收藏夹 → rid/type/add_media_ids 精确；读回确认 → ok 且回执带 folderId', async () => {
  let faved = false
  const web = makeWeb({
    '/x/v2/fav/video/favoured': () => ({ code: 0, data: { favoured: faved } }),
    '/x/v3/fav/resource/deal': (p, o) => { faved = o.form.add_media_ids === '12345'; return { code: 0, data: null } },
  })
  const { bili } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
  const res = await w.executors().favorite.execute(intent('favorite', {
    target: { site: 'bili', bvid: BVID, aid: '170001' },
    payload: { folderId: '12345' },
  }))
  assert.equal(res.ok, true)
  assert.match(res.receipt.id, /favorite:170001:12345/)
  assert.equal(res.meta.folderId, '12345')
  const write = web.calls.find((c) => c.path === '/x/v3/fav/resource/deal')
  assert.deepEqual(write.opts, { signed: false, method: 'POST', form: { rid: '170001', type: 2, add_media_ids: '12345' }, accountUid: UID })
  assert.deepEqual(write.params, {})
  assert.deepEqual(web.calls[0].params, { aid: '170001' })
})

test('favorite：未指定收藏夹 → 先取默认收藏夹再收藏；非法收藏夹编号 → INVALID_INPUT 且不发写请求', async () => {
  let faved = false
  const web = makeWeb({
    '/x/v2/fav/video/favoured': () => ({ code: 0, data: { favoured: faved } }),
    '/x/v3/fav/folder/created/list-all': { code: 0, data: { list: [{ id: 111, default: 0 }, { id: 222, default: 1 }] } },
    '/x/v3/fav/resource/deal': (p, o) => { faved = o.form.add_media_ids === '222'; return { code: 0, data: null } },
  })
  const { bili } = makeBili()
  const w = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
  const res = await w.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' } }))
  assert.equal(res.ok, true)
  assert.equal(res.meta.folderId, '222')
  assert.equal(web.calls.find((c) => c.path === '/x/v3/fav/resource/deal').opts.form.add_media_ids, '222')

  const web2 = makeWeb()
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2 })
  const bad = await w2.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' }, payload: { folderId: 'abc' } }))
  assert.equal(bad.definitelyNotSent, true)
  assert.equal(bad.code, 'INVALID_INPUT')
  assert.equal(web2.calls.length, 0)
})

test('favorite：平台拒绝（-101/-403/11201）→ definitelyNotSent + 分类码；读回失败 → uncertain', async () => {
  const cases = [
    [{ code: -101, message: '账号未登录' }, 'PLATFORM_LOGIN'],
    [{ code: -403, message: '访问权限不足' }, 'PLATFORM_RESTRICTED'],
    [{ code: 11201, message: '收藏失败' }, 'PLATFORM_REFUSED'],
  ]
  for (const [reply, code] of cases) {
    const web = makeWeb({
      '/x/v2/fav/video/favoured': { code: 0, data: { favoured: false } },
      '/x/v3/fav/resource/deal': reply,
    })
    const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web })
    const res = await w.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' }, payload: { folderId: '12345' } }))
    assert.equal(res.definitelyNotSent, true, code)
    assert.equal(res.code, code)
  }
  let n = 0
  const web2 = makeWeb({
    '/x/v2/fav/video/favoured': () => { n += 1; return n === 1 ? { code: 0, data: { favoured: false } } : { code: -412, message: '请求被拦截' } },
    '/x/v3/fav/resource/deal': { code: 0, data: null },
  })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2 })
  const r2 = await w2.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' }, payload: { folderId: '12345' } }))
  assert.equal(r2.uncertain, true)
})

// ── 投币（C16，实验默认关） ───────────────────────────────────────────────

test('coin：只接受 1 或 2；0/3/非数字 → INVALID_INPUT 且 0 次请求；网关给的 payload.coins 生效', async () => {
  const web = makeWeb()
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, config: { coinEnabled: true } })
  for (const coins of [0, 3, 1.5, 'abc', undefined]) {
    const res = await w.executors().coin.execute(intent('coin', { payload: coins === undefined ? {} : { coins } }))
    assert.equal(res.ok, false)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.code, 'INVALID_INPUT', String(coins))
  }
  assert.equal(web.calls.length, 0)
})

test('coin：1 枚与 2 枚 → 先读已投数 → POST coin/add(multiply) → 读回数量达到 → ok；已投满拒绝', async () => {
  for (const coins of [1, 2]) {
    let multiply = 0
    const web = makeWeb({
      '/x/web-interface/archive/coins': () => ({ code: 0, data: { multiply } }),
      '/x/web-interface/coin/add': (p, o) => { multiply += Number(o.form.multiply); return { code: 0, data: null } },
    })
    const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, config: { coinEnabled: true } })
    const res = await w.executors().coin.execute(intent('coin', { payload: { coins } }))
    assert.equal(res.ok, true, String(coins))
    assert.match(res.receipt.id, new RegExp(':coin:.*:' + coins + ':ok$'))
    const write = web.calls.find((c) => c.path === '/x/web-interface/coin/add')
    assert.deepEqual(write.opts, { signed: false, method: 'POST', form: { bvid: BVID, multiply: coins, select_like: 0 }, accountUid: UID })
  }
  // 已投 2 枚 → 不再投
  const web2 = makeWeb({ '/x/web-interface/archive/coins': { code: 0, data: { multiply: 2 } } })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2, config: { coinEnabled: true } })
  const r2 = await w2.executors().coin.execute(intent('coin', { payload: { coins: 1 } }))
  assert.equal(r2.definitelyNotSent, true)
  assert.equal(r2.code, 'PLATFORM_REFUSED')
  assert.equal(web2.calls.length, 1)
  // 已投 1 枚再投 2 枚 → 超出
  const web3 = makeWeb({ '/x/web-interface/archive/coins': { code: 0, data: { multiply: 1 } } })
  const w3 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web3, config: { coinEnabled: true } })
  const r3 = await w3.executors().coin.execute(intent('coin', { payload: { coins: 2 } }))
  assert.equal(r3.definitelyNotSent, true)
  assert.equal(web3.calls.length, 1)
})

test('coin：-401 人机验证 → definitelyNotSent PLATFORM_VERIFY(captcha)，不重试；34002 硬币不足 → PLATFORM_REFUSED', async () => {
  const web = makeWeb({
    '/x/web-interface/archive/coins': { code: 0, data: { multiply: 0 } },
    '/x/web-interface/coin/add': { code: -401, message: '请求被拦截' },
  })
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, config: { coinEnabled: true } })
  const r = await w.executors().coin.execute(intent('coin', { payload: { coins: 1 } }))
  assert.equal(r.definitelyNotSent, true)
  assert.equal(r.code, 'PLATFORM_VERIFY')
  assert.equal(r.category, 'captcha')
  assert.equal(web.calls.filter((c) => c.path === '/x/web-interface/coin/add').length, 1)

  const web2 = makeWeb({
    '/x/web-interface/archive/coins': { code: 0, data: { multiply: 0 } },
    '/x/web-interface/coin/add': { code: 34002, message: '硬币不足' },
  })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2, config: { coinEnabled: true } })
  const r2 = await w2.executors().coin.execute(intent('coin', { payload: { coins: 1 } }))
  assert.equal(r2.definitelyNotSent, true)
  assert.equal(r2.code, 'PLATFORM_REFUSED')
})

// ── 弹幕（C17，默认关） ───────────────────────────────────────────────────

test('danmaku：默认关不注册；打开后取 cid → 签名 POST /x/v2/dm/post → dmid_str 作为回执；缺 dmid 记 uncertain', async () => {
  const off = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: makeWeb() })
  assert.equal(off.executors().danmaku, undefined)

  const web = makeWeb({
    '/x/web-interface/view': { code: 0, data: { aid: 170001, cid: 99001, pages: [{ cid: 99001 }] } },
    '/x/v2/dm/post': { code: 0, data: { dmid_str: '778899001122' } },
  })
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web, config: { danmakuEnabled: true } })
  const res = await w.executors().danmaku.execute(intent('danmaku', { payload: { text: '好看！' } }))
  assert.equal(res.ok, true)
  assert.equal(res.receipt.id, '778899001122')
  const post = web.calls.find((c) => c.path === '/x/v2/dm/post')
  assert.equal(post.opts.method, 'POST')
  assert.equal(post.opts.signed, true)
  const dmFields = {
    type: 1, oid: '99001', msg: '好看！', bvid: BVID, aid: 170001,
    progress: 0, mode: 1, fontsize: 25, color: 16777215, bubble: 0,
  }
  assert.deepEqual(post.params, dmFields)
  assert.deepEqual(post.opts.form, dmFields)
  assert.equal(post.opts.accountUid, UID)
  assert.equal(web.calls.filter((c) => c.path === '/x/v2/dm/post').length, 1)

  // 没有 dmid_str → uncertain
  const web2 = makeWeb({
    '/x/web-interface/view': { code: 0, data: { aid: 170001, cid: 99001 } },
    '/x/v2/dm/post': { code: 0, data: {} },
  })
  const w2 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web2, config: { danmakuEnabled: true } })
  const r2 = await w2.executors().danmaku.execute(intent('danmaku', { payload: { text: '好看！' } }))
  assert.equal(r2.uncertain, true)
  assert.equal(r2.code, 'UNKNOWN_SENT')

  // 36702 弹幕被拒绝 / 空文本
  const web3 = makeWeb({
    '/x/web-interface/view': { code: 0, data: { aid: 170001, cid: 99001 } },
    '/x/v2/dm/post': { code: 36702, message: '弹幕内容不合规' },
  })
  const w3 = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web3, config: { danmakuEnabled: true } })
  const r3 = await w3.executors().danmaku.execute(intent('danmaku', { payload: { text: '好看！' } }))
  assert.equal(r3.definitelyNotSent, true)
  assert.equal(r3.code, 'PLATFORM_REFUSED')
  const r4 = await w3.executors().danmaku.execute(intent('danmaku', { payload: { text: '  ' } }))
  assert.equal(r4.definitelyNotSent, true)
  assert.equal(r4.code, 'INVALID_INPUT')
})

test('R3 统一三态：web 写通道 send 阶段只认白名单拒绝码；-500/-8888/表外未知码 → uncertain(UNKNOWN_SENT)，不再谎称确定没发出', async () => {
  const unknown = [{ code: -500, message: '服务器内部错误' }, { code: -8888, message: '未知错误' }, { code: 987654, message: '表外怪码' }]
  for (const reply of unknown) {
    const tag = String(reply.code)

    // like：写 POST 返回表外/服务端码 → 不确定
    const webLike = makeWeb({
      '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: 0 } }),
      '/x/web-interface/archive/like': reply,
    })
    const wLike = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: webLike })
    const like = await wLike.executors().like.execute(intent('like'))
    assert.equal(like.ok, false, tag)
    assert.equal(like.uncertain, true, tag)
    assert.equal(like.definitelyNotSent, false, tag)
    assert.equal(like.code, 'UNKNOWN_SENT', tag)
    assert.equal(webLike.calls.filter((c) => c.path === '/x/web-interface/archive/like').length, 1, '结果不明只发一次，不自动重试')

    // favorite：写 POST 同类码 → 不确定
    const webFav = makeWeb({
      '/x/v2/fav/video/favoured': { code: 0, data: { favoured: false } },
      '/x/v3/fav/resource/deal': reply,
    })
    const wFav = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: webFav })
    const fav = await wFav.executors().favorite.execute(intent('favorite', { target: { site: 'bili', bvid: BVID, aid: '170001' }, payload: { folderId: '12345' } }))
    assert.equal(fav.uncertain, true, tag)
    assert.equal(fav.definitelyNotSent, false, tag)
    assert.equal(webFav.calls.filter((c) => c.path === '/x/v3/fav/resource/deal').length, 1)

    // coin：写 POST 同类码 → 不确定
    const webCoin = makeWeb({
      '/x/web-interface/archive/coins': { code: 0, data: { multiply: 0 } },
      '/x/web-interface/coin/add': reply,
    })
    const wCoin = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: webCoin, config: { coinEnabled: true } })
    const coin = await wCoin.executors().coin.execute(intent('coin', { payload: { coins: 1 } }))
    assert.equal(coin.uncertain, true, tag)
    assert.equal(coin.definitelyNotSent, false, tag)
    assert.equal(webCoin.calls.filter((c) => c.path === '/x/web-interface/coin/add').length, 1)

    // danmaku：写 POST 同类码 → 不确定
    const webDm = makeWeb({
      '/x/web-interface/view': { code: 0, data: { aid: 170001, cid: 99001 } },
      '/x/v2/dm/post': reply,
    })
    const wDm = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: webDm, config: { danmakuEnabled: true } })
    const dm = await wDm.executors().danmaku.execute(intent('danmaku', { payload: { text: '好看！' } }))
    assert.equal(dm.uncertain, true, tag)
    assert.equal(dm.definitelyNotSent, false, tag)
    assert.equal(webDm.calls.filter((c) => c.path === '/x/v2/dm/post').length, 1)
  }

  // 白名单码仍是确定没发出（-401 验证码），与旧行为一致
  const webOk = makeWeb({
    '/x/web-interface/archive/has/like': { code: 0, data: { like: 0 } },
    '/x/web-interface/archive/like': { code: -401, message: '请求被拦截' },
  })
  const wOk = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: webOk })
  const ok = await wOk.executors().like.execute(intent('like'))
  assert.equal(ok.definitelyNotSent, true)
  assert.equal(ok.uncertain, undefined)
  assert.equal(ok.code, 'PLATFORM_VERIFY')
})

// ── 风控硬上限 ─────────────────────────────────────────────────────────────

test('HARD_MAX：与 bili.md §7.1 对齐（like 20/favorite 20/follow 10/total 25/同对象 2）；同对象第 3 次被本地拦下不请求平台', async () => {
  assert.equal(HARD_MAX.like, 20)
  assert.equal(HARD_MAX.favorite, 20)
  assert.equal(HARD_MAX.follow, 10)
  assert.equal(HARD_MAX.totalPerDay, 25)
  assert.equal(HARD_MAX.perTargetPerDay, 2)

  let liked = 0
  const web = makeWeb({
    '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: liked } }),
    '/x/web-interface/archive/like': () => { liked = 1; return { code: 0, data: null } },
  })
  const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web })
  const t = { site: 'bili', bvid: 'BV1GJ411x7h7' }
  for (let i = 0; i < 2; i++) {
    liked = 0 // 模拟平台状态回退，逼出本地计数
    const r = await w.executors().like.execute(intent('like', { target: t }))
    assert.equal(r.ok, true)
  }
  liked = 0
  const before = web.calls.length
  const r3 = await w.executors().like.execute(intent('like', { target: t }))
  assert.equal(r3.ok, false)
  assert.equal(r3.definitelyNotSent, true)
  assert.equal(r3.code, 'COOLDOWN')
  assert.equal(web.calls.length, before, '被本地拦下后不请求平台')
})

// ── 错误分类纯函数 ─────────────────────────────────────────────────────────

test('classifyBiliError：验证码/登录/风控/限流/拒绝/超时/未知 七类分得清', () => {
  assert.deepEqual(classifyBiliError(delivery('验证码错误 (Code: -105)', 'rejected', -105)), { code: 'PLATFORM_VERIFY', category: 'captcha' })
  assert.deepEqual(classifyBiliError(delivery('请先完成滑块验证', 'rejected')), { code: 'PLATFORM_VERIFY', category: 'captcha' })
  assert.equal(classifyBiliError(biliError('账号未登录 (Code: -101)', -101)).category, 'login')
  assert.equal(classifyBiliError(delivery('csrf 校验失败 (Code: -111)', 'rejected', -111)).code, 'PLATFORM_LOGIN')
  assert.equal(classifyBiliError(delivery('风控校验失败 (Code: -352)', 'rejected', -352)).category, 'risk')
  assert.equal(classifyBiliError(delivery('请求过于频繁 (Code: -799)', 'rejected', -799)).code, 'PLATFORM_RATE_LIMITED')
  assert.equal(classifyBiliError(delivery('评论区已关闭', 'rejected', 12002)).code, 'TARGET_UNAVAILABLE')
  assert.equal(classifyBiliError(delivery('评论内容不合规', 'rejected', 12035)).code, 'PLATFORM_REFUSED')
  assert.equal(classifyBiliError(new Error('fetch failed')).category, 'unknown')
  assert.equal(classifyBiliError(new Error('fetch failed'), 'pre').category, 'unavailable')
  assert.equal(fromBiliError(new Error('fetch failed'), 'pre').definitelyNotSent, true)
  const unknown = fromBiliError(delivery('评论提交结果未知', 'unknown'), 'send')
  assert.equal(unknown.uncertain, true)
  assert.equal(unknown.code, 'UNKNOWN_SENT')
})

// ── post 阶段（写后读回执）：只有明确拒单码才 notSent；风控/频繁/封停/系统/未知一律 uncertain ──

test('fromBiliError 的 post 阶段：白名单的明确拒单码才 notSent；-412/-352/-401/-403/-509/-799/-101/-111/-102/-112 等一律 uncertain', () => {
  // 白名单：B 站明确拒单、肯定没生效的错误码（表内的 code 与平台失败码一致）
  const notSentCases = [
    [delivery('验证码错误 (Code: -105)', 'rejected', -105), 'PLATFORM_VERIFY', 'captcha'],
    [biliError('请求错误 (Code: -400)', -400), 'PLATFORM_REFUSED', 'rejected'],
    [new Error('请求错误 (Code: -400)'), 'PLATFORM_REFUSED', 'rejected'], // 文案尾巴带明确码也算
    [biliError('不支持该方法 (Code: -405)', -405), 'PLATFORM_UNSUPPORTED', 'missing-entry'],
    [biliError('硬币不足 (Code: -104)', -104), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('应用不存在或已被封禁 (Code: -1)', -1), 'PLATFORM_UNAVAILABLE', 'unavailable'],
    [biliError('Access Key 错误 (Code: -2)', -2), 'PLATFORM_LOGIN', 'login'],
    [biliError('API 校验密钥错误 (Code: -3)', -3), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('没有权限 (Code: -4)', -4), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('非正式会员 (Code: -106)', -106), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('未绑定手机 (Code: -108)', -108), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('未绑定手机 (Code: -110)', -110), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('未实名 (Code: -113)', -113), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('实名要求未满足 (Code: -114)', -114), 'PLATFORM_REFUSED', 'rejected'],
    [biliError('实名要求未满足 (Code: -115)', -115), 'PLATFORM_REFUSED', 'rejected'],
  ]
  for (const [err, code, category] of notSentCases) {
    const out = fromBiliError(err, 'post')
    assert.equal(out.ok, false, code)
    assert.equal(out.definitelyNotSent, true, code)
    assert.equal(out.uncertain, undefined, code)
    assert.equal(out.code, code, err.message)
    assert.equal(out.category, category, err.message)
  }
  // 不确定：登录/CSRF(-101/-111，post 是写后读回执场景，只能说明读回时失效)、风控/频繁/封停/系统升级/服务端/冲突/账号异常/人机验证/业务语义未核实/普通网络错/未知
  const uncertainCases = [
    biliError('账号未登录 (Code: -101)', -101),
    biliError('csrf 校验失败 (Code: -111)', -111),
    delivery('账号未登录 (Code: -101)', 'rejected', -101),
    delivery('csrf 校验失败 (Code: -111)', 'rejected', -111),
    biliError('风控校验失败 (Code: -352)', -352),
    biliError('请求被拦截 (Code: -412)', -412),
    biliError('未认证 (Code: -401)', -401),
    biliError('访问权限不足/账号异常 (Code: -403)', -403),
    biliError('账号被封停 (Code: -102)', -102),
    biliError('请求过于频繁 (Code: -799)', -799),
    biliError('请求过于频繁 (Code: -509)', -509),
    biliError('系统升级中 (Code: -112)', -112),
    biliError('木有改动 (Code: -304)', -304),
    biliError('服务器开小差 (Code: -8888)', -8888),
    biliError('服务器内部错误 (Code: -500)', -500),
    biliError('请求冲突 (Code: -409)', -409),
    biliError('未知码 (Code: -99999)', -99999),
    biliError('重复点赞 (Code: 65006)', 65006),
    biliError('收藏失败 (Code: 11201)', 11201),
    biliError('评论太频繁 (Code: 12022)', 12022),
    biliError('弹幕太快 (Code: 36703)', 36703),
    // 业务级结果码：收紧后移出白名单，post 一律 uncertain（fix3-misc 问题 14）
    biliError('啥都木有 (Code: -404)', -404),
    biliError('稿件不存在 (Code: 10003)', 10003),
    delivery('评论区已关闭', 'rejected', 12002),
    biliError('评论不存在 (Code: 12002)', 12002),
    delivery('评论内容不合规', 'rejected', 12035),
    biliError('不能给自己投币 (Code: 34002)', 34002),
    biliError('投币数量非法 (Code: 34003)', 34003),
    biliError('弹幕含禁止内容 (Code: 36701)', 36701),
    biliError('弹幕长度超过 100 (Code: 36702)', 36702),
    biliError('禁止向未审核视频发送弹幕 (Code: 36704)', 36704),
    biliError('等级不足 (Code: 36705)', 36705),
    delivery('风控校验失败 (Code: -352)', 'rejected', -352),
    delivery('请求过于频繁 (Code: -799)', 'rejected', -799),
    delivery('请先完成滑块验证', 'rejected'), // 没有明确数字码 → 不满足白名单
    delivery('评论提交结果未知', 'unknown'),
    new Error('fetch failed'),
    Object.assign(new Error('HTTP 412'), { kind: 'rate_limit', details: { httpStatus: 412 } }),
    Object.assign(new Error('timed out'), { name: 'TimeoutError' }),
  ]
  for (const err of uncertainCases) {
    const out = fromBiliError(err, 'post')
    assert.equal(out.ok, false, err.message)
    assert.equal(out.uncertain, true, err.message)
    assert.equal(out.code, 'UNKNOWN_SENT', err.message)
    assert.equal(out.category, 'unknown', err.message)
    assert.equal(out.definitelyNotSent, false, err.message) // 显式 false，与抖音侧形状一致
  }
  // 判定表是数据结构：每一项都带 code 与 why；-412/-509/-799/-101/-111 等风控/频繁/状态/登录类码不在表里
  for (const key of ['-105', '-2', '-3', '-4', '-400', '-405', '-104', '-106', '-108', '-110', '-113', '-114', '-115', '-1']) {
    assert.equal(typeof POST_STAGE_NOT_SENT_CODES[key].code, 'string', key)
    assert.equal(typeof POST_STAGE_NOT_SENT_CODES[key].why, 'string', key)
  }
  for (const key of ['-412', '-509', '-799', '-352', '-401', '-403', '-101', '-111', '-102', '-112']) {
    assert.equal(POST_STAGE_NOT_SENT_CODES[key], undefined, key)
  }
  // 问题 14：白名单只留入口级鉴权/准入/参数/方法拒绝；10 个业务级结果码已被删出，post 一律 uncertain
  const removed = ['-404', '10003', '12002', '12035', '34002', '34003', '36701', '36702', '36704', '36705']
  for (const raw of removed) {
    assert.equal(POST_STAGE_NOT_SENT_CODES[raw], undefined, raw)
    const out = fromBiliError(biliError(`业务拒绝 (Code: ${raw})`, Number(raw)), 'post')
    assert.equal(out.ok, false, raw)
    assert.equal(out.definitelyNotSent, false, raw)
    assert.equal(out.uncertain, true, raw)
    assert.equal(out.code, 'UNKNOWN_SENT', raw)
    assert.equal(out.category, 'unknown', raw)
  }
  assert.deepEqual(Object.keys(POST_STAGE_NOT_SENT_CODES).sort(), ['-1', '-104', '-105', '-106', '-108', '-110', '-113', '-114', '-115', '-2', '-3', '-4', '-400', '-405'].sort())
})

test('fromBiliError / classifyBiliError 的 pre 与 send 口径不变；显式 post 才按白名单', () => {
  assert.equal(fromBiliError(biliError('风控校验失败 (Code: -352)', -352), 'send').definitelyNotSent, true)
  assert.equal(fromBiliError(biliError('请求过于频繁 (Code: -799)', -799), 'send').definitelyNotSent, true)
  assert.equal(fromBiliError(biliError('账号被封停 (Code: -102)', -102), 'send').definitelyNotSent, true)
  assert.equal(fromBiliError(biliError('请求被拦截 (Code: -412)', -412), 'pre').definitelyNotSent, true)
  assert.equal(fromBiliError(delivery('请先完成滑块验证', 'rejected'), 'send').definitelyNotSent, true)
  assert.equal(fromBiliError(delivery('验证码错误 (Code: -105)', 'rejected', -105), 'post').category, 'captcha')
  assert.equal(classifyBiliError(delivery('风控校验失败 (Code: -352)', 'rejected', -352), 'post').category, 'unknown')
  assert.equal(classifyBiliError(delivery('请求过于频繁 (Code: -799)', 'rejected', -799), 'post').code, 'UNKNOWN_SENT')
})

test('问题 14：send 阶段只认平台明确业务拒绝码白名单；未知数字码/服务端/冲突/语义不明一律 uncertain', () => {
  // 明确业务拒绝 = 请求在业务入口被拒、肯定没落库；逐码理由见 docs/worklog/fix4-fallback.md
  const notSentCases = [
    [biliError('评论区已关闭 (Code: 12002)', 12002), 'TARGET_UNAVAILABLE'],
    [biliError('评论太频繁 (Code: 12022)', 12022), 'PLATFORM_RATE_LIMITED'],
    [biliError('评论内容不合规 (Code: 12035)', 12035), 'PLATFORM_REFUSED'],
    [biliError('不能给自己投币 (Code: 34002)', 34002), 'PLATFORM_REFUSED'],
    [biliError('弹幕太快 (Code: 36703)', 36703), 'PLATFORM_RATE_LIMITED'],
    [biliError('重复点赞 (Code: 65006)', 65006), 'PLATFORM_REFUSED'],
    [new Error('请求错误 (Code: 12051)'), 'PLATFORM_RATE_LIMITED'], // 文案尾巴带白名单业务码也算
    [fromBiliError(delivery('验证码错误 (Code: -105)', 'rejected', -105), 'send'), 'PLATFORM_VERIFY'],
  ]
  for (const [err, code] of notSentCases) {
    const out = err && err.ok === false ? err : fromBiliError(err, 'send')
    assert.equal(out.ok, false, code)
    assert.equal(out.definitelyNotSent, true, err.message || code)
    assert.equal(out.code, code, err.message)
  }
  const uncertainCases = [
    biliError('未知错误 (Code: -99999)', -99999),
    biliError('未知业务码 (Code: 987654)', 987654),
    biliError('服务器内部错误 (Code: -500)', -500),
    biliError('服务暂不可用 (Code: -8888)', -8888),
    biliError('请求冲突 (Code: -409)', -409),
    biliError('木有改动 (Code: -304)', -304),
    new Error('未知错误 (Code: 123456789)'),
  ]
  for (const err of uncertainCases) {
    const out = fromBiliError(err, 'send')
    assert.equal(out.ok, false, err.message)
    assert.equal(out.uncertain, true, err.message)
    assert.equal(out.code, 'UNKNOWN_SENT', err.message)
    assert.equal(out.definitelyNotSent, false, err.message)
  }
})

// ── C14 @ 通知 → 审批草稿（只读、不发） ────────────────────────────────────

test('@ 通知归一：只留「视频 + 回复类 + 确实 @ 我/回复我」的条目；过滤自己、动态、没提到我的', () => {
  const out = normalizeNotificationPage(MSGFEED.atPage, { feed: 'at', selfUid: MSGFEED.selfUid, now: 1734595400000 })
  assert.equal(out.ok, true)
  assert.equal(out.items.length, 1)
  assert.equal(out.skipped, 3)
  const it = out.items[0]
  assert.equal(it.id, '2500000002')
  assert.equal(it.bvid, 'BV1GJ411x7h7')
  assert.equal(it.rootRpid, '2500000001')
  assert.equal(it.parentRpid, '2500000002')
  assert.equal(it.from.uid, '900001')
  assert.equal(it.from.nickname, '热心路人甲')
  assert.equal(it.textPreview, '快来听听这个，@小鲸鱼 你肯定喜欢')
  assert.equal(it.at, 1734595200000)
  assert.equal(out.cursor.isEnd, false)
  assert.equal(out.cursor.id, '900001')
  // 草稿只请求主人确认，不带任何可发送文本
  assert.equal(out.drafts.length, 1)
  const d = out.drafts[0]
  assert.equal(d.action, 'replyComment')
  assert.equal(d.requiresOwnerConfirm, true)
  assert.equal(d.requiresApproval, true)
  assert.equal(d.needsOwnerText, true)
  assert.equal(d.autoSend, false)
  assert.equal(d.state, 'pending-owner-confirm')
  assert.deepEqual(d.payload, { text: '', rootRpid: '2500000001', parentRpid: '2500000002' })
  assert.deepEqual(d.target, { site: 'bili', bvid: 'BV1GJ411x7h7', uid: '900001', url: 'https://www.bilibili.com/video/BV1GJ411x7h7' })
  assert.equal(d.notification.nickname, '热心路人甲')
  assert.equal(d.notification.textPreview.length <= 120, true)
})

test('@ 草稿：长文本只留 ≤120 字预览；buildBiliDraft 永不产生可自动发送的草稿', () => {
  const long = '啊'.repeat(500)
  const d = buildBiliDraft({
    id: '1', feed: 'at', bvid: BVID, oid: '1', rootRpid: '1', parentRpid: '1',
    from: { uid: '9', nickname: '朋友' }, text: long, textPreview: long.slice(0, 120), link: 'https://www.bilibili.com/video/' + BVID,
    at: 1, createdAt: 1,
  }, 1000)
  assert.equal(d.autoSend, false)
  assert.equal(d.requiresApproval, true)
  assert.equal(d.payload.text, '')
  assert.ok(d.notification.textPreview.length <= 120)
})

test('atFeed：provider 注入 notifications → 返回草稿；没有任何写调用（不发评论/消息/关注）', async () => {
  const m = makeBili()
  const seen = []
  const w = createBiliWrite({
    bili: m.bili, clock: fakeClock(), notifications: async (feed, query) => { seen.push({ feed, query }); return MSGFEED.atPage },
  })
  const out = await w.atFeed({ feed: 'at', uid: MSGFEED.selfUid, limit: 10 })
  assert.equal(out.ok, true)
  assert.equal(out.drafts.length, 1)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].feed, 'at')
  assert.match(seen[0].query, /platform=web/)
  assert.equal(m.calls.length, 0, '绝不调用任何写接口')
})

test('atFeed：provider.connect 富对象路径（机会式）可用时返回草稿；connect 抛错 → 回退 biliRequest', async () => {
  const connectCalls = []
  const richBili = {
    accounts: () => [MSGFEED.selfUid],
    account: () => { throw new Error('no direct account') },
    connect: async (uid, signal, timeout) => {
      connectCalls.push({ uid, timeout })
      return { comments: { notifications: async (feed, query) => MSGFEED.atPage } }
    },
  }
  const w = createBiliWrite({ bili: richBili, clock: fakeClock() })
  const out = await w.atFeed({ feed: 'at' })
  assert.equal(out.ok, true)
  assert.equal(out.drafts.length, 1)
  assert.equal(connectCalls.length, 1)
  assert.equal(connectCalls[0].uid, MSGFEED.selfUid)

  // connect 抛错 → biliRequest 兜底
  const web = makeWeb({ '/x/msgfeed/at': MSGFEED.atPage })
  const failing = {
    accounts: () => [MSGFEED.selfUid],
    account: () => { throw new Error('no direct') },
    connect: async () => { throw new Error('connect unavailable') },
  }
  const w2 = createBiliWrite({ bili: failing, clock: fakeClock(), biliRequest: web })
  const out2 = await w2.atFeed({ feed: 'at' })
  assert.equal(out2.ok, true)
  assert.equal(out2.drafts.length, 1)
  assert.equal(web.calls.length, 1)
  assert.equal(web.calls[0].path, '/x/msgfeed/at')
  assert.equal(web.calls[0].opts.method, 'GET')
  assert.equal(web.calls[0].opts.signed, false)
  assert.deepEqual(web.calls[0].params, { platform: 'web', mobi_app: 'web', build: '0' })
})

test('atFeed：无通知能力 → {ok:false, items:[], drafts:[], reason}（不抛错、不写）', async () => {
  const m = makeBili()
  const w = createBiliWrite({ bili: m.bili, clock: fakeClock() })
  const out = await w.atFeed({ feed: 'at', uid: MSGFEED.selfUid })
  assert.equal(out.ok, false)
  assert.deepEqual(out.items, [])
  assert.deepEqual(out.drafts, [])
  assert.equal(out.code, 'NO_NOTIFICATION_CAPABILITY')
  assert.match(out.reason, /通知/)
  assert.equal(m.calls.length, 0)

  // 没有账号 → 也返回空 + 原因
  const w2 = createBiliAt({})
  const out2 = await w2.atFeed({})
  assert.equal(out2.ok, false)
  assert.deepEqual(out2.drafts, [])
  assert.ok(out2.reason.length > 0)
})

test('atFeed：reply 流（回复我的）不要求 at_details；biliRequest 返回业务错误码 → 空 + 分类原因', async () => {
  const replyPage = {
    code: 0,
    data: {
      cursor: { is_end: true, id: 1, time: 1734595300 },
      items: [{
        id: 1, type: 'reply', business_id: 1, subject_id: 170001, root_id: 0, source_id: 2500000009,
        at_time: 1734595200, uri: 'https://www.bilibili.com/video/' + BVID,
        user: { mid: 900009, uname: '回复我的人' }, source_content: '谢谢你的分享',
        source: { content: { message: '谢谢你的分享', members: [] } },
      }],
    },
  }
  const web = makeWeb({ '/x/msgfeed/reply': replyPage })
  const w = createBiliWrite({ bili: { accounts: () => [MSGFEED.selfUid], account: () => ({}) }, clock: fakeClock(), biliRequest: web })
  const out = await w.atFeed({ feed: 'reply' })
  assert.equal(out.ok, true)
  assert.equal(out.drafts.length, 1)
  // root_id 为 0 → 用 source_id 作根评论号（回复的是视频评论区的一级评论）
  assert.deepEqual(out.drafts[0].payload, { text: '', rootRpid: '2500000009', parentRpid: '2500000009' })
  assert.equal(out.cursor.isEnd, true)

  const web2 = makeWeb({ '/x/msgfeed/at': { code: -101, message: '账号未登录' } })
  const w2 = createBiliWrite({ bili: { accounts: () => [MSGFEED.selfUid], account: () => ({}) }, clock: fakeClock(), biliRequest: web2 })
  const out2 = await w2.atFeed({ feed: 'at' })
  assert.equal(out2.ok, false)
  assert.equal(out2.code, 'PLATFORM_LOGIN')
  assert.deepEqual(out2.drafts, [])
})

// ── 与 W4 网关的对接（集成，仍然全程离线） ────────────────────────────────

test('网关集成：经审批的群友评论 → bili-write 执行 → job done → 总线 → social 账本自动入账', async () => {
  const { makeEnv, commentIntent, createInput, OWNER } = await import('./fixtures/gateway/harness.mjs')
  const { createSocial } = await import('../lib/social/index.mjs')
  const { bili, calls } = makeBili()
  const web = makeWeb()
  const writer = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web })
  const env = await makeEnv({ writers: { bili: writer } })
  env.openAll()
  const social = createSocial({ store: env.store, clock: env.clock, bus: env.bus, config: { owner: OWNER.userId } })

  // 1) 成员申请评论（网关给 intent.accountRef 是 { site:'bili', uid:'1001' } 对象）
  const intent = commentIntent({ payload: { text: '群友的评论' }, idempotencyKey: 'w11-int-1' })
  const job = await env.jobs.create(createInput(intent))
  // 未批准前不能执行
  const denied = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(denied.status, 'pending')
  assert.equal(denied.reason.code, 'NEED_APPROVAL')
  assert.equal(commentCalls(calls, 'create').length, 0)
  await env.jobs.approve(OWNER, job.id)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'done', JSON.stringify(r))
  assert.equal(commentCalls(calls, 'create').length, 1)
  assert.equal(r.receipt.id, COMMENT_OK.sdkResult.rpid)
  assert.equal(env.jobs.get(job.id).state, 'done')
  await new Promise((res) => setTimeout(res, 30))
  const rows = await social.query({ ownerId: OWNER.userId, kind: 'comment' })
  assert.equal(rows.length, 1)
  assert.equal(rows[0].receiptId, COMMENT_OK.sdkResult.rpid)
  assert.equal(rows[0].targetId, 'BV1xx4114111')
  assert.equal(rows[0].contentPreview, '群友的评论')
  assert.equal(rows[0].requestedBy.platform, 'qq')

  // 2) 点赞走 biliRequest（web 动作）；网关同样按分项开关放行
  let liked = 0
  web.calls.length = 0
  const script = {
    '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: liked } }),
    '/x/web-interface/archive/like': () => { liked = 1; return { code: 0, data: null } },
  }
  const web2 = async (path, params, opts) => { web.calls.push({ path, params, opts }); const h = script[path]; return h ? h() : { code: 0, data: {} } }
  const writer2 = createBiliWrite({ bili, clock: fakeClock(), biliRequest: web2 })
  const env2 = await makeEnv({ writers: { bili: writer2 } })
  env2.openAll()
  const likeIntent = { ...commentIntent({ action: 'like', payload: {}, idempotencyKey: 'w11-int-2' }) }
  const job2 = await env2.jobs.create(createInput(likeIntent))
  await env2.jobs.approve(OWNER, job2.id)
  const r2 = await env2.gateway.execute({ ...likeIntent, approvalId: job2.id })
  assert.equal(r2.status, 'done', JSON.stringify(r2))
  assert.equal(liked, 1)
  assert.equal(web.calls.filter((c) => c.opts.method === 'POST').length, 1)

  // 3) 分项开关关着 → 网关拦下，不调用写接口
  const env3 = await makeEnv({ writers: { bili: createBiliWrite({ bili, clock: fakeClock(), biliRequest: web2 }) } })
  const job3 = await env3.jobs.create(createInput({ ...likeIntent, idempotencyKey: 'w11-int-3' }))
  await env3.jobs.approve(OWNER, job3.id)
  const before = web.calls.length
  const r3 = await env3.gateway.execute({ ...likeIntent, idempotencyKey: 'w11-int-3', approvalId: job3.id })
  assert.equal(r3.status, 'blocked')
  assert.equal(r3.reason.code, 'WRITE_DISABLED')
  assert.equal(web.calls.length, before)
})

test('W1 biliRequest 的 PlatformError 分类：auth/verify/restricted/rate_limit 确定未发出；timeout/unavailable 发送中 → uncertain', async () => {
  const mk = (kind, message, details) => new PlatformError(kind, message, details ? { details } : {})
  // 发送前读取阶段：任何异常都没有写
  for (const [err, code] of [
    [mk('auth', '所选 B 站账号已离线，请重新登录或重新选择。'), 'PLATFORM_LOGIN'],
    [mk('verify', '需要验证'), 'PLATFORM_VERIFY'],
    [mk('restricted', '账号受限'), 'PLATFORM_RESTRICTED'],
    [mk('rate_limit', 'HTTP 412', { httpStatus: 412 }), 'PLATFORM_RESTRICTED'],
    [mk('rate_limit', 'HTTP 429', { httpStatus: 429 }), 'PLATFORM_RATE_LIMITED'],
    [mk('timeout', 'B 站请求超时了'), 'PLATFORM_UNAVAILABLE'],
    [mk('unavailable', 'B 站请求没有成功'), 'PLATFORM_UNAVAILABLE'],
  ]) {
    const web = makeWeb({ '/x/web-interface/archive/has/like': () => { throw err } })
    const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web })
    const res = await w.executors().like.execute(intent('like'))
    assert.equal(res.ok, false)
    assert.equal(res.definitelyNotSent, true)
    assert.equal(res.code, code)
    assert.equal(web.calls.filter((c) => c.opts.method === 'POST').length, 0)
  }
  // 写请求阶段：auth（fetch 之前就失败）确定未发出；timeout/unavailable 结果不明
  for (const [err, expected] of [
    [mk('auth', '所选 B 站账号已离线，请重新登录或重新选择。'), 'notSent'],
    [mk('timeout', 'B 站请求超时了'), 'uncertain'],
    [mk('unavailable', 'B 站请求没有成功'), 'uncertain'],
  ]) {
    let n = 0
    const web = makeWeb({
      '/x/web-interface/archive/has/like': () => ({ code: 0, data: { like: 0 } }),
      '/x/web-interface/archive/like': () => { n += 1; throw err },
    })
    const w = createBiliWrite({ bili: makeBili().bili, clock: fakeClock(), biliRequest: web })
    const res = await w.executors().like.execute(intent('like'))
    assert.equal(res.ok, false)
    assert.equal(n, 1, '写只尝试一次')
    if (expected === 'notSent') {
      assert.equal(res.definitelyNotSent, true)
      assert.equal(res.code, 'PLATFORM_LOGIN')
    } else {
      assert.equal(res.uncertain, true)
      assert.equal(res.code, 'UNKNOWN_SENT')
    }
  }
})
