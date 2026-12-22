/**
 * 写操作做不到时的降级（归属：fallback，W13；横切 C06–C18/D05/D06，不新增功能编号）。
 *
 * 用户决定（2026-12-19）：抖音以及任何平台的写操作做不到时（网页端无入口、找不到按钮、
 * 验证码/滑块、风控、限流、未登录、平台明确拒绝、超时或缺回执 unknown），一律降级：
 * - 不重试、不绕过：不识别/不破解验证码，不调用 gateway.execute 或任何 executor；
 * - 在 QQ 原会话由大肥鱼发一条符合人设的可爱话术（模板多条随机、可配置、默认开），
 *   附原链接和本来想写的内容；
 * - 同时私聊通知主人（原会话就是主人私聊时，可爱话已到主人，不重复私聊）；
 * - 来源不是 QQ 会话（平台私信来源的 dmReply/dmSendVideo、自动任务）时不向原平台回话，
 *   只通知主人；
 * - 面板据 gateway.capabilities() + 本模块记录显示「可用 / 未通过 / 平台不支持」。
 *
 * 触发与不触发（classify(outcome)）：
 *   触发：status='unknown' → kind 'unknown'；
 *         status='not_configured' → kind 'unsupported'；
 *         status='blocked' 且 reason.code 在 PLATFORM_FAILURE_CODES → 取映射的 kind；
 *         status='failed' 且 reason.code 在 PLATFORM_FAILURE_CODES → 取映射的 kind。
 *   不触发：status='done'|'pending'|'rejected'；action 不在 PLATFORM_WRITE_ACTIONS（share 等）；
 *           reason.code 是本地原因：WRITE_DISABLED、NEED_APPROVAL、FORBIDDEN、QUOTA_EXCEEDED、
 *           COOLDOWN、EXPIRED、INVALID_INPUT、TARGET_UNAVAILABLE、NOT_FOUND 等。
 *   兜底异常：reason.code 为 INTERNAL（网关标 failed，确定执行器没进）→ failed（这次没做成）；
 *           GATEWAY_UNAVAILABLE（分不清有没有发出去）→ unknown。
 *   显式类别：调用方传 fallbackKind（responder 申请登记失败）时不走平台码表，按指定类别降级。
 *   超长链接（> LINK_MAX）：记录与主人通知保留完整链接，原会话话术里截断并注明「链接太长，完整链接已记下」。
 *   平台失败码（详见 docs/architecture.md §9.1）：
 *     PLATFORM_UNSUPPORTED / PLATFORM_NO_UI → unsupported
 *     PLATFORM_UNAVAILABLE / VERIFY / RESTRICTED / RATE_LIMITED / LOGIN → blocked
 *     PLATFORM_REFUSED → failed
 *     PLATFORM_TIMEOUT / UNKNOWN_SENT → unknown
 *   PlatformError.kind 小写兼容：verify / restricted / rate_limit / login / auth / unsupported /
 *   unavailable / timeout / unknown。
 *
 * 存储：只写 fish.json 的 fallbacks.items（经 store.transact），键为 requestId（缺省 idempotencyKey）；
 * 不存 cookie/token，不存私信原文全文（content 只留 ≤120 字预览与最终话术文本）。
 *
 * 实现说明（W13 返工 2026-12-19）：
 * - 模板每类 ≥3 条（templates.mjs 共 16 条；DEFAULT_TEMPLATES 扁平 + DEFAULT_TEMPLATES_BY_KIND 分组）。
 * - render 占位符 {site}/{action}/{link}/{content}/{reason}，并兼容别名 {platform}/{url}。
 * - 原会话直连：router.replyText(origin, text, { direct:true, purpose:'fallback', ... })，不经网关/审批/执行器。
 * - 记录状态：originSent → 'sent'；否则 ownerNotified → 'owner-only'；否则 'undelivered'。
 * - 审计：正常写 {event:'fallback', ...脱敏}；sending 占位恢复写 {event:'fallback.undelivered', ...}。
 * - 总线：按最终状态发 fallback.sent / fallback.owner-only / fallback.undelivered；配置关闭发 fallback.disabled。
 * - 只私聊主人（R2/R16，2026-12-20）：outcome.fallbackOwnerOnly===true 或 reason.code 为原文缺失
 *   （ORIGINAL_MISSING / SOURCE_MISSING…）时，原会话零发言（不渲染、不直连），只 notify.owner 固定诚实句，
 *   状态仍走 owner-only；记录带 refused:true、text 为空。
 * - 链接（R5/R6/R8）：记录单独存到 8KB（超了截断并标 linkTruncated，话术改口「只记下了前一段」）；
 *   记录/返回值如实带 linkDelivered；原会话是主人私聊且链接被截断时，另发一条只含链接的私聊补上（R8）。
 */
import { stableKey } from '../core/ids.mjs'
import { redactText } from '../notify/redact.mjs'
import { hash12 } from '../core/ids.mjs'
import {
  DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_BY_KIND, SITE_LABELS, ACTION_LABELS, ACTION_WISHES, KIND_LABELS,
} from './templates.mjs'

export { DEFAULT_TEMPLATES, DEFAULT_TEMPLATES_BY_KIND, SITE_LABELS, ACTION_LABELS, ACTION_WISHES, KIND_LABELS }

/** 降级类别。 */
export const FALLBACK_KINDS = Object.freeze(['unsupported', 'blocked', 'failed', 'unknown'])

/** 会触发降级的写动作（平台写操作；share 是 QQ 内分享，不在此列）。 */
export const PLATFORM_WRITE_ACTIONS = Object.freeze([
  'like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku', 'dmReply', 'dmSendVideo',
])

/** 平台侧失败码 → 降级类别。不在表内的 code（本地原因、目标失效）不降级。 */
export const PLATFORM_FAILURE_CODES = Object.freeze({
  PLATFORM_UNSUPPORTED: 'unsupported',
  PLATFORM_NO_UI: 'unsupported',
  PLATFORM_UNAVAILABLE: 'blocked',
  PLATFORM_VERIFY: 'blocked',
  PLATFORM_RESTRICTED: 'blocked',
  PLATFORM_RATE_LIMITED: 'blocked',
  PLATFORM_LOGIN: 'blocked',
  PLATFORM_REFUSED: 'failed',
  PLATFORM_TIMEOUT: 'unknown',
  UNKNOWN_SENT: 'unknown',
})

const KIND_TO_CODE = Object.freeze({
  verify: 'PLATFORM_VERIFY',
  restricted: 'PLATFORM_RESTRICTED',
  rate_limit: 'PLATFORM_RATE_LIMITED',
  login: 'PLATFORM_LOGIN',
  auth: 'PLATFORM_LOGIN',
  unsupported: 'PLATFORM_UNSUPPORTED',
  no_ui: 'PLATFORM_NO_UI',
  unavailable: 'PLATFORM_UNAVAILABLE',
  timeut: 'PLATFORM_TIMEOUT',
  timeout: 'PLATFORM_TIMEOUT',
  unknown: 'UNKNOWN_SENT',
  refused: 'PLATFORM_REFUSED',
})

const GENERIC_WISH = '和这条内容互动一下'
const UNKNOWN_HINT = '（这次没收到回执，主人先看看站内有没有成功，别重复点哦）'
const TEXT_MAX = 600
const LINK_MAX = 300
// R6：链接单独存，记录给到 8KB；超 8KB 才算真的存不下，话术要改口「只记下了前一段」。
const LINK_STORE_MAX = 8192
// 原文缺失（含打码内容）时拒绝执行：原会话一个字都不发，只私聊主人这句固定话术。
const SOURCE_MISSING_OWNER_TEXT = '【鱼游记】这单的原文找不到了，为了不把打码内容发出去，我没有执行。需要的话重新让我建一单。'
const CONTENT_MAX = 180
const PREVIEW_MAX = 120
const TEMPLATE_MAX = 300
const TEMPLATES_MAX = 20

// 控制字符与零宽/双向字符
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g
const SPACE_RE = /[ \t]+/g
const PLACEHOLDER_RE = /\{(site|platform|action|link|url|content|reason)\}/g

// R11：所有截断按码点走，不把代理对（emoji/生僻字）切成两半。
function cpChars(value) { return Array.from(String(value ?? '')) }
function cpLen(value) { return cpChars(value).length }
function cpSlice(value, max) {
  const chars = cpChars(value)
  return chars.length <= max ? String(value ?? '') : chars.slice(0, Math.max(0, max)).join('')
}

function isObj(v) { return Boolean(v) && typeof v === 'object' && !Array.isArray(v) }
function clone(v) {
  if (v === null || typeof v !== 'object') return v
  if (Array.isArray(v)) return v.map((x) => clone(x))
  const o = {}
  for (const [k, val] of Object.entries(v)) o[k] = clone(val)
  return o
}

function cleanText(value, max = 200) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  let s = String(value)
    .replace(CONTROL_RE, '')
    .replace(SPACE_RE, ' ')
    .replace(/ *\n */g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
  if (max > 0 && s.length > max) s = s.slice(0, max).trimEnd()
  return s
}

function cleanTemlate(value) {
  if (typeof value !== 'string') return ''
  let s = value.replace(CONTROL_RE, '').trim()
  if (s.length > TEMPLATE_MAX) s = s.slice(0, TEMPLATE_MAX).trimEnd()
  return s
}

function cleanLink(value) {
  if (typeof value !== 'string') return ''
  const s = value.replace(CONTROL_RE, '').trim()
  // 超长链接不再丢弃：完整原链接留给记录与主人通知；原会话话术里的截断在 runFailure 里处理。
  if (!s || /\s/.test(s)) return ''
  if (!/^https?:\/\//i.test(s)) return ''
  return s
}

// N5：原链接依次兜底 target.url → payload.url → payload.video.url → payload.link（再兼容旧字段）。
// R10：逐个显式判空，不用 `||` 短路——这样空字符串/undefined 都会继续往下试，不会漏掉后面的合法链接。
function pickLink(intent, outcome, target) {
  const i = isObj(intent) ? intent : {}
  const o = isObj(outcome) ? outcome : {}
  const t = isObj(target) ? target : {}
  const p = isObj(i.payload) ? i.payload : {}
  const v = isObj(p.video) ? p.video : {}
  const candidates = [t.url, p.url, v.url, p.link, t.link, i.url, o.url]
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue
    const link = cleanLink(candidate)
    if (link) return link
  }
  return ''
}

/** 正文别名（F7）：空串/纯空白视同缺省，按 text → message → content → comment → danmaku 取第一个有内容的。 */
function bodyOf(payload) {
  const p = isObj(payload) ? payload : {}
  for (const key of ['text', 'message', 'content', 'comment', 'danmaku']) {
    const v = p[key]
    if (typeof v === 'string' && v.trim()) return v
  }
  return ''
}

function normSite(v) {
  const s = String(v ?? '').trim().toLowerCase()
  if (!s) return ''
  if (s === 'bili' || s === 'bilibili' || s === 'b23' || s === 'b23.tv') return 'bili'
  if (s === 'douyin' || s === 'iesdouyin') return 'douyin'
  return ''
}

function siteOfText(v) {
  const s = String(v ?? '')
  if (/bilibili|b23\.tv|bili2233/i.test(s)) return 'bili'
  if (/douyin|iesdouyin/i.test(s)) return 'douyin'
  return ''
}

  function toCode(raw) {
    const s = String(raw ?? '').trim()
    if (!s) return ''
    if (PLATFORM_FAILURE_CODES[s]) return s
    const up = s.toUpperCase()
    if (PLATFORM_FAILURE_CODES[up]) return up
    const low = s.toLowerCase()
    if (KIND_TO_CODE[low]) return KIND_TO_CODE[low]
    // 探针/网关的中文原因与别名（如 douyin_no_web_comment、无入口、滑块验证）也归到平台失败码。
    if (/douyin_no_(?:web_comment|entry)|no[_-]?(?:web[_-]?)?(?:ui|entry|comment)|无.*入口|没有.*入口|找不到.*入口|不能评论|不能操作|没法.*操作|无法操作|做不了|平台不支持|不支持该?(?:操作|能力)?|未开放|unsupported/.test(low)) return 'PLATFORM_UNSUPPORTED'
    if (/限流|太频繁|频繁|冷却|rate[_-]?limit/.test(low)) return 'PLATFORM_RATE_LIMITED'
    if (/未登录|请先登录|登录.*(?:失效|过期)|login|auth/.test(low)) return 'PLATFORM_LOGIN'
    if (/验证|滑块|风控|风控|拦截|受限|restrict|risk|captcha|verify/.test(low)) return 'PLATFORM_VERIFY'
    if (/平台.*拒绝|被拒|拒绝|refus/.test(low)) return 'PLATFORM_REFUSED'
    if (/超时|没有.*回执|没.*回执|结果不明|不确定|timeout|timeut|unknown_sent/.test(low)) return 'PLATFORM_TIMEOUT'
    return ''
  }

function labelOf(map, key, fallback) {
  return map[key] || cleanText(key, 30) || fallback
}

export function createFallback(deps = {}) {
  const d = isObj(deps) ? deps : {}
  const cfg = () => (typeof d.config === 'function' ? (d.config() || {}) : (isObj(d.config) ? d.config : {}))
  const clock = d.clock
  const store = d.store
  const router = d.router
  const notify = d.notify
  const bus = d.bus
  const audut = d.audit ?? d.audit
  const rand = () => (typeof d.random === 'function' ? d.random() : Math.random())
  const inflight = new Map()
  const now = () => {
    try {
      const n = typeof clock?.now === 'function' ? Number(clock.now()) : Date.now()
      return Number.isFinite(n) ? n : 0
    } catch { return 0 }
  }

  function kindOf(v) { return FALLBACK_KINDS.includes(v) ? v : '' }

  /**
   * 判定一个写操作终态是否应降级。纯函数，无副作用。
   * @returns {{ degrade: boolean, kind?: string, code?: string, reason?: string }}
   */
  function classify(outcome) {
    const o = isObj(outcome) ? outcome : {}
    const action = String(o.action ?? '').trim()
    // R2/R16：网关显式要求「只私聊主人」（fallbackOwnerOnly）时不受写动作白名单限制——
    // 例如 share 不在 PLATFORM_WRITE_ACTIONS 里，原文缺失被拒执行时同样要私聊主人一句。
    const ownerOnlyReq = o.fallbackOwnerOnly === true
    if (!PLATFORM_WRITE_ACTIONS.includes(action) && !ownerOnlyReq) return { degrade: false, reason: 'action-not-write' }
    const status = String(o.status ?? '').trim().toLowerCase()
    if (status === 'done' || status === 'pending' || status === 'rejected' || status === 'expired') {
      return { degrade: false, reason: 'status-' + status }
    }
    const r = isObj(o.reason) ? o.reason : {}
    const rawCode = r.code ?? (typeof o.reason === 'string' ? o.reason : '') ?? o.code ?? ''
    const rawKind = r.kind ?? o.kind ?? ''
    // 调用方（responder 的申请登记失败）显式指定的降级类别：不走平台失败码表，按指定类别给话术（不重试）。
    const forcedKind = kindOf(String(o.fallbackKind ?? '').trim().toLowerCase())
    if (forcedKind) {
      const rc = String(rawCode ?? '').trim()
      const code = toCode(rc) || (/^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(rc) ? rc.toUpperCase() : (forcedKind === 'unknown' ? 'UNKNOWN_SENT' : 'REQUEST_FAILED'))
      return { degrade: true, kind: forcedKind, code, reason: cleanText(r.message, 80) || KIND_LABELS[forcedKind] }
    }
    if (status === 'not_configured' || status === 'not-configured' || String(rawCode).trim().toUpperCase() === 'NOT_CONFIGURED') {
      return { degrade: true, kind: 'unsupported', code: 'NOT_CONFIGURED', reason: KIND_LABELS.unsupported }
    }
    if (status === 'unknown') {
      const code = toCode(rawCode) || toCode(rawKind) || 'UNKNOWN_SENT'
      return { degrade: true, kind: 'unknown', code, reason: cleanText(r.message, 80) || KIND_LABELS.unknown }
    }
    if (status === 'failed' || status === 'blocked') {
      const raw = String(rawCode ?? '').trim() || String(rawKind ?? '').trim()
      // N8：网关已按「执行器是否被调用」落 failed/unknown。
      //   INTERNAL（执行前组装/克隆等本地异常，网关标 failed）→ 确定没做成，话术说「这次没做成」；
      //   GATEWAY_UNAVAILABLE（网关/通道不可用，无法确认）→ 仍按不确定。
      if (/^INTERNAL$/i.test(raw)) {
        return { degrade: true, kind: 'failed', code: 'INTERNAL', reason: KIND_LABELS.failed }
      }
      if (/^GATEWAY_UNAVAILABLE$/i.test(raw)) {
        return { degrade: true, kind: 'unknown', code: 'GATEWAY_UNAVAILABLE', reason: KIND_LABELS.unknown }
      }
      // R16：降级方案原文缺失（可能含打码内容）→ 拒绝执行：原会话不发，只私聊主人。
      // 不是平台失败码，必须先于 PLATFORM_FAILURE_CODES 判定。
      const rawUpper = String(raw).trim().toUpperCase()
      if (/^(?:SOURCE_(?:TEXT_)?MISSING|REFUSED_NO_SOURCE|ORIGINAL_MISSING)$/.test(rawUpper)) {
        return { degrade: true, kind: 'failed', code: rawUpper, reason: '原文缺失，没有执行' }
      }
      const code = toCode(raw)
      if (!code) return { degrade: false, reason: 'not-platform-failure' }
      const kind = PLATFORM_FAILURE_CODES[code]
      if (!kind) return { degrade: false, reason: 'not-platform-failure' }
      const msg = cleanText(r.message, 80)
      return { degrade: true, kind, code, reason: msg || KIND_LABELS[kind] }
    }
    return { degrade: false, reason: 'status-unknown' }
  }

  /**
   * 当前话术列表：配置了自定义模板用配置（清洗控制符/丢空/单条≤300/最多 20 条）；
   * 否则用默认（给了 kind 用该类的默认池，每类 4 条；无 kind 用扁平 DEFAULT_TEMPLATES 16 条）。
   */
  function templates(kind) {
    const raw = cfg().fallbackTemplates
    const list = []
    if (Array.isArray(raw)) {
      for (const item of raw) {
        const t = cleanTemlate(item)
        if (t) list.push(t)
        if (list.length >= TEMPLATES_MAX) break
      }
    }
    // 与出厂默认完全一致（schema 默认值）→ 仍按类别用默认分组池，保证每类话术语气贴合；
    // 用户自定义（哪怕少一条/换顺序）→ 原样用配置的扁平列表。
    const isFactory = list.length === DEFAULT_TEMPLATES.length && list.every((t, i) => t === DEFAULT_TEMPLATES[i])
    if (list.length && !isFactory) return list
    const k = kindOf(kind)
    if (k && DEFAULT_TEMPLATES_BY_KIND[k]) return [...DEFAULT_TEMPLATES_BY_KIND[k]]
    return [...DEFAULT_TEMPLATES]
  }

  /** 按注入的 random() 从模板列表随机选一条：index = min(len-1, max(0, floor(r*len)))。 */
  function pickTemplate(kind) {
    const list = templates(kind)
    const len = list.length
    let r = 0
    try { r = Number(rand()) } catch { r = 0 }
    const index = Number.isFinite(r) ? Math.min(len - 1, Math.max(0, Math.floor(r * len))) : 0
    return { index, template: list[index] }
  }

  /**
   * 渲染一条降级话术：占位符单次替换（值里的花括号不二次展开）、去控制符、整体 ≤600 字；
   * link 非空且文本不含 → 追加「原链接：…」；content 非空且文本不含 → 追加「我本来想写：…」；
   * kind='unknown' 且文本没有回执提示 → 追加回执提示；templateIndex 原样带回。
   */
  function render(input = {}) {
    const i = isObj(input) ? input : {}
    const kind = kindOf(i.kind)
    const siteKey = normSite(i.site) || cleanText(i.site, 20).toLowerCase()
    const site = labelOf(SITE_LABELS, siteKey, '平台')
    const action = String(i.action ?? '').trim()
    const actionLabel = ACTION_LABELS[action] || cleanText(action, 20) || '操作'
    let tpl = cleanTemlate(i.template)
    if (!tpl) tpl = templates(kind)[0] || DEFAULT_TEMPLATES[0]
    const link = cleanLink(i.link ?? i.url)
    const linkNote = cleanText(i.linkNote, 80)
    const contentRaw = cleanText(i.content, CONTENT_MAX)
    const content = contentRaw || ACTION_WISHES[action] || GENERIC_WISH
    const reasonText = cleanText(i.reasonText, 80)
    const reason = reasonText || KIND_LABELS[kind] || KIND_LABELS.failed
    const vars = { site, platform: site, action: actionLabel, reason }
    const linkTag = '\uE000L\uE000'
    const contentTag = '\uE000C\uE000'
    const hintTag = '\uE000H\uE000'
    let base = tpl.replace(PLACEHOLDER_RE, (_, key) => {
      if (key === 'link' || key === 'url') return link ? linkTag : ''
      if (key === 'content') return content ? contentTag : ''
      return vars[key] === undefined ? '' : vars[key]
    })
    base = base
      .replace(CONTROL_RE, '')
      .replace(SPACE_RE, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()
    // 没有链接时，去掉只剩「链接：」之类标签的空行（如私信回复没有视频链接）
    if (!link) {
      base = base.split('\n').map((l) => l.trim())
        .filter((l) => l && !/^(?:原链接|链接|原视频在这里|链接在这里|原链接在这里|链接给你|视频链接)[：:，,\s]*$/.test(l))
        .join('\n')
    }

    const hasLinkTag = base.includes(linkTag)
    const hasContentTag = base.includes(contentTag)
    const hasHint = /回执|别重复点/.test(base.replace(/\uE000[LCH]\uE000/g, ''))
    const tails = []
    if (link && !hasLinkTag) tails.push(`原链接：${linkTag}`)
    if (linkNote) tails.push(linkNote)
    if (content && !hasContentTag) tails.push(`我本来想写：${contentTag}`)
    if (kind === 'unknown' && !hasHint) tails.push(hintTag)
    let combined = base
    if (tails.length) combined = combined ? `${combined}\n${tails.join('\n')}` : tails.join('\n')
    combined = combined
      .replace(CONTROL_RE, '')
      .replace(SPACE_RE, ' ')
      .replace(/ *\n */g, '\n')
      .replace(/\n{3,}/g, '\n\n')
      .trim()

    // 把链接、本来想写的内容、unknown 回执提示当成受保护片段：超长时先截模板正文（补「…」），
    // 保证链接与回执提示完整；正文截完仍超长才截内容。每个片段先脱敏，按脱敏后的长度计预算。
    const partsOf = (src) => {
      const parts = []
      const seen = { L: false, C: false, H: false }
      for (const token of String(src).split(/(\uE000[LCH]\uE000)/g)) {
        if (!token) continue
        const m = /^\uE000([LCH])\uE000$/.exec(token)
        if (!m) {
          parts.push({ kind: 'T', text: redactText(token) })
          continue
        }
        const tag = m[1]
        if (seen[tag]) continue
        seen[tag] = true
        if (tag === 'L') parts.push({ kind: 'L', text: redactText(link) })
        else if (tag === 'C') parts.push({ kind: 'C', text: redactText(content) })
        else parts.push({ kind: 'H', text: UNKNOWN_HINT })
      }
      return parts
    }
    const cutText = (text, keep) => {
      if (keep >= text.length) return text
      if (keep <= 0) return ''
      if (keep === 1) return '…'
      const room = keep - 1
      const tailKeep = Math.min(12, Math.floor(room / 2))
      const head = text.slice(0, room - tailKeep).trimEnd()
      const tail = tailKeep > 0 ? text.slice(text.length - tailKeep) : ''
      return `${head}…${tail}`
    }
    const shrink = (parts, kinds, limit) => {
      for (let guard = 0; guard < 200; guard += 1) {
        const total = parts.reduce((n, p) => n + p.text.length, 0)
        if (total <= limit) break
        const over = total - limit
        let idx = -1
        let longest = 1
        for (let k = 0; k < parts.length; k += 1) {
          if (kinds.includes(parts[k].kind) && parts[k].text.length > longest) {
            longest = parts[k].text.length
            idx = k
          }
        }
        if (idx < 0) break
        const cut = cutText(parts[idx].text, Math.max(1, longest - over))
        parts[idx].text = cut.length < parts[idx].text.length ? cut : ''
      }
      return parts
    }
    const fit = (parts) => {
      shrink(parts, ['T'], TEXT_MAX)
      if (parts.reduce((n, p) => n + p.text.length, 0) > TEXT_MAX) shrink(parts, ['C'], TEXT_MAX)
      if (parts.reduce((n, p) => n + p.text.length, 0) > TEXT_MAX) shrink(parts, ['T'], TEXT_MAX)
      return parts.map((p) => p.text).join('')
    }
    let out = fit(partsOf(combined))
    // unknown 提示若原本在模板正文里、被截正文时截掉了：补上完整提示再压一次正文。
    if (kind === 'unknown' && !/回执|别重复点/.test(out)) {
      out = fit(partsOf(`${combined}\n${hintTag}`))
    }
    if (out.length > TEXT_MAX) out = out.slice(0, TEXT_MAX).trimEnd()
    // 话术输出统一过敏感信息脱敏（cookie/token/Bearer/长串凭据等 → ***）。
    out = redactText(out)
    const result = { text: out }
    if (i.templateIndex !== undefined && i.templateIndex !== null) result.templateIndex = i.templateIndex
    return result
  }

  function itemsOf(db) {
    if (!isObj(db.fallbacks)) db.fallbacks = { items: {} }
    if (!isObj(db.fallbacks.items)) db.fallbacks.items = {}
    return db.fallbacks.items
  }
  function snapshotItems() {
    try {
      const box = store?.snapshot?.()?.fallbacks
      if (isObj(box) && isObj(box.items)) return box.items
    } catch { /* 读不到当空 */ }
    return {}
  }

  async function auditEvent(event, info) {
    try {
      if (audut && typeof audut.record === 'function') await audut.record({ ...info, event, at: now() })
    } catch { /* 审计失败不影响降级结果 */ }
  }
  function emitBus(name, payload) {
    try { if (bus && typeof bus.emit === 'function') bus.emit(name, clone(payload)) } catch { /* 忽略 */ }
  }

  function ownerPrivateOf(origin, conf) {
    const platform = String(origin?.platform ?? '').trim().toLowerCase()
    const kind = String(origin?.kind ?? origin?.type ?? '').trim().toLowerCase()
    const chat = origin?.chatId ?? origin?.chat ?? origin?.channelId ?? ''
    return platform === 'qq' && kind === 'private' && Boolean(conf.owner) && String(chat) === String(conf.owner)
  }

  function buildOwnerText({ site, action, kind, code, reasonText, state, link, contentPreview, platformDm, linkTruncated }) {
    const siteLabel = (site && SITE_LABELS[site]) || cleanText(site, 20) || '平台'
    const actionLabel = ACTION_LABELS[action] || cleanText(action, 20) || '操作'
    const reason = cleanText(reasonText, 80) || KIND_LABELS[kind] || KIND_LABELS.failed
    const codeKey = String(code ?? '').trim().toUpperCase()
    const stateText = state === 'sent' ? 'sent 已在原会话说明'
      : state === 'owner-only' ? 'owner-only 只能私聊通知你'
        : 'undelivered 原会话和私聊都没送达'
    // 首句说清「发生了什么、有没有重试」：unknown 永远先说「不确定成没成、别重复点」；
    // 其余按送达状态与类别/原因码分措辞；平台私信来源明确说明没能回原会话。送达状态另有专行。
    let first
    if (kind === 'unknown') {
      first = '【鱼游记】有件事不确定成没成，别重复点，先去站内看看，没有重试。'
    } else if (state === 'undelivered') {
      first = platformDm
        ? '【鱼游记】记录为未送达：平台私信那边没能回原会话，私聊也没送达，没有重试。'
        : '【鱼游记】记录为未送达：原会话和私聊都没送达，没有重试。'
    } else if (state === 'owner-only') {
      first = platformDm
        ? '【鱼游记】平台私信那边没能回原会话，只能私聊告诉你，没有重试。'
        : '【鱼游记】原会话没能说明，只能私聊告诉你，没有重试。'
    } else if (kind === 'unsupported' || codeKey === 'PLATFORM_UNSUPPORTED' || codeKey === 'PLATFORM_NO_UI' || codeKey === 'NOT_CONFIGURED') {
      first = '【鱼游记】平台暂时没有这个入口，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_LOGIN') {
      first = '【鱼游记】平台需要重新登录才行，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_VERIFY') {
      first = '【鱼游记】被平台的验证拦住了，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_RESTRICTED') {
      first = '【鱼游记】被平台的风控限制了，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_RATE_LIMITED') {
      first = '【鱼游记】平台限流了，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_REFUSED') {
      first = '【鱼游记】平台明确拒绝了，这次没做成，没有重试。'
    } else if (codeKey === 'PLATFORM_UNAVAILABLE') {
      first = '【鱼游记】平台暂时不可用，这次没做成，没有重试。'
    } else {
      first = '【鱼游记】有件事没做成，没有重试。'
    }
    const lines = [
      first,
      `平台：${siteLabel}　动作：${actionLabel}　原因：${reason}`,
      `状态：${stateText}`,
    ]
    if (link) lines.push(`原链接：${link}${linkTruncated ? '（链接太长，只记下了前一段）' : ''}`)
    if (contentPreview) lines.push(`本来想写：${contentPreview}`)
    // unknown 但没能发送到原会话 / 未送达时，另起一行把送达情况说清楚（不改首句的「不确定、别重复点」）。
    if (kind === 'unknown' && state === 'undelivered') {
      lines.push(platformDm ? '送达情况：平台私信那边没能回原会话，私聊也没送达。' : '送达情况：原会话和私聊都没送达。')
    } else if (kind === 'unknown' && state === 'owner-only') {
      lines.push(platformDm ? '送达情况：平台私信那边没能回原会话，只能私聊告诉你。' : '送达情况：原会话没能说明，只能私聊告诉你。')
    }
    if (kind === 'unknown') lines.push('结果不明时提示：这次没收到平台回执，请先到站内看看有没有成功，别重复点。')
    return lines.join('\n')
  }

  /**
   * 处理一次写操作失败。任何路径都不调用 gateway.execute / executor，不重试；
   * router/notify 抛错吞掉并落到 undelivered；本方法自身不抛。
   * @returns {{ degraded: boolean, state: 'sent'|'owner-only'|'undelivered'|'deduped'|'disabled'|'not-eligible', ... }}
   */
  async function handleFailure(input = {}) {
    try {
      const inp = isObj(input) ? input : {}
      const intent = isObj(inp.intent) ? inp.intent : {}
      const outcome = isObj(inp.outcome) ? inp.outcome : {}
      const conf = cfg()
      const action = String(outcome.action ?? intent.action ?? '').trim()
      const cls = classify({ ...outcome, action })
      if (cls.degrade !== true) {
        return { degraded: false, state: 'not-eligible', reason: cls.reason || 'not-eligible' }
      }
      // 2) 开关关闭：不发言、不通知、不写库
      if (conf.fallbackEnabled === false) {
        emitBus('fallback.disabled', { action, kind: cls.kind, code: cls.code, state: 'disabled' })
        return { degraded: false, state: 'disabled' }
      }
      if (!store || typeof store.transact !== 'function') {
        return { degraded: false, state: 'not-eligible', reason: 'store-unavailable' }
      }
      const target = isObj(intent.target) ? intent.target : {}
      const site0 = normSite(target.site) || normSite(target.platform) || normSite(outcome.site) || siteOfText(target.url || intent.url || '')
      const link0 = pickLink(intent, outcome, target)
      const payload0 = isObj(intent.payload) ? intent.payload : {}
      const content0 = cleanText(bodyOf(payload0) || String(intent.content ?? ''), PREVIEW_MAX)
      // F6：记录 id 仍沿用 intent.requestId（缺省 intent.idempotencyKey）保持审计键稳定；
      // 「同一张单换 requestId 重复告知」由 runFailure 里的 jobId 扫描判重兜住。
      // 不拿网关生成的 outcome.requestId 顶替。
      // 自动键也要带上来源（平台/类型/会话）、动作、站点、目标与链接/内容、类别与原因码：
      // 否则同一进程里两件不相干的事（如不同私信会话、不同动作）会撞键被当成重复而不发。
      const jobId0 = cleanText(String(outcome.jobId ?? intent.jobId ?? ''), 120)
      const requestId0 = String(intent.requestId ?? '')
      let key0 = requestId0 || String(intent.idempotencyKey ?? '') || jobId0
      if (!key0) {
        const origin0 = isObj(intent.origin) ? intent.origin : {}
        const autoPlatform = cleanText(String(origin0.platform ?? ''), 20).toLowerCase()
        const autoChatRaw = String(origin0.chatId ?? origin0.chat ?? origin0.channelId ?? '')
        // fix8 N-2：平台私信来源的会话标识不参与明文键，改 hash12（同进程/跨重启都稳定）。
        const autoChat = (autoPlatform === 'bili' || autoPlatform === 'bilibili' || autoPlatform === 'douyin') ? hash12(autoChatRaw) : cleanText(autoChatRaw, 80)
        const autoOrigin = `${autoPlatform}/${cleanText(String(origin0.kind ?? origin0.type ?? ''), 20).toLowerCase()}/${autoChat}`
        const autoTarget = cleanText(String(target.bvid ?? target.aid ?? target.uid ?? target.id ?? target.mid ?? target.videoId ?? target.userId ?? ''), 80)
        key0 = 'auto:' + String(stableKey('fallback', 'auto', autoOrigin, site0, action, autoTarget, link0, content0, cls.kind, cls.code)).slice(0, 24)
      }
      // 同进程并发同键：共享第一个调用的结果，只发一次。
      if (inflight.has(key0)) return await inflight.get(key0)
      let settle
      const gate = new Promise((resolve) => { settle = resolve })
      inflight.set(key0, gate)
      try {
        const out = await runFailure({ intent, outcome, conf, action, cls, key: key0, requestId: requestId0 })
        settle(out)
        return out
      } catch {
        const out = { degraded: false, state: 'not-eligible', reason: 'internal' }
        settle(out)
        return out
      } finally {
        inflight.delete(key0)
      }
    } catch {
      return { degraded: false, state: 'not-eligible', reason: 'internal' }
    }
  }

  async function runFailure({ intent, outcome, conf, action, cls, key, requestId }) {
    // F6：同一张审批/执行单（jobId）哪怕换了 requestId 也只告知一次；记录 id 仍沿用 requestId/幂等键。
    const jobId0 = cleanText(String(outcome?.jobId ?? intent?.jobId ?? ''), 120)
    const target = isObj(intent.target) ? intent.target : {}
    let site = normSite(target.site) || normSite(target.platform) || normSite(outcome.site) || siteOfText(target.url || intent.url || '')
    // 记录/通知/话术里的链接、预览、原因都先脱敏（防凭据随原链接/token 查询串外泄）。
    // N5：replyVideo 的链接在 payload.url / payload.video.url，target.url 常为空。
    const rawLink = pickLink(intent, outcome, target)
    const linkFull = redactText(rawLink)
    // R6：链接单独存到 8KB；真超过 8KB 就如实截断并标记，话术改口「只记下了前一段」，不谎报「完整」。
    const linkStoredInFull = cpLen(linkFull) <= LINK_STORE_MAX
    const link = linkStoredInFull ? linkFull : `${cpSlice(linkFull, LINK_STORE_MAX - 1).trimEnd()}…`
    const origin = isObj(intent.origin) ? intent.origin : {}
    const ownerOrigin = ownerPrivateOf(origin, conf)
    // 原会话话术里的链接：超过 LINK_MAX 就截断（保留开头 + …）并注明去向；
    // 原会话本身就是主人私聊时主人只能看到这一条，只要放得下就保留完整链接。
    // shortcuit: 主人私聊来源的超长链接以 TEXT_MAX-60 为界，再长也截断（原会话话术放不下），由 R8 的补发私聊兜住。
    let originLink = link
    let linkNote = ''
    if (cpLen(link) > LINK_MAX && !(ownerOrigin && cpLen(link) <= TEXT_MAX - 60)) {
      originLink = `${cpSlice(link, LINK_MAX - 1).trimEnd()}…`
      // N6：原会话话术先于主人私聊发出，此刻无法确知主人是否真收到完整链接；
      // 不虚报「已私聊」，只说「已记下」——而记录里确实存得下（超 8KB 时存不下，改口「只记下了前一段」）。
      linkNote = linkStoredInFull ? '链接太长，完整链接已记下' : '链接太长，只记下了前一段'
    }
    const payload = isObj(intent.payload) ? intent.payload : {}
    // F7：空串视同缺省，按别名顺序取第一个有内容的。
    const rawContent = bodyOf(payload) || String(intent.content ?? '')
    // N5：预览被截断时，若原链接落在截断点之后，把链接另起一行保留，避免预览里链接被截没。
    let contentPreview = redactText(cleanText(rawContent, PREVIEW_MAX))
    // 超长链接已在记录 link 字段单独存，不在预览里再复制一份（避免同一条记录塞两遍 8KB）。
    if (rawContent.length > PREVIEW_MAX && rawLink && cpLen(rawLink) <= LINK_MAX && !contentPreview.includes(rawLink) && rawContent.includes(rawLink)) {
      contentPreview = `${contentPreview}\n原链接：${redactText(rawLink)}`
    }
    const content = redactText(cleanText(rawContent, CONTENT_MAX))
    const reasonText = redactText(cleanText(cls.reason, 80))
    const kind = cls.kind
    const code = cls.code
    // R2/R16：原文缺失（exec 原文被删/只剩 ***）或网关显式要求 fallbackOwnerOnly 时，
    // 绝不对原会话发言（哪怕是可写的群/对方私信），只走 notify.owner；状态沿用 owner-only。
    const refusedNoSource = code === 'SOURCE_MISSING' || code === 'ORIGINAL_MISSING'
    const ownerOnly = refusedNoSource || outcome?.fallbackOwnerOnly === true
    // 主人文案以原因里的诚实句子为主句；太短（比如只有分类标签）就用出厂那句。
    const ownerOnlyMain = (() => {
      const reason = cleanText(cls.reason, 120)
      const fallback = SOURCE_MISSING_OWNER_TEXT.replace(/^【鱼游记】/, '')
      const main = reason && Array.from(reason).length >= 20 ? reason : fallback
      return main.startsWith('【鱼游记】') ? main : `【鱼游记】${main}`
    })()

    const id = key
    const at = now()

    // 3) 原子占位 + 幂等
    let claim
    try {
      claim = await store.transact((db) => {
        const items = itemsOf(db)
        // F6：同一张单（jobId）只告知一次——换了 requestId/幂等键重试也认作同一件事。
        if (jobId0) {
          for (const rec of Object.values(items)) {
            if (isObj(rec) && rec.jobId === jobId0) return { exists: true, record: clone(rec) }
          }
        }
        const cur = items[key]
        if (isObj(cur)) return { exists: true, record: clone(cur) }
        items[key] = { id, requestId: requestId || key, state: 'sending', at, site, action, kind, code, ...(jobId0 ? { jobId: jobId0 } : {}) }
        return { exists: false }
      })
    } catch {
      return { degraded: false, state: 'not-eligible', reason: 'store-error' }
    }
    if (claim && claim.exists === true) {
      const rec = isObj(claim.record) ? claim.record : {}
      if (rec.state === 'sending') {
        // 占位期间进程崩溃：视为未完成但已尝试，不再重发；转成 undelivered 记录并记审计。
        try {
          await store.transact((db) => {
            const items = itemsOf(db)
            const cur = isObj(items[key]) ? items[key] : { ...rec }
            items[key] = {
              ...cur,
              id: cur.id || id,
              requestId: cur.requestId || requestId || key,
              state: 'undelivered',
              at: Number(cur.at) || at,
              originSent: false,
              ownerNotified: false,
              recovered: true,
              text: typeof cur.text === 'string' ? cur.text : '',
            }
          })
        } catch { /* 忽略 */ }
        const auditInfo = { id, requestId: requestId || rec.requestId || key, site: rec.site || site, action: rec.action || action, kind: rec.kind || kind, code: rec.code || code, state: 'undelivered', originSent: false, ownerNotified: false }
        await auditEvent('fallback.undelivered', auditInfo)
        emitBus('fallback.undelivered', auditInfo)
        return {
          degraded: true, state: 'undelivered', id, originSent: false, ownerNotified: false, linkDelivered: false,
          ...(rec.linkTruncated === true ? { linkTruncated: true } : {}),
          ...(rec.refused === true ? { refused: true } : {}),
          text: typeof rec.text === 'string' ? rec.text : '',
        }
      }
      return {
        degraded: true, state: 'deduped', id: rec.id || id,
        originSent: rec.originSent === true, ownerNotified: rec.ownerNotified === true,
        linkDelivered: rec.linkDelivered === true,
        ...(rec.linkTruncated === true ? { linkTruncated: true } : {}),
        ...(rec.refused === true ? { refused: true } : {}),
        text: typeof rec.text === 'string' ? rec.text : '',
      }
    }

    // 4) 选模板 + 渲染
    let picked
    try { picked = pickTemplate(kind) } catch { picked = { index: 0, template: DEFAULT_TEMPLATES[0] } }
    let text = ''
    if (!ownerOnly) {
      try {
        text = render({ template: picked.template, templateIndex: picked.index, site, action, kind, link: originLink, ...(linkNote ? { linkNote } : {}), content, reasonText }).text
      } catch {
        text = render({ template: DEFAULT_TEMPLATES[0], site, action, kind, link: originLink, ...(linkNote ? { linkNote } : {}), content, reasonText }).text
      }
    }

    const originPlatform = String(origin.platform ?? '').trim().toLowerCase()
    const originKind = String(origin.kind ?? origin.type ?? '').trim().toLowerCase()
    // 来源是平台私信（B站/抖音私信）：永远不能在原平台自动回话，主人通知里要明确说「平台私信那边没能回原会话」。
    const platformDm = (originPlatform === 'bili' || originPlatform === 'douyin') && originKind === 'dm'
    const originChatId = String(origin.chatId ?? origin.chat ?? origin.channelId ?? '')
    const originBotId = String(origin.botId ?? origin.selfId ?? '')
    const originRecord = {
      platform: originPlatform,
      kind: originKind,
      // fix8 N-2：平台私信来源只留对方会话 hash12；QQ 群/私聊保持原样。
      chatId: platformDm ? hash12(originChatId) : cleanText(originChatId, 80),
      ...(originBotId ? { botId: cleanText(originBotId, 60) } : {}),
    }

    // 4b) 原会话说明：只对 QQ 来源；直连外发，不经网关/审批/执行器；失败吞掉
    let originSent = false
    let originReceipt
    let originReason = ''
    if (!ownerOnly && originPlatform === 'qq' && typeof router?.replyText === 'function') {
      try {
        const res = await router.replyText(origin, text, { direct: true, purpose: 'fallback', idempotencyKey: 'fallback-origin:' + id })
        if (res && res.ok === true) {
          originSent = true
          const rc = res.receipt ?? res.receiptId
          if (typeof rc === 'string' && rc) originReceipt = rc
          else if (isObj(rc) && typeof rc.id === 'string' && rc.id) originReceipt = rc.id
        } else {
          originReason = cleanText(String(res?.reason ?? ''), 40) || 'send-failed'
        }
      } catch (error) {
        originSent = false
        originReason = cleanText(String(error?.code ?? ''), 40) || 'send-failed'
      }
    } else if (ownerOnly) {
      originReason = refusedNoSource ? 'refused-source-missing' : 'owner-only-requested'
    } else if (originPlatform !== 'qq') {
      originReason = 'not-qq-origin'
    } else {
      originReason = 'no-router'
    }

    // 5) 主人通知：原会话就是主人 QQ 私聊且已送达 → 不重复私聊；否则 notify.owner
    let ownerNotified = false
    let ownerVia = ''
    let ownerReceipt
    let ownerNotifyReason = ''
    let ownerText = ''
    // R5：主人到底有没有拿到完整链接，如实透传并落库（不再出现「记录说已通知、链接其实没送到」）。
    let linkDelivered = false
    const originHasFullLink = originLink === link
    if (ownerOnly) {
      // 只私聊主人：原会话零发言，不给链接/正文（原文缺失时不把可能含打码内容的东西带出去）。
      ownerText = refusedNoSource
        ? redactText(ownerOnlyMain)
        : redactText(buildOwnerText({ site, action, kind, code, reasonText, state: 'owner-only', link, contentPreview, platformDm, linkTruncated: !linkStoredInFull }))
      if (typeof notify?.owner === 'function') {
        try {
          const r = await notify.owner({
            kind: 'fallback',
            text: ownerText,
            dedupeKey: 'fallback:' + id,
            data: { id, requestId: requestId || key, site, action, kind, code, originSent: false },
          })
          if (r && r.notified === true) {
            ownerNotified = true
            const rc = r.receipt ?? r.receiptId
            if (typeof rc === 'string' && rc) ownerReceipt = rc
            else if (isObj(rc) && typeof rc.id === 'string' && rc.id) ownerReceipt = rc.id
          } else {
            ownerNotifyReason = cleanText(String(r?.reason ?? ''), 40) || 'notify-failed'
          }
        } catch (error) {
          ownerNotified = false
          ownerNotifyReason = cleanText(String(error?.code ?? ''), 40) || 'notify-failed'
        }
      } else {
        ownerNotifyReason = 'no-notify'
      }
    } else if (originSent && ownerOrigin) {
      ownerNotified = true
      ownerVia = 'origin'
      linkDelivered = originHasFullLink && linkStoredInFull
      // R8：原会话就是主人私聊时，超长链接在原话术里被截断了，主人只看到前一段；
      // 记录里有完整链接，再补发一条只含链接的私聊，不算重复通知。
      // 只有记录里确实存下完整链接时补发才有意义；超 8KB 时补发的也是截断串，靠话术如实说明。
      if (!originHasFullLink && linkStoredInFull && typeof notify?.owner === 'function') {
        try {
          const extra = await notify.owner({
            kind: 'fallback',
            text: link,
            dedupeKey: 'fallback:' + id + ':link',
            data: { id, requestId: requestId || key, site, action, link, kind, code, originSent, part: 'link' },
          })
          if (extra && extra.notified === true && extra.linkDelivered !== false) linkDelivered = true
        } catch { /* 补发失败就保持 linkDelivered=false，记录如实 */ }
      }
    } else if (typeof notify?.owner === 'function') {
      const predicted = originSent ? 'sent' : 'owner-only'
      ownerText = redactText(buildOwnerText({ site, action, kind, code, reasonText, state: predicted, link, contentPreview, platformDm, linkTruncated: !linkStoredInFull }))
      try {
        const r = await notify.owner({
          kind: 'fallback',
          text: ownerText,
          dedupeKey: 'fallback:' + id,
          data: { id, requestId: requestId || key, site, action, link, content: contentPreview, kind, code, originSent },
        })
        if (r && r.notified === true) {
          ownerNotified = true
          // 链接本身超 8KB 只存了前一段时，主人拿到的也不是完整链接，不能标已送达。
          linkDelivered = linkStoredInFull && r.linkDelivered !== false && r.linkTruncated !== true
          const rc = r.receipt ?? r.receiptId
          if (typeof rc === 'string' && rc) ownerReceipt = rc
          else if (isObj(rc) && typeof rc.id === 'string' && rc.id) ownerReceipt = rc.id
        } else {
          ownerNotifyReason = cleanText(String(r?.reason ?? ''), 40) || 'notify-failed'
        }
      } catch (error) {
        ownerNotified = false
        ownerNotifyReason = cleanText(String(error?.code ?? ''), 40) || 'notify-failed'
      }
    } else {
      ownerNotifyReason = 'no-notify'
    }

    const state = originSent ? 'sent' : (ownerNotified ? 'owner-only' : 'undelivered')
    // 最终状态是 undelivered：把「记录为未送达」的主人通知文本留在记录里（不再另发消息；审计事件为 fallback.undelivered）。
    if (state === 'undelivered') {
      ownerText = refusedNoSource
        ? redactText(ownerOnlyMain)
        : redactText(buildOwnerText({ site, action, kind, code, reasonText, state: 'undelivered', link, contentPreview, platformDm, linkTruncated: !linkStoredInFull }))
    }

    // 6) 写最终记录
    const record = {
      id, requestId: requestId || key, at, site, action, kind, code,
      ...(jobId0 ? { jobId: jobId0 } : {}),
      link, contentPreview, text,
      // R5：主人是否真拿到完整链接；R6：链接是否因超 8KB 只存了前一段。
      linkDelivered,
      ...(linkStoredInFull ? {} : { linkTruncated: true }),
      ...(ownerOnly ? { refused: true } : {}),
      ...(ownerText ? { ownerText } : {}),
      origin: originRecord,
      originSent,
      ...(originReceipt ? { originReceipt } : {}),
      ...(!originSent && originReason ? { originReason } : {}),
      ownerNotified,
      ...(ownerVia ? { ownerVia } : {}),
      ...(ownerReceipt ? { ownerReceipt } : {}),
      ...(!ownerNotified && ownerNotifyReason ? { ownerNotifyReason } : {}),
      state,
      ...(picked.index !== undefined ? { templateIndex: picked.index } : {}),
    }
    try {
      await store.transact((db) => {
        const items = itemsOf(db)
        items[key] = record
      })
    } catch { /* 记录失败也不能让降级异常冒泡 */ }

    const auditInfo = { id, requestId: record.requestId, site, action, kind, code, state, originSent, ownerNotified, linkDelivered }
    await auditEvent(state === 'undelivered' ? 'fallback.undelivered' : 'fallback', auditInfo)
    emitBus(state === 'sent' ? 'fallback.sent' : (state === 'owner-only' ? 'fallback.owner-only' : 'fallback.undelivered'), auditInfo)

    return {
      degraded: true, state, id, originSent, ownerNotified, linkDelivered,
      ...(linkStoredInFull ? {} : { linkTruncated: true }),
      ...(ownerOnly ? { refused: true } : {}),
      text,
    }
  }

  /** 只读查询 fallbacks.items（旧→新），可按 since/site/action 过滤，limit 取最近 N 条。 */
  async function list(filter = {}) {
    const f = isObj(filter) ? filter : {}
    let items = []
    const raw = snapshotItems()
    for (const val of Object.values(raw)) {
      if (isObj(val)) items.push(clone(val))
    }
    if (f.since !== undefined && f.since !== null && f.since !== '' && Number.isFinite(Number(f.since))) {
      const since = Number(f.since)
      items = items.filter((x) => Number(x.at) >= since)
    }
    if (typeof f.site === 'string' && f.site) items = items.filter((x) => x.site === normSite(f.site))
    if (typeof f.action === 'string' && f.action) items = items.filter((x) => x.action === f.action)
    items.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0))
    if (f.limit !== undefined && f.limit !== null && f.limit !== '' && Number.isFinite(Number(f.limit))) {
      const lim = Math.floor(Number(f.limit))
      items = lim <= 0 ? [] : items.slice(-lim)
    }
    return items
  }

  /**
   * 面板能力矩阵：site ∈ ['bili','douyin'] × action ∈ PLATFORM_WRITE_ACTIONS。
   * {site, action, label, supported, reason?, lastFailure?}；supported 来自 deps.capabilities()，
   * 抛错/缺项当 false；label = supported ? '可用' : '未通过/平台不支持'；
   * lastFailure 取 fallbacks.items 里该 site+action 最近一条降级记录的 {at, kind, code}。
   */
  async function capabilityReport() {
    let caps = {}
    try {
      const raw = typeof d.capabilities === 'function' ? await d.capabilities() : d.capabilities
      if (isObj(raw)) caps = raw
    } catch { caps = {} }
    const items = snapshotItems()
    const rows = []
    for (const site of ['bili', 'douyin']) {
      for (const action of PLATFORM_WRITE_ACTIONS) {
        const perSite = isObj(caps[site]) ? caps[site] : (isObj(caps.sites) && isObj(caps.sites[site]) ? caps.sites[site] : null)
        const entry = perSite && perSite[action] !== undefined ? perSite[action] : (caps[action] !== undefined && !isObj(caps[action]) ? caps[action] : undefined)
        const eObj = isObj(entry) ? entry : {}
        const supported = entry === true || eObj.supported === true
        const label = supported ? '可用' : '未通过/平台不支持'
        const reasonRaw = typeof eObj.reason === 'string' ? cleanText(eObj.reason, 80) : ''
        const row = { site, action, label, supported }
        if (reasonRaw) row.reason = reasonRaw
        else if (!supported) row.reason = '未开放或平台暂不支持这个动作'
        let latest = null
        for (const val of Object.values(items)) {
          if (!isObj(val) || val.state === 'sending') continue
          if (val.site !== site || val.action !== action) continue
          const lat = Number(val.at) || 0
          if (!latest || lat >= latest.at) latest = { at: lat, kind: val.kind, code: val.code }
        }
        if (latest) row.lastFailure = latest
        rows.push(row)
      }
    }
    return rows
  }

  return {
    classify,
    templates,
    pickTemplate,
    render,
    handleFailure,
    list,
    capabilityReport,
  }
}
