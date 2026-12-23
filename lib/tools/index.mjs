/**
 * 鱼游记工具面（归属：tools，W13；A08 接线 / D06 提醒 / E11 语气）。
 * 20 个模型工具，按宿主会话动态给定义：
 *   - 主人私聊（authority=5 且 userId 是绑定主人）：全部 20 个；
 *   - 授权群（群在 config.groups 中且宿主 authority≥1）：只给 5 个公共工具，并按 policy
 *     的等级门槛/配额进一步收紧：fish_view_video、fish_search_video、fish_read_diary、
 *     fish_request_action、fish_check_progress；
 *   - 陌生人、未授权群、错 bot/selfId/平台、authority<1：[]。
 * 每次 execute 都重新核验会话（权限、群、主人）与业务能力（policy.allowed/guard），
 * 异步等待后再核验会话是否变化。写操作只登记审批单，绝不直接调用平台写入；
 * 只有主人私聊的 fish_approve_request 才调用 jobs.approve + gateway.execute。
 * register() 幂等：挂 ctx.tool 工厂、-router 直连 transport（提醒/回执）、写入执行器
 * 注册（若 writer 已就绪）、job.done → social 记账、60s 心跳（runtime.tick + notify.flush）。
 * 本模块不注册任何 ctx.command（命令入口为零）。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7（网上冲浪 1.4.0，CC BY-NC-SA 4.0）。
 * 改动：把旧 lib/entry.mjs 的 defineTool 工具面重写为 ESM 零依赖 .mjs，接入 v1 服务
 * （policy/jobs/gateway/memory/journal/accounts/browse/notify），补齐输入校验、异步后
 * 会话复核、群内仅公共内容、以及审批/回执/未知结果文案；旧文件仅留作 v0.1 基线兼容。
 */
import { randomUUID } from 'node:crypto'
import { FishError, ERROR_CODES } from '../core/errors.mjs'
import { stableKey } from '../core/ids.mjs'
import { receiptIdOf } from '../router/index.mjs'
import { approveAndExecute } from '../jobs/approve.mjs'
import { coinOf } from '../jobs/index.mjs'
import { redactText } from '../notify/redact.mjs'
import { fromBiliCode } from '../adapters/bili-write/common.mjs'
import { withHostDefaults } from '../config/host-defaults.mjs'

export const IMPLEMENTED = true

export const OWNER_TOOLS = Object.freeze([
  'fish_view_video',
  'fish_search_video',
  'fish_preview_video',
  'fish_check_progress',
  'fish_read_diary',
  'fish_request_action',
  'fish_list_pending',
  'fish_approve_request',
  'fish_reject_request',
  'fish_read_summary',
  'fish_share_summary',
  'fish_manage_account',
  'fish_browse_now',
  'fish_search_bili',
  'fish_search_douyin',
  'fish_migrate_status',
  'fish_migrate_dryrun',
  'fish_migrate_apply',
  'fish_migrate_rollback',
  'fish_search_comments',
])
export const GROUP_TOOLS = Object.freeze([
  'fish_view_video',
  'fish_search_video',
  'fish_check_progress',
  'fish_read_diary',
  'fish_request_action',
])
export const toolNames = OWNER_TOOLS

const SITE_LABEL = Object.freeze({ bili: 'B 站', douyin: '抖音' })
const REQUEST_ACTIONS = Object.freeze(['like', 'favorite', 'follow', 'unfollow', 'comment', 'coin', 'danmaku'])
const ACTION_TEXT = Object.freeze({
  like: '点赞', favorite: '收藏', follow: '关注', unfollow: '取消关注',
  comment: '评论', replyComment: '回复评论', coin: '投币', danmaku: '发送弹幕',
  share: '分享', dmReply: '私信回复', dmSendVideo: '私信发送视频',
})
const STATE_TEXT = Object.freeze({
  pending: '待审（等待主人私聊批准）',
  approved: '已批准，等待执行',
  running: '执行中或等待核对',
  done: '已确认',
  unknown: '结果不明，请站内核对，勿重试',
  failed: '失败',
  expired: '已过期',
  rejected: '已拒绝',
})
const MSG_OUTSIDE = '仅限已绑定的主人私聊或授权群。'
const MSG_OWNER_ONLY = '该工具仅限绑定主人私聊。'
const MSG_RANK = '当前等级暂不可用该工具。'
const MSG_CHANGED = '会话身份已变化，未返回结果。'
const MSG_GENERIC = '未能确认。请检查原文、权限、额度、账号或编号；已提交过的操作请先查进度。'
const MSG_AUTH_SEARCH = '搜索需要登录或验证，已拒绝结果；请主人先在本机完成后再试。'
const MSG_SEARCH_DOWN = '搜索服务暂时无法确认，未返回结果，请稍后再试。'
const MSG_BILI_UNVERIFIED = 'B 站视频暂无法核实是否公开，请在主人私聊查看。'
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
const BIDI = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g

// ───────────────────────────── 基础校验 ─────────────────────────────

function fail(message) {
  return { ok: false, message: String(message || MSG_GENERIC) }
}
function ok(message) {
  return { ok: true, message: String(message ?? '') }
}

/** 单行清洗：去控制符/双向符，压空白，截断。 */
function clean(value, max = 100) {
  return String(value ?? '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function isPlain(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function normSite(value) {
  const s = String(value ?? '').trim().toLowerCase()
  if (s === 'bili' || s === 'bilibili' || s === 'b 站' || s === 'b站') return 'bili'
  if (s === 'douyin' || s === '抖音') return 'douyin'
  return ''
}

function expectArgs(args, allowed) {
  if (args === undefined || args === null) return {}
  if (!isPlain(args)) throw new FishError(ERROR_CODES.INVALID_INPUT, '参数格式不对。')
  for (const key of Object.keys(args)) {
    if (!allowed.includes(key)) throw new FishError(ERROR_CODES.INVALID_INPUT, '参数格式不对。')
  }
  return args
}

/** 文本参数：拒绝控制字符（可选允许换行）；长度按 trim 后计。 */
function textArg(value, { max = 100, min = 1, multiline = false, required = false, name = '内容' } = {}) {
  if (value === undefined || value === null) {
    if (required) throw new FishError(ERROR_CODES.INVALID_INPUT, `缺少${name}。`)
    return ''
  }
  if (typeof value !== 'string') throw new FishError(ERROR_CODES.INVALID_INPUT, `${name}格式不对。`)
  const bad = multiline
    ? /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/
    : /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/
  if (bad.test(value)) throw new FishError(ERROR_CODES.INVALID_INPUT, `${name}含有不支持的控制字符。`)
  const text = value.trim()
  if (text.length < min) throw new FishError(ERROR_CODES.INVALID_INPUT, min <= 1 ? `缺少${name}。` : `${name}太短。`)
  if (text.length > max) throw new FishError(ERROR_CODES.INVALID_INPUT, `${name}太长了（最多 ${max} 字）。`)
  return text
}

function intArg(value, { min, max, fallback }) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isInteger(value)) {
    throw new FishError(ERROR_CODES.INVALID_INPUT, '参数格式不对。')
  }
  if (value < min || value > max) throw new FishError(ERROR_CODES.INVALID_INPUT, '参数超出范围。')
  return value
}

const SHARE_URL_RE = /https?:\/\/[^\s<>"'，。！？、；：）】》「」]+/gi
const BV_RE = /(?:^|[^0-9A-Za-z])(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/

/**
 * 从整段分享文案里挑出第一条 B 站 / 抖音链接（抖音「复制打开抖音」口令、B 站「【标题】链接」都行）；
 * 只有裸 BV 号时补成规范链接。挑不到返回原文，交给 urlArg 报错。
 */
export function pickShareUrl(value) {
  const text = typeof value === 'string' ? value.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '') : ''
  const urls = (text.match(SHARE_URL_RE) || []).map((u) => u.replace(/[.,;:!?)\]}'"]+$/g, ''))
  for (const u of urls) {
    try { if (/(?:^|\.)(?:bilibili\.com|b23\.tv|bili2233\.cn|douyin\.com|iesdouyin\.com)$/i.test(new URL(u).hostname)) return u } catch { /* 跳过坏链接 */ }
  }
  if (urls.length) return urls[0]
  const bv = BV_RE.exec(text)
  return bv ? `https://www.bilibili.com/video/${bv[1]}` : text.trim()
}

/** 只收单条 http(s) 视频链接（可以是整段分享文案，自动挑出链接）；拒绝控制字符、超长。 */
function urlArg(value) {
  const input = typeof value === 'string' ? value.trim() : ''
  if (!input || input.length > 2000) throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出一个有效的视频链接。')
  const raw = pickShareUrl(input)
  if (!raw || raw.length > 500) throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出一个有效的视频链接。')
  if (/[\s\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e]/.test(raw)) throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出一个有效的视频链接。')
  let u
  try { u = new URL(raw) } catch { throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出一个有效的视频链接。') }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出一个有效的视频链接。')
  const host = u.hostname.toLowerCase()
  let site = ''
  if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv' || host === 'bili2233.cn') site = 'bili'
  else if (host === 'douyin.com' || host.endsWith('.douyin.com') || host === 'iesdouyin.com' || host.endsWith('.iesdouyin.com')) site = 'douyin'
  if (!site) throw new FishError(ERROR_CODES.INVALID_INPUT, '只支持 B 站或抖音的视频链接。')
  return { url: raw, site, host }
}

function jobCode(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (/^job_[a-f0-9]{32}$/.test(raw)) return raw
  if (/^[a-f0-9]{32}$/.test(raw)) return 'job_' + raw
  return ''
}

function safeLine(value, max = 120) {
  return String(value ?? '').replace(BIDI, '').replace(CONTROL, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function linkOrEmpty(value) {
  const raw = clean(value, 400)
  if (!raw) return ''
  try {
    const u = new URL(raw)
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return ''
    return u.toString()
  } catch {
    return ''
  }
}

function siteOfHost(url) {
  try {
    const host = new URL(url).hostname.toLowerCase()
    if (host === 'bilibili.com' || host.endsWith('.bilibili.com') || host === 'b23.tv') return 'bili'
    if (host === 'douyin.com' || host.endsWith('.douyin.com') || host.endsWith('.iesdouyin.com')) return 'douyin'
  } catch { /* 非规范链接不推断站点 */ }
  return ''
}

function hhmm(value) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
  if (!m) return null
  const h = Number(m[1])
  const mi = Number(m[2])
  if (h > 23 || mi > 59) return null
  return h * 60 + mi
}

function isQuiet(config, at) {
  const start = hhmm(config?.quietStart)
  const end = hhmm(config?.quietEnd)
  if (start === null || end === null || start === end) return false
  const d = new Date(Number(at) + 8 * 3600 * 1000)
  const mins = d.getUTCHours() * 60 + d.getUTCMinutes()
  return start < end ? mins >= start && mins < end : mins >= start || mins < end
}

function fmtTime(at) {
  const n = Number(at)
  if (!Number.isFinite(n) || n <= 0) return ''
  const d = new Date(n + 8 * 3600 * 1000)
  const p = (x) => String(x).padStart(2, '0')
  return `${d.getUTCMonth() + 1}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

// fish_preview_video：W8 的诊断串（英文 code / kind）一律翻成中文再回给用户，绝不回显英文诊断。
const PREVIEW_REASON_TEXT = Object.freeze({
  AUTO_BROWSE_DISABLED: '自动浏览还没开启，可以手动试读，或请主人先打开自动浏览。',
  ADAPTER_NOT_AVAILABLE: '这个平台的读取服务还没就绪，稍后再试试吧。',
  NO_ELIGIBLE_CANDIDATES: '这次没有找到合适的候选内容，换个关键词试试吧。',
  PAUSED: '这个站点暂时暂停了浏览，等主人恢复后再试吧。',
  QUIET_HOURS: '现在是免打扰时段，晚点再试吧。',
  NO_PUBLIC_ITEMS: '没有找到可以公开试读的内容，换个关键词试试吧。',
  UNSUPPORTED_SITE: '站点只能是 bili 或 douyin。',
  PREVIEW_FAILED: '这次试读没能完成，稍后再试吧。',
  NOT_CONFIGURED: '试读服务还没配置好，请主人先检查一下。',
  NOT_IMPLEMENTED: '试读服务还没准备好，稍后再试吧。',
  LOGIN: '需要先登录才能试读，请主人先在本机完成登录再试。',
  AUTH: '需要先登录才能试读，请主人先在本机完成登录再试。',
  VERIFY: '平台需要验证码或滑块验证，请主人先在本机完成验证再试。',
  RESTRICTED: '平台当前访问受限，稍后再试吧。',
  RATE_LIMITED: '访问太频繁了，稍后再试吧。',
  RATE_LIMIT: '访问太频繁了，稍后再试吧。',
  TIMEOUT: '平台响应超时了，稍后再试吧。',
  UNAVAILABLE: '平台暂时不可用，稍后再试吧。',
  BLOCKED: '平台暂时拦住了访问，稍后再试吧。',
  UNKNOWN_SENT: '这次试读结果不明，稍后再试吧。',
  UNKNOWN: '这次试读结果不明，稍后再试吧。',
  FAILED: '这次试读没成功，稍后再试吧。',
  TARGET_UNAVAILABLE: '目标内容暂时不可用，换一个试试吧。',
  FORBIDDEN: '没有权限查看这个内容。',
})

function previewReasonText(reason) {
  const raw = String(reason ?? '').trim()
  if (!raw) return '暂时没有可试读的内容。'
  if (PREVIEW_REASON_TEXT[raw]) return PREVIEW_REASON_TEXT[raw]
  const up = raw.toUpperCase()
  if (PREVIEW_REASON_TEXT[up]) return PREVIEW_REASON_TEXT[up]
  // 未知的英文诊断串（含 snake_case / 冒号错误码）不回显，给一句中文兜底。
  if (/^[\x20-\x7e]+$/.test(raw)) return '暂时没有可试读的内容。'
  return raw.length > 160 ? raw.slice(0, 160) : raw
}

// ───────────────────────────── 工厂 ─────────────────────────────

/**
 * @param {{ runtime?: any, getRuntime?: () => any }} [deps]
 */
export function createTools(deps = {}) {
  const state = { runtime: deps.runtime || (typeof deps.getRuntime === 'function' ? deps.getRuntime() : null) }
  if (!state.runtime && typeof deps.getRuntime === 'function') state.runtime = deps.getRuntime()
  const rt = () => state.runtime || (typeof deps.getRuntime === 'function' ? deps.getRuntime() : null) || {}
  // 每次 register 是一代；dispose 后递增代次，旧闭包（旧 factory 产出的 execute）永久失效。
  // 不能只用一个布尔：stop→start 后旧闭包会随布尔复位而“复活”。
  let generation = 0

  function conf(runtime = rt()) {
    const base = runtime.config && typeof runtime.config === 'object' ? runtime.config : {}
    const live = runtime.ctx?.config
    if (live && typeof live === 'object' && live !== base) {
      const out = { ...base, ...live }
      // 宿主活配置里空字符串的旧键不覆盖已归一化的值
      for (const k of Object.keys(live)) if (live[k] === '' && base[k] !== undefined && base[k] !== '') out[k] = base[k]
      return withHostDefaults(out, runtime.ctx)
    }
    return base
  }
  function nowOf(runtime = rt()) {
    const n = Number(runtime.clock?.now?.())
    return Number.isFinite(n) ? n : Date.now()
  }

  // ── 会话访问校验（移植 v0.1 access，扩展到群友）──
  function access(where) {
    const c = conf()
    const s = where?.session
    const t = where?.target ?? s?.target
    const chat = where?.chat
    if (!s || !t || typeof s !== 'object' || typeof t !== 'object') return null
    const platform = s.platform ?? s.bot?.platform ?? t.platform
    const instance = s.bot?.id ?? t.botId
    const self = s.selfId ?? s.bot?.selfId
    if (!c.platform || !c.instance || !c.self || !c.owner) return null
    if (platform !== c.platform || instance !== c.instance || self !== c.self) return null
    if (t.botId !== c.instance || t.platform !== c.platform) return null
    const userId = typeof s.userId === 'string' ? s.userId : ''
    if (!/^[1-9]\d*$/.test(userId)) return null
    const isDirect = s.isDirect === true ? true : s.isDirect === false ? false : undefined
    const sType = s.type === 'private' || s.type === 'group' ? s.type : undefined
    const kind = chat?.kind ?? sType ?? (isDirect === true ? 'private' : isDirect === false ? 'group' : undefined)
    if (kind !== 'private' && kind !== 'group') return null
    if (isDirect !== undefined && isDirect !== (kind === 'private')) return null
    if (sType !== undefined && sType !== kind) return null
    if (chat?.userId !== undefined && String(chat.userId) !== userId) return null
    const authorityRaw = Number(s.authority)
    if (!Number.isInteger(authorityRaw) || authorityRaw < 1) return null
    const authority = Math.min(5, authorityRaw)
    const base = {
      platform: 'qq',
      bot: `${c.platform}:${c.instance}:${c.self}`,
      user: userId,
      authority,
      id: typeof s.messageId === 'string' || typeof s.messageId === 'number' ? String(s.messageId).slice(0, 120) : '',
    }
    if (kind === 'private') {
      const owner = String(c.owner)
      if (!(t.type === 'private' && userId === owner && authority === 5 && String(t.id ?? '') === userId)) return null
      return { ...base, kind: 'private', chat: userId, ownerId: owner, groupId: undefined }
    }
    const gid = String(t.id ?? '')
    const groups = Array.isArray(c.groups) ? c.groups.map((g) => String(g)) : []
    if (!(t.type === 'group' && gid && groups.includes(gid))) return null
    return { ...base, kind: 'group', chat: gid, ownerId: undefined, groupId: gid }
  }

  function classify(acc) {
    const runtime = rt()
    const meta = {
      platform: 'qq',
      userId: acc.user,
      groupId: acc.kind === 'group' ? acc.chat : undefined,
      authority: acc.authority,
      ownerId: acc.kind === 'private' ? acc.user : undefined,
    }
    try {
      const actor = runtime.policy?.classify?.(meta)
      if (actor && typeof actor.role === 'string') return actor
    } catch (e) {
      if (e?.code !== 'NOT_IMPLEMENTED') { /* 低于 policy 异常时用本地口径，不泄细节 */ }
    }
    const c = conf()
    if (acc.kind === 'private' && acc.user === String(c.owner) && acc.authority === 5) {
      return { role: 'owner', userId: acc.user, authority: acc.authority }
    }
    return { role: 'member', userId: acc.user, groupId: acc.chat, authority: acc.authority }
  }

  const CAP_RANK_KEY = { view: 'groupQueryRank', query: 'groupQueryRank', search: 'groupSearchRank', request: 'groupRequestRank' }
  function localAllowed(acc, cap) {
    if (acc.kind === 'private') return true
    const c = conf()
    const raw = Number(c[CAP_RANK_KEY[cap] ?? 'groupQueryRank'])
    const need = Number.isFinite(raw) ? Math.max(0, Math.min(5, Math.floor(raw))) : 1
    return need >= 1 && acc.authority >= need
  }
  function allowed(actor, acc, cap) {
    if (actor.role === 'owner') return true
    try {
      const r = rt().policy?.allowed?.(actor, cap)
      if (typeof r === 'boolean') return r
    } catch (e) { if (e?.code !== 'NOT_IMPLEMENTED') { /* 回退本地等级 */ } }
    return localAllowed(acc, cap)
  }

  const TOOL_CAP = { fish_view_video: 'view', fish_search_video: 'search', fish_read_diary: 'query', fish_check_progress: 'query', fish_request_action: 'request' }
  const OWNER_ONLY = new Set(OWNER_TOOLS.filter((n) => !GROUP_TOOLS.includes(n)))

  /** 给工具工厂用：当前会话可见的工具名。只读、无副作用。 */
  function visibleNames(where) {
    const acc = access(where)
    if (!acc) return []
    const actor = classify(acc)
    if (actor.role === 'owner') return OWNER_TOOLS.slice()
    if (actor.role !== 'member') return []
    return GROUP_TOOLS.filter((name) => allowed(actor, acc, TOOL_CAP[name]))
  }

  // ── 统一执行包装：核验 → 能力 → 执行 → 复核会话 → 安全错误 ──
  async function runTool(name, where, args, task, gen) {
    if (gen !== generation) return fail('模块已停用')
    if (!state.runtime && !(typeof deps.getRuntime === 'function' && deps.getRuntime())) {
      return fail('鱼游记运行时尚未就绪（NOT_CONFIGURED）。')
    }
    const acc = access(where)
    if (!acc) return fail(MSG_OUTSIDE)
    const actor = classify(acc)
    if (OWNER_ONLY.has(name)) {
      if (acc.kind !== 'private' || actor.role !== 'owner') return fail(MSG_OWNER_ONLY)
    } else if (actor.role !== 'owner') {
      const cap = TOOL_CAP[name]
      if (!cap || actor.role !== 'member' || !allowed(actor, acc, cap)) return fail(MSG_RANK)
    }
    let out
    try {
      out = await task({ acc, actor, args: args === undefined || args === null ? {} : args })
    } catch (error) {
      out = fail(errorMessage(name, error))
    }
    const again = access(where)
    if (!again || again.user !== acc.user || again.chat !== acc.chat || again.kind !== acc.kind || again.bot !== acc.bot) {
      return fail(MSG_CHANGED)
    }
    try {
      const runtime = rt()
      if (typeof runtime.audit?.record === 'function') {
        Promise.resolve(runtime.audit.record({
          event: 'tool.call', tool: name, ok: out?.ok === true, kind: acc.kind,
          userId: acc.user, ...(acc.kind === 'group' ? { groupId: acc.chat } : {}), at: nowOf(),
        })).catch(() => {})
      }
    } catch { /* 审计失败不影响工具结果 */ }
    // fix8 N-3：工具统一出口最后一步脱敏（videoMessage/searchAll 内部也逐字段先掩）。
    if (out && typeof out === 'object' && typeof out.message === 'string') {
      out = { ...out, message: redactText(out.message) }
    }
    return out
  }

  function errorMessage(name, error) {
    const code = error?.code
    if (code === 'NOT_IMPLEMENTED') {
      return name === 'fish_approve_request'
        ? '已批准，但发布通道尚未接入，暂未执行。请稍后查看进度。'
        : '这项功能还没准备好，请稍后再试。'
    }
    if (code === 'CRYPTO') return MSG_GENERIC
    if (error instanceof FishError) return safeLine(redactText(error.message), 300) || MSG_GENERIC
    if (code === 'PLATFORM_LOGIN' || code === 'PLATFORM_VERIFY' || code === 'PLATFORM_RESTRICTED' || code === 'PLATFORM_RATE_LIMITED') {
      return '需要登录或验证后才能继续，已未返回结果；请主人先在本机完成后再试。'
    }
    if (code === 'PLATFORM_UNSUPPORTED' || code === 'PLATFORM_NO_UI' || code === 'TARGET_UNAVAILABLE') {
      return '这个平台暂时无法完成该操作。'
    }
    if (code === 'BUSY') return '当前查询较多，请稍后再试。'
    if (code === 'COOLDOWN') return '查询太频繁了，请稍等一下再试。'
    if (code === 'QUOTA_EXCEEDED') return safeLine(redactText(error?.message), 120) || '今日次数已达上限，请明日再试。'
    return MSG_GENERIC
  }

  /** 群内配额 + 并发锁；主人直接执行。policy 未就绪时按本地降级（不阻塞离线检查）。 */
  async function withSlot(kind, actor, acc, task, toolName) {
    const runtime = rt()
    const policy = runtime.policy
    if (typeof policy?.withQuerySlot === 'function') {
      try {
        return await policy.withQuerySlot(task, { kind, actor })
      } catch (error) {
        if (error?.code !== 'NOT_IMPLEMENTED') throw error
      }
    }
    if (actor.role === 'owner') return await task()
    if (typeof policy?.consume === 'function') {
      try {
        const r = await policy.consume(kind, actor)
        if (!r?.allowed) throw new FishError(ERROR_CODES.QUOTA_EXCEEDED, r?.reason || '今日次数已达上限，请明日再试。')
      } catch (error) {
        if (error?.code !== 'NOT_IMPLEMENTED') throw error
      }
    } else if (!localAllowed(acc, kind === 'search' ? 'search' : 'query')) {
      throw new FishError(ERROR_CODES.FORBIDDEN, MSG_RANK)
    }
    return await task()
  }

  async function consumeRequest(actor, acc) {
    if (actor.role === 'owner') return
    const policy = rt().policy
    if (typeof policy?.consume === 'function') {
      try {
        const r = await policy.consume('request', actor)
        if (!r?.allowed) throw new FishError(ERROR_CODES.QUOTA_EXCEEDED, r?.reason || '今日申请已达上限，请明日再试。')
        return
      } catch (error) {
        if (error?.code !== 'NOT_IMPLEMENTED') throw error
      }
    }
    if (!localAllowed(acc, 'request')) throw new FishError(ERROR_CODES.FORBIDDEN, MSG_RANK)
  }

  // ── 结果/文案 ──
  function labelOf(action) {
    return ACTION_TEXT[action] || safeLine(action, 20)
  }
  function authorOf(x) {
    const a = x?.author ?? x?.owner ?? x?.up ?? x?.user ?? x?.creator
    if (typeof a === 'string') return clean(a, 60)
    if (isPlain(a)) return clean(a.name ?? a.nickname ?? a.uname ?? a.title ?? '', 60)
    return clean(x?.authorName ?? x?.upName ?? x?.nickname ?? x?.ownerName ?? '', 60)
  }
  function titleOf(x) {
    return clean(x?.title ?? x?.videoTitle ?? x?.name ?? x?.desc ?? '', 140)
  }
  function summaryOf(x) {
    return clean(x?.summary ?? x?.description ?? x?.desc ?? x?.intro ?? x?.dynamic ?? '', 260)
  }
  function urlOf(site, x) {
    const cand = [x?.url, x?.webUrl, x?.web_url, x?.link, x?.shareUrl, x?.share_url, x?.shortUrl, x?.href, x?.canonicalUrl]
    for (const c of cand) {
      const u = linkOrEmpty(c)
      if (u) return u
    }
    const bvid = typeof x?.bvid === 'string' ? x.bvid : ''
    if (site === 'bili' && /^BV[0-9A-Za-z]{10}$/.test(bvid)) return `https://www.bilibili.com/video/${bvid}`
    const id = x?.awemeId ?? x?.aweme_id ?? x?.videoId ?? x?.id
    if (site === 'douyin' && (typeof id === 'string' || typeof id === 'number') && /^\d{6,25}$/.test(String(id))) return `https://www.douyin.com/video/${id}`
    return ''
  }

  function jobView(job, acc) {
    const isOwner = acc.kind === 'private'
    const lines = []
    lines.push(`申请编号：${safeLine(job.id, 60)}`)
    if (isOwner) {
      lines.push(`申请人：${safeLine(job.actor?.userId ?? job.actor?.user ?? '（未知）', 40)}（${job.actor?.role === 'owner' ? '主人' : '群友'}）`)
    }
    lines.push(`动作：${labelOf(job.action)}`)
    const targetUrl = redactText(job.target?.url || job.target?.canonicalUrl || '')
    const site = normSite(job.target?.site) || siteOfHost(targetUrl)
    lines.push(`目标：${site ? `[${SITE_LABEL[site]}] ` : ''}${linkOrEmpty(targetUrl) || '（链接已隐藏）'}`)
    const body = clean(redactText(jobBody(job.payload)), 120)
    if (body) lines.push(`内容：${body}`)
    if (job.action === 'coin') {
      const coinCount = coinOf(job.payload)
      lines.push(`投币数：${Number.isFinite(coinCount) ? coinCount : '未知'}`)
    }
    lines.push(`状态：${STATE_TEXT[job.state] || safeLine(job.state, 20)}`)
    if (job.state === 'done') {
      const rid = clean(job.receipt?.id ?? '', 80)
      lines.push(rid ? `回执号：${rid}` : '回执号：未取得（请站内核对，勿重试）')
    }
    if (job.state === 'failed' && job.reason?.message) lines.push(`说明：${safeLine(redactText(job.reason.message), 120)}`)
    if (isOwner && Number(job.expiresAt) > 0 && (job.state === 'pending' || job.state === 'approved')) {
      lines.push(`到期：${fmtTime(job.expiresAt)}（北京时间）`)
    }
    if (!isOwner) lines.push('（只能查到你自己提交的申请。）')
    return lines.join('\n')
  }

  /** 正文别名取值（F7）：空串/纯空白视同缺省，返回 text → message → content 第一个有内容的。 */
  function bodyAlias(payload) {
    if (!payload || typeof payload !== 'object') return ''
    for (const key of ['text', 'message', 'content']) {
      const raw = payload[key]
      if (typeof raw === 'string' && raw.trim()) return raw
    }
    return ''
  }

  /**
   * 工单展示正文（B7/F7/F11）：各动作统一按 text → message → content 取第一个有内容的
   * （空串/纯空白视同缺省）；share 这类只有卡片的再说 element。
   * element 不是字符串（卡片/数组）时给安全文本摘要，不把对象直接 String 成 [object Object]。
   */
  function jobBody(payload) {
    if (!payload || typeof payload !== 'object') return ''
    const body = bodyAlias(payload)
    if (body) return body
    const el = payload.element
    if (typeof el === 'string' && el.trim()) return el
    if (el && typeof el === 'object') return elementSummary(el)
    return ''
  }

  /** element 非字符串时的安全摘要：只摘常见正文字段，深度/条数/长度都有上限。 */
  function elementSummary(el) {
    const parts = []
    const walk = (value, depth) => {
      if (parts.length >= 8 || depth > 4) return
      if (typeof value === 'string') {
        const s = value.trim()
        if (s) parts.push(s.slice(0, 120))
        return
      }
      if (Array.isArray(value)) {
        for (const item of value) walk(item, depth + 1)
        return
      }
      if (value && typeof value === 'object' && !Array.isArray(value)) {
        for (const key of ['text', 'content', 'title', 'name', 'summary', 'data']) {
          if (value[key] !== undefined) walk(value[key], depth + 1)
        }
      }
    }
    walk(el, 0)
    const joined = parts.join(' ').trim()
    return joined ? `［卡片］${joined.slice(0, 100)}` : '［卡片内容见站内］'
  }

  function ownerReviewer(acc) {
    return { owner: true, role: 'owner', userId: acc.user, platform: 'qq', authority: 5 }
  }

  // ── 视频渲染 ──
  function videoMessage(site, info, fallbackUrl) {
    // fix8 N-3：标题/作者/链接/简介逐字段先脱敏，再拼装与截断，边界处不把凭据切半。
    const title = redactText(titleOf(info) || '') || '（未取名）'
    const author = redactText(authorOf(info))
    const url = redactText(urlOf(site, info) || linkOrEmpty(fallbackUrl))
    const lines = [`【${SITE_LABEL[site]}】${title}`]
    if (author) lines.push(`作者：${author}`)
    if (url) lines.push(`链接：${url}`)
    const summary = redactText(summaryOf(info))
    if (summary) lines.push(`简介：${summary}`)
    return redactText(lines.join('\n').slice(0, 900))
  }

  /** 看视频：先读公开信息；带了 detail/question 再交给视频理解（抖音常规档会顺带读几条热评）。 */
  async function viewOne(acc, actor, urlInfo, opts = {}) {
    const info = await readVideoInfo(acc, urlInfo)
    const base = videoMessage(urlInfo.site, info || {}, urlInfo.url)
    if (!opts.detail && !opts.question) return base
    return `${base}\n${await understandText(acc, urlInfo, info || {}, opts)}`
  }

  const DEPTH_TEXT = { fast: '快速', normal: '常规', deep: '细看' }
  const SOURCE_TEXT = { title: '标题', description: '简介', stats: '数据', subtitles: '字幕', comments: '评论', frames: '画面' }
  async function understandText(acc, urlInfo, info, opts) {
    const u = rt().understand
    if (typeof u?.understand !== 'function') return '（视频理解服务还没就绪，这次只看了公开信息。）'
    let depth = opts.detail || 'normal'
    let note = ''
    // 细看要抽帧+转写，最长 10 分钟；群里最多常规档，免得一个人占住浏览器
    if (depth === 'deep' && acc.kind !== 'private') { depth = 'normal'; note = '（群里最多看到常规档，细看请主人私聊。）' }
    const site = urlInfo.site
    const video = { ...info, site, url: urlOf(site, info) || urlInfo.url, title: titleOf(info) || info.title, author: authorOf(info) }
    let r
    try {
      r = await u.understand(video, { depth, ...(opts.question ? { question: opts.question } : {}), comments: true })
    } catch {
      return `（这次没看成视频内容，只给了公开信息。）${note}`
    }
    const lines = [`看了（${DEPTH_TEXT[depth]}）：${clean(redactText(r?.summary ?? ''), 600) || '没总结出什么内容。'}`]
    const points = Array.isArray(r?.points) ? r.points.map((p) => clean(redactText(p), 160)).filter(Boolean).slice(0, 5) : []
    if (points.length) lines.push('要点：', ...points.map((p) => `- ${p}`))
    const used = Array.isArray(r?.sources) ? r.sources.map((s) => SOURCE_TEXT[s]).filter(Boolean) : []
    if (used.length) lines.push(`依据：${used.join('、')}`)
    if (note) lines.push(note)
    return redactText(lines.join('\n').slice(0, 1500))
  }

  async function readVideoInfo(acc, urlInfo) {
    const runtime = rt()
    const { site } = urlInfo
    if (site === 'bili') {
      const reader = runtime.biliRead
      if (!reader) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '视频读取服务尚未就绪。')
      const ref = typeof reader.resolveInput === 'function' ? await reader.resolveInput(urlInfo.url) : null
      if (ref && ref.kind && ref.kind !== 'video') throw new FishError(ERROR_CODES.INVALID_INPUT, '只支持查看单个视频的链接。')
      const opaque = acc.kind !== 'private'
      if (opaque) {
        let refPublic = false
        try { refPublic = ref ? reader.isPublic?.(ref) === true : false } catch { refPublic = false }
        // 仅当 resolveInput 明确给出公开证据时才放行；否则等详情再核实
        if (ref && typeof ref.public === 'boolean' && ref.public === false) throw new FishError(ERROR_CODES.FORBIDDEN, MSG_BILI_UNVERIFIED)
        void refPublic
      }
      const detailRef = ref ? { ...(ref.bvid ? { bvid: ref.bvid } : {}), ...(ref.aid ? { aid: ref.aid } : {}), ...(ref.part ? { part: ref.part } : {}), url: ref.url || urlInfo.url } : { url: urlInfo.url }
      const info = await reader.videoDetail(detailRef)
      if (opaque) {
        let isPublic = false
        try { isPublic = reader.isPublic?.(info) === true } catch { isPublic = false }
        if (!isPublic) throw new FishError(ERROR_CODES.FORBIDDEN, MSG_BILI_UNVERIFIED)
      }
      return info
    }
    const reader = runtime.douyinRead
    if (!reader) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '视频读取服务尚未就绪。')
    return await reader.videoDetail({ url: urlInfo.url })
  }

  // ── 搜评论 ──
  // shortcut: B 站最多扫 3 页×20 条 + 5 楼楼中楼，抖音 3 页×50 条 + 5 楼；更深的评论区要翻页工具时再加。
  const COMMENT_SCAN = { biliPages: 3, threads: 5, douyinPages: 3, timeoutMs: 25000 }
  async function searchComments(urlInfo, keyword, limit) {
    const runtime = rt()
    const kw = keyword.toLowerCase()
    const hits = []
    const seen = new Set()
    let scanned = 0
    const take = (c, isReply) => {
      if (!c || hits.length >= limit) return
      const text = clean(c.text ?? c.content ?? '', 300)
      if (!text) return
      const key = String(c.rpid ?? c.cid ?? c.id ?? '') || `${isReply}:${text}`
      if (seen.has(key)) return
      seen.add(key)
      scanned += 1
      if (!text.toLowerCase().includes(kw)) return
      const author = typeof c.author === 'string' ? c.author : c.author?.name ?? c.author?.nickname ?? ''
      hits.push({ author: clean(author, 40), text, likes: Number(c.likes) || 0, isReply })
    }
    const ctl = new AbortController()
    let timer
    // 测试可用 config.commentSearchTimeoutMs 缩短；上限仍是 25 秒
    const limitMs = Math.min(COMMENT_SCAN.timeoutMs, Math.max(10, Number(conf().commentSearchTimeoutMs) || COMMENT_SCAN.timeoutMs))
    const timeout = new Promise((resolve) => { timer = setTimeout(() => { ctl.abort(); resolve('timeout') }, limitMs) })
    const scan = async () => {
      if (urlInfo.site === 'bili') {
        const reader = runtime.biliRead
        if (typeof reader?.comments !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '评论读取服务尚未就绪。')
        const ref = typeof reader.resolveInput === 'function' ? await reader.resolveInput(urlInfo.url) : { url: urlInfo.url }
        if (ref && ref.kind && ref.kind !== 'video') throw new FishError(ERROR_CODES.INVALID_INPUT, '只支持单个视频的链接。')
        const vref = { ...(ref?.bvid ? { bvid: ref.bvid } : {}), ...(ref?.aid ? { aid: ref.aid } : {}), url: ref?.url || urlInfo.url }
        const deep = []
        for (let page = 1; page <= COMMENT_SCAN.biliPages && hits.length < limit && !ctl.signal.aborted; page++) {
          const r = await reader.comments(vref, { limit: 20, page })
          for (const c of [...(page === 1 ? r?.hots ?? [] : []), ...(r?.items ?? [])]) {
            take(c, false)
            for (const sub of c?.replies ?? []) take(sub, true)
            if (Number(c?.replyCount) > (c?.replies?.length ?? 0) && c?.rpid) deep.push(c.rpid)
          }
          if (!r?.hasMore) break
        }
        if (typeof reader.thread === 'function') {
          for (const rpid of [...new Set(deep)].slice(0, COMMENT_SCAN.threads)) {
            if (hits.length >= limit || ctl.signal.aborted) break
            try {
              const t = await reader.thread(vref, rpid, { limit: 20 })
              for (const sub of t?.items ?? []) take(sub, true)
            } catch { /* 某楼读不到不影响其余 */ }
          }
        }
        return
      }
      const reader = runtime.douyinRead
      if (typeof reader?.comments !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '评论读取服务尚未就绪。')
      const r = await reader.comments({ url: urlInfo.url }, { limit: 50, pages: COMMENT_SCAN.douyinPages, hotLimit: 0, includeReplies: true, maxReplyThreads: COMMENT_SCAN.threads, replyLimit: 20, signal: ctl.signal })
      for (const c of r?.comments ?? []) {
        take(c, false)
        for (const sub of c?.replies ?? []) take(sub, true)
      }
    }
    let timedOut = false
    const running = scan().then(() => 'done')
    running.catch(() => {}) // 超时后才失败的读取不再上抛
    try {
      timedOut = (await Promise.race([running, timeout])) === 'timeout'
    } catch (error) {
      // 超时被中止的读取不算失败；已经找到的照样交付
      if (!ctl.signal.aborted) throw error
      timedOut = true
    } finally {
      clearTimeout(timer)
      ctl.abort()
    }
    return { hits, scanned, timedOut }
  }

  // ── 搜索 ──
  function searchAuthError(error) {
    const code = error?.code
    if (code === 'PLATFORM_LOGIN' || code === 'PLATFORM_VERIFY' || code === 'PLATFORM_RESTRICTED') return true
    const kind = String(error?.kind ?? '').toLowerCase()
    return ['login', 'verify', 'auth', 'restricted', 'captcha'].includes(kind)
  }

  function pickSearchItems(site, raw) {
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : Array.isArray(raw?.results) ? raw.results : Array.isArray(raw?.list) ? raw.list : []
    return list
  }

  async function searchSite(acc, actor, site, query, limit = 3) {
    const runtime = rt()
    const c = conf()
    if (site === 'douyin' && c.douyin !== true) {
      return { items: [], skipped: true, note: '抖音浏览还没开启（需要主人先在配置里打开）。' }
    }
    let raw
    if (site === 'bili') {
      if (!runtime.biliRead) return { items: [], failed: true, error: new FishError(ERROR_CODES.NOT_CONFIGURED, 'B 站读取服务尚未就绪。') }
      raw = await runtime.biliRead.search(query, { limit: Math.max(limit, 6) })
    } else {
      if (!runtime.douyinRead) return { items: [], failed: true, error: new FishError(ERROR_CODES.NOT_CONFIGURED, '抖音读取服务尚未就绪。') }
      raw = await runtime.douyinRead.search(query, { limit: Math.max(limit, 3) })
    }
    const list = pickSearchItems(site, raw)
    const out = []
    const seen = new Set()
    const opaque = acc.kind !== 'private'
    for (const item of list) {
      if (out.length >= limit) break
      if (!isPlain(item)) continue
      if (site === 'bili' && opaque) {
        let pub = false
        try { pub = runtime.biliRead?.isPublic?.(item) === true } catch { pub = false }
        if (!pub) continue
      }
      const url = urlOf(site, item)
      if (!url) continue
      const key = stableKey('v', url)
      if (seen.has(key)) continue
      seen.add(key)
      out.push({
        site,
        title: redactText(titleOf(item) || '') || '（未取名）',
        author: redactText(authorOf(item)),
        url: redactText(url),
      })
    }
    return { items: out }
  }

  async function searchAll(acc, actor, query, askedSites) {
    const runtime = rt()
    const results = []
    const failures = []
    for (const site of askedSites) {
      try {
        const r = await withSlot('search', actor, acc, () => searchSite(acc, actor, site, query), 'fish_search_video')
        if (r.skipped) { failures.push({ site, message: r.note, skipped: true }); continue }
        results.push(...r.items)
      } catch (error) {
        if (searchAuthError(error)) throw new FishError(ERROR_CODES.FORBIDDEN, MSG_AUTH_SEARCH)
        if (error instanceof FishError && (error.code === 'QUOTA_EXCEEDED' || error.code === 'FORBIDDEN' || error.code === 'COOLDOWN' || error.code === 'BUSY')) throw error
        failures.push({ site, message: error?.code === 'NOT_IMPLEMENTED' ? '搜索服务还没准备好' : '暂时无法确认' })
      }
    }
    if (!results.length) {
      const hardFail = failures.filter((f) => !f.skipped)
      if (hardFail.length) {
        if (hardFail.every((f) => f.message === '搜索服务还没准备好')) throw new FishError(ERROR_CODES.NOT_IMPLEMENTED, 'search')
        throw new FishError(ERROR_CODES.INTERNAL, MSG_SEARCH_DOWN)
      }
      const notes = failures.map((f) => f.message).filter(Boolean)
      return { items: [], message: notes.length ? `没有找到相关视频。${notes[0]}` : '没有找到相关视频，换个关键词试试。' }
    }
    const lines = ['找到这些公开视频（只列规范链接）：']
    let n = 1
    for (const it of results) {
      lines.push(`${n}. 【${SITE_LABEL[it.site]}】${it.title}`)
      if (it.author) lines.push(`   作者：${it.author}`)
      lines.push(`   ${it.url}`)
      n += 1
    }
    const failed = failures.filter((f) => !f.skipped)
    if (failed.length) lines.push(`（${failed.map((f) => SITE_LABEL[f.site]).join('、')} 这次暂时无法确认，先不展示它的结果。）`)
    void runtime
    return { items: results, message: redactText(lines.join('\n')) }
  }

  // ── 旧数据迁移文案（只读状态 / 预演 / 迁移 / 回滚）──
  const MIGRATE_REASON_TEXT = {
    'confirm-required': '需要主人明确确认',
    'no-surf-dir': '没找到旧版网上冲浪数据目录（可在配置 surfDir 手动指定）',
    'nothing-to-migrate': '旧数据目录里没有可迁移的内容',
    'already-applied': '这批旧数据之前已经迁移过了',
    'no-applied-migration': '没有可回滚的迁移记录',
    'no-backup': '没有找到可用的迁移备份',
    'no-backup-dir': '备份目录不存在，无法回滚',
    'bad-backup-name': '备份记录异常，已停止回滚',
    'target-inside-surf-dir': '目标目录落在旧数据目录里，为防覆盖已停止',
    'nothing-to-rollback': '没有可回滚的改动',
    'no-file': '没有找到旧版 fish.json',
    'empty': '旧版 fish.json 是空的',
  }
  function migrateReasonText(reason) {
    const key = typeof reason === 'string' ? reason : ''
    return MIGRATE_REASON_TEXT[key] || (key ? `原因：${safeLine(key, 60)}` : '没有可用的原因说明')
  }
  function migrateStatusText(s) {
    const st = s && typeof s === 'object' ? s : {}
    if (st.running === true) return '正在预演旧数据，请稍候。'
    if (st.error) return `上次迁移预演没有完成：${safeLine(redactText(st.error.message || st.error.code || '未知错误'), 160)}。`
    if (st.checked !== true) return '还没预演过旧数据。可以先做一次只读预演，看看有哪些账号日记、帧图片和浏览器资料可以迁移；预演不会改动任何文件。'
    const report = st.report && typeof st.report === 'object' ? st.report : null
    const lines = []
    if (st.found !== true) {
      lines.push(safeLine(st.hint || '没找到旧版网上冲浪数据，暂时不需要迁移。', 200))
    } else {
      lines.push(`旧数据目录：${safeLine(report?.surfDir || st.surfDir || '', 180) || '（未知）'}`)
      if (report) {
        const j = report.journal && typeof report.journal === 'object' ? report.journal : {}
        lines.push(`账号日记：${Number(j.accounts) || 0} 个账号，历史 ${Number(j.history) || 0} 条，待办 ${Number(j.pending) || 0} 条`)
        lines.push(`帧图片：${Number(report.frames) || 0} 张`)
        const profiles = Array.isArray(report.profiles) ? report.profiles : []
        const names = profiles.map((x) => safeLine(x?.site, 20)).filter(Boolean)
        lines.push(`浏览器资料：${profiles.length} 个${names.length ? `（${names.join('、')}）` : ''}`)
        const keys = Array.isArray(report.settings?.keys) ? report.settings.keys : []
        if (keys.length) lines.push(`旧设置：${keys.length} 项`)
      }
    }
    if (st.applied === true) lines.push('这批旧数据已经迁移过，备份保留在 backups 目录。')
    return lines.join('\n')
  }
  function migrateReportText(report) {
    const r = report && typeof report === 'object' ? report : null
    if (!r) return '没拿到预演结果。'
    return migrateStatusText({ checked: true, found: r.exists === true, hint: r.hint, report: r, applied: false })
  }
  function migrateCountsText(counts) {
    const x = counts && typeof counts === 'object' ? counts : null
    if (!x) return '这次没有需要搬运的条目。'
    const parts = []
    if (Number(x.accounts) > 0) parts.push(`账号日记 ${Number(x.accounts)} 个（历史 ${Number(x.historyImported) || 0}/${Number(x.historyFound) || 0} 条）`)
    if (Number(x.framesFound) > 0) parts.push(`帧图片 ${Number(x.framesCopied) || 0}/${Number(x.framesFound)} 张`)
    if (Number(x.profilesFound) > 0) parts.push(`浏览器资料 ${Number(x.profilesCopied) || 0}/${Number(x.profilesFound)} 个`)
    if (Number(x.historySkipped) > 0 || Number(x.historyFailed) > 0) parts.push(`历史跳过 ${Number(x.historySkipped) || 0} 条、失败 ${Number(x.historyFailed) || 0} 条`)
    return parts.length ? `搬运结果：${parts.join('；')}。` : '这次没有需要搬运的条目。'
  }
  const MIGRATE_TARGET_TEXT = { auto: '（自动判断）', fish: '鱼游记数据', surf: '旧版冲浪数据' }

  // ── 工具实现 ──
  const impl = {
    async fish_view_video({ acc, actor, args }) {
      const a = expectArgs(args, ['url', 'detail', 'question'])
      const u = urlArg(a.url)
      const detail = a.detail === undefined || a.detail === null || a.detail === '' ? '' : String(a.detail).trim().toLowerCase()
      if (detail && !DEPTH_TEXT[detail]) throw new FishError(ERROR_CODES.INVALID_INPUT, '看视频的档位只能是 fast（快速）、normal（常规）或 deep（细看）。')
      const question = a.question === undefined || a.question === null || a.question === '' ? '' : textArg(a.question, { max: 200, name: '问题' })
      const text = await withSlot('view', actor, acc, () => viewOne(acc, actor, u, { detail, question }), 'fish_view_video')
      if (!text) return fail('没有读取到这个视频的公开信息。')
      return ok(text)
    },

    async fish_search_comments({ acc, actor, args }) {
      const a = expectArgs(args, ['url', 'keyword', 'limit'])
      const u = urlArg(a.url)
      const keyword = textArg(a.keyword, { max: 30, required: true, name: '关键词' })
      const limit = intArg(a.limit, { min: 1, max: 20, fallback: 10 })
      const r = await withSlot('view', actor, acc, () => searchComments(u, keyword, limit), 'fish_search_comments')
      const tail = r.timedOut ? `（读了 ${r.scanned} 条就到时间了，后面的没翻完。）` : `（翻了 ${r.scanned} 条评论。）`
      if (!r.hits.length) return ok(`评论区里没找到「${keyword}」${tail}`)
      const lines = [`找到 ${r.hits.length} 条提到「${keyword}」的评论${tail}`]
      r.hits.forEach((h, i) => {
        lines.push(`${i + 1}. ${h.isReply ? '[楼中楼] ' : ''}${h.author || '某位网友'}：${h.text.slice(0, 120)}${h.likes ? `（${h.likes} 赞）` : ''}`)
      })
      return ok(redactText(lines.join('\n').slice(0, 2000)))
    },

    async fish_search_video({ acc, actor, args }) {
      const a = expectArgs(args, ['query', 'site'])
      const query = textArg(a.query, { max: 60, required: true, name: '关键词' })
      const site = a.site === undefined || a.site === null || a.site === '' ? 'all' : String(a.site).trim().toLowerCase()
      if (!['all', 'bili', 'douyin'].includes(site)) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili、douyin 或 all。')
      const asked = site === 'all' ? (conf().douyin === true ? ['bili', 'douyin'] : ['bili']) : [site]
      const r = await searchAll(acc, actor, query, asked)
      if (!r.items.length) return ok(r.message || '没有找到相关视频，换个关键词试试。')
      return ok(r.message)
    },

    async fish_search_bili({ acc, actor, args }) {
      const a = expectArgs(args, ['query'])
      const query = textArg(a.query, { max: 60, required: true, name: '关键词' })
      const r = await searchAll(acc, actor, query, ['bili'])
      return ok(r.message || '没有找到相关视频，换个关键词试试。')
    },

    async fish_search_douyin({ acc, actor, args }) {
      const a = expectArgs(args, ['query'])
      const query = textArg(a.query, { max: 60, required: true, name: '关键词' })
      const r = await searchAll(acc, actor, query, ['douyin'])
      return ok(r.message || '没有找到相关视频，换个关键词试试。')
    },

    async fish_preview_video({ acc, args }) {
      const a = expectArgs(args, ['site', 'term'])
      const site = normSite(a.site)
      if (!site) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin。')
      const term = a.term === undefined || a.term === null || a.term === '' ? '' : textArg(a.term, { max: 40, name: '关键词' })
      const runtime = rt()
      if (typeof runtime.browse?.preview !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '试读服务尚未就绪。')
      const r = await runtime.browse.preview(site, term ? { term } : {})
      const list = pickSearchItems(site, r)
      const lines = []
      let n = 1
      for (const it of list) {
        if (n > 3) break
        const title = titleOf(it) || '（未取名）'
        const url = urlOf(site, it) || linkOrEmpty(it?.url)
        if (!url) continue
        lines.push(`${n}. ${title}\n   ${url}`)
        n += 1
      }
      if (!lines.length) return ok(previewReasonText(r?.reason))
      return ok(['试读（不写历史、不占额度）：', ...lines].join('\n'))
    },

    async fish_check_progress({ acc, actor, args }) {
      const a = expectArgs(args, ['code'])
      const runtime = rt()
      const code = jobCode(a.code)
      if (!code) return ok('没有找到该编号的申请。')
      if (typeof runtime.jobs?.get !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '申请查询尚未就绪。')
      const job = await runtime.jobs.get(code)
      if (!job) return ok('没有找到该编号的申请。')
      if (acc.kind !== 'private') {
        const actorId = job.actor?.userId ?? job.actor?.user ?? job.actor?.id
        if (String(actorId ?? '') !== acc.user || (job.actor?.groupId && String(job.actor.groupId) !== acc.chat)) {
          return ok('只能查询自己提交的申请。')
        }
      }
      void actor
      return ok(jobView(job, acc))
    },

    async fish_read_diary({ acc, args }) {
      const a = expectArgs(args, ['limit'])
      const limit = intArg(a.limit, { min: 1, max: 10, fallback: 5 })
      const runtime = rt()
      let rows = []
      try {
        const snap = runtime.store?.snapshot?.()
        rows = Array.isArray(snap?.diary) ? snap.diary.slice() : []
      } catch { rows = [] }
      const current = rows.filter((row) => row && typeof row === 'object'
        && typeof row.id === 'string' && typeof row.scopeKey === 'string'
        && row.invalid !== true && !(Number(row.invalidAt) > 0))
      const isOwner = acc.kind === 'private'
      const visible = isOwner ? current : current.filter((row) => row.publicOnly === true)
      visible.sort((x, y) => Number(y.at || 0) - Number(x.at || 0))
      const picked = visible.slice(0, limit)
      if (!picked.length) return ok(isOwner ? '还没有日记。' : '还没有可以公开分享的见闻。')
      const lines = [isOwner ? `最近 ${picked.length} 条冲浪见闻：` : `可以公开分享的见闻（${picked.length} 条）：`]
      let n = 1
      for (const row of picked) {
        const site = normSite(row.site) || siteOfHost(row.url || '')
        lines.push(`${n}. 【${SITE_LABEL[site] || '视频'}】${safeLine(row.title, 120) || '（未取名）'}`)
        if (row.author) lines.push(`   作者：${safeLine(row.author, 60)}`)
        const u = linkOrEmpty(row.url)
        if (u) lines.push(`   链接：${u}`)
        if (isOwner && row.summary) lines.push(`   摘要：${safeLine(row.summary, 260)}`)
        n += 1
      }
      if (!isOwner) lines.push('（这里只展示公开可分享的见闻，不含主人的私有记录。）')
      return ok(lines.join('\n'))
    },

    async fish_request_action({ acc, actor, args }) {
      const a = expectArgs(args, ['action', 'url', 'text'])
      const action = typeof a.action === 'string' ? a.action.trim().toLowerCase() : ''
      if (!REQUEST_ACTIONS.includes(action)) throw new FishError(ERROR_CODES.INVALID_INPUT, '不支持的互动动作。')
      const u = urlArg(a.url)
      let text = ''
      if (action === 'comment' || action === 'danmaku') {
        text = textArg(a.text, { max: 200, required: true, name: action === 'comment' ? '评论内容' : '弹幕内容' })
      } else if (a.text !== undefined && a.text !== null && a.text !== '') {
        throw new FishError(ERROR_CODES.INVALID_INPUT, '这个动作不需要附加文字。')
      }
      if (action === 'danmaku' && u.site !== 'bili') throw new FishError(ERROR_CODES.INVALID_INPUT, '抖音暂不支持弹幕。')
      if (action === 'coin' && u.site !== 'bili') throw new FishError(ERROR_CODES.INVALID_INPUT, '抖音暂不支持投币。')
      const runtime = rt()
      if (typeof runtime.jobs?.create !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '申请服务尚未就绪。')
      const c = conf()
      // 目标尽量规范化为 {site, url, bvid?, aid?, awemeId?}；解析失败保留规范 url。
      const target = { site: u.site, url: u.url }
      if (u.site === 'bili') {
        try {
          const ref = await runtime.biliRead?.resolveInput?.(u.url)
          if (ref) {
            if (ref.kind && ref.kind !== 'video') throw new FishError(ERROR_CODES.INVALID_INPUT, '只支持对单个视频发起互动申请。')
            if (ref.bvid) target.bvid = String(ref.bvid)
            if (ref.aid) target.aid = String(ref.aid)
            if (Number.isFinite(Number(ref.part)) && Number(ref.part) > 0) target.part = Math.floor(Number(ref.part))
            const canonical = linkOrEmpty(ref.url)
            if (canonical) target.url = canonical
          }
        } catch (error) {
          if (error instanceof FishError && error.code === 'INVALID_INPUT') throw error
          if (error?.code === 'NOT_IMPLEMENTED') { /* 解析器尚未接入：保留原始链接 */ }
          // 其它平台错误不阻断登记：审批时网关/写入器会再核对目标
        }
      } else {
        try {
          const p = new URL(u.url)
          const m = /\/(?:video|note)\/(\d{6,25})/.exec(p.pathname) || /[?&](?:modal_id|vid)=(\d{6,25})/.exec(p.search)
          if (m) target.awemeId = m[1]
        } catch { /* 保留原链接 */ }
      }
      const payload = action === 'comment' || action === 'danmaku'
        ? { text }
        : action === 'coin' ? { coins: coinOf(undefined, c.coins) } : undefined
      const origin = {
        platform: 'qq', kind: acc.kind, chatId: acc.chat, userId: acc.user,
        ...(acc.id ? { messageId: acc.id } : {}), botId: String(c.instance), selfId: String(c.self),
      }
      const jobActor = {
        platform: 'qq', userId: acc.user, role: actor.role === 'owner' ? 'owner' : 'member',
        ...(actor.role === 'owner' ? { owner: true } : {}), authority: acc.authority,
        ...(acc.kind === 'group' ? { groupId: acc.chat } : {}),
      }
      // W1 schema 实际键是 accountUid；旧配置键 bili 仅作兼容回退。
      const acctUid = u.site === 'bili'
        ? (String(c.accountUid ?? '').trim() || String(c.bili ?? '').trim())
        : String(c.douyinUid ?? '')
      const baseKey = stableKey('fish-request', acc.platform, acc.kind, acc.chat, acc.user, action, target.site, target.url, text, acctUid).slice(0, 32)
      // 同一请求（同会话 + 同动作 + 同目标 + 同正文）幂等：已有记录时直接告知，不重复扣配额/登记。
      // L2：已有记录若已是终态（已拒/已过期/失败），换下一轮键重新登记新工单；其余状态（待审/已批/执行中/完成/不明）仍复用原记录。
      const RETRY_STATES = ['rejected', 'expired', 'failed']
      let idempotencyKey = baseKey
      let existing = null
      try {
        for (let round = 1; round <= 20; round++) {
          idempotencyKey = round === 1 ? baseKey : `${baseKey}:r${round}`
          existing = typeof runtime.jobs.findByIdempotency === 'function'
            ? await runtime.jobs.findByIdempotency(idempotencyKey)
            : null
          if (!existing || !existing.id || !RETRY_STATES.includes(existing.state)) break
        }
      } catch { existing = null /* 查询失败时交给 jobs.create 自身的幂等兜底 */ }
      if (existing && existing.id && !RETRY_STATES.includes(existing.state)) {
        return ok(`同样的申请已经有记录：${existing.id}，当前状态：${STATE_TEXT[existing.state] || safeLine(existing.state, 20)}。\n可用编号查进度，不会重复执行。`)
      }
      await consumeRequest(actor, acc)
      const job = await runtime.jobs.create({
        action, actor: jobActor, origin, target,
        ...(payload ? { payload } : {}),
        accountRef: { site: u.site, accountId: acctUid },
        idempotencyKey,
        ttlSeconds: Number(c.approvalTtlSeconds) > 0 ? Math.floor(Number(c.approvalTtlSeconds)) : 600,
      })
      if (!job) throw new FishError(ERROR_CODES.INTERNAL, '申请没有登记成功。')
      if (job.state !== 'pending') {
        return ok(`同样的申请已经有记录：${job.id}，当前状态：${STATE_TEXT[job.state] || safeLine(job.state, 20)}。\n可用编号查进度，不会重复执行。`)
      }
      // 2026-12-23 主人：自己要做的事只看开关，不再问自己一遍；群友的申请仍等主人点头。
      if (actor.role === 'owner') {
        const done = await approveAndExecute(runtime, ownerReviewer(acc), job.id)
        if (!done.ok) return done.code === 'UNKNOWN' ? fail(done.message) : ok(done.message)
        return ok(renderExecuteResult(done.job, done.result).replace(/^已批准并完成/, '已完成').replace(/^已批准，(但)?/, ''))
      }
      const ttlMin = Math.max(1, Math.round((Number(c.approvalTtlSeconds) > 0 ? Number(c.approvalTtlSeconds) : 600) / 60))
      const safeText = redactText(text)
      const what = safeText ? `（${safeText.slice(0, 60)}${safeText.length > 60 ? '…' : ''}）` : ''
      return ok([
        `已登记申请：${job.id}`,
        `动作：${labelOf(action)}${what}｜目标：[${SITE_LABEL[u.site]}] ${redactText(target.url)}`,
        `请主人在私聊里跟我说批准或拒绝就行（${ttlMin} 分钟内有效）；不回复会自动过期。此时还没有对平台做任何操作。`,
      ].join('\n'))
    },

    async fish_list_pending({ acc, args }) {
      const a = expectArgs(args, ['page'])
      const page = intArg(a.page, { min: 1, max: 999, fallback: 1 })
      const runtime = rt()
      const c = conf()
      if (typeof runtime.jobs?.listPending !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '申请查询尚未就绪。')
      const rows = runtime.jobs.listPending(ownerReviewer(acc))
      const list = Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : []
      if (!list.length) return ok('暂无待审。')
      const per = 5
      const totalPages = Math.max(1, Math.ceil(list.length / per))
      const cur = Math.min(page, totalPages)
      const slice = list.slice((cur - 1) * per, cur * per)
      const lines = [`待审申请（共 ${list.length} 条，第 ${cur}/${totalPages} 页）：`]
      for (const job of slice) {
        const site = normSite(job.target?.site)
        const text = clean(redactText(jobBody(job.payload)), 40)
        lines.push(`- ${job.id}｜${labelOf(job.action)}${text ? `「${text}」` : ''}｜${site ? `[${SITE_LABEL[site]}] ` : ''}${linkOrEmpty(redactText(job.target?.url)) || ''}｜${safeLine(job.actor?.userId ?? '', 24)}`)
      }
      lines.push('批准或拒绝前请先核对原文和对象；主人在私聊里跟我说批准或拒绝就行。')
      return ok(lines.join('\n'))
    },

    async fish_approve_request({ acc, args }) {
      const a = expectArgs(args, ['code'])
      const runtime = rt()
      const code = jobCode(a.code)
      if (!code) return ok('没有找到该编号的申请。')
      if (typeof runtime.jobs?.get !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '申请服务尚未就绪。')
      const before = await runtime.jobs.get(code)
      if (!before) return ok('没有找到该编号的申请。')
      const retry = before.state === 'approved' && typeof runtime.jobs?.canRetry === 'function' && runtime.jobs.canRetry(before) === true
      if (before.state !== 'pending' && !retry) return fail(`这条申请当前状态是「${STATE_TEXT[before.state] || before.state}」，不能再审批。`)
      const reviewer = ownerReviewer(acc)
      const done = await approveAndExecute(runtime, reviewer, code)
      if (!done.ok) {
        const notExecuted = {
          executed: false,
          status: typeof done.status === 'string' && done.status ? done.status : 'unknown',
          ...(typeof done.reasonCode === 'string' && done.reasonCode ? { reason: done.reasonCode } : {}),
        }
        return done.code === 'UNKNOWN' ? { ...fail(done.message), ...notExecuted } : { ...ok(done.message), ...notExecuted }
      }
      const executed = done.executed === true
      const status = typeof done.status === 'string' && done.status ? done.status : ''
      const reason = typeof done.reasonCode === 'string' && done.reasonCode ? done.reasonCode : ''
      // 批准前先给一眼正文（打码版），别让主人只看着编号点确认（B7）。
      const preview = clean(redactText(jobBody(before.payload)), 120)
      return {
        ...ok(`${preview ? `将发出：${preview}\n` : ''}${renderExecuteResult(done.job, done.result)}`),
        executed,
        ...(status ? { status } : {}),
        ...(!executed && reason ? { reason } : {}),
      }
    },

    async fish_reject_request({ acc, args }) {
      const a = expectArgs(args, ['code'])
      const runtime = rt()
      const code = jobCode(a.code)
      if (!code) return ok('没有找到该编号的申请。')
      if (typeof runtime.jobs?.reject !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '申请服务尚未就绪。')
      const rejected = await runtime.jobs.reject(ownerReviewer(acc), code)
      void rejected
      return ok(`已拒绝该申请：${code}。不会对平台做任何操作。`)
    },

    async fish_read_summary({ acc, args }) {
      expectArgs(args, [])
      const runtime = rt()
      const c = conf()
      if (typeof runtime.memory?.getSharedSummary !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '记忆服务尚未就绪。')
      const text = await runtime.memory.getSharedSummary(String(c.owner))
      const cleanText = typeof text === 'string' ? text.trim() : ''
      if (!cleanText) return ok('暂无摘要。')
      return ok(cleanText.slice(0, 2000))
    },

    async fish_share_summary({ acc, args }) {
      const a = expectArgs(args, ['text'])
      const text = textArg(a.text, { max: 2000, multiline: true, required: true, name: '摘要内容' })
      const runtime = rt()
      const c = conf()
      if (typeof runtime.memory?.getSharedSummary !== 'function' || typeof runtime.memory?.setSharedSummary !== 'function') {
        throw new FishError(ERROR_CODES.NOT_CONFIGURED, '记忆服务尚未就绪。')
      }
      const owner = String(c.owner)
      const prev = await runtime.memory.getSharedSummary(owner)
      const base = typeof prev === 'string' ? prev.trim() : ''
      const next = base ? `${base}\n${text}` : text
      if (next.length > 2000) throw new FishError(ERROR_CODES.INVALID_INPUT, '共享摘要最多 2000 字，已经装不下了；请先精简。')
      await runtime.memory.setSharedSummary(owner, next)
      return ok('已加入绑定主人的跨平台共享摘要。')
    },

    async fish_manage_account({ acc, args }) {
      const a = expectArgs(args, ['action', 'site', 'uid'])
      const action = typeof a.action === 'string' ? a.action.trim().toLowerCase() : ''
      if (!['list', 'select', 'login'].includes(action)) throw new FishError(ERROR_CODES.INVALID_INPUT, '账号动作只能是 list、select 或 login。')
      const runtime = rt()
      const accounts = runtime.accounts
      if (!accounts) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '账号服务尚未就绪。')
      if (action === 'list') {
        const rows = await accounts.list()
        const list = Array.isArray(rows) ? rows : Array.isArray(rows?.items) ? rows.items : []
        if (!list.length) return ok('还没有登记任何账号；请主人在面板或登录入口添加。')
        const lines = ['已登记的账号：']
        for (const r of list) {
          const site = normSite(r?.site)
          if (!site) continue
          const nick = clean(r?.nickname ?? r?.name ?? '', 40)
          lines.push(`- ${SITE_LABEL[site]}：${clean(r?.uid ?? r?.id ?? '', 40)}${nick ? `（${nick}）` : ''}`)
        }
        return ok(lines.length > 1 ? lines.join('\n') : '还没有登记任何账号。')
      }
      const site = normSite(a.site)
      if (!site) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin。')
      if (action === 'select') {
        const uid = typeof a.uid === 'string' || typeof a.uid === 'number' ? String(a.uid).trim() : ''
        if (!uid || uid.length > 80) throw new FishError(ERROR_CODES.INVALID_INPUT, '请给出要选用的账号 uid。')
        if (typeof accounts.select !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '账号选择尚未就绪。')
        await accounts.select(site, uid)
        return ok(`已选用${SITE_LABEL[site]}账号 ${clean(uid, 40)}。`)
      }
      if (typeof accounts.openLogin !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '登录入口尚未就绪。')
      await accounts.openLogin(site)
      return ok(`已打开${SITE_LABEL[site]}登录入口；请在电脑上扫码或登录，完成后回来查看账号状态。`)
    },

    async fish_browse_now({ acc, args }) {
      const a = expectArgs(args, ['site'])
      const raw = a.site === undefined || a.site === null || a.site === '' ? 'all' : String(a.site).trim().toLowerCase()
      const sites = raw === 'all' ? ['bili', 'douyin'] : (normSite(raw) ? [normSite(raw)] : null)
      if (!sites) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili、douyin 或 all。')
      const runtime = rt()
      if (typeof runtime.browse?.run !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '浏览服务尚未就绪。')
      const c = conf()
      const robotKey = stableKey('robot', c.platform, c.instance, c.self).slice(0, 24)
      const parts = []
      for (const site of sites) {
        if (site === 'douyin' && (raw === 'all' ? c.douyin !== true : false)) { parts.push('抖音：未开启'); continue }
        try {
          const r = await runtime.browse.run({
            site, manual: true, trigger: 'manual', proactive: false, robotKey,
            // W1 schema 实际键是 accountUid；旧配置键 bili 仅作兼容回退。
            accountId: site === 'bili'
              ? (String(c.accountUid ?? '').trim() || String(c.bili ?? '').trim())
              : String(c.douyinUid ?? ''),
          })
          const count = Number.isFinite(Number(r?.viewed)) ? Number(r.viewed)
            : Number.isFinite(Number(r?.count)) ? Number(r.count)
              : Array.isArray(r?.items) ? r.items.length
                : Array.isArray(r) ? r.length : 0
          parts.push(`${SITE_LABEL[site]}：浏览了 ${count} 个`)
        } catch (error) {
          let reason
          if (error?.code === 'NOT_IMPLEMENTED') reason = '浏览管线还没准备好'
          else if (error?.code === 'PLATFORM_LOGIN' || error?.code === 'PLATFORM_VERIFY') reason = '需要登录或验证，请主人先在本机完成'
          else if (error?.code === 'PLATFORM_RESTRICTED' || error?.code === 'PLATFORM_RATE_LIMITED') reason = '平台暂时受限，稍后再试'
    else if (error instanceof FishError) reason = safeLine(redactText(error.message), 80)
          else reason = '暂时没能完成'
          parts.push(`${SITE_LABEL[site]}：${reason}`)
        }
      }
      void acc
      return ok(`手动浏览结果：${parts.join('；')}。`)
    },

    async fish_migrate_status({ args }) {
      expectArgs(args, [])
      const runtime = rt()
      if (typeof runtime.migrate?.status !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '迁移服务尚未就绪。')
      return ok(migrateStatusText(runtime.migrate.status()))
    },

    async fish_migrate_dryrun({ args }) {
      expectArgs(args, [])
      const runtime = rt()
      if (typeof runtime.migrate?.dryRun !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '迁移服务尚未就绪。')
      const report = await runtime.migrate.dryRun({ trigger: 'manual' })
      return ok(`预演完成（只读，没有改动任何文件）。\n${migrateReportText(report)}`)
    },

    async fish_migrate_apply({ args }) {
      const a = expectArgs(args, ['confirm', 'sites'])
      if (a.confirm !== true) {
        return ok('迁移会先把旧数据完整备份，再把账号日记、帧图片和浏览器资料搬过来；预演或正式迁移都不会删除旧数据。确认无误后，带 confirm:true 再执行一次。')
      }
      let sites
      if (a.sites !== undefined && a.sites !== null) {
        if (!Array.isArray(a.sites)) throw new FishError(ERROR_CODES.INVALID_INPUT, 'sites 需要是站点名数组。')
        const picked = a.sites
          .filter((s) => typeof s === 'string' && s.trim())
          .map((s) => safeLine(s.trim(), 20))
          .filter(Boolean)
          .slice(0, 10)
        sites = picked.length ? picked : undefined
      }
      const runtime = rt()
      if (typeof runtime.migrate?.apply !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '迁移服务尚未就绪。')
      const out = await runtime.migrate.apply({ confirm: true, ...(sites ? { sites } : {}) })
      if (!out || out.applied !== true) return ok(`这次没有迁移：${migrateReasonText(out?.reason)}。旧数据和备份都没有改动。`)
      const backup = safeLine(out.backup, 80)
      return ok(`迁移完成，旧数据已先完整备份${backup ? `（备份：${backup}）` : '（备份在 backups 目录）'}。\n${migrateCountsText(out.report?.counts)}`)
    },

    async fish_migrate_rollback({ args }) {
      const a = expectArgs(args, ['target', 'confirm'])
      const raw = a.target === undefined || a.target === null || a.target === '' ? 'auto' : String(a.target).trim().toLowerCase()
      if (!['auto', 'fish', 'surf'].includes(raw)) throw new FishError(ERROR_CODES.INVALID_INPUT, '回滚目标只能是 auto、fish 或 surf。')
      if (a.confirm !== true) {
        return ok('回滚会把这次迁移新建的目标删掉、被覆盖的目录从备份还原；旧数据目录和备份本身会保留。确认后用 confirm:true 再执行一次。')
      }
      const runtime = rt()
      if (typeof runtime.migrate?.rollback !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '迁移服务尚未就绪。')
      const out = await runtime.migrate.rollback(raw)
      if (!out || out.restored !== true) return ok(`这次没有回滚：${migrateReasonText(out?.reason)}。`)
      const label = MIGRATE_TARGET_TEXT[out.target] || out.target || MIGRATE_TARGET_TEXT[raw]
      const backup = safeLine(out.backup, 80)
      return ok(`已回滚${label}${backup ? `，用的是备份 ${backup}` : ''}。旧数据目录和备份都还在。`)
    },
  }

  function renderExecuteResult(job, res) {
    const r = res && typeof res === 'object' ? res : {}
    const status = r.status
    const rid = job.id
    const msg = safeLine(redactText(r.reason?.message), 160)
    // 网关原因可能自带句号；后面再拼「。」会出现双句号，先去掉尾巴统一由模板收句。
    const sentence = msg.replace(/[。．.!！?？；;]+$/u, '')
    if (status === 'done') {
      const receipt = clean(r.receipt?.id ?? '', 80)
      if (receipt) {
        return `已批准并完成：${labelOf(job.action)}。回执号：${receipt}。申请编号：${rid}`
      }
      return `已批准，但结果不明，请站内核对，勿重试。申请编号：${rid}`
    }
    if (status === 'unknown') return `已批准，但结果不明，请站内核对，勿重试。申请编号：${rid}`
    if (status === 'pending') return `已批准，${msg || '正在执行中，请稍后用编号查进度。'}申请编号：${rid}`
    if (status === 'blocked') {
      return `已批准，但这次没有执行：${sentence || '操作被挡住'}。把开关打开后再批一次就会执行。申请编号：${rid}`
    }
    if (status === 'failed' || status === 'rejected') {
      return `已批准，但这次没有执行：${sentence || '操作未完成'}。申请编号：${rid}`
    }
    if (status === 'not_configured') return `已批准，但发布通道尚未接入：${sentence || '暂时无法执行'}。通道接好后可以再批一次。申请编号：${rid}`
    return `已批准，${sentence || '执行结果暂时无法确认，请查编号进度'}。申请编号：${rid}`
  }

  function definitions(where, gen = generation) {
    const names = visibleNames(where)
    if (!names.length) return []
    const all = []
    const push = (name, summary, description, properties, required) => {
      if (!names.includes(name)) return
      all.push({
        name, summary, description,
        properties: properties || {},
        required: required || [],
        execute: (args) => runTool(name, where, args, impl[name], gen),
      })
    }
    push('fish_view_video', '看一个视频（可选快速/常规/细看，可带问题）',
      '查看 B 站或抖音单个视频的公开标题、作者、规范链接与简介；给了 detail 或 question 时再真正看内容（字幕、热评、画面）并回答。'
      + '用户引用了一条分享消息（抖音「复制打开抖音」口令、B 站分享）时，引用内容你看得到但工具看不到：把引用里的整段分享文案原样放进 url，工具会自己挑出链接。'
      + 'B 站视频在群内只展示能严格核实公开的内容；群里最多常规档。',
      {
        url: { type: 'string', description: '视频链接，或含链接的整段分享文案（v.douyin.com 短链、b23.tv 也行）' },
        detail: { type: 'string', enum: ['fast', 'normal', 'deep'], description: '看多细：fast 快速（只看文字）、normal 常规（字幕+热评+几帧）、deep 细看（更多画面和转写，较慢）；不传只给公开信息' },
        question: { type: 'string', description: '用户想问这个视频的问题（最多 200 字），会带着问题去看' },
      }, ['url'])
    push('fish_search_video', '搜索公开视频（最多 3 条/站）',
      '按关键词搜索 B 站或抖音的公开视频，返回最多 3 条同站规范长链接；群内 B 站结果必须是严格公开的。',
      { query: { type: 'string', description: '搜索关键词（最多 60 字）' }, site: { type: 'string', enum: ['all', 'bili', 'douyin'], description: 'all（默认）、bili 或 douyin' } }, ['query'])
    push('fish_preview_video', '只读试读 3 个视频标题（不写历史）',
      '仅主人私聊：预览某站推荐的最多 3 个视频标题与链接；不写历史、不占额度、不通知。',
      { site: { type: 'string', enum: ['bili', 'douyin'], description: '站点' }, term: { type: 'string', description: '可选关键词' } }, ['site'])
    push('fish_check_progress', '查询申请编号的进度',
      '用申请编号查询进度与回执。群友只能查自己提交的申请；主人可查全部。结果不明时请站内核对，勿重试。',
      { code: { type: 'string', description: '申请编号（job_ 开头）' } }, ['code'])
    push('fish_read_diary', '查看冲浪日记',
      '查看最近的冲浪日记。主人私聊可看全部非作废记录；群内只看明确标记为公开的见闻，不含私有摘要。',
      { limit: { type: 'integer', description: '条数（1-10，默认 5）' } }, [])
    push('fish_request_action', '点赞、评论、投币等互动（主人直接做，群友待主人批准）',
      '评论、点赞、投币、关注、取关、收藏或弹幕。主人本人发起时按设置里的开关直接执行；群友发起的只登记，主人私聊批准后才会写入。评论/弹幕必须附文字。',
      {
        action: { type: 'string', enum: [...REQUEST_ACTIONS], description: '互动动作' },
        url: { type: 'string', description: '单个视频链接' },
        text: { type: 'string', description: '评论或弹幕文字（仅 comment/danmaku 需要，最多 200 字）' },
      }, ['action', 'url'])
    push('fish_list_pending', '列出待主人审批的申请',
      '仅主人私聊：列出等待批准或拒绝的互动申请（每页 5 条）。',
      { page: { type: 'integer', description: '页码（默认 1）' } }, [])
    push('fish_approve_request', '批准一条待审申请并执行',
      '仅主人私聊：按编号批准一条待审申请，再通过网关尝试执行并返回回执号或「结果不明，请站内核对，勿重试」。',
      { code: { type: 'string', description: '申请编号' } }, ['code'])
    push('fish_reject_request', '拒绝一条待审申请',
      '仅主人私聊：按编号拒绝一条待审申请，不会对平台做任何操作。',
      { code: { type: 'string', description: '申请编号' } }, ['code'])
    push('fish_read_summary', '查看共享摘要',
      '仅主人私聊：查看绑定主人的跨平台共享摘要。', {}, [])
    push('fish_share_summary', '更新共享摘要',
      '仅主人私聊：把一段文字追加到绑定主人的跨平台共享摘要（总计最多 2000 字）。',
      { text: { type: 'string', description: '要加入摘要的文字' } }, ['text'])
    push('fish_manage_account', '管理 B 站/抖音账号',
      '仅主人私聊：列出已登记账号、选用账号或打开本机登录入口。',
      {
        action: { type: 'string', enum: ['list', 'select', 'login'], description: '操作' },
        site: { type: 'string', enum: ['bili', 'douyin'], description: '站点（select/login 必填）' },
        uid: { type: 'string', description: '账号 uid（select 必填）' },
      }, ['action'])
    push('fish_browse_now', '立刻手动浏览一轮',
      '仅主人私聊：立刻按浏览管线手动浏览一轮（可选 bili/douyin/all），实时返回数量摘要；不受自动开关限制，不直接发消息。',
      { site: { type: 'string', enum: ['bili', 'douyin', 'all'], description: '站点，默认 all' } }, [])
    push('fish_search_bili', '搜 B 站视频',
      '仅主人私聊：按关键词搜索 B 站公开视频（最多 3 条规范链接）。',
      { query: { type: 'string', description: '关键词' } }, ['query'])
    push('fish_search_douyin', '搜抖音视频',
      '仅主人私聊：按关键词搜索抖音公开视频（最多 3 条规范链接）。',
      { query: { type: 'string', description: '关键词' } }, ['query'])
    push('fish_migrate_status', '查看旧数据迁移状态',
      '仅主人私聊：查看旧版网上冲浪数据（账号日记、帧图片、浏览器资料）的清点与迁移状态。',
      {}, [])
    push('fish_migrate_dryrun', '预演旧数据迁移（只读）',
      '仅主人私聊：只读清点旧版网上冲浪数据，列出可迁移的条目；不写任何文件、不动旧目录。',
      {}, [])
    push('fish_migrate_apply', '执行旧数据迁移（先备份）',
      '仅主人私聊：把旧版网上冲浪数据迁移过来。必须先完整备份旧目录；没有 confirm:true 时只返回确认提示，不执行。',
      {
        confirm: { type: 'boolean', description: '确认执行必须传 true（会先完整备份）' },
        sites: { type: 'array', items: { type: 'string' }, description: '可选：要搬的浏览器资料站点名（默认只搬抖音）' },
      }, [])
    push('fish_migrate_rollback', '回滚旧数据迁移',
      '仅主人私聊：撤销一次迁移（删除新建目标、从备份还原被覆盖目录）。没有 confirm:true 时只返回确认提示。',
      {
        target: { type: 'string', enum: ['auto', 'fish', 'surf'], description: '回滚目标，默认 auto' },
        confirm: { type: 'boolean', description: '确认回滚必须传 true' },
      }, [])
    push('fish_search_comments', '在视频评论区按关键词找评论',
      '仅主人私聊：在 B 站或抖音单个视频的评论和楼中楼里找包含关键词的评论（不区分大小写），最多返回 limit 条；只翻前几页、最多等 25 秒，到时间就交付已找到的。'
      + '用户引用分享消息时，把引用里的整段分享文案放进 url。',
      {
        url: { type: 'string', description: '视频链接，或含链接的整段分享文案' },
        keyword: { type: 'string', description: '要找的关键词（最多 30 字）' },
        limit: { type: 'integer', description: '最多返回几条（1-20，默认 10）' },
      }, ['url', 'keyword'])
    return all
  }

  // ── 注册（组合根接线）──
  const registered = { done: false, runtime: null, count: 0, dispose: null }

  /** 宿主 ctx.tool 的返回值可能是函数 / 数组 / {dispose|unregister} 句柄：递归收集成可调用的撤消函数。 */
  async function collectHandles(handle, into, depth = 0) {
    if (!handle || depth > 4) return
    if (typeof handle === 'function') { into.push(handle); return }
    if (typeof handle.then === 'function') {
      let resolved
      try { resolved = await Promise.resolve(handle) } catch { return }
      return collectHandles(resolved, into, depth + 1)
    }
    if (Array.isArray(handle)) {
      for (const one of handle) await collectHandles(one, into, depth + 1)
      return
    }
    if (typeof handle.dispose === 'function') { into.push(() => handle.dispose()); return }
    if (typeof handle.unregister === 'function') { into.push(() => handle.unregister()) }
  }

  async function register(ctx, runtimeInput) {
    const runtime = runtimeInput || state.runtime || (typeof deps.getRuntime === 'function' ? deps.getRuntime() : null)
    if (!runtime) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '鱼游记运行时尚未就绪。')
    if (registered.done && registered.runtime === runtime) return { registered: 0, already: true }
    if (!ctx || typeof ctx.tool !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '宿主没有提供工具注册能力。')
    const previousRuntime = state.runtime
    state.runtime = runtime
    if (!runtime.ctx || runtime.ctx !== ctx) {
      try { if (!runtime.ctx) runtime.ctx = ctx } catch { /* 只读对象时使用 runtime.config */ }
    }
    const cancels = []
    const offs = []
    const unregisters = []

    // 1) 工具工厂：按 where 动态给定义
    const myGen = generation + 1
    try {
      const toolHandle = ctx.tool((where) => definitions(where, myGen), toolNames)
      await collectHandles(toolHandle, unregisters)
    } catch (error) {
      // 注册失败回滚：不提交 done/代次，旧 runtime 与旧闭包保持原状。
      state.runtime = previousRuntime
      throw error
    }
    // ctx.tool 成功返回并收集完句柄后才提交注册状态；抛错时保持旧代次可继续工作。
    generation = myGen
    registered.done = true
    registered.runtime = runtime
    registered.count = toolNames.length

    // 2) 宿主直连发送器（bots）：路由的主动私聊/回执与 share 执行器共用；只发一次，不重试。
    const hostBots = ctx.bots
    function botOf(target) {
      const bots = hostBots
      if (!bots || typeof bots.get !== 'function') return null
      let bot = null
      try { bot = bots.get(target.botId, target.platform) ?? bots.get(target.botId) } catch { bot = null }
      if (!bot && typeof bots.list === 'function') {
        try {
          const list = bots.list()
          if (Array.isArray(list)) bot = list.find((b) => b && (b.id === target.botId || b.selfId === target.botId || (b.platform === target.platform && !target.botId))) || null
        } catch { bot = null }
      }
      return bot || null
    }
    async function sendViaHost(target, payload) {
      const bot = botOf(target)
      if (!bot) return null
      const arg = payload?.element ?? payload?.text
      // OneBot 的 sendMessage 把编号当群号发，私聊必须先走 sendPrivateMessage。
      if (target.kind !== 'group' && typeof bot.sendPrivateMessage === 'function') return bot.sendPrivateMessage(target.chatId, arg, { proactive: true })
      if (typeof bot.sendMessage === 'function') return bot.sendMessage(target.chatId, arg, { proactive: true })
      if (target.kind === 'group' && typeof bot.sendGroupMessage === 'function') return bot.sendGroupMessage(target.chatId, arg)
      return null
    }

    // 2b) 路由直连接口（提醒、回执等主动私聊/原会话回执由宿主直接发送，不经过审批网关）
    try {
      const router = runtime.router
      if (router && typeof router.setTransport === 'function' && hostBots && typeof hostBots.get === 'function') {
        router.setTransport(sendViaHost)
      }
    } catch (error) {
      if (error?.code !== 'NOT_IMPLEMENTED') { try { ctx.logger?.warn?.('鱼游记：路由直连接口未接入：' + clean(error?.message, 120)) } catch { /* 忽略 */ } }
    }

    // 3) 写入执行器注册（writer 已提供 actions/executors 时；site 专属优先）
    try {
      const gateway = runtime.gateway
      if (gateway && typeof gateway.registerExecutor === 'function') {
        for (const [site, writer] of [['bili', runtime.biliWrite], ['douyin', runtime.douyinWrite]]) {
          let map = null
          try { map = typeof writer?.executors === 'function' ? writer.executors() : null } catch (error) {
            if (error?.code === 'NOT_IMPLEMENTED') continue
            map = null
          }
          if (!map || typeof map !== 'object') continue
          for (const [action, executor] of Object.entries(map)) {
            if (!executor || typeof executor.execute !== 'function') continue
            try { gateway.registerExecutor(`${site}:${action}`, executor) } catch (error) {
              if (error?.code !== 'NOT_IMPLEMENTED' && error?.code !== 'CONFLICT') {
                try { ctx.logger?.debug?.('鱼游记：写入执行器未注册：' + clean(action, 30)) } catch { /* 忽略 */ }
              }
            }
          }
        }
        // 3b) 发送类执行器（lead 2026-12-19 授权整合补）：share / dmReply / dmSendVideo。
        // 只发一次、不重试；有真实回执号才 ok，缺回执记 unknown；明确没发出去才 definitelyNotSent。
        const platformOf = (target) => clean(target?.platform ?? target?.site ?? '', 24).toLowerCase()
        // 分享（payload.shareId）的封面：QQ 用来生成卡片或配文字
        const coverOf = (payload) => {
          const raw = String(payload?.cover ?? '').trim().replace(/^http:\/\//i, 'https://')
          try { return new URL(raw).protocol === 'https:' ? raw : '' } catch { return '' }
        }
        // 分享的观后感：大肥鱼自己写的推荐理由（autoact 的 share_why）；没写时 browse 填的「浏览时觉得不错：标题」只是复述标题，不发
        const noteOf = (payload) => {
          if (!payload?.shareId) return ''
          const reason = String(payload.reason ?? '').trim()
          return reason && !reason.startsWith('浏览时觉得不错：') ? reason.slice(0, 300) : ''
        }
        // 主消息有回执后再补一条观后感；观后感发没发成只记日志，不改主消息的结果
        const withNote = async (result, payload, send) => {
          const note = noteOf(payload)
          if (!result?.ok || !note) return result
          let out = null
          try { out = await send(note) } catch { out = null }
          if (!out?.ok) { try { ctx.logger?.debug?.('鱼游记：分享的观后感没发出去：' + clean(out?.message, 80)) } catch { /* 忽略 */ } }
          return result
        }
        const sendBiliDm = async (target, payload) => {
          const acc = runtime.accounts
          if (!acc || typeof acc.biliRequest !== 'function') {
            return { ok: false, definitelyNotSent: true, code: 'NOT_CONFIGURED', message: 'B 站账号还没接好，私信暂时发不出去。' }
          }
          const receiver = clean(target?.chatId ?? target?.talkerId ?? target?.userId ?? '', 64)
          if (!receiver) return { ok: false, definitelyNotSent: true, code: 'INVALID_INPUT', message: '缺少私信收件人。' }
          // 正文别名（F7）：执行器统一接受 text / message / content，空串视同缺省。
          const rawBody = bodyAlias(payload)
          const body = typeof rawBody === 'string' ? rawBody.trim() : ''
          if (!body) return { ok: false, definitelyNotSent: true, code: 'INVALID_INPUT', message: '私信内容不能是空的。' }
          let sender = ''
          try { sender = clean(acc.accountId?.('bili') ?? '', 32) } catch { sender = '' }
          if (!sender) return { ok: false, definitelyNotSent: true, code: 'NOT_CONFIGURED', message: 'B 站要用哪个号还没定下来，私信暂时发不出去。' }
          let res
          try {
            // 网页端私信接口在 api.vc 域名，字段是 msg[...]，正文是 {"content":...}（2026-12-22 实号验证）；biliRequest 自动补 csrf、带 cookie。
            res = await acc.biliRequest('https://api.vc.bilibili.com/web_im/v1/web_im/send_msg', {}, {
              method: 'POST',
              accountUid: sender,
              form: {
                'msg[sender_uid]': sender,
                'msg[receiver_id]': receiver,
                'msg[receiver_type]': 1,
                'msg[msg_type]': 1,
                'msg[msg_status]': 0,
                'msg[dev_id]': randomUUID().toUpperCase(),
                'msg[timestamp]': Math.floor(nowOf(runtime) / 1000),
                'msg[content]': JSON.stringify({ content: body }),
              },
            })
          } catch (error) {
            return { ok: false, sent: true, code: error?.code || 'UNKNOWN_SENT', message: 'B 站私信发送时连接断了，不确定有没有发出去，先别重复发。' }
          }
          const code = res && res.code !== undefined ? Number(res.code) : NaN
          if (Number.isFinite(code) && code !== 0) {
            // R3：只有白名单里的码能确定「没发出」；-500/-8888/未知码可能已经发出，一律 uncertain、不自动重试。
            return fromBiliCode(code, res?.message, 'send')
          }
          const key = clean(res?.data?.msg_key ?? res?.data?.msgKey ?? res?.msg_key ?? '', 120)
          if (!key) {
            return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'B 站回了话但没给私信回执号，不确定有没有发出去，先别重复发。' }
          }
          return { ok: true, receipt: { id: key, at: nowOf(runtime) } }
        }
        // B 站私信分享：只发「《标题》+ 链接」，客户端把视频链接渲染成能点开的视频，不配封面图；有观后感再补一条。
        // 视频卡片 msg_type 7 不发：2026-12-23 按 bilibili-API-collect 的格式（author/headline/id=aid/source=5/thumb/title/bvid，
        // URL 带 WBI 签名、msg_source 有无各一次）实号发了两次都回 -400，文档也写明网页接口只收 1/2/5，卡片只有 App 能发。
        const shareBiliDm = async (target, payload) => {
          if (!payload?.shareId) return await sendBiliDm(target, payload)
          const title = clean(payload.title ?? '', 80)
          const url = clean(payload.url ?? '', 500)
          const res = await sendBiliDm(target, title && url ? { text: `《${title}》\n${url}` } : payload)
          return await withNote(res, payload, (note) => sendBiliDm(target, { text: note }))
        }
        // QQ 分享卡片：B 站视频用 QQ 小程序卡片（SnowLuma get_mini_app_ark，2026-12-23 实测）；
        // 生成不出卡片或抖音视频（SnowLuma 只支持 B 站/微博卡片）就发封面图，后面照常发文字。
        // 返回 null 表示还要接着发文字；返回结果对象表示卡片这一步已经有定论。
        const shareQQCard = async (target, payload) => {
          if (!payload?.shareId) return null
          const bot = botOf(target)
          if (!bot || target.kind === 'group' || typeof bot.sendPrivateMessage !== 'function') return null
          const cover = coverOf(payload)
          const url = clean(payload.url ?? '', 500)
          if (normSite(payload.site) === 'bili' && cover && url && typeof bot.internal === 'function') {
            let ark = null
            try {
              const res = await bot.internal('get_mini_app_ark', { type: 'bili', title: clean(payload.title ?? '', 60) || 'B 站视频', desc: clean(payload.author ?? '', 60) || clean(payload.title ?? '', 60), pic_url: cover, jump_url: url }, { timeoutMs: 15000 })
              ark = res?.data ?? res
            } catch { ark = null }
            if (ark && (typeof ark === 'string' || typeof ark === 'object')) {
              let raw
              try {
                raw = await bot.sendPrivateMessage(target.chatId, [{ type: 'json', data: { data: typeof ark === 'string' ? ark : JSON.stringify(ark) } }], { proactive: true })
              } catch (error) {
                // 明确被拒才退回封面加文字；连接断了不确定发没发，就不再补发
                if (error?.code === 'AURABOT_DELIVERY' && error?.outcome === 'rejected') return null
                return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'QQ 卡片发送时连接断了，不确定发出去没有，先别重复发。' }
              }
              const id = receiptIdOf(raw)
              if (id) return { ok: true, receipt: { id, at: nowOf(runtime) } }
              return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'QQ 没给卡片的消息号，不确定发出去没有，先别重复发。' }
            }
          }
          if (cover) {
            try { await bot.sendPrivateMessage(target.chatId, [{ type: 'image', data: { file: cover } }], { proactive: true }) } catch { /* 封面只是配图，失败照常发文字 */ }
          }
          return null
        }
        const biliDmProbe = (target) => {
          const receiver = clean(target?.chatId ?? target?.talkerId ?? target?.userId ?? '', 64)
          if (!receiver) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '缺少私信收件人。' }
          const acc = runtime.accounts
          if (!acc || typeof acc.biliRequest !== 'function') {
            return { supported: false, kind: 'unsupported', reason: 'B 站账号还没接好，私信暂时发不出去。' }
          }
          return { supported: true }
        }
        const shareExecutor = {
          async execute(intent) {
            const target = intent && intent.target && typeof intent.target === 'object' ? intent.target : {}
            const payload = intent && intent.payload && typeof intent.payload === 'object' ? intent.payload : {}
            const platform = platformOf(target)
            if (platform === 'bili' || platform === 'bilibili' || platform === 'b站') return await shareBiliDm(target, payload)
            if (platform === 'douyin' || platform === '抖音') {
              // 只开放「主人确认过的分享」走抖音私信；陌生人私信回复仍不开放（dmExecutor）
              if (typeof runtime.douyinWrite?.sendDm !== 'function') return { ok: false, definitelyNotSent: true, code: 'PLATFORM_UNSUPPORTED', message: '抖音私信还没接好，先不发啦。' }
              // 抖音视频走视频页分享面板，主人收到的是视频卡片；点之前就失败（面板没开、找不到人）才退回发文字
              // 卡片或文字发成后，观后感用文字私信另补一条（换幂等键，不然 sendDm 会把卡片那次的结果当缓存返回）
              const sendNote = (note) => runtime.douyinWrite.sendDm({
                ...intent,
                payload: { text: note },
                idempotencyKey: intent.idempotencyKey ? `${intent.idempotencyKey}:note` : undefined,
                requestId: intent.requestId ? `${intent.requestId}:note` : undefined,
              })
              if (normSite(payload.site) === 'douyin' && payload.videoId && typeof runtime.douyinWrite.shareVideo === 'function') {
                const card = await runtime.douyinWrite.shareVideo(intent)
                if (card?.ok) return await withNote(card, payload, sendNote)
                if (card?.definitelyNotSent !== true) return card
                try { ctx.logger?.info?.('鱼游记：抖音分享卡片没发成，改发文字：' + clean(card?.message, 80)) } catch { /* 忽略 */ }
              }
              return await withNote(await runtime.douyinWrite.sendDm(intent), payload, sendNote)
            }
            if (platform && platform !== 'qq') {
              return { ok: false, definitelyNotSent: true, code: 'PLATFORM_UNSUPPORTED', message: '这个目标平台还不支持分享。' }
            }
            const arg = payload?.element ?? payload?.text
            if (arg === undefined || arg === null || (typeof arg === 'string' && !arg.trim())) {
              return { ok: false, definitelyNotSent: true, code: 'INVALID_INPUT', message: '分享内容是空的。' }
            }
            // QQ：卡片（或封面加文字）发出后，观后感另发一条文字
            const sendQQNote = async (note) => (receiptIdOf(await sendViaHost(target, { text: note })) ? { ok: true } : { ok: false })
            const card = await shareQQCard(target, payload)
            if (card) return await withNote(card, payload, sendQQNote)
            let raw
            try {
              raw = await sendViaHost(target, payload)
            } catch {
              return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'QQ 发送时连接断了，不确定分享发出去没有，先别重复发。' }
            }
            if (!raw) return { ok: false, definitelyNotSent: true, code: 'NO_TRANSPORT', message: 'QQ 机器人还没接好，这次分享没有发出去。' }
            const id = receiptIdOf(raw)
            if (!id) return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'QQ 没给消息号，不确定分享发出去没有，先别重复发。' }
            return await withNote({ ok: true, receipt: { id, at: nowOf(runtime) } }, payload, sendQQNote)
          },
          probe(target) {
            const platform = platformOf(target)
            if (platform === 'bili' || platform === 'bilibili' || platform === 'b站') return biliDmProbe(target)
            if (platform === 'douyin' || platform === '抖音') {
              if (typeof runtime.douyinWrite?.sendDm !== 'function') return { supported: false, kind: 'unsupported', reason: '抖音私信还没接好，先不发啦。' }
              if (!clean(target?.secUid ?? target?.chatId ?? '', 200)) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '缺少主人的抖音 secUid。' }
              return { supported: true }
            }
            if (!platform || platform === 'qq') return { supported: true }
            return { supported: false, kind: 'unsupported', reason: '这个目标平台还不支持分享。' }
          },
        }
        const dmExecutor = {
          async execute(intent) {
            const target = intent && intent.target && typeof intent.target === 'object' ? intent.target : {}
            const payload = intent && intent.payload && typeof intent.payload === 'object' ? intent.payload : {}
            const site = normSite(platformOf(target))
            if (site === 'bili') return await sendBiliDm(target, payload)
            if (site === 'douyin') {
              if (typeof runtime.douyinWrite?.sendDm !== 'function') return { ok: false, definitelyNotSent: true, code: 'PLATFORM_UNSUPPORTED', message: '抖音私信还没接好，先不发啦。' }
              return await runtime.douyinWrite.sendDm(intent)
            }
            return { ok: false, definitelyNotSent: true, code: 'PLATFORM_UNSUPPORTED', message: '这个平台还不支持私信。' }
          },
          probe(target) {
            const site = normSite(platformOf(target))
            if (site === 'bili') return biliDmProbe(target)
            if (site === 'douyin') return shareExecutor.probe(target)
            return { supported: false, kind: 'unsupported', reason: '这个平台还不支持私信。' }
          },
        }
        for (const [action, executor] of [['share', shareExecutor], ['dmReply', dmExecutor], ['dmSendVideo', dmExecutor]]) {
          try {
            gateway.registerExecutor(action, executor)
          } catch (error) {
            if (error?.code !== 'NOT_IMPLEMENTED' && error?.code !== 'CONFLICT') {
              try { ctx.logger?.debug?.('鱼游记：发送执行器未注册：' + clean(action, 30)) } catch { /* 忽略 */ }
            }
          }
        }
      }
    } catch { /* 执行器接入失败不影响工具面；网关仍会回退 writers */ }

    // 4) job.done → social 记账（只认成功终态与真实回执）
    try {
      if (typeof runtime.bus?.on === 'function') {
        const off = runtime.bus.on('job.done', (event) => {
          try {
            const job = event?.job ?? event
            if (!job || typeof job !== 'object' || job.state !== 'done') return
            if (!job.receipt || typeof job.receipt.id !== 'string' || !job.receipt.id) return
            if (typeof runtime.social?.record !== 'function') return
            const site = normSite(job.target?.site) || siteOfHost(job.target?.url || '')
            if (!site) return
            const c = conf(runtime)
            const targetId = String(job.target?.bvid ?? job.target?.awemeId ?? job.target?.url ?? '')
            if (!targetId) return
            const payload = job.payload && typeof job.payload === 'object' ? job.payload : {}
            const text = job.action === 'comment' || job.action === 'danmaku' ? String(payload.text ?? '') : ''
            const coinCount = job.action === 'coin' ? coinOf(payload) : 0
            Promise.resolve(runtime.social.record({
              ownerId: String(c.owner ?? ''),
              site,
              kind: job.action,
              targetId,
              targetName: clean(job.target?.title ?? job.target?.name ?? '', 80) || undefined,
              receiptId: job.receipt.id,
              jobId: String(job.id ?? ''),
              ...(job.requestId ? { requestId: String(job.requestId) } : {}),
              source: 'gateway',
              ...(text ? { contentPreview: text } : {}),
              ...(job.action === 'coin' && coinCount > 0 ? { coins: coinCount } : {}),
              ...(job.origin ? { origin: job.origin } : {}),
              at: Number(job.finishedAt || nowOf(runtime)),
              meta: { jobId: job.id, url: linkOrEmpty(job.target?.url) || undefined },
            })).catch(() => {})
          } catch { /* 记账失败不影响写入结果 */ }
        })
        if (typeof off === 'function') offs.push(off)
      }
    } catch { /* 事件总线缺失时跳过 */ }

    // 5) 60s 心跳：审批过期 / 两窗调度 / 补发主人提醒
    try {
      if (typeof ctx.setInterval === 'function') {
        const cancel = ctx.setInterval(async () => {
          try {
            if (typeof runtime.tick === 'function') await runtime.tick()
          } catch (error) {
            if (error?.code !== 'NOT_IMPLEMENTED') {
              try { ctx.logger?.warn?.('鱼游记定时任务失败（' + clean(error?.code || '未知错误', 40) + '）') } catch { /* 忽略 */ }
            }
          }
          try {
            if (typeof runtime.notify?.flush === 'function') await runtime.notify.flush(nowOf(runtime))
          } catch (error) {
            if (error?.code !== 'NOT_IMPLEMENTED') {
              try { ctx.logger?.warn?.('鱼游记提醒补发失败（' + clean(error?.code || '未知错误', 40) + '）') } catch { /* 忽略 */ }
            }
          }
        }, 60000, 'fish-diary-tick')
        if (typeof cancel === 'function') cancels.push(cancel)
      }
    } catch { /* 定时器注册失败不阻断 */ }

    let disposed = false
    const dispose = () => {
      if (disposed) return
      disposed = true
      for (const cancel of cancels) { try { cancel() } catch { /* 忽略 */ } }
      for (const off of offs) { try { off() } catch { /* 忽略 */ } }
      for (const unregister of unregisters) { try { unregister() } catch { /* 忽略 */ } }
      try { runtime.router?.setTransport?.(null) } catch { /* 忽略 */ }
      // 只让「当前这一代」失效；旧 dispose 晚到时不能误杀后来重新注册的实例。
      if (generation === myGen) {
        generation += 1
        registered.done = false
        registered.runtime = null
        registered.count = 0
        if (registered.dispose === dispose) registered.dispose = null
        state.runtime = null
      }
    }
    try {
      const offDispose = ctx.on?.('dispose', dispose)
      await collectHandles(offDispose, offs)
    } catch { /* 宿主无 dispose 事件时由 tools.dispose 兜底 */ }
    registered.dispose = dispose

    return {
      registered: registered.count,
      names: toolNames.slice(),
      dispose,
    }
  }

  function dispose() {
    const active = registered.dispose
    if (!registered.done && typeof active !== 'function') return false
    if (typeof active === 'function') {
      try { active() } catch { /* 忽略 */ }
    }
    registered.done = false
    registered.runtime = null
    registered.dispose = null
    state.runtime = null
    generation += 1
    return true
  }

  return {
    register,
    definitions,
    visibleNames,
    dispose,
    toolNames: OWNER_TOOLS.slice(),
    IMPLEMENTED: true,
  }
}
