/**
 * 动作网关（归属：gateway，W4；A09/C06–C18 的唯一对外写入口）。
 *
 * 铁律：
 * 1) 默认关：core.write 或对应分项开关（comment/follow/like/favorite/coin/danmaku/
 *    replyComment/...）不为 true → 直接拒绝，不调用任何平台。
 * 2) 需审批：互动类写操作（B 站/抖音关注、取关、点赞、收藏、评论、回复、投币、弹幕）
 *    没有状态为 approved 的审批单不执行；share 需要 sharecenter 的主人确认单
 *    （db.shares.items[approvalId] 已确认且目标在确认范围内）；dmReply/dmSendVideo
 *    由 dmAutoReply/dmAutoSendVideo 开关授权，但开关只放行「入站私信」：intent.origin 必须是
 *    同一站点的私信会话、目标就是那条私信的对方、且入站消息在 10 分钟内；目标不是原会话或
 *    没有入站来源的一律转待审工单由主人逐条批准（过期直接拒绝）。主人已批准的工单走
 *    approvalId 路径执行。群友只能 create 申请，不能 approve。
 * 3) 执行前重新读取目标：网关调 executor.probe(target)（或 writer.probe(action,target)），
 *    返回 supported:false / 抛错 → blocked，executor 不调用。
 * 4) 需平台回执才算成功：执行器返回 {ok:true, receipt:{id}} 且 id 非空 → done；
 *    平台称成功但缺回执 → unknown；执行中抛错/超时 → unknown（若无法证明未发出）。
 *    PlatformError sent===false 或 error.definitelyNotSent===true 才记 failed。
 * 5) unknown 不自动重试；同一 idempotencyKey 再次调用只返回原结果，不再触发执行器。
 *    互动类写操作全程无重试；执行器崩溃残留的 running 单再次调用时记 unknown。
 * 6) 所有拒绝/阻塞/完成/不明都写脱敏审计（不含内容原文、凭据）；非执行路径发 gateway.denied。
 *
 * 依赖：{config, store, jobs, audit, bus, clock, writers}；writers={bili,douyin} 懒调用
 * executors()（构造期不调用，W11/W12 未合并时 executors() 抛 NOT_IMPLEMENTED 视为无执行器）。
 * 扩展方法：
 *   registerExecutor(action, executor[, {replace}])：注册/覆盖执行器。action 可为 'share'、
 *     'bili:like'、'douyin:like'，或 executor 带 site/platform。重复注册默认抛 CONFLICT，
 *     传 {replace:true} 才覆盖。site 专属优先，其次通用 '*:action'，最后回退到 writers。
 *   registerApprovalVerifier(action, fn)：替换某动作的审批校验（fn(intent, ctx) →
 *     {ok:true} | {ok:false, status?, code?, message?}）；share 默认查 sharecenter 确认单。
 *
 * 参考上游：vendor/bilibili-browse-64e30a7/src/index.ts 的确认/拒绝交互与回执核对思路
 * （CC BY-NC-SA 4.0，提交 64e30a7）；本文件按 docs/architecture.md §9 重写，不含上游代码原文。
 */
import { FishError, ERROR_CODES, PlatformError, messageOf, notImplemented } from '../core/errors.mjs'
import { newId, stableKey } from '../core/ids.mjs'
import { isSensitiveKey } from '../notify/redact.mjs'
import { EXEC_PAYLOAD_FIELDS, EXEC_TARGET_FIELDS, coinOf } from '../jobs/index.mjs'
import { videoRefOf, normalizeUid } from '../adapters/bili-write/common.mjs'
import { parseUserTarget, parseVideoTarget } from '../adapters/douyin-write.mjs'
import { switchKey } from '../config/derive.mjs'

/** 网关支持的动作（顺序稳定，供 capabilities/probe 遍历）。 */
export const ACTIONS = Object.freeze([
  'like',
  'favorite',
  'follow',
  'unfollow',
  'comment',
  'replyComment',
  'coin',
  'danmaku',
  'share',
  'dmReply',
  'dmSendVideo',
])

/** 动作 → 分项开关（全部还受总闸 config.write 约束）。 */
export const ACTION_SWITCH = Object.freeze({
  like: 'like',
  favorite: 'favorite',
  follow: 'follow',
  unfollow: 'unfollow',
  comment: 'comment',
  replyComment: 'replyComment',
  coin: 'coin',
  danmaku: 'danmaku',
  share: 'autoShare',
  dmReply: 'dmAutoReply',
  dmSendVideo: 'dmAutoSendVideo',
})

/** 需要 jobs 审批单（approved）的动作。 */
const JOB_ACTIONS = new Set(['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku'])
/**
 * v1.1 自主互动白名单：大肥鱼自己刷视频时可不经逐条审批执行的动作（主人在设置里打开 autoAct 即授权）。
 * 2026-12-23 主人要求投币也只看开关；2026-12-25 起回复别人回她 / @ 她的评论也在其中；弹幕、取关仍不在。
 */
export const AUTONOMY_ACTIONS = Object.freeze(new Set(['like', 'favorite', 'comment', 'replyComment', 'follow', 'coin']))

/**
 * 自主互动放行判定：必须同时满足
 *   intent.autonomy===true、origin.kind==='autonomy'、actor.role==='self' 且 actor.autonomy===true、
 *   动作在白名单、config.autoAct===true、没有带 approvalId（带了就按审批单走）。
 * 群友/主人工具构造的 intent 不会带这些字段（tools/responder 不透传 autonomy），所以不会被误放行。
 */
export function isAutonomyIntent(intent, action, config) {
  if (!isPlainObject(intent) || intent.autonomy !== true) return false
  if (!AUTONOMY_ACTIONS.has(action)) return false
  const o = intent.origin
  // 主人私信发来的视频看完喜欢就点赞（2026-12-24 主人：不要额外开关）：只看总闸和点赞开关，不看 autoAct
  const ownerDmLike = action === 'like' && isPlainObject(o) && o.via === 'ownerDm'
  if (!config || (config.autoAct !== true && !ownerDmLike)) return false
  if (typeof intent.approvalId === 'string' && intent.approvalId.trim()) return false
  const a = intent.actor
  return isPlainObject(o) && o.kind === 'autonomy' && isPlainObject(a) && a.role === 'self' && a.autonomy === true
}
/** 开关即授权的动作（无需逐条审批，但仍需 config.write + 分项开关）。 */
const SWITCH_ACTIONS = new Set(['dmReply', 'dmSendVideo'])
/** 开关即授权的入站私信时效：只有 10 分钟内的入站私信才允许自动回复。 */
const INBOUND_MAX_AGE_MS = 10 * 60 * 1000

/**
 * 开关即授权的私信来源判定：必须是同一站点的私信会话、目标就是那条入站私信的对方，
 * 且入站消息未超过 10 分钟。返回 { ok:true } 才可走开关自动放行；
 * { ok:false, code:'EXPIRED' } 为过期被拒；{ ok:false, code:'NEED_APPROVAL' } 转工单逐条主人审批。
 */
export function checkDmInbound(intent, at) {
  const origin = isPlainObject(intent?.origin) ? intent.origin : null
  const target = isPlainObject(intent?.target) ? intent.target : null
  const need = (message) => ({ ok: false, code: 'NEED_APPROVAL', message })
  if (!origin || origin.kind !== 'dm') return need('没有入站私信来源，需要主人逐条批准。')
  if (target?.kind !== undefined && target?.kind !== null && String(target.kind).trim().toLowerCase() !== 'dm') return need('这次回复目标不是私信会话，需要主人逐条批准。')
  const originSite = typeof origin.platform === 'string' ? origin.platform.trim().toLowerCase() : ''
  const targetSite = siteOf(target)
  if (!originSite || originSite !== targetSite) return need('入站私信和回复目标不在同一站点，需要主人逐条批准。')
  const originChat = origin.chatId === undefined || origin.chatId === null ? '' : String(origin.chatId).trim()
  const sender = origin.senderId === undefined || origin.senderId === null ? '' : String(origin.senderId).trim()
  const targetChat = target?.chatId === undefined || target?.chatId === null ? '' : String(target.chatId).trim()
  if (!originChat || !sender) return need('入站私信来源不完整，需要主人逐条批准。')
  // 平台私信是一对一会话：会话对方（chatId）必须就是发信的人（senderId），防串到别人的会话。
  if (sender !== originChat) return need('入站私信的发送者和会话对方对不上，需要主人逐条批准。')
  if (!targetChat || targetChat !== originChat) return need('这次回复的对象不是那条入站私信的对方，需要主人逐条批准。')
  // 当前时间、原始发送时间（inbound 适配取不到时会回退到「现在」并标 atKnown:false）任一不可确认，都不走开关自动放行。
  const nowAt = Number(at)
  if (!Number.isFinite(nowAt) || nowAt <= 0) return need('没法确认当前时间，需要主人逐条批准。')
  if (origin.atKnown === false) return need('这条入站私信没有可确认的发送时间，需要主人逐条批准。')
  const sentAt = Number(origin.at)
  if (!Number.isFinite(sentAt) || sentAt <= 0 || sentAt > nowAt) return need('没法确认这条入站私信的时间，需要主人逐条批准。')
  if (nowAt - sentAt > INBOUND_MAX_AGE_MS) return { ok: false, code: 'EXPIRED', message: '这条入站私信已经超过 10 分钟了，不能自动回复；需要的话请主人逐条批准。' }
  return { ok: true }
}
/** sharecenter 确认单已确认的状态（与 W10 sharecenter.CONFIRMED 对齐）。 */
const SHARE_CONFIRMED_STATES = new Set(['approved', 'partial', 'failed', 'unknown', 'delivered'])
const SHARE_REJECTED_STATES = new Set(['rejected', 'expired', 'duplicate', 'blocked', 'cancelled', 'canceled'])
const UNKNOWN_TEXT = '结果不明，请到站内核对，勿重试。'
const DEFAULT_TIMEOUT_MS = 30000
const TIMEOUT = Symbol('gateway-executor-timeout')

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return -1
  }
}

function stableStringify(value) {
  if (Array.isArray(value)) return '[' + value.map(stableStringify).join(',') + ']'
  if (isPlainObject(value)) {
    return '{' + Object.keys(value).sort().filter((k) => value[k] !== undefined).map((k) => JSON.stringify(k) + ':' + stableStringify(value[k])).join(',') + '}'
  }
  return JSON.stringify(value === undefined ? null : value)
}

function sameData(a, b) {
  return stableStringify(a === undefined ? null : a) === stableStringify(b === undefined ? null : b)
}

/** 执行器入参白名单投影并冻结（N5）：白名单外字段不进执行器，执行器也改不了入参。 */
function freezeExecFields(value, fields) {
  if (!isPlainObject(value)) return value
  const out = {}
  for (const field of fields) if (value[field] !== undefined) out[field] = clone(value[field])
  return Object.freeze(out)
}

/** 正文别名（F7）：空串/纯空白视同缺省，按 text → message → content 取第一个有内容的。 */
function bodyOf(payload) {
  const p = isPlainObject(payload) ? payload : {}
  for (const key of ['text', 'message', 'content']) {
    const value = p[key]
    if (typeof value === 'string' && value.trim()) return value
  }
  return ''
}

/** 同名 query 参数重复（F2）：「取第一个」的解析结果会随顺序漂移，分不清到底要哪个，一律拒绝。 */
function hasDuplicateParam(raw) {
  if (typeof raw !== 'string') return false
  const at = raw.indexOf('?')
  if (at < 0) return false
  const query = raw.slice(at + 1).split('#')[0]
  const seen = new Set()
  for (const pair of query.split('&')) {
    if (!pair) continue
    const eq = pair.indexOf('=')
    let name = eq < 0 ? pair : pair.slice(0, eq)
    try {
      name = decodeURIComponent(name)
    } catch {
      // 解码失败按原文名判重
    }
    const key = name.trim().toLowerCase()
    if (!key) continue
    if (seen.has(key)) return true
    seen.add(key)
  }
  return false
}

/** URL 片段（F1）：片段不发到服务端，却可能是本站的定位路由（#/BV...），审批两侧必须一致。 */
function fragmentOf(raw) {
  if (typeof raw !== 'string') return ''
  const at = raw.indexOf('#')
  return at < 0 ? '' : raw.slice(at + 1).trim()
}

function scalarText(value, max = 120) {
  if (value === undefined || value === null) return ''
  return String(value).replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

/**
 * 定位字段（F1/F2）：用执行器同一套解析函数（videoRefOf/parseVideoTarget/parseUserTarget）从两边
 * target 各解析一次，比解析结果而不是比文本；片段单独比，防止只改 #/ 后面的视频号绕过。
 */
function locatorOf(site, target) {
  const t = isPlainObject(target) ? target : {}
  const out = { site, kind: scalarText(t.kind, 20).toLowerCase(), fragment: fragmentOf(t.url) }
  if (site === 'bili' || site === 'bilibili') {
    const ref = videoRefOf(t)
    out.bvid = ref.bvid || ''
    out.aid = ref.aid || ''
    out.uid = normalizeUid(t.uid ?? t.mid ?? t.userId ?? t.targetUid ?? t.id)
    if (!out.uid && typeof t.url === 'string') {
      const m = /space\.bilibili\.com\/(\d+)/.exec(t.url)
      if (m) out.uid = m[1]
    }
    out.cid = scalarText(t.cid, 40)
  } else if (site === 'douyin') {
    const video = parseVideoTarget(t)
    const user = parseUserTarget(t)
    out.awemeId = video.ok ? video.awemeId : ''
    out.secUid = user.ok ? user.secUid : ''
    out.cid = scalarText(t.cid, 40)
    out.commentId = scalarText(t.commentId, 40)
  }
  out.chatId = scalarText(t.chatId)
  out.talkerId = scalarText(t.talkerId)
  out.userId = scalarText(t.userId)
  out.botId = scalarText(t.botId)
  return out
}

/** 审批单是旧版本留下的（没有 schemaVersion）：为安全起见拒绝执行（F8），不回退到掩码内容。 */
const LEGACY_JOB_TEXT = '这单是旧版本留下的，为了安全没有执行，需要的话重新建一单。'

/** 单子内容本身坏了（不是这次调用能改的）：落 failed 收口，别永远挂在 approved 上（F5）。 */
const TICKET_INVALID_TEXT = '这单没有执行，也不会再重试；需要的话重新让我建一单。'

function text(value, max = 200) {
  if (typeof value !== 'string') return ''
  return value.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

function safeCode(value, fallback = 'FAILED') {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,39}$/.test(value) ? value : fallback
}

const FORBIDDEN_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function siteOf(target) {
  if (!isPlainObject(target)) return ''
  const raw = target.site ?? target.platform
  return typeof raw === 'string' ? raw.trim().toLowerCase().slice(0, 32) : ''
}

function briefActor(actor) {
  if (!isPlainObject(actor)) return undefined
  const out = {}
  for (const key of ['platform', 'userId', 'role', 'owner', 'authority', 'groupId']) {
    const value = actor[key]
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      out[key] = typeof value === 'string' ? value.slice(0, 120) : value
    }
  }
  return out
}

function briefTarget(target) {
  if (!isPlainObject(target)) return undefined
  const out = {}
  for (const key of ['site', 'platform', 'kind', 'id', 'bvid', 'aid', 'url', 'videoId', 'groupId', 'chatId', 'userId', 'mid', 'rpid', 'rootRpid', 'messageId', 'scopeKey']) {
    const value = target[key]
    if (typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value))) out[key] = String(value).slice(0, 160)
  }
  return out
}

/** share 目标键：与 sharecenter 的目标归一化字段一致（platform/kind/botId/selfId/chatId）。 */
export function shareTargetKey(target) {
  const t = isPlainObject(target) ? target : {}
  return stableKey('share-target', t.platform ?? '', t.kind ?? '', t.botId ?? '', t.selfId ?? '', String(t.chatId ?? '')).slice(0, 24)
}

function readReceiptId(receipt) {
  if (!isPlainObject(receipt)) return ''
  const raw = receipt.id ?? receipt.messageId ?? receipt.message_id ?? receipt.rpid
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) return String(raw)
  if (typeof raw !== 'string') return ''
  const id = raw.trim()
  if (!id || id.length > 200) return ''
  if (/^(?:null|undefined|none|false|ok|unknown|simulat|queu|skip|cancel|cancl|error|fail)/i.test(id)) return ''
  return id
}

function normalizeExecutor(value) {
  if (!value) return null
  if (typeof value === 'function') return { execute: value }
  if (typeof value === 'object' && typeof value.execute === 'function') return value
  return null
}

function readWriterExecutors(writer) {
  if (!writer || typeof writer.executors !== 'function') return {}
  try {
    const map = writer.executors()
    return isPlainObject(map) ? map : {}
  } catch {
    // NOT_IMPLEMENTED（未合并的桩）或适配器初始化失败都按「没有执行器」处理，失败关闭。
    return {}
  }
}

/**
 * @param {{ config?: any, store?: any, jobs?: any, audit?: any, bus?: any, clock?: any, writers?: any, timeoutMs?: number, fallback?: any }} [deps]
 *   可选 fallback：{ handleFailure({intent,outcome}) → {degraded,state,...} }（W13 降级模块）。
 *   execute() 的终态为 failed / unknown / blocked / not_configured 时异步问一次是否降级；由 fallback.classify
 *   决定是否真的降级（本地拒绝原因如 WRITE_DISABLED/NEED_APPROVAL 不会降级）。降级异常被吞掉，不改变写结果；
 *   真的降级时结果多一个 fallback 字段。fallback 绝不回调本网关执行任何动作。
 */
export function createGateway(deps = {}) {
  const config = deps.config || {}
  const store = deps.store
  const jobs = deps.jobs
  const audit = deps.audit
  const bus = deps.bus
  const clock = deps.clock
  const writers = deps.writers && typeof deps.writers === 'object' ? deps.writers : {}
  const timeoutMsOverride = Number(deps.timeoutMs ?? deps.executorTimeoutMs)
  const timeoutMs = Number.isFinite(timeoutMsOverride) && timeoutMsOverride > 0 ? timeoutMsOverride : DEFAULT_TIMEOUT_MS

  /** key `${site|'*'}:${action}` → executor */
  const registered = new Map()
  /** action → 审批校验函数 */
  const verifiers = new Map()
  /** idempotencyKey → 进行中的 execute Promise */
  const inflight = new Map()
  /** 本进程正在执行执行器的工单 id → 持有执行权的调用计数（用于区分「并发占用」与「上次进程中断残留的 running」） */
  const activeJobs = new Map()
  function acquireActive(id) {
    activeJobs.set(id, (activeJobs.get(id) || 0) + 1)
  }
  function releaseActive(id) {
    const n = activeJobs.get(id) || 0
    if (n <= 1) activeJobs.delete(id)
    else activeJobs.set(id, n - 1)
  }

  function ready(where) {
    const ok =
      store &&
      typeof store.snapshot === 'function' &&
      jobs &&
      typeof jobs.findByIdempotency === 'function' &&
      typeof jobs.get === 'function' &&
      typeof jobs.transition === 'function' &&
      clock &&
      typeof clock.now === 'function'
    if (!ok) throw notImplemented(where)
  }

  const now = () => {
    const t = Number(clock?.now?.())
    return Number.isFinite(t) ? t : 0
  }

  function emit(event, payload) {
    try {
      if (bus && typeof bus.emit === 'function') bus.emit(event, payload)
    } catch {
      // 总线异常不影响网关
    }
  }

  async function record(entry) {
    try {
      if (audit && typeof audit.record === 'function') await audit.record({ at: now(), ...entry })
    } catch {
      // 审计失败不改变业务结果
    }
  }

  /**
   * 降级钩子（用户决定 2026-12-19）：终态不是成功才询问；classify 由 fallback 模块负责。
   * 降级本身出错只吞掉，绝不覆盖写操作的终态。同一幂等键的重复调用由 fallback 自己幂等。
   */
  async function attachFallback(intent, result) {
    if (!isPlainObject(result)) return result
    if (!['failed', 'unknown', 'blocked', 'not_configured'].includes(result.status)) return result
    // 自主互动没有聊天会话可回话，失败由 autoact 自己记账，不走降级发言。
    if (isPlainObject(intent) && intent.autonomy === true) return result
    // 抖音群回复没有第二条发送通道，失败或不确定时不要向群或主人转发原文。
    if (intent?.origin?.platform === 'douyin' && intent.origin.kind === 'group') return result
    const fb = deps.fallback
    if (!fb || typeof fb.handleFailure !== 'function') return result
    try {
      const out = await fb.handleFailure({ intent, outcome: clone(result) })
      if (out && out.degraded === true) return { ...result, fallback: clone(out) }
    } catch {
      // 降级只是善后说明，失败不能把写操作的结果变成异常
    }
    return result
  }

  /**
   * 审批对象比对用（B3）：URL 比「去掉敏感参数后的完整 URL」——含 query（参数排序后比较），
   * 只丢掉 sign / w_rid / token 这类凭据参数，bvid / p / aid 这些执行定位参数必须一致。
   * 落盘展示面是掩码、exec 只留去敏感参数的 URL，所以两边都先按这个口径归一。
   */
  function targetForCompare(target) {
    if (!isPlainObject(target)) return target
    const out = { ...target }
    if (typeof out.url === 'string') out.url = urlForCompare(out.url)
    return out
  }

  /** 归一化到「去敏感参数 + 参数排序」的 URL 文本；不解析域名，失败就按原文比。 */
  function urlForCompare(raw) {
    const noFrag = raw.split('#')[0]
    const at = noFrag.indexOf('?')
    if (at < 0) return noFrag
    const base = noFrag.slice(0, at)
    const pairs = noFrag
      .slice(at + 1)
      .split('&')
      .filter(Boolean)
      .filter((pair) => {
        const eq = pair.indexOf('=')
        let name = eq < 0 ? pair : pair.slice(0, eq)
        try { name = decodeURIComponent(name) } catch { /* 解码失败按原文名判 */ }
        return !isSensitiveKey(name) && !/^(?:w_rid|wts)$/i.test(name)
      })
      .sort()
    return pairs.length ? `${base}?${pairs.join('&')}` : base
  }

  /**
   * 原文完整性校验（B4）：只判结构，不扫正文——用户本来就可能把 *** 写进评论/弹幕，
   * 只要 exec 原件还在，正文就是执行视图里的原文，*** 合法。
   * jobs.getForExecution 会在执行视图里给 originalMissing / unfaithful 标记。
   * N4：unfaithful（链接里有需要打码的内容，执行 URL 无法忠实还原）用独立码与提示，不混成「原文找不到」。
   * @returns {{code: string, message: string}|null} null＝可以执行
   */
  function maskedExecutionProblem(job) {
    if (!isPlainObject(job)) return null
    if (job.unfaithful === true) {
      return { code: 'UNFAITHFUL_TARGET', message: '这单的链接里有需要打码的内容，为了安全没有执行。需要的话换个不带敏感信息的链接，重新让我建一单。' }
    }
    if (job.originalMissing !== true) return null
    return { code: 'ORIGINAL_MISSING', message: '这单的原文找不到了，为了不把打码内容发出去，我没有执行。需要的话重新让我建一单。' }
  }

  /**
   * exec 原文没了或链接无法忠实还原：执行器一次都不会被调用，结论是「确定没发出去」。
   * 落 failed + reason.code=problem.code，并标记 fallbackOwnerOnly，让降级只私聊主人、不在原会话发言。
   */
  async function refuseMissingOriginal(intent, requestId, action, job, problem) {
    const reason = { code: problem.code, message: problem.message }
    try {
      // approved → failed 不是合法直迁（approved 只能去 running/expired），先按正常路径进 running 再失败。
      if (job.state === 'approved') await jobs.transition(job.id, 'running', { requestId })
      await jobs.transition(job.id, 'failed', { requestId, finishedAt: now(), reason })
    } catch {
      // 已被别的路径收口就按现状答复
    }
    await record({ event: 'gateway.refused', requestId, jobId: job.id, action, code: problem.code, target: briefTarget(intent.target), actor: briefActor(intent.actor) })
    return { status: 'failed', requestId, action, jobId: job.id, reason, fallbackKind: 'failed', fallbackOwnerOnly: true }
  }

  /**
   * 执行前就确定失败（B5）：审批单落终态 failed，不再永远挂在 approved 上。
   * 选 failed 而非 blocked+canRetry：目标/参数本身非法，同一单重试必然再失败，只能重新建单改目标；
   * 同时用 fallbackKind=ownerOnly 让降级只私聊主人一条说明，不在原会话发言。
   */
  async function failTicket(intent, requestId, action, job, reason) {
    try {
      // approved → failed 不是合法直迁，先按正常路径进 running 再失败。
      if (job.state === 'approved') await jobs.transition(job.id, 'running', { requestId })
      await jobs.transition(job.id, 'failed', { requestId, finishedAt: now(), reason })
    } catch {
      // 已被别的路径收口就按现状答复
    }
    await record({ event: 'gateway.failed', requestId, jobId: job.id, action, code: reason.code, target: briefTarget(intent.target), actor: briefActor(intent.actor) })
    return { status: 'failed', requestId, action, jobId: job.id, reason, fallbackKind: 'failed', fallbackOwnerOnly: true }
  }

  /**
   * 本次调用显式带了 approvalId 时，先把那张审批单取出来（只认 approved、同动作、同申请人、未过期）。
   * 执行内容一律以审批时冻结的原文为准（F4），调用方这次传的 payload/target 只参与后面的比对。
   */
  async function sealedApproval(intent, action) {
    const aid = typeof intent.approvalId === 'string' ? intent.approvalId.trim() : ''
    if (!aid || action === 'share') return null
    const job = await rawJobById(aid)
    if (!isPlainObject(job) || job.action !== action || job.state !== 'approved') return null
    if (Number(job.expiresAt) <= now()) return null
    const jobUid = job.actor && (job.actor.userId ?? job.actor.id)
    const intentUid = intent.actor && (intent.actor.userId ?? intent.actor.id)
    if (jobUid && intentUid && String(jobUid) !== String(intentUid)) return null
    return job
  }

  /** 执行链路只认原文视图（jobs.get 对外只给脱敏视图）；缺内部接口时 run() 已直接 NOT_CONFIGURED，绝不回退公开脱敏视图。 */
  async function rawJobById(id) {
    if (typeof id !== 'string' || !id) return null
    if (typeof jobs.getForExecution !== 'function') return null
    try {
      const job = await jobs.getForExecution(id)
      if (isPlainObject(job)) return job
    } catch {
      return null
    }
    return null
  }

  async function rawJobByKey(key) {
    if (typeof key !== 'string' || !key) return null
    if (typeof jobs.findForExecution !== 'function') return null
    try {
      const job = await jobs.findForExecution(key)
      if (isPlainObject(job)) return job
    } catch {
      return null
    }
    return null
  }

  function resolveExecutor(action, site) {
    if (site) {
      const exact = registered.get(`${site}:${action}`)
      if (exact) return { executor: exact, site, writer: null, registered: true }
    }
    const any = registered.get(`*:${action}`)
    if (any) return { executor: any, site, writer: null, registered: true }
    const writer = site && site !== 'qq' ? writers[site] : null
    if (writer) {
      const ex = normalizeExecutor(readWriterExecutors(writer)[action])
      if (ex) return { executor: ex, site, writer, registered: false }
    }
    return null
  }

  /** site 缺省：两个平台有一个开着就算开（扁平 capabilities 用）。 */
  function switchEnabled(action, site) {
    const sw = ACTION_SWITCH[action]
    if (config.write !== true || !sw) return false
    if (site) return config[switchKey(config, action, site, sw)] === true
    return ['bili', 'douyin'].some((s) => config[switchKey(config, action, s, sw)] === true)
  }

  function hasAnyExecutor(action) {
    for (const key of registered.keys()) {
      if (key.endsWith(`:${action}`)) return true
    }
    for (const site of ['bili', 'douyin']) {
      const writer = writers[site]
      if (writer && normalizeExecutor(readWriterExecutors(writer)[action])) return true
    }
    return false
  }

  /** 非执行结果统一出口：审计 gateway.blocked（未执行）并发 gateway.denied 事件。 */
  async function stop(intent, requestId, action, status, code, message, extra = {}) {
    const result = { status, requestId, action, reason: { code: safeCode(code, 'BLOCKED'), message: text(message, 200) || '这个操作现在做不了。' } }
    if (extra.jobId) result.jobId = extra.jobId
    await record({
      event: status === 'rejected' && code === 'INVALID_INPUT' ? 'gateway.denied' : 'gateway.blocked',
      requestId,
      action,
      status,
      code: result.reason.code,
      jobId: extra.jobId,
      target: briefTarget(intent?.target),
      actor: briefActor(intent?.actor),
      ...(extra.switch ? { switch: extra.switch } : {}),
    })
    emit('gateway.denied', { requestId, action, status, code: result.reason.code, at: now() })
    return result
  }

  function resultFromJob(job, actionFallback) {
    const action = job.action || actionFallback || ''
    const base = { requestId: job.requestId || job.id, action, jobId: job.id }
    const reasonOf = job.reason && typeof job.reason === 'object'
    switch (job.state) {
      case 'done': {
        if (job.receipt && typeof job.receipt.id === 'string' && job.receipt.id) return { ...base, status: 'done', receipt: clone(job.receipt) }
        return { ...base, status: 'unknown', reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
      }
      case 'unknown':
        return { ...base, status: 'unknown', reason: reasonOf && typeof job.reason.code === 'string' ? clone(job.reason) : { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
      case 'failed':
        return { ...base, status: 'failed', reason: reasonOf && typeof job.reason.code === 'string' ? clone(job.reason) : { code: 'FAILED', message: '这次没有发出去。' } }
      case 'rejected':
        return { ...base, status: 'rejected', reason: reasonOf && typeof job.reason.code === 'string' ? clone(job.reason) : { code: 'REJECTED', message: '主人没有同意这次操作。' } }
      case 'expired':
        return { ...base, status: 'rejected', reason: { code: 'EXPIRED', message: '这条申请已经过期了，请重新申请。' } }
      case 'running':
        return { ...base, status: 'pending', reason: { code: 'IN_PROGRESS', message: '正在执行中，请稍候查看结果。' } }
      case 'approved':
        return { ...base, status: 'pending', reason: { code: 'NEED_APPROVAL', message: '已经批准，等待执行。' } }
      case 'pending':
      default:
        return { ...base, status: 'pending', reason: { code: 'NEED_APPROVAL', message: '还在等主人批准哦。' } }
    }
  }

  /**
   * 开关即授权不成立（没有入站私信来源 / 目标不是原会话）时：转成待主人逐条审批的工单，
   * 不调用执行器；同一幂等键已有工单时按账本原状态返回。
   */
  async function openTicket(intent, requestId, action, key) {
    let job
    try {
      job = await jobs.create({
        actor: intent.actor,
        origin: intent.origin ?? {},
        action,
        target: intent.target,
        ...(intent.payload !== undefined ? { payload: intent.payload } : {}),
        ...(intent.accountRef !== undefined ? { accountRef: intent.accountRef } : {}),
        idempotencyKey: key,
      })
    } catch (error) {
      return await stop(intent, requestId, action, 'failed', safeCode(error?.code, 'INTERNAL'), '这次没能转成审批单，稍后再试试吧。')
    }
    if (job.state === 'pending') {
      await record({
        event: 'gateway.ticket',
        requestId,
        jobId: job.id,
        action,
        code: 'NEED_APPROVAL',
        target: briefTarget(intent.target),
        actor: briefActor(intent.actor),
      })
      return { status: 'pending', requestId, action, jobId: job.id, reason: { code: 'NEED_APPROVAL', message: '这条私信回复需要主人逐条批准，已经转成申请单。' } }
    }
    return resultFromJob(job, action)
  }

  function validateActionPayload(action, payload) {
    if (payload !== undefined && !isPlainObject(payload)) return '请求内容格式不对。'
    if (payload !== undefined && (byteLength(payload) < 0 || byteLength(payload) > 16384)) return '请求内容太长了。'
    const p = payload || {}
    const needText = (raw, max, label, allowNewline = true) => {
      if (typeof raw !== 'string' || !raw.trim()) return `缺少${label}。`
      if (raw.length > max) return `${label}太长了，最多 ${max} 个字。`
      if (allowNewline ? FORBIDDEN_CTRL.test(raw) : /[\u0000-\u001f\u007f]/.test(raw)) return `${label}里有不能用的字符。`
      return ''
    }
    // 正文别名全动作统一（B7/F7）：空串视同缺省，按 text → message → content 取第一个有内容的，执行器只认归一的 text。
    const body = bodyOf(p)
    if (action === 'comment' || action === 'replyComment') {
      const err = needText(body, 1000, '评论内容')
      if (err) return err
      if (action === 'replyComment') {
        const root = p.rootRpid ?? p.root ?? p.parentRpid
        if ((typeof root !== 'string' && typeof root !== 'number') || !String(root).trim() || String(root).length > 40) return '缺少要回复的评论。'
      }
    } else if (action === 'dmReply') {
      return needText(body, 2000, '回复内容')
    } else if (action === 'dmSendVideo') {
      const text = body ?? ''
      if (text && typeof text === 'string') {
        if (text.length > 4000 || FORBIDDEN_CTRL.test(text)) return '回复内容太长了或含有不能用的字符。'
      }
      if (!String(text).trim() && !String(p.url ?? '').trim() && !String(p.title ?? '').trim()) return '缺少要发送的视频或文字。'
    } else if (action === 'danmaku') {
      return needText(body, 100, '弹幕内容', false)
    } else if (action === 'coin') {
      // N2：执行期只认创建时冻结的 coins（count 已归一并入 coins）；缺省/非法都不再回退到运行期 config.coins。
      const n = coinOf(p)
      if (n !== 1 && n !== 2) return '投币数量只能为 1 或 2 枚。'
    } else if (action === 'share') {
      if (typeof body !== 'string' || !body.trim()) {
        if (!p.element) return '缺少要分享的内容。'
      } else if (body.length > 4000 || FORBIDDEN_CTRL.test(body)) return '分享内容太长了或含有不能用的字符。'
    }
    return ''
  }

  async function resolveShareConfirm(intent, requestId, action) {
    const approvalId = typeof intent.approvalId === 'string' ? intent.approvalId.trim() : ''
    const confirmToken = typeof intent.confirmToken === 'string' ? intent.confirmToken.trim() : ''
    const id = approvalId || confirmToken
    if (!id) return { ok: false, status: 'pending', code: 'NEED_APPROVAL', message: '这条分享还没经过主人确认哦。' }
    if (approvalId && confirmToken && approvalId !== confirmToken) return { ok: false, status: 'blocked', code: 'CONFIRM_MISMATCH', message: '确认单对不上，这次不能发送。' }
    let db
    try {
      db = store.snapshot()
    } catch {
      db = null
    }
    const items = db && isPlainObject(db.shares) && isPlainObject(db.shares.items) ? db.shares.items : null
    const item = items ? items[id] : null
    if (!item || typeof item !== 'object') return { ok: false, status: 'pending', code: 'NEED_APPROVAL', message: '这条分享还没经过主人确认哦。' }
    if (SHARE_REJECTED_STATES.has(item.state)) return { ok: false, status: 'rejected', code: 'REJECTED', message: '主人没有确认这条分享。' }
    if (item.confirmed !== true || !SHARE_CONFIRMED_STATES.has(item.state)) {
      return { ok: false, status: 'pending', code: 'NEED_APPROVAL', message: '这条分享还在等主人确认哦。' }
    }
    if (!Array.isArray(item.targets) || !item.targets.some((t) => shareTargetKey(t) === shareTargetKey(intent.target))) {
      return { ok: false, status: 'blocked', code: 'TARGET_MISMATCH', message: '这次要发送的目标不在主人确认的范围内。' }
    }
    const ownerId = item.ownerId !== undefined && item.ownerId !== null ? String(item.ownerId) : ''
    const actorId = intent.actor && (intent.actor.userId ?? intent.actor.id)
    if (ownerId && String(actorId ?? '') !== ownerId) return { ok: false, status: 'blocked', code: 'FORBIDDEN', message: '分享只有主人确认过才能投递。' }
    if (item.publishable === false) return { ok: false, status: 'blocked', code: 'BLOCKED', message: '这条分享现在不能发送。' }
    return { ok: true, confirmId: id }
  }

  async function invokeExecutor(executor, execIntent) {
    let timer = null
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(TIMEOUT), timeoutMs)
      if (timer && typeof timer.unref === 'function') timer.unref()
    })
    let call
    try {
      call = Promise.resolve().then(() => executor.execute(execIntent))
    } catch (error) {
      if (timer) clearTimeout(timer)
      return { phase: 'threw', error }
    }
    call.catch(() => {})
    try {
      const raw = await Promise.race([call, timeout])
      if (raw === TIMEOUT) return { phase: 'timeout' }
      return { phase: 'returned', value: raw }
    } catch (error) {
      return { phase: 'threw', error }
    } finally {
      if (timer) clearTimeout(timer)
    }
  }

  function classifyOutcome(outcome) {
    if (outcome.phase === 'timeout') return { state: 'unknown', reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
    if (outcome.phase === 'threw') {
      const error = outcome.error
      const definitelyNotSent = error && (error.definitelyNotSent === true || (error instanceof PlatformError && error.sent === false) || (typeof error === 'object' && error.sent === false))
      if (definitelyNotSent) {
        // errors.mjs 的 PlatformError 把 kind（如 rate_limit）放在 .kind、.code 统一为 BLOCKED；这里取更具体的一个。
        const rawCode = error.code && error.code !== 'BLOCKED' ? error.code : typeof error.kind === 'string' ? error.kind.toUpperCase() : ''
        return { state: 'failed', reason: { code: safeCode(rawCode, 'FAILED'), message: text(messageOf(error, '这次没有发出去，可以稍后再试。'), 200) || '这次没有发出去。' } }
      }
      return { state: 'unknown', reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
    }
    const res = outcome.value
    if (isPlainObject(res) && res.ok === true) {
      const id = readReceiptId(res.receipt)
      if (id) {
        const receipt = { id }
        const rt = Number(res.receipt && res.receipt.at)
        receipt.at = Number.isFinite(rt) && rt > 0 ? rt : now()
        const url = res.receipt && typeof res.receipt.url === 'string' && /^https?:\/\//i.test(res.receipt.url) ? res.receipt.url.slice(0, 500) : ''
        if (url) receipt.url = url
        return { state: 'done', receipt }
      }
      return { state: 'unknown', reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
    }
    if (isPlainObject(res) && res.ok === false && res.definitelyNotSent === true) {
      return { state: 'failed', reason: { code: safeCode(res.code, 'FAILED'), message: text(res.message, 200) || '这次没有发出去。' } }
    }
    return { state: 'unknown', reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
  }

  async function run(intent, ctx) {
    const { requestId, action, key, site } = ctx
    const at = now()
    // N6：审批执行通道缺内部原文接口时不再回退 jobs.get/findByIdempotency（脱敏视图），直接拒执行。
    if (typeof jobs.getForExecution !== 'function' || typeof jobs.findForExecution !== 'function') {
      return await stop(intent, requestId, action, 'not_configured', 'NOT_CONFIGURED', '审批执行通道还没接好，暂时做不了。')
    }

    // ── 第 1 步（续）：动作语义校验先于任何状态读写；带显式审批单时校验审批时冻结的原文（F4）──
    const sealed = await sealedApproval(intent, action)
    if (sealed && sealed.legacy === true) return await failTicket(intent, requestId, action, sealed, { code: 'LEGACY_JOB', message: LEGACY_JOB_TEXT })
    const payloadError = validateActionPayload(action, sealed ? sealed.payload : intent.payload)
    if (payloadError) {
      // 单子内容本身坏了（含 coin 创建时冻结的枚数非法）：落 failed 收口，别永远挂在 approved 上（F5/N2）。
      if (sealed) return await failTicket(intent, requestId, action, sealed, { code: 'INVALID_INPUT', message: `${payloadError}${TICKET_INVALID_TEXT}` })
      return await stop(intent, requestId, action, 'rejected', 'INVALID_INPUT', payloadError)
    }

    // ── 第 2 步：幂等（先按 idempotencyKey 查已存在结果）──
    const foundKey = await rawJobByKey(key)
    const keyJob = isPlainObject(foundKey) ? foundKey : null
    if (keyJob) {
      if (keyJob.action !== action) return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '这张审批单和这次要做的动作不一致。', { jobId: keyJob.id })
      if (keyJob.state === 'running') {
        // 同进程并发由 inflight 串行；走到这里说明是上次进程中断残留的 running 单，记 unknown 不重试。
        if (activeJobs.has(keyJob.id)) {
          return { status: 'pending', requestId, action, jobId: keyJob.id, reason: { code: 'IN_PROGRESS', message: '这条申请正在处理中，请稍候查看结果。' } }
        }
        let marked = null
        try {
          marked = await jobs.transition(keyJob.id, 'unknown', { reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT }, requestId, finishedAt: now() })
        } catch {
          const again = await jobs.get(keyJob.id)
          if (again && again.state !== 'running') return resultFromJob(again, action)
        }
        const out = marked ? resultFromJob(marked, action) : { status: 'unknown', requestId, action, jobId: keyJob.id, reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
        await record({ event: 'gateway.unknown', requestId, jobId: keyJob.id, action, code: 'UNKNOWN_SENT', target: briefTarget(intent.target), actor: briefActor(intent.actor) })
        return out
      }
      if (keyJob.state !== 'approved' && keyJob.state !== 'pending') return resultFromJob(keyJob, action)
    }

    // ── 找候选审批单 ──
    let approvalJob = null
    if (action !== 'share') {
      const aid = typeof intent.approvalId === 'string' && intent.approvalId.trim() ? intent.approvalId.trim().slice(0, 120) : ''
      let candidate = null
      if (aid) {
        const byId = await rawJobById(aid)
        if (byId) candidate = byId
        else if (keyJob && keyJob.id === aid) candidate = keyJob
        else return await stop(intent, requestId, action, 'pending', 'NEED_APPROVAL', '没有找到这条审批单，请重新向主人申请。')
      } else if (keyJob) {
        candidate = keyJob
      }
      if (candidate) {
        if (candidate.action !== action) {
          return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '审批单和这次要做的动作不一致。', { jobId: candidate.id })
        }
        if (candidate.state === 'running') {
          // 本进程正在执行（并发占用）→ 告知处理中，不重复执行；否则是上次中断残留 → 记 unknown。
          if (activeJobs.has(candidate.id)) {
            return { status: 'pending', requestId, action, jobId: candidate.id, reason: { code: 'IN_PROGRESS', message: '这条申请正在处理中，请稍候查看结果。' } }
          }
          let marked = null
          try {
            marked = await jobs.transition(candidate.id, 'unknown', { reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT }, requestId, finishedAt: now() })
          } catch {
            const again = await jobs.get(candidate.id)
            if (again && again.state !== 'running') return resultFromJob(again, action)
          }
          const out = marked ? resultFromJob(marked, action) : { status: 'unknown', requestId, action, jobId: candidate.id, reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
          await record({ event: 'gateway.unknown', requestId, jobId: candidate.id, action, code: 'UNKNOWN_SENT', target: briefTarget(intent.target), actor: briefActor(intent.actor) })
          return out
        }
        if (candidate.state !== 'approved' && candidate.state !== 'pending') return resultFromJob(candidate, action)
        if (candidate.state === 'pending') {
          return await stop(intent, requestId, action, 'pending', 'NEED_APPROVAL', '还在等主人批准哦。', { jobId: candidate.id })
        }
        approvalJob = candidate
      }
    }

    // ── 第 3 步：总闸 + 分项开关（必须是布尔 true）──
    if (config.write !== true) {
      return await stop(intent, requestId, action, 'blocked', 'WRITE_DISABLED', '主人还没打开对外写入的总开关，这次先不乱动啦。', { jobId: approvalJob?.id, switch: 'write' })
    }
    // 群聊只授权新鲜入站的原群文字回复，不接受私信开关、审批单或其它收件人别名。
    const group = SWITCH_ACTIONS.has(action) && ((intent.origin?.platform === 'douyin' && intent.origin.kind === 'group') || (site === 'douyin' && (intent.target.kind === 'group' || String(intent.target.chatId).trim().startsWith('group:'))))
    if (group) {
      const { origin: o, target: t, actor } = intent
      if (action !== 'dmReply' || approvalJob || intent.approvalId || site !== 'douyin' || t.platform !== 'douyin' || t.kind !== 'group'
        || !/^group:[1-9]\d{0,29}$/.test(t.chatId) || Object.keys(t).some((k) => !['platform', 'kind', 'chatId'].includes(k))
        || o?.kind !== 'group' || o.platform !== 'douyin' || o.chatId !== t.chatId || !o.senderId || !o.messageId
        || actor.platform !== 'douyin' || actor.userId !== o.senderId || actor.role !== 'stranger' || actor.owner
        || o.atKnown === false || !Number.isFinite(o.at) || o.at <= 0 || o.at > at || !Number.isFinite(at)) {
        return await stop(intent, requestId, action, 'blocked', 'INVALID_INPUT', '只能回复抖音原群的入站消息。')
      }
      if (at - o.at > INBOUND_MAX_AGE_MS) return await stop(intent, requestId, action, 'rejected', 'EXPIRED', '这条群消息已经超过 10 分钟了。')
    }
    const sw = group ? 'douyinGroupChat' : switchKey(config, action, site, ACTION_SWITCH[action])
    if (group ? config.douyin !== true || config[sw] === false : config[sw] !== true) {
      return await stop(intent, requestId, action, 'blocked', 'WRITE_DISABLED', '主人还没打开这个动作的开关，暂时不能执行。', { jobId: approvalJob?.id, switch: sw })
    }

    // ── 第 4 步：审批校验 ──
    let shareConfirm = null
    const verifier = verifiers.get(action) || verifiers.get('*')
    if (typeof verifier === 'function') {
      let v
      try {
        v = await verifier(clone(intent), { now, config })
      } catch {
        v = { ok: false, status: 'blocked', code: 'APPROVAL_CHECK_FAILED', message: '暂时没法确认这次操作有没有被允许。' }
      }
      if (!v || v.ok !== true) {
        return await stop(intent, requestId, action, v?.status || 'blocked', v?.code || 'NEED_APPROVAL', v?.message || '这次操作还没有得到主人确认。', { jobId: approvalJob?.id })
      }
    } else if (action === 'share') {
      const v = await resolveShareConfirm(intent, requestId, action)
      if (!v.ok) return await stop(intent, requestId, action, v.status, v.code, v.message)
      shareConfirm = v.confirmId
    } else if (JOB_ACTIONS.has(action)) {
      if (!approvalJob && !isAutonomyIntent(intent, action, config)) return await stop(intent, requestId, action, 'pending', 'NEED_APPROVAL', '还在等主人批准哦。')
    } else if (SWITCH_ACTIONS.has(action) && !group) {
      if (approvalJob) {
        // 显式带了 approvalId：按工单内容复核（主人已逐条批准，不再要求入站来源）
      } else if (typeof intent.approvalId === 'string' && intent.approvalId.trim()) {
        return await stop(intent, requestId, action, 'pending', 'NEED_APPROVAL', '没有找到这条审批单，请重新向主人申请。')
      } else {
        // 开关即授权只限入站私信：必须同一会话对方且 10 分钟内；其余一律转工单逐条主人审批
        const inb = checkDmInbound(intent, at)
        if (!inb.ok) {
          if (inb.code === 'EXPIRED') return await stop(intent, requestId, action, 'rejected', 'EXPIRED', inb.message)
          return await openTicket(intent, requestId, action, key)
        }
      }
    }

    if (approvalJob) {
      // F8：旧版本留下的单（没有 schemaVersion）一律拒绝执行，不回退到掩码内容。
      if (approvalJob.legacy === true) return await failTicket(intent, requestId, action, approvalJob, { code: 'LEGACY_JOB', message: LEGACY_JOB_TEXT })
      // 先做原文完整性校验：exec 原文没了/链接不忠实就直接拒绝，别让它先在下面的内容比对里报成 PAYLOAD_MISMATCH。
      const missingOriginal = maskedExecutionProblem(approvalJob)
      if (missingOriginal) return await refuseMissingOriginal(intent, requestId, action, approvalJob, missingOriginal)
      if (approvalJob.action !== action) return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '审批单和这次要做的动作不一致。', { jobId: approvalJob.id })
      // F2：同名 query 参数重复时「取第一个」会随顺序漂移，分不清目标，直接拒绝。
      if (hasDuplicateParam(approvalJob.target?.url) || hasDuplicateParam(intent.target?.url)) return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '审批单或这次的目标链接里有重复的参数，为了安全这次不执行，请重新申请。', { jobId: approvalJob.id })
      // F1 第一道：用执行器同一套解析比定位字段（含 URL 片段），防止只改 #/ 后面的视频号绕过。
      if (!sameData(locatorOf(siteOf(approvalJob.target), approvalJob.target), locatorOf(siteOf(intent.target), intent.target))) return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '审批单和这次要操作的对象不一致，请重新申请。', { jobId: approvalJob.id })
      // F1 第二道：完整目标（含原链接；忽略敏感参数与参数顺序）也必须一致。
      if (!sameData(targetForCompare(approvalJob.target), targetForCompare(intent.target))) return await stop(intent, requestId, action, 'blocked', 'TARGET_MISMATCH', '审批单和这次要操作的对象不一致，请重新申请。', { jobId: approvalJob.id })
      // N1：执行内容只认审批时冻结的那份——调用方这次传的 payload 与冻结值整份双向全等（多、少、改都拒；不再只比执行字段白名单）。
      if (!sameData(approvalJob.payload ?? null, intent.payload ?? null)) return await stop(intent, requestId, action, 'blocked', 'PAYLOAD_MISMATCH', '审批单批准的内容和这次要发送的不一样，请重新申请。', { jobId: approvalJob.id })
      const jobUid = approvalJob.actor && (approvalJob.actor.userId ?? approvalJob.actor.id)
      const intentUid = intent.actor && (intent.actor.userId ?? intent.actor.id)
      if (jobUid && intentUid && String(jobUid) !== String(intentUid)) return await stop(intent, requestId, action, 'blocked', 'ACTOR_MISMATCH', '这张审批单不是为这位申请人批准的。', { jobId: approvalJob.id })
      // N3：账号引用与审批单绑定；调用方传入不同 accountRef（含循环引用等无法等价比较的值）一律拒，执行只用冻结值。
      let refSame = true
      try {
        refSame = sameData(approvalJob.accountRef ?? null, intent.accountRef ?? null)
      } catch {
        refSame = false
      }
      if (!refSame) return await stop(intent, requestId, action, 'blocked', 'ACCOUNT_MISMATCH', '这张审批单绑定的账号和这次要用的不一样，请重新申请。', { jobId: approvalJob.id })
      // N3：来源（origin）同样绑单：执行只用冻结来源，调用方传入不同来源也拒（防止降级话术发去别的会话）。
      let originSame = true
      try {
        originSame = sameData(approvalJob.origin ?? {}, intent.origin ?? {})
      } catch {
        originSame = false
      }
      if (!originSame) return await stop(intent, requestId, action, 'blocked', 'ORIGIN_MISMATCH', '这张审批单的来源和这次的不一样，请重新申请。', { jobId: approvalJob.id })
      if (Number(approvalJob.expiresAt) <= at) {
        try {
          await jobs.transition(approvalJob.id, 'expired', {})
        } catch {
          // 已被其他路径过期/迁移也按过期答复
        }
        return await stop(intent, requestId, action, 'rejected', 'EXPIRED', '这张审批单已经过期了，请重新申请。', { jobId: approvalJob.id })
      }
      // F5/N2：没带 approvalId、只靠 idempotencyKey 命中审批单时在这里再校验一次冻结内容；坏单（含冻结枚数非法）落 failed 收口。
      const ticketError = validateActionPayload(action, approvalJob.payload)
      if (ticketError) return await failTicket(intent, requestId, action, approvalJob, { code: 'INVALID_INPUT', message: `${ticketError}${TICKET_INVALID_TEXT}` })
    }

    // 执行目标固定用审批单冻结的那份（F4/F1）：调用方这次传的 target 只参与上面的比对。
    const execTarget = approvalJob ? approvalJob.target : intent.target

    // ── 第 5 步：解析执行器 + 二次读目标 ──
    const resolved = resolveExecutor(action, site)
    if (!resolved) {
      return await stop(intent, requestId, action, 'not_configured', 'NOT_CONFIGURED', '这个动作还没接好，暂时做不了。', { jobId: approvalJob?.id })
    }

    let probeResult
    try {
      probeResult = await probeWith(resolved, action, execTarget)
    } catch {
      probeResult = { supported: false, reason: '暂时没法确认这个目标还能不能操作。' }
    }
    if (!probeResult.supported) {
      // 目标失效/参数非法不是平台不支持：执行前就确定失败，审批单直接收口成 failed（B5）
      if (probeResult.invalid === true) {
        const reason = {
          code: 'INVALID_INPUT',
          message: probeResult.reason
            ? `${probeResult.reason}这单没有执行，也不会再重试；要发的话重新给我一个正确的目标。`
            : '这个目标或参数校验没过，这单没有执行，也不会再重试；要发的话重新给我一个正确的目标。',
        }
        if (approvalJob) return await failTicket(intent, requestId, action, approvalJob, reason)
        return await stop(intent, requestId, action, 'failed', 'INVALID_INPUT', reason.message)
      }
      return await stop(intent, requestId, action, 'blocked', 'PLATFORM_UNSUPPORTED', probeResult.reason || '这个目标现在不能操作。', { jobId: approvalJob?.id })
    }

    // ── 第 6 步：领取执行权（审批单 approved→running；开关授权动作建 running 账本）──
    let job = approvalJob
    if (job) {
      if (activeJobs.has(job.id)) {
        return { status: 'pending', requestId, action, jobId: job.id, reason: { code: 'IN_PROGRESS', message: '这条申请正在处理中，请稍候查看结果。' } }
      }
      acquireActive(job.id)
      try {
        job = await jobs.transition(job.id, 'running', {
          requestId,
          startedAt: at,
          keys: [...(Array.isArray(job.keys) ? job.keys : [job.idempotencyKey]), key],
        })
      } catch (error) {
        releaseActive(job.id)
        const again = await jobs.get(job.id)
        if (again && again.state !== 'approved') return resultFromJob(again, action)
        return { status: 'pending', requestId, action, jobId: job.id, reason: { code: 'IN_PROGRESS', message: '这条申请正在处理中，请稍候查看结果。' } }
      }
    } else {
      let opened
      try {
        opened = await jobs.openDirect({
          actor: intent.actor,
          origin: intent.origin ?? {},
          action,
          target: intent.target,
          ...(intent.payload !== undefined ? { payload: intent.payload } : {}),
          ...(intent.accountRef !== undefined ? { accountRef: intent.accountRef } : {}),
          idempotencyKey: key,
        })
      } catch (error) {
        return { status: 'failed', requestId, action, reason: { code: safeCode(error?.code, 'INTERNAL'), message: '这次没有发出去，稍后再试试吧。' } }
      }
      job = opened.job
      if (opened.existing) {
        if (job.state === 'running') {
          if (activeJobs.has(job.id)) {
            return { status: 'pending', requestId, action, jobId: job.id, reason: { code: 'IN_PROGRESS', message: '这条申请正在处理中，请稍候查看结果。' } }
          }
          try {
            job = await jobs.transition(job.id, 'unknown', { reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT }, requestId, finishedAt: now() })
          } catch {
            const again = await jobs.get(job.id)
            if (again) job = again
          }
          const out = resultFromJob(job, action)
          await record({ event: 'gateway.unknown', requestId, jobId: job.id, action, code: 'UNKNOWN_SENT', target: briefTarget(intent.target), actor: briefActor(intent.actor) })
          return out
        }
        return resultFromJob(job, action)
      }
    }

    // ── 第 6.5 步：原文完整性校验（verify4 R2）──
    // exec 原文被删/只剩掩码时整单拒绝：绝不把打码内容当正文发出去，也绝不让执行器猜。
    // 放在进入执行器之前：执行器一次都没调用，结论是「确定没发出去」，所以落 failed（不是 unknown），
    // 并带 fallbackOwnerOnly 只私聊主人、不在原会话发言（原文缺失是本地原因，平台侧毫无动作）。
    const execJob = (job && await rawJobById(job.id)) || job
    const maskedProblem = maskedExecutionProblem(execJob)
    if (maskedProblem) {
      releaseActive(job.id)
      return await refuseMissingOriginal(intent, requestId, action, job, maskedProblem)
    }

    // ── 第 7～9 步：调用执行器（不重试）→ 判回执 → 落终态 ──
    // 从持有执行权到释放之间全部兜底：组装执行意图 / 调执行器 / 写终态任何一步抛错（如 accountRef 循环引用 clone 失败），
    // 都要释放执行权并把 job 落到终态（进入执行器调用前 failed，进入后 unknown），不能永停 running 或泄漏 activeJobs。
    let released = false
    const releaseOnce = () => {
      if (released) return
      released = true
      releaseActive(job.id)
    }
    let enteredExecutor = false
    let verdict = null
    let finished = null
    try {
      // 执行内容也固定用审批时冻结的原文（F4）：调用方这次传的 payload 只参与前面的比对。
      const frozenPayload = approvalJob ? approvalJob.payload : intent.payload
      const basePayload = frozenPayload !== undefined ? clone(frozenPayload) : undefined
      // 正文别名归一（B7/F7）：空串视同缺省，执行器只读归一的 text（不动审批时冻结的原文）。
      if (isPlainObject(basePayload)) {
        const body = bodyOf(basePayload)
        if (body && basePayload.text !== body) basePayload.text = body
      }
      const execPayload = action === 'coin'
        ? { ...(basePayload || {}), coins: coinOf(basePayload) }
        : basePayload
      // N3：actor / origin / accountRef 用审批单冻结值（executionView 已从 exec 复原），调用方值只参与前面比对。
      const frozenOrigin = approvalJob && approvalJob.origin !== undefined ? approvalJob.origin : intent.origin ?? {}
      const frozenAccountRef = approvalJob && approvalJob.accountRef !== undefined ? approvalJob.accountRef : intent.accountRef
      const projectedTarget = freezeExecFields(execTarget, EXEC_TARGET_FIELDS)
      const projectedPayload = freezeExecFields(execPayload, EXEC_PAYLOAD_FIELDS)
      const execIntent = {
        requestId,
        jobId: job.id,
        action,
        actor: clone(approvalJob?.actor ?? intent.actor),
        origin: group ? 'inbound-group' : clone(frozenOrigin),
        target: projectedTarget,
        ...(projectedPayload !== undefined ? { payload: projectedPayload } : {}),
        ...(frozenAccountRef !== undefined ? { accountRef: clone(frozenAccountRef) } : {}),
        idempotencyKey: key,
        ...(approvalJob ? { approvalId: approvalJob.id } : {}),
        ...(shareConfirm ? { confirmToken: shareConfirm } : {}),
      }
      enteredExecutor = true
      const outcome = await invokeExecutor(resolved.executor, execIntent)
      verdict = classifyOutcome(outcome)
      const finishedAt = now()
      finished = await jobs.transition(job.id, verdict.state, {
        requestId,
        finishedAt,
        ...(verdict.receipt ? { receipt: verdict.receipt } : {}),
        ...(verdict.reason ? { reason: verdict.reason } : {}),
      })
    } catch (error) {
      releaseOnce()
      const reason = enteredExecutor
        ? { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT }
        : { code: safeCode(error?.code, 'INTERNAL'), message: '这次没有发出去，稍后再试试吧。' }
      const failState = enteredExecutor ? 'unknown' : 'failed'
      try {
        await jobs.transition(job.id, failState, { requestId, finishedAt: now(), reason })
      } catch { /* 终态写不进去也返回兜底结果，至少执行权已释放 */ }
      await record({
        event: enteredExecutor ? 'gateway.unknown' : 'gateway.failed',
        requestId,
        jobId: job.id,
        action,
        code: reason.code,
        target: briefTarget(intent.target),
        actor: briefActor(intent.actor),
      })
      return { status: failState, requestId, action, jobId: job.id, reason }
    }
    releaseOnce()

    await record({
      event: `gateway.${verdict.state}`,
      requestId,
      jobId: job.id,
      action,
      code: verdict.reason?.code || (verdict.state === 'done' ? 'OK' : undefined),
      receiptId: verdict.receipt?.id,
      target: briefTarget(intent.target),
      actor: briefActor(intent.actor),
    })
    if (finished) return resultFromJob(finished, action)
    return { ...verdict, status: verdict.state, requestId, action, jobId: job.id }
  }

  async function probeWith(resolved, action, target) {
    const ex = resolved.executor
    let raw
    try {
      if (ex && typeof ex.probe === 'function') raw = await ex.probe(clone(target))
      else if (resolved.writer && typeof resolved.writer.probe === 'function') raw = await resolved.writer.probe(action, clone(target))
      else return { supported: true }
    } catch (error) {
      if (error && error.code === 'NOT_IMPLEMENTED') return { supported: false, reason: '平台能力还没确认，先不执行。' }
      if (error && (error.kind === 'invalid' || error.code === 'INVALID_INPUT')) return { supported: false, invalid: true, reason: text(error.message, 200) || '这个目标现在不能操作。' }
      if (error && (error.kind === 'unsupported' || error.code === 'PLATFORM_UNSUPPORTED')) return { supported: false, reason: text(error.message, 200) || '平台暂时不支持这个动作。' }
      return { supported: false, reason: '暂时没法确认这个目标还能不能操作。' }
    }
    if (raw === true) return { supported: true }
    if (raw === false) return { supported: false, reason: '平台暂时不支持这个动作。' }
    if (isPlainObject(raw)) {
      if (raw.supported === true) return { supported: true }
      if (raw.kind === 'invalid' || raw.code === 'INVALID_INPUT') return { supported: false, invalid: true, reason: text(raw.reason, 200) || '这个目标现在不能操作。' }
      return { supported: false, reason: text(raw.reason, 200) || '平台暂时不支持这个动作。' }
    }
    return { supported: false, reason: '平台能力还没确认，先不执行。' }
  }

  return {
    /** 注册执行器；重复注册默认拒绝，{replace:true} 才覆盖。 */
    registerExecutor(action, executor, opts = {}) {
      if (typeof action !== 'string' || !action.trim()) throw new FishError(ERROR_CODES.INVALID_INPUT, '执行器动作无效。')
      let raw = action.trim()
      let site = ''
      const colon = raw.indexOf(':')
      if (colon > 0) {
        site = raw.slice(0, colon).trim().toLowerCase()
        raw = raw.slice(colon + 1).trim()
      }
      const ex = normalizeExecutor(executor)
      if (!ex) throw new FishError(ERROR_CODES.INVALID_INPUT, '执行器需要 execute 方法。')
      if (!ACTIONS.includes(raw)) throw new FishError(ERROR_CODES.INVALID_INPUT, '不支持的动作。')
      if (!site && typeof executor === 'object' && (executor.site || executor.platform)) site = String(executor.site || executor.platform).trim().toLowerCase()
      const key = `${site || '*'}:${raw}`
      const had = registered.has(key)
      if (had && !(opts && opts.replace === true)) {
        throw new FishError(ERROR_CODES.CONFLICT, '这个动作的执行器已经注册过了。', { key })
      }
      registered.set(key, ex)
      return { action: raw, site: site || '*', replaced: had }
    },

    /** 注册审批校验器（扩展方法）：fn(intent, ctx) → {ok:true} | {ok:false, status?, code?, message?} */
    registerApprovalVerifier(action, fn) {
      if (typeof fn !== 'function') throw new FishError(ERROR_CODES.INVALID_INPUT, '审批校验器必须是函数。')
      if (action !== '*' && !ACTIONS.includes(action)) throw new FishError(ERROR_CODES.INVALID_INPUT, '不支持的动作。')
      verifiers.set(action, fn)
      return true
    },

    async execute(intent) {
      ready('gateway.execute')
      const rawAction = isPlainObject(intent) && typeof intent.action === 'string' ? intent.action.trim() : ''
      const requestId = isPlainObject(intent) && typeof intent.requestId === 'string' && intent.requestId.trim() && intent.requestId.length <= 80 ? intent.requestId.trim() : newId('req')
      if (!isPlainObject(intent)) return await stop(null, requestId, '', 'rejected', 'INVALID_INPUT', '请求格式不对。')
      if (!ACTIONS.includes(rawAction)) return await stop(intent, requestId, rawAction.slice(0, 40), 'rejected', 'INVALID_INPUT', '这个动作不支持哦。')

      // ── 第 1 步：形状校验 ──
      let shapeError = ''
      if (!isPlainObject(intent.actor)) shapeError = '缺少操作人信息。'
      else if (!isPlainObject(intent.target)) shapeError = '缺少操作目标。'
      else if (!siteOf(intent.target)) shapeError = '操作目标缺少站点。'
      else if (!Object.keys(intent.target).some((k) => !['site', 'platform', 'kind'].includes(k) && intent.target[k] !== undefined && intent.target[k] !== null && String(intent.target[k]).trim() !== '')) shapeError = '缺少操作对象。'
      else if (intent.origin !== undefined && intent.origin !== null && !isPlainObject(intent.origin)) shapeError = '操作来源格式不对。'
      else if (intent.payload !== undefined && intent.payload !== null && !isPlainObject(intent.payload)) shapeError = '请求内容格式不对。'
      if (shapeError) return await stop(intent, requestId, rawAction, 'rejected', 'INVALID_INPUT', shapeError)

      let key
      try {
        if (intent.idempotencyKey !== undefined && intent.idempotencyKey !== null && intent.idempotencyKey !== '') {
          if (typeof intent.idempotencyKey !== 'string' || !intent.idempotencyKey.trim() || intent.idempotencyKey.length > 256) {
            return await stop(intent, requestId, rawAction, 'rejected', 'INVALID_INPUT', '去重键格式不对。')
          }
          key = intent.idempotencyKey.trim()
        } else {
          key = stableKey(rawAction, intent.target ?? null, intent.accountRef ?? null, intent.origin ?? null)
        }
      } catch {
        // N18：循环引用等导致 stableKey 序列化失败，发生在进执行器/占坑之前；按 failed/INTERNAL 收口并走降级，绝不裸抛。
        return await attachFallback(intent, {
          status: 'failed', requestId, action: rawAction,
          reason: { code: 'INTERNAL', message: '这次没有发出去，请稍后再试。' },
        })
      }

      // 同 key 并发只跑一次：后到者等前一个的结果。
      const flying = inflight.get(key)
      if (flying) {
        try {
          return clone(await flying)
        } catch {
          return { status: 'unknown', requestId, action: rawAction, reason: { code: 'UNKNOWN_SENT', message: UNKNOWN_TEXT } }
        }
      }
      const ctx = { requestId, action: rawAction, key, site: siteOf(intent.target) }
      const promise = (async () => {
        let result
        try {
          result = await run(intent, ctx)
        } catch (error) {
          result = { status: 'failed', requestId, action: rawAction, reason: { code: safeCode(error?.code, 'INTERNAL'), message: '这次没有发出去，请稍后再试。' } }
        }
        return await attachFallback(intent, result)
      })()
      inflight.set(key, promise)
      try {
        const result = await promise
        return clone(result)
      } finally {
        if (inflight.get(key) === promise) inflight.delete(key)
      }
    },

    async probe(action, target) {
      const act = typeof action === 'string' ? action.trim() : ''
      if (!ACTIONS.includes(act)) return { supported: false, reason: '不支持的动作。' }
      const resolved = resolveExecutor(act, siteOf(target))
      if (!resolved) return { supported: false, reason: '这个平台暂时不支持这个动作。' }
      return await probeWith(resolved, act, target)
    },

    capabilities() {
      const out = {}
      for (const action of ACTIONS) out[action] = switchEnabled(action) && hasAnyExecutor(action)
      return out
    },

    /**
     * 站点 × 动作能力矩阵（面板/降级模块用；不影响上面的扁平 capabilities() 兼容形状）。
     * { [site]: { [action]: { supported: boolean, reason?: string } } }；只读本进程配置与已注册执行器，不联网。
     */
    capabilitiesBySite() {
      const out = {}
      for (const site of ['bili', 'douyin']) {
        out[site] = {}
        for (const action of ACTIONS) {
          if (!switchEnabled(action, site)) out[site][action] = { supported: false, reason: '主人还没打开这个写开关。' }
          else if (!resolveExecutor(action, site)) out[site][action] = { supported: false, reason: '这个平台暂时不支持这个动作。' }
          else out[site][action] = { supported: true }
        }
      }
      return out
    },
  }
}
