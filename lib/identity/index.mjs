/**
 * 跨平台身份关联（归属：identity，W3；A03）。
 * 绑定必须由主人发起并经平台侧确认（B 站发码/站内信等，具体以真实接口为准）；
 * 只有显式绑定成功的平台账号才与主人共享记忆，未确认一律按陌生人隔离。
 * 绑定记录写 fish.json 的 identities；不存 cookie。
 *
 * 写入命名空间 identities：
 *   owners   string[]  当前有生效绑定的 ownerId（由 bindings 推导，不单独维护业务含义）
 *   bindings { ownerId, site, accountId, at, method }[]
 *   pending  { ownerId, site, accountId, codeHash, issuedAt, expiresAt, attempts }[]（一次性绑定码，只存哈希）
 */
import { randomInt } from 'node:crypto'
import { FishError, ERROR_CODES, notImplemented } from '../core/errors.mjs'
import { hashText } from '../core/ids.mjs'

export const BIND_CODE_TTL_MS = 10 * 60 * 1000
export const BIND_CODE_MAX_ATTEMPTS = 5
const BIND_METHOD = 'bind-code'
const MAX_ID_LEN = 128
const MAX_PENDING = 200

function normalizeSite(value) {
  const s = String(value ?? '').trim().toLowerCase()
  if (s === 'bili' || s === 'bilibili') return 'bili'
  if (s === 'douyin') return 'douyin'
  return null
}

function idText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string') return ''
  const s = value.trim()
  if (!s || s.length > MAX_ID_LEN || /[\u0000-\u001f\u007f]/.test(s)) return ''
  return s
}

function bindingInput(input) {
  const i = input && typeof input === 'object' ? input : {}
  const ownerId = idText(i.ownerId)
  const site = normalizeSite(i.site)
  const accountId = idText(i.accountId)
  if (!ownerId) throw new FishError(ERROR_CODES.INVALID_INPUT, '主人身份无效。')
  if (!site) throw new FishError(ERROR_CODES.INVALID_INPUT, '仅支持绑定 B 站或抖音账号。')
  if (!accountId) throw new FishError(ERROR_CODES.INVALID_INPUT, '平台账号无效。')
  return { ownerId, site, accountId }
}

function codeText(value) {
  const code = typeof value === 'string' || typeof value === 'number' ? String(value).trim() : ''
  if (!/^\d{6}$/.test(code)) throw new FishError(ERROR_CODES.INVALID_INPUT, '绑定码格式不正确。')
  return code
}

function ensureIdentities(db) {
  if (!db.identities || typeof db.identities !== 'object') db.identities = { owners: [], bindings: [] }
  const ids = db.identities
  if (!Array.isArray(ids.bindings)) ids.bindings = []
  if (!Array.isArray(ids.pending)) ids.pending = []
  if (!Array.isArray(ids.owners)) ids.owners = []
  return ids
}

function syncOwners(ids) {
  const seen = []
  for (const b of ids.bindings) {
    if (b && typeof b.ownerId === 'string' && !seen.includes(b.ownerId)) seen.push(b.ownerId)
  }
  ids.owners = seen
}

/** 设置页里直接填的主人站内号（biliOwner / douyinOwner，可用逗号或空格隔开多个，如抖音数字 uid 和 secUid）。 */
export function configOwnerIds(config, site) {
  const c = config && typeof config === 'object' ? config : {}
  const raw = site === 'bili' ? c.biliOwner : site === 'douyin' ? c.douyinOwner : ''
  return String(raw ?? '').split(/[\s,，]+/).map(idText).filter(Boolean)
}

/**
 * @param {{ store?: any, clock?: any, accounts?: any, audit?: any, config?: any, bindTtlMs?: number }} [deps]
 */
export function createIdentity(deps = {}) {
  const configOwner = (site, id) => configOwnerIds(deps.config, site).includes(id)
  const configOwnerId = () => idText(deps.config?.owner) || 'owner'
  function ready(where) {
    if (!deps.store || typeof deps.store.transact !== 'function' || typeof deps.store.snapshot !== 'function') {
      throw notImplemented(where)
    }
    if (!deps.clock || typeof deps.clock.now !== 'function') throw notImplemented(where)
  }

  async function audit(event) {
    try {
      if (deps.audit && typeof deps.audit.record === 'function') await deps.audit.record(event)
    } catch {
      // 审计不可用不阻断绑定主流程
    }
  }

  function ttlMs() {
    const n = Number(deps.bindTtlMs)
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : BIND_CODE_TTL_MS
  }

  return {
    async issueBindCode(input) {
      ready('identity.issueBindCode')
      const i = bindingInput(input)
      const now = deps.clock.now()
      const ttl = ttlMs()
      return deps.store.transact((db) => {
        const ids = ensureIdentities(db)
        // 清掉已过期与同一绑定目标的旧码：同一时刻同一目标只有一个有效码
        ids.pending = ids.pending.filter((p) => p && p.expiresAt > now)
        ids.pending = ids.pending.filter((p) => !(p.ownerId === i.ownerId && p.site === i.site && p.accountId === i.accountId))
        let code = ''
        for (let n = 0; n < 20; n++) {
          code = String(randomInt(0, 1_000_000)).padStart(6, '0')
          if (!ids.pending.some((p) => p.codeHash === hashText(code))) break
        }
        const record = {
          ownerId: i.ownerId,
          site: i.site,
          accountId: i.accountId,
          codeHash: hashText(code),
          issuedAt: now,
          expiresAt: now + ttl,
          attempts: 0,
        }
        ids.pending.push(record)
        if (ids.pending.length > MAX_PENDING) ids.pending = ids.pending.slice(-MAX_PENDING)
        return { code, expiresAt: record.expiresAt }
      })
    },

    async confirmBind(input) {
      ready('identity.confirmBind')
      const i = bindingInput(input)
      const code = codeText(input?.code)
      const now = deps.clock.now()
      const outcome = await deps.store.transact((db) => {
        const ids = ensureIdentities(db)
        const sameTarget = ids.pending.filter(
          (p) => p && p.ownerId === i.ownerId && p.site === i.site && p.accountId === i.accountId,
        )
        const rec = sameTarget.find((p) => p.codeHash === hashText(code))
        if (!rec) {
          // 记一次错误尝试；连续错满上限即作废，防短码被穷举
          const active = sameTarget
            .filter((p) => p.expiresAt > now)
            .sort((a, b) => Number(b.issuedAt) - Number(a.issuedAt))[0]
          if (active) {
            active.attempts = Number(active.attempts || 0) + 1
            if (active.attempts >= BIND_CODE_MAX_ATTEMPTS) {
              ids.pending = ids.pending.filter((p) => p !== active)
            }
          }
          return { error: { code: ERROR_CODES.INVALID_INPUT, message: '绑定码不正确或已失效，请重新生成。' } }
        }
        if (Number(rec.expiresAt) <= now) {
          ids.pending = ids.pending.filter((p) => p !== rec)
          return { error: { code: ERROR_CODES.EXPIRED, message: '绑定码已过期，请重新生成。' } }
        }
        const existing = ids.bindings.find((b) => b && b.site === i.site && b.accountId === i.accountId)
        if (existing && existing.ownerId !== i.ownerId) {
          ids.pending = ids.pending.filter((p) => p !== rec)
          return { error: { code: ERROR_CODES.CONFLICT, message: '该平台账号已绑定其他主人，请先解除原绑定。' } }
        }
        ids.pending = ids.pending.filter((p) => p !== rec)
        if (!existing) {
          ids.bindings.push({ ownerId: i.ownerId, site: i.site, accountId: i.accountId, at: now, method: BIND_METHOD })
        }
        syncOwners(ids)
        return { ok: true }
      })
      // store 会把返回值按 JSON 克隆，错误只传普通字段，回到外层再还原 FishError
      if (outcome && outcome.error) throw new FishError(outcome.error.code, outcome.error.message)
      await audit({ event: 'identity.bind.confirmed', at: now, ownerId: i.ownerId, site: i.site, accountId: i.accountId })
      return { ok: true }
    },

    async revokeBind(input) {
      ready('identity.revokeBind')
      const i = bindingInput(input)
      const now = deps.clock.now()
      const removed = await deps.store.transact((db) => {
        const ids = ensureIdentities(db)
        const before = ids.bindings.length
        ids.bindings = ids.bindings.filter(
          (b) => !(b && b.ownerId === i.ownerId && b.site === i.site && b.accountId === i.accountId),
        )
        ids.pending = ids.pending.filter(
          (p) => !(p && p.ownerId === i.ownerId && p.site === i.site && p.accountId === i.accountId),
        )
        syncOwners(ids)
        return ids.bindings.length < before
      })
      if (removed) {
        await audit({ event: 'identity.bind.revoked', at: now, ownerId: i.ownerId, site: i.site, accountId: i.accountId })
      }
      return { removed }
    },

    async resolve(input) {
      ready('identity.resolve')
      const site = normalizeSite(input?.platform)
      const userId = idText(input?.userId)
      if (!site || !userId) return { ownerId: null, role: 'stranger' }
      const snap = deps.store.snapshot()
      const bindings = snap?.identities?.bindings
      const hit = Array.isArray(bindings)
        ? bindings.find((b) => b && b.site === site && b.accountId === userId)
        : null
      if (hit) return { ownerId: hit.ownerId, role: 'owner' }
      return configOwner(site, userId) ? { ownerId: configOwnerId(), role: 'owner' } : { ownerId: null, role: 'stranger' }
    },

    async isOwnerAccount(input) {
      ready('identity.isOwnerAccount')
      const site = normalizeSite(input?.site)
      const accountId = idText(input?.accountId)
      if (!site || !accountId) return false
      const snap = deps.store.snapshot()
      const bindings = snap?.identities?.bindings
      return (Array.isArray(bindings) && bindings.some((b) => b && b.site === site && b.accountId === accountId)) || configOwner(site, accountId)
    },

    async linkedAccounts(ownerId) {
      ready('identity.linkedAccounts')
      const owner = idText(ownerId)
      if (!owner) throw new FishError(ERROR_CODES.INVALID_INPUT, '主人身份无效。')
      const snap = deps.store.snapshot()
      const bindings = snap?.identities?.bindings
      if (!Array.isArray(bindings)) return []
      return bindings
        .filter((b) => b && b.ownerId === owner)
        .sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
        .map((b) => ({ site: b.site, accountId: b.accountId, at: Number(b.at || 0) }))
    },
  }
}
