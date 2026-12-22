/**
 * 脱敏审计与故障诊断（归属：audit，W2；D05）。
 * 审计落独立文件 audit.ndjson（不进 fish.json），每条至少 {at, event, actor?, action?, code?, target?, requestId?}。
 * 写入前统一 redact：cookie/SESSDATA/bili_jct/Authorization/token/手机号/邮箱一律替换为 ***。
 *
 * 实现自写（W2），未移植上游代码；沿用 vendor/src/journal.ts 的追加式 NDJSON 控制文件思路，
 * 另加脱敏、容量上限与与密码学无关的错误码聚合诊断。
 *
 * 约定：
 * - `record` 永远先脱敏再追加（同步原子追加单行）；`dir` 为空时退化为内存环形记录（最多 maxEvents 条）。
 * - 文件最多保留最近 `maxEvents`（默认 2000）条：超出后原子重写为最新的 maxEvents 行。
 * - `query` 按写入顺序（旧→新）返回；`limit` 取匹配结果里最近的 N 条。
 * - `exportDiagnostics()` 返回 { generatedAt, summary:{ total, byEvent, byCode, failures[], app }, recent[] }，
 *   recent 为最近 20 条（新→旧）。
 */
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { ERROR_CODES, FishError } from '../core/errors.mjs'
import { redactText as redactString, redactIdText, isSensitiveKey, isIdFieldKey, isStrictIdFieldKey, REDACT_MASK } from '../notify/redact.mjs'

export const AUDIT_FILE = 'audit.ndjson'
export const MASK = REDACT_MASK
export const DEFAULT_MAX_EVENTS = 2000
const DEFAULT_RECENT = 20

/** 键名命中即整值替换（敏感键名表复用 lib/notify/redact.mjs 的 isSensitiveKey）。 */

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function redactValue(value, seen, idField = false, stright = false, parentKey = '') {
  if (typeof value === 'string') return idField ? redactIdText(value, null, stright) : redactString(value)
  if (value === null || typeof value !== 'object') return value
  if (value instanceof Date) return redactString(value.toISOString())
  if (value instanceof Error) return redactString(String(value.message || value.name || '错误'))
  if (Buffer.isBuffer(value) || ArrayBuffer.isView(value)) return MASK
  if (seen.has(value)) return '[循环引用]'
  seen.add(value)
  try {
    if (Array.isArray(value)) return value.map((item) => redactValue(item, seen, idField, stright, parentKey))
    const out = {}
    for (const [key, item] of Object.entries(value)) {
      // fix10：与 deepRedact 同一套 ID/键字段口径，actor.userId / target.* 不因手机号规则被改写。
      out[key] = isSensitiveKey(key) ? MASK : redactValue(item, seen, isIdFieldKey(key), isStrictIdFieldKey(key, parentKey), key)
    }
    return out
  } finally {
    seen.delete(value)
  }
}

/** 递归脱敏并深拷贝：字符串/数组/对象里的秘密替换为 ***，不修改入参。 */
export function redact(value) {
  return redactValue(value, new WeakSet())
}

const SUCCESS_CODES = new Set(['OK', 'SUCCESS', 'DONE'])
const REASON_TEXT = Object.freeze({
  QUOTA_EXCEEDED: '超出配额（被限流）',
  COOLDOWN: '冷却中（被限流）',
  RATE_LIMITED: '被平台限流',
  RATE_LIMIT: '被平台限流',
  RATE_LIMIT_EXCEEDED: '被平台限流',
  BLOCKED: '被平台拦截（可能未登录或需要验证）',
  VERIFY: '需要验证码/滑块验证',
  CAPTCHA: '需要验证码/滑块验证',
  LOGIN: '未登录或登录已失效',
  AUTH: '未登录或登录已失效',
  NEED_LOGIN: '未登录或登录已失效',
  NOT_LOGGED_IN: '未登录或登录已失效',
  UNKNOWN_SENT: '结果不明（无平台回执），不自动重试',
  NO_RECEIPT: '结果不明（无平台回执），不自动重试',
  UNKNOWN: '结果不明（无平台回执），不自动重试',
  TIMEOUT: '平台响应超时',
  PLATFORM_UNSUPPORTED: '平台不支持该能力',
  UNSUPPORTED: '平台不支持该能力',
  WRITE_DISABLED: '写开关未开启',
  FORBIDDEN: '权限不足',
  EXPIRED: '审批单已过期',
  NEED_APPROVAL: '等待主人审批',
  NOT_FOUND: '未找到目标',
  INVALID_INPUT: '输入不合法',
  CONFLICT: '冲突或重复操作',
  BUSY: '正忙，稍后再试',
  NOT_CONFIGURED: '尚未配置',
  INTERNAL: '内部错误',
  RESTRICTED: '账号受限',
  UNAVAILABLE: '平台暂不可用',
  FAILED: '操作失败（平台未确认成功）',
  PLATFORM_NO_UI: '网页上没找到按钮，或没确认到是那条视频，为了不点错就没动手',
  PLATFORM_LOGIN: '平台要求重新登录',
  PLATFORM_VERIFY: '平台要人工验证（验证码）',
  PLATFORM_RESTRICTED: '平台风控拦住了',
  PLATFORM_RATE_LIMITED: '操作太快被平台限流',
  PLATFORM_REFUSED: '平台没接受这一步',
  PLATFORM_UNAVAILABLE: '平台暂时没响应',
  PLATFORM_TIMEOUT: '等平台回执超时',
  TARGET_UNAVAILABLE: '目标不存在或现在不能操作',
})

function reasonOf(code, sample) {
  const upper = String(code).toUpperCase()
  if (Object.prototype.hasOwnProperty.call(REASON_TEXT, upper)) return REASON_TEXT[upper]
  if (sample && typeof sample.message === 'string' && sample.message.trim()) return sample.message.trim().slice(0, 200)
  return `操作失败（${String(code).slice(0, 60)}）`
}

function writeTextAtomic(file, text) {
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, text, { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, file)
    try { chmodSync(file, 0o600) } catch { /* Windows 无 POSIX 权限位 */ }
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原始错误 */ }
    throw error
  }
}

/**
 * @param {{ dir?: string | null, clock?: { now: () => number }, store?: any, maxEvents?: number }} [deps]
 */
export function createAudit(deps = {}) {
  const dir = deps.dir || null
  const clock = deps.clock
  const store = deps.store
  const maxEvents = Number.isFinite(deps.maxEvents) && deps.maxEvents > 0 ? Math.floor(deps.maxEvents) : DEFAULT_MAX_EVENTS
  const file = dir ? join(dir, AUDIT_FILE) : null
  const now = () => Number(clock?.now?.() ?? 0)

  let memory = []
  let lineCount = null

  function readLines() {
    if (!file || !existsSync(file)) return []
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      return []
    }
    return text.split('\n').filter((line) => line.trim() !== '')
  }

  function trimMemory() {
    if (memory.length > maxEvents) memory = memory.slice(-maxEvents)
  }

  function trimFile() {
    const lines = readLines()
    if (lines.length <= maxEvents) {
      lineCount = lines.length
      return
    }
    writeTextAtomic(file, lines.slice(-maxEvents).join('\n') + '\n')
    lineCount = maxEvents
  }

  /** 读全部事件（按写入顺序），逐条再过一遍 redact，防手工/旧版脏行泄漏。 */
  function readAll() {
    if (!file) return memory.map((item) => redact(item))
    if (!existsSync(file)) return []
    const out = []
    for (const line of readLines()) {
      let value
      try { value = JSON.parse(line) } catch { continue }
      if (isPlainObject(value)) out.push(redact(value))
    }
    return out
  }

  return {
    /**
     * 追加一条审计事件。写入前脱敏；返回写入后的脱敏事件（不返回/不落盘原始秘密）。
     * @param {Record<string, unknown>} event
     */
    async record(event) {
      if (!isPlainObject(event)) throw new FishError(ERROR_CODES.INVALID_INPUT, '审计事件必须是对象')
      const name = typeof event.event === 'string' ? event.event.trim() : ''
      if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '审计事件缺少 event 名称')
      const at = Number.isFinite(event.at) ? event.at : now()
      const safeName = redactString(name).slice(0, 120)
      const safe = redact({ ...event, at, event: safeName })
      safe.at = at
      safe.event = safeName
      if (!file) {
        memory.push(safe)
        trimMemory()
        return safe
      }
      try {
        mkdirSync(dir, { recursive: true })
        appendFileSync(file, JSON.stringify(safe) + '\n', { encoding: 'utf8', flag: 'a', mode: 0o600 })
        try { chmodSync(file, 0o600) } catch { /* Windows 无 POSIX 权限位 */ }
      } catch {
        throw new FishError(ERROR_CODES.INTERNAL, '审计记录写入失败', { reason: 'audit-write-failed' })
      }
      lineCount = lineCount === null ? readLines().length : lineCount + 1
      if (lineCount > maxEvents) trimFile()
      return safe
    },

    /**
     * 过滤查询（旧→新顺序）；limit 取匹配结果里最近的 N 条。
     * @param {{ since?: number, code?: string, requestId?: string, event?: string, limit?: number }} [filter]
     */
    async query(filter = {}) {
      const { since, code, requestId, event, limit } = filter || {}
      let list = readAll()
      if (Number.isFinite(since)) list = list.filter((item) => Number(item.at) >= since)
      if (code !== undefined && code !== null && code !== '') list = list.filter((item) => item.code === code)
      if (requestId !== undefined && requestId !== null && requestId !== '') list = list.filter((item) => item.requestId === requestId)
      if (event !== undefined && event !== null && event !== '') list = list.filter((item) => item.event === event)
      if (Number.isFinite(limit)) {
        const n = Math.max(0, Math.floor(limit))
        list = n === 0 ? [] : list.slice(-n)
      }
      return list
    },

    redact,

    /** 最近事件 + 错误码计数 + 可读失败原因；输出已脱敏。 */
    async exportDiagnostics() {
      const events = readAll()
      const byEvent = {}
      const byCode = {}
      const failures = new Map()
      for (const item of events) {
        const name = String(item.event || 'unknown')
        byEvent[name] = (byEvent[name] || 0) + 1
        if (item.code === undefined || item.code === null || item.code === '') continue
        const code = String(item.code)
        byCode[code] = (byCode[code] || 0) + 1
        if (SUCCESS_CODES.has(code.toUpperCase())) continue
        const bucket = failures.get(code) || { count: 0, sample: null }
        bucket.count += 1
        if (!bucket.sample && typeof item.message === 'string') bucket.sample = item
        failures.set(code, bucket)
      }
      const reasons = [...failures.entries()]
        .map(([code, item]) => ({ code, count: item.count, reason: reasonOf(code, item.sample) }))
        .sort((a, b) => b.count - a.count || a.code.localeCompare(b.code))
      let app = null
      try {
        const snap = typeof store?.snapshot === 'function' ? store.snapshot() : null
        if (isPlainObject(snap)) {
          app = {
            version: isPlainObject(snap.meta) ? snap.meta.appVersion ?? null : null,
            storeVersion: snap.version ?? null,
            license: isPlainObject(snap.meta) ? snap.meta.license ?? null : null,
          }
        }
      } catch { /* 诊断不应因 store 读取失败而失败 */ }
      return {
        generatedAt: now(),
        summary: { total: events.length, byEvent, byCode, failures: reasons, app },
        recent: events.slice(-DEFAULT_RECENT).reverse(),
      }
    },
  }
}
