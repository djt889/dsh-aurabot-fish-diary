/**
 * 三层记忆（归属：memory，W3；A04/A05/A06）。
 * 1) 长期：宿主 AuraBot 原生记忆（本模块只给带作用域的查询句柄，不复制、不写宿主库）；
 * 2) 最近上下文：fish.json memory.recent[scopeKey]，滚动窗口；
 * 3) 经历：memory.experiences，按主人/站点/作用域隔离。
 * scopeKey 由调用方用 ids.stableKey 生成（QQ 群/QQ 私聊/平台私信/主人私聊各自独立）。
 * 主人确认的共享摘要 memory.summaries 只在同一绑定主人范围内共享；群友/陌生人永不读取。
 *
 * 只落固定字段白名单（调用方多传的 cookie/token 等字段一律丢弃），不写宿主记忆库。
 */
import { FishError, ERROR_CODES, notImplemented } from '../core/errors.mjs'
import { redactText, isSensitiveKey, REDACT_MASK } from '../notify/redact.mjs'

export const RECENT_MAX = 40
export const RECENT_TEXT_MAX = 2000
export const SUMMARY_MAX = 2000
export const EXPERIENCE_MAX = 1000
export const EXPERIENCE_TEXT_MAX = 2000

const MAX_SCOPE_LEN = 256
const CTRL = /[\u0000-\u001f\u007f]/

function requireReady(deps, where) {
  if (!deps.store || typeof deps.store.transact !== 'function' || typeof deps.store.snapshot !== 'function') {
    throw notImplemented(where)
  }
  if (!deps.clock || typeof deps.clock.now !== 'function') throw notImplemented(where)
}

function bad(message) {
  return new FishError(ERROR_CODES.INVALID_INPUT, message)
}

function scopeKeyOf(value) {
  if (typeof value !== 'string') throw bad('会话作用域无效。')
  const s = value.trim()
  if (!s || s.length > MAX_SCOPE_LEN || CTRL.test(s)) throw bad('会话作用域无效。')
  return s
}

function ownerIdOf(value, { optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return null
    throw bad('主人身份无效。')
  }
  if (typeof value !== 'string') throw bad('主人身份无效。')
  const s = value.trim()
  if (!s || s.length > 128 || CTRL.test(s)) throw bad('主人身份无效。')
  return s
}

function optionalText(value, label, max) {
  if (value === undefined || value === null) return ''
  if (typeof value !== 'string') throw bad(`${label}无效。`)
  if (value.length > max) throw bad(`${label}过长。`)
  if (CTRL.test(value)) throw bad(`${label}无效。`)
  return value
}

function normalizeSite(value, { optional = false } = {}) {
  if (value === undefined || value === null || value === '') {
    if (optional) return null
    throw bad('平台无效。')
  }
  const s = String(value).trim().toLowerCase()
  if (s === 'bili' || s === 'bilibili') return 'bili'
  if (s === 'douyin') return 'douyin'
  throw bad('平台无效。')
}

function atOf(value, now) {
  if (value === undefined || value === null) return now
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw bad('时间无效。')
  return Math.trunc(n)
}

function cloneSafe(value, label) {
  try {
    return structuredClone(value)
  } catch {
    throw bad(`${label}无效。`)
  }
}

function clampLimit(value, fallback, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(1, Math.trunc(n)))
}

/** 共享摘要写入前统一复用唯一脱敏实现（掩码 ***）；已知 ownerId 原样出现时也掩掉。 */
function sanitizeSummary(text, ownerId) {
  return redactText(String(text ?? ''), ownerId ? { ownerId } : null)
}

/** 引用字段自由形状：字符串走 redactText，对象敏感键整值掩码（复用 redact 的键名表）。 */
function sanitizeRef(value) {
  if (typeof value === 'string') return redactText(value)
  if (value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((item) => sanitizeRef(item))
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) return value
  const out = {}
  for (const [key, item] of Object.entries(value)) {
    out[key] = isSensitiveKey(key) ? REDACT_MASK : sanitizeRef(item)
  }
  return out
}

function memoryOf(db) {
  if (!db.memory || typeof db.memory !== 'object') db.memory = { recent: {}, summaries: [], experiences: [] }
  const m = db.memory
  if (!m.recent || typeof m.recent !== 'object' || Array.isArray(m.recent)) m.recent = {}
  if (!Array.isArray(m.summaries)) m.summaries = []
  if (!Array.isArray(m.experiences)) m.experiences = []
  return m
}

/**
 * @param {{ store?: any, clock?: any, ctx?: any }} [deps]
 */
export function createMemory(deps = {}) {
  return {
    async appendRecent(scopeKey, entry) {
      requireReady(deps, 'memory.appendRecent')
      const scope = scopeKeyOf(scopeKey)
      const e = entry && typeof entry === 'object' ? entry : {}
      const kind = e.kind === undefined || e.kind === null || e.kind === '' ? 'note' : e.kind
      if (typeof kind !== 'string' || kind.length > 32 || CTRL.test(kind)) throw bad('记录类型无效。')
      if (typeof e.text !== 'string' || !e.text.trim()) throw bad('记录内容不能为空。')
      if (e.text.length > RECENT_TEXT_MAX) throw bad('记录内容过长。')
      const now = deps.clock.now()
      const ownerId = ownerIdOf(e.ownerId, { optional: true })
      // fix8 N-4：先脱敏再按 200 码点截断（脱敏会膨胀，不能先截原文；截断也不切代理对）。
      const redacted = redactText(e.text, ownerId ? { ownerId } : null)
      const points = Array.from(redacted)
      const text = points.length > 200 ? `${points.slice(0, 199).join('').replace(/\s+$/, '')}…` : redacted
      const row = { at: atOf(e.at, now), kind: kind.trim(), text }
      if (e.ref !== undefined) row.ref = sanitizeRef(cloneSafe(e.ref, '引用'))
      await deps.store.transact((db) => {
        const m = memoryOf(db)
        const list = Array.isArray(m.recent[scope]) ? m.recent[scope] : (m.recent[scope] = [])
        list.push(row)
        if (list.length > RECENT_MAX) list.splice(0, list.length - RECENT_MAX)
      })
    },

    async recent(scopeKey, limit = 20) {
      requireReady(deps, 'memory.recent')
      const scope = scopeKeyOf(scopeKey)
      const n = clampLimit(limit, 20, RECENT_MAX)
      const snap = deps.store.snapshot()
      const list = snap?.memory?.recent?.[scope]
      if (!Array.isArray(list)) return []
      return structuredClone(list.slice(-n))
    },

    async rememberExperience(entry) {
      requireReady(deps, 'memory.rememberExperience')
      const e = entry && typeof entry === 'object' ? entry : {}
      const ownerId = ownerIdOf(e.ownerId, { optional: true })
      const row = {
        at: atOf(e.at, deps.clock.now()),
        ownerId,
        site: normalizeSite(e.site),
        scopeKey: scopeKeyOf(e.scopeKey),
        url: optionalText(e.url, '链接', 2048),
        title: optionalText(e.title, '标题', 300),
        summary: optionalText(e.summary, '摘要', EXPERIENCE_TEXT_MAX),
      }
      const opts = ownerId ? { ownerId } : null
      row.url = redactText(row.url, opts)
      row.title = redactText(row.title, opts)
      row.summary = redactText(row.summary, opts)
      await deps.store.transact((db) => {
        const m = memoryOf(db)
        m.experiences.push(row)
        if (m.experiences.length > EXPERIENCE_MAX) m.experiences.splice(0, m.experiences.length - EXPERIENCE_MAX)
      })
    },

    async experiences(filter = {}) {
      requireReady(deps, 'memory.experiences')
      const f = filter && typeof filter === 'object' ? filter : {}
      const ownerId = f.ownerId === undefined ? undefined : ownerIdOf(f.ownerId, { optional: true })
      const site = f.site === undefined ? undefined : normalizeSite(f.site, { optional: true })
      const scopeKey = f.scopeKey === undefined ? undefined : scopeKeyOf(f.scopeKey)
      const n = clampLimit(f.limit, 20, EXPERIENCE_MAX)
      const snap = deps.store.snapshot()
      const list = Array.isArray(snap?.memory?.experiences) ? snap.memory.experiences : []
      const matched = list.filter((row) => {
        if (!row) return false
        if (ownerId !== undefined && (row.ownerId ?? null) !== ownerId) return false
        if (site !== undefined && row.site !== site) return false
        if (scopeKey !== undefined && row.scopeKey !== scopeKey) return false
        return true
      })
      return structuredClone(matched.slice(-n))
    },

    async getSharedSummary(ownerId) {
      requireReady(deps, 'memory.getSharedSummary')
      const owner = ownerIdOf(ownerId)
      const snap = deps.store.snapshot()
      const rows = snap?.memory?.summaries
      if (!Array.isArray(rows)) return ''
      const hit = rows.find((r) => r && r.ownerId === owner)
      return hit ? String(hit.text ?? '') : ''
    },

    async setSharedSummary(ownerId, text) {
      requireReady(deps, 'memory.setSharedSummary')
      const owner = ownerIdOf(ownerId)
      if (typeof text !== 'string') throw bad('共享摘要无效。')
      const clean = sanitizeSummary(text, owner)
      if (clean.length > SUMMARY_MAX) throw bad('共享摘要过长。')
      const at = deps.clock.now()
      await deps.store.transact((db) => {
        const m = memoryOf(db)
        const idx = m.summaries.findIndex((r) => r && r.ownerId === owner)
        if (!clean.trim()) {
          if (idx >= 0) m.summaries.splice(idx, 1)
          return
        }
        const row = { ownerId: owner, text: clean, at }
        if (idx >= 0) m.summaries[idx] = row
        else m.summaries.push(row)
      })
    },

    async buildContext(input = {}) {
      requireReady(deps, 'memory.buildContext')
      const i = input && typeof input === 'object' ? input : {}
      const scope = scopeKeyOf(i.scopeKey)
      const owner = ownerIdOf(i.ownerId, { optional: true })
      // 群友/陌生人（无已核验 ownerId）只拿空壳，绝不带任何主人的摘要、上下文或经历
      if (!owner) return { summary: '', recent: [], experiences: [], longTermQuery: null }
      const n = clampLimit(i.limit, 20, RECENT_MAX)
      const snap = deps.store.snapshot()
      const rows = Array.isArray(snap?.memory?.summaries) ? snap.memory.summaries : []
      const summary = rows.find((r) => r && r.ownerId === owner)?.text ?? ''
      const recentList = snap?.memory?.recent?.[scope]
      const recent = Array.isArray(recentList) ? recentList.slice(-n) : []
      const allExp = Array.isArray(snap?.memory?.experiences) ? snap.memory.experiences : []
      const experiences = allExp.filter((row) => row && (row.ownerId ?? null) === owner).slice(-n)
      return {
        summary: String(summary),
        recent: structuredClone(recent),
        experiences: structuredClone(experiences),
        // 只是给调用方去宿主记忆服务检索的描述，不复制、不直读宿主记忆库
        longTermQuery: {
          ownerId: owner,
          scopeKey: scope,
          query: '该绑定主人的长期偏好与记忆（仅由宿主记忆服务检索）',
        },
      }
    },
  }
}
