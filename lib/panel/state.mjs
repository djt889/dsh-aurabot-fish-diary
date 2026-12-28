/**
 * 面板状态装配（归属：panel，W14；D04/D05）。
 *
 * 本模块只读：从运行时各服务公开的只读方法与 store.snapshot() 读取数据，整理成
 * 十页所需的脱敏视图。任何单个服务尚未就绪 / 抛错都只降级该页并记一条 warning，
 * state() 本身不抛错。绝不返回 cookie / token / 完整私信原文。
 *
 * 状态结构（client/core.js 与 tests/panel-fixtures 共用）：
 * {
 *   ok, generatedAt, app:{name,version,license,upstream},
 *   viewer:{role,via,panel,canApprove},
 *   pages:[{id,title}],
 *   overview:{...}, accounts:{...}, interests:{...}, dm:{...}, understand:{...},
 *   shares:{...}, social:{...}, journal:{...}, permissions:{...}, diagnostics:{...},
 *   warnings:[{page,source,code,message}]
 * }
 */
import { messageOf } from '../core/errors.mjs'
import { redactText as redactCore } from '../notify/redact.mjs'

export const APP_INFO = Object.freeze({
  name: '鱼游记',
  version: '0.9.1',
  license: 'CC-BY-NC-SA-4.0',
  upstream: 'shangxueink/dsh-aurabot-qq-market-dev-plugins@64e30a7',
})

/** 十页（标题与 docs/full-feature-plan.md D04 一致，顺序即导航顺序）。 */
export const PAGE_DEFS = Object.freeze([
  { id: 'overview', title: '总览' },
  { id: 'accounts', title: '账号管理' },
  { id: 'interests', title: '兴趣作息' },
  { id: 'dm', title: '私信与跨平台聊天' },
  { id: 'understand', title: '视频理解与模型设置' },
  { id: 'shares', title: '分享与推送' },
  { id: 'social', title: '关注收藏' },
  { id: 'journal', title: '冲浪日记与记忆' },
  { id: 'permissions', title: '权限管理' },
  { id: 'diagnostics', title: '操作记录与故障诊断' },
])

export const SITES = Object.freeze(['bili', 'douyin'])
export const SITE_LABEL = Object.freeze({ bili: 'B 站', douyin: '抖音' })

const STATE_TEXT = Object.freeze({
  ok: ['正常', 'ok'], online: ['正常', 'ok'], ready: ['正常', 'ok'], authenticated: ['正常', 'ok'],
  loginrequired: ['需要重新登录', 'warn'], 'login-required': ['需要重新登录', 'warn'], login_required: ['需要重新登录', 'warn'],
  unauthorized: ['需要重新登录', 'warn'], unauth: ['需要重新登录', 'warn'], expired: ['登录已过期', 'warn'],
  verify: ['需要人工验证', 'warn'], verification: ['需要人工验证', 'warn'], captcha: ['需要人工验证', 'warn'],
  restricted: ['受限', 'warn'], blocked: ['风控暂停', 'warn'], rate_limited: ['限流中', 'warn'], cooldown: ['风控暂停', 'warn'],
  not_configured: ['未登录', 'warn'], notconfigured: ['未登录', 'warn'], unconfigured: ['未登录', 'warn'],
  unavailable: ['不可用', 'bad'], error: ['不可用', 'bad'], offline: ['离线', 'bad'],
  skeleton: ['未接入', 'muted'], unknown: ['还没检查', 'muted'],
})

/** 面板文本统一脱敏 + 截断：只用于展示；脱敏规则复用 lib/notify/redact.mjs（唯一实现，掩码 ***）。 */
export function redactText(input, max = 300) {
  let s = String(input ?? '')
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
    .replace(/\r\n?/g, '\n')
  s = redactCore(s).replace(/\r\n?/g, '\n')
  const limit = Number(max)
  if (Number.isFinite(limit) && limit >= 0 && s.length > limit) {
    s = limit <= 1 ? s.slice(0, Math.max(0, limit - 1)) + (limit === 1 ? '…' : '') : s.slice(0, limit - 1) + '…'
  }
  return s
}

export function maskId(input) {
  const s = String(input ?? '').trim()
  if (!s) return ''
  if (s.length <= 4) return s[0] + '***'
  return s.slice(0, 2) + '***' + s.slice(-2)
}

function str(v) {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v)
}

function num(v, fallback = 0) {
  const n = Number(v)
  return Number.isFinite(n) ? n : fallback
}

function obj(v) {
  return v && typeof v === 'object' && !Array.isArray(v) ? v : {}
}

function arr(v) {
  return Array.isArray(v) ? v : []
}

function errCode(e) {
  if (!e || typeof e !== 'object') return ''
  const c = e.code || e.kind || e.reason || ''
  return typeof c === 'string' ? c : ''
}

function errText(e) {
  const code = errCode(e)
  if (code === 'NOT_IMPLEMENTED') return '该服务尚未就绪'
  return redactText(messageOf(e, '读取失败'), 160)
}

function stateOf(raw) {
  const key = str(raw).trim().toLowerCase()
  const hit = STATE_TEXT[key] || STATE_TEXT[key.replace(/[_-]/g, '')]
  return hit ? { state: key || 'unknown', stateText: hit[0], tone: hit[1] } : { state: key || 'unknown', stateText: '未知', tone: 'muted' }
}

/**
 * @param {any} runtime
 * @param {{ clock?: any, viewer?: any, now?: number }} [options]
 */
export async function buildPanelState(runtime, options = {}) {
  const rt = obj(runtime)
  const config = obj(rt.config)
  const clock = options.clock || rt.clock || { now: () => Date.now() }
  const now = Number.isFinite(Number(options.now)) ? Number(options.now)
    : Number(typeof clock.now === 'function' ? clock.now() : Date.now()) || Date.now()
  const warnings = []
  const db = snapshotOf(rt)
  const ownerId = str(config.owner).trim() || 'owner'
  const ownerReviewer = { owner: true, role: 'owner', userId: ownerId, authority: 5, via: 'panel' }
  const viewerIn = obj(options.viewer)
  const role = viewerIn.role === 'member' || viewerIn.role === 'guest' ? viewerIn.role : 'owner'
  const via = str(viewerIn.via) || 'panel'
  const panel = viewerIn.panel === undefined ? via === 'panel' : viewerIn.panel === true
  const viewer = { role, via, panel, canApprove: role === 'owner' && panel === true }

  const warn = (page, source, error) => {
    warnings.push({ page, source, code: errCode(error), message: errText(error) })
  }
  const attempt = async (page, source, fn, fallback) => {
    try {
      const out = await fn()
      return out === undefined || out === null ? fallback : out
    } catch (error) {
      warn(page, source, error)
      return fallback
    }
  }

  // —— 共享只读数据（每份只取一次）——
  const auditQuery = async (filter) => {
    if (!rt.audit || typeof rt.audit.query !== 'function') return []
    const rows = await rt.audit.query(filter)
    return Array.isArray(rows) ? rows : []
  }
  const events = await attempt('diagnostics', 'audit.query', () => auditQuery({ limit: 200 }), [])
  const diagExport = await attempt('diagnostics', 'audit.exportDiagnostics',
    async () => (typeof rt.audit?.exportDiagnostics === 'function' ? rt.audit.exportDiagnostics() : null), null)
  const pendingJobsRaw = await attempt('overview', 'jobs.listPending',
    async () => (typeof rt.jobs?.listPending === 'function' ? arr(rt.jobs.listPending(ownerReviewer)) : []), [])
  const allSharesRaw = await attempt('shares', 'sharecenter.list',
    async () => (typeof rt.sharecenter?.list === 'function' ? arr(await rt.sharecenter.list({ limit: 100 })) : []), [])
  const pendingSharesRaw = await attempt('shares', 'sharecenter.list',
    async () => (typeof rt.sharecenter?.list === 'function' ? arr(await rt.sharecenter.list({ state: 'pending-owner', limit: 50 })) : []), [])
  const gatewayCaps = await attempt('overview', 'gateway.capabilities',
    async () => (typeof rt.gateway?.capabilities === 'function' ? obj(rt.gateway.capabilities()) : {}), {})
  const fallbackReport = await (async () => {
    try {
      if (typeof rt.fallback?.capabilityReport !== 'function') return null
      const rep = await rt.fallback.capabilityReport()
      return Array.isArray(rep) ? rep : null
    } catch (error) {
      // 未实现不算异常：按 gateway.capabilities() 展示
      if (errCode(error) !== 'NOT_IMPLEMENTED') warn('overview', 'fallback.capabilityReport', error)
      return null
    }
  })()
  const notifyView = await attempt('diagnostics', 'notify.view',
    async () => (typeof rt.notify?.view === 'function' ? obj(await rt.notify.view()) : {}), {})
  const pendingReminders = await attempt('overview', 'notify.pending',
    async () => (typeof rt.notify?.pending === 'function' ? arr(await rt.notify.pending()) : []), [])
  const accountStatus = await Promise.all(SITES.map(async (site) => ({ site, res: await attempt('accounts', `accounts.status(${site})`,
    async () => (typeof rt.accounts?.status === 'function' ? await rt.accounts.status(site) : null), null) })))
  const accountMap = Object.fromEntries(accountStatus.map((x) => [x.site, x.res]))

  // —— 1. 总览 ——
  const health = []
  for (const site of SITES) {
    const acc = accountView(site, accountMap[site], config, errCode(accountMap[site]?.__error))
    const paused = await isPaused(rt, site)
    health.push({ site, label: SITE_LABEL[site], state: acc.state, stateText: acc.stateText, tone: acc.tone, paused, uid: acc.uid })
  }
  const qqBound = Boolean(str(config.instance).trim() && str(config.self).trim())
  health.push({
    site: 'qq', label: 'QQ 机器人', state: qqBound ? 'ok' : 'not_configured',
    stateText: qqBound ? '已绑定机器人' : '未配置机器人', tone: qqBound ? 'ok' : 'warn',
    paused: false, uid: maskId(config.self),
  })

  const today = beijingDay(now)
  const diaryRows = diaryRowsOf(db)
  const diaryToday = diaryRows.filter((r) => beijingDay(Number(r.at || r.createdAt || 0)) === today).length
  const shareToday = allSharesRaw.filter((s) => s && beijingDay(Number(s.createdAt || 0)) === today).length
  const pausedSites = health.filter((h) => h.paused).map((h) => h.label)
  const capabilityRow = capabilityRows({ gatewayCaps, fallbackReport })
  const unavailableCaps = capabilityRow.filter((c) => !c.supported).length

  const overview = {
    title: '总览',
    summary: [
      { key: 'pendingJobs', label: '待审批申请', value: pendingJobsRaw.length, page: 'shares' },
      { key: 'pendingShares', label: '待确认分享', value: pendingSharesRaw.length, page: 'shares' },
      { key: 'diaryTotal', label: '冲浪日记', value: diaryRows.length, page: 'journal' },
      { key: 'diaryToday', label: '今日新日记', value: diaryToday, page: 'journal' },
      { key: 'pausedSites', label: '风控暂停平台', value: pausedSites.length, page: 'diagnostics' },
      { key: 'pendingReminders', label: '待送达提醒', value: pendingReminders.length, page: 'diagnostics' },
    ],
    health,
    pausedSites,
    switches: [
      { key: 'write', label: '大肥鱼能不能动你的号', on: config.write === true, hint: '关＝只看不留痕迹；开了才允许点赞、评论这类操作' },
    { key: 'autoBrowse', label: '自己去刷视频', on: config.autoBrowse === true, hint: Number(config.browseEveryHours) === -1 ? '什么时候刷她自己决定（每天最多 6 轮，免打扰时段不刷）' : Number(config.browseEveryHours) > 0 ? '每隔 ' + Number(config.browseEveryHours) + ' 小时刷一轮（免打扰时段不刷）' : '上午 / 下午各刷一轮' },
      { key: 'autoAct', label: '刷视频时自己点赞、评论、关注', on: config.autoAct === true, hint: '不用问你，做了什么记在「动手记录」里；群友请它做的事仍要你点头' },
      { key: 'autoShare', label: '刷到好东西时分享给你', on: config.autoShare === true, hint: '它自己挑你大概会喜欢的，直接私信发给你' },
      { key: 'dmAutoReply', label: '私信自动回复', on: config.dmAutoReply === true, hint: '默认关；只对显式绑定的主人账号' },
      { key: 'fallbackEnabled', label: '写操作失败降级话术', on: config.fallbackEnabled !== false, hint: '默认开；话术模板在配置里改' },
    ],
    capabilities: capabilityRow,
    capabilitySummary: { total: capabilityRow.length, available: capabilityRow.length - unavailableCaps, unavailable: unavailableCaps },
    alerts: [
      ...warnings.map((w) => ({ level: 'warn', text: `${w.source}：${w.message}` })),
      ...pendingReminders.slice(0, 5).map((r) => ({ level: 'warn', text: `有一条提醒还没发给你${reminderWhy(r)}` })),
    ],
  }

  // —— 2. 账号管理 ——
  const accounts = {
    title: '账号管理',
    items: SITES.map((site) => {
      const acc = accountView(site, accountMap[site], config)
      return {
        ...acc,
        label: SITE_LABEL[site],
        paused: health.find((h) => h.site === site)?.paused === true,
        selected: maskId(site === 'bili' ? config.accountUid : config.douyinUid),
        ...(site === 'bili' ? { app: biliAppView(rt.accounts?.biliApp) } : {}),
      }
    }),
    qq: {
      platform: str(config.platform) || 'qq',
      instance: maskId(config.instance),
      self: maskId(config.self),
      owner: maskId(config.owner),
      bound: qqBound,
    },
    config: cfgView(config, [
      { key: 'accountUid', label: '用哪个 B 站号（留空 = 自动用登录的那个）', mask: true },
      { key: 'douyinUid', label: '用哪个抖音号（留空 = 自动用登录的那个）', mask: true },
      { key: 'browserEnabled', label: '用本机浏览器看抖音', kind: 'flag' },
      { key: 'profileRoot', label: '浏览器资料存在哪', maskPath: true },
      { key: 'platform', label: '聊天平台' },
      { key: 'instance', label: '用哪个 QQ 机器人', mask: true },
      { key: 'owner', label: '主人的 QQ 号', mask: true },
    ]),
    loginHint: 'B 站点「绑定 B 站 App」、抖音点「扫码登录抖音」，用手机 App 扫一下就行。「检查登录状态」会真去平台问一次。B 站 App 凭据只存在本机插件数据目录。',
  }

  // —— 3. 兴趣作息 ——
  // 只读推导：interests.current() 内部走 store.transact（会落盘），面板的 state() 不写任何东西，
  // 因此话题来源按同一优先级直接从 store.snapshot() 与 config 计算（见 docs/worklog/W14.md 偏差说明）。
  const current = deriveInterests(db, config, now)
  const scoreMap = await attempt('interests', 'interests.scores',
    async () => (typeof rt.interests?.scores === 'function' ? obj(await rt.interests.scores()) : null), null)
  const scoreSource = scoreMap || deriveScores(db, now)
  const planSlots = await attempt('interests', 'schedule.plan',
    async () => (typeof rt.schedule?.plan === 'function' ? arr(await rt.schedule.plan(now)) : []), [])
  const quietActive = await attempt('interests', 'schedule.inQuietHours',
    async () => (typeof rt.schedule?.inQuietHours === 'function' ? (await rt.schedule.inQuietHours(now)) === true : false), false)
  const scores = Object.entries(obj(scoreSource))
    .map(([topic, score]) => ({ topic: redactText(topic, 80), score: Math.round(num(score) * 10000) / 10000 }))
    .sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic))
    .slice(0, 20)
  const sources = obj(current.sources)
  const interests = {
    title: '兴趣作息',
    topics: arr(current.topics).map((t) => redactText(t, 80)).slice(0, 40),
    sources: {
      temporary: arr(sources.temporary).map((t) => redactText(t, 80)),
      persona: arr(sources.self).map((t) => redactText(t, 80)),
      owner: arr(sources.owner).map((t) => redactText(t, 80)),
      base: arr(sources.base).map((t) => redactText(t, 80)),
      learned: arr(sources.learned).map((t) => redactText(t, 80)),
    },
    explorePercent: num(current.explore, num(config.explorePercent, 20)),
    explorePool: arr(current.explorePool).map((t) => redactText(t, 80)),
    scores,
    plan: planView(planSlots, now, quietActive, config),
    config: cfgView(config, [
      { key: 'autoBrowse', label: '自己去刷视频（B 站 + 抖音）', kind: 'flag' },
    { key: 'browseEveryHours', label: '什么时候刷视频（-1＝她自己决定，0＝每天两次，其它＝每几小时一轮）', kind: 'number' },
      { key: 'windowMorning', label: '上午几点刷（选了「每天两次」才用）' },
      { key: 'windowEvening', label: '下午几点刷（选了「每天两次」才用）' },
      { key: 'windowGraceMinutes', label: '错过后多久内补刷（选了「每天两次」才用）', kind: 'number' },
      { key: 'quietStart', label: '免打扰开始（HH:MM）' },
      { key: 'quietEnd', label: '免打扰结束（HH:MM）' },
      { key: 'interests', label: '公开兴趣种子（不填私人信息）', kind: 'list' },
      { key: 'explorePercent', label: '探索新话题的候选占比（0-100）', kind: 'number' },
      { key: 'perRun', label: '每轮看几条视频（按条数时用，1-20）', kind: 'number' },
      { key: 'browseMinutes', label: '每轮刷多少分钟（按时间时用，5-120）', kind: 'number' },
      { key: 'subscriptions', label: '自主浏览平台（仅支持 B站、抖音）', kind: 'list' },
      { key: 'minViews', label: 'B 站候选最低播放量', kind: 'number' },
      { key: 'maxAgeDays', label: '候选最大发布天数', kind: 'number' },
    ]),
  }

  // —— 4. 私信与跨平台聊天 ——
  const dmEvents = events.filter((e) => /^(dm|inbound|router|responder|fallback|notify)(\.|$)/i.test(str(e?.event))).slice(-20)
  const templates = await attempt('dm', 'fallback.templates',
    async () => (typeof rt.fallback?.templates === 'function' ? arr(rt.fallback.templates()) : []), [])
  const fallbackTemplates = (templates.length ? templates : arr(config.fallbackTemplates)).map((t) => redactText(t, 200))
  const dm = {
    title: '私信与跨平台聊天',
    switches: [
      { key: 'dmAutoReply', label: '替你回 B 站 / 抖音私信（只回你允许过的人）', on: config.dmAutoReply === true },
      { key: 'douyinGroupChat', label: '抖音群聊陪聊', on: config.douyinGroupChat !== false },
      { key: 'fallbackEnabled', label: '做不到时在原来的聊天里说一声，再告诉你', on: config.fallbackEnabled !== false },
      { key: 'notifyOwnerOnBlock', label: '号掉线、要验证码、被平台限制时私聊告诉你', on: config.notifyOwnerOnBlock !== false },
      { key: 'reply', label: '（已不用）自动回复，现在看上面那几项', on: config.reply === true, legacy: true },
    ],
    fallback: {
      enabled: config.fallbackEnabled !== false,
      templateCount: fallbackTemplates.length,
      templates: fallbackTemplates,
      note: '做不到的时候，大肥鱼在原来的聊天里说一声，附上链接和原本想写的话，再私聊告诉你。不重试，也不硬闯验证码。',
    },
    channels: SITES.map((site) => ({
      site, label: `${SITE_LABEL[site]}私信`,
      stateText: site === 'bili' ? '用面板里登录的 B 站号收发' : '用本机浏览器里登录的抖音号收发',
    })),
    recent: dmEvents.map((e) => ({
      at: num(e.at), event: redactText(e.event, 60), code: redactText(e.code || '', 60),
      action: redactText(e.action || '', 60), summary: dmEventText(e),
    })),
    recentUnavailable: dmEvents.length === 0 && events.length === 0 && warnings.some((w) => w.source === 'audit.query'),
    config: cfgView(config, [
      { key: 'dmAutoReply', label: '允许在平台私信里自动回复', kind: 'flag' },
      { key: 'douyinGroupChat', label: '抖音群聊陪聊', kind: 'flag' },
      { key: 'douyinGroupChimeIn', label: '抖音群插话概率（0 到 0.3）', kind: 'number' },
      { key: 'douyinGroupDailyMax', label: '抖音群每天最多回几句（0 不限）', kind: 'number' },
      { key: 'fallbackEnabled', label: '写操作做不到时降级说明（默认开）', kind: 'flag' },
      { key: 'notifyOwnerOnBlock', label: '号掉线、要验证码、被平台限制时私聊告诉你', kind: 'flag' },
      { key: 'notifyCooldownHours', label: '同一站点同一状态的提醒冷却小时数', kind: 'number' },
    ]),
    note: '这页只放开关和最近发生了什么，不显示私信原文。',
  }

  // —— 5. 视频理解与模型设置 ——
  const frames = await attempt('understand', 'frames.list',
    async () => (typeof rt.frames?.list === 'function' ? arr(await rt.frames.list({ limit: 20 })) : []), [])
  const understand = {
    title: '视频理解与模型设置',
    depth: str(config.understandDepth) || 'normal',
    modelNote: '看视频用的是 AuraBot 当前的模型，想换模型去 AuraBot 设置里换。',
    models: [
      { key: 'chat', label: '理解 / 总结模型', value: '跟大肥鱼平时用的模型一样' },
      { key: 'vision', label: '截图看画面', value: config.vision === true ? '已开启（默认关）' : '关闭（默认关）' },
      { key: 'asr', label: '听视频里说了什么', value: '用 AuraBot 的语音识别；没配置时会直说听不了' },
    ],
    depths: [
      { id: 'fast', label: '快读', desc: '标题、简介、数据，加平台自带字幕；不读评论、不截图' },
      { id: 'normal', label: '常规', desc: '再加热评、语音转文字（最多 5 分钟）和截图' },
      { id: 'deep', label: '细看', desc: '语音转文字最多 30 分钟、截图更多、想得更久' },
    ],
    frames: frames.slice(0, 12).map((f) => ({
      id: str(f.id), site: str(f.site), title: redactText(f.title, 80), second: f.second ?? null,
      createdAt: num(f.createdAt), invalid: f.invalid === true,
    })),
    framesNote: '只存公开视频的截图记录，存满了先删最旧、没用到的。',
    config: cfgView(config, [
      { key: 'understandDepth', label: '默认理解档位：fast / normal / deep' },
      { key: 'vision', label: '允许为视频理解抽取画面帧（视觉模型）', kind: 'flag' },
      { key: 'visionFrames', label: '短视频至少截几帧（1-6，长视频按时长自动多截）', kind: 'number' },
      { key: 'shotLibrary', label: '保留的帧文件上限', kind: 'number' },
    ]),
  }

  // —— 6. 分享与推送 ——
  const shareView = (item) => shareItemView(item)
  const shares = {
    title: '分享与推送',
    pending: pendingSharesRaw.map(shareView),
    recent: allSharesRaw.slice(0, 25).map(shareView),
    quota: await attempt('shares', 'sharecenter.quota',
      async () => (typeof rt.sharecenter?.quota === 'function' ? obj(await rt.sharecenter.quota(ownerId)) : {}), {}),
    config: cfgView(config, [
      { key: 'autoShare', label: '刷到好东西时想分享给你（你同意了才发到群里）', kind: 'flag' },
      { key: 'requireOwnerConfirm', label: '分享到群之前必须问你', kind: 'flag' },
      { key: 'shareDaily', label: '每天最多分享几次（同一个视频只算一次）', kind: 'number' },
      { key: 'share', label: '（旧版）刷完视频后允许分享到群', kind: 'flag', legacy: true },
      { key: 'shareGroup', label: '（旧版）分享到哪个群', mask: true, legacy: true },
    ]),
    note: '你点「同意」只是放行，发没发出去看平台回执。结果不明的不会重发，免得刷屏。',
  }

  // —— 7. 关注收藏 ——
  const socialRaw = await attempt('social', 'social.query',
    async () => (typeof rt.social?.query === 'function' ? arr(await rt.social.query({ ownerId, limit: 100 })) : null), null)
  const social = socialView(socialRaw, db)

  // —— 8. 冲浪日记与记忆 ——
  const sharedSummary = await attempt('journal', 'memory.getSharedSummary',
    async () => (typeof rt.memory?.getSharedSummary === 'function' ? str(await rt.memory.getSharedSummary(ownerId)) : ''), '')
  const experiences = await attempt('journal', 'memory.experiences',
    async () => (typeof rt.memory?.experiences === 'function' ? arr(await rt.memory.experiences({ ownerId, limit: 20 })) : []), [])
  const journalEntries = diaryRows.slice(0, 50).map(diaryView)
  const journal = {
    title: '冲浪日记与记忆',
    entries: journalEntries,
    scopes: {
      live: diaryRows.filter((r) => diaryScopeOf(r) === 'live').length,
      legacy: diaryRows.filter((r) => diaryScopeOf(r) === 'legacy').length,
    },
    total: diaryRows.length,
    memory: {
      sharedSummary: redactText(sharedSummary, 1000),
      experiences: experiences.slice(-12).reverse().map((x) => ({
        at: num(x.at), site: str(x.site), title: redactText(x.title, 100),
        summary: redactText(x.summary, 220), url: redactText(x.url, 200),
      })),
    },
    note: '大肥鱼刷视频时记下的见闻。群友只能看到公开的部分。',
  }

  // —— 9. 权限管理 ——
  const bindings = await attempt('permissions', 'identity.linkedAccounts',
    async () => (typeof rt.identity?.linkedAccounts === 'function' ? arr(await rt.identity.linkedAccounts(ownerId)) : []), [])
  const permissions = {
    title: '权限管理',
    owner: { label: '绑定主人', value: maskId(ownerId) },
    bindings: bindings.slice(0, 30).map((b) => ({
      platform: redactText(b?.platform || '', 20), site: redactText(b?.site || '', 20),
      userId: maskId(b?.userId || b?.uid || ''), at: num(b?.at || b?.createdAt), state: redactText(b?.state || '', 20),
    })),
    groups: arr(config.groups).map((g) => maskId(g)),
    capabilities: [
      { key: 'view', label: '看视频 / 读公开日记 / 查进度', member: true, owner: true, quota: `每人每日 ${num(config.viewDaily, 5)} 次；每群每日 ${num(config.viewGroupDaily, 20)} 次` },
      { key: 'search', label: '搜索视频（抖音）', member: true, owner: true, quota: `每人每日 ${num(config.searchDaily, 3)} 次；每群每日 ${num(config.searchGroupDaily, 10)} 次` },
      { key: 'request', label: '申请互动（点赞 / 收藏 / 评论等，须主人审批）', member: true, owner: true, quota: `每人每日 ${num(config.requests, 5)} 次` },
      { key: 'approve', label: '审批申请、查看私有记忆、改配置', member: false, owner: true, quota: '仅主人私聊 / 本地面板' },
    ],
    ranks: [
      { key: 'groupQueryRank', label: '群内看视频 / 查进度 / 读公开日记最低等级', value: num(config.groupQueryRank, 1) },
      { key: 'groupSearchRank', label: '群内搜索视频最低等级', value: num(config.groupSearchRank, 1) },
      { key: 'groupRequestRank', label: '群内提交互动申请最低等级', value: num(config.groupRequestRank, 1) },
    ],
    quotas: [
      { key: 'searchDaily', label: '每人每日搜索次数', value: num(config.searchDaily, 3) },
      { key: 'searchGroupDaily', label: '每群每日搜索次数', value: num(config.searchGroupDaily, 10) },
      { key: 'viewDaily', label: '每人每日看视频次数', value: num(config.viewDaily, 5) },
      { key: 'viewGroupDaily', label: '每群每日看视频次数', value: num(config.viewGroupDaily, 20) },
    ],
    config: cfgView(config, [
      { key: 'groups', label: '哪些群能用', kind: 'list', maskList: true },
      { key: 'write', label: '大肥鱼能不能动你的号（关＝只看）', kind: 'flag' },
      { key: 'autoAct', label: '刷视频时自己点赞、评论、关注', kind: 'flag' },
      { key: 'auto', label: '（旧版）每天自动刷视频', kind: 'flag', legacy: true },
      { key: 'daily', label: '（旧版）每天最多做几件事', kind: 'number', legacy: true },
      { key: 'requests', label: '（旧版）每人每天能提几次请求', kind: 'number', legacy: true },
    ]),
    note: '群友能让大肥鱼做什么、每天几次，都在这里。群友请它点赞评论这类事，都要你点头。',
  }

  // —— 10. 操作记录与故障诊断 ——
  const diagnostics = {
    title: '操作记录与故障诊断',
    generatedAt: now,
    summary: diagExport ? diagProject(diagExport) : null,
    counts: {
      events: events.length,
      byCode: countBy(events, 'code'),
    },
    recent: events.slice(-60).reverse().map(eventView),
    notices: noticeView(notifyView),
    pauses: {
      bili: health.find((h) => h.site === 'bili')?.paused === true,
      douyin: health.find((h) => h.site === 'douyin')?.paused === true,
    },
    capabilities: capabilityRow,
    warnings: warnings.slice(),
    exportAvailable: Boolean(diagExport),
  }

  const pages = PAGE_DEFS.map((p) => ({ id: p.id, title: p.title }))
  const meta = safeMeta(db)
  return {
    ok: true,
    generatedAt: now,
    app: {
      name: APP_INFO.name,
      version: str(meta.version) || APP_INFO.version,
      license: APP_INFO.license,
      upstream: APP_INFO.upstream,
    },
    viewer,
    pages,
    overview, accounts, interests, dm, understand, shares, social, journal, permissions, diagnostics,
    warnings,
  }
}

// ───────────────────────── helpers ─────────────────────────

function snapshotOf(rt) {
  try {
    if (typeof rt.store?.snapshot === 'function') {
      const snap = rt.store.snapshot()
      return snap && typeof snap === 'object' ? snap : {}
    }
  } catch {
    // 只读快照失败按空库处理
  }
  return {}
}

function safeMeta(db) {
  const meta = obj(db.meta)
  return { version: str(meta.appVersion) }
}

async function isPaused(rt, site) {
  try {
    if (typeof rt.notify?.paused === 'function') return (await rt.notify.paused(site)) === true
  } catch {
    // 未就绪时退回快照
  }
  try {
    return Boolean(rt.store?.snapshot?.()?.notices?.paused?.[site])
  } catch {
    return false
  }
}

/** B 站 App 绑定状态（不带凭据，只给面板显示）。 */
function biliAppView(app) {
  let i = {}
  try { i = obj(app?.info?.()) } catch { i = {} }
  return { bound: i.bound === true, usable: i.usable === true, expiresAt: num(i.expiresAt), broken: redactText(str(i.broken), 80) }
}

function accountView(site, raw, config) {
  const r = obj(raw)
  const selected = site === 'bili' ? str(config.accountUid) : str(config.douyinUid)
  const hasStatus = raw !== null && raw !== undefined
  const st = hasStatus ? stateOf(r.state ?? r.status ?? r.health) : { state: 'unavailable', stateText: '暂未接入', tone: 'muted' }
  return {
    site,
    state: st.state,
    stateText: st.stateText,
    tone: st.tone,
    uid: maskId(str(r.uid || r.selfId || r.accountId || selected)),
    nickname: redactText(r.nickname || r.name || r.uname || '', 60),
    updatedAt: num(r.updatedAt || r.at || 0),
    available: hasStatus,
    message: hasStatus ? redactText(r.message || r.reason || '', 120) : '账号服务尚未就绪（骨架/桩）',
  }
}

function cfgView(config, defs) {
  return defs.map((d) => {
    let v = config[d.key]
    if (v === undefined || v === null) v = d.kind === 'flag' ? false : d.kind === 'number' ? 0 : d.kind === 'list' ? [] : ''
    if (d.kind === 'flag') v = v === true
    else if (d.kind === 'number') v = num(v, 0)
    else if (d.kind === 'list') {
      const list = arr(v).map((x) => (d.maskList ? maskId(x) : redactText(x, 120)))
      v = list
    } else {
      let s = redactText(v, 300)
      if (d.mask) s = maskId(v)
      else if (d.maskPath) s = s ? '[已配置]' : ''
      v = s
    }
    return { key: d.key, label: d.label, kind: d.kind || 'text', value: v, ...(d.legacy === true ? { legacy: true } : {}) }
  })
}

// ── 兴趣作息：与 lib/interests 同口径的只读推导（不调用会写盘的 current()）──
const BASE_TOPICS = Object.freeze(['游戏', '知识科普', '科技数码', '美食', '影视', '音乐', '动漫', '动物萌宠', '旅行', '生活手工', '运动健身', '搞笑', '时尚美妆'])
const HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000
const LEARN_THRESHOLD = 1

function cleanWords(v, max = 40) {
  const out = []
  for (const x of arr(v)) {
    const s = str(x).trim()
    if (s && !out.includes(s)) out.push(s)
    if (out.length >= max) break
  }
  return out
}

function decay(score, elapsed) {
  const n = num(score)
  const e = num(elapsed)
  return e <= 0 ? n : n * Math.pow(0.5, e / HALF_LIFE_MS)
}

function deriveInterests(db, config, now) {
  const st = obj(db.interests)
  const temp = arr(st.temporary)
    .filter((t) => t && str(t.word).trim() && num(t.expiresAt) > now)
    .map((t) => str(t.word).trim())
  // 与 interests.current({}) 同口径：未指定 personaId 时人格专属列表为空
  const persona = cleanWords(obj(config.personaInterests)[''])
  const owner = cleanWords(config.interests)
  const seeded = cleanWords(st.seeds)
  const base = seeded.length ? seeded : [...BASE_TOPICS]
  const learned = Object.keys(obj(db.scores))
    .map((topic) => {
      const at = num(obj(st.meta)?.[topic]?.updatedAt)
      return { topic, score: decay(obj(db.scores)[topic], at > 0 ? Math.max(0, now - at) : 0) }
    })
    .filter((row) => row.topic && row.score >= LEARN_THRESHOLD)
    .sort((a, b) => b.score - a.score || a.topic.localeCompare(b.topic))
    .map((row) => row.topic)
    .slice(0, 5)
  const topics = cleanWords([...temp, ...persona, ...owner, ...base, ...learned], 40)
  const focus = new Set([...persona, ...owner, ...temp, ...learned])
  const explorePool = cleanWords(BASE_TOPICS.filter((t) => !focus.has(t)))
  const percent = Number(config.explorePercent)
  return {
    topics,
    sources: { temporary: temp, self: persona, owner, base, learned },
    explore: Math.min(100, Math.max(0, Math.round(Number.isFinite(percent) ? percent : 20))),
    explorePool,
  }
}

function deriveScores(db, now) {
  const out = {}
  for (const topic of Object.keys(obj(db.scores))) {
    const at = num(obj(db.interests).meta?.[topic]?.updatedAt)
    out[topic] = Math.round(decay(obj(db.scores)[topic], at > 0 ? Math.max(0, now - at) : 0) * 10000) / 10000
  }
  return out
}

function planView(slots, now, quietActive, config) {  const windows = []
  for (const slot of arr(slots)) {
    if (!slot || typeof slot !== 'object') continue
    const name = str(slot.window || slot.name || slot.slot || 'window')
    const id = str(slot.windowId || slot.id || name)
    const startAt = num(slot.startAt || slot.startsAt || slot.start || 0)
    const endAt = num(slot.endAt || slot.endsAt || slot.end || 0)
    let group = windows.find((w) => w.name === name || w.id === id.split('/').pop())
    if (!group) {
      group = {
        id, name,
        label: name === 'morning' ? '上午这轮' : name === 'evening' ? '下午这轮' : /^every\d+h-\d+$/.test(name) ? `今天第 ${Number(name.split('-')[1]) + 1} 轮` : name,
        startAt, endAt,
        sites: [],
      }
      windows.push(group)
    }
    if (!group.startAt && startAt) group.startAt = startAt
    if (!group.endAt && endAt) group.endAt = endAt
    group.sites.push({ site: str(slot.site), label: SITE_LABEL[str(slot.site)] || str(slot.site), windowId: id, claimed: slot.claimed === true, state: str(slot.state || '') })
  }
  windows.sort((a, b) => a.startAt - b.startAt)
  const next = windows.find((w) => w.startAt > now) || null
  return {
    windows,
    nextAt: next ? next.startAt : null,
    nextLabel: next ? next.label : '',
    quiet: {
      start: str(config.quietStart) || '23:00',
      end: str(config.quietEnd) || '08:00',
      active: quietActive === true,
    },
    autoBrowse: config.autoBrowse === true,
  }
}

function shareItemView(item) {
  const it = obj(item)
  const v = obj(it.video)
  const stateMap = {
    'pending-owner': '待主人确认', approved: '已确认，待投递', partial: '部分送达', delivered: '已送达',
    rejected: '已跳过', skipped: '已跳过', failed: '未送达', unknown: '结果不明', blocked: '被拦下',
  }
  const st = str(it.state)
  return {
    id: str(it.id),
    state: st,
    stateText: stateMap[st] || st || '未知',
    site: str(v.site), siteLabel: SITE_LABEL[str(v.site)] || str(v.site),
    title: redactText(v.title, 140),
    author: redactText(v.author, 60),
    url: redactText(v.url, 300),
    reason: redactText(it.reason, 200),
    confirmed: it.confirmed === true,
    createdAt: num(it.createdAt),
    updatedAt: num(it.updatedAt),
    deliveries: arr(it.deliveries).slice(-5).map((d) => ({
      state: str(d?.state), reason: redactText(d?.reason || '', 80), at: num(d?.at || d?.createdAt),
    })),
  }
}

function diaryRowsOf(db) {
  if (!Array.isArray(db.diary)) return []
  return db.diary
    .filter((row) => row && typeof row === 'object')
    .slice()
    .sort((a, b) => num(b.at || b.createdAt) - num(a.at || a.createdAt))
}

/** 旧「网上冲浪」迁移行：accountId 以 legacy-surf: 开头（W15 迁移约定），只读展示。 */
export const LEGACY_SURF_PREFIX = 'legacy-surf:'
function diaryScopeOf(row) {
  return str(obj(row).accountId).startsWith(LEGACY_SURF_PREFIX) ? 'legacy' : 'live'
}

function diaryView(row) {
  const r = obj(row)
  const scope = diaryScopeOf(r)
  return {
    id: str(r.id), site: str(r.site), siteLabel: SITE_LABEL[str(r.site)] || str(r.site),
    scope, scopeLabel: scope === 'legacy' ? '旧网上冲浪记录' : '当前账号',
    title: redactText(r.title, 140), author: redactText(r.author, 60), url: redactText(r.url, 300),
    summary: redactText(r.summary, 240), at: num(r.at || r.createdAt),
    status: redactText(r.status || '', 20), invalid: r.invalid === true,
  }
}

function socialView(rows, db) {
  const interactions = []
  const follows = []
  if (Array.isArray(rows)) {
    for (const row of rows) {
      const r = obj(row)
      const item = {
        site: str(r.site), siteLabel: SITE_LABEL[str(r.site)] || str(r.site),
        kind: str(r.kind || r.action), targetId: str(r.targetId || r.target || ''),
        targetName: redactText(r.targetName || r.title || r.name || '', 80), at: num(r.at), receiptId: redactText(r.receiptId || '', 40),
      }
      if (!item.targetId && !item.targetName) continue
      if (item.kind === 'follow' || item.kind === 'relation') follows.push(item)
      else interactions.push(item)
    }
  }
  return {
    title: '关注收藏',
    actLog: actLogView(db),
    follows,
    interactions,
    counts: {
      follows: follows.length,
      likes: interactions.filter((i) => i.kind === 'like').length,
      favorites: interactions.filter((i) => i.kind === 'favorite').length,
      comments: interactions.filter((i) => i.kind === 'comment').length,
      other: interactions.filter((i) => !['like', 'favorite', 'comment'].includes(i.kind)).length,
    },
    available: Array.isArray(rows),
    note: '这里只记平台确认成功的关注和互动，没确认的不算。',
  }
}

/** 动手记录（autoact 自己点赞 / 评论 / 回评论 / 收表情的流水，失败也记），新的在前，最多 100 条。 */
function actLogView(db) {
  return arr(obj(obj(db).autoact).log).slice(-100).reverse().map((row) => {
    const r = obj(row)
    const reply = obj(r.replyTo)
    return {
      at: num(r.at), site: str(r.site), siteLabel: SITE_LABEL[str(r.site)] || str(r.site),
      title: redactText(r.title, 80), author: redactText(r.author, 30), url: redactText(r.url, 300),
      actions: arr(r.actions).slice(0, 8).map((a) => ({ action: redactText(obj(a).action, 30), ok: obj(a).ok === true, code: redactText(obj(a).code || '', 40) })),
      comment: redactText(r.comment || '', 160), sticker: redactText(r.sticker || '', 60), why: redactText(r.why || '', 120),
      ...(reply.text ? { replyTo: { from: redactText(reply.from || '', 30), text: redactText(reply.text, 120) } } : {}),
    }
  })
}

function eventView(e) {
  const r = obj(e)
  const actor = typeof r.actor === 'string' ? r.actor : obj(r.actor)
  const target = typeof r.target === 'string' ? r.target : obj(r.target)
  return {
    at: num(r.at), event: redactText(r.event, 80), action: redactText(r.action || '', 60),
    code: redactText(r.code || '', 60), requestId: redactText(r.requestId || '', 60),
    actor: typeof actor === 'string' ? redactText(actor, 40) : [redactText(actor.role || '', 20), maskId(actor.userId || actor.id || '')].filter(Boolean).join(' / '),
    target: typeof target === 'string' ? redactText(target, 120) : redactText([target.site, target.kind, target.id].filter(Boolean).join(' / '), 120),
    message: redactText(r.message || '', 160),
  }
}

function dmEventText(e) {
  const r = obj(e)
  const event = str(r.event)
  const map = {
    'fallback.sent': '写操作未能完成，已在原会话降级说明并通知主人',
    'fallback.owner-only': '写操作未能完成，已通知主人',
    'fallback.undelivered': '写操作未能完成，降级说明未送达',
    'fallback.disabled': '写操作未能完成，降级话术未开启',
    'notify.blocked': '平台阻断（登录/验证/风控），已按冷却提醒主人',
    'notify.paused': '平台被标记为风控暂停',
    'responder.replied': '已回复一条私信',
    'responder.rejected': '未回复（不在允许范围）',
  }
  return map[event] || redactText([event, r.code ? `（${r.code}）` : '', r.action ? `· ${r.action}` : ''].join(''), 120)
}

function noticeView(v) {
  const n = obj(v)
  const paused = obj(n.paused)
  return {
    paused: Object.fromEntries(Object.entries(paused).slice(0, 10).map(([k, x]) => [k, { state: redactText(obj(x).state, 40), at: num(obj(x).at) }])),
    pending: num(n.pending, 0),
    last: Object.fromEntries(Object.entries(obj(n.last)).slice(0, 10).map(([k, x]) => [k, num(x)])),
    log: arr(n.log).slice(-10).map((x) => ({
      at: num(x?.at), site: redactText(x?.site || '', 20), state: redactText(x?.state || '', 30),
      event: redactText(x?.event || x?.type || '', 40), text: redactText(x?.text || x?.message || '', 120),
    })),
  }
}

function diagProject(d) {
  const x = obj(d)
  const s = obj(x.summary)
  const failures = arr(s.failures).slice(0, 10).map((f) => ({
    code: redactText(f?.code || f?.kind || '', 60), count: num(f?.count), reason: redactText(f?.reason || f?.message || '', 160), lastAt: num(f?.lastAt || f?.at),
  }))
  return {
    generatedAt: num(x.generatedAt),
    total: num(s.total),
    byEvent: Object.fromEntries(Object.entries(obj(s.byEvent)).slice(0, 30).map(([k, v]) => [redactText(k, 60), num(v)])),
    byCode: Object.fromEntries(Object.entries(obj(s.byCode)).slice(0, 30).map(([k, v]) => [redactText(k, 60), num(v)])),
    failures,
  }
}

function countBy(events, key) {
  const out = {}
  for (const e of Array.isArray(events) ? events : []) {
    const k = redactText(obj(e)[key] || '', 60)
    if (!k) continue
    out[k] = (out[k] || 0) + 1
  }
  return out
}

const CAP_LABELS = Object.freeze({
  like: '点赞', favorite: '收藏', follow: '关注', unfollow: '取消关注', comment: '发布评论', replyComment: '回复评论',
  coin: '投币', danmaku: '发送弹幕', share: '分享到群', dmReply: '私信回复', dmSendVideo: '私信发送视频',
})

function capabilityRows({ gatewayCaps, fallbackReport }) {
  if (Array.isArray(fallbackReport) && fallbackReport.length) {
    return fallbackReport.map((r) => {
      const x = obj(r)
      const supported = x.supported === true || x.label === '可用'
      const lf = obj(x.lastFailure)
      return {
        site: str(x.site), siteLabel: SITE_LABEL[str(x.site)] || str(x.site),
        action: str(x.action), label: redactText(x.label || (supported ? '可用' : '未通过/平台不支持'), 40),
        supported,
        reason: redactText(x.reason || lf.code || lf.kind || '', 80),
        lastFailureAt: num(lf.at),
      }
    })
  }
  return Object.entries(obj(gatewayCaps)).map(([action, ok]) => ({
    site: '', siteLabel: '全部', action, label: ok === true ? '可用' : '未通过/平台不支持', supported: ok === true,
    reason: ok === true ? '' : '未开放或平台无可用执行器', lastFailureAt: 0,
  }))
}

function safeLine(v, max = 100) {
  const s = typeof v === 'string' ? v : typeof v === 'object' && v ? JSON.stringify(v) : String(v ?? '')
  return redactText(s.replace(/\s+/g, ' '), max)
}

/** 待送达提醒在总览里只说人话：哪个平台、为什么，不把整条 JSON 拼出来。 */
function reminderWhy(r) {
  const site = SITE_LABEL[str(r?.site)] || ''
  const why = { verify: '要人工过验证', login_required: '登录掉了', restricted: '被平台限制了', rate_limit: '被限流了' }[str(r?.state)] || ''
  if (!site && !why) return '。'
  return `：${site}${site && why ? '，' : ''}${why}。`
}

function beijingDay(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n + 8 * 3600 * 1000)
  return d.toISOString().slice(0, 10)
}
