/**
 * W13 fallback 离线测试（横切降级，docs/architecture.md §9.1）：
 * classify 触发矩阵、模板/渲染、原会话说明、主人通知、幂等与并发、sending 恢复、
 * list 与 capabilityReport、schema 默认。全部用内存 store 与假 router/notify/bus/audit。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { openStore } from '../lib/store/index.mjs'
import {
  createFallback, FALLBACK_KINDS, PLATFORM_WRITE_ACTIONS, PLATFORM_FAILURE_CODES,
  DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_BY_KIND, SITE_LABELS, ACTION_LABELS, ACTION_WISHES, KIND_LABELS,
} from '../lib/fallback/index.mjs'
import { schema as fallbackSchema, configModule as fallbackConfigModule } from '../lib/fallback/schema.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { hash12 } from '../lib/core/ids.mjs'
import { createFakeSchema } from './helpers/fake-schema.mjs'

const URL_BILI = 'https://www.bilibili.com/video/BV1xx411c7mD'
const URL_DY = 'https://www.douyin.com/video/7300000000000000001'
const GROUP_ORIGIN = Object.freeze({ platform: 'qq', kind: 'group', chatId: '777001', botId: 'bot1', selfId: '555000', senderId: '10001' })

function makeWorld(opts = {}) {
  const clock = opts.clock || fakeClock()
  const store = opts.store || openStore({ file: null, clock })
  const routerCalls = []
  const notifyCalls = []
  const busEvents = []
  const auditRecords = []
  let routerMode = 'ok'
  let notifyMode = 'ok'
  let randomValue = opts.random ?? 0.8
  let caps = opts.caps || {}
  const router = {
    async replyText(env, text, o) {
      routerCalls.push({ env, text, opts: o })
      if (routerMode === 'throw') throw new Error('router boom SESSDATA=SECRET123')
      if (routerMode === 'fail') return { ok: false, reason: 'NO_TRANSPORT' }
      return { ok: true, receipt: { id: 'r_' + routerCalls.length } }
    },
  }
  const notify = {
    async owner(input) {
      notifyCalls.push(input)
      if (notifyMode === 'throw') throw new Error('notify boom')
      if (notifyMode === 'fail') return { notified: false, reason: 'NO_TRANSPORT' }
      return { notified: true, receipt: { id: 'own_' + notifyCalls.length } }
    },
  }
  const bus = { emit(name, payload) { busEvents.push({ name, payload }); return 1 } }
  const audit = { async record(ev) { auditRecords.push(ev); return ev } }
  const config = { owner: '10001', platform: 'qq', instance: 'bot1', self: '555000', fallbackEnabled: true, ...(opts.config || {}) }
  const gatewaySpy = { calls: 0, async execute() { gatewaySpy.calls++; throw new Error('must not be called') } }
  const executorSpy = { calls: 0, async run() { executorSpy.calls++; throw new Error('must not be called') } }
  const fb = createFallback({
    config, store, clock, router, notify, bus, audit,
    random: () => randomValue,
    capabilities: opts.capsFn || (async () => caps),
    gateway: gatewaySpy, executor: executorSpy,
  })
  return {
    clock, store, fb, router, notify, bus, audit, routerCalls, notifyCalls, busEvents, auditRecords, gatewaySpy, executorSpy, config,
    setRouterMode: (m) => { routerMode = m }, setNotifyMode: (m) => { notifyMode = m },
    setRandom: (v) => { randomValue = v }, setConfig: (p) => Object.assign(config, p), setCaps: (c) => { caps = c },
  }
}

function makeIntent(over = {}) {
  return {
    requestId: 'req-1',
    action: 'comment',
    target: { site: 'bili', url: URL_BILI },
    payload: { text: '这个视频真好看，收藏啦！' },
    origin: { ...GROUP_ORIGIN },
    ...over,
  }
}
function makeOutcome(over = {}) {
  return { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_VERIFY' }, ...over }
}
const itemsOf = (store) => store.snapshot().fallbacks?.items || {}

test('classify：平台失败码矩阵（PLATFORM_UNAVAILABLE 仍为 blocked）', () => {
  const fb = createFallback({})
  const expected = {
    PLATFORM_UNSUPPORTED: 'unsupported', PLATFORM_NO_UI: 'unsupported',
    PLATFORM_UNAVAILABLE: 'blocked', PLATFORM_VERIFY: 'blocked', PLATFORM_RESTRICTED: 'blocked',
    PLATFORM_RATE_LIMITED: 'blocked', PLATFORM_LOGIN: 'blocked',
    PLATFORM_REFUSED: 'failed', PLATFORM_TIMEOUT: 'unknown', UNKNOWN_SENT: 'unknown',
  }
  assert.deepEqual(Object.keys(PLATFORM_FAILURE_CODES).sort(), Object.keys(expected).sort())
  for (const [code, kind] of Object.entries(expected)) {
    assert.equal(PLATFORM_FAILURE_CODES[code], kind)
    for (const status of ['blocked', 'failed']) {
      const r = fb.classify({ action: 'comment', status, reason: { code } })
      assert.equal(r.degrade, true, `${status} ${code}`)
      assert.equal(r.kind, kind, code)
      assert.equal(r.code, code)
      assert.equal(r.reason, KIND_LABELS[kind])
    }
  }
  // 平台不可用仍降级为 blocked（不重试、不绕过）
  const unavail = fb.classify({ action: 'like', status: 'failed', reason: { code: 'PLATFORM_UNAVAILABLE' } })
  assert.equal(unavail.kind, 'blocked')
  assert.equal(unavail.degrade, true)
})

test('classify：status unknown / not_configured 触发，小写 kind 兼容', () => {
  const fb = createFallback({})
  let r = fb.classify({ action: 'danmaku', status: 'unknown' })
  assert.equal(r.degrade, true); assert.equal(r.kind, 'unknown'); assert.equal(r.code, 'UNKNOWN_SENT')
  r = fb.classify({ action: 'coin', status: 'unknown', reason: { code: 'PLATFORM_TIMEOUT' } })
  assert.equal(r.kind, 'unknown'); assert.equal(r.code, 'PLATFORM_TIMEOUT')
  r = fb.classify({ action: 'favorite', status: 'not_configured' })
  assert.equal(r.degrade, true); assert.equal(r.kind, 'unsupported'); assert.equal(r.code, 'NOT_CONFIGURED')
  const lower = {
    verify: ['blocked', 'PLATFORM_VERIFY'], restricted: ['blocked', 'PLATFORM_RESTRICTED'],
    rate_limit: ['blocked', 'PLATFORM_RATE_LIMITED'], login: ['blocked', 'PLATFORM_LOGIN'],
    auth: ['blocked', 'PLATFORM_LOGIN'], unsupported: ['unsupported', 'PLATFORM_UNSUPPORTED'],
    unavailable: ['blocked', 'PLATFORM_UNAVAILABLE'], timeout: ['unknown', 'PLATFORM_TIMEOUT'],
    unknown: ['unknown', 'UNKNOWN_SENT'],
  }
  for (const [kindWord, [kind, code]] of Object.entries(lower)) {
    r = fb.classify({ action: 'comment', status: 'blocked', reason: { code: kindWord } })
    assert.equal(r.degrade, true, kindWord); assert.equal(r.kind, kind, kindWord); assert.equal(r.code, code, kindWord)
    // PlatformError.kind 放在 reason.kind 同样兼容
    r = fb.classify({ action: 'comment', status: 'blocked', reason: { kind: kindWord } })
    assert.equal(r.degrade, true, kindWord); assert.equal(r.kind, kind, kindWord)
  }
})

test('classify：本地原因/非写动作/非终态不触发；handleFailure 对 INVALID_INPUT 零副作用', async () => {
  const fb = createFallback({})
  const local = ['WRITE_DISABLED', 'NEED_APPROVAL', 'FORBIDDEN', 'QUOTA_EXCEEDED', 'COOLDOWN', 'EXPIRED', 'INVALID_INPUT', 'TARGET_UNAVAILABLE', 'NOT_FOUND', 'TARGET_MISMATCH']
  for (const code of local) {
    const r = fb.classify({ action: 'comment', status: 'failed', reason: { code } })
    assert.equal(r.degrade, false, code)
    assert.equal(r.reason, 'not-platform-failure')
  }
  // N8：INTERNAL 是执行器进入前的 local 异常，网关已标 failed → 确定没做成；GATEWAY_UNAVAILABLE 仍不确定。
  for (const code of ['INTERNAL', 'internal']) {
    const r = fb.classify({ action: 'comment', status: 'failed', reason: { code } })
    assert.equal(r.degrade, true, code)
    assert.equal(r.kind, 'failed', code)
    assert.equal(r.code, 'INTERNAL', code)
  }
  for (const code of ['GATEWAY_UNAVAILABLE', 'gateway_unavailable']) {
    const r = fb.classify({ action: 'comment', status: 'failed', reason: { code } })
    assert.equal(r.degrade, true, code)
    assert.equal(r.kind, 'unknown', code)
    assert.equal(r.code, code.toUpperCase(), code)
  }
  // 显式 fallbackKind（responder 申请登记失败）：不走平台码表也按指定类别降级，原因取传入文案
  const forced = fb.classify({ action: 'comment', status: 'failed', fallbackKind: 'unsupported', reason: { code: 'NOT_IMPLEMENTED', message: '申请通道还没准备好' } })
  assert.equal(forced.degrade, true); assert.equal(forced.kind, 'unsupported'); assert.equal(forced.code, 'NOT_IMPLEMENTED'); assert.equal(forced.reason, '申请通道还没准备好')
  const forced2 = fb.classify({ action: 'comment', status: 'failed', fallbackKind: 'failed', reason: { code: 'QUOTA_EXCEEDED', message: '今天申请次数用完啦' } })
  assert.equal(forced2.degrade, true); assert.equal(forced2.kind, 'failed'); assert.equal(forced2.code, 'QUOTA_EXCEEDED'); assert.equal(forced2.reason, '今天申请次数用完啦')
  const forced3 = fb.classify({ action: 'comment', status: 'failed', fallbackKind: 'failed', reason: {} })
  assert.equal(forced3.degrade, true); assert.equal(forced3.kind, 'failed'); assert.equal(forced3.code, 'REQUEST_FAILED')
  // 没有 fallbackKind 时 INVALINPUT / NEED_APPROVAL 等本地原因仍不降级；非写动作、done 也不走显式类别
  assert.equal(fb.classify({ action: 'share', status: 'failed', fallbackKind: 'unsupported', reason: { code: 'NOT_IMPLEMENTED' } }).degrade, false)
  assert.equal(fb.classify({ action: 'comment', status: 'rejected', fallbackKind: 'failed', reason: { code: 'X' } }).degrade, false)
  for (const status of ['done', 'pending', 'rejected', 'expired']) {
    assert.equal(fb.classify({ action: 'comment', status, reason: { code: 'PLATFORM_VERIFY' } }).degrade, false, status)
  }
  assert.equal(fb.classify({ action: 'share', status: 'failed', reason: { code: 'PLATFORM_VERIFY' } }).degrade, false)
  assert.equal(fb.classify({ action: 'comment', status: 'weird', reason: { code: 'PLATFORM_VERIFY' } }).degrade, false)
  assert.equal(fb.classify({}).degrade, false)
  assert.equal(fb.classify(null).degrade, false)
  for (const a of PLATFORM_WRITE_ACTIONS) {
    assert.equal(fb.classify({ action: a, status: 'blocked', reason: { code: 'PLATFORM_VERIFY' } }).degrade, true, a)
  }

  const w = makeWorld()
  const intent = makeIntent()
  const outcome = makeOutcome({ status: 'failed', reason: { code: 'INVALID_INPUT', message: '输入不合法' } })
  const snapI = JSON.stringify(intent)
  const snapO = JSON.stringify(outcome)
  const r = await w.fb.handleFailure({ intent, outcome })
  assert.equal(r.degraded, false)
  assert.equal(r.state, 'not-eligible')
  assert.equal(r.reason, 'not-platform-failure')
  assert.equal(w.routerCalls.length, 0)
  assert.equal(w.notifyCalls.length, 0)
  assert.deepEqual(itemsOf(w.store), {})
  assert.equal(w.auditRecords.length, 0)
  assert.equal(w.busEvents.length, 0)
  assert.equal(w.gatewaySpy.calls, 0)
  assert.equal(JSON.stringify(intent), snapI)
  assert.equal(JSON.stringify(outcome), snapO)
  // share 是 QQ 内分享，同样不降级
  const r2 = await w.fb.handleFailure({ intent: makeIntent({ action: 'share' }), outcome: makeOutcome({ action: 'share' }) })
  assert.equal(r2.state, 'not-eligible')
  assert.equal(w.routerCalls.length, 0)
  // done 不降级
  const r3 = await w.fb.handleFailure({ intent: makeIntent(), outcome: makeOutcome({ status: 'done' }) })
  assert.equal(r3.state, 'not-eligible')
  assert.equal(w.routerCalls.length, 0)
})

test('fallbackEnabled=false：disabled，零发言零通知零写入', async () => {
  const w = makeWorld({ config: { fallbackEnabled: false } })
  const r = await w.fb.handleFailure({ intent: makeIntent(), outcome: makeOutcome() })
  assert.deepEqual(r, { degraded: false, state: 'disabled' })
  assert.equal(w.routerCalls.length, 0)
  assert.equal(w.notifyCalls.length, 0)
  assert.deepEqual(itemsOf(w.store), {})
  assert.equal(w.auditRecords.length, 0)
  assert.deepEqual(w.busEvents.map((e) => e.name), ['fallback.disabled'])
})

test('templates：默认每类 ≥3 条且每条含四个必带占位符；自定义清洗/截断/上限/回退', () => {
  const fb = createFallback({})
  assert.equal(DEFAULT_TEMPLATES.length, 16)
  assert.ok(DEFAULT_TEMPLATES.length >= 4)
  assert.ok(DEFAULT_TEMPLATES.every((t) => typeof t === 'string' && t.trim()))
  for (const holder of ['{site}', '{action}', '{link}', '{content}']) {
    assert.ok(DEFAULT_TEMPLATES.every((t) => t.includes(holder)), `每条默认模板都含 ${holder}`)
  }
  assert.ok(DEFAULT_TEMPLATES.some((t) => t.includes('{reason}')))
  assert.deepEqual(Object.keys(DEFAULT_TEMPLATES_BY_KIND).sort(), [...FALLBACK_KINDS].sort())
  for (const k of FALLBACK_KINDS) {
    const pool = DEFAULT_TEMPLATES_BY_KIND[k]
    assert.ok(pool.length >= 3, `${k} 至少 3 条`)
    assert.ok(pool.every((t) => ['{site}', '{action}', '{link}', '{content}'].every((h) => t.includes(h))), k)
    assert.ok(pool.every((t) => DEFAULT_TEMPLATES.includes(t)), k)
  }
  assert.deepEqual(fb.templates(), [...DEFAULT_TEMPLATES])
  assert.equal(fb.templates('blocked').length, 4)
  assert.ok(fb.templates('blocked').every((t) => DEFAULT_TEMPLATES_BY_KIND.blocked.includes(t)))

  // 自定义模板：trim、去控制符、丢空/非字符串、单条≤300、最多 20 条
  const w = makeWorld()
  w.setConfig({ fallbackTemplates: ['  好呀 {site} {action} {link} {content}  ', '', '   ', 123, null, 'x'.repeat(400), ...Array(30).fill('模板{site}{action}{link}{content}')] })
  const list = w.fb.templates()
  assert.equal(list.length, 20)
  assert.equal(list[0], '好呀 {site} {action} {link} {content}')
  assert.equal(list[1].length, 300)
  assert.ok(list.every((t) => typeof t === 'string' && t.length > 0 && t.length <= 300))
  assert.ok(list.every((t) => !/[\u0000-\u001f]/.test(t)))
  w.setConfig({ fallbackTemplates: ['a\u0000b\u200b{site}{action}{link}{content}'] })
  assert.equal(w.fb.templates()[0], 'ab{site}{action}{link}{content}')
  // 空/全空白/非数组 → 回退默认
  for (const bad of [[], ['', '   '], 'not-array', null, undefined, [123]]) {
    w.setConfig({ fallbackTemplates: bad })
    assert.equal(w.fb.templates().length, DEFAULT_TEMPLATES.length, JSON.stringify(bad))
  }
  // 无 deps 也不抛
  assert.equal(typeof fb.handleFailure, 'function')
  assert.equal(typeof fb.list, 'function')
  assert.equal(typeof fb.capabilityReport, 'function')
})

test('pickTemplate：random 边界与越界；配置模板优先；kind 用对应默认池', () => {
  const w = makeWorld()
  w.setRandom(0)
  let p = w.fb.pickTemplate()
  assert.equal(p.index, 0); assert.equal(p.template, DEFAULT_TEMPLATES[0])
  w.setRandom(0.999)
  p = w.fb.pickTemplate()
  assert.equal(p.index, DEFAULT_TEMPLATES.length - 1); assert.equal(p.template, DEFAULT_TEMPLATES[DEFAULT_TEMPLATES.length - 1])
  for (const [rv, exp] of [[-1, 0], [5, DEFAULT_TEMPLATES.length - 1], [NaN, 0], [Infinity, 0]]) {
    w.setRandom(rv)
    assert.equal(w.fb.pickTemplate().index, exp, String(rv))
  }
  w.setRandom(0)
  p = w.fb.pickTemplate('blocked')
  assert.equal(p.index, 0); assert.equal(p.template, DEFAULT_TEMPLATES_BY_KIND.blocked[0])
  w.setRandom(0.999)
  p = w.fb.pickTemplate('unknown')
  assert.equal(p.index, 3); assert.equal(p.template, DEFAULT_TEMPLATES_BY_KIND.unknown[3])
  // 配置了自定义模板时，kind 也走配置
  w.setConfig({ fallbackTemplates: ['甲{site}{action}{link}{content}', '乙{site}{action}{link}{content}'] })
  w.setRandom(0.99)
  p = w.fb.pickTemplate('blocked')
  assert.equal(p.index, 1); assert.equal(p.template, '乙{site}{action}{link}{content}')
  // schema 默认值（= DEFAULT_TEMPLATES 16 条）不算自定义：仍按 kind 用默认分组池
  w.setConfig({ fallbackTemplates: [...DEFAULT_TEMPLATES] })
  w.setRandom(0)
  p = w.fb.pickTemplate('blocked')
  assert.equal(p.index, 0); assert.equal(p.template, DEFAULT_TEMPLATES_BY_KIND.blocked[0])
  w.setRandom(0.8)
  p = w.fb.pickTemplate('unknown')
  assert.equal(p.index, 3); assert.equal(p.template, DEFAULT_TEMPLATES_BY_KIND.unknown[3])
  // 无 kind（templates()/pickTemplate() 无参）仍随机全量默认池
  w.setRandom(0.8)
  p = w.fb.pickTemplate()
  assert.equal(p.index, 12); assert.equal(p.template, DEFAULT_TEMPLATES[12])
})

test('render：五占位符替换、默认祝愿语、reasonText 优先、别名与单次替换', () => {
  const fb = createFallback({})
  let r = fb.render({
    template: '{site}|{action}|{link}|{content}|{reason}', site: 'bili', action: 'comment',
    link: URL_BILI, content: '真好看呀', kind: 'blocked', reasonText: '平台要求滑块验证',
  })
  assert.equal(r.text, `B站|评论|${URL_BILI}|真好看呀|平台要求滑块验证`)
  assert.deepEqual(Object.keys(r), ['text'])
  // 无 content → ACTION_WISHES；无 reasonText → KIND_LABELS[kind]
  r = fb.render({ template: '{site}|{action}|{link}|{content}|{reason}', site: 'douyin', action: 'like', link: URL_DY, kind: 'failed' })
  assert.equal(r.text, `抖音|点赞|${URL_DY}|${ACTION_WISHES.like}|${KIND_LABELS.failed}`)
  // 别名 {platform} {url}
  r = fb.render({ template: '{platform} {url}', site: 'douyin', action: 'favorite', link: URL_DY, content: '收藏', kind: 'blocked' })
  assert.ok(r.text.includes('抖音')); assert.ok(r.text.includes(URL_DY))
  // 占位符单次替换：content 里的 {site} 不再被展开
  r = fb.render({ template: '写：{content}', site: 'bili', action: 'comment', content: '字面量 {site} 和 {link}', kind: 'failed' })
  assert.equal(r.text, '写：字面量 {site} 和 {link}')
  // 未知 site/action 回退原文；未知 kind 不追加回执提示（模板缺 content → 仍保底追加祝愿语）
  r = fb.render({ template: '{site}的{action}', site: 'weibo', action: 'repost', kind: 'nope' })
  assert.equal(r.text, 'weibo的repost\n我本来想写：和这条内容互动一下')
  assert.ok(!r.text.includes('回执'))
  // 空模板回退默认第一条
  r = fb.render({ template: '   ', site: 'bili', action: 'comment', link: URL_BILI, content: '嗨', kind: 'failed' })
  assert.ok(r.text.length > 0); assert.ok(r.text.includes('B站')); assert.ok(r.text.includes(URL_BILI))
  assert.equal(SITE_LABELS.bili, 'B站'); assert.equal(ACTION_LABELS.replyComment, '回复评论'); assert.equal(KIND_LABELS.unsupported, '平台暂时没有这个入口')
})

test('render：自动追加原链接/本来想写/unknown 回执提示；≤600 字；控制符清洗；templateIndex 带回', () => {
  const fb = createFallback({})
  // 模板没有任何占位符 → 自动追加链接与本来想写
  let r = fb.render({ template: '大肥鱼这次没做成呜呜', site: 'bili', action: 'like', kind: 'failed', link: URL_BILI, templateIndex: 7 })
  assert.ok(r.text.startsWith('大肥鱼这次没做成呜呜'))
  assert.ok(r.text.includes(`原链接：${URL_BILI}`))
  assert.ok(r.text.includes(`我本来想写：${ACTION_WISHES.like}`))
  assert.ok(!r.text.includes('回执'))
  assert.equal(r.templateIndex, 7)
  // unknown 且无回执提示 → 追加
  r = fb.render({ template: '大肥鱼没做成', site: 'bili', action: 'comment', kind: 'unknown', link: URL_BILI, content: '你好' })
  assert.ok(r.text.includes('回执')); assert.ok(r.text.includes('别重复点'))
  assert.ok(r.text.includes(`原链接：${URL_BILI}`)); assert.ok(r.text.includes('我本来想写：你好'))
  // 模板已有回执提示 → 不重复追加
  r = fb.render({ template: '这次没收到回执，别重复点哦 {site}{action}{link}{content}', site: 'bili', action: 'comment', kind: 'unknown', link: URL_BILI, content: '你好' })
  assert.equal((r.text.match(/别重复点/g) || []).length, 1)
  // 控制字符/双向字符/零宽字符清洗；危险链接不追加；带空格的链接丢弃
  r = fb.render({ template: '嗨 {site}{action}{link}{content}', site: 'bili', action: 'comment', kind: 'blocked', link: 'javascript:alert(1)', content: '你\u202e好\u200b世界\u0000！' })
  assert.ok(!/[\u0000-\u0008\u202a-\u202e\u200b-\u200f]/.test(r.text))
  assert.ok(r.text.includes('你好世界！'))
  assert.ok(!r.text.includes('javascript:'))
  r = fb.render({ template: '嗨', site: 'bili', action: 'comment', kind: 'blocked', link: 'https://example.com/a b', content: 'x' })
  assert.ok(!r.text.includes('原链接：'))
  r = fb.render({ template: '嗨', site: 'bili', action: 'comment', kind: 'blocked', link: 'https://www.bilibili.com/video/BV1xx\u202e', content: 'x' })
  assert.ok(r.text.includes('https://www.bilibili.com/video/BV1xx'))
  // 超长：正文 + 内容 + 链接 都在 600 内，链接与内容保留
  const longUrl = 'https://example.com/' + 'a'.repeat(240)
  const longContent = '写'.repeat(300)
  r = fb.render({ template: '啊'.repeat(300) + ' {site}{action}{link}{content}', site: 'bili', action: 'comment', kind: 'failed', link: longUrl, content: longContent })
  assert.ok(r.text.length <= 600, 'len=' + r.text.length)
  assert.ok(r.text.includes(longUrl), '链接应保留')
  assert.ok(r.text.includes('写'.repeat(180)), '内容（截到 180）应保留')
  // 模板自带 link/content 但整体被截断时，仍要补回链接与内容
  r = fb.render({ template: '开头{content}中间' + '嗯'.repeat(290) + '{link}', site: 'bili', action: 'comment', kind: 'failed', link: longUrl, content: longContent })
  assert.ok(r.text.length <= 600)
  assert.ok(r.text.includes(longUrl)); assert.ok(r.text.includes('写'.repeat(180)))
  // templateIndex=0 也要带回（不能按 falsy 丢掉）
  r = fb.render({ template: '{site}{action}{link}{content}', site: 'bili', action: 'comment', kind: 'failed', link: URL_BILI, content: 'x', templateIndex: 0 })
  assert.equal(r.templateIndex, 0)
})

test('handleFailure：QQ 群来源成功 → 原会话直连话术 + 主人通知 + 记录/审计/总线', async () => {
  const w = makeWorld()
  const longText = '这个视频真好看！'.repeat(40) // 320 字
  const intent = makeIntent({ requestId: 'req-group-1', payload: { text: longText }, origin: { ...GROUP_ORIGIN, headers: { cookie: 'SESSDATA=SECRET123' }, raw: 'PRIVATE-ORIGIN-EXTRA' } })
  const outcome = makeOutcome()
  const snapI = JSON.stringify(intent); const snapO = JSON.stringify(outcome)
  const r = await w.fb.handleFailure({ intent, outcome })
  assert.equal(r.degraded, true); assert.equal(r.state, 'sent'); assert.equal(r.id, 'req-group-1')
  assert.equal(r.originSent, true); assert.equal(r.ownerNotified, true)
  assert.equal(typeof r.text, 'string')
  assert.equal(JSON.stringify(intent), snapI); assert.equal(JSON.stringify(outcome), snapO)

  // 原会话直连（direct:true，不走网关审批）
  assert.equal(w.routerCalls.length, 1)
  const rc = w.routerCalls[0]
  assert.equal(rc.env, intent.origin)
  assert.equal(rc.text, r.text)
  assert.equal(rc.opts.direct, true)
  assert.equal(rc.opts.purpose, 'fallback')
  assert.ok(rc.text.includes('B站')); assert.ok(rc.text.includes('评论'))
  assert.ok(rc.text.includes(URL_BILI), '话术应附原链接')
  assert.ok(/本来想写/.test(rc.text))
  assert.ok(rc.text.includes('被平台的验证或风控拦住了'))
  assert.ok(rc.text.includes('这个视频真好看'))
  assert.ok(rc.text.length <= 600)

  // 主人通知：固定格式、脱敏、带状态/链接/内容预览
  assert.equal(w.notifyCalls.length, 1)
  const nc = w.notifyCalls[0]
  assert.equal(nc.kind, 'fallback')
  assert.equal(nc.dedupeKey, 'fallback:req-group-1')
  assert.ok(nc.text.startsWith('【鱼游记】被平台的验证拦住了，这次没做成，没有重试。'))
  assert.ok(nc.text.includes('平台：B站　动作：评论　原因：被平台的验证或风控拦住了'))
  assert.ok(nc.text.includes('状态：sent 已在原会话说明'))
  assert.ok(nc.text.includes(`原链接：${URL_BILI}`))
  assert.ok(nc.text.includes('本来想写：'))
  assert.ok(nc.text.includes('这个视频真好看'))
  assert.ok(!nc.text.includes('结果不明时提示'))
  assert.equal(nc.data.id, 'req-group-1'); assert.equal(nc.data.originSent, true)
  assert.equal(nc.data.site, 'bili'); assert.equal(nc.data.action, 'comment'); assert.equal(nc.data.kind, 'blocked'); assert.equal(nc.data.code, 'PLATFORM_VERIFY')
  assert.ok(nc.data.content.length <= 120)

  // 记录：只留白名单字段，不存 origin 的 cookie/headers，不存原文全文
  const items = itemsOf(w.store)
  assert.deepEqual(Object.keys(items), ['req-group-1'])
  const rec = items['req-group-1']
  assert.equal(rec.id, 'req-group-1'); assert.equal(rec.requestId, 'req-group-1')
  assert.equal(rec.state, 'sent'); assert.equal(rec.site, 'bili'); assert.equal(rec.action, 'comment')
  assert.equal(rec.kind, 'blocked'); assert.equal(rec.code, 'PLATFORM_VERIFY')
  assert.equal(rec.link, URL_BILI)
  assert.ok(rec.contentPreview.length <= 120); assert.equal(rec.contentPreview, longText.slice(0, 120)); assert.equal(rec.contentPreview.length, 120)
  assert.equal(rec.text, r.text)
  assert.equal(rec.originSent, true); assert.equal(rec.ownerNotified, true)
  assert.equal(rec.originReceipt, 'r_1'); assert.equal(rec.ownerReceipt, 'own_1')
  assert.equal(rec.at, w.clock.now()); assert.equal(rec.templateIndex, 3)
  assert.deepEqual(rec.origin, { platform: 'qq', kind: 'group', chatId: '777001', botId: 'bot1' })
  assert.equal('content' in rec, false)
  assert.equal('ownerVia' in rec, false)
  const dump = JSON.stringify(rec)
  assert.ok(!dump.includes('SECRET123')); assert.ok(!dump.includes('PRIVATE-ORIGIN-EXTRA'))
  assert.ok(!dump.includes('cookie')); assert.ok(!dump.includes('SESSDATA'))
  assert.equal(dump.includes('这个视频真好看！'.repeat(30)), false, '不应存 320 字原文全文')

  // 审计与总线：脱敏、不带原文/链接/cookie
  assert.equal(w.auditRecords.length, 1)
  const au = w.auditRecords[0]
  assert.equal(au.event, 'fallback'); assert.equal(au.state, 'sent'); assert.equal(au.id, 'req-group-1')
  assert.equal(au.kind, 'blocked'); assert.equal(au.code, 'PLATFORM_VERIFY'); assert.equal(au.originSent, true); assert.equal(au.ownerNotified, true)
  assert.ok(!JSON.stringify(au).includes('SECRET123')); assert.ok(!JSON.stringify(au).includes('这个视频真好看'))
  assert.equal(w.busEvents.length, 1)
  assert.equal(w.busEvents[0].name, 'fallback.sent')
  assert.equal(w.busEvents[0].payload.state, 'sent'); assert.equal(w.busEvents[0].payload.id, 'req-group-1')
  assert.equal(w.gatewaySpy.calls, 0); assert.equal(w.executorSpy.calls, 0)
})

test('handleFailure：主人自己的 QQ 私聊来源 → 原会话已到主人，不重复私聊；发送失败才私聊通知', async () => {
  const w = makeWorld()
  const ownerOrigin = { platform: 'qq', kind: 'private', chatId: '10001', botId: 'bot1', selfId: '555000', senderId: '10001' }
  const r = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-owner', origin: ownerOrigin }), outcome: makeOutcome() })
  assert.equal(r.state, 'sent'); assert.equal(r.originSent, true); assert.equal(r.ownerNotified, true)
  assert.equal(w.routerCalls.length, 1)
  assert.equal(w.notifyCalls.length, 0, '原会话就是主人私聊，不重复通知')
  const rec = itemsOf(w.store)['req-owner']
  assert.equal(rec.state, 'sent'); assert.equal(rec.ownerNotified, true); assert.equal(rec.ownerVia, 'origin'); assert.equal(rec.ownerReceipt, undefined)
  assert.equal(w.auditRecords[0].ownerNotified, true); assert.equal(w.busEvents[0].name, 'fallback.sent')

  // 主人私聊原会话发送失败 → 才走私聊通知，state=owner-only
  w.setRouterMode('fail')
  const r2 = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-owner-2', origin: ownerOrigin }), outcome: makeOutcome() })
  assert.equal(r2.state, 'owner-only'); assert.equal(r2.originSent, false); assert.equal(r2.ownerNotified, true)
  assert.equal(w.routerCalls.length, 2); assert.equal(w.notifyCalls.length, 1)
  assert.ok(w.notifyCalls[0].text.includes('状态：owner-only 只能私聊通知你'))
  const rec2 = itemsOf(w.store)['req-owner-2']
  assert.equal(rec2.state, 'owner-only'); assert.equal(rec2.ownerVia, undefined); assert.equal(rec2.ownerNotified, true)
  assert.equal(w.busEvents[1].name, 'fallback.owner-only')
})

test('handleFailure：非 QQ 来源（平台私信/自动任务）→ 不向原平台回话，只私聊主人', async () => {
  const w = makeWorld()
  const origin = { platform: 'douyin', kind: 'dm', chatId: 'dy-chat-9', senderId: 'dy-user' }
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-dy-dm', action: 'dmReply', target: { site: 'douyin', url: URL_DY }, origin, payload: { text: '谢谢你的分享～' } }),
    outcome: makeOutcome({ action: 'dmReply', status: 'blocked', reason: { code: 'PLATFORM_RESTRICTED' } }),
  })
  assert.equal(r.degraded, true); assert.equal(r.state, 'owner-only')
  assert.equal(r.originSent, false); assert.equal(r.ownerNotified, true)
  assert.equal(w.routerCalls.length, 0, '非 QQ 来源绝不向平台回话')
  assert.equal(w.notifyCalls.length, 1)
  const nc = w.notifyCalls[0]
  // 平台私信来源：首句明确「平台私信那边没能回原会话」
  assert.ok(nc.text.startsWith('【鱼游记】平台私信那边没能回原会话，只能私聊告诉你，没有重试。'), nc.text.split('\n')[0])
  assert.ok(nc.text.includes('平台：抖音　动作：回复私信'))
  assert.ok(nc.text.includes('原因：被平台的验证或风控拦住了'))
  assert.ok(nc.text.includes('状态：owner-only 只能私聊通知你'))
  assert.ok(nc.text.includes(`原链接：${URL_DY}`)); assert.ok(nc.text.includes('本来想写：谢谢你的分享～'))
  const rec = itemsOf(w.store)['req-dy-dm']
  assert.equal(rec.state, 'owner-only'); assert.equal(rec.originSent, false); assert.equal(rec.ownerNotified, true)
  // fix8 N-2：平台私信来源的会话标识只留 hash12，明文不出现在落盘记录。
  assert.equal(rec.originReason, 'not-qq-origin'); assert.equal(rec.origin.platform, 'douyin'); assert.equal(rec.origin.chatId, hash12('dy-chat-9'))
  assert.equal(JSON.stringify(rec.origin).includes('dy-chat-9'), false)
  assert.equal(w.auditRecords[0].event, 'fallback'); assert.equal(w.auditRecords[0].state, 'owner-only')
  assert.equal(w.busEvents[0].name, 'fallback.owner-only')
  assert.equal(w.gatewaySpy.calls, 0); assert.equal(w.executorSpy.calls, 0)

  // origin 缺失（自动任务）同样只通知主人
  const r2 = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-auto', origin: undefined }), outcome: makeOutcome({ status: 'not_configured', reason: { code: 'NOT_CONFIGURED' } }) })
  assert.equal(r2.state, 'owner-only'); assert.equal(r2.originSent, false); assert.equal(w.routerCalls.length, 0)
  assert.equal(w.notifyCalls.length, 2)
  assert.ok(w.notifyCalls[1].text.includes('平台：B站　动作：评论　原因：平台暂时没有这个入口'))
  assert.equal(itemsOf(w.store)['req-auto'].kind, 'unsupported')
  // unknown 的主人文案带结果不明提示
  const r3 = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-unk', origin: undefined }), outcome: makeOutcome({ status: 'failed', reason: { code: 'PLATFORM_TIMEOUT' } }) })
  assert.equal(r3.state, 'owner-only')
  assert.equal(itemsOf(w.store)['req-unk'].kind, 'unknown')
  assert.ok(w.notifyCalls[2].text.includes('结果不明时提示：这次没收到平台回执，请先到站内看看有没有成功，别重复点。'))
  assert.ok(r3.text.includes('别重复点'))
})

test('handleFailure：原会话失败但主人通知成功 → owner-only；两者失败 → undelivered，且自身不抛', async () => {
  // router 返回 ok:false，notify 成功
  let w = makeWorld()
  w.setRouterMode('fail')
  let r = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-rfail' }), outcome: makeOutcome() })
  assert.equal(r.degraded, true); assert.equal(r.state, 'owner-only'); assert.equal(r.originSent, false); assert.equal(r.ownerNotified, true)
  assert.equal(w.routerCalls.length, 1); assert.equal(w.notifyCalls.length, 1)
  assert.equal(w.notifyCalls[0].data.originSent, false)
  assert.ok(w.notifyCalls[0].text.includes('状态：owner-only 只能私聊通知你'))
  let rec = itemsOf(w.store)['req-rfail']
  assert.equal(rec.state, 'owner-only'); assert.equal(rec.originSent, false); assert.equal(rec.ownerNotified, true); assert.equal(rec.originReason, 'NO_TRANSPORT')
  assert.equal(w.auditRecords[0].event, 'fallback'); assert.equal(w.auditRecords[0].state, 'owner-only')
  assert.equal(w.busEvents[0].name, 'fallback.owner-only')

  // router 抛错（带密钥的异常消息不外泄），notify 也抛错 → undelivered，不冒泡
  w = makeWorld()
  w.setRouterMode('throw'); w.setNotifyMode('throw')
  r = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-bothfail' }), outcome: makeOutcome() })
  assert.equal(r.degraded, true); assert.equal(r.state, 'undelivered'); assert.equal(r.originSent, false); assert.equal(r.ownerNotified, false)
  assert.equal(w.routerCalls.length, 1); assert.equal(w.notifyCalls.length, 1, '只尝试一次，不重试')
  rec = itemsOf(w.store)['req-bothfail']
  assert.equal(rec.state, 'undelivered'); assert.equal(rec.originSent, false); assert.equal(rec.ownerNotified, false)
  assert.equal(rec.originReason, 'send-failed'); assert.equal(rec.ownerNotifyReason, 'notify-failed')
  assert.ok(!JSON.stringify(rec).includes('SECRET123'))
  // 未送达记录里留「记录为未送达」文案（首句说清原会话和私聊都没送达、没有重试）
  assert.ok(rec.ownerText.startsWith('【鱼游记】记录为未送达：原会话和私聊都没送达，没有重试。'), rec.ownerText)
  assert.equal(w.auditRecords[0].event, 'fallback.undelivered'); assert.equal(w.auditRecords[0].state, 'undelivered')
  assert.equal(w.auditRecords[0].originSent, false); assert.equal(w.auditRecords[0].ownerNotified, false)
  assert.equal(w.busEvents[0].name, 'fallback.undelivered')

  // router 抛错 + notify 返回 notified:false → undelivered
  w = makeWorld()
  w.setRouterMode('throw'); w.setNotifyMode('fail')
  r = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-notifyfail' }), outcome: makeOutcome() })
  assert.equal(r.state, 'undelivered'); assert.equal(r.ownerNotified, false)
  rec = itemsOf(w.store)['req-notifyfail']
  assert.equal(rec.state, 'undelivered'); assert.equal(rec.ownerNotifyReason, 'NO_TRANSPORT')
})

test('幂等：同 requestId 重复 → deduped 不重发；idempotencyKey 亦可作键；并发同键只发一次', async () => {
  const w = makeWorld()
  const intent = makeIntent({ requestId: 'req-idem' })
  const r1 = await w.fb.handleFailure({ intent, outcome: makeOutcome() })
  assert.equal(r1.state, 'sent')
  assert.equal(w.routerCalls.length, 1); assert.equal(w.notifyCalls.length, 1)
  const recBefore = JSON.stringify(itemsOf(w.store)['req-idem'])
  const r2 = await w.fb.handleFailure({ intent, outcome: makeOutcome() })
  assert.equal(r2.degraded, true); assert.equal(r2.state, 'deduped'); assert.equal(r2.id, 'req-idem')
  assert.equal(r2.originSent, true); assert.equal(r2.ownerNotified, true); assert.equal(r2.text, r1.text)
  assert.equal(w.routerCalls.length, 1); assert.equal(w.notifyCalls.length, 1, 'deduped 不重发不重通知')
  assert.equal(JSON.stringify(itemsOf(w.store)['req-idem']), recBefore)
  assert.equal(w.auditRecords.length, 1); assert.equal(w.busEvents.length, 1)

  // 仅 idempotencyKey
  const keyIntent = makeIntent({ requestId: undefined, idempotencyKey: 'idem-key-2' })
  const k1 = await w.fb.handleFailure({ intent: keyIntent, outcome: makeOutcome() })
  assert.equal(k1.state, 'sent'); assert.equal(k1.id, 'idem-key-2')
  assert.equal(itemsOf(w.store)['idem-key-2'].requestId, 'idem-key-2')
  const k2 = await w.fb.handleFailure({ intent: keyIntent, outcome: makeOutcome() })
  assert.equal(k2.state, 'deduped'); assert.equal(w.routerCalls.length, 2); assert.equal(w.notifyCalls.length, 2)

  // 并发同键：三次同时调用，只发一次，结果一致
  const cw = makeWorld()
  const cIntent = makeIntent({ requestId: 'req-conc' })
  const rs = await Promise.all([0, 1, 2].map(() => cw.fb.handleFailure({ intent: cIntent, outcome: makeOutcome() })))
  assert.equal(cw.routerCalls.length, 1, '并发同键只发一次原会话')
  assert.equal(cw.notifyCalls.length, 1, '并发同键只通知一次主人')
  assert.ok(rs.every((x) => x.degraded === true && x.state === 'sent' && x.id === 'req-conc'))
  assert.ok(rs.every((x) => x.text === rs[0].text))
  assert.equal(cw.auditRecords.length, 1); assert.equal(cw.busEvents.length, 1)
  assert.equal(itemsOf(cw.store)['req-conc'].state, 'sent')
  // 并发之后再调用 → 终态 deduped
  const after = await cw.fb.handleFailure({ intent: cIntent, outcome: makeOutcome() })
  assert.equal(after.state, 'deduped'); assert.equal(cw.routerCalls.length, 1); assert.equal(cw.notifyCalls.length, 1)
})

test('sending 占位恢复：上次崩溃留下 sending → 不重发不通知，转 undelivered 并记审计/总线', async () => {
  const w = makeWorld()
  const t0 = w.clock.now()
  await w.store.transact((db) => {
    db.fallbacks = { items: { 'req-crash': { id: 'req-crash', requestId: 'req-crash', state: 'sending', at: t0 - 5000, site: 'bili', action: 'comment', kind: 'blocked', code: 'PLATFORM_VERIFY' } } }
  })
  const r = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-crash' }), outcome: makeOutcome() })
  assert.equal(r.degraded, true); assert.equal(r.state, 'undelivered'); assert.equal(r.id, 'req-crash')
  assert.equal(r.originSent, false); assert.equal(r.ownerNotified, false); assert.equal(r.text, '')
  assert.equal(w.routerCalls.length, 0); assert.equal(w.notifyCalls.length, 0)
  const rec = itemsOf(w.store)['req-crash']
  assert.equal(rec.state, 'undelivered'); assert.equal(rec.recovered, true); assert.equal(rec.originSent, false); assert.equal(rec.ownerNotified, false)
  assert.equal(rec.at, t0 - 5000, '保留占位时间')
  assert.equal(w.auditRecords.length, 1); assert.equal(w.auditRecords[0].event, 'fallback.undelivered'); assert.equal(w.auditRecords[0].state, 'undelivered')
  assert.deepEqual(w.busEvents.map((e) => e.name), ['fallback.undelivered'])
  // 再调用 → 已是终态 undelivered，按 deduped 返回，不再审计/发总线
  const r2 = await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-crash' }), outcome: makeOutcome() })
  assert.equal(r2.state, 'deduped'); assert.equal(r2.originSent, false); assert.equal(r2.ownerNotified, false)
  assert.equal(w.routerCalls.length, 0); assert.equal(w.auditRecords.length, 1); assert.equal(w.busEvents.length, 1)
})

test('不调用 gateway/executor、不重试；入参不被修改；缺 store 时不抛', async () => {
  const w = makeWorld()
  w.setRouterMode('fail')
  const intent = makeIntent({ requestId: 'req-spy' })
  const outcome = makeOutcome()
  const snapI = JSON.stringify(intent); const snapO = JSON.stringify(outcome)
  const r = await w.fb.handleFailure({ intent, outcome })
  assert.equal(r.state, 'owner-only')
  assert.equal(w.gatewaySpy.calls, 0, '绝不调用 gateway.execute')
  assert.equal(w.executorSpy.calls, 0, '绝不调用任何 executor')
  assert.equal(w.routerCalls.length, 1, '失败后不重试')
  assert.equal(w.notifyCalls.length, 1, '失败后不重试')
  assert.equal(JSON.stringify(intent), snapI); assert.equal(JSON.stringify(outcome), snapO)

  // 没有 store：不抛，返回 not-eligible；也不发言
  const bare = createFallback({ random: () => 0 })
  const out = await bare.handleFailure({ intent: makeIntent(), outcome: makeOutcome() })
  assert.equal(out.degraded, false); assert.equal(out.state, 'not-eligible'); assert.equal(out.reason, 'store-unavailable')
  assert.deepEqual(await bare.list(), [])
  const rep = await bare.capabilityReport()
  assert.equal(rep.length, 20)
})

test('list：旧→新、since/site/action 过滤、limit 取最近 N 条、空库与副本', async () => {
  const w = makeWorld()
  assert.deepEqual(await w.fb.list(), [])
  const tA = w.clock.now()
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-a' }), outcome: makeOutcome() })
  w.clock.advance(1000)
  const tB = w.clock.now()
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-b', action: 'like', target: { site: 'douyin', url: URL_DY } }), outcome: makeOutcome({ action: 'like', reason: { code: 'PLATFORM_RESTRICTED' } }) })
  w.clock.advance(1000)
  const tC = w.clock.now()
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-c', action: 'like' }), outcome: makeOutcome({ action: 'like', reason: { code: 'PLATFORM_VERIFY' } }) })
  const ids = async (f) => (await w.fb.list(f)).map((x) => x.id)
  assert.deepEqual(await ids(), ['req-a', 'req-b', 'req-c'])
  assert.deepEqual(await ids({ site: 'bili' }), ['req-a', 'req-c'])
  assert.deepEqual(await ids({ site: 'douyin' }), ['req-b'])
  assert.deepEqual(await ids({ action: 'like' }), ['req-b', 'req-c'])
  assert.deepEqual(await ids({ action: 'comment' }), ['req-a'])
  assert.deepEqual(await ids({ site: 'bili', action: 'like' }), ['req-c'])
  assert.deepEqual(await ids({ since: tB }), ['req-b', 'req-c'])
  assert.deepEqual(await ids({ since: tC + 1 }), [])
  assert.deepEqual(await ids({ limit: 2 }), ['req-b', 'req-c'])
  assert.deepEqual(await ids({ limit: 1 }), ['req-c'])
  assert.deepEqual(await ids({ limit: 0 }), [])
  assert.deepEqual(await ids({ site: 'douyin', action: 'comment' }), [])
  // 返回副本：改返回值不影响 store 与下一次查询
  const copy = await w.fb.list({ limit: 1 })
  copy[0].state = 'HACKED'; copy[0].origin.platform = 'HACKED'
  assert.equal((await w.fb.list({ limit: 1 }))[0].state, 'sent')
  assert.equal((await w.fb.list({ limit: 1 }))[0].origin.platform, 'qq')
  // 无参数/坏参数不抛
  assert.equal((await w.fb.list(null)).length, 3)
  void tA
})

test('capabilityReport：20 项、两种 caps 形状、label/reason、lastFailure、抛错兜底', async () => {
  const w = makeWorld()
  // 默认（无 caps）：全 false
  let rep = await w.fb.capabilityReport()
  assert.equal(rep.length, 20)
  assert.deepEqual([...new Set(rep.map((x) => x.site))].sort(), ['bili', 'douyin'])
  assert.equal(rep.filter((x) => x.site === 'bili').length, 10)
  assert.equal(rep.filter((x) => x.site === 'douyin').length, 10)
  assert.deepEqual(rep.filter((x) => x.site === 'bili').map((x) => x.action), [...PLATFORM_WRITE_ACTIONS])
  assert.ok(rep.every((x) => x.action !== 'share'))
  assert.ok(rep.every((x) => x.supported === false && x.label === '未通过/平台不支持'))
  assert.ok(rep.every((x) => typeof x.reason === 'string' && x.reason.length > 0))
  assert.ok(rep.every((x) => x.lastFailure === undefined))

  // 两种 caps 形状：boolean 与 {supported, reason}
  w.setCaps({
    bili: {
      like: { supported: true },
      favorite: { supported: false, reason: '主人还没打开这个写开关。' },
      comment: true,
      coin: { supported: true, reason: '' },
    },
    douyin: { like: { supported: true }, comment: { supported: false, reason: '抖音暂无可用执行器' } },
  })
  rep = await w.fb.capabilityReport()
  const row = (site, action) => rep.find((x) => x.site === site && x.action === action)
  assert.equal(row('bili', 'like').supported, true); assert.equal(row('bili', 'like').label, '可用')
  assert.equal(row('bili', 'comment').supported, true); assert.equal(row('bili', 'comment').label, '可用')
  assert.equal(row('bili', 'favorite').supported, false); assert.equal(row('bili', 'favorite').label, '未通过/平台不支持')
  assert.equal(row('bili', 'favorite').reason, '主人还没打开这个写开关。')
  assert.equal(row('douyin', 'like').supported, true)
  assert.equal(row('douyin', 'comment').supported, false); assert.equal(row('douyin', 'comment').reason, '抖音暂无可用执行器')
  assert.equal(row('bili', 'follow').supported, false); assert.ok(row('bili', 'follow').reason.length > 0)
  assert.equal(row('douyin', 'favorite').supported, false)

  // lastFailure：取该 site+action 最近一条记录
  const t1 = w.clock.now()
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-lf-1' }), outcome: makeOutcome({ status: 'blocked', reason: { code: 'PLATFORM_VERIFY' } }) })
  w.clock.advance(5000)
  const t2 = w.clock.now()
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-lf-2' }), outcome: makeOutcome({ status: 'failed', reason: { code: 'PLATFORM_TIMEOUT' } }) })
  w.clock.advance(5000)
  await w.fb.handleFailure({ intent: makeIntent({ requestId: 'req-lf-3', action: 'like' }), outcome: makeOutcome({ action: 'like', reason: { code: 'PLATFORM_REFUSED' } }) })
  // 此时写开关仍未打开：caps 显示未通过
  w.setCaps({ bili: { comment: { supported: false, reason: '主人还没打开这个写开关。' }, like: { supported: true } }, douyin: {} })
  rep = await w.fb.capabilityReport()
  assert.deepEqual(row('bili', 'comment').lastFailure, { at: t2, kind: 'unknown', code: 'PLATFORM_TIMEOUT' })
  assert.deepEqual(row('bili', 'like').lastFailure, { at: w.clock.now(), kind: 'failed', code: 'PLATFORM_REFUSED' })
  assert.equal(row('douyin', 'comment').lastFailure, undefined)
  assert.equal(row('bili', 'comment').supported, false, '真实 caps 仍为 false 时显示未通过')
  assert.ok(t1 < t2)

  // 仅占位 sending 的记录不算 lastFailure
  const sw = makeWorld()
  await sw.store.transact((db) => { db.fallbacks = { items: { x: { id: 'x', state: 'sending', at: 1, site: 'bili', action: 'comment', kind: 'blocked', code: 'PLATFORM_VERIFY' } } } })
  const srep = await sw.fb.capabilityReport()
  assert.equal(srep.find((x) => x.site === 'bili' && x.action === 'comment').lastFailure, undefined)

  // capabilities 抛错 → 全部 false，不抛
  const ew = makeWorld({ capsFn: async () => { throw new Error('caps boom') } })
  rep = await ew.fb.capabilityReport()
  assert.equal(rep.length, 20)
  assert.ok(rep.every((x) => x.supported === false && x.label === '未通过/平台不支持'))
  // capabilities 返回非对象/缺项 → false
  const nw = makeWorld({ capsFn: async () => null })
  assert.equal((await nw.fb.capabilityReport()).every((x) => x.supported === false), true)
})

test('schema 默认：fallback 模块唯一声明 fallbackEnabled=true 与多条默认模板；responder 转出同源', async () => {
  assert.equal(fallbackConfigModule, 'fallback')
  const defs = fallbackSchema(createFakeSchema())
  assert.deepEqual(Object.keys(defs).sort(), ['fallbackEnabled', 'fallbackTemplates'])
  assert.equal(defs.fallbackEnabled.meta.default, true)
  assert.ok(Array.isArray(defs.fallbackTemplates.meta.default))
  assert.equal(defs.fallbackTemplates.meta.default.length, DEFAULT_TEMPLATES.length)
  assert.ok(defs.fallbackTemplates.meta.default.length >= 4)
  assert.ok(defs.fallbackTemplates.meta.default.every((t) => typeof t === 'string' && t.length > 0))
  for (const holder of ['{site}', '{action}', '{link}', '{content}']) {
    assert.ok(defs.fallbackTemplates.meta.default.every((t) => t.includes(holder)), holder)
  }
  assert.ok(defs.fallbackTemplates.meta.default.some((t) => t.includes('{reason}')))
  const { DEFAULT_FALLBACK_TEMPLATES } = await import('../lib/responder/defaults.mjs')
  assert.equal(DEFAULT_FALLBACK_TEMPLATES.length, defs.fallbackTemplates.meta.default.length)
  assert.deepEqual([...DEFAULT_FALLBACK_TEMPLATES], defs.fallbackTemplates.meta.default)
  // 配置聚合：真实 config 模块默认值里能看到 fallback 的默认模板与开关
  const { buildConfig, configOwners } = await import('../lib/config/index.mjs')
  const built = buildConfig(createFakeSchema())
  assert.equal(built.defaults.fallbackEnabled, true)
  assert.equal(built.defaults.fallbackTemplates.length, DEFAULT_TEMPLATES.length)
  const owners = configOwners(createFakeSchema())
  assert.equal(owners.fallbackEnabled, 'fallback')
  assert.equal(owners.fallbackTemplates, 'fallback')
})

test('接线（真实 createApp + 网关 + 工具 transport）：平台验证失败 → gateway 结果附 fallback，只私聊主人、不向平台私信回话', async () => {
  const { makeRuntime } = await import('./fixtures/tools/harness.mjs')
  const { runtime, host, clock, registered } = await makeRuntime({ write: true, dmAutoReply: true, douyinComment: false })
  try {
    const delivered = []
    host.bots.get = () => ({
      id: 'bot1', platform: 'qq',
      async sendMessage(chatId, text) { delivered.push({ chatId, text }); return { id: 'msg_' + delivered.length } },
    })
    host.bots.list = () => []
    let execCalls = 0
    runtime.gateway.registerExecutor('bili:dmReply', {
      async execute() { execCalls++; return { ok: false, definitelyNotSent: true, code: 'PLATFORM_VERIFY', message: '需要完成滑块验证' } },
    }, { replace: true })
    const intent = {
      actor: { userId: '10001', authority: 5 },
      action: 'dmReply',
      target: { site: 'bili', platform: 'bili', kind: 'dm', chatId: '123456789' },
      payload: { text: '你好呀，这是回复你的私信～' },
      origin: { platform: 'bili', kind: 'dm', chatId: '123456789', senderId: '123456789', messageId: 'msg-in-fb-1', at: clock.now() },
      idempotencyKey: 'req-int-dm-1',
    }
    const result = await runtime.gateway.execute(intent)
    assert.equal(execCalls, 1)
    assert.equal(result.status, 'failed')
    assert.equal(result.reason.code, 'PLATFORM_VERIFY')
    assert.ok(result.fallback && typeof result.fallback === 'object', 'gateway 结果应附 fallback')
    assert.equal(result.fallback.degraded, true)
    assert.equal(result.fallback.state, 'owner-only')
    assert.equal(result.fallback.id, 'req-int-dm-1')
    assert.equal(result.fallback.originSent, false)
    assert.equal(result.fallback.ownerNotified, true)
    // 非 QQ 来源：不向平台私信回话；只私聊主人（经 tools.register 的 transport → host bot）
    assert.equal(delivered.length, 1)
    assert.equal(delivered[0].chatId, '10001')
    assert.ok(delivered[0].text.startsWith('【鱼游记】平台私信那边没能回原会话，只能私聊告诉你，没有重试。'), delivered[0].text.split('\n')[0])
    assert.ok(/平台：B站\s+动作：回复私信/.test(delivered[0].text))
    assert.ok(delivered[0].text.includes('原因：需要完成滑块验证'))
    assert.ok(delivered[0].text.includes('状态：owner-only 只能私聊通知你'))
    assert.ok(delivered[0].text.includes('本来想写：你好呀，这是回复你的私信～'))
    assert.ok(!delivered[0].text.includes('原链接：'), '没有链接时不附原链接行')
    const rec = runtime.store.snapshot().fallbacks.items['req-int-dm-1']
    assert.equal(rec.state, 'owner-only')
    assert.equal(rec.kind, 'blocked')
    assert.equal(rec.code, 'PLATFORM_VERIFY')
    assert.equal(rec.origin.platform, 'bili')
    assert.equal(rec.ownerNotified, true)
    assert.equal(rec.ownerReceipt, 'msg_1')
    assert.ok(rec.text.includes('需要完成滑块验证'))
    assert.ok(!/链接：\s*$/m.test(rec.text), '无链接时不应留下空的「链接：」行')
    // 幂等：同幂等键再 execute → 不重跑执行器、不重复通知
    const again = await runtime.gateway.execute({ ...intent })
    assert.equal(execCalls, 1, '同键不重试执行器')
    assert.equal(delivered.length, 1, '重复不重发主人通知')
    assert.ok(again.fallback, '重复结果仍附 fallback（deduped 或原结果）')
    // 能力报表：dmAutoReply 开 + 执行器已注册 → bili dmReply 可用；未开写开关的 → 未通过/平台不支持
    const rep = await runtime.fallback.capabilityReport()
    assert.equal(rep.length, 20)
    const dmRow = rep.find((x) => x.site === 'bili' && x.action === 'dmReply')
    assert.equal(dmRow.supported, true)
    assert.equal(dmRow.label, '可用')
    const dyComment = rep.find((x) => x.site === 'douyin' && x.action === 'comment')
    assert.equal(dyComment.supported, false)
    assert.equal(dyComment.label, '未通过/平台不支持')
    assert.deepEqual(dmRow.lastFailure, { at: clock.now(), kind: 'blocked', code: 'PLATFORM_VERIFY' })
    // list 可见该降级记录（脱敏，无原文全文）
    const list = await runtime.fallback.list({ site: 'bili', action: 'dmReply' })
    assert.equal(list.length, 1)
    assert.equal(list[0].id, 'req-int-dm-1')
    assert.equal('content' in list[0], false)
  } finally {
    try { registered?.dispose?.() } catch { /* 清理定时器 */ }
    try { runtime.dispose?.() } catch { /* 清理 */ }
  }
})

test('接线（真实 createApp + 网关 + 真实 router 直连）：QQ 群来源写失败 → 原群收到可爱话术 + 主人私聊通知', async () => {
  const { makeRuntime } = await import('./fixtures/tools/harness.mjs')
  const { runtime, host, clock, registered } = await makeRuntime({ write: true, dmAutoReply: true })
  try {
    const delivered = []
    host.bots.get = () => ({
      id: 'bot1', platform: 'qq',
      async sendMessage(chatId, text) { delivered.push({ chatId, text }); return { id: 'msg_' + delivered.length } },
    })
    host.bots.list = () => []
    runtime.gateway.registerExecutor('bili:dmReply', {
      async execute() { return { ok: false, definitelyNotSent: true, code: 'PLATFORM_REFUSED', message: '平台这次拒绝了' } },
    }, { replace: true })
    const intent = {
      actor: { userId: '20002', authority: 2 },
      action: 'dmReply',
      target: { site: 'bili', platform: 'bili', kind: 'dm', chatId: '123456789' },
      payload: { text: '回复内容～' },
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', botId: 'bot1', selfId: '555000', senderId: '20002' },
      idempotencyKey: 'req-int-qq-1',
    }
    // H1 新规：dmReply 的开关授权只放行入站私信原会话；QQ 群来源必须先建单、主人逐条批准，再带 approvalId 执行
    const ticket = await runtime.jobs.create({
      actor: intent.actor, origin: intent.origin, action: intent.action, target: intent.target, payload: intent.payload,
      idempotencyKey: intent.idempotencyKey,
    })
    const approved = await runtime.jobs.approve({ owner: true, role: 'owner', userId: '10001', authority: 5 }, ticket.id)
    assert.equal(approved.state, 'approved')
    const r = await runtime.gateway.execute({ ...intent, approvalId: ticket.id })
    assert.equal(r.status, 'failed')
    assert.equal(r.reason.code, 'PLATFORM_REFUSED')
    assert.equal(r.fallback.degraded, true)
    assert.equal(r.fallback.state, 'sent')
    assert.equal(r.fallback.originSent, true)
    assert.equal(r.fallback.ownerNotified, true)
    assert.equal(delivered.length, 2, '一条到原 QQ 群，一条私聊主人')
    const groupMsg = delivered.find((d) => d.chatId === 'g1')
    const ownerMsg = delivered.find((d) => d.chatId === '10001')
    assert.ok(groupMsg, '原群应收到降级话术')
    assert.ok(ownerMsg, '主人应收到私聊通知')
    assert.ok(groupMsg.text.includes('平台这次拒绝了'))
    assert.ok(groupMsg.text.includes('回复私信'))
    assert.ok(groupMsg.text.includes('回复内容～'))
    assert.ok(groupMsg.text.length <= 600)
    assert.ok(ownerMsg.text.includes('状态：sent 已在原会话说明'))
    assert.ok(ownerMsg.text.includes('平台：B站') && ownerMsg.text.includes('动作：回复私信'))
    const rec = runtime.store.snapshot().fallbacks.items['req-int-qq-1']
    assert.equal(rec.state, 'sent')
    assert.equal(rec.kind, 'failed')
    assert.equal(rec.code, 'PLATFORM_REFUSED')
    assert.equal(rec.ownerVia, undefined, '群来源：主人通知走 notify.owner 私聊，不是原会话')
    assert.equal(rec.origin.chatId, 'g1')
    assert.ok(rec.originReceipt, '原会话直连回执应记录')
    assert.ok(rec.ownerReceipt, '主人私聊回执应记录')
    // 再次同幂等键 execute：不重发、不重复通知
    const again = await runtime.gateway.execute({ ...intent, approvalId: ticket.id })
    assert.equal(delivered.length, 2)
    assert.ok(again.fallback && again.fallback.state === 'deduped')
    // 能力报表 lastFailure 反映最近一次失败
    const rep = await runtime.fallback.capabilityReport()
    const row = rep.find((x) => x.site === 'bili' && x.action === 'dmReply')
    assert.deepEqual(row.lastFailure, { at: clock.now(), kind: 'failed', code: 'PLATFORM_REFUSED' })
  } finally {
    try { registered?.dispose?.() } catch { /* 清理定时器 */ }
  }
})

test('敏感信息脱敏：render 话术把 Cookie/cookie/SESSDATA/csrf/令牌键值、authorization/Bearer/msToken/ttwid/sessionid 与长 hex/base64 凭据换成 ***', () => {
  const w = makeWorld({ random: 0 })
  const hex = '0123456789abcdef0123456789abcdef'
  const b64 = 'A0bcde12fGhijklmnopqrstuvwxyz01234567=='
  // 第一段：Cookie 头、cookie=、SESSDATA、csrf/csrf、token、access_key、原链接带 token
  const r1 = w.fb.render({
    kind: 'failed', site: 'bili', action: 'comment',
    link: 'https://www.bilibili.com/video/BV1xx411c7mD?token=url_tok_777&c=1',
    content: '看 Cookie: hdr_leak_1，cookie=ck_leak_2 SESSDATA=sd_leak_3 csrf=cf_leak_4 token=tk_leak_5 access_key=ak_leak_6',
    reasonText: '平台拒绝 cookie=rs_leak_7',
    template: '噗噜，{site}这次没让大肥鱼{action}呀（{reason}）。\n原链接：{link}\n我本来想写：{content}',
    templateIndex: 0,
  })
  const t1 = r1.text
  for (const sec of ['hdr_leak_1', 'ck_leak_2', 'sd_leak_3', 'cf_leak_4', 'tk_leak_5', 'ak_leak_6', 'rs_leak_7', 'url_tok_777']) {
    assert.ok(!t1.includes(sec), '话术不应回显敏感串：' + sec)
  }
  assert.ok(t1.includes('Cookie: ***'))
  assert.ok(t1.includes('cookie=***'))
  assert.ok(t1.includes('SESSDATA=***'))
  assert.ok(t1.includes('csrf=***'))
  assert.ok(t1.includes('token=***'))
  assert.ok(t1.includes('access_key=***'))
  assert.ok(t1.includes('https://www.bilibili.com/video/BV1xx411c7mD?token=***&c=1'), '正常链接主体与参数应保留')
  assert.ok(t1.includes('B站') && t1.includes('评论'))
  assert.equal(r1.templateIndex, 0)
  assert.ok(t1.length <= 600)
  // 第二段：authorization / Bearer / msToken / ttwid / sessionid
  const r2 = w.fb.render({
    kind: 'failed', site: 'bili', action: 'like',
    content: 'authorization=Bearer au_leak_8 msToken=ms_leak_9 ttwid=tt_leak_10 sessionid=si_leak_11',
    reasonText: '平台拒绝了',
    template: '噗噜，{site}这次没让大肥鱼{action}呀（{reason}）。\n我本来想写：{content}',
  })
  const t2 = r2.text
  for (const sec of ['au_leak_8', 'ms_leak_9', 'tt_leak_10', 'si_leak_11']) {
    assert.ok(!t2.includes(sec), '话术不应回显敏感串：' + sec)
  }
  assert.ok(t2.includes('authorization=***'))
  assert.ok(t2.includes('authorization=*** ***'), 'authorization=Bearer 凭据整段脱敏')
  assert.ok(t2.includes('msToken=***'))
  assert.ok(t2.includes('ttwid=***'))
  assert.ok(t2.includes('sessionid=***'))
  // 第三段：Bearer 凭据与长 hex/base64 疑似凭据
  const r3 = w.fb.render({
    kind: 'failed', site: 'bili', action: 'favorite',
    content: 'Bearer br_leak_12 长串 ticket=' + hex + ' 和 sign=' + b64,
    reasonText: '平台拒绝了',
    template: '噗噜，{site}这次没让大肥鱼{action}呀（{reason}）。\n我本来想写：{content}',
  })
  const t3 = r3.text
  for (const sec of ['br_leak_12', hex, b64]) assert.ok(!t3.includes(sec), '话术不应回显敏感串：' + sec)
  assert.ok(t3.includes('Bearer ***'))
  assert.ok(t3.includes('***'))
  // 正常内容（无敏感串）原样保留
  const r4 = w.fb.render({ kind: 'failed', site: 'bili', action: 'like', content: '这个视频真好看', reasonText: '平台拒绝了' })
  assert.ok(r4.text.includes('这个视频真好看'))
  assert.ok(r4.text.includes('B站'))
})

test('M4 主人通知首行按结果分状态：unknown 提示不确定/别重复点，failed/blocked/unsupported 说没做成', async () => {
  const UNKNOWN_FIRST = '【鱼游记】有件事不确定成没成，别重复点，先去站内看看，没有重试。'
  const cases = [
    { status: 'unknown', action: 'comment', reason: { code: 'UNKNOWN_SENT' }, unknown: true, kind: 'unknown', first: UNKNOWN_FIRST },
    { status: 'failed', action: 'comment', reason: { code: 'PLATFORM_REFUSED' }, unknown: false, kind: 'failed', first: '【鱼游记】平台明确拒绝了，这次没做成，没有重试。' },
    { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_VERIFY' }, unknown: false, kind: 'blocked', first: '【鱼游记】被平台的验证拦住了，这次没做成，没有重试。' },
    { status: 'failed', action: 'comment', reason: { code: 'PLATFORM_UNSUPPORTED' }, unknown: false, kind: 'unsupported', first: '【鱼游记】平台暂时没有这个入口，这次没做成，没有重试。' },
    { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_LOGIN' }, unknown: false, kind: 'blocked', first: '【鱼游记】平台需要重新登录才行，这次没做成，没有重试。' },
    { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_RESTRICTED' }, unknown: false, kind: 'blocked', first: '【鱼游记】被平台的风控限制了，这次没做成，没有重试。' },
    { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_RATE_LIMITED' }, unknown: false, kind: 'blocked', first: '【鱼游记】平台限流了，这次没做成，没有重试。' },
    { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_UNAVAILABLE' }, unknown: false, kind: 'blocked', first: '【鱼游记】平台暂时不可用，这次没做成，没有重试。' },
    { status: 'failed', action: 'comment', reason: { code: 'INTERNAL' }, unknown: false, kind: 'failed', first: '【鱼游记】有件事没做成，没有重试。' },
    { status: 'failed', action: 'comment', reason: { code: 'GATEWAY_UNAVAILABLE' }, unknown: true, kind: 'unknown', first: UNKNOWN_FIRST },
  ]
  for (const c of cases) {
    const w = makeWorld()
    const out = await w.fb.handleFailure({
      intent: makeIntent({ requestId: 'req-m4-' + c.reason.code }),
      outcome: { status: c.status, action: c.action, reason: c.reason },
    })
    assert.equal(out.degraded, true, c.reason.code)
    assert.equal(out.state, 'sent', c.reason.code)
    assert.equal(w.notifyCalls.length, 1, c.reason.code)
    const text = w.notifyCalls[0].text
    const firstLine = text.split('\n')[0]
    assert.equal(firstLine, c.first, c.reason.code + ' 首行')
    if (c.unknown) {
      assert.equal(w.notifyCalls[0].data.kind, 'unknown', c.reason.code)
      assert.ok(text.includes('结果不明时提示：这次没收到平台回执，请先到站内看看有没有成功，别重复点。'))
    } else {
      assert.equal(w.notifyCalls[0].data.kind, c.kind, c.reason.code)
      assert.equal(text.includes('有件事不确定成没成'), false, c.reason.code + ' 不应使用 unknown 措辞')
    }
    // 原会话话术不是「已完成」口吻：只说没做成/不确定，且带原链接
    const groupText = w.routerCalls[0].text
    assert.ok(groupText.includes(URL_BILI), c.reason.code)
    if (c.unknown) assert.ok(groupText.includes('别重复点'), c.reason.code)
  }
})

test('M3 中文与平台别名 reason 可归类降级；本地输入错误、非写动作不降级', async () => {
  const fb = createFallback({})
  const cases = [
    ['douyin_no_web_comment', 'unsupported'],
    ['douyin_no_entry', 'unsupported'],
    ['平台没有网页评论入口', 'unsupported'],
    ['暂时没法确认这个目标还能不能操作。', 'unsupported'],
    ['需要完成滑块验证', 'blocked'],
    ['触发风控被拦截', 'blocked'],
    ['操作太频繁被限流', 'blocked'],
    ['登录已过期，请重新登录', 'blocked'],
    ['平台拒绝了这次操作', 'failed'],
    ['请求超时', 'unknown'],
    ['没收到平台回执，不确定有没有发出去', 'unknown'],
  ]
  for (const [reason, kind] of cases) {
    const r = fb.classify({ status: 'failed', action: 'comment', site: 'bili', reason: { code: reason } })
    assert.equal(r.degrade, true, reason)
    assert.equal(r.kind, kind, reason)
  }
  for (const code of ['INVALID_INPUT', 'NOT_IMPLEMENTED', 'REPLY_FAILED']) {
    const r = fb.classify({ status: 'failed', action: 'comment', site: 'bili', reason: { code } })
    assert.equal(r.degrade, false, code + ' 不降级')
  }
  assert.equal(fb.classify({ action: 'share', status: 'failed', site: 'qq', reason: { code: 'PLATFORM_VERIFY' } }).degrade, false, 'share 是动作不是平台写失败')
  assert.equal(fb.classify({ action: 'comment', status: 'done', site: 'bili', reason: { code: 'PLATFORM_VERIFY' } }).degrade, false)

  // 端到端：中文滑块验证 reason 也会走降级并通知主人
  const w = makeWorld()
  const out = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-cn-verify' }),
    outcome: { status: 'failed', action: 'comment', reason: { code: '需要完成滑块验证' } },
  })
  assert.equal(out.degraded, true)
  assert.equal(out.state, 'sent')
  assert.equal(w.routerCalls.length, 1)
  assert.equal(w.notifyCalls.length, 1)
  assert.ok(w.notifyCalls[0].text.startsWith('【鱼游记】被平台的验证拦住了，这次没做成，没有重试。'), w.notifyCalls[0].text.split('\n')[0])
  assert.ok(w.notifyCalls[0].text.includes('没有重试'))
})

test('M5 超长输出优先保住完整链接、本来想写的内容与 unknown 回执提示，只截模板正文并加省略号', () => {
  const fb = createFallback({})
  const link = 'https://www.bilibili.com/video/BV1xx411c7mD?x=' + 'a'.repeat(244)
  assert.equal(link.length, 290)
  const content = '写'.repeat(180)
  const template = '啊'.repeat(300)
  const hint = '（这次没收到回执，主人先看看站内有没有成功，别重复点哦）'
  const r = fb.render({ template, site: 'bili', action: 'comment', kind: 'unknown', link, content, reasonText: '平台没回执' })
  assert.ok(r.text.length <= 600, `总长 ${r.text.length} 应 ≤ 600`)
  assert.ok(r.text.includes(link), '完整原链接必须保留')
  assert.ok(r.text.includes(content), '完整本来想写的内容必须保留')
  assert.ok(r.text.includes(hint), 'unknown 回执提示必须完整保留')
  assert.ok(r.text.includes('…'), '被截断的模板正文带省略号')
  assert.equal(r.text.includes(template), false, '30 字模板不能原样全塞下')

  // 模板自身用占位符且正文超长：仍保住 {link}/{content}/提示，正文截断
  const tpl2 = '开头{link}中间' + '嗯'.repeat(260) + '{content}{reason}'
  const r2 = fb.render({ template: tpl2, site: 'bili', action: 'comment', kind: 'unknown', link, content, reasonText: '平台拒绝了' })
  assert.ok(r2.text.length <= 600, `总长 ${r2.text.length} 应 ≤ 600`)
  assert.ok(r2.text.includes(link))
  assert.ok(r2.text.includes(content))
  assert.ok(r2.text.includes(hint))
  assert.ok(r2.text.includes('…'))
  assert.ok(r2.text.includes('开头'))
  assert.ok(r2.text.includes('平台拒绝了'))
  assert.equal(r2.text.includes('嗯'.repeat(260)), false)
})

test('M5 超长原链接（>300）：原会话话术截断链接并注明「链接太长，完整链接已记下」，主人通知/记录保留完整链接', async () => {
  const w = makeWorld()
  const longUrl = 'https://www.bilibili.com/video/BV1xx411c7mD?x=' + 'a'.repeat(264) // 约 310 字
  assert.ok(longUrl.length > 300 && longUrl.length <= 450, 'url len ' + longUrl.length)
  const content = '写'.repeat(180)
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-long-1', target: { site: 'bili', url: longUrl }, payload: { text: content } }),
    outcome: makeOutcome({ status: 'blocked', reason: { code: 'PLATFORM_VERIFY' } }),
  })
  assert.equal(r.degraded, true); assert.equal(r.state, 'sent')
  const originText = w.routerCalls[0].text
  assert.ok(originText.length <= 600, 'origin ' + originText.length)
  assert.ok(originText.includes('链接太长，完整链接已记下'), originText)
  assert.equal(originText.includes(longUrl), false, '原会话不放超长完整链接')
  assert.ok(originText.includes(longUrl.slice(0, 60)), '截断后保留链接开头')
  const rec = itemsOf(w.store)['req-long-1']
  assert.equal(rec.link, longUrl, '记录保留完整原链接')
  assert.equal((rec.text.match(/链接太长，完整链接已记下/g) || []).length, 1, '提示只出现一次')
  assert.equal(rec.text, r.text)
  const nc = w.notifyCalls[0]
  assert.ok(nc.text.includes('原链接：' + longUrl), '主人通知保留完整链接')
  assert.ok(nc.text.includes('本来想写：'))
  assert.ok(nc.text.includes('状态：sent 已在原会话说明'))
  assert.equal(nc.data.content.length <= 120, true)

  // 原会话就是主人私聊：主人只能看到这一条，放得下的超长链接原样保留（不截断、无「已私聊」提示）
  const ow = makeWorld()
  const ownerOrigin = { platform: 'qq', kind: 'private', chatId: '10001', botId: 'bot1', selfId: '555000', senderId: '10001' }
  const ro = await ow.fb.handleFailure({ intent: makeIntent({ requestId: 'req-long-owner', target: { site: 'bili', url: longUrl }, origin: ownerOrigin }), outcome: makeOutcome() })
  assert.equal(ro.state, 'sent'); assert.equal(ow.notifyCalls.length, 0)
  assert.ok(ow.routerCalls[0].text.includes(longUrl), '主人私聊原会话保留完整超长链接')
  assert.equal(ow.routerCalls[0].text.includes('链接太长'), false)
  assert.equal(itemsOf(ow.store)['req-long-owner'].link, longUrl)

  // render 支持 linkNote：提示追加在 600 字以内
  const fb = createFallback({})
  const rr = fb.render({ site: 'bili', action: 'comment', kind: 'blocked', link: longUrl.slice(0, 299) + '…', linkNote: '链接太长，完整链接已记下', content: '写'.repeat(100), reasonText: '被平台的验证拦住了' })
  assert.ok(rr.text.length <= 600, 'render ' + rr.text.length); assert.ok(rr.text.includes('链接太长，完整链接已记下'))
})

test('N5 链接兜底：target 为空时从 payload.url / payload.video.url 取链接；预览截断后链接另起一行保留', async () => {
  const url = 'https://www.bilibili.com/video/BV1yy411c7mE'
  const content = '标题'.repeat(80) + '\n' + url
  assert.ok(content.length > 120 && content.indexOf(url) > 120)
  const w = makeWorld()
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-n5', action: 'dmSendVideo', target: { site: 'bili' }, payload: { text: content, url, video: { url } } }),
    outcome: makeOutcome({ action: 'dmSendVideo' }),
  })
  assert.equal(r.degraded, true)
  assert.equal(r.state, 'sent')
  assert.ok(w.routerCalls[0].text.includes(url), '原会话话术带链接')
  const rec = itemsOf(w.store)['req-n5']
  assert.equal(rec.link, url, '记录从 payload 兜底取到链接')
  const nc = w.notifyCalls[0]
  assert.ok(nc.text.includes('原链接：' + url), '主人通知带链接')
  // 主人正文里原链接会出现两次：一次是「原链接」专行，一次是预览截断后补的「原链接」行。
  assert.equal((nc.text.match(new RegExp('原链接：' + url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 2, '预览截断后另起一行保留链接')

  // payload.link 是最后一级兜底
  const w2 = makeWorld()
  const r2 = await w2.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-n5-link', action: 'dmReply', target: { site: 'douyin' }, payload: { text: '好', link: URL_DY } }),
    outcome: makeOutcome({ action: 'dmReply', status: 'blocked' }),
  })
  assert.equal(r2.degraded, true)
  assert.equal(itemsOf(w2.store)['req-n5-link'].link, URL_DY)
})

test('自动去重键包含来源会话/目标/类别：无 requestId 时不同私信会话不冲突', async () => {
  const w = makeWorld()
  const out = () => makeOutcome({ action: 'dmReply', status: 'blocked', reason: { code: 'PLATFORM_RESTRICTED' } })
  const mk = (origin) => ({ action: 'dmReply', target: { site: 'douyin', url: URL_DY }, payload: { text: '谢谢你的分享～' }, origin })
  const o1 = { platform: 'douyin', kind: 'dm', chatId: 'dy-a', senderId: 'dy-a' }
  const o2 = { platform: 'douyin', kind: 'dm', chatId: 'dy-b', senderId: 'dy-b' }
  const r1 = await w.fb.handleFailure({ intent: mk(o1), outcome: out() })
  const r2 = await w.fb.handleFailure({ intent: mk(o2), outcome: out() })
  assert.equal(r1.degraded, true); assert.equal(r2.degraded, true)
  assert.ok(String(r1.id).startsWith('auto:')); assert.ok(String(r2.id).startsWith('auto:'))
  assert.notEqual(r1.id, r2.id, '不同会话不应撞自动键')
  assert.equal(r2.state, 'owner-only')
  assert.equal(w.notifyCalls.length, 2, '不同会话各自通知一次')
  // 同一会话同内容同原因再调用 → deduped
  const r3 = await w.fb.handleFailure({ intent: mk(o1), outcome: out() })
  assert.equal(r3.state, 'deduped'); assert.equal(r3.id, r1.id); assert.equal(w.notifyCalls.length, 2)
})

test('M4 补充：平台私信来源不自动回原平台、首行说明只私聊 / 未送达；unknown 不论送达状态都先说「不确定、别重复点」并另起送达情况行', async () => {
  const UNKNOWN_FIRST = '【鱼游记】有件事不确定成没成，别重复点，先去站内看看，没有重试。'
  const dyDm = { platform: 'douyin', kind: 'dm', chatId: 'dy-a', senderId: 'dy-a', messageId: 'msg-dm-1', at: 1000 }
  const mkIntent = (origin) => ({ action: 'comment', target: { site: 'douyin', url: URL_DY }, payload: { text: '好可爱的视频' }, origin })

  // (1) 平台私信来源 + blocked → 从不尝试回平台私信；只私聊主人，首行按平台私信措辞
  let w = makeWorld()
  let r = await w.fb.handleFailure({ intent: mkIntent(dyDm), outcome: { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_RESTRICTED' } } })
  assert.equal(r.state, 'owner-only'); assert.equal(r.originSent, false); assert.equal(r.ownerNotified, true)
  assert.equal(w.routerCalls.length, 0, '平台私信来源不尝试自动回话')
  let ownerText = w.notifyCalls[0].text
  assert.equal(ownerText.split('\n')[0], '【鱼游记】平台私信那边没能回原会话，只能私聊告诉你，没有重试。')
  assert.ok(ownerText.includes('风控'))
  assert.equal(ownerText.includes('原会话和私聊都没送达'), false)

  // (2) 平台私信来源 + 私聊也失败 → undelivered，首行改成平台私信版「记录为未送达」
  w = makeWorld(); w.setNotifyMode('fail')
  r = await w.fb.handleFailure({ intent: mkIntent(dyDm), outcome: { status: 'failed', action: 'comment', reason: { code: 'PLATFORM_REFUSED' } } })
  assert.equal(r.state, 'undelivered'); assert.equal(r.originSent, false); assert.equal(r.ownerNotified, false)
  // 通知本身没送达；「记录为未送达」的文本留在记录里（ownerText），不另发第二条
  assert.equal(w.notifyCalls.length, 1, '只尝试私聊一次，不因未送达再发')
  ownerText = Object.values(itemsOf(w.store)).find((x) => x.id === r.id).ownerText
  assert.equal(ownerText.split('\n')[0], '【鱼游记】记录为未送达：平台私信那边没能回原会话，私聊也没送达，没有重试。')
  assert.ok(ownerText.includes('状态：undelivered'))

  // (3) 平台私信来源 + unknown：首行仍是「不确定、别重复点」，另起一行说送达情况（owner-only）
  w = makeWorld()
  r = await w.fb.handleFailure({ intent: mkIntent(dyDm), outcome: { status: 'unknown', action: 'comment', reason: { code: 'UNKNOWN_SENT' } } })
  assert.equal(r.state, 'owner-only')
  assert.equal(Object.values(itemsOf(w.store)).find((x) => x.id === r.id).kind, 'unknown')
  ownerText = w.notifyCalls[0].text
  assert.equal(ownerText.split('\n')[0], UNKNOWN_FIRST)
  assert.ok(ownerText.includes('送达情况：平台私信那边没能回原会话，只能私聊告诉你。'))
  assert.ok(ownerText.includes('结果不明时提示：这次没收到平台回执，请先到站内看看有没有成功，别重复点。'))

  // (4) 平台私信来源 + unknown + 私聊失败：首行仍不确定，送达情况行说两边都没送达
  w = makeWorld(); w.setNotifyMode('fail')
  r = await w.fb.handleFailure({ intent: mkIntent(dyDm), outcome: { status: 'unknown', action: 'comment', reason: { code: 'UNKNOWN_SENT' } } })
  assert.equal(r.state, 'undelivered')
  assert.equal(w.notifyCalls.length, 1, '只尝试私聊一次')
  const unkRec = Object.values(itemsOf(w.store)).find((x) => x.id === r.id)
  assert.equal(unkRec.kind, 'unknown')
  ownerText = unkRec.ownerText
  // unknown 记录：首行仍然先说「不确定、别重复点」，送达情况另起一行说清两边都没送达
  assert.equal(ownerText.split('\n')[0], UNKNOWN_FIRST)
  assert.ok(ownerText.includes('送达情况：平台私信那边没能回原会话，私聊也没送达。'))
  assert.ok(ownerText.includes('状态：undelivered 原会话和私聊都没送达'))

  // (5) QQ 群来源 + unknown 原会话已送达 → 没有送达情况行，也不提平台私信
  w = makeWorld()
  r = await w.fb.handleFailure({ intent: makeIntent(), outcome: { status: 'unknown', action: 'comment', reason: { code: 'UNKNOWN_SENT' } } })
  assert.equal(r.state, 'sent')
  ownerText = w.notifyCalls[0].text
  assert.equal(ownerText.split('\n')[0], UNKNOWN_FIRST)
  assert.equal(ownerText.includes('送达情况：'), false)
  assert.equal(ownerText.includes('平台私信'), false)

  // (6) QQ 群来源 + 两者都失败 + blocked → 普通版 undelivered 首句
  w = makeWorld(); w.setRouterMode('fail'); w.setNotifyMode('fail')
  r = await w.fb.handleFailure({ intent: makeIntent(), outcome: { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_LOGIN' } } })
  assert.equal(r.state, 'undelivered')
  assert.equal(w.notifyCalls.length, 1)
  ownerText = Object.values(itemsOf(w.store)).find((x) => x.id === r.id).ownerText
  assert.equal(ownerText.split('\n')[0], '【鱼游记】记录为未送达：原会话和私聊都没送达，没有重试。')
  assert.equal(ownerText.includes('平台私信'), false)

  // (7) QQ 群来源 + blocked 原会话送达 → 普通 owner-only 首句
  w = makeWorld(); w.setRouterMode('fail')
  r = await w.fb.handleFailure({ intent: makeIntent(), outcome: { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_VERIFY' } } })
  assert.equal(r.state, 'owner-only')
  ownerText = w.notifyCalls[0].text
  assert.equal(ownerText.split('\n')[0], '【鱼游记】原会话没能说明，只能私聊告诉你，没有重试。')
  assert.ok(ownerText.includes('验证'))
})

test('R5/R8：主人私聊来源的超长链接原话术放不下时，补发一条只含链接的私聊，记录/返回带 linkDelivered', async () => {
  const longUrl = 'https://www.bilibili.com/video/BV1zz411c7mF?x=' + 'a'.repeat(760) // 约 780 字
  assert.ok(longUrl.length > 600 && longUrl.length < 8192, 'url len ' + longUrl.length)
  const w = makeWorld()
  const ownerOrigin = { platform: 'qq', kind: 'private', chatId: '10001', botId: 'bot1', selfId: '555000', senderId: '10001' }
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r5-owner', target: { site: 'bili', url: longUrl }, origin: ownerOrigin, payload: { text: '写'.repeat(120) } }),
    outcome: makeOutcome(),
  })
  assert.equal(r.state, 'sent')
  assert.equal(r.ownerNotified, true)
  const rec = itemsOf(w.store)['req-r5-owner']
  assert.equal(rec.ownerVia, 'origin', '原会话就是主人私聊，不再重复发主通知')
  assert.equal(rec.link, longUrl, '记录存完整链接')
  assert.equal(rec.linkDelivered, true, '补发的纯链接私聊确实送达，才能标已送达')
  assert.equal(r.linkDelivered, true)
  // 原会话话术：链接截断 + 只说「已记下」，不虚报「已私聊」
  const originText = w.routerCalls[0].text
  assert.ok(originText.length <= 600, 'origin ' + originText.length)
  assert.ok(originText.includes('链接太长，完整链接已记下'))
  assert.equal(originText.includes(longUrl), false)
  // R8：补发只含完整链接，去重键与主通知区分（同一轮不算重复通知）
  assert.equal(w.notifyCalls.length, 1)
  assert.equal(w.notifyCalls[0].text, longUrl)
  assert.equal(w.notifyCalls[0].dedupeKey, 'fallback:req-r5-owner:link')

  // 补发也失败：不能谎报 linkDelivered
  const w2 = makeWorld()
  w2.setNotifyMode('fail')
  const r2 = await w2.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r5-owner-fail', target: { site: 'bili', url: longUrl }, origin: ownerOrigin }),
    outcome: makeOutcome(),
  })
  const rec2 = itemsOf(w2.store)['req-r5-owner-fail']
  assert.equal(rec2.linkDelivered, false)
  assert.equal(r2.linkDelivered, false)
})

test('R6：2100 字链接不再被旧 2000 上限截断——记录/主人通知保留完整、linkDelivered 为真', async () => {
  const longUrl = 'https://www.bilibili.com/video/BV1ww411c7mG?x=' + 'b'.repeat(2050)
  assert.ok(longUrl.length > 2000 && longUrl.length < 8192, 'url len ' + longUrl.length)
  const w = makeWorld()
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r6-2100', target: { site: 'bili', url: longUrl }, payload: { text: '写'.repeat(120) } }),
    outcome: makeOutcome(),
  })
  assert.equal(r.state, 'sent')
  const rec = itemsOf(w.store)['req-r6-2100']
  assert.equal(rec.link, longUrl, '记录完整 2100 字链接')
  assert.equal(rec.linkTruncated, undefined)
  assert.equal(rec.linkDelivered, true)
  assert.equal(r.linkDelivered, true)
  // 主人私聊话术里也是完整链接（notify 的 800 字拆分/纯链接补发不变）
  assert.ok(w.notifyCalls[0].text.includes('原链接：' + longUrl))
  // 原会话话术先于私聊，不谎报已私聊；只说已记下
  assert.ok(w.routerCalls[0].text.includes('链接太长，完整链接已记下'))
})

test('R6：链接超过 8KB 存储上限 → 记录截断并标 linkTruncated，话术改口「只记下了前一段」，linkDelivered 不谎报', async () => {
  const hugeUrl = 'https://www.bilibili.com/video/BV1vv411c7mH?x=' + 'c'.repeat(9000)
  assert.ok(hugeUrl.length > 8192)
  const w = makeWorld()
  const r = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r6-8k', target: { site: 'bili', url: hugeUrl }, payload: { text: '写'.repeat(120) } }),
    outcome: makeOutcome(),
  })
  assert.equal(r.state, 'sent')
  const rec = itemsOf(w.store)['req-r6-8k']
  assert.equal(Array.from(rec.link).length, 8192, '记录只存前 8192 个码点')
  assert.ok(rec.link.endsWith('…'))
  assert.equal(rec.linkTruncated, true)
  assert.equal(rec.linkDelivered, false, '完整链接没送到，不能标已送达')
  assert.equal(r.linkDelivered, false)
  assert.equal(r.linkTruncated, true)
  assert.ok(w.routerCalls[0].text.includes('链接太长，只记下了前一段'))
  assert.ok(w.notifyCalls[0].text.includes('（链接太长，只记下了前一段）'), '主人通知里如实说只记下前一段')
})

test('R10 pickLink 显式空值判断：前级候选是空白/非链接时继续向后找，不被 || 短路吞掉真实链接', async () => {
  const w = makeWorld()
  await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r10-blank', target: { site: 'bili', url: '   ' }, payload: { text: '好', video: { url: URL_BILI } } }),
    outcome: makeOutcome(),
  })
  assert.equal(itemsOf(w.store)['req-r10-blank'].link, URL_BILI, '空白 target.url 不能短路掉 payload.video.url')

  const w2 = makeWorld()
  await w2.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r10-bad', target: { site: 'bili', url: 'javascript:alert(1)' }, payload: { text: '好', url: URL_DY } }),
    outcome: makeOutcome(),
  })
  assert.equal(itemsOf(w2.store)['req-r10-bad'].link, URL_DY, '非 http(s) 候选继续往后找')
})

test('R11：fallback 链接截断按码点走，299 码点处不把 emoji 代理对切成半个', async () => {
  const lone = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/
  const link = 'https://x.test/' + 'a'.repeat(283) + '😀' + 'b'.repeat(20) // 前 298 个 ASCII，emoji 正好落在 299 码点处
  assert.equal(Array.from(link).length, 319)
  const w = makeWorld()
  await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r11', target: { site: 'bili', url: link }, payload: {} }),
    outcome: makeOutcome(),
  })
  const originText = w.routerCalls[0].text
  assert.equal(lone.test(originText), false, '话术里没有半个 emoji')
  assert.ok(originText.includes('😀'), 'emoji 完整保留')
  assert.ok(originText.includes('链接太长'))
  assert.equal(itemsOf(w.store)['req-r11'].link, link, '记录保留完整链接')
})

test('R2/R16 原文缺失或 fallbackOwnerOnly：原会话零发言、只私聊主人诚实话术、状态 owner-only、同单只通知一次', async () => {
  const FIXED = '【鱼游记】这单的原文找不到了，为了不把打码内容发出去，我没有执行。需要的话重新让我建一单。'
  const outcome = {
    status: 'failed', action: 'comment', site: 'bili',
    reason: { code: 'ORIGINAL_MISSING', message: '这单的原文找不到了，为了不把打码内容发出去，我没有执行。需要的话重新让我建一单。' },
    fallbackKind: 'failed', fallbackOwnerOnly: true,
  }
  const intent = makeIntent({ requestId: 'req-r2-missing', origin: { ...GROUP_ORIGIN }, target: { site: 'bili', url: URL_BILI }, payload: { text: '打码原文' } })
  const w = makeWorld()
  const r = await w.fb.handleFailure({ intent, outcome })
  assert.equal(w.routerCalls.length, 0, '原会话一个字都不发（连可写的群也不发）')
  assert.equal(w.gatewaySpy.calls, 0, '不经网关/执行器')
  assert.equal(r.state, 'owner-only')
  assert.equal(r.originSent, false)
  assert.equal(r.refused, true)
  assert.equal(w.notifyCalls.length, 1)
  assert.equal(w.notifyCalls[0].text, FIXED, '主人文案以诚实原因句为主句')
  assert.equal(w.notifyCalls[0].dedupeKey, 'fallback:req-r2-missing')
  const rec = itemsOf(w.store)['req-r2-missing']
  assert.equal(rec.text, '', '记录里原会话话术为空（确实没发）')
  assert.equal(rec.originSent, false)
  assert.equal(rec.ownerNotified, true)
  assert.equal(rec.state, 'owner-only')
  assert.equal(rec.code, 'ORIGINAL_MISSING')
  assert.equal(rec.ownerText, FIXED)
  assert.equal(rec.refused, true)
  assert.equal(w.busEvents.at(-1).name, 'fallback.owner-only')
  assert.equal(w.auditRecords.at(-1).event, 'fallback')

  // 同一 requestId 再触发：deduped，不重复私聊
  const again = await w.fb.handleFailure({ intent, outcome })
  assert.equal(again.state, 'deduped')
  assert.equal(again.refused, true, '去重返回也如实带 refused')
  assert.equal(w.notifyCalls.length, 1)

  // 只有 fallbackOwnerOnly、原因是普通平台码：同样零发言，但主人文案用原来的平台原因话术
  const w2 = makeWorld()
  const r2 = await w2.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r2-owner-only', origin: { ...GROUP_ORIGIN } }),
    outcome: { status: 'failed', action: 'comment', site: 'bili', reason: { code: 'PLATFORM_VERIFY' }, fallbackKind: 'blocked', fallbackOwnerOnly: true },
  })
  assert.equal(w2.routerCalls.length, 0)
  assert.equal(r2.state, 'owner-only')
  assert.equal(w2.notifyCalls.length, 1)
  assert.ok(w2.notifyCalls[0].text.includes('验证'))
  assert.equal(w2.notifyCalls[0].text.includes('原文找不到'), false)

  // share 不在写动作白名单里：网关显式 fallbackOwnerOnly + ORIGINAL_MISSING 时仍要私聊主人一句
  const w3 = makeWorld()
  const r3 = await w3.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r2-share', action: 'share', origin: { ...GROUP_ORIGIN } }),
    outcome: { status: 'failed', action: 'share', site: 'bili', reason: { code: 'ORIGINAL_MISSING', message: '这单的原文找不到了，为了不把打码内容发出去，我没有执行。需要的话重新让我建一单。' }, fallbackKind: 'failed', fallbackOwnerOnly: true },
  })
  assert.equal(r3.state, 'owner-only')
  assert.equal(w3.routerCalls.length, 0)
  assert.equal(w3.notifyCalls.length, 1)
  assert.equal(w3.notifyCalls[0].text, FIXED)
  assert.equal(itemsOf(w3.store)['req-r2-share'].action, 'share')
  // 没有 ownerOnly 标记时，share 不是写动作 → 照旧不降级、不通知
  const w4 = makeWorld()
  const r4 = await w4.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-r2-share-plain', action: 'share' }),
    outcome: { status: 'failed', action: 'share', site: 'bili', reason: { code: 'PLATFORM_VERIFY' } },
  })
  assert.equal(r4.degraded, false)
  assert.equal(w4.notifyCalls.length, 0)
})

test('F6 同一张单（jobId）换 requestId 重试：只告知一次，记录仍用第一次的 requestId', async () => {
  const w = makeWorld()
  const first = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-f6-a' }),
    outcome: makeOutcome({ status: 'failed', jobId: 'job_f6' }),
  })
  assert.equal(first.state, 'sent')
  const sends = w.routerCalls.length
  const notes = w.notifyCalls.length
  const second = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-f6-b' }),
    outcome: makeOutcome({ status: 'failed', jobId: 'job_f6' }),
  })
  assert.equal(second.state, 'deduped', '同一张单换了 requestId 也不能再发一遍')
  assert.equal(second.id, 'req-f6-a')
  assert.equal(w.routerCalls.length, sends)
  assert.equal(w.notifyCalls.length, notes)
  assert.equal(Object.keys(itemsOf(w.store)).length, 1)
  assert.equal(itemsOf(w.store)['req-f6-a'].jobId, 'job_f6')
  // 不同单（没有 jobId）仍各自告知
  const other = await w.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-f6-c' }),
    outcome: makeOutcome({ status: 'failed' }),
  })
  assert.equal(other.state, 'sent')
})

test('F7 正文别名：text 是空串/纯空白时回落 message、content，不被 ?? 短路吞掉', async () => {
  const w = makeWorld()
  const r = await w.fb.handleFailure({
    intent: makeIntent({ payload: { text: '   ', message: '消息别名正文' } }),
    outcome: makeOutcome({ status: 'blocked' }),
  })
  assert.equal(r.state, 'sent')
  assert.equal(itemsOf(w.store)['req-1'].contentPreview, '消息别名正文')
  assert.ok(w.routerCalls[0].text.includes('消息别名正文'))

  const w2 = makeWorld()
  const r2 = await w2.fb.handleFailure({
    intent: makeIntent({ requestId: 'req-f7-b', payload: { text: '', content: '内容别名正文' } }),
    outcome: makeOutcome({ status: 'blocked' }),
  })
  assert.equal(r2.degraded !== false, true)
  assert.equal(itemsOf(w2.store)['req-f7-b'].contentPreview, '内容别名正文')
})
