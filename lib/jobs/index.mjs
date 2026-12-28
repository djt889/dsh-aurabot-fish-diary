/**
 * 互动申请 / 审批单状态机（归属：jobs，W4；A09）。
 *
 * 状态：pending →(主人批准) approved →(网关开始执行) running → done | unknown | failed
 *       pending →(主人拒绝) rejected；pending/approved →(超时) expired
 * 终态：done / unknown / rejected / expired / failed；终态不可再迁移。
 * unknown 是终态：禁止自动重试或再次执行同一单；只能由主人到站内核实后新建申请。
 * 所有迁移写 fish.json jobs 命名空间并发出 job.* 事件 + 审计。
 * 审批人必须是绑定主人（reviewer.owner === true 且宿主 authority=5）。
 *
 * 存储：只经 store.transact(db => …) 改 db.jobs（键为单号）；读取经 store.snapshot()。
 * 单号 = 'job_' + 32 位十六进制；不存 cookie/token/私信原文。
 * 扩展方法（非骨架必需）：
 *   openDirect(input) → {job, existing}：给网关的「开关即授权」动作（share/dmReply/dmSendVideo）
 *   直接建一条 running 记录当幂等账本，不走 pending/approved 审批流程。
 *
 * 参考上游：vendor/bilibili-browse-64e30a7/src/journal.ts 的确认单去重与状态记录思路
 * （CC BY-NC-SA 4.0，提交 64e30a7）；本文件为按 docs/architecture.md §8.4 重写的独立实现。
 */
import { FishError, ERROR_CODES, notImplemented } from '../core/errors.mjs'
import { newId, stableKey, hash12, isPlatformChannel } from '../core/ids.mjs'
import { redactText, redactIdText, isSensitiveKey, isIdFieldKey, isStrictIdFieldKey, REDACT_MASK } from '../notify/redact.mjs'

export const JOB_STATES = Object.freeze(['pending', 'approved', 'running', 'done', 'unknown', 'failed', 'rejected', 'expired'])
export const JOB_TERMINAL = Object.freeze(['done', 'unknown', 'failed', 'rejected', 'expired'])

/** v1.1：终态单保留 30 天（自主互动每天会产生十几张单，不清理 fish.json 会一直长）。 */
const FINISHED_KEEP_MS = 30 * 86400 * 1000
function pruneFinished(jobs, at) {
  for (const [id, job] of Object.entries(jobs)) {
    if (!job || !JOB_TERMINAL.includes(job.state)) continue
    const last = Number(job.finishedAt || job.updatedAt || job.createdAt || 0)
    if (last > 0 && at - last > FINISHED_KEEP_MS) delete jobs[id]
  }
}

/** 允许的状态迁移（终态没有出边）。 */
export const JOB_TRANSITIONS = Object.freeze({
  pending: Object.freeze(['approved', 'rejected', 'expired']),
  approved: Object.freeze(['running', 'expired']),
  running: Object.freeze(['done', 'failed', 'unknown']),
  done: Object.freeze([]),
  unknown: Object.freeze([]),
  failed: Object.freeze([]),
  rejected: Object.freeze([]),
  expired: Object.freeze([]),
})

const DEFAULT_TTL_SECONDS = 600
const MAX_TTL_SECONDS = 86400
const MAX_PAYLOAD_BYTES = 16384
const ACTIONS_RE = /^[A-Za-z][A-Za-z0-9_]{0,39}$/

/** 各状态对应的用户可见提示（冲突/终态时用）。 */
const STATE_MESSAGES = Object.freeze({
  pending: '这条申请还在等主人处理。',
  approved: '这条申请已经批准过了。',
  running: '这条申请正在执行中，请稍候查看结果。',
  done: '这条申请已经确认成功，不用重复操作啦。',
  unknown: '结果不明，请到站内核对，勿重试；不能再次批准或拒绝。',
  failed: '这条申请没有发出去，已经结束，请重新提交申请。',
  rejected: '这条申请已经被拒绝了。',
  expired: '这条申请已经过期了，请重新提交申请。',
})

/** transition 的 patch 只允许写这些非身份字段，防止调用方改单号/对象/幂等键。 */
const PATCHABLE = new Set(['receipt', 'reason', 'requestId', 'startedAt', 'finishedAt', 'reviewer', 'keys'])
/** 上次「批准并执行」被挡下但未真正执行的结果态：此时 job 仍是 approved，允许主人再批一次重走网关。 */
const RETRY_STATUSES = new Set(['blocked', 'pending', 'not_configured'])
const TIME_FIELD = Object.freeze({
  approved: 'approvedAt',
  running: 'startedAt',
  done: 'finishedAt',
  failed: 'finishedAt',
  unknown: 'finishedAt',
  rejected: 'rejectedAt',
  expired: 'expiredAt',
})

function isPlainObject(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/**
 * 执行器会消费的 payload 字段（B1）：执行所需原文只按这张表进 exec，
 * 其余字段名（任意深度、任意名字）一律不进 exec，落盘只剩深度脱敏后的副本。
 * 新增执行器入参时同步这里。
 */
export const EXEC_PAYLOAD_FIELDS = Object.freeze([
  'text', 'content', 'message', 'comment', 'danmaku', 'element',
  'url', 'title', 'presented', 'kind', 'purpose',
  'shareId', 'author', 'site', 'videoId', 'cover', 'reason', 'scopeKey',
  'coins', 'count', 'multiply', 'rootRpid', 'root', 'parentRpid', 'cid', 'part', 'mode', 'color',
  'folder', 'folderId', 'favId', 'mediaId', 'mediaIds',
  'at', 'atUsers', 'atSecUid', 'mention', 'mentionUsers', 'mentionSecUid', 'mentions', 'nid',
  'messageId', 'commentText', 'commentAuthor', 'commentMedia', 'order',
])

/** 新建单的数据版本（F8）：老版本留下的单没有这个字段，执行前一律拒绝，不回退到掩码 payload。 */
export const JOBS_SCHEMA_VERSION = 2

/**
 * 执行器真正会读的 target 字段（F9）：exec.target 只保这些，note/标题等展示字段不进执行视图。
 * 新增执行器读取的 target 字段时同步这里；tests/exec-fields.test.mjs 会静态扫源码兜底。
 */
export const EXEC_TARGET_FIELDS = Object.freeze([
  'site', 'platform', 'kind',
  'id', 'bvid', 'aid', 'url', 'videoId', 'awemeId', 'aweme_id', 'video_id', 'short',
  'uid', 'mid', 'userId', 'targetUid', 'secUid', 'sec_uid', 'userSecId', 'user_sec_uid',
  'cid', 'commentId', 'rootRpid',
  'chatId', 'talkerId', 'botId', 'accountUid',
])

/**
 * 投币枚数唯一口径（N2）：显式 coins ?? count；仅创建冻结时缺省才用 configured（config.coins）兜底。
 * 校验/执行期不传 configured：缺省或非法得到 NaN/非 1/2，一律拒绝，绝不回退到运行期配置。
 */
export function coinOf(payload, configured) {
  const p = isPlainObject(payload) ? payload : {}
  const raw = p.coins ?? p.count
  const base = raw === undefined || raw === null || raw === '' ? configured : raw
  return Number(base)
}

/** 敏感键名：与执行 URL 去参共用同一张表（redact 是唯一事实源），另加 URL 签名参数 w_rid/wts。 */
function isSecretKey(key) {
  return isSensitiveKey(key) || /^(?:w_rid|wts)$/i.test(key)
}

function pickExecPayload(payload) {
  if (!isPlainObject(payload)) return null
  const out = {}
  for (const field of EXEC_PAYLOAD_FIELDS) {
    if (payload[field] !== undefined) out[field] = clone(payload[field])
  }
  return Object.keys(out).length ? out : null
}

/**
 * 深度脱敏（B1）：任意深度、任意字段名，字符串叶子一律过 redactText，敏感键名整值掩成 ***。
 * 不认字段名单——名单只用来决定「执行原文要不要进 exec」。落盘与对外出口都走这里。
 * @returns {{value: any, changed: boolean}} changed 表示确实掩掉过东西。
 */
function deepMask(value) {
  let changed = false
  const walk = (v, idField = false, stright = false, parentKey = '') => {
    if (typeof v === 'string') {
      const out = idField ? redactIdText(v, null, stright) : redactText(v)
      if (out !== v) changed = true
      return out
    }
    if (Array.isArray(v)) return v.map((item) => walk(item, idField, stright, parentKey))
    if (!isPlainObject(v)) return v
    const out = {}
    for (const [key, item] of Object.entries(v)) {
      if (isSecretKey(key) && item !== undefined && item !== null && item !== '') {
        if (item !== REDACT_MASK) changed = true
        out[key] = REDACT_MASK
        continue
      }
      out[key] = walk(item, isIdFieldKey(key), isStrictIdFieldKey(key, parentKey), key)
    }
    return out
  }
  return { value: walk(value), changed }
}

// fix8 N-2：平台私信来源的对方身份/会话 id 落盘与对外一律 hash12；QQ 群/私聊保持原样。
const ACTOR_PEER_KEYS = ['userId', 'id', 'senderId', 'chatId', 'talkerId']
const ORIGIN_PEER_KEYS = ['chatId', 'senderId', 'userId', 'talkerId', 'messageId']
const TARGET_PEER_KEYS = ['chatId', 'talkerId', 'userId', 'senderId']

const PLATFORM_ALIASES = new Map([['bilibili', 'bili'], ['b站', 'bili'], ['抖音', 'douyin']])
function normalizePlatform(value) {
  if (typeof value !== 'string' || !value.trim()) return ''
  const key = value.trim().toLowerCase()
  return PLATFORM_ALIASES.get(key) ?? key
}

function hashPeerFields(value, keys) {
  if (!isPlainObject(value) || !isPlatformChannel(value)) return { value, hashed: false }
  let hashed = false
  const out = clone(value)
  for (const key of keys) {
    const item = out[key]
    if (typeof item === 'string' && item) {
      out[key] = hash12(item)
      hashed = true
    } else if (typeof item === 'number' && Number.isFinite(item)) {
      out[key] = hash12(String(item))
      hashed = true
    }
  }
  return { value: out, hashed }
}

/** 执行用 URL 只去掉敏感查询参数（sign / w_rid / token / sid…），路径与 bvid/aid 等参数原样保留。 */
function stripSensitiveQuery(url) {
  const raw = typeof url === 'string' ? url : ''
  const at = raw.indexOf('?')
  if (at < 0) return raw
  const head = raw.slice(0, at)
  const tail = raw.slice(at + 1)
  const hash = tail.indexOf('#')
  const query = hash >= 0 ? tail.slice(0, hash) : tail
  const frag = hash >= 0 ? tail.slice(hash) : ''
  const kept = query.split('&').filter((pair) => {
    if (!pair) return false
    const eq = pair.indexOf('=')
    let name = eq < 0 ? pair : pair.slice(0, eq)
    try { name = decodeURIComponent(name) } catch { /* 保留原样 */ }
    return !isSecretKey(name)
  })
  return kept.length ? `${head}?${kept.join('&')}${frag}` : `${head}${frag}`
}

/**
 * 落盘用「可展示版」：target 与 payload 的所有字符串叶子（任意深度、任意字段名）深度脱敏，
 * 敏感键名整值掩。执行器会消费的原文只按 EXEC_PAYLOAD_FIELDS 进 exec；
 * 只要确实掩掉过执行要用的内容，就写 job.masked 标记，供网关做结构化的原文完整性校验（B4）。
 */
function persistedFields(normalized) {
  const rawTarget = isPlainObject(normalized.target) ? clone(normalized.target) : normalized.target
  const rawActor = isPlainObject(normalized.actor) ? clone(normalized.actor) : normalized.actor
  const rawOrigin = isPlainObject(normalized.origin) ? clone(normalized.origin) : normalized.origin
  const targetPeer = hashPeerFields(rawTarget, TARGET_PEER_KEYS)
  const actorPeer = hashPeerFields(rawActor, ACTOR_PEER_KEYS)
  const originPeer = hashPeerFields(rawOrigin, ORIGIN_PEER_KEYS)
  const target = deepMask(targetPeer.value)
  const actor = deepMask(actorPeer.value)
  const origin = deepMask(originPeer.value)
  const payload = normalized.payload === undefined ? { value: undefined, changed: false } : deepMask(normalized.payload)
  const exec = {}
  let needActor = false
  let needOrigin = false
  // fix8：平台私信对方 id 被 hash12（或 actor/origin 其它字段被深掩）时，原文进 exec 供 execusionView 复原；
  // exec 是唯一的原文白名单（store 写盘 deepRedact 也豁免 jobs[*].exec）。
  if (actorPeer.hashed || actor.changed) {
    exec.actor = rawActor
    needActor = true
  }
  if (originPeer.hashed || origin.changed) {
    exec.origin = rawOrigin
    needOrigin = true
  }
  const rawPayload = pickExecPayload(normalized.payload)
  if (rawPayload && deepMask(rawPayload).changed) exec.payload = rawPayload
  const rawUrl = isPlainObject(rawTarget) && typeof rawTarget.url === 'string' ? rawTarget.url : ''
  if (rawUrl && target.value.url !== rawUrl) {
    // exec 里的 URL 只留执行必需的部分：敏感查询参数（sign / token…）不整段落盘。
    const stripped = stripSensitiveQuery(rawUrl)
    if (stripped && redactText(stripped) === stripped) exec.targetUrl = stripped
    else exec.unfaithful = true
  }
  if (isPlainObject(rawTarget)) {
    const rest = { ...clone(rawTarget) }
    delete rest.url
    // target 里除 URL 外的字段也被掩过（邮箱/手机号键等）：执行视目标只按白名单保执行要用的字段（F9），
    // note/标题等展示字段不进 exec；chatId 等执行标识仍保留。
    if (deepMask(rest).changed || targetPeer.hashed) {
      const projected = {}
      for (const field of EXEC_TARGET_FIELDS) if (rest[field] !== undefined) projected[field] = clone(rest[field])
      const execUrl = typeof exec.targetUrl === 'string' && exec.targetUrl ? exec.targetUrl : rawUrl
      exec.target = { ...projected, ...(execUrl ? { url: execUrl } : {}) }
    }
  }
  // 执行原文覆盖了哪一块（校验用）：exec 被删掉一半时也能判定「原文不完整」。
  if (exec.payload !== undefined || exec.target !== undefined || exec.targetUrl !== undefined || needActor || needOrigin) {
    exec.need = {
      ...(exec.payload !== undefined ? { payload: true } : {}),
      ...(exec.target !== undefined || exec.targetUrl !== undefined || exec.unfaithful === true ? { target: true } : {}),
      ...(needActor ? { actor: true } : {}),
      ...(needOrigin ? { origin: true } : {}),
    }
  }
  // N3：accountRef 随单冻结。已有 exec（有被打码内容要复原）时一并收进 exec，执行视图只认冻结值；
  // 无任何掩码的普通单不因 accountRef 生成 exec，保持 job.masked=false 的既有语义。
  if (normalized.accountRef !== undefined && Object.keys(exec).length) exec.accountRef = clone(normalized.accountRef)
  if (Object.keys(exec).length) exec.masked = true
  return {
    target: target.value,
    payload: payload.value,
    actor: actor.value,
    origin: origin.value,
    exec: Object.keys(exec).length ? exec : null,
    masked: Object.keys(exec).length > 0,
    peerHashed: targetPeer.hashed || actorPeer.hashed || originPeer.hashed,
  }
}

/**
 * 执行视图：供网关/审批执行读取原文；不得直接用于展示（tools 的 jobView 会再脱敏）。
 * originalMissing 只按结构判（B4）：落盘时打过码就必须能从 exec 取回原件，
 * 绝不回扫正文里的 ***——用户本来就可能写 ***。
 */
function executionView(job) {
  if (!isPlainObject(job)) return job
  const out = clone(job)
  // 旧版本留下的单没有 schemaVersion（F8）：标成 legacy 交给网关拒绝，绝不回退到掩码内容执行。
  out.legacy = job.schemaVersion !== JOBS_SCHEMA_VERSION
  const exec = isPlainObject(out.exec) ? out.exec : null
  const need = exec && isPlainObject(exec.need) ? exec.need : null
  const payloadOk = !need || need.payload !== true || exec.payload !== undefined
  const targetOk = !need || need.target !== true || typeof exec.targetUrl === 'string' || isPlainObject(exec.target)
  const actorOk = !need || need.actor !== true || isPlainObject(exec.actor)
  const originOk = !need || need.origin !== true || isPlainObject(exec.origin)
  const usable = Boolean(exec) && exec.masked === true && exec.unfaithful !== true && payloadOk && targetOk && actorOk && originOk
  if (usable) {
    if (exec.payload !== undefined) out.payload = clone(exec.payload)
    if (isPlainObject(exec.target)) out.target = clone(exec.target)
    else if (typeof exec.targetUrl === 'string') {
      out.target = { ...(isPlainObject(out.target) ? out.target : {}), url: exec.targetUrl }
    }
    if (isPlainObject(exec.actor)) out.actor = clone(exec.actor)
    if (isPlainObject(exec.origin)) out.origin = clone(exec.origin)
  }
  // N3：执行视图里的 accountRef 以冻结的 exec.accountRef 为准（有掩码单）；普通单的 job.accountRef 本就是创建冻结值。
  if (exec && exec.accountRef !== undefined) out.accountRef = clone(exec.accountRef)
  // N4：unfaithful 是独立的原文完整性标志（URL 无法忠实还原），供网关区分提示与错误码，不混成「原文找不到」。
  out.unfaithful = job.masked === true && Boolean(exec) && exec.unfaithful === true
  out.originalMissing = job.masked === true && !usable
  delete out.exec
  return out
}

/**
 * 唯一对外出口：只保留已脱敏的落盘字段，绝不带出 exec 原文（R1）。
 * 落盘字段本身已深度脱敏；这里再整份走一遍，防历史数据与手工写入带出原文。
 */
function toPublic(job) {
  if (!isPlainObject(job)) return job
  const out = clone(job)
  delete out.exec
  delete out.originalMissing
  delete out.legacy
  delete out.unfaithful
  const hashed = out.peerHashed === true
  delete out.peerHashed
  if (out.actor !== undefined) out.actor = deepMask(hashed ? out.actor : hashPeerFields(out.actor, ACTOR_PEER_KEYS).value).value
  if (out.origin !== undefined) out.origin = deepMask(hashed ? out.origin : hashPeerFields(out.origin, ORIGIN_PEER_KEYS).value).value
  if (out.payload !== undefined) out.payload = deepMask(out.payload).value
  if (out.target !== undefined) out.target = deepMask(hashed ? out.target : hashPeerFields(out.target, TARGET_PEER_KEYS).value).value
  if (out.reason !== undefined) out.reason = deepMask(out.reason).value
  if (out.lastAttempt !== undefined) out.lastAttempt = deepMask(out.lastAttempt).value
  return out
}

function cleanText(value, max = 160) {
  return typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max) : ''
}

function byteLength(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value), 'utf8')
  } catch {
    return -1
  }
}

function invalid(message) {
  return new FishError(ERROR_CODES.INVALID_INPUT, message)
}

/** 审批人判定：owner 标志或 role='owner'；带 authority 时必须是 5（宿主主人私聊）。 */
export function isOwnerReviewer(reviewer) {
  if (!isPlainObject(reviewer)) return false
  const flagged = reviewer.owner === true || reviewer.role === 'owner'
  if (!flagged) return false
  if (reviewer.authority !== undefined && reviewer.authority !== null && Number(reviewer.authority) !== 5) return false
  return true
}

function briefActor(actor) {
  if (!isPlainObject(actor)) return undefined
  const out = {}
  for (const key of ['platform', 'userId', 'role', 'owner', 'authority', 'groupId', 'via']) {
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

function pickReviewer(reviewer) {
  if (!isPlainObject(reviewer)) return undefined
  return briefActor(reviewer)
}

function matchesKey(job, key) {
  if (!job || typeof job !== 'object') return false
  if (job.idempotencyKey === key) return true
  return Array.isArray(job.keys) && job.keys.includes(key)
}

function normalizeActor(actor) {
  if (!isPlainObject(actor)) throw invalid('缺少申请人信息。')
  const uid = actor.userId ?? actor.id
  if (typeof uid !== 'string' || !uid.trim() || uid.length > 120 || /[\u0000-\u001f\u007f]/.test(uid)) {
    throw invalid('缺少申请人标识。')
  }
  if (byteLength(actor) < 0 || byteLength(actor) > 2048) throw invalid('申请人信息格式不对。')
  return clone(actor)
}

function normalizeCreate(input, config, now) {
  if (!isPlainObject(input)) throw invalid('申请内容格式不对。')
  const action = typeof input.action === 'string' ? input.action.trim() : ''
  if (!ACTIONS_RE.test(action)) throw invalid('动作无效。')
  if (!isPlainObject(input.target)) throw invalid('申请目标无效。')
  if (byteLength(input.target) < 0 || byteLength(input.target) > 4096) throw invalid('申请目标无效。')
  const actor = normalizeActor(input.actor)
  const origin = input.origin === undefined || input.origin === null ? {} : isPlainObject(input.origin) ? clone(input.origin) : null
  if (!origin || byteLength(origin) > 4096) throw invalid('申请来源无效。')
  let payload = input.payload === undefined || input.payload === null ? undefined : isPlainObject(input.payload) ? clone(input.payload) : null
  if (payload === null) throw invalid('申请内容格式不对。')
  if (payload !== undefined && (byteLength(payload) < 0 || byteLength(payload) > MAX_PAYLOAD_BYTES)) throw invalid('申请内容太长了。')
  // N2：投币动作创建时即冻结实投枚数：显式 coins ?? count，仅缺省才用当时 config.coins 兜底；预览/校验/执行同用 coins。
  if (action === 'coin') {
    // fix10 O3：非法枚数在创建时就拒，不再等审批/执行才 failed（坏单不落库）。
    const coins = coinOf(payload, config?.coins)
    if (coins !== 1 && coins !== 2) throw invalid('投币枚数只能是 1 或 2 枚，请检查配置后重试。')
    payload = { ...(payload || {}), coins }
    if (byteLength(payload) < 0 || byteLength(payload) > MAX_PAYLOAD_BYTES) throw invalid('申请内容太长了。')
  }
  let accountRef
  if (input.accountRef !== undefined && input.accountRef !== null) {
    if (typeof input.accountRef === 'string') accountRef = input.accountRef.slice(0, 200)
    else if (isPlainObject(input.accountRef) && byteLength(input.accountRef) <= 2048) accountRef = clone(input.accountRef)
    else throw invalid('账号引用无效。')
  }
  let idempotencyKey
  if (input.idempotencyKey !== undefined && input.idempotencyKey !== null && input.idempotencyKey !== '') {
    if (typeof input.idempotencyKey !== 'string' || !input.idempotencyKey.trim() || input.idempotencyKey.length > 256) throw invalid('去重键无效。')
    idempotencyKey = input.idempotencyKey.trim()
  } else {
    idempotencyKey = stableKey(action, input.target ?? null, accountRef ?? null, input.origin ?? null)
  }
  let ttlSeconds
  const rawTtl = input.ttlSeconds ?? config?.approvalTtlSeconds ?? DEFAULT_TTL_SECONDS
  const n = Number(rawTtl)
  if (!Number.isFinite(n) || n <= 0) throw invalid('审批有效期无效。')
  ttlSeconds = Math.max(1, Math.min(MAX_TTL_SECONDS, Math.floor(n)))
  return { action, actor, origin, target: clone(input.target), payload, accountRef, idempotencyKey, expiresAt: now + ttlSeconds * 1000 }
}

/**
 * @param {{ store?: any, clock?: any, audit?: any, bus?: any, config?: any }} [deps]
 */
export function createJobs(deps = {}) {
  const store = deps.store
  const clock = deps.clock
  const audit = deps.audit
  const bus = deps.bus
  const config = deps.config || {}

  function ready(where) {
    if (!store || typeof store.transact !== 'function' || typeof store.snapshot !== 'function' || !clock || typeof clock.now !== 'function') {
      throw notImplemented(where)
    }
  }

  const now = () => {
    const t = Number(clock?.now?.())
    return Number.isFinite(t) ? t : 0
  }

  function emit(event, payload) {
    try {
      if (bus && typeof bus.emit === 'function') bus.emit(event, payload)
    } catch {
      // 事件总线异常不影响状态机
    }
  }

  async function record(entry) {
    try {
      if (audit && typeof audit.record === 'function') await audit.record({ at: now(), ...entry })
    } catch {
      // 审计写失败不影响状态机（状态已落 fish.json）
    }
  }

  function auditOf(event, job, extra = {}) {
    return {
      event,
      jobId: job.id,
      action: job.action,
      actor: briefActor(job.actor),
      target: briefTarget(job.target),
      state: job.state,
      requestId: job.requestId || job.id,
      ...(job.reason && typeof job.reason.code === 'string' ? { code: job.reason.code } : {}),
      ...(job.receipt && typeof job.receipt.id === 'string' ? { receiptId: job.receipt.id } : {}),
      ...extra,
    }
  }

  function afterTransition(job, eventName) {
    const event = eventName || `job.${job.state}`
    emit(event, { job: toPublic(job) })
    return record(auditOf(event, job))
  }

  /** 在事务内做状态迁移本体（不抛错，让调用方决定提交后抛还是回）。 */
  function apply(job, to, patch, at, reviewer) {
    job.state = to
    job.updatedAt = at
    if (reviewer !== undefined) {
      const picked = pickReviewer(reviewer)
      if (picked) job.reviewer = picked
    }
    const tf = TIME_FIELD[to]
    if (tf && job[tf] === undefined) job[tf] = at
    if (isPlainObject(patch)) {
      for (const key of Object.keys(patch)) {
        if (!PATCHABLE.has(key)) continue
        if (patch[key] === undefined) continue
        job[key] = clone(patch[key])
      }
    }
    if (Array.isArray(job.keys)) {
      job.keys = [...new Set(job.keys.filter((k) => typeof k === 'string' && k))]
    }
  }

  function conflictFor(job, details = {}) {
    const message = STATE_MESSAGES[job.state] || '当前状态不允许这个操作。'
    return new FishError(ERROR_CODES.CONFLICT, message, { state: job.state, ...details })
  }

  // 启动收口在同一个进程里只做一次（重复调用不会重复通知）；跨重启必须重做，否则下一次崩溃留下的半路工单会被漏掉。
  let staleRecovered = false

  return {
    /** 已批准、但上次执行未发出去（开关/临态/通道挡住）→ 允许再批一次（仍走网关全部检查）。 */
    canRetry(job) {
      const j = job && typeof job === 'object' ? job : {}
      return j.state === 'approved' && !!j.lastAttempt && typeof j.lastAttempt === 'object' && RETRY_STATUSES.has(j.lastAttempt.status)
    },

    /**
     * 记录一次「已批准但未执行」的尝试（blocked / pending / not_configured），供主人开闸后再批一次。
     * 只在 job 仍为 approved 时写入；写明 status、公开原因码与短文案、尝试时刻。不改状态机。
     */
    async recordAttempt(id, outcome) {
      ready('jobs.recordAttempt')
      if (typeof id !== 'string' || !id.trim()) return null
      const at = now()
      const raw = outcome && typeof outcome === 'object' ? outcome : {}
      const clean = (value, max) => {
        if (typeof value !== 'string') return ''
        return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
      }
      const status = clean(raw.status, 24) || 'blocked'
      const code = redactText(clean(raw.reason?.code ?? raw.code, 40))
      const message = redactText(clean(raw.reason?.message ?? raw.message, 160))
      const res = await store.transact((db) => {
        const job = db.jobs && isPlainObject(db.jobs) ? db.jobs[id] : null
        if (!job) return { error: 'not_found' }
        if (job.state !== 'approved') return { job: clone(job), skipped: true }
        job.lastAttempt = { status, ...(code ? { code } : {}), ...(message ? { message } : {}), at }
        job.updatedAt = at
        return { job: clone(job) }
      })
      if (res.error === 'not_found') return null
      return res.job ? toPublic(res.job) : null
    },

    async create(input) {
      ready('jobs.create')
      const at = now()
      const normalized = normalizeCreate(input, config, at)
      const outcome = await store.transact((db) => {
        if (!isPlainObject(db.jobs)) db.jobs = {}
        const jobs = db.jobs
        pruneFinished(jobs, at)
        for (const existing of Object.values(jobs)) {
          if (matchesKey(existing, normalized.idempotencyKey)) return { existing: toPublic(existing) }
        }
        const id = newId('job')
        const safe = persistedFields(normalized)
        const job = {
          id,
          schemaVersion: JOBS_SCHEMA_VERSION,
          state: 'pending',
          action: normalized.action,
          actor: safe.actor,
          origin: safe.origin,
          target: safe.target,
          ...(safe.payload !== undefined ? { payload: safe.payload } : {}),
          ...(safe.exec ? { exec: safe.exec } : {}),
          masked: safe.masked === true,
          ...(safe.peerHashed === true ? { peerHashed: true } : {}),
          ...(normalized.accountRef !== undefined ? { accountRef: normalized.accountRef } : {}),
          idempotencyKey: normalized.idempotencyKey,
          keys: [normalized.idempotencyKey],
          createdAt: at,
          updatedAt: at,
          expiresAt: normalized.expiresAt,
        }
        jobs[id] = job
        return { job: clone(job) }
      })
      if (outcome.existing) return toPublic(outcome.existing)
      emit('job.created', { job: toPublic(outcome.job) })
      await record(auditOf('job.created', outcome.job))
      return toPublic(outcome.job)
    },

    /**
     * 网关专用：为「开关即授权」的动作（share/dmReply/dmSendVideo）直接建一条 running 记录。
     * 同 idempotencyKey 已存在时不再新建，返回 {job, existing:true} 由网关按原状态答复。
     */
    async openDirect(input) {
      ready('jobs.openDirect')
      const at = now()
      const normalized = normalizeCreate(input, config, at)
      const outcome = await store.transact((db) => {
        if (!isPlainObject(db.jobs)) db.jobs = {}
        const jobs = db.jobs
        pruneFinished(jobs, at)
        for (const existing of Object.values(jobs)) {
          if (matchesKey(existing, normalized.idempotencyKey)) return { existing: toPublic(existing) }
        }
        const id = newId('job')
        const safe = persistedFields(normalized)
        const job = {
          id,
          schemaVersion: JOBS_SCHEMA_VERSION,
          state: 'running',
          auto: true,
          action: normalized.action,
          actor: safe.actor,
          origin: safe.origin,
          target: safe.target,
          ...(safe.payload !== undefined ? { payload: safe.payload } : {}),
          ...(safe.exec ? { exec: safe.exec } : {}),
          masked: safe.masked === true,
          ...(safe.peerHashed === true ? { peerHashed: true } : {}),
          ...(normalized.accountRef !== undefined ? { accountRef: normalized.accountRef } : {}),
          idempotencyKey: normalized.idempotencyKey,
          keys: [normalized.idempotencyKey],
          createdAt: at,
          updatedAt: at,
          approvedAt: at,
          startedAt: at,
          expiresAt: normalized.expiresAt,
        }
        jobs[id] = job
        return { job: clone(job) }
      })
      if (outcome.existing) return { job: outcome.existing, existing: true }
      emit('job.running', { job: toPublic(outcome.job) })
      await record(auditOf('job.running', outcome.job, { auto: true }))
      return { job: toPublic(outcome.job), existing: false }
    },

    /** 对外读取：只给脱敏视图（不含 exec 原文）。 */
    get(id) {
      ready('jobs.get')
      if (typeof id !== 'string' || !id.trim()) return null
      const db = store.snapshot()
      const job = db && isPlainObject(db.jobs) ? db.jobs[id] : null
      return job ? toPublic(job) : null
    },

    /**
     * 执行链路专用：带 exec 原文的内部视图。只允许网关与「批准并执行」使用，
     * 禁止出现在工具回显、事件、审计、面板、降级记录里。
     */
    getForExecution(id) {
      ready('jobs.getForExecution')
      if (typeof id !== 'string' || !id.trim()) return null
      const db = store.snapshot()
      const job = db && isPlainObject(db.jobs) ? db.jobs[id] : null
      return job ? executionView(job) : null
    },

    findByIdempotency(key) {
      ready('jobs.findByIdempotency')
      if (typeof key !== 'string' || !key) return null
      const db = store.snapshot()
      const jobs = db && isPlainObject(db.jobs) ? db.jobs : {}
      for (const job of Object.values(jobs)) {
        if (matchesKey(job, key)) return toPublic(job)
      }
      return null
    },

    /** 执行链路专用：按幂等键取带 exec 原文的内部视图。 */
    findForExecution(key) {
      ready('jobs.findForExecution')
      if (typeof key !== 'string' || !key) return null
      const db = store.snapshot()
      const jobs = db && isPlainObject(db.jobs) ? db.jobs : {}
      for (const job of Object.values(jobs)) {
        if (matchesKey(job, key)) return executionView(job)
      }
      return null
    },

    listPending(reviewer) {
      ready('jobs.listPending')
      if (!isOwnerReviewer(reviewer)) return []
      const at = now()
      const db = store.snapshot()
      const jobs = db && isPlainObject(db.jobs) ? db.jobs : {}
      return Object.values(jobs)
        .filter((job) => job && job.state === 'pending' && Number(job.expiresAt) > at)
        .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
        .map((job) => toPublic(job))
    },

    listForActor(actor) {
      ready('jobs.listForActor')
      if (!isPlainObject(actor)) return []
      const uidRaw = actor.userId ?? actor.id
      if (typeof uidRaw !== 'string' || !uidRaw.trim()) return []
      const uid = uidRaw.trim()
      const platform = normalizePlatform(actor.platform)
      // fix10：私信 actor 落盘可能是明文 uid 也可能是 hash12（旧单/新单），两种都认；平台别名先归一。
      const uidHashed = hash12(uid)
      const db = store.snapshot()
      const jobs = db && isPlainObject(db.jobs) ? db.jobs : {}
      return Object.values(jobs)
        .filter((job) => {
          if (!job || !isPlainObject(job.actor)) return false
          const jid = job.actor.userId ?? job.actor.id
          if (typeof jid !== 'string') return false
          if (jid !== uid && jid !== uidHashed) return false
          if (platform && normalizePlatform(job.actor.platform) !== platform) return false
          return true
        })
        .sort((a, b) => Number(b.createdAt || 0) - Number(a.createdAt || 0))
        .map((job) => toPublic(job))
    },

    async approve(reviewer, id) {
      ready('jobs.approve')
      if (!isOwnerReviewer(reviewer)) {
        await record({ event: 'job.approve_denied', jobId: typeof id === 'string' ? id.slice(0, 80) : undefined, actor: briefActor(reviewer), reason: 'not-owner' })
        throw new FishError(ERROR_CODES.FORBIDDEN, '只有绑定主人可以审批。')
      }
      const at = now()
      let retried = false
      const outcome = await store.transact((db) => {
        const job = db.jobs && isPlainObject(db.jobs) ? db.jobs[id] : null
        if (!job) return { error: 'not_found' }
        const retry = job.state === 'approved' && !!job.lastAttempt && typeof job.lastAttempt === 'object' && RETRY_STATUSES.has(job.lastAttempt.status)
        if (job.state !== 'pending' && !retry) return { error: 'conflict', job: clone(job) }
        if (Number(job.expiresAt) <= at) {
          apply(job, 'expired', {}, at)
          return { error: 'expired', job: clone(job) }
        }
        // 重批：清掉上次被挡的记录，再走一次批准 + 网关（网关仍会做全部开关/内容/幂等检查）
        if (retry) {
          delete job.lastAttempt
          retried = true
        }
        apply(job, 'approved', {}, at, reviewer)
        return { job: clone(job) }
      })
      if (outcome.error === 'not_found') throw new FishError(ERROR_CODES.NOT_FOUND, '这条申请不存在，可能已过期或已被清理。')
      if (outcome.error === 'conflict') throw conflictFor(outcome.job)
      if (outcome.error === 'expired') {
        await afterTransition(outcome.job)
        throw new FishError(ERROR_CODES.EXPIRED, '这条申请已经过期了，请重新申请。')
      }
      await afterTransition(outcome.job, retried ? 'job.retried' : undefined)
      return toPublic(outcome.job)
    },

    async reject(reviewer, id) {
      ready('jobs.reject')
      if (!isOwnerReviewer(reviewer)) {
        await record({ event: 'job.reject_denied', jobId: typeof id === 'string' ? id.slice(0, 80) : undefined, actor: briefActor(reviewer), reason: 'not-owner' })
        throw new FishError(ERROR_CODES.FORBIDDEN, '只有绑定主人可以审批。')
      }
      const at = now()
      const outcome = await store.transact((db) => {
        const job = db.jobs && isPlainObject(db.jobs) ? db.jobs[id] : null
        if (!job) return { error: 'not_found' }
        if (job.state !== 'pending') return { error: 'conflict', job: clone(job) }
        if (Number(job.expiresAt) <= at) {
          apply(job, 'expired', {}, at)
          return { error: 'expired', job: clone(job) }
        }
        apply(job, 'rejected', {}, at, reviewer)
        return { job: clone(job) }
      })
      if (outcome.error === 'not_found') throw new FishError(ERROR_CODES.NOT_FOUND, '这条申请不存在，可能已过期或已被清理。')
      if (outcome.error === 'conflict') throw conflictFor(outcome.job)
      if (outcome.error === 'expired') {
        await afterTransition(outcome.job)
        throw new FishError(ERROR_CODES.EXPIRED, '这条申请已经过期了，请重新申请。')
      }
      await afterTransition(outcome.job)
      return toPublic(outcome.job)
    },

    async expireDue(nowArg) {
      ready('jobs.expireDue')
      const at = Number.isFinite(Number(nowArg)) && nowArg !== undefined && nowArg !== null ? Number(nowArg) : now()
      const outcome = await store.transact((db) => {
        const jobs = db.jobs && isPlainObject(db.jobs) ? db.jobs : {}
        const expired = []
        for (const job of Object.values(jobs)) {
          if (!job || (job.state !== 'pending' && job.state !== 'approved')) continue
          if (!(Number(job.expiresAt) <= at)) continue
          apply(job, 'expired', {}, at)
          expired.push(clone(job))
        }
        return { expired }
      })
      for (const job of outcome.expired) await afterTransition(job)
      return outcome.expired.length
    },

    /**
     * 启动收口（O1）：上次进程退出时还停在半路的工单不猜结果，一律记 unknown 终态并留原因，
     * 由调用方私聊主人「不确定成没成，去平台看一眼、别重复点」。
     * - approved 且没有 lastAttempt：批准后没来得及执行/执行中被杀，无法证明没发出 → unknown；
     * - running：执行权已领取、进程中断 → unknown。
     * - approved 且 lastAttempt.status 不可重试（failed/rejected）：执行前就确定没发出去 → failed，
     *   不再永远挂在 approved 上（B5 的卡死路径从这里兜底）。
     * 幂等：收口后这些工单已是终态，重复调用不会再命中；进程内只跑一次，跨重启重跑（新崩溃要重新收口）。
     * @returns {{recovered: Array<{id,action,from}>, already: boolean}}
     */
    async recoverStale() {
      ready('jobs.recoverStale')
      if (staleRecovered) return { recovered: [], already: true }
      const at = now()
      const outcome = await store.transact((db) => {
        if (!isPlainObject(db.jobs)) db.jobs = {}
        const recovered = []
        for (const job of Object.values(db.jobs)) {
          if (!isPlainObject(job)) continue
          const attempt = isPlainObject(job.lastAttempt) ? job.lastAttempt : null
          const definite = job.state === 'approved' && attempt !== null && !RETRY_STATUSES.has(attempt.status)
          const stale = job.state === 'running' || (job.state === 'approved' && (!attempt || definite))
          if (!stale) continue
          const from = job.state
          const notSent = definite && (attempt.status === 'failed' || attempt.status === 'rejected')
          if (notSent) {
            apply(job, 'failed', {
              reason: {
                code: typeof attempt.code === 'string' && attempt.code ? attempt.code : 'EXEC_NOT_SENT',
                message: '重启时发现这单上次就停在「没发出去」，按确定未发出收口；需要的话重新申请。',
              },
              finishedAt: at,
            }, at)
          } else {
            apply(job, 'unknown', {
              reason: { code: 'RESTART_UNCERTAIN', message: '进程重启前这单可能已经执行到一半，不确定成没成，请到平台核对，别重复点。' },
              finishedAt: at,
            }, at)
          }
          recovered.push({ job: clone(job), from, state: job.state, code: job.reason?.code })
        }
        if (recovered.length) {
          if (!isPlainObject(db.jobsMaintenance)) db.jobsMaintenance = {}
          db.jobsMaintenance.lastRecoveryAt = at
          db.jobsMaintenance.lastRecovered = recovered.length
        }
        return { recovered }
      })
      // 收口标记只在事务提交成功后落：事务失败时后续调用还能再试，不会整进程漏收口。
      staleRecovered = true
      for (const job of outcome.recovered) {
        await afterTransition(job.job, `job.${job.state}`)
        await record({ event: 'job.restart_recovered', jobId: job.job.id, action: job.job.action, code: job.code })
      }
      return {
        // state/code 供调用方（app 启动段）区分「不确定成没成」与「确定没发出去」两种收口，别把后者说成前者。
        recovered: outcome.recovered.map((item) => ({ id: item.job.id, action: item.job.action, from: item.from, state: item.state, code: item.code })),
        already: false,
      }
    },

    async transition(id, to, patch) {
      ready('jobs.transition')
      if (!JOB_STATES.includes(to)) throw invalid('未知的申请状态。')
      if (patch !== undefined && patch !== null && !isPlainObject(patch)) throw invalid('状态补丁格式不对。')
      const at = now()
      const outcome = await store.transact((db) => {
        const job = db.jobs && isPlainObject(db.jobs) ? db.jobs[id] : null
        if (!job) return { error: 'not_found' }
        const from = job.state
        if (JOB_TERMINAL.includes(from)) return { error: 'conflict', job: clone(job), from, to }
        if (!JOB_TRANSITIONS[from] || !JOB_TRANSITIONS[from].includes(to)) return { error: 'conflict', job: clone(job), from, to }
        if (to !== 'expired' && (from === 'pending' || from === 'approved') && Number(job.expiresAt) <= at) {
          apply(job, 'expired', {}, at)
          return { error: 'expired', job: clone(job) }
        }
        apply(job, to, patch || {}, at)
        return { job: clone(job) }
      })
      if (outcome.error === 'not_found') throw new FishError(ERROR_CODES.NOT_FOUND, '这条申请不存在，可能已过期或已被清理。')
      if (outcome.error === 'conflict') throw conflictFor(outcome.job, { from: outcome.from, to: outcome.to })
      if (outcome.error === 'expired') {
        await afterTransition(outcome.job)
        throw new FishError(ERROR_CODES.EXPIRED, '这条申请已经过期了，请重新申请。')
      }
      await afterTransition(outcome.job)
      return toPublic(outcome.job)
    },
  }
}
