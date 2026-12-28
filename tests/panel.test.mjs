/**
 * W14 面板十页（B8）：lib/panel 只读状态 + 受控动作 + 静态面板渲染内核。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EventEmitter } from 'node:events'
import vm from 'node:vm'
import { createPanel, PAGE_DEFS } from '../lib/panel/index.mjs'
import { redactText, maskId, APP_INFO } from '../lib/panel/state.mjs'
import { FishError, ERROR_CODES, notImplemented } from '../lib/core/errors.mjs'
import { loadFixtureState, listFixturePages, PAGE_IDS, PAGE_TITLES, fixtureText } from './panel-fixtures/index.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const ROOT = join(HERE, '..')
const CLIENT = join(ROOT, 'client')
const NOW = 1797667200000

// ───────────────────────── 假运行时（全部纯内存，不读写磁盘）─────────────────────────

function makeFakes() {
  const calls = []
  const clock = { now: () => NOW }
  const state = {
    jobs: [
      { id: 'job-1', state: 'pending', action: 'comment', actor: { role: 'member', userId: '1001' }, target: { site: 'bili', kind: 'video', id: 'BV1TEST0001' }, createdAt: NOW - 60000, expiresAt: NOW + 600000 },
    ],
    shares: [
      { id: 'sh-1', ownerId: 'owner-1', state: 'pending-owner', video: { site: 'bili', title: '待确认视频甲', author: '作者甲', url: 'https://example.test/v/1' }, reason: '合适', createdAt: NOW - 1000, updatedAt: NOW - 1000, deliveries: [] },
      { id: 'sh-2', ownerId: 'owner-1', state: 'approved', video: { site: 'douyin', title: '已确认视频乙', author: '作者乙', url: 'https://example.test/v/2' }, reason: '', createdAt: NOW - 5000, updatedAt: NOW - 4000, deliveries: [] },
    ],
    audit: [
      { at: NOW - 3000, event: 'fallback.sent', action: 'comment', code: '', requestId: 'req-1', actor: { role: 'member', userId: '1001' }, target: { site: 'bili', kind: 'video', id: 'BV1TEST0001' }, message: '已降级说明' },
      { at: NOW - 2000, event: 'notify.blocked', code: 'BLOCKED', requestId: 'req-2', actor: { role: 'owner', userId: 'owner-1' }, target: { site: 'douyin', kind: 'page', id: 'home' }, message: '需要人工验证' },
    ],
    config: {
      owner: 'owner-1', platform: 'qq', instance: 'inst-1', self: 'self-1', groups: ['2001', '2002'],
      accountUid: '12345678', douyinUid: 'dy-9876', write: false, autoBrowse: true, autoShare: true,
      dmAutoReply: false, dmAutoSendVideo: false, fallbackEnabled: true, notifyOwnerOnBlock: true, notifyCooldownHours: 24,
      understandDepth: 'normal', vision: false, visionFrames: 2, shotLibrary: 120,
      windowMorning: '11:15', windowEvening: '16:45', windowGraceMinutes: 45, quietStart: '23:00', quietEnd: '08:00',
      interests: ['猫', '手工'], explorePercent: 20, perRun: 3, subscriptions: ['B站', '抖音'], minViews: 5000, maxAgeDays: 60,
      groupQueryRank: 1, groupSearchRank: 1, groupRequestRank: 1, searchDaily: 3, searchGroupDaily: 10, viewDaily: 5, viewGroupDaily: 20,
      requests: 5, shareDaily: 3, requireOwnerConfirm: true,
      fallbackTemplates: ['模板一：{url}', '模板二'],
    },
    db: {
      diary: [
        { id: 'd-1', site: 'bili', accountId: 'acc-1', title: '日记甲', author: '作者甲', url: 'https://example.test/v/1', summary: '摘要甲', at: NOW - 1000 },
        { id: 'd-2', site: 'douyin', accountId: 'legacy-surf:acc-old', title: '旧日记乙', author: '作者乙', url: 'https://example.test/v/2', summary: '摘要乙', at: NOW - 86400000 * 10 },
      ],
      scores: { 手工: 0.8, 猫: 0.5 },
      interests: { seeds: [], temporary: [], learned: [], meta: {} },
      meta: { appVersion: '0.1.0' },
    },
  }
  const runtime = {
    clock,
    config: state.config,
    store: { snapshot: () => state.db, transact: () => { calls.push(['store.transact']); throw new Error('面板 state() 不应写存储') } },
    audit: {
      query: async (filter) => state.audit.slice(-(Number(filter?.limit) || 200)),
      exportDiagnostics: async () => ({
        generatedAt: NOW, summary: { total: 2, byEvent: { 'fallback.sent': 1, 'notify.blocked': 1 }, byCode: { BLOCKED: 1 }, failures: [{ code: 'BLOCKED', count: 1, reason: '需要人工验证' }], app: { version: '0.1.0' } },
        recent: state.audit.slice().reverse(),
      }),
    },
    jobs: {
      listPending: (reviewer) => { calls.push(['jobs.listPending', reviewer]); return reviewer?.owner === true ? state.jobs.slice() : [] },
      get: async (id) => { const row = state.jobs.find((j) => j.id === id); return row ? { ...row } : null },
      approve: async (reviewer, id) => { calls.push(['jobs.approve', reviewer, id]); const row = state.jobs.find((j) => j.id === id) || state.jobs[0]; row.state = 'approved'; return { ...row, id } },
      reject: async (reviewer, id) => { calls.push(['jobs.reject', reviewer, id]); return { ...state.jobs[0], id, state: 'rejected' } },
    },
    sharecenter: {
      list: async (filter) => { calls.push(['sharecenter.list', filter]); return state.shares.filter((s) => !filter?.state || s.state === filter.state).slice(0, filter?.limit || 50) },
      quota: async (ownerId) => { calls.push(['sharecenter.quota', ownerId]); return { used: 1, limit: 3, remaining: 2, day: '2026-12-19' } },
      decide: async (owner, id, accept) => { calls.push(['sharecenter.decide', owner, id, accept]); return { ok: true, state: accept ? 'approved' : 'rejected' } },
      getConfirm: async (id) => ({ ok: id === 'sh-2', state: id === 'sh-2' ? 'approved' : 'pending-owner', reason: id === 'sh-2' ? '' : 'NEED_APPROVAL' }),
      publish: async (id) => { calls.push(['sharecenter.publish', id]); return { ok: true, state: 'delivered', delivered: [{ target: { kind: 'group' } }], failed: [] } },
    },
    notify: {
      view: async () => ({ paused: { douyin: { state: 'blocked', at: NOW - 5000 } }, last: { douyin: NOW - 5000 }, pending: 1, log: [{ at: NOW - 5000, site: 'douyin', state: 'blocked', event: 'notify.paused', text: '抖音进入风控暂停' }] }),
      pending: async () => [{ site: 'douyin', text: '待送达提醒一' }],
      paused: async (site) => site === 'douyin',
      pause: async (site, reason) => { calls.push(['notify.pause', site, reason]); return { ok: true } },
      resume: async (site) => { calls.push(['notify.resume', site]); return { ok: true } },
    },
    accounts: {
      status: (site) => { calls.push(['accounts.status', site]); return site === 'bili' ? { site: 'bili', state: 'ok', uid: '12345678', nickname: '测试号甲', updatedAt: NOW - 1000 } : { site: 'douyin', state: 'loginRequired', updatedAt: NOW - 2000 } },
      list: async () => [{ site: 'bili', uid: '12345678', nickname: '测试号甲' }],
    },
    gateway: {
      capabilities: () => ({ like: true, favorite: false, comment: false, share: true }),
      // M1：面板批准后应走与 QQ 工具相同的网关执行；用假网关记录调用并推进工单状态
      execute: async (intent) => {
        calls.push(['gateway.execute', intent])
        const row = state.jobs.find((j) => j.id === intent?.approvalId) || state.jobs[0]
        if (row) row.state = 'done'
        return { status: 'done', receipt: { id: 'rcpt-panel-1' } }
      },
    },
    fallback: {
      capabilityReport: async () => [
        { site: 'bili', action: 'like', label: '可用', supported: true },
        { site: 'bili', action: 'comment', label: '未通过/平台不支持', supported: false, reason: 'WRITE_DISABLED' },
        { site: 'douyin', action: 'like', label: '未通过/平台不支持', supported: false, lastFailure: { at: NOW - 1000, kind: 'blocked', code: 'BLOCKED' } },
      ],
      templates: () => ['降级模板甲：{url}', '降级模板乙'],
    },
    schedule: {
      plan: (now) => [
        { windowId: '2026-12-19/morning/bili', windowKey: '2026-12-19/morning', day: '2026-12-19', window: 'morning', site: 'bili', startAt: NOW - 3600000, endAt: NOW - 900000, graceMinutes: 45 },
        { windowId: '2026-12-19/morning/douyin', windowKey: '2026-12-19/morning', day: '2026-12-19', window: 'morning', site: 'douyin', startAt: NOW - 3600000, endAt: NOW - 900000, graceMinutes: 45 },
        { windowId: '2026-12-19/evening/bili', windowKey: '2026-12-19/evening', day: '2026-12-19', window: 'evening', site: 'bili', startAt: NOW + 7200000, endAt: NOW + 9900000, graceMinutes: 45 },
        { windowId: '2026-12-19/evening/douyin', windowKey: '2026-12-19/evening', day: '2026-12-19', window: 'evening', site: 'douyin', startAt: NOW + 7200000, endAt: NOW + 9900000, graceMinutes: 45 },
      ],
      inQuietHours: () => false,
    },
    interests: { scores: async () => ({ 手工: 0.8, 猫: 0.5, 冷知识: 0.25 }) },
    social: {
      query: async (filter) => { calls.push(['social.query', filter]); return [
        { site: 'bili', kind: 'follow', targetId: 'up-1', targetName: '测试 UP 主甲', at: NOW - 50000, receiptId: 'rc-1' },
        { site: 'bili', kind: 'like', targetId: 'BV1TEST0001', targetName: '视频甲', at: NOW - 40000, receiptId: 'rc-2' },
        { site: 'douyin', kind: 'favorite', targetId: 'dy-2', targetName: '视频乙', at: NOW - 30000, receiptId: 'rc-3' },
      ] },
    },
    memory: {
      getSharedSummary: async () => '共享摘要：喜欢猫和手工。',
      experiences: async () => [{ at: NOW - 1000, site: 'bili', title: '视频甲', summary: '学到一点东西', url: 'https://example.test/v/1' }],
    },
    migrate: {
      status: () => ({
        checked: true, found: true, running: false, applied: false, error: null, surfDir: 'E:/old/surf', hint: '',
        report: { exists: true, surfDir: 'E:/old/surf', journal: { accounts: 2, history: 5, pending: 1, deliveries: 1 }, frames: 3, profiles: [{ site: '抖音' }], settings: { keys: ['robot'] } },
      }),
      dryRun: async (opts) => {
        calls.push(['migrate.dryRun', opts])
        return { exists: true, surfDir: 'E:/old/surf', journal: { accounts: 2, history: 5, pending: 1 }, frames: 3, profiles: [{ site: '抖音' }], settings: { keys: ['robot'] } }
      },
      apply: async (opts) => {
        calls.push(['migrate.apply', opts])
        return { applied: true, backup: 'backup-1', report: { counts: { accounts: 2, historyFound: 5, historyImported: 4, framesFound: 3, framesCopied: 3, profilesFound: 1, profilesCopied: 1 } } }
      },
      rollback: async (target) => { calls.push(['migrate.rollback', target]); return { restored: true, target: 'surf', backup: 'backup-1' } },
    },
    identity: { linkedAccounts: async () => [{ platform: 'qq', site: 'bili', userId: '12345678', at: NOW - 90000, state: 'bound' }] },
    frames: { list: async () => [{ id: 'f-1', site: 'bili', title: '视频甲', second: 12, createdAt: NOW - 1000, invalid: false }] },
  }
  return { runtime, state, calls, clock }
}

function makePanel(overrides = {}) {
  const f = makeFakes()
  const rt = { ...f.runtime, ...overrides }
  const panel = createPanel({ runtime: rt })
  return { panel, ...f, runtime: rt }
}

function fakeRes() {
  const out = { status: 0, headers: {}, body: '' }
  return {
    out,
    res: {
      set statusCode(v) { out.status = v },
      get statusCode() { return out.status },
      setHeader(k, v) { out.headers[String(k).toLowerCase()] = v },
      end(b) { out.body = String(b ?? '') },
    },
  }
}

function route(panel, method, path) {
  return panel.routes().find((r) => r.method === method && r.path === path)
}

async function post(panel, path, body, extra = {}) {
  const r = route(panel, 'POST', path)
  assert.ok(r, `缺少路由 POST ${path}`)
  const req = { body: { ...body }, ...extra }
  // H2：受控动作默认带上面板实例令牌；要测缺令牌/错令牌时用 extra.headers 显式覆盖。
  if (!Object.prototype.hasOwnProperty.call(extra, 'headers')) req.headers = { 'x-fish-panel-token': panel.token }
  return r.handler(req, fakeRes())
}

async function postRaw(panel, path, body, extra = {}) {
  const r = route(panel, 'POST', path)
  assert.ok(r, `缺少路由 POST ${path}`)
  const req = { body: typeof body === 'string' ? body : { ...body }, ...extra }
  if (!Object.prototype.hasOwnProperty.call(extra, 'headers')) req.headers = { 'x-fish-panel-token': panel.token }
  const rr = fakeRes()
  const ret = await r.handler(req, rr.res)
  return { ret, out: rr.out }
}

function fakeServer() {
  const log = []
  const disposed = []
  return {
    log,
    disposed,
    server: {
      get: (path, handler, opts) => { log.push(['GET', path, handler, opts]); return () => disposed.push(['GET', path]) },
      post: (path, handler, opts) => { log.push(['POST', path, handler, opts]); return () => disposed.push(['POST', path]) },
    },
  }
}

function loadCore() {
  const code = readFileSync(join(CLIENT, 'core.js'), 'utf8')
  const sandbox = { globalThis: {} }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client/core.js' })
  return sandbox.FishPanelCore
}

// ───────────────────────── 1. state() 结构 ─────────────────────────

test('state() 返回十页键与中文标题，顺序与 D04 一致', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  assert.equal(st.ok, true)
  assert.equal(st.pages.length, 10)
  assert.deepEqual(st.pages.map((p) => p.id), ['overview', 'accounts', 'interests', 'dm', 'understand', 'shares', 'social', 'journal', 'permissions', 'diagnostics'])
  assert.deepEqual(st.pages.map((p) => p.title), ['总览', '账号管理', '兴趣作息', '私信与跨平台聊天', '视频理解与模型设置', '分享与推送', '关注收藏', '冲浪日记与记忆', '权限管理', '操作记录与故障诊断'])
  for (const id of PAGE_IDS) {
    assert.equal(typeof st[id], 'object', `缺少页面数据 ${id}`)
    assert.equal(st[id].title, PAGE_TITLES[id])
  }
  assert.equal(st.app.name, '鱼游记')
  assert.equal(st.app.license, 'CC-BY-NC-SA-4.0')
  assert.equal(st.generatedAt, NOW)
  assert.deepEqual(st.viewer, { role: 'owner', via: 'panel', panel: true, canApprove: true })
  assert.deepEqual(st.warnings, [])
  assert.equal(APP_INFO.license, 'CC-BY-NC-SA-4.0')
  assert.equal(PAGE_DEFS.length, 10)
})

test('state() 不写存储：store.transact 从未被调用，快照只读', async () => {
  const f = makePanel()
  await f.panel.state()
  assert.equal(f.calls.some((c) => c[0] === 'store.transact'), false)
  assert.equal(f.calls.filter((c) => c[0] === 'jobs.listPending').length, 1)
})

test('state() 对空运行时也返回完整十页骨架，不抛错', async () => {
  const panel = createPanel({ runtime: {} })
  const st = await panel.state()
  assert.equal(st.ok, true)
  assert.equal(st.pages.length, 10)
  for (const id of PAGE_IDS) assert.equal(typeof st[id], 'object')
  assert.equal(st.viewer.canApprove, true)
  const panel2 = createPanel({})
  const st2 = await panel2.state()
  assert.equal(st2.ok, true)
  assert.equal(st2.pages.length, 10)
})

test('服务桩抛 NOT_IMPLEMENTED 时逐页降级并记 warnings，不抛错', async () => {
  const f = makePanel({
    accounts: { status: () => { throw notImplemented('accounts.status') }, list: async () => { throw notImplemented('accounts.list') } },
    social: { query: async () => { throw notImplemented('social.query') } },
    fallback: { capabilityReport: async () => { throw notImplemented('fallback.capabilityReport') }, templates: () => { throw notImplemented('fallback.templates') } },
    notify: { view: async () => { throw notImplemented('notify.view') }, pending: async () => { throw notImplemented('notify.pending') }, paused: async () => { throw notImplemented('notify.paused') }, pause: async () => { throw notImplemented('notify.pause') }, resume: async () => { throw notImplemented('notify.resume') } },
    audit: { query: async () => { throw notImplemented('audit.query') }, exportDiagnostics: async () => { throw notImplemented('audit.exportDiagnostics') } },
    interests: { scores: async () => { throw notImplemented('interests.scores') } },
    schedule: { plan: () => { throw notImplemented('schedule.plan') }, inQuietHours: () => { throw notImplemented('schedule.inQuietHours') } },
    jobs: { listPending: () => { throw notImplemented('jobs.listPending') } },
    sharecenter: { list: async () => { throw notImplemented('sharecenter.list') }, quota: async () => { throw notImplemented('sharecenter.quota') } },
    gateway: { capabilities: () => { throw notImplemented('gateway.capabilities') } },
    memory: { getSharedSummary: async () => { throw notImplemented('memory.getSharedSummary') }, experiences: async () => { throw notImplemented('memory.experiences') } },
    identity: { linkedAccounts: async () => { throw notImplemented('identity.linkedAccounts') } },
    frames: { list: async () => { throw notImplemented('frames.list') } },
  })
  const st = await f.panel.state()
  assert.equal(st.ok, true)
  assert.equal(st.pages.length, 10)
  assert.ok(st.warnings.length >= 8, `warnings 应记录降级来源，实际 ${st.warnings.length}`)
  const sources = st.warnings.map((w) => w.source)
  for (const s of ['accounts.status(bili)', 'social.query', 'audit.query', 'audit.exportDiagnostics', 'schedule.plan', 'jobs.listPending', 'sharecenter.list', 'memory.getSharedSummary']) {
    assert.ok(sources.includes(s), `warnings 缺少 ${s}`)
  }
  // NOT_IMPLEMENTED 的 fallback.capabilityReport 不算异常：用 gateway 能力兜底，不记 warning
  assert.equal(sources.includes('fallback.capabilityReport'), false)
  // 每一条 warning 都带中文短说明
  for (const w of st.warnings) {
    assert.equal(w.message, '该服务尚未就绪')
    assert.ok(PAGE_IDS.includes(w.page))
  }
  // 降级后各页仍是对象
  assert.equal(st.social.available, false)
  assert.equal(st.diagnostics.exportAvailable, false)
  assert.equal(st.shares.pending.length, 0)
  assert.deepEqual(st.overview.capabilities, [])
  assert.ok(sources.includes('gateway.capabilities'))
})

// ───────────────────────── 2. 各页数据映射 ─────────────────────────

test('总览：待审批 / 待确认分享 / 日记 / 暂停 / 提醒计数与健康状态', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const ov = st.overview
  const byKey = Object.fromEntries(ov.summary.map((c) => [c.key, c]))
  assert.equal(byKey.pendingJobs.value, 1)
  assert.equal(byKey.pendingShares.value, 1)
  assert.equal(byKey.diaryTotal.value, 2)
  assert.equal(byKey.diaryToday.value, 1)
  assert.equal(byKey.pausedSites.value, 1)
  assert.equal(byKey.pendingReminders.value, 1)
  assert.deepEqual(ov.pausedSites, ['抖音'])
  const bili = ov.health.find((h) => h.site === 'bili')
  const douyin = ov.health.find((h) => h.site === 'douyin')
  const qq = ov.health.find((h) => h.site === 'qq')
  assert.equal(bili.stateText, '正常')
  assert.equal(bili.tone, 'ok')
  assert.equal(bili.uid, '12***78')
  assert.equal(douyin.stateText, '需要重新登录')
  assert.equal(douyin.tone, 'warn')
  assert.equal(douyin.paused, true)
  assert.equal(qq.stateText, '已绑定机器人')
  assert.equal(qq.tone, 'ok')
  const sw = Object.fromEntries(ov.switches.map((s) => [s.key, s.on]))
  assert.equal(sw.write, false)
  assert.equal(sw.autoBrowse, true)
  assert.equal(sw.dmAutoReply, false)
  assert.equal(sw.fallbackEnabled, true)
  assert.equal(ov.capabilitySummary.total, 3)
  assert.equal(ov.capabilitySummary.available, 1)
  assert.equal(ov.capabilitySummary.unavailable, 2)
})

test('能力矩阵：优先 fallback.capabilityReport；未实现时退回 gateway.capabilities', async () => {
  const a = await makePanel().panel.state()
  assert.deepEqual(a.overview.capabilities.map((c) => `${c.site}:${c.action}:${c.label}`), ['bili:like:可用', 'bili:comment:未通过/平台不支持', 'douyin:like:未通过/平台不支持'])
  assert.equal(a.overview.capabilities[2].reason, 'BLOCKED')
  assert.equal(a.overview.capabilities[2].lastFailureAt, NOW - 1000)
  const b = await makePanel({ fallback: { capabilityReport: async () => { throw notImplemented('fallback.capabilityReport') } } }).panel.state()
  assert.equal(b.overview.capabilities.length, 4)
  const like = b.overview.capabilities.find((c) => c.action === 'like')
  assert.equal(like.label, '可用')
  assert.equal(like.supported, true)
  const fav = b.overview.capabilities.find((c) => c.action === 'favorite')
  assert.equal(fav.label, '未通过/平台不支持')
  assert.equal(fav.supported, false)
  // 非 NOT_IMPLEMENTED 的异常要记 warning 并退回 gateway
  const c = await makePanel({ fallback: { capabilityReport: async () => { throw new FishError(ERROR_CODES.INTERNAL, '报告生成失败') } } }).panel.state()
  assert.equal(c.warnings.some((w) => w.source === 'fallback.capabilityReport' && w.code === 'INTERNAL'), true)
  assert.equal(c.overview.capabilities.length, 4)
})

test('账号管理：脱敏状态与所选账号，不暴露完整 UID / cookie', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const bili = st.accounts.items.find((i) => i.site === 'bili')
  const douyin = st.accounts.items.find((i) => i.site === 'douyin')
  assert.equal(bili.stateText, '正常')
  assert.equal(bili.uid, '12***78')
  assert.equal(bili.selected, '12***78')
  assert.equal(bili.nickname, '测试号甲')
  assert.equal(bili.paused, false)
  assert.equal(douyin.stateText, '需要重新登录')
  assert.equal(douyin.selected, 'dy***76')
  assert.equal(douyin.paused, true)
  assert.equal(st.accounts.qq.bound, true)
  assert.equal(st.accounts.qq.instance, 'in***-1')
  assert.equal(st.accounts.qq.owner, 'ow***-1')
  assert.equal(st.accounts.loginHint.includes('只存在本机'), true)
  const json = JSON.stringify(st.accounts)
  assert.equal(json.includes('12345678'), false)
  assert.equal(json.includes('dy-9876'), false)
})

test('兴趣作息：只读推导话题来源、分数、两窗与免打扰', async () => {
  const { panel, calls } = makePanel()
  const st = await panel.state()
  const d = st.interests
  assert.deepEqual(d.topics, ['猫', '手工', '游戏', '知识科普', '科技数码', '美食', '影视', '音乐', '动漫', '动物萌宠', '旅行', '生活手工', '运动健身', '搞笑', '时尚美妆'])
  assert.deepEqual(d.sources.owner, ['猫', '手工'])
  assert.deepEqual(d.sources.base.length, 13)
  assert.equal(d.explorePercent, 20)
  assert.equal(d.explorePool.includes('猫'), false)
  assert.equal(d.explorePool.includes('游戏'), true)
  assert.deepEqual(d.scores.map((s) => s.topic), ['手工', '猫', '冷知识'])
  assert.equal(d.scores[0].score, 0.8)
  assert.equal(calls.some((c) => c[0] === 'interests.current'), false)
  // 两窗：morning 与 evening 各一条，sites 合并两个站
  assert.equal(d.plan.windows.length, 2)
  assert.equal(d.plan.windows[0].name, 'morning')
  assert.equal(d.plan.windows[0].label, '上午这轮')
  assert.equal(d.plan.windows[0].sites.length, 2)
  assert.equal(d.plan.windows[1].name, 'evening')
  assert.equal(d.plan.nextLabel, '下午这轮')
  assert.equal(d.plan.nextAt, NOW + 7200000)
  assert.equal(d.plan.quiet.start, '23:00')
  assert.equal(d.plan.quiet.active, false)
  assert.equal(d.plan.autoBrowse, true)
  const cfg = Object.fromEntries(d.config.map((c) => [c.key, c.value]))
  assert.equal(cfg.autoBrowse, true)
  assert.equal(cfg.windowMorning, '11:15')
  assert.equal(cfg.explorePercent, 20)
  assert.deepEqual(cfg.interests, ['猫', '手工'])
})

test('兴趣作息：interests.scores 未就绪时按快照分数与半衰期降级推导', async () => {
  const { panel } = makePanel({ interests: { scores: async () => { throw notImplemented('interests.scores') } } })
  const st = await panel.state()
  assert.deepEqual(st.interests.scores.map((s) => s.topic), ['手工', '猫'])
  assert.equal(st.interests.scores[0].score, 0.8)
  assert.equal(st.warnings.some((w) => w.source === 'interests.scores'), true)
})

test('私信页：开关、降级模板、脱敏事件，不出现私信原文', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.dm
  const sw = Object.fromEntries(d.switches.map((s) => [s.key, s.on]))
  assert.equal(sw.dmAutoReply, false)
  assert.equal('dmAutoSendVideo' in sw, false, '看主人发来的视频跟着回私信走，没有单独开关')
  assert.equal(sw.fallbackEnabled, true)
  assert.equal(sw.notifyOwnerOnBlock, true)
  assert.equal(d.fallback.enabled, true)
  assert.equal(d.fallback.templateCount, 2)
  assert.deepEqual(d.fallback.templates, ['降级模板甲：{url}', '降级模板乙'])
  assert.equal(d.channels.length, 2)
  assert.deepEqual(d.recent.map((e) => e.event), ['fallback.sent', 'notify.blocked'])
  assert.equal(d.recent[0].summary, '写操作未能完成，已在原会话降级说明并通知主人')
  assert.equal(d.recentUnavailable, false)
})

test('视频理解页：档位、模型说明、帧库与配置键', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.understand
  assert.equal(d.depth, 'normal')
  assert.equal(d.models.length, 3)
  assert.deepEqual(d.frames.map((f) => f.id), ['f-1'])
  assert.equal(d.frames[0].second, 12)
  const cfg = Object.fromEntries(d.config.map((c) => [c.key, c.value]))
  assert.deepEqual(cfg, { understandDepth: 'normal', vision: false, visionFrames: 2, shotLibrary: 120 })
  assert.equal(d.depths.length, 3)
})

test('分享与推送：待确认/最近分组、额度与配置', async () => {
  const { panel, calls } = makePanel()
  const st = await panel.state()
  const d = st.shares
  assert.deepEqual(d.pending.map((s) => s.id), ['sh-1'])
  assert.equal(d.pending[0].stateText, '待主人确认')
  assert.equal(d.recent.length, 2)
  assert.deepEqual(d.recent.map((s) => s.state), ['pending-owner', 'approved'])
  assert.equal(d.recent[1].stateText, '已确认，待投递')
  assert.deepEqual(d.quota, { used: 1, limit: 3, remaining: 2, day: '2026-12-19' })
  assert.equal(calls.some((c) => c[0] === 'sharecenter.quota' && c[1] === 'owner-1'), true)
  const cfg = Object.fromEntries(d.config.map((c) => [c.key, c.value]))
  assert.equal(cfg.autoShare, true)
  assert.equal(cfg.requireOwnerConfirm, true)
  assert.equal(cfg.shareDaily, 3)
  assert.equal(cfg.autoShare, true)
})

test('关注收藏：social.query 数据映射计数；未就绪时 available=false', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.social
  assert.equal(d.available, true)
  assert.deepEqual(d.counts, { follows: 1, likes: 1, favorites: 1, comments: 0, other: 0 })
  assert.equal(d.follows[0].targetName, '测试 UP 主甲')
  assert.equal(d.interactions.length, 2)
  const b = await makePanel({ social: { query: async () => { throw notImplemented('social.query') } } }).panel.state()
  assert.equal(b.social.available, false)
  assert.equal(b.social.counts.follows, 0)
  assert.equal(b.warnings.some((w) => w.source === 'social.query'), true)
})

test('冲浪日记与记忆：旧网上冲浪行标为「旧网上冲浪记录」并可筛选，计数正确', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.journal
  assert.equal(d.total, 2)
  assert.deepEqual(d.scopes, { live: 1, legacy: 1 })
  const legacy = d.entries.find((e) => e.id === 'd-2')
  assert.equal(legacy.scope, 'legacy')
  assert.equal(legacy.scopeLabel, '旧网上冲浪记录')
  const live = d.entries.find((e) => e.id === 'd-1')
  assert.equal(live.scope, 'live')
  assert.equal(live.scopeLabel, '当前账号')
  assert.equal(d.memory.sharedSummary, '共享摘要：喜欢猫和手工。')
  assert.equal(d.memory.experiences.length, 1)
  const core = loadCore()
  const tree = core.renderPage('journal', st, { filters: { journalScope: 'legacy' } })
  const text = core.collectText(tree)
  assert.ok(text.includes('旧日记乙'))
  assert.equal(text.includes('日记甲'), false)
  const all = core.renderPage('journal', st, {})
  assert.ok(core.collectText(all).includes('日记甲'))
  assert.ok(core.collectText(all).includes('旧网上冲浪记录'))
})

test('权限管理：群友/主人能力表与七项配额门槛取自配置', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.permissions
  assert.equal(d.owner.value, 'ow***-1')
  assert.deepEqual(d.groups, ['2***', '2***'])
  assert.equal(d.bindings.length, 1)
  assert.equal(d.bindings[0].userId, '12***78')
  assert.equal(d.capabilities.length, 4)
  assert.equal(d.capabilities.find((c) => c.key === 'approve').member, false)
  assert.equal(d.capabilities.find((c) => c.key === 'approve').owner, true)
  assert.equal(d.capabilities.find((c) => c.key === 'request').member, true)
  assert.equal(d.capabilities.find((c) => c.key === 'request').label.includes('须主人审批'), true)
  const quotas = Object.fromEntries(d.quotas.map((q) => [q.key, q.value]))
  assert.deepEqual(quotas, { searchDaily: 3, searchGroupDaily: 10, viewDaily: 5, viewGroupDaily: 20 })
  const ranks = Object.fromEntries(d.ranks.map((q) => [q.key, q.value]))
  assert.deepEqual(ranks, { groupQueryRank: 1, groupSearchRank: 1, groupRequestRank: 1 })
})

test('操作记录与诊断：白名单投影、汇总、提醒与暂停状态', async () => {
  const { panel } = makePanel()
  const st = await panel.state()
  const d = st.diagnostics
  assert.equal(d.exportAvailable, true)
  assert.equal(d.summary.total, 2)
  assert.deepEqual(d.summary.byEvent, { 'fallback.sent': 1, 'notify.blocked': 1 })
  assert.deepEqual(d.summary.byCode, { BLOCKED: 1 })
  assert.equal(d.summary.failures[0].code, 'BLOCKED')
  assert.equal(d.summary.failures[0].reason, '需要人工验证')
  assert.equal(d.recent.length, 2)
  assert.equal(d.recent[0].event, 'notify.blocked')
  assert.deepEqual(Object.keys(d.recent[0]).sort(), ['action', 'actor', 'at', 'code', 'event', 'message', 'requestId', 'target'])
  assert.equal(d.recent[0].actor, 'owner / ow***-1')
  assert.equal(d.recent[0].target, 'douyin / page / home')
  assert.equal(d.notices.pending, 1)
  assert.equal(d.notices.paused.douyin.state, 'blocked')
  assert.deepEqual(d.pauses, { bili: false, douyin: true })
  assert.equal(d.capabilities.length, 3)
})

// ───────────────────────── 3. 脱敏 ─────────────────────────

test('脱敏：state JSON 不含 cookie/token/完整 UID/手机号/邮箱', async () => {
  const f = makePanel()
  const st = await f.panel.state()
  const json = JSON.stringify(st)
  for (const bad of ['12345678', 'dy-9876', 'inst-1', 'self-1', 'owner-1', '2001', '2002', 'access_token', 'SESSDATA', 'bili_jct', 'Cookie:', 'Authorization', 'Bearer ']) {
    assert.equal(json.includes(bad), false, `state 泄露了 ${bad}`)
  }
  // 昵称/标题这类非凭据文本保留可读
  assert.ok(json.includes('测试号甲'))
})

test('脱敏：注入敏感字符串的事件、标题、模板都被 redactText 抹掉', async () => {
  const { panel } = makePanel({
    audit: {
      query: async () => [{
        at: NOW, event: 'share.delivered', action: 'share', code: 'OK', requestId: 'req-x',
        message: 'Cookie: SESSDATA=abc123; bili_jct=xyz789; Authorization: Bearer sk-secret12345678 联系 13812345678 或 a@b.com',
        target: { site: 'bili', kind: 'video', id: 'BV1TEST0001' },
      }],
      exportDiagnostics: async () => ({ generatedAt: NOW, summary: { total: 1, byEvent: { x: 1 }, byCode: {}, failures: [] }, recent: [] }),
    },
    memory: { getSharedSummary: async () => '我的 token=abc123 和 SESSDATA=zzz999 与 phone 13900001111', experiences: async () => [] },
    fallback: { capabilityReport: async () => [], templates: () => ['模板含 SESSDATA=leak 与 Bearer abcdef123456'] },
  })
  const st = await panel.state()
  const json = JSON.stringify(st)
  for (const bad of ['abc123', 'xyz789', 'sk-secret12345678', '13812345678', '13900001111', 'a@b.com', 'SESSDATA=zzz999', 'SESSDATA=leak', 'abcdef123456', 'Bearer abc']) {
    assert.equal(json.includes(bad), false, `未脱敏：${bad}`)
  }
  assert.ok(st.diagnostics.recent[0].message.includes('***'))
  assert.ok(st.journal.memory.sharedSummary.includes('***'))
  assert.ok(st.dm.fallback.templates[0].includes('***'))
})

test('redactText / maskId 单元行为', () => {
  // fix10：值在 ; , & 空白 处终止，分号保留（不再被当值的一部分吃掉）。
  assert.equal(redactText('SESSDATA=abc; path=/'), 'SESSDATA=***; path=/')
  assert.equal(redactText('Authorization: Bearer abcdef123456'), 'Authorization: ***')
  assert.equal(redactText('打 13812345678'), '打 ***')
  assert.equal(redactText('mail me at x@y.com'), 'mail me at ***')
  assert.equal(redactText('a'.repeat(400), 20).length, 20)
  assert.equal(redactText('x\u0000y'), 'xy')
  assert.equal(redactText(null), '')
  assert.equal(maskId('12345678'), '12***78')
  assert.equal(maskId('abc'), 'a***')
  assert.equal(maskId(''), '')
})

test('夹具与 mock.js 不含敏感字段或可执行 HTML', () => {
  const text = fixtureText()
  for (const bad of ['cookie', 'SESSDATA', 'bili_jct', 'access_token', 'Authorization', 'Bearer', '密码']) {
    assert.equal(text.toLowerCase().includes(bad.toLowerCase()), false, `夹具含敏感词 ${bad}`)
  }
  const st = loadFixtureState()
  assert.deepEqual(st.pages.map((p) => p.id), PAGE_IDS)
  assert.equal(listFixturePages().length, 10)
  // 平台文本里的 HTML 只作为纯文本数据存在
  const malicious = st.shares.pending[1]
  assert.equal(malicious.title.includes('<img'), true)
  assert.equal(malicious.url.startsWith('javascript:'), true)
  // mock.js 与夹具深度一致
  const code = readFileSync(join(CLIENT, 'mock.js'), 'utf8')
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(code, sandbox, { filename: 'client/mock.js' })
  assert.deepEqual(JSON.parse(JSON.stringify(sandbox.__FISH_MOCK__)), loadFixtureState())
})

// ───────────────────────── 4. routes / register / unregister ─────────────────────────

test('routes()：全部 access=panel，含状态、面板静态与九条受控动作路由', () => {
  const { panel } = makePanel()
  const rs = panel.routes()
  assert.ok(Array.isArray(rs) && rs.length >= 10)
  for (const r of rs) {
    assert.equal(r.access, 'panel', `${r.method} ${r.path} access 必须是 panel`)
    assert.equal(typeof r.handler, 'function')
    assert.ok(r.method === 'GET' || r.method === 'POST')
    assert.ok(r.path.startsWith('/fish/'), `路由前缀应为 /fish/：${r.path}`)
  }
  const keys = rs.map((r) => `${r.method} ${r.path}`)
  for (const need of [
    'GET /fish/state', 'GET /fish/panel/', 'GET /fish/panel/boot.js',
    'POST /fish/actions/jobs/approve', 'POST /fish/actions/jobs/reject',
    'POST /fish/actions/shares/decide', 'POST /fish/actions/shares/publish',
    'POST /fish/actions/notify/pause', 'POST /fish/actions/notify/resume',
    'POST /fish/actions/migrate/dryrun', 'POST /fish/actions/migrate/apply', 'POST /fish/actions/migrate/rollback',
  ]) assert.ok(keys.includes(need), `缺少路由 ${need}`)
  // 没有重复路由
  assert.equal(new Set(keys).size, keys.length)
  // 动作路由全部是 POST
  for (const k of keys) if (k.includes('/actions/')) assert.ok(k.startsWith('POST '))
})

test('GET /fish/state 与 /fish/panel/boot.js 输出脱敏状态，静态资源可读', async () => {
  const { panel } = makePanel()
  const r = route(panel, 'GET', '/fish/state')
  const st = await r.handler({}, fakeRes())
  assert.equal(st.ok, true)
  assert.equal(st.pages.length, 10)
  assert.equal(st.migrate.checked, true)
  assert.equal(st.migrate.report.journal.accounts, 2)
  // /fish/panel 无尾斜杠 → 302 到带斜杠地址（相对资源才正确解析）
  const red = fakeRes()
  route(panel, 'GET', '/fish/panel').handler({ url: '/aurabot/api/ext/fish/i/main/fish/panel' }, red.res)
  assert.equal(red.out.status, 302)
  assert.equal(red.out.headers.location, '/aurabot/api/ext/fish/i/main/fish/panel/')
  assert.equal(red.out.headers['content-security-policy'].includes("script-src 'self'"), true)
  // L3：面板只给主人看。查询串里自报 viewer=member 不再生效，固定返回主人视图
  const member = await r.handler({ query: { viewer: 'member' } }, fakeRes())
  assert.equal(member.viewer.canApprove, true)
  assert.equal(member.viewer.role, 'owner')
  assert.equal(st.viewer.canApprove, true)
  const guest = await r.handler({ query: { viewer: 'guest' } }, fakeRes())
  assert.equal(guest.viewer.role, 'owner')
  const boot = route(panel, 'GET', '/fish/panel/boot.js')
  const res = fakeRes()
  await boot.handler({ url: '/aurabot/api/ext/fish/i/main/fish/panel/boot.js' }, res.res)
  assert.equal(res.out.status, 200)
  assert.equal(res.out.headers['content-type'], 'text/javascript; charset=utf-8')
  assert.ok(res.out.headers['content-security-policy'].includes("script-src 'self'"))
  const sandbox = {}
  vm.createContext(sandbox)
  vm.runInContext(res.out.body, sandbox, { filename: 'boot.js' })
  assert.equal(sandbox.__FISH_BOOT__.mode, 'live')
  assert.equal(sandbox.__FISH_BOOT__.apiBase, '/aurabot/api/ext/fish/i/main/fish')
  assert.equal(sandbox.__FISH_BOOT__.state.ok, true)
  // H2：boot.js 把本面板实例的随机写入令牌传给同源页面；不同实例令牌不同
  assert.equal(typeof panel.token, 'string')
  assert.match(panel.token, /^pt_[0-9a-f]+$/)
  assert.equal(sandbox.__FISH_BOOT__.token, panel.token)
  assert.notEqual(createPanel({ runtime: makeFakes().runtime }).token, panel.token)
  assert.equal(res.out.body.includes('12345678'), false)
  // index.html 与静态资源
  const html = fakeRes()
  route(panel, 'GET', '/fish/panel/').handler({ url: '/x/fish/panel/' }, html.res)
  assert.equal(html.out.status, 200)
  assert.equal(html.out.headers['content-type'], 'text/html; charset=utf-8')
  assert.ok(html.out.body.includes('鱼游记 · 主人面板'))
  assert.ok(html.out.body.includes('./core.js'))
  for (const [p, type] of [['/fish/panel/core.js', 'text/javascript; charset=utf-8'], ['/fish/panel/app.js', 'text/javascript; charset=utf-8'], ['/fish/panel/style.css', 'text/css; charset=utf-8'], ['/fish/panel/mock.js', 'text/javascript; charset=utf-8']]) {
    const rr = fakeRes()
    route(panel, 'GET', p).handler({}, rr.res)
    assert.equal(rr.out.status, 200, p)
    assert.equal(rr.out.headers['content-type'], type, p)
    assert.ok(rr.out.body.length > 100, p)
  }
})

test('register(ctx)：全部以 {access:"panel"} 挂载；unregister 幂等；重复 register 不重复挂', () => {
  const { panel } = makePanel()
  const s = fakeServer()
  const out = panel.register({ server: s.server })
  assert.equal(out.registered, panel.routes().length)
  assert.equal(s.log.length, panel.routes().length)
  for (const [, path, handler, opts] of s.log) {
    assert.equal(typeof handler, 'function')
    assert.deepEqual(opts, { access: 'panel' }, path)
  }
  const again = panel.register({ server: s.server })
  assert.equal(s.log.length, out.registered, '重复 register 不应重复挂载')
  assert.equal(again.registered, out.registered)
  panel.unregister()
  assert.equal(s.disposed.length, out.registered)
  panel.unregister()
  assert.equal(s.disposed.length, out.registered)
  // 卸载后可重新注册
  panel.register({ server: s.server })
  assert.equal(s.log.length, out.registered * 2)
  panel.unregister()
  // 没有 server 时安全返回
  const bare = createPanel({})
  assert.deepEqual(bare.register(undefined), { registered: 0, routes: 0 })
  assert.deepEqual(bare.register({}), { registered: 0, routes: 0 })
})

test('register(ctx) 接 app 风格 ctx（server.get/post 来自宿主）', () => {
  const { panel } = makePanel()
  const s = fakeServer()
  const ctx = { server: s.server }
  panel.register(ctx)
  const getPaths = s.log.filter((x) => x[0] === 'GET').map((x) => x[1])
  assert.ok(getPaths.includes('/fish/state'))
  assert.ok(getPaths.includes('/fish/panel/'))
  assert.ok(getPaths.includes('/fish/panel/boot.js'))
  const postPaths = s.log.filter((x) => x[0] === 'POST').map((x) => x[1])
  assert.equal(postPaths.length, 14)
  for (const p of ['/fish/actions/login/open', '/fish/actions/login/check', '/fish/actions/login/cancel', '/fish/actions/login/verify', '/fish/actions/login/show']) assert.ok(postPaths.includes(p), p)
})

// ───────────────────────── 5. 受控动作 ─────────────────────────

test('审批：面板批准走共享 approveAndExecute（jobs.approve → gateway.execute 一次），reviewer 固定主人且带 via:panel，结果回面板', async () => {
  const { panel, calls } = makePanel()
  const ok = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  // M1：批准后真的走了一遍网关（假网关返回 done + 回执），面板拿到最终状态与回执号摘要
  assert.deepEqual(ok, { ok: true, kind: 'job.approve', id: 'job-1', state: 'done', executed: true, status: 'done', receiptId: 'rcpt-panel-1' })
  const ap = calls.find((c) => c[0] === 'jobs.approve')
  assert.equal(ap[2], 'job-1')
  assert.equal(ap[1].owner, true)
  assert.equal(ap[1].role, 'owner')
  assert.equal(ap[1].authority, 5)
  assert.equal(ap[1].userId, 'owner-1')
  assert.equal(ap[1].via, 'panel')
  const ex = calls.filter((c) => c[0] === 'gateway.execute')
  assert.equal(ex.length, 1)
  assert.equal(ex[0][1].approvalId, 'job-1')
  assert.equal(ex[0][1].action, 'comment')
  assert.equal(ex[0][1].target.site, 'bili')
  assert.equal(ex[0][1].actor.userId, '1001')
  const rj = await post(panel, '/fish/actions/jobs/reject', { id: 'job-1' })
  assert.deepEqual(rj, { ok: true, kind: 'job.reject', id: 'job-1', state: 'rejected' })
  const rej = calls.find((c) => c[0] === 'jobs.reject')
  assert.equal(rej[2], 'job-1')
  assert.equal(rej[1].owner, true)
  assert.equal(rej[1].authority, 5)
})

test('M1：面板批准时发布通道尚未接入 → 工单已批准、不走网关、明确告知未执行', async () => {
  const { panel, calls } = makePanel({ gateway: { capabilities: () => ({}) } })
  const out = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(out.ok, true)
  assert.equal(out.executed, false)
  assert.equal(out.state, 'approved')
  assert.equal(out.status, 'not_configured')
  assert.equal(out.reason, 'NOT_CONFIGURED')
  assert.match(out.message, /尚未接入/)
  assert.equal(calls.filter((c) => c[0] === 'gateway.execute').length, 0)
  assert.equal(calls.filter((c) => c[0] === 'jobs.approve').length, 1)
})

test('M1：面板批准后网关抛未知异常 → ok:false UNKNOWN_SENT，提示查进度勿重复批准，不裸抛', async () => {
  const { panel } = makePanel({ gateway: { capabilities: () => ({}), execute: async () => { throw new Error('网络断了') } } })
  const out = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(out.ok, false)
  assert.equal(out.code, 'UNKNOWN_SENT')
  assert.match(out.message, /勿重复批准/)
})

test('面板批准：网关返回 blocked → executed:false、state 仍 approved、附 status/reason/开闸提示；done 才 executed:true', async () => {
  let mode = 'blocked'
  const seen = []
  const { panel } = makePanel({
    gateway: {
      capabilities: () => ({}),
      execute: async () => {
        seen.push(mode)
        if (mode === 'blocked') return { status: 'blocked', reason: { code: 'WRITE_DISABLED', message: '总开关没开' }, receipt: { id: 'rcpt-blocked-leak' } }
        return { status: 'done', receipt: { id: 'rcpt-panel-2' } }
      },
    },
  })
  const r1 = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(r1.ok, true)
  assert.equal(r1.executed, false)
  assert.equal(r1.state, 'approved')
  assert.equal(r1.status, 'blocked')
  assert.equal(r1.reason, 'WRITE_DISABLED')
  assert.match(r1.message, /开关打开后再批一次就会执行/)
  assert.equal(r1.receiptId, undefined)
  // 开闸后再批一次：网关做完了才 executed:true 并带回执号（假网关不推进状态，面板仍按结果报 done/executed）
  mode = 'done'
  const r2 = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(r2.ok, true)
  assert.equal(r2.executed, true)
  assert.equal(r2.status, 'done')
  assert.equal(r2.receiptId, 'rcpt-panel-2')
  assert.equal(seen.length, 2)
})

test('分享确认：decide 传 owner 与布尔 accept；参数非法时拒绝且不调服务', async () => {
  const { panel, calls } = makePanel()
  const yes = await post(panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: true })
  assert.deepEqual(yes, { ok: true, kind: 'share.decide', id: 'sh-1', state: 'approved', reason: '' })
  const dc = calls.find((c) => c[0] === 'sharecenter.decide')
  assert.equal(dc[1].owner, true)
  assert.equal(dc[1].authority, 5)
  assert.equal(dc[1].userId, 'owner-1')
  assert.equal(dc[2], 'sh-1')
  assert.equal(dc[3], true)
  const no = await post(panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: false })
  assert.equal(no.ok, true)
  assert.equal(calls.filter((c) => c[0] === 'sharecenter.decide').length, 2)
  const bad1 = await post(panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: 'yes' })
  assert.equal(bad1.ok, false)
  assert.equal(bad1.code, 'INVALID_INPUT')
  const bad2 = await post(panel, '/fish/actions/shares/decide', { accept: true })
  assert.equal(bad2.ok, false)
  assert.equal(bad2.code, 'INVALID_INPUT')
  assert.equal(calls.filter((c) => c[0] === 'sharecenter.decide').length, 2)
  // 已决定过的草稿：透传服务的 ok:false 与原因
  const f = makePanel({ sharecenter: { decide: async () => ({ ok: false, state: 'approved', reason: 'ALREADY_DECIDED' }) } })
  const again = await post(f.panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: true })
  assert.equal(again.ok, false)
  assert.equal(again.reason, 'ALREADY_DECIDED')
  assert.equal(again.state, 'approved')
})

test('分享投递：未确认不投递（NEED_APPROVAL），已确认才调 publish 且不重试失败', async () => {
  const { panel, calls } = makePanel()
  const no = await post(panel, '/fish/actions/shares/publish', { id: 'sh-1' })
  assert.equal(no.ok, false)
  assert.equal(no.code, 'NEED_APPROVAL')
  assert.equal(calls.some((c) => c[0] === 'sharecenter.publish'), false)
  const yes = await post(panel, '/fish/actions/shares/publish', { id: 'sh-2' })
  assert.equal(yes.ok, true)
  assert.equal(yes.kind, 'share.publish')
  assert.equal(yes.state, 'delivered')
  assert.equal(yes.delivered, 1)
  assert.equal(calls.filter((c) => c[0] === 'sharecenter.publish').length, 1)
  // publish 结果里有 failed 时原样摘要（不重试）
  const f = makePanel({ sharecenter: { publish: async () => ({ ok: false, state: 'partial', delivered: [], failed: [{ state: 'unknown', reason: 'UNKNOWN_SENT' }] }), getConfirm: async () => ({ ok: true, state: 'approved' }) } })
  const out = await post(f.panel, '/fish/actions/shares/publish', { id: 'sh-2' })
  assert.equal(out.ok, false)
  assert.equal(out.state, 'partial')
  assert.deepEqual(out.failed, [{ state: 'unknown', reason: 'UNKNOWN_SENT' }])
})

test('暂停与恢复：notify.pause(site, reason) / notify.resume(site)，站点白名单校验', async () => {
  const { panel, calls } = makePanel()
  const p = await post(panel, '/fish/actions/notify/pause', { site: 'douyin' })
  assert.deepEqual(p, { ok: true, kind: 'notify.pause', site: 'douyin', paused: true })
  assert.deepEqual(calls.find((c) => c[0] === 'notify.pause'), ['notify.pause', 'douyin', 'manual'])
  const p2 = await post(panel, '/fish/actions/notify/pause', { site: 'bili', reason: 'captcha' })
  assert.deepEqual(calls.find((c) => c[0] === 'notify.pause' && c[1] === 'bili'), ['notify.pause', 'bili', 'captcha'])
  const r = await post(panel, '/fish/actions/notify/resume', { site: 'douyin' })
  assert.deepEqual(r, { ok: true, kind: 'notify.resume', site: 'douyin', paused: false })
  assert.deepEqual(calls.find((c) => c[0] === 'notify.resume'), ['notify.resume', 'douyin'])
  const bad = await post(panel, '/fish/actions/notify/pause', { site: 'evil' })
  assert.equal(bad.ok, false)
  assert.equal(bad.code, 'INVALID_INPUT')
  const bad2 = await post(panel, '/fish/actions/notify/resume', {})
  assert.equal(bad2.ok, false)
  assert.equal(calls.filter((c) => c[0] === 'notify.pause' || c[0] === 'notify.resume').length, 3)
})

test('迁移：state 带 migrate；预演只读；迁移/回滚必须 body.confirm===true，回滚目标白名单', async () => {
  const { panel, calls } = makePanel()
  const st = await route(panel, 'GET', '/fish/state').handler({}, fakeRes())
  assert.equal(st.migrate.checked, true)
  assert.equal(st.migrate.report.journal.accounts, 2)

  const dry = await post(panel, '/fish/actions/migrate/dryrun', {})
  assert.equal(dry.ok, true)
  assert.equal(dry.kind, 'migrate.dryrun')
  assert.equal(dry.found, true)
  assert.deepEqual(calls.find((c) => c[0] === 'migrate.dryRun'), ['migrate.dryRun', { trigger: 'panel' }])

  const noApply = await post(panel, '/fish/actions/migrate/apply', {})
  assert.equal(noApply.ok, false)
  assert.equal(noApply.code, 'INVALID_INPUT')
  const noRollback = await post(panel, '/fish/actions/migrate/rollback', {})
  assert.equal(noRollback.ok, false)
  assert.equal(noRollback.code, 'INVALID_INPUT')
  assert.equal(calls.some((c) => c[0] === 'migrate.apply' || c[0] === 'migrate.rollback'), false)

  const applied = await post(panel, '/fish/actions/migrate/apply', { confirm: true, sites: ['抖音', '', 'bili'] })
  assert.equal(applied.ok, true)
  assert.equal(applied.applied, true)
  assert.equal(applied.backup, 'backup-1')
  assert.deepEqual(calls.find((c) => c[0] === 'migrate.apply'), ['migrate.apply', { confirm: true, sites: ['抖音', 'bili'] }])

  const badTarget = await post(panel, '/fish/actions/migrate/rollback', { confirm: true, target: 'all' })
  assert.equal(badTarget.ok, false)
  assert.equal(badTarget.code, 'INVALID_INPUT')
  const rolled = await post(panel, '/fish/actions/migrate/rollback', { confirm: true, target: 'surf' })
  assert.equal(rolled.ok, true)
  assert.equal(rolled.restored, true)
  assert.deepEqual(calls.find((c) => c[0] === 'migrate.rollback'), ['migrate.rollback', 'surf'])
})

test('H2 受控动作：缺/错面板令牌一律 403（不读 body、不调服务）；viewer 自报不再影响主人身份；服务异常返回 {ok:false,code,message} 不裸抛', async () => {
  const { panel, calls } = makePanel()
  // 缺令牌
  const noTok = await postRaw(panel, '/fish/actions/jobs/approve', { id: 'job-1' }, { headers: {} })
  assert.equal(noTok.out.status, 403)
  const noTokBody = JSON.parse(noTok.out.body)
  assert.equal(noTokBody.ok, false)
  assert.equal(noTokBody.code, 'FORBIDDEN')
  assert.equal(noTok.out.headers['content-type'], 'application/json; charset=utf-8')
  assert.ok(noTok.out.headers['content-security-policy'])
  // 错令牌（同长度不同内容、不同长度）
  const wrong1 = await postRaw(panel, '/fish/actions/notify/pause', { site: 'douyin' }, { headers: { 'x-fish-panel-token': panel.token.slice(0, -1) + (panel.token.endsWith('0') ? '1' : '0') } })
  assert.equal(wrong1.out.status, 403)
  const wrong2 = await postRaw(panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: true }, { headers: { 'x-fish-panel-token': 'pt_x' } })
  assert.equal(wrong2.out.status, 403)
  // 另一个面板实例的令牌也不行
  const other = makePanel()
  const cross = await postRaw(panel, '/fish/actions/jobs/approve', { id: 'job-1' }, { headers: { 'x-fish-panel-token': other.panel.token } })
  assert.equal(cross.out.status, 403)
  // 缺令牌且 body 是坏 JSON：先被 403 拦下，不读/不解析 body，不调任何服务
  const badNoTok = await postRaw(panel, '/fish/actions/notify/resume', '{oops', { headers: {} })
  assert.equal(badNoTok.out.status, 403)
  assert.equal(calls.some((c) => ['jobs.approve', 'jobs.reject', 'sharecenter.decide', 'sharecenter.publish', 'notify.pause', 'notify.resume', 'gateway.execute'].includes(c[0])), false)
  // 带正确令牌时，body 里自报 viewer:{role:'member'} 不再有权限含义：面板身份固定按 config.owner 算
  const ok = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1', viewer: { role: 'member' } })
  assert.equal(ok.ok, true)
  assert.equal(ok.executed, true)
  const ap = calls.find((c) => c[0] === 'jobs.approve')
  assert.equal(ap[1].owner, true)
  assert.equal(ap[1].role, 'owner')
  assert.equal(ap[1].userId, 'owner-1')
  const ok2 = await post(panel, '/fish/actions/notify/pause', { site: 'douyin' }, { viewer: { role: 'owner', panel: false, authority: 2 } })
  assert.equal(ok2.ok, true)
  assert.equal(calls.find((c) => c[0] === 'notify.pause')[1], 'douyin')
  // 服务异常（FORBIDDEN / 自定义）转成 {ok:false}
  const f = makePanel({ jobs: { approve: async () => { throw new FishError(ERROR_CODES.NOT_FOUND, '申请不存在') }, reject: async () => { throw notImplemented('jobs.reject') }, listPending: () => [] } })
  const nf = await post(f.panel, '/fish/actions/jobs/approve', { id: 'missing' })
  assert.equal(nf.ok, false)
  assert.equal(nf.code, 'NOT_FOUND')
  assert.equal(nf.message, '申请不存在')
  const ni = await post(f.panel, '/fish/actions/jobs/reject', { id: 'x' })
  assert.equal(ni.ok, false)
  assert.equal(ni.code, 'NOT_IMPLEMENTED')
  assert.equal(ni.message, '该服务尚未就绪，操作没有完成')
  // 非 FishError 的意外异常归 INTERNAL，仍不裸抛
  const g2 = makePanel({ jobs: { approve: async () => { throw new Error('意外爆了') }, listPending: () => [] } })
  const plain = await post(g2.panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(plain.ok, false)
  assert.equal(plain.code, 'INTERNAL')
  assert.equal(typeof plain.message, 'string')
  // 服务缺失
  const g = makePanel({ jobs: undefined })
  const miss = await post(g.panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(miss.ok, false)
  assert.equal(miss.code, 'NOT_CONFIGURED')
  // 请求体异常（带正确令牌后到达路由的 JSON 解析，返回 INVALID_INPUT）
  const badJson = await route(panel, 'POST', '/fish/actions/notify/resume').handler({ body: '{oops', headers: { 'x-fish-panel-token': panel.token } }, fakeRes())
  assert.equal(badJson.ok, false)
  assert.equal(badJson.code, 'INVALID_INPUT')
})

test('受控动作只调服务方法：不触碰 store.transact 或文件写入', async () => {
  const { panel, calls } = makePanel()
  await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  await post(panel, '/fish/actions/shares/decide', { id: 'sh-1', accept: true })
  await post(panel, '/fish/actions/notify/pause', { site: 'douyin' })
  await post(panel, '/fish/actions/notify/resume', { site: 'douyin' })
  await post(panel, '/fish/actions/shares/publish', { id: 'sh-2' })
  assert.equal(calls.some((c) => c[0] === 'store.transact'), false)
  assert.deepEqual(calls.filter((c) => c[0].startsWith('jobs.') || c[0].startsWith('sharecenter.') || c[0].startsWith('notify.')).map((c) => c[0]).sort(), ['jobs.approve', 'notify.pause', 'notify.resume', 'sharecenter.decide', 'sharecenter.publish'])
  // 动作响应里不回显敏感内容
  const res = await post(panel, '/fish/actions/jobs/approve', { id: 'job-1' })
  assert.equal(JSON.stringify(res).includes('cookie'), false)
})

test('读请求体：真实宿主的异步可迭代 req（字符串/Buffer 混块）正常解析；坏 JSON/非对象/过大/读失败统一收口 INVALID_INPUT', async () => {
  const { panel, calls } = makePanel()
  const h = { headers: { 'x-fish-panel-token': panel.token } }
  const iterable = async function* (chunks) {
    for (const c of chunks) {
      if (c instanceof Error) throw c
      yield c
    }
  }
  // 正常：字符串块 + Buffer 块拼接成 JSON 体
  const okReq = iterable(['{"site":"douy', Buffer.from('in"}', 'utf8')])
  okReq.headers = h.headers
  const okRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(okReq, fakeRes())
  assert.equal(okRes.ok, true)
  assert.equal(calls.find((c) => c[0] === 'notify.resume')[1], 'douyin')
  // 空体 → 视作 {}，由路由参数校验拒绝（INVALID_INPUT，不裸抛）
  const emptyReq = iterable([])
  emptyReq.headers = h.headers
  const emptyRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(emptyReq, fakeRes())
  assert.equal(emptyRes.ok, false)
  assert.equal(emptyRes.code, 'INVALID_INPUT')
  // 坏 JSON
  const badReq = iterable(['{oops'])
  badReq.headers = h.headers
  const badRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(badReq, fakeRes())
  assert.equal(badRes.ok, false)
  assert.equal(badRes.code, 'INVALID_INPUT')
  assert.equal(badRes.message, '请求格式不正确')
  // 非对象（数组 / 数字）
  for (const raw of ['[1,2]', '41', '"x"']) {
    const rq = iterable([raw])
    rq.headers = h.headers
    const rr = await route(panel, 'POST', '/fish/actions/notify/resume').handler(rq, fakeRes())
    assert.equal(rr.ok, false, raw)
    assert.equal(rr.code, 'INVALID_INPUT', raw)
    assert.equal(rr.message, '请求格式不正确', raw)
  }
  // 过大（> 16KB）→ 拒绝并说明过长
  const bigReq = iterable(['{"site":"douyin","pad":"' + 'x'.repeat(20000) + '"}'])
  bigReq.headers = h.headers
  const bigRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(bigReq, fakeRes())
  assert.equal(bigRes.ok, false)
  assert.equal(bigRes.code, 'INVALID_INPUT')
  assert.match(bigRes.message, /过长/)
  // 读体中途失败 → INVALID_INPUT 读取失败
  const errReq = iterable(['{"site":', new Error('socket broke')])
  errReq.headers = h.headers
  const errRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(errReq, fakeRes())
  assert.equal(errRes.ok, false)
  assert.equal(errRes.code, 'INVALID_INPUT')
  assert.equal(errRes.message, '请求读取失败')
  // N14：Uint8Array 块按字节原样拼接（旧实现 String(chunk) 会变成 "1,2,3"）
  const u8Req = iterable(['{"site":"dou', new Uint8Array(Buffer.from('yin"}', 'utf8'))])
  u8Req.headers = h.headers
  const u8Res = await route(panel, 'POST', '/fish/actions/notify/resume').handler(u8Req, fakeRes())
  assert.equal(u8Res.ok, true)
  assert.equal(calls.filter((c) => c[0] === 'notify.resume').length, 2)
  // R14：裸 ArrayBuffer 块（非 TypedArray 视图）也要按字节拼接，不能 String(chunk) 成 "[object ArrayBuffer]"
  const abReq = iterable(['{"site":"dou', new Uint8Array(Buffer.from('yin"}', 'utf8')).buffer])
  abReq.headers = h.headers
  const abRes = await route(panel, 'POST', '/fish/actions/notify/resume').handler(abReq, fakeRes())
  assert.equal(abRes.ok, true)
  assert.equal(calls.filter((c) => c[0] === 'notify.resume').length, 3)
  // R14：.on 分支的裸 ArrayBuffer 块同样按字节拼接
  const abEmitter = new EventEmitter()
  abEmitter.headers = h.headers
  const abOnPromise = route(panel, 'POST', '/fish/actions/notify/resume').handler(abEmitter, fakeRes())
  abEmitter.emit('data', '{"site":"dou')
  abEmitter.emit('data', new Uint8Array(Buffer.from('yin"}', 'utf8')).buffer)
  abEmitter.emit('end')
  const abOnRes = await abOnPromise
  assert.equal(abOnRes.ok, true)
  assert.equal(calls.filter((c) => c[0] === 'notify.resume').length, 4)
  // N14：.on 分支字符串块按 UTF-8 字节计长；多字节内容不能被字符数绕过 16KB
  const emitter = new EventEmitter()
  emitter.headers = h.headers
  const onPromise = route(panel, 'POST', '/fish/actions/notify/resume').handler(emitter, fakeRes())
  emitter.emit('data', '{"site":"dou')
  emitter.emit('data', 'yin"}')
  emitter.emit('end')
  const onRes = await onPromise
  assert.equal(onRes.ok, true)
  assert.equal(calls.filter((c) => c[0] === 'notify.resume').length, 5)
  const onBig = new EventEmitter()
  onBig.headers = h.headers
  const onBigPromise = route(panel, 'POST', '/fish/actions/notify/resume').handler(onBig, fakeRes())
  onBig.emit('data', '{"site":"douyin","pad":"')
  onBig.emit('data', '好'.repeat(6000)) // 18000 bytes，字符数不到 16KB
  onBig.emit('end')
  const onBigRes = await onBigPromise
  assert.equal(onBigRes.code, 'INVALID_INPUT')
  assert.match(onBigRes.message, /过长/)
  // N14：req.body 普通对象也要 16KB 上限与 plain-object 校验
  const bodyBig = await route(panel, 'POST', '/fish/actions/notify/resume').handler({ headers: h.headers, body: { site: 'douyin', pad: 'x'.repeat(20000) } }, fakeRes())
  assert.equal(bodyBig.code, 'INVALID_INPUT')
  assert.match(bodyBig.message, /过长/)
  class BodyLike { constructor() { this.site = 'douyin' } }
  const bodyClass = await route(panel, 'POST', '/fish/actions/notify/resume').handler({ headers: h.headers, body: new BodyLike() }, fakeRes())
  assert.equal(bodyClass.code, 'INVALID_INPUT')
  assert.equal(bodyClass.message, '请求格式不正确')
  // N14：req.json() 同样有 16KB 上限，且非 plain object 拒绝
  const jsonBig = await route(panel, 'POST', '/fish/actions/notify/resume').handler({ headers: h.headers, json: async () => ({ site: 'douyin', pad: 'x'.repeat(20000) }) }, fakeRes())
  assert.equal(jsonBig.code, 'INVALID_INPUT')
  assert.match(jsonBig.message, /过长/)
  const jsonOk = await route(panel, 'POST', '/fish/actions/notify/resume').handler({ headers: h.headers, json: async () => ({ site: 'douyin' }) }, fakeRes())
  assert.equal(jsonOk.ok, true)
  // 路径对照：req.body 的既有走法仍然正常（字符串 body）
  const strRes = await postRaw(panel, '/fish/actions/notify/resume', '{"site":"douyin"}')
  assert.equal(strRes.ret.ok, true)
})

// ───────────────────────── 6. 静态面板纯函数渲染 ─────────────────────────

test('client/core.js：十页均可从 mock 渲染出中文标题且非空', () => {
  const core = loadCore()
  assert.equal(core.PAGES.length, 10)
  assert.deepEqual(JSON.parse(JSON.stringify(core.PAGES.map((p) => p.id))), PAGE_IDS)
  assert.deepEqual(JSON.parse(JSON.stringify(core.PAGES.map((p) => p.title))), PAGE_IDS.map((id) => PAGE_TITLES[id]))
  const st = loadFixtureState()
  for (const id of PAGE_IDS) {
    const tree = core.renderPage(id, st, {})
    const text = core.collectText(tree)
    assert.ok(text.includes(PAGE_TITLES[id]), `${id} 缺标题`)
    assert.ok(text.length > 120, `${id} 渲染内容过少（${text.length}）`)
    assert.equal(tree.attrs['data-page'], id)
    assert.equal(core.hasUnsafeHtmlField(tree), false, `${id} 含 innerHTML`)
    for (const attrs of core.collectAttrs(tree)) {
      assert.equal(Object.hasOwn(attrs, 'innerHTML'), false)
      assert.equal(Object.hasOwn(attrs, 'onerror'), false)
      assert.equal(Object.hasOwn(attrs, 'onclick'), false)
    }
  }
})

test('client/core.js：未找到页面 / 加载中 / 出错 / 缺页数据都有友好提示', () => {
  const core = loadCore()
  const st = loadFixtureState()
  assert.ok(core.collectText(core.renderPage('nope', st, {})).includes('未找到页面'))
  assert.ok(core.collectText(core.renderPage('overview', null, { status: 'loading' })).includes('正在读取面板数据'))
  assert.ok(core.collectText(core.renderPage('overview', st, { status: 'loading' })).includes('正在读取面板数据'))
  const err = core.renderPage('shares', st, { status: 'error', error: 'HTTP 500' })
  assert.ok(core.collectText(err).includes('读取面板数据失败'))
  assert.ok(core.collectText(err).includes('HTTP 500'))
  const partial = { ...st }
  delete partial.social
  assert.ok(core.collectText(core.renderPage('social', partial, {})).includes('还没有数据'))
})

test('client/core.js：审批 / 确认 / 暂停恢复按钮只在主人面板出现', () => {
  const core = loadCore()
  const owner = loadFixtureState()
  const collectActions = (tree) => {
    const out = []
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (Array.isArray(n)) { n.forEach(walk); return }
      const a = n.attrs || {}
      if (a['data-action']) out.push(`${a['data-action']}:${a['data-id'] || a['data-site'] || ''}:${a['data-accept'] || ''}`)
      if (n.children) walk(n.children)
    }
    walk(tree)
    return out
  }
  assert.equal(core.canApprove(owner), true)
  const ownerActions = [
    ...collectActions(core.renderPage('shares', owner, {})),
    ...collectActions(core.renderPage('diagnostics', owner, {})),
  ]
  assert.ok(ownerActions.includes('share.decide:sh-001:true'))
  assert.ok(ownerActions.includes('share.decide:sh-001:false'))
  assert.ok(ownerActions.includes('share.decide:sh-002:true'))
  assert.ok(ownerActions.includes('notify.pause:bili:'))
  assert.ok(ownerActions.includes('notify.resume:douyin:'))
  // 非主人 / 非面板：不出现任何动作按钮
  for (const viewer of [
    { role: 'member', via: 'panel', panel: true, canApprove: false },
    { role: 'guest', via: 'panel', panel: true, canApprove: false },
    { role: 'owner', via: 'chat', panel: false, canApprove: false },
    { role: 'owner', via: 'panel', panel: false, canApprove: false },
    { role: 'owner', via: 'panel', panel: true, canApprove: false },
  ]) {
    const st = loadFixtureState({ viewer })
    assert.equal(core.canApprove(st), false)
    for (const id of PAGE_IDS) {
      const tree = core.renderPage(id, st, {})
      const acts = collectActions(tree)
      assert.deepEqual(acts, [], `${id} 在 viewer=${JSON.stringify(viewer)} 下出现了动作按钮：${acts.join(',')}`)
      const text = core.collectText(tree)
      if (id === 'shares' || id === 'diagnostics') assert.ok(text.includes('审批与确认按钮不显示'), `${id} 缺只读提示`)
    }
  }
})

test('client/core.js：平台文本只作文本节点，恶意标题/链接不能变成标签或 javascript: 链接', () => {
  const core = loadCore()
  const st = loadFixtureState()
  const shares = core.renderPage('shares', st, {})
  const text = core.collectText(shares)
  assert.ok(text.includes('<img src=x onerror=alert(1)> 测试标题'), '恶意标题应原样作为文本出现')
  assert.equal(core.hasUnsafeHtmlField(shares), false)
  const attrs = core.collectAttrs(shares)
  const hrefs = attrs.map((a) => a.href).filter(Boolean)
  assert.ok(hrefs.length >= 1)
  for (const href of hrefs) assert.ok(/^https?:\/\//.test(href), `出现非 http(s) 链接：${href}`)
  assert.equal(hrefs.some((h) => h.startsWith('javascript:')), false)
  // 节点 tag 只允许白名单，且不存在 script/iframe/style
  const tags = new Set()
  const walk = (n) => {
    if (!n || typeof n !== 'object') return
    if (Array.isArray(n)) { n.forEach(walk); return }
    if (n.tag) tags.add(n.tag)
    if (n.children) walk(n.children)
  }
  walk(shares)
  for (const t of tags) assert.ok(['#text', 'a', 'button', 'code', 'div', 'em', 'h2', 'h3', 'li', 'p', 'section', 'span', 'strong', 'table', 'tbody', 'td', 'th', 'thead', 'tr', 'ul'].includes(t), `意外标签 ${t}`)
  // safeHref 校验
  assert.equal(core.safeHref('https://example.test/a'), 'https://example.test/a')
  assert.equal(core.safeHref('javascript:alert(1)'), '')
  assert.equal(core.safeHref('https://example.test/"><script>'), '')
  assert.equal(core.safeHref('data:text/html,x'), '')
  assert.equal(core.safeHref(''), '')
})

test('client/core.js：加载中 / 空数据时各页有可读文案', () => {
  const core = loadCore()
  const empty = {
    ok: true, generatedAt: NOW, app: { name: '鱼游记', version: '0.1.0', license: 'CC-BY-NC-SA-4.0' },
    viewer: { role: 'owner', via: 'panel', panel: true, canApprove: true },
    pages: [], warnings: [],
    overview: { title: '总览', summary: [], health: [], switches: [], capabilities: [], capabilitySummary: {}, alerts: [] },
    accounts: { title: '账号管理', items: [], qq: {}, config: [] },
    interests: { title: '兴趣作息', topics: [], sources: {}, scores: [], plan: { windows: [], quiet: {} }, config: [] },
    dm: { title: '私信与跨平台聊天', switches: [], fallback: {}, channels: [], recent: [], config: [] },
    understand: { title: '视频理解与模型设置', models: [], depths: [], frames: [], config: [] },
    shares: { title: '分享与推送', pending: [], recent: [], quota: {}, config: [] },
    social: { title: '关注收藏', follows: [], interactions: [], counts: {}, available: true },
    journal: { title: '冲浪日记与记忆', entries: [], scopes: {}, total: 0, memory: {} },
    permissions: { title: '权限管理', capabilities: [], ranks: [], quotas: [], bindings: [], groups: [], owner: {}, config: [] },
    diagnostics: { title: '操作记录与故障诊断', summary: null, recent: [], notices: {}, pauses: {}, capabilities: [], warnings: [], exportAvailable: false },
  }
  for (const id of PAGE_IDS) {
    const tree = core.renderPage(id, empty, {})
    const text = core.collectText(tree)
    assert.ok(text.includes(PAGE_TITLES[id]), id)
    assert.ok(text.length > 40, `${id} 空态文案过少`)
  }
})

// ───────────────────────── 7. 无构建 / 无外网 / 无 innerHTML ─────────────────────────

test('client/core.js 迁移区：主人可见预演/迁移/回滚；迁移与回滚需二次确认；非主人不渲染按钮；无 migrate 时降级提示', () => {
  const core = loadCore()
  const fixture = loadFixtureState()
  const withMig = JSON.parse(JSON.stringify(fixture))
  withMig.migrate = {
    checked: true, found: true, running: false, applied: false, error: null, surfDir: 'E:/old/surf', hint: '',
    report: { exists: true, surfDir: 'E:/old/surf', journal: { accounts: 2, history: 5, pending: 1, deliveries: 1 }, frames: 3, profiles: [{ site: '抖音' }], settings: { keys: ['robot'] } },
  }
  const text = core.collectText(core.renderPage('diagnostics', withMig, {}))
  assert.ok(text.includes('旧数据迁移'))
  assert.ok(text.includes('账号日记：2 个账号，历史 5 条'))
  assert.ok(text.includes('帧图片：3 张'))
  const attrs = core.collectAttrs(core.renderPage('diagnostics', withMig, {})).filter((a) => a && typeof a['data-action'] === 'string')
  const byAction = Object.fromEntries(attrs.map((a) => [a['data-action'], a]))
  assert.ok(byAction['migrate.dryrun'], '应有预演按钮')
  assert.equal(byAction['migrate.dryrun']['data-confirm'], undefined, '预演不需要二次确认')
  assert.ok(String(byAction['migrate.apply']['data-confirm'] || '').includes('备份'), '迁移确认文案要说明先备份')
  assert.equal(byAction['migrate.apply']['data-sure'], 'true')
  assert.ok(String(byAction['migrate.rollback']['data-confirm'] || '').includes('回滚'))
  assert.equal(byAction['migrate.rollback']['data-sure'], 'true')

  const member = JSON.parse(JSON.stringify(withMig))
  member.viewer = { role: 'member', via: 'panel', panel: true, canApprove: false }
  const memberAttrs = core.collectAttrs(core.renderPage('diagnostics', member, {})).filter((a) => a && typeof a['data-action'] === 'string')
  assert.equal(memberAttrs.some((a) => String(a['data-action']).startsWith('migrate.')), false, '非主人不渲染迁移按钮')

  // mock.js 还没有 migrate 字段：必须安全降级，不能抛错
  const plain = core.renderPage('diagnostics', fixture, {})
  assert.ok(core.collectText(plain).includes('旧数据迁移'))
  assert.ok(core.collectText(plain).includes('迁移服务尚未就绪'))
})

test('client/ 静态文件齐全、无构建依赖、无外部资源引用、无 innerHTML', () => {
  const files = readdirSync(CLIENT).sort()
  for (const need of ['index.html', 'app.js', 'core.js', 'style.css', 'mock.js', 'boot.js']) assert.ok(files.includes(need), `缺少 client/${need}`)
  assert.equal(existsSync(join(ROOT, 'client', 'node_modules')), false)
  assert.equal(existsSync(join(ROOT, 'client', 'package.json')), false)
  const html = readFileSync(join(CLIENT, 'index.html'), 'utf8')
  const css = readFileSync(join(CLIENT, 'style.css'), 'utf8')
  const coreJs = readFileSync(join(CLIENT, 'core.js'), 'utf8')
  const appJs = readFileSync(join(CLIENT, 'app.js'), 'utf8')
  const mockJs = readFileSync(join(CLIENT, 'mock.js'), 'utf8')
  const bootJs = readFileSync(join(CLIENT, 'boot.js'), 'utf8')
  // 无外网请求
  for (const [name, src] of [['index.html', html], ['style.css', css], ['core.js', coreJs], ['app.js', appJs], ['mock.js', mockJs], ['boot.js', bootJs]]) {
    assert.equal(/<script[^>]+src\s*=\s*["']https?:/i.test(src), false, `${name} 引用了外部脚本`)
    assert.equal(/<link[^>]+href\s*=\s*["']https?:/i.test(src), false, `${name} 引用了外部样式`)
    assert.equal(/@import/i.test(src), false, `${name} 含 @import`)
    assert.equal(/url\(\s*["']?https?:/i.test(src), false, `${name} 含外部 url()`)
    assert.equal(/fonts\.googleapis|cdn\.jsdelivr|unpkg\.com|cdnjs/i.test(src), false, `${name} 含 CDN 域名`)
    assert.equal(/https?:\/\//i.test(src) && name !== 'mock.js' && name !== 'core.js' && name !== 'app.js' && name !== 'boot.js', false, `${name} 不应含外链`)
  }
  // 只有 mock.js 的假数据链接与注释里的上游署名可含 http
  const nonComment = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '')
  assert.equal(/https?:\/\//i.test(nonComment(html)), false)
  assert.equal(/https?:\/\//i.test(nonComment(css)), false)
  assert.equal(/https?:\/\//i.test(nonComment(appJs)), false)
  assert.equal(/https?:\/\//i.test(nonComment(coreJs)), false)
  assert.equal(/https?:\/\//i.test(nonComment(bootJs)), false)
  // 不用 innerHTML / outerHTML / insertAdjacentHTML / document.write / eval
  for (const [name, src] of [['core.js', coreJs], ['app.js', appJs], ['mock.js', mockJs], ['boot.js', bootJs]]) {
    assert.equal(/innerHTML|outerHTML|insertAdjacentHTML|document\.write|eval\(|new Function/.test(nonComment(src)), false, `${name} 含不安全的 DOM/求值 API`)
    assert.equal(/\.on\w+\s*=/.test(nonComment(src)), false, `${name} 直接赋值事件属性`)
  }
  // app.js 使用 textContent / createElement
  assert.ok(appJs.includes('textContent'))
  assert.ok(appJs.includes('createElement'))
  // index.html 无内联脚本
  assert.equal(/<script(?![^>]*\bsrc=)[^>]*>/i.test(html), false, 'index.html 不应有内联脚本')
  assert.equal(/\son[a-z]+\s*=\s*["']/i.test(html), false, 'index.html 不应有内联事件')
  // 只引用本地相对路径
  const srcs = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(srcs, ['./core.js', './mock.js', './boot.js', './app.js'])
  const hrefs = [...html.matchAll(/<link[^>]+href="([^"]+)"/g)].map((m) => m[1])
  assert.deepEqual(hrefs, ['./style.css'])
})

test('client/app.js 在轻量 DOM 模拟下可挂载十页并处理动作二次确认（纯内存）', () => {
  // 极简 DOM 模拟：只实现 app.js 用到的接口，验证 textContent/createElement 路径
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, listeners: {}, parentNode: null, hidden: false,
      _text: '', get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text },
      set textContent(v) { this._text = String(v); this.children = [] },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c },
      insertBefore(c, ref) { c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c },
      get firstChild() { return this.children[0] || null },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) },
      focus() {},
      closest(sel) {
        const m = /^\[([a-z-]+)\]$/.exec(sel)
        let cur = this
        while (cur) {
          if (m && cur.getAttribute && cur.getAttribute(m[1]) !== null) return cur
          cur = cur.parentNode
        }
        return null
      },
    }
    return node
  }
  const byId = {}
  const mk = (id, tag = 'div') => { const n = makeNode(tag); n.attrs.id = id; byId[id] = n; return n }
  mk('nav', 'nav'); mk('app', 'main'); mk('banner'); mk('toast'); mk('mode-badge', 'span'); mk('refresh-btn', 'button')
  const rootDoc = makeNode('document')
  const doc = {
    readyState: 'complete',
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => { const n = makeNode('#text'); n._text = String(t); return n },
    createDocumentFragment: () => makeNode('#fragment'),
    getElementById: (id) => byId[id] || null,
    querySelector: () => null,
    addEventListener: (t, fn) => rootDoc.addEventListener(t, fn),
  }
  const sandbox = {
    document: doc,
    location: { hash: '#/overview' },
    addEventListener: () => {},
    confirm: () => { throw new Error('不应使用浏览器 confirm') },
    fetch: () => { throw new Error('演示数据不应发起网络请求') },
    console,
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  vm.runInContext(readFileSync(join(CLIENT, 'core.js'), 'utf8'), sandbox, { filename: 'client/core.js' })
  vm.runInContext(readFileSync(join(CLIENT, 'mock.js'), 'utf8'), sandbox, { filename: 'client/mock.js' })
  vm.runInContext(readFileSync(join(CLIENT, 'boot.js'), 'utf8'), sandbox, { filename: 'client/boot.js' })
  vm.runInContext(readFileSync(join(CLIENT, 'app.js'), 'utf8'), sandbox, { filename: 'client/app.js' })
  const app = sandbox.FishPanelApp
  assert.ok(app, 'app.js 应导出 FishPanelApp')
  assert.equal(app.ui.mode, 'mock')
  assert.equal(app.ui.page, 'overview')
  assert.equal(byId['mode-badge'].textContent.includes('演示数据'), true)
  // 十页 + 末尾「设置」直达入口
  assert.equal(byId['nav'].children.length, 11)
  assert.equal(byId['nav'].children[10].attrs['data-open-settings'], '1')
  const appText = byId['app'].textContent
  assert.ok(appText.includes('总览'))
  assert.ok(appText.includes('平台健康'))
  // 切到分享页：主人面板出现确认按钮；点击后进入二次确认（不发请求）
  app.go('shares')
  assert.ok(byId['app'].textContent.includes('分享与推送'))
  const clickHandlers = rootDoc.listeners.click || []
  assert.ok(clickHandlers.length >= 1)
  const fakeTarget = (attrs) => ({ closest: (sel) => { const m = /^\[([a-z-]+)\]$/.exec(sel); if (!m) return null; return Object.prototype.hasOwnProperty.call(attrs, m[1]) ? { getAttribute: (k) => (k in attrs ? attrs[k] : null), textContent: '同意分享' } : null } })
  clickHandlers[0]({ target: fakeTarget({ 'data-action': 'share.decide', 'data-id': 'sh-001', 'data-accept': 'true', 'data-confirm': '同意分享这条视频？' }) })
  assert.ok(app.ui.pending, '应进入二次确认')
  assert.equal(app.ui.pending.action, 'share.decide')
  assert.deepEqual(JSON.parse(JSON.stringify(app.ui.pending.payload)), { id: 'sh-001', accept: true })
  assert.ok(byId['app'].textContent.includes('同意分享这条视频？'))
  app.submitPending()
  assert.equal(app.ui.pending, null)
  assert.equal(app.ui.mode, 'mock')
  assert.ok(String(byId['banner'].textContent).includes('演示数据'))
  // 切换到非主人视图后按钮消失
  app.ui.state = loadFixtureState({ viewer: { role: 'member', via: 'panel', panel: true, canApprove: false } })
  app.go('shares')
  assert.equal(byId['app'].textContent.includes('审批与确认按钮不显示'), true)
  assert.equal(app.ui.state.viewer.canApprove, false)
})

test('client/app.js 跟随 AuraBot 主题：只收 aurabot:theme，只写像颜色的值，来源要同源或父窗口', () => {
  const props = {}
  const attrs = {}
  const root = { style: { setProperty: (k, v) => { props[k] = v } }, setAttribute: (k, v) => { attrs[k] = v } }
  const listeners = {}
  const parent = {}
  const doc = {
    readyState: 'complete', documentElement: root,
    createElement: () => ({ appendChild() {}, setAttribute() {}, addEventListener() {}, style: {} }),
    createTextNode: () => ({}), createDocumentFragment: () => ({ appendChild() {} }),
    getElementById: () => null, querySelector: () => null, addEventListener() {},
  }
  const sandbox = {
    document: doc, parent, console,
    location: { hash: '', href: 'http://127.0.0.1:4560/fish/panel/?mode=dark', origin: 'http://127.0.0.1:4560' },
    addEventListener: (t, fn) => { listeners[t] = fn },
  }
  sandbox.globalThis = sandbox
  vm.createContext(sandbox)
  for (const f of ['core.js', 'mock.js', 'app.js']) vm.runInContext(readFileSync(join(CLIENT, f), 'utf8'), sandbox, { filename: 'client/' + f })
  assert.equal(attrs['data-mode'], 'dark', 'URL 里的 mode 先定深浅')
  assert.equal(typeof listeners.message, 'function')
  const send = (data, origin, source) => listeners.message({ data, origin, source })
  // 陌生来源（既不同源也不是父窗口）不理
  send({ type: 'aurabot:theme', mode: 'light', colors: { canvas: '#000000' } }, 'https://evil.test', {})
  assert.equal(props['--canvas'], undefined)
  assert.equal(attrs['data-mode'], 'dark')
  // 别的消息类型不理
  send({ type: 'other', colors: { canvas: '#000000' } }, 'http://127.0.0.1:4560', parent)
  assert.equal(props['--canvas'], undefined)
  // 父窗口发来：颜色写入，非颜色/非白名单键丢掉
  send({ type: 'aurabot:theme', mode: 'light', colors: {
    canvas: '#F4F3EC', accFill: 'rgb(102, 88, 212)', ink: 'red;}body{display:none', sub: 'url(https://x/a.png)',
    dim: 12, evil: '#fff', okBg: ' #DEF4EC ',
  } }, 'http://0.0.0.0:5140', parent)
  assert.equal(attrs['data-mode'], 'light')
  assert.equal(props['--canvas'], '#F4F3EC')
  assert.equal(props['--acc-fill'], 'rgb(102, 88, 212)')
  assert.equal(props['--ok-bg'], '#DEF4EC')
  for (const k of ['--ink', '--sub', '--dim', '--evil']) assert.equal(props[k], undefined, k + ' 不应被写入')
})

test('H2 客户端 live 模式：写动作 POST 带 x-fish-panel-token（取自 __FISH_BOOT__.token）；GET /state 不带令牌', async () => {
  const makeNode = (tag) => {
    const node = {
      tagName: tag.toUpperCase(), children: [], attrs: {}, listeners: {}, parentNode: null, hidden: false,
      _text: '', get textContent() { return this.children.length ? this.children.map((c) => c.textContent).join('') : this._text },
      set textContent(v) { this._text = String(v); this.children = [] },
      setAttribute(k, v) { this.attrs[k] = String(v) },
      getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null },
      appendChild(c) { c.parentNode = this; this.children.push(c); return c },
      removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c },
      insertBefore(c, ref) { c.parentNode = this; const i = ref ? this.children.indexOf(ref) : -1; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c },
      get firstChild() { return this.children[0] || null },
      addEventListener(type, fn) { (this.listeners[type] = this.listeners[type] || []).push(fn) },
      focus() {},
      closest(sel) {
        const m = /^\[([a-z-]+)\]$/.exec(sel)
        let cur = this
        while (cur) {
          if (m && cur.getAttribute && cur.getAttribute(m[1]) !== null) return cur
          cur = cur.parentNode
        }
        return null
      },
    }
    return node
  }
  const byId = {}
  const mk = (id, tag = 'div') => { const n = makeNode(tag); n.attrs.id = id; byId[id] = n; return n }
  mk('nav', 'nav'); mk('app', 'main'); mk('banner'); mk('toast'); mk('mode-badge', 'span'); mk('refresh-btn', 'button')
  const rootDoc = makeNode('document')
  const doc = {
    readyState: 'complete',
    createElement: (tag) => makeNode(tag),
    createTextNode: (t) => { const n = makeNode('#text'); n._text = String(t); return n },
    createDocumentFragment: () => makeNode('#fragment'),
    getElementById: (id) => byId[id] || null,
    querySelector: () => null,
    addEventListener: (t, fn) => rootDoc.addEventListener(t, fn),
  }
  const calls = []
  const sandbox = {
    document: doc,
    location: { hash: '#/shares' },
    addEventListener: () => {},
    confirm: () => { throw new Error('不应使用浏览器 confirm') },
    console,
  }
  sandbox.globalThis = sandbox
  const state = loadFixtureState()
  sandbox.__FISH_BOOT__ = {
    mode: 'live', apiBase: '/aurabot/api/ext/fish/i/main/fish', state, loadedAt: state.generatedAt,
    token: 'pt_client_token_123',
  }
  sandbox.fetch = (url, opts) => {
    calls.push([url, opts])
    return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, kind: 'share.decide', state: 'accepted' }) })
  }
  vm.createContext(sandbox)
  vm.runInContext(readFileSync(join(CLIENT, 'core.js'), 'utf8'), sandbox, { filename: 'client/core.js' })
  vm.runInContext(readFileSync(join(CLIENT, 'app.js'), 'utf8'), sandbox, { filename: 'client/app.js' })
  const app = sandbox.FishPanelApp
  assert.equal(app.ui.mode, 'live')
  const clickHandlers = rootDoc.listeners.click || []
  assert.ok(clickHandlers.length >= 1)
  const fakeTarget = (attrs) => ({ closest: (sel) => { const m = /^\[([a-z-]+)\]$/.exec(sel); if (!m) return null; return Object.prototype.hasOwnProperty.call(attrs, m[1]) ? { getAttribute: (k) => (k in attrs ? attrs[k] : null), textContent: '同意分享' } : null } })
  clickHandlers[0]({ target: fakeTarget({ 'data-action': 'share.decide', 'data-id': 'sh-001', 'data-accept': 'true', 'data-confirm': '同意分享这条视频？' }) })
  assert.ok(app.ui.pending, '应进入二次确认')
  app.submitPending()
  for (let i = 0; i < 20 && !calls.some(([, o]) => o && o.method === 'POST'); i += 1) await new Promise((r) => setTimeout(r, 5))
  const postCall = calls.find(([, opts]) => opts && opts.method === 'POST')
  assert.ok(postCall, '应发起 POST')
  assert.equal(postCall[1].headers['x-fish-panel-token'], 'pt_client_token_123')
  for (let i = 0; i < 20 && !calls.some(([, o]) => o && o.method === 'GET'); i += 1) await new Promise((r) => setTimeout(r, 5))
  const getCall = calls.find(([, opts]) => opts && opts.method === 'GET')
  assert.ok(getCall, '提交成功后应静默刷新状态')
  assert.equal(Object.prototype.hasOwnProperty.call(getCall[1].headers, 'x-fish-panel-token'), false)
})

// ───────────────────────── 扫码 / 窗口登录 ─────────────────────────

const PNG = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg=='

function fakeAccounts(log) {
  return {
    async openLogin(site) { log.push(['open', site]); return site === 'bili' ? { site: 'bili', state: 'pending', ticket: '7c9e6679-7425-40de-944b-e07fc1f90ae7', message: '请用 B 站手机客户端扫码登录。' } : { site: 'douyin', state: 'pending', ticket: 'douyin', windowOpen: true, message: '请在弹出的窗口登录。', cookie: 'sessionid=abc' } },
    async checkLogin(ticket) { log.push(['check', ticket]); return { ok: true, state: 'pending', site: 'bili', ticket, qr: PNG, message: '请扫码', secret: 'x' } },
    async cancelLogin(ticket) { log.push(['cancel', ticket]); return { ok: true, state: 'cancelled', message: '已取消登录。' } },
  }
}

test('登录路由：打开 / 轮询带二维码 / 取消；只放行白名单字段', async () => {
  const log = []
  const { panel } = makePanel({ accounts: fakeAccounts(log) })
  const open = await post(panel, '/fish/actions/login/open', { site: 'bili' })
  assert.equal(open.ok, true)
  assert.equal(open.kind, 'login.open')
  assert.equal(open.site, 'bili')
  assert.equal(open.loginId, '7c9e6679-7425-40de-944b-e07fc1f90ae7')
  const chk = await post(panel, '/fish/actions/login/check', { loginId: open.loginId })
  assert.equal(chk.qr, PNG)
  assert.equal(chk.secret, undefined)
  const dy = await post(panel, '/fish/actions/login/open', { site: 'douyin' })
  assert.equal(dy.windowOpen, true)
  assert.equal(dy.cookie, undefined)
  assert.equal(JSON.stringify(dy).includes('sessionid'), false)
  const cancel = await post(panel, '/fish/actions/login/cancel', { loginId: open.loginId })
  assert.equal(cancel.state, 'cancelled')
  assert.deepEqual(log.map((x) => x[0]), ['open', 'check', 'open', 'cancel'])
})

test('登录路由：非法站点 / 票据 / 非 PNG 二维码 / 缺令牌都拒绝', async () => {
  const log = []
  const acc = fakeAccounts(log)
  acc.checkLogin = async (ticket) => ({ ok: true, state: 'pending', ticket, qr: 'data:text/html;base64,PHNjcmlwdD4=' })
  const { panel } = makePanel({ accounts: acc })
  const badSite = await post(panel, '/fish/actions/login/open', { site: 'weibo' })
  assert.equal(badSite.ok, false)
  const badTicket = await post(panel, '/fish/actions/login/check', { loginId: '../../etc' })
  assert.equal(badTicket.ok, false)
  const noPng = await post(panel, '/fish/actions/login/check', { loginId: 'abc' })
  assert.equal(noPng.qr, undefined)
  const { out } = await postRaw(panel, '/fish/actions/login/open', { site: 'bili' }, { headers: {} })
  assert.equal(out.status, 403)
  assert.deepEqual(log, [])
})

test('账号卡片：主人面板显示登录按钮，非主人不显示', () => {
  const core = loadCore()
  const base = { viewer: { role: 'owner', panel: true, canApprove: true }, accounts: { items: [{ site: 'bili', label: 'B 站', stateText: '未登录', tone: 'warn' }, { site: 'douyin', label: '抖音', stateText: '已登录', tone: 'ok' }] } }
  const html = JSON.stringify(core.renderPage('accounts', base, { status: 'ready' }))
  assert.ok(html.includes('绑定 B 站 App'))
  assert.ok(html.includes('\"data-login-site\":\"biliapp\"'), 'B 站按钮直接走 App 绑定')
  assert.ok(html.includes('重新扫码登录'))
  assert.ok(html.includes('data-login-site'))
  assert.ok(html.includes('data-login-verify'))
  const guest = JSON.stringify(core.renderPage('accounts', { ...base, viewer: { role: 'member' } }, { status: 'ready' }))
  assert.equal(guest.includes('data-login-site'), false)
  assert.equal(guest.includes('data-login-verify'), false)
})

test('v1.1 检查登录状态路由：只放行白名单字段；show 路由转给 showLoginWindow', async () => {
  const log = []
  const acc = fakeAccounts(log)
  acc.verifyLogin = async (site) => { log.push(['verify', site]); return { ok: true, site, state: 'ok', message: '登录着，账号「小鱼」。', nickname: '小鱼', checkedAt: 5, cookie: 'SESSDATA=x' } }
  acc.showLoginWindow = async (site) => { log.push(['show', site]); return { ok: true } }
  const { panel } = makePanel({ accounts: acc })
  const v = await post(panel, '/fish/actions/login/verify', { site: 'bili' })
  assert.equal(v.ok, true)
  assert.equal(v.kind, 'login.verify')
  assert.equal(v.state, 'ok')
  assert.equal(v.nickname, '小鱼')
  assert.equal(JSON.stringify(v).includes('SESSDATA'), false)
  const s = await post(panel, '/fish/actions/login/show', { site: 'douyin' })
  assert.equal(s.ok, true)
  const bad = await post(panel, '/fish/actions/login/verify', { site: 'weibo' })
  assert.equal(bad.ok, false)
  const { out } = await postRaw(panel, '/fish/actions/login/verify', { site: 'bili' }, { headers: {} })
  assert.equal(out.status, 403)
  assert.deepEqual(log.map((x) => x.join(':')), ['verify:bili', 'show:douyin'])
})
test('页内按钮不被页面容器的 data-page 吞掉：检查登录状态会发 POST /actions/login/verify', async () => {
  const rootDoc = { listeners: {} }
  const nodes = {}
  const doc = {
    readyState: 'complete',
    addEventListener: (ev, fn) => { (rootDoc.listeners[ev] ||= []).push(fn) },
    getElementById: () => null,
    querySelector: () => null,
    createElement: () => ({ appendChild() {}, setAttribute() {}, addEventListener() {}, style: {} }),
    createTextNode: (t) => ({ t }),
  }
  void nodes
  const calls = []
  const sandbox = { document: doc, location: { hash: '#/accounts' }, addEventListener: () => {}, console }
  sandbox.globalThis = sandbox
  const state = loadFixtureState()
  sandbox.__FISH_BOOT__ = { mode: 'live', apiBase: '/aurabot/api/ext/fish/i/main/fish', state, loadedAt: state.generatedAt, token: 'pt_x' }
  sandbox.fetch = (url, opts) => { calls.push([url, opts]); return Promise.resolve({ ok: true, status: 200, json: () => Promise.resolve({ ok: true, kind: 'login.verify', state: 'ok', message: '登录着。' }) }) }
  vm.createContext(sandbox)
  vm.runInContext(readFileSync(join(CLIENT, 'core.js'), 'utf8'), sandbox, { filename: 'client/core.js' })
  vm.runInContext(readFileSync(join(CLIENT, 'app.js'), 'utf8'), sandbox, { filename: 'client/app.js' })
  const click = (rootDoc.listeners.click || [])[0]
  assert.ok(click)
  // 模拟真实 DOM：按钮在 <section data-page="accounts"> 里，closest 能匹配到祖先上的 [data-page]
  const attrs = { 'data-login-verify': 'bili' }
  const ancestors = { '[data-page]': { getAttribute: () => 'accounts' } }
  const btn = { disabled: false, textContent: '检查登录状态', getAttribute: (k) => (k in attrs ? attrs[k] : null) }
  const target = { closest: (sel) => (sel === '[data-login-verify]' ? btn : ancestors[sel] || null) }
  click({ target })
  for (let i = 0; i < 40 && !calls.length; i += 1) await new Promise((r) => setTimeout(r, 5))
  assert.ok(calls.length, '应发出请求')
  assert.match(calls[0][0], /\/actions\/login\/verify$/)
  assert.equal(JSON.parse(calls[0][1].body).site, 'bili')
})
test('v13 面板文案：老设置折叠、键名不露、能力按平台分组、提醒说人话', async () => {
  const core = loadCore()

  const st = {
    viewer: { role: 'owner', panel: true, canApprove: true },
    permissions: { config: [{ key: 'write', label: '能不能动号', kind: 'flag', value: false }, { key: 'auto', label: '每日自动浏览（老设置）', kind: 'flag', value: true, legacy: true }], ranks: [{ key: 'groupQueryRank', label: '看视频最低等级', value: 1 }], quotas: [] },
    overview: { capabilities: [{ site: 'bili', siteLabel: 'B 站', action: 'like', supported: true, label: '可用' }, { site: 'bili', siteLabel: 'B 站', action: 'coin', supported: false, label: '平台不支持' }] },
  }
  const perm = core.renderPage('permissions', st, {})
  const text = core.collectText(perm)
  assert.equal(text.includes('groupQueryRank'), false)
  assert.ok(text.includes('旧版留下的设置（1 项'))
  assert.ok(JSON.stringify(perm).includes('"tag":"details"'))
  const ov = core.collectText(core.renderPage('overview', st, {}))
  assert.ok(ov.includes('能做 1 件 · 做不了 1 件'))
})

test('关注收藏页最上面是「动手记录」：新的在前、脱敏、失败标出来、链接可点', async () => {
  const f = makeFakes()
  f.state.db.autoact = { log: [
    { at: NOW - 60000, site: 'bili', title: '做饭视频', author: '阿鱼', url: 'https://www.bilibili.com/video/BV1ab411c7de', actions: [{ action: 'like', ok: true }, { action: 'comment', ok: true }], comment: '翻锅太帅了 SESSDATA=abc123', why: '手法利落' },
    { at: NOW - 1000, site: 'douyin', title: '跳舞视频', url: 'https://www.douyin.com/video/7300000000000000001', actions: [{ action: 'replyComment', ok: false, code: 'RATE_LIMITED' }], replyTo: { from: '小鱼崽', text: '你酸了就直说' }, comment: '哈哈被你发现了', why: '接得住' },
  ] }
  const panel = createPanel({ runtime: f.runtime })
  const st = await panel.state()
  const log = st.social.actLog
  assert.equal(log.length, 2)
  assert.equal(log[0].title, '跳舞视频', '新的在前')
  assert.equal(log[0].actions[0].ok, false)
  assert.equal(log[0].replyTo.from, '小鱼崽')
  assert.ok(!log[1].comment.includes('abc123'), '评论文本要脱敏')
  const core = loadCore()
  const tree = core.renderPage('social', st, {})
  const text = core.collectText(tree)
  assert.ok(text.indexOf('动手记录') < text.indexOf('我关注的人'), '动手记录在最上面')
  assert.ok(text.includes('回复评论「哈哈被你发现了」 没成（RATE_LIMITED）'))
  assert.ok(text.includes('小鱼崽回我：「你酸了就直说」'))
  assert.ok(text.includes('为什么：手法利落'))
  assert.ok(core.collectAttrs(tree).some((a) => a.href === 'https://www.bilibili.com/video/BV1ab411c7de'))
  assert.equal(core.hasUnsafeHtmlField(tree), false)
})
