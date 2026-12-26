/**
 * fix7 隐私端到端（离线、确定性）：真实 createApp + 假宿主 + 临时 dataDir（真实 fish.json / audit.ndjson）。
 * 入口：分享草稿/提醒/确认、待办单与 recordAttempt、平台私信入站、QQ 私聊/群聊近期记忆、降级话术、重启收口。
 * 七面逐一排查：落盘文件（fish.json 仅 jobs[*].exec 可保留执行原文）、audit、通知日志/宿主日志、
 * 宿主实际发出的消息、总线事件、panel.state()、工具/对外返回文本。
 * 样本全为明显伪造值（假手机号 13800138000）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync, readdirSync, statSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createApp } from '../lib/app.mjs'
import { EVENTS } from '../lib/core/bus.mjs'
import { hash12 } from '../lib/core/ids.mjs'
import { DEFAULTS, makeAppHost, callTool, ownerWhere, fakeBiliApp } from './helpers/app-fixtures.mjs'
import { fakeClock, tempDir } from './helpers/fakes.mjs'

// ── 样本（全部是假凭据/假手机号/假私信正文；任何一面都不应出现原文） ─────────────────────
const TOKEN_Q = 'TokenE2E7qX9aZ'
const BACKTICK_Q = 'backtickLeak_7bQ'
const BRACE_Q = 'braceLeak_7cR'
const ESC_JSON_Q = 'escJsonLeak_7dS'
const SESS_D = 'sessLeakDouble_7eT'
const SESS_T = 'sessLeakTriple_7fU'
const SESS_G = 'sessLeakGroup_7gV'
const COOKIE_V = 'cookieHeaderLeak_7hW'
const AUTH_V = 'BearerAuthLeak_7iX.payload.signature'
const PHONE = '13800138000'
const PEER_BODY = 'PEER_PRIVATE_BODY_7jY'
const PEER_TEXT = `${PEER_BODY} 我的 Cookie: ${COOKIE_V} 手机 ${PHONE}`
const SAMPLES = [TOKEN_Q, BACKTICK_Q, BRACE_Q, ESC_JSON_Q, SESS_D, SESS_T, SESS_G, COOKIE_V, AUTH_V, PHONE, PEER_BODY]

const OWNER_ACTOR = Object.freeze({ owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' })

function safeJson(value) {
  try {
    return JSON.stringify(value) ?? ''
  } catch {
    return String(value)
  }
}

function assertClean(label, value) {
  const text = typeof value === 'string' ? value : safeJson(value)
  for (const sample of SAMPLES) {
    assert.equal(text.includes(sample), false, `${label} 出现原文样本 ${sample}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

async function waitFor(fn, label, timeoutMs = 8000) {
  const started = Date.now()
  let lastError = null
  while (Date.now() - started < timeoutMs) {
    try {
      if (await fn()) return
    } catch (error) {
      lastError = error
    }
    await sleep(20)
  }
  throw new Error('超时等待：' + label + (lastError ? `（${lastError?.message || lastError}）` : ''))
}

function buildWorld(dir, overrides = {}) {
  const clock = fakeClock()
  const config = {
    ...DEFAULTS,
    platform: 'qq',
    instance: 'bot1',
    self: '555000',
    owner: '10001',
    groups: ['g1'],
    bili: '12345',
    biliOwner: '90001',
    douyin: false,
    quietStart: '00:00',
    quietEnd: '00:00',
    autoShare: true,
    requireOwnerConfirm: true,
    dmAutoReply: true,
    dmAutoSendVideo: false,
    fallbackEnabled: true,
    ...overrides,
  }
  const host = makeAppHost(config, {})
  host.dataDir = () => dir
  const runtime = createApp({ ctx: host.ctx, config, now: clock.now, biliApp: fakeBiliApp('12345', clock) })
  runtime.ctx = host.ctx
  const events = []
  for (const name of EVENTS) {
    runtime.bus.on(name, (payload) => {
      events.push({ event: name, json: safeJson(payload) })
    })
  }
  return { runtime, host, clock, config, events }
}

async function seedBiliOwner(runtime) {
  await runtime.store.transact((db) => {
    db.identities = {
      owners: ['10001'],
      bindings: [{ ownerId: '10001', site: 'bili', accountId: '90001', at: 1, method: 'test-fixture' }],
    }
    return true
  })
}

/** fish.json 去掉 jobs[*].exec（执行所需原文的唯一合法落点）后的深拷贝对象。 */
function fishWithoutExec(dir) {
  const db = JSON.parse(readFileSync(join(dir, 'fish.json'), 'utf8'))
  for (const job of Object.values(db.jobs || {})) {
    if (job && typeof job === 'object') delete job.exec
  }
  return db
}

function readAudit(dir) {
  const file = join(dir, 'audit.ndjson')
  if (!existsSync(file)) return ''
  return readFileSync(file, 'utf8')
}

function allRecentRows(db) {
  const rows = []
  const recent = db?.memory?.recent
  if (!recent || typeof recent !== 'object') return rows
  for (const bucket of Object.values(recent)) {
    if (Array.isArray(bucket)) rows.push(...bucket.filter((row) => row && typeof row === 'object'))
  }
  return rows
}

test('fix7 端到端：分享/待办/平台私信/QQ/降级/recordAttempt 七面均不残留原文（真实 createApp + dataDir）', async () => {
  const dir = tempDir('fish-fix7-privacy-')
  const w = buildWorld(dir, { write: true, reply: true })
  const { runtime, host, clock, events } = w
  await seedBiliOwner(runtime)
  await runtime.tools.register(host.ctx, runtime)

  // 假 B 站接口：私信回复只回假回执，不联网。
  let biliCalls = 0
  runtime.accounts.biliApp.sendMsg = async () => {
    biliCalls += 1
    return { ok: true, receipt: { id: 'mk-e2e-' + biliCalls, at: clock.now() } }
  }

  // ── 1) 分享：标题/作者/简介/封面/原因/提醒消息全带样本；视频 URL 也带 token[] ──────────────
  const draft = await runtime.sharecenter.offer({
    video: {
      site: 'bili',
      url: `https://www.bilibili.com/video/BV1aa411c7mA?token[]=${TOKEN_Q}`,
      title: `分享标题 电话 ${PHONE}`,
      author: `UP主 Cookie: ${COOKIE_V}`,
      summary: `简介 SESSDATA%253D${SESS_D} 和 token[]=${TOKEN_Q} 以及 Authorization: Bearer ${AUTH_V}`,
      cover: `https://i0.hdslb.com/a.jpg?token%5B%5D=${TOKEN_Q}&x=1`,
      duration: 120,
    },
    ownerId: '10001',
    scopeKey: 'scope-e2e',
    reason: `推荐理由 token=\`${BACKTICK_Q}\` token={${BRACE_Q}} SESSDATA%25253D${SESS_T}`,
    proposedTargets: [{ platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1', label: '测试群' }],
  })
  assert.equal(draft.state, 'pending-owner', `草稿应先等主人确认：${safeJson(draft)}`)
  assert.ok(draft.id)
  const storedDraft = await runtime.sharecenter.get(draft.id)
  assert.ok(storedDraft, '草稿应已入盘')
  assert.equal(storedDraft.video.title.includes(PHONE), false, '标题不应带真手机号')
  assert.equal(storedDraft.video.title.includes('***'), true)
  assert.equal(storedDraft.video.summary.includes(SESS_D), false)
  assert.equal(storedDraft.video.summary.includes(AUTH_V), false)
  assert.equal(storedDraft.video.author.includes(COOKIE_V), false)
  assert.equal(storedDraft.video.cover.includes(TOKEN_Q), false)
  assert.equal(storedDraft.reason.includes(BACKTICK_Q), false)
  assert.equal(storedDraft.reason.includes(BRACE_Q), false)
  assert.equal(storedDraft.reason.includes(SESS_T), false)
  // 主人提醒：宿主实际发出的提醒消息是脱敏版（还有提醒正文/编号）
  const reminders = host.sent.filter((m) => m.kind === 'private' && m.channelId === '10001')
  assert.ok(reminders.some((m) => safeJson(m.element).includes('分享草稿')), '应向主人发分享提醒')
  assertClean('分享提醒 host.sent', reminders)
  // 主人确认 → 投递（真实 gateway → QQ 群 g1）
  await runtime.sharecenter.decide(OWNER_ACTOR, draft.id, true)
  let publishError = null
  try {
    await runtime.sharecenter.publish(draft.id)
  } catch (error) {
    publishError = error
  }
  assert.equal(publishError, null, `分享投递不应抛错：${publishError?.message || ''}`)

  // ── 2) 待办单：目标 URL/token[]、评论原文（Cookie/Authorization/手机/私信正文/转义 JSON） ──
  const jobInput = {
    actor: OWNER_ACTOR,
    origin: { platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: '10001' },
    action: 'comment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1aa411c7mA', url: `https://www.bilibili.com/video/BV1aa411c7mA?token[]=${TOKEN_Q}` },
    payload: {
      text: `评论 token[]=${PEER_BODY} Cookie: ${COOKIE_V} Authorization: Bearer ${AUTH_V} token[]=${TOKEN_Q} token=\`${BACKTICK_Q}\` 电话 ${PHONE}`,
      extra: { note: JSON.stringify(JSON.stringify({ cookie: ESC_JSON_Q })).slice(1, -1) },
    },
    idempotencyKey: 'e2e-privacy-job-1',
  }
  // job1 保持 pending：供工具 fish_requests op=list / op=progress 读取。
  const job1 = await runtime.jobs.create(jobInput)
  assert.ok(job1 && job1.id, '待办单应创建成功')
  // recordAttempt 只对 approved 单生效（供主人开闸后再批）：另建一单并审批（不执行），带上敏感原因。
  const jobAttempted = await runtime.jobs.create({ ...jobInput, idempotencyKey: 'e2e-privacy-job-2' })
  assert.ok(jobAttempted && jobAttempted.id)
  await runtime.jobs.approve(OWNER_ACTOR, jobAttempted.id)
  const attempt = await runtime.jobs.recordAttempt(jobAttempted.id, {
    status: 'failed',
    code: `PLATFORM_VERIFY token[]=${TOKEN_Q}`,
    message: `第 1 次没发出去：Cookie: ${COOKIE_V} 手机 ${PHONE} token[]=${PEER_BODY} SESSDATA%253D${SESS_D}`,
  })
  assert.ok(attempt, 'recordAttempt 应返回记录')

  // ── 3) 平台私信入站（B 站主人私信，经 inbound.ingest → responder）：正文不入盘，只留元数据 ──
  const dmResult = await runtime.inbound.ingest({
    platform: 'bili', kind: 'dm', botId: 'bot1', selfId: '12345', chatId: '90001', senderId: '90001',
    messageId: 'bm-e2e-privacy-1', at: clock.now(), site: 'bili', text: PEER_TEXT,
  })
  assert.equal(dmResult.accepted, true, `平台私信应被接收：${safeJson(dmResult)}`)
  assert.equal(dmResult.replied, true, `平台私信应已回复：${safeJson(dmResult)}`)
  assert.ok(biliCalls >= 1, '平台私信回复应走一次假 B 站接口')

  // ── 4) QQ 主人私聊 / 群聊：近期记忆保留脱敏文本、单条截断 200 字 ─────────────────────────
  const qqPrivateText = `普通聊天 ${'SESSDATA%253D' + SESS_D} 和 Authorization: Bearer ${AUTH_V} token[]=${TOKEN_Q} 电话 ${PHONE} ` + '长聊天内容'.repeat(80) + 'QQ_PRIVATE_TAIL_7k'
  const qqPrivate = await runtime.responder.handle({
    platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: '10001',
    senderRole: 'owner', authority: 5,
    messageId: 'qq-e2e-priv-1', at: clock.now(), text: qqPrivateText,
  })
  assert.equal(qqPrivate.reason, 'no_action', `主人私聊普通聊天应只记记忆：${safeJson(qqPrivate)}`)
  const qqGroupText = `群聊 ${'SESSDATA%253D' + SESS_G} 和 Cookie: ${COOKIE_V} 电话 ${PHONE} ` + '群聊正常内容'.repeat(80) + 'QQ_GROUP_TAIL_7m'
  const qqGroup = await runtime.responder.handle({
    platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1', senderId: '20002',
    senderRole: 'member', authority: 1, messageId: 'qq-e2e-group-1', at: clock.now(), text: qqGroupText,
  })
  assert.equal(qqGroup.reason, 'no_action', `群友普通聊天应只记记忆：${safeJson(qqGroup)}`)

  // ── 5) 降级：原会话话术 + 主人通知 + fallback 落盘都不得带原文 ─────────────────────────
  const fb = await runtime.fallback.handleFailure({
    intent: {
      requestId: 'req-e2e-fallback-1',
      action: 'comment',
      target: { site: 'bili', url: `https://www.bilibili.com/video/BV1bb411c7mE?token[]=${TOKEN_Q}` },
      payload: { text: `我本来想写：Cookie: ${COOKIE_V} 手机 ${PHONE} token[]=${TOKEN_Q}` },
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002', botId: 'bot1', selfId: '555000' },
    },
    outcome: { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_VERIFY', message: `拦截 token[]=${TOKEN_Q} 手机 ${PHONE}` } },
  })
  assert.equal(fb.degraded, true, `应进入降级：${safeJson(fb)}`)

  await sleep(40)

  // ── 汇总七面 ───────────────────────────────────────────────────────────────────────────
  const db = fishWithoutExec(dir)
  const audit = readAudit(dir)
  assert.ok(audit.length > 0, 'audit.ndjson 应已写入审计')
  const auditLines = audit.split(/\r?\n/).filter(Boolean)
  for (const line of auditLines) {
    // 逐行按 JSON 解析后再查（避免转义让样本“看起来不同”）。
    let parsed
    try { parsed = JSON.parse(line) } catch { parsed = line }
    assertClean('audit.ndjson 行', parsed)
  }
  const recentRows = allRecentRows(db)
  const dmRow = recentRows.find((row) => typeof row.text === 'string' && row.text.includes('平台私信'))
  assert.ok(dmRow, '平台私信应留下元数据行')
  assert.equal(dmRow.text.includes(PEER_BODY), false)
  assert.equal(dmRow.text.includes('90001'), false, '对方 id 必须打码')
  assert.match(dmRow.text, /^平台私信｜bili｜对方 [0-9a-f]{12}｜\d+ 字｜已回复$/, `元数据形状：${dmRow.text}`)
  const qqPrivateRow = recentRows.find((row) => typeof row.text === 'string' && row.text.startsWith('普通聊天'))
  assert.ok(qqPrivateRow, '主人 QQ 私聊近期记忆应保留')
  assert.equal(qqPrivateRow.text.length <= 200, true, `QQ 私聊单条应截断到 200 字，实际 ${qqPrivateRow.text.length}`)
  assert.equal(qqPrivateRow.text.includes('QQ_PRIVATE_TAIL_7k'), false, '超长尾部应被截掉')
  assert.equal(qqPrivateRow.text.includes('普通聊天'), true)
  assert.equal(qqPrivateRow.text.includes('***'), true, '敏感值应被掩码')
  const qqGroupRow = recentRows.find((row) => typeof row.text === 'string' && row.text.startsWith('群聊'))
  assert.ok(qqGroupRow, '群友 QQ 群聊近期记忆应保留（已过身份/群权限判定）')
  assert.equal(qqGroupRow.text.length <= 200, true, `QQ 群聊单条应截断到 200 字，实际 ${qqGroupRow.text.length}`)
  assert.equal(qqGroupRow.text.includes('QQ_GROUP_TAIL_7m'), false)
  assert.equal(qqGroupRow.text.includes('***'), true)
  // 落盘待办 public 字段与 lastAttempt 已脱敏，执行原文只在 exec 白名单
  assert.equal(db.jobs[jobAttempted.id].lastAttempt.message.includes(PHONE), false)
  assert.equal(db.jobs[jobAttempted.id].lastAttempt.message.includes('***'), true)
  assert.equal(db.jobs[jobAttempted.id].lastAttempt.code.includes(TOKEN_Q), false)
  assert.equal(db.jobs[jobAttempted.id].payload.extra.note.includes(ESC_JSON_Q), false, '转义 JSON 里的 cookie 值也必须掩码')
  assert.equal(db.jobs[job1.id].payload.text.includes(PHONE), false)
  assert.equal(db.jobs[job1.id].target.url.includes(TOKEN_Q), false)
  assert.ok(JSON.stringify(db.jobs[job1.id].exec || {}).length > 0, '执行所需原文应仍在 exec（仅此白名单）')

  const toolPending = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  const toolProgress = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: job1.id })
  assert.equal(toolPending.ok, true, `fish_requests op=list 应成功：${safeJson(toolPending)}`)
  assert.equal(toolPending.message.includes(job1.id), true, '待审列表应列出刚创建的单')
  assert.equal(toolProgress.ok, true, `fish_requests op=progress 应成功：${safeJson(toolProgress)}`)
  assert.equal(toolProgress.message.includes(job1.id), true, '进度查询应包含单号')
  const jobPublic = runtime.jobs.get(job1.id)
  assert.ok(jobPublic, 'jobs.get 应返回公开视图')

  const surfaces = {
    'fish.json（去 exec 白名单）': db,
    'audit.ndjson': auditLines.map((line) => { try { return JSON.parse(line) } catch { return line } }),
    '宿主实际发出的消息 host.sent': host.sent,
    '宿主日志 host.logs': host.logs,
    '通知中心 notify.view()': await runtime.notify.view(),
    '总线事件 bus': events,
    '面板状态 panel.state()': await runtime.panel.state(),
    '工具返回 fish_requests op=list': toolPending,
    '工具返回 fish_requests op=progress': toolProgress,
    'jobs.get 公开视图': [jobPublic, runtime.jobs.get(jobAttempted.id)],
    '分享草稿 offer 返回': draft,
    '分享 get/list/recent': [storedDraft, await runtime.sharecenter.list({}), await runtime.sharecenter.recent('scope-e2e')],
    '分享投递后列表': await runtime.sharecenter.list({}),
    '降级列表 fallback.list()': await runtime.fallback.list(),
    '平台私信结果 inbound.ingest': dmResult,
    'QQ 回复结果': [qqPrivate, qqGroup],
  }
  for (const [label, value] of Object.entries(surfaces)) assertClean(label, value)

  // 额外：整个 dataDir 的每个文件（fish.json/audit.ndjson 以及任何附属文件）都不得出现原文；
  // fish.json 仅允许出现在 jobs[*].exec 内——即去白名单后的对象干净 + 原文确实只在 exec。
  for (const name of readdirSync(dir)) {
    const file = join(dir, name)
    if (!statSync(file).isFile()) continue
    if (name === 'fish.json') continue
    assertClean('dataDir 文件 ' + name, readFileSync(file, 'utf8'))
  }
  const rawFish = readFileSync(join(dir, 'fish.json'), 'utf8')
  for (const sample of SAMPLES) {
    const inWhole = rawFish.split(sample).length - 1
    const inExec = Object.values(JSON.parse(rawFish).jobs || {}).reduce((n, job) => n + (JSON.stringify(job?.exec || {}).split(sample).length - 1), 0)
    assert.equal(inWhole - inExec, 0, `fish.json 的原文样本 ${sample} 只允许出现在 jobs[*].exec`)
  }

  // 关键事件确实发生过（不是空跑）
  const names = events.map((e) => e.event)
  for (const required of ['share.draft', 'share.delivered', 'job.created', 'inbound.message', 'inbound.reply', 'job.unknown', 'fallback.sent']) {
    if (required === 'job.unknown') continue // 收口在重启测试里覆盖
    assert.ok(names.includes(required), `应收到事件 ${required}，实际：${[...new Set(names)].join(',')}`)
  }
  assert.ok(events.some((e) => e.event === 'inbound.message' && JSON.parse(e.json).platform === 'bili' && typeof JSON.parse(e.json).senderHash === 'string'))
  assert.equal(names.includes('share.delivered'), true, '分享应已投递到群')
  assert.ok(host.sent.some((m) => m.channelId === 'g1'), '分享/降级/群消息应真实经宿主发出到群 g1')
})

test('fix7 重启收口：同一 dataDir 重建运行时后 stale 单收口、重启提醒与事件/落盘仍不泄露样本', async () => {
  const dir = tempDir('fish-fix7-restart-')
  const w1 = buildWorld(dir, { write: true, reply: true })
  await seedBiliOwner(w1.runtime)
  await w1.runtime.tools.register(w1.host.ctx, w1.runtime)
  const job2 = await w1.runtime.jobs.create({
    actor: OWNER_ACTOR,
    origin: { platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: '10001' },
    action: 'comment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1bb411c7mE', url: `https://www.bilibili.com/video/BV1bb411c7mE?token[]=${TOKEN_Q}` },
    payload: { text: `重启前内容 token[]=${PEER_BODY} Cookie: ${COOKIE_V} Authorization: Bearer ${AUTH_V} 手机 ${PHONE}` },
    idempotencyKey: 'e2e-privacy-restart-1',
  })
  assert.ok(job2 && job2.id)
  await w1.runtime.jobs.approve(OWNER_ACTOR, job2.id)
  assert.equal(w1.runtime.jobs.get(job2.id).state, 'approved')
  await sleep(20)
  await w1.runtime.stop()
  assertClean('重启前 fish.json（去 exec）', fishWithoutExec(dir))
  assert.equal(JSON.parse(readFileSync(join(dir, 'fish.json'), 'utf8')).jobs[job2.id].state, 'approved', '停机前工单应停在 approved，模拟执行前掉线')

  // 新进程：同一 dataDir、全新 host/runtime；start() 走真实启动链（retryFailed → recoverStale → 私聊主人）。
  const w2 = buildWorld(dir, { write: true, reply: true })
  try {
    w2.runtime.start()
    await waitFor(() => {
      try { return w2.runtime.jobs.get(job2.id)?.state === 'unknown' } catch { return false }
    }, '重启后 stale 工单收口为 unknown')
    await waitFor(() => w2.host.sent.some((m) => m.kind === 'private' && m.channelId === '10001' && safeJson(m.element).includes('上次重启前这单可能执行到一半')), '重启收口提醒送达主人私聊')
    await sleep(80)

    const db2 = fishWithoutExec(dir)
    assert.equal(db2.jobs[job2.id].state, 'unknown')
    assert.equal(db2.jobs[job2.id].payload.text.includes(PHONE), false, '重启后落盘公开字段仍脱敏')
    assert.equal(db2.jobs[job2.id].target.url.includes(TOKEN_Q), false)
    assert.equal(db2.jobs[job2.id].lastAttempt, undefined, '未执行过不应伪造回执/尝试')
    const auditLines = readAudit(dir).split(/\r?\n/).filter(Boolean).map((line) => { try { return JSON.parse(line) } catch { return line } })
    assert.ok(auditLines.length > 0, '重启收口应有审计记录')
    const jobPublic = w2.runtime.jobs.get(job2.id)
    const view = await w2.runtime.notify.view()
    const panel = await w2.runtime.panel.state()
    const surfaces = {
      '重启后 fish.json（去 exec）': db2,
      '重启后 audit.ndjson': auditLines,
      '重启后 host.sent': w2.host.sent,
      '重启后 host.logs': w2.host.logs,
      '重启后 notify.view()': view,
      '重启后 bus 事件': w2.events,
      '重启后 panel.state()': panel,
      '重启后 jobs.get 公开视图': jobPublic,
    }
    for (const [label, value] of Object.entries(surfaces)) assertClean(label, value)
    assert.ok(w2.events.some((e) => e.event === 'job.unknown'), '重启收口应发出 job.unknown 事件')
    assert.ok(w2.events.some((e) => e.event === 'inbound.message') === false, '本测试未触发入站，不应有 inbound 事件')
    // 原文只允许在 exec 白名单里
    const rawFish = readFileSync(join(dir, 'fish.json'), 'utf8')
    for (const sample of SAMPLES) {
      const inWhole = rawFish.split(sample).length - 1
      const inExec = Object.values(JSON.parse(rawFish).jobs || {}).reduce((n, job) => n + (JSON.stringify(job?.exec || {}).split(sample).length - 1), 0)
      assert.equal(inWhole - inExec, 0, `重启后 fish.json 的原文样本 ${sample} 只允许出现在 jobs[*].exec`)
    }
    for (const name of readdirSync(dir)) {
      const file = join(dir, name)
      if (!statSync(file).isFile() || name === 'fish.json') continue
      assertClean('重启后 dataDir 文件 ' + name, readFileSync(file, 'utf8'))
    }
  } finally {
    await w2.runtime.stop().catch(() => {})
  }
})

test('fix8 端到端：旧版迁移 dryRun/apply 报告与面板/状态/boot.js 不泄旧值，备份保持原样', async () => {
  const dir = tempDir('fish-fix8-e2e-')
  const surfDir = tempDir('fish-fix8-surf-')
  const SURF_UID = 'surfUidF8Leak_21'
  const SURF_KEY = 'surfKeyF8Leak_22'
  const SURF_COOKIE = 'surfCookiF8Leak_23'
  const SURF_KW = '秘密关键词F8Leak'
  const SURF_SELF = '60006'
  const SURF_INTEREST = '旧兴趣F8Leak'
  mkdirSync(join(surfDir, 'profiles', '抖音', 'Default'), { recursive: true })
  writeFileSync(join(surfDir, 'profiles', '抖音', 'Cookies'), `fake cookie ${SURF_COOKIE}`)
  writeFileSync(join(surfDir, 'profiles', '抖音', 'Default', 'Preferences.json'), '{"fake":1}')
  writeFileSync(join(surfDir, 'account-' + 'a'.repeat(64) + '.json'), JSON.stringify({
    account: { platform: 'qq', selfId: SURF_SELF },
    history: [{ bvid: 'BV1xx411c7mD', title: '旧历史一', author: 'up甲', part: 1, at: 1700000000000 }],
    deliveries: [], pending: [],
  }))
  writeFileSync(join(surfDir, 'settings.json'), JSON.stringify({
    accountUid: SURF_UID, api_key: SURF_KEY, autoShare: true, shareLimit: 3, keywords: [SURF_KW],
  }))
  writeFileSync(join(surfDir, 'migration.json'), JSON.stringify({ migrated: true, interests: [SURF_INTEREST] }))

  const w = buildWorld(dir, { surfDir })
  const { runtime, host, events } = w
  await runtime.tools.register(host.ctx, runtime)
  const SAMPLES = [SURF_UID, SURF_KEY, SURF_COOKIE, SURF_KW, SURF_SELF, SURF_INTEREST]
  const assertClean = (label, text) => {
    for (const sample of SAMPLES) assert.equal(text.includes(sample), false, `${label} 不得残留旧值 ${sample}`)
  }

  // 1) dryRun 清点：报告只有键名/类型/长度/hash12
  const report = await runtime.migrate.dryRun({ trigger: 'panel' })
  assert.equal(report.exists, true)
  assertClean('dryRun 报告', safeJson(report))
  assert.equal(report.settings.present, true)
  assert.equal(report.settings.values, undefined)
  assert.equal(report.settings.fields.accountUid.hash, hash12(SURF_UID))
  assert.equal(report.settings.fields.keywords.kind, 'array')
  assert.deepEqual(report.settings.fields.keywords.hashes, [hash12(SURF_KW)])
  assert.equal(report.accounts[0].selfId, undefined)
  assert.equal(report.accounts[0].selfIdHash, hash12(SURF_SELF))
  assert.deepEqual(report.migration, { migrated: true, hasInterests: true, keywordCount: 1, keywordHashes: [hash12(SURF_INTEREST)] })
  assert.ok(report.notes.some((n) => n.includes('不读取内容')))
  const st = runtime.migrate.status()
  assert.equal(st.checked, true)
  assert.equal(st.found, true, '存在旧数据时 found 应为 true（found = !!(report && report.exists === true)）')
  assert.equal(st.applied, false)
  assertClean('migrate.status()', safeJson(st))

  // 2) 面板状态 / boot.js / 动作路由
  const fakeRes = () => {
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
  const panel = runtime.panel
  assert.equal(typeof panel.token, 'string')
  const stateRoute = panel.routes().find((r) => r.method === 'GET' && r.path === '/fish/state')
  assert.ok(stateRoute, '应有 GET /fish/state')
  const stResp = await stateRoute.handler({}, fakeRes().res)
  assertClean('panel GET /fish/state 响应', safeJson(stResp))
  assert.equal(stResp.ok, true)
  assert.equal(stResp.migrate.checked, true)
  assert.equal(stResp.migrate.found, true)
  const bootRes = fakeRes()
  const bootRoute = panel.routes().find((r) => r.method === 'GET' && r.path === '/fish/panel/boot.js')
  assert.ok(bootRoute, '应有 GET /fish/panel/boot.js')
  await bootRoute.handler({ url: '/x/fish/panel/boot.js' }, bootRes.res)
  assert.equal(bootRes.out.status, 200)
  assertClean('panel boot.js', bootRes.out.body)
  assert.equal(bootRes.out.body.includes(panel.token), true, '面板写入令牌原文不得被误掩')

  const post = async (path, body) => {
    const r = panel.routes().find((x) => x.method === 'POST' && x.path === path)
    assert.ok(r, '缺少路由 POST ' + path)
    return r.handler({ body: { ...body }, headers: { 'x-fish-panel-token': panel.token } }, fakeRes().res)
  }
  const dryRoute = await post('/fish/actions/migrate/dryrun', {})
  assert.equal(dryRoute.ok, true, safeJson(dryRoute))
  assert.equal(dryRoute.kind, 'migrate.dryrun')
  assert.equal(dryRoute.found, true)
  assertClean('POST migrate/dryrun', safeJson(dryRoute))

  // 3) apply 经面板路由：响应、fish.json、audit、事件、宿主消息都不复述旧值
  const applied = await post('/fish/actions/migrate/apply', { confirm: true })
  assert.equal(applied.ok, true, safeJson(applied))
  assert.equal(applied.applied, true, safeJson(applied))
  assert.ok(typeof applied.backup === 'string' && applied.backup.length > 0, '应返回备份目录名')
  assertClean('POST migrate/apply', safeJson(applied))
  const db = fishWithoutExec(dir)
  assertClean('fish.json（去掉 jobs[*].exec）', safeJson(db))
  assert.equal(typeof db.migrations?.surf === 'object', true, 'fish.json 应记录迁移报告（脱敏形状）')
  assert.equal(db.migrations.surf.settings.fields.accountUid.hash, hash12(SURF_UID))
  assertClean('audit.ndjson', readAudit(dir))
  assertClean('事件负载', safeJson(events))
  assertClean('host.sent 消息', safeJson(host.sent))
  assert.equal(JSON.stringify(events).includes(hash12(SURF_SELF)), false, '事件不应搬旧账号 hash')

  // 4) 备份目录（旧目录原字节）保持原样：不是脱敏面，回滚依赖它
  const backdir = join(dir, 'backups', applied.backup)
  assert.equal(existsSync(backdir), true, '备份目录应存在：' + backdir)
  let backupText = ''
  const walkText = (d) => {
    for (const name of readdirSync(d)) {
      const full = join(d, name)
      if (statSync(full).isDirectory()) walkText(full)
      else backupText += readFileSync(full, 'utf8')
    }
  }
  walkText(backdir)
  assert.equal(backupText.includes(SURF_KEY), true, '备份里的旧设置原样保留（回滚需要）')
  assert.equal(backupText.includes(SURF_UID), true)
})
