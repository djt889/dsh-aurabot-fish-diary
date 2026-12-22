/**
 * 权限与配额（归属：policy，W3；A08）。
 * 路线 (b)：宿主 tools 特性继续做粗总闸；本模块在鱼游记内部按 host 等级
 * （session.authority 1..5）+ 场景 + 每人/每群日配额做细粒度控制。
 * 主人私聊：owner(who) 为真直接放行，不计数、不占并发锁；其私有记忆与审批永不下群。
 * 群内非主人：查询/搜索/申请三类能力分别按 groupQueryRank/groupSearchRank/
 * groupRequestRank 门槛；搜索与看视频计个人 + 群日配额并占查询并发锁。
 * 分类：'owner' | 'member'（已授权群内且达门槛）| 'stranger'。
 *
 * 写入命名空间 usage：{ [北京时间日]: { ['u:'+短键]: {search,view,request}, ['g:'+短键]: {...}, ['q:'+短键]: {...,request} } }
 * 只存当日桶；换日自动重置。键用短哈希，不落平台账号原文。
 */
import { FishError, ERROR_CODES, notImplemented } from '../core/errors.mjs'
import { shortKey } from '../core/ids.mjs'
import { configOwnerIds } from '../identity/index.mjs'
import { createClock } from '../core/clock.mjs'

export const CAPABILITIES = Object.freeze({
  QUERY: 'query',
  SEARCH: 'search',
  REQUEST: 'request',
  VIEW: 'view',
  OWNER: 'owner',
})

export const QUERY_COOLDOWN_MS = 1500

const MSG_STRANGER = '仅限已绑定的主人私聊或授权群。'
const MSG_RANK = '当前等级暂不可用该工具。'
const MSG_OWNER_ONLY = '该工具仅限绑定主人私聊。'
const MSG_CLOSED = '该功能暂未开放。'
const MSG_REQUEST = '今日申请已达上限，请明日再试。'
const MSG_BUSY = '当前查询较多，请稍后再试。'
const MSG_COOLDOWN = '查询太快，请稍后再试。'

const QUOTAS = {
  search: {
    dailyKey: 'searchDaily',
    dailyDefault: 3,
    dailyMax: 30,
    groupKey: 'searchGroupDaily',
    groupDefault: 10,
    groupMax: 100,
    personalReason: '今日搜索次数已用完，请明天再来。',
    groupReason: '本群今日搜索次数已用完，请明天再来。',
  },
  view: {
    dailyKey: 'viewDaily',
    dailyDefault: 5,
    dailyMax: 50,
    groupKey: 'viewGroupDaily',
    groupDefault: 20,
    groupMax: 200,
    personalReason: '今日看视频次数已用完，请明天再来。',
    groupReason: '本群今日看视频次数已用完，请明天再来。',
  },
  request: {
    dailyKey: 'requests',
    dailyDefault: 5,
    dailyMax: 30,
    groupKey: null,
    groupDefault: 0,
    groupMax: 0,
    personalReason: MSG_REQUEST,
    groupReason: MSG_REQUEST,
  },
}

const KIND_CAPS = { search: CAPABILITIES.SEARCH, view: CAPABILITIES.VIEW, request: CAPABILITIES.REQUEST }

function normalizePlatform(value) {
  const p = String(value ?? '').trim().toLowerCase()
  if (p === 'bili' || p === 'bilibili') return 'bili'
  if (p === 'douyin') return 'douyin'
  return p
}

function idText(value) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string') return ''
  const s = value.trim()
  if (!s || s.length > 128 || /[\u0000-\u001f\u007f]/.test(s)) return ''
  return s
}

function intValue(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

function intOf(value, min, max, fallback = 0) {
  return intValue(value, fallback, min, max)
}

function quotaKeys(actor, kind) {
  const platform = String(actor.platform ?? 'qq').trim().toLowerCase() || 'qq'
  const userId = String(actor.userId ?? '')
  const groupId = String(actor.groupId ?? '')
  const keys = {
    user: 'u:' + shortKey('user', platform, userId),
    group: groupId ? 'g:' + shortKey('group', platform, groupId) : null,
    request: 'q:' + shortKey('user-group', platform, groupId, userId),
  }
  return keys
}

/**
 * @param {{ config?: any, store?: any, clock?: any, bus?: any, audit?: any, identity?: any, cooldownMs?: number }} [deps]
 */
export function createPolicy(deps = {}) {
  let busy = false
  let lastFinishedAt = null
  // 注入的 clock 只需 now()；day() 这里统一按北京时间派生（兼容 tests/helpers/fakeClock）
  const clock = deps.clock && typeof deps.clock.now === 'function' ? createClock(deps.clock.now) : null

  const config = () => (deps.config && typeof deps.config === 'object' ? deps.config : {})

  function ready(where) {
    if (!deps.store || typeof deps.store.transact !== 'function' || typeof deps.store.snapshot !== 'function') {
      throw notImplemented(where)
    }
    if (!clock) throw notImplemented(where)
  }

  function cooldownMs() {
    const n = Number(deps.cooldownMs)
    return Number.isFinite(n) && n >= 0 ? Math.trunc(n) : QUERY_COOLDOWN_MS
  }

  function configuredMessagingPlatform() {
    const p = String(config().platform ?? 'qq').trim().toLowerCase()
    return p || 'qq'
  }

  function isMessagingPlatform(platform) {
    if (!platform) return false
    if (platform === 'bili' || platform === 'douyin') return false
    return platform === 'qq' || platform === configuredMessagingPlatform()
  }

  function groupList() {
    const groups = config().groups
    if (!Array.isArray(groups)) return []
    return groups.map((g) => String(g).trim()).filter(Boolean)
  }

  function groupAllowed(groupId) {
    const gid = String(groupId ?? '').trim()
    return !!gid && groupList().includes(gid)
  }

  function ranks() {
    const c = config()
    return {
      query: intValue(c.groupQueryRank, 1, 0, 5),
      search: intValue(c.groupSearchRank, 1, 0, 5),
      request: intValue(c.groupRequestRank, 1, 0, 5),
    }
  }

  function findBinding(site, accountId) {
    try {
      const snap = deps.store.snapshot()
      const bindings = snap?.identities?.bindings
      if (!Array.isArray(bindings)) return null
      return bindings.find((b) => b && b.site === site && String(b.accountId) === accountId) || null
    } catch {
      // 读不到绑定快照时按未绑定处理（失败关闭），不误放成主人
      return null
    }
  }

  function classify(meta) {
    ready('policy.classify')
    const m = meta && typeof meta === 'object' ? meta : {}
    const platform = normalizePlatform(m.platform)
    const userId = idText(m.userId)
    const gid =
      m.groupId !== undefined && m.groupId !== null && String(m.groupId).trim() !== ''
        ? String(m.groupId).trim()
        : undefined
    const authority = intOf(m.authority, 0, 5, 0)
    const claimedOwner = idText(m.ownerId)
    if (gid !== undefined) {
      // 群内一律按群友口径：主人发言也不豁免
      const role = isMessagingPlatform(platform) && userId && authority >= 1 && groupAllowed(gid) ? 'member' : 'stranger'
      return { role, userId, groupId: gid, authority }
    }
    if (!userId) return { role: 'stranger', userId, authority }
    if (platform === 'bili' || platform === 'douyin') {
      const binding = findBinding(platform, userId) || configOwnerIds(config(), platform).includes(userId)
      return { role: binding ? 'owner' : 'stranger', userId, authority }
    }
    if (isMessagingPlatform(platform)) {
      if (authority !== 5) return { role: 'stranger', userId, authority }
      const configured = idText(config().owner)
      // 配置了主人 QQ 号时只认它；未配置 QQ 号时信任调用方已核验的 ownerId
      const isOwner = configured ? userId === configured : !!claimedOwner
      return { role: isOwner ? 'owner' : 'stranger', userId, authority }
    }
    return { role: 'stranger', userId, authority }
  }

  function actorOf(actor) {
    if (actor && typeof actor === 'object' && typeof actor.role === 'string') return actor
    return classify(actor || {})
  }

  function validCapability(capability) {
    return Object.values(CAPABILITIES).includes(capability)
  }

  function requiredRank(capability) {
    const r = ranks()
    if (capability === CAPABILITIES.QUERY || capability === CAPABILITIES.VIEW) return r.query
    if (capability === CAPABILITIES.SEARCH) return r.search
    if (capability === CAPABILITIES.REQUEST) return r.request
    return 0
  }

  function allowed(actor, capability) {
    ready('policy.allowed')
    const a = actorOf(actor)
    if (!a || typeof a.role !== 'string') return false
    if (!validCapability(capability)) return false
    if (capability === CAPABILITIES.OWNER) return a.role === 'owner'
    if (a.role === 'owner') return true
    if (a.role !== 'member') return false
    if (!a.groupId || !groupAllowed(a.groupId)) return false
    const authority = intOf(a.authority, 0, 5, 0)
    if (authority < 1) return false
    const need = requiredRank(capability)
    return need >= 1 && authority >= need
  }

  function emitBlocked(actor, capability, message) {
    try {
      if (deps.bus && typeof deps.bus.emit === 'function') {
        deps.bus.emit('policy.blocked', { capability: capability, role: actor.role, at: clock.now() })
      }
    } catch {
      // 事件总线异常不影响权限判定
    }
  }

  function guardMessage(actor, capability) {
    if (capability === CAPABILITIES.OWNER) return MSG_OWNER_ONLY
    if (!validCapability(capability)) {
      return actor.role === 'owner' ? MSG_RANK : MSG_STRANGER
    }
    if (actor.role === 'member' && actor.groupId && groupAllowed(actor.groupId)) return MSG_RANK
    return MSG_STRANGER
  }

  function guard(actor, capability) {
    ready('policy.guard')
    const a = actorOf(actor)
    if (allowed(a, capability)) return
    const message = guardMessage(a, capability)
    emitBlocked(a, capability, message)
    throw new FishError(ERROR_CODES.FORBIDDEN, message, { capability: capability, role: a.role })
  }

  async function consume(kind, actor) {
    ready('policy.consume')
    const qu = QUOTAS[kind]
    if (!qu) throw new FishError(ERROR_CODES.INVALID_INPUT, '未知的配额类型。')
    const a = actorOf(actor)
    if (a.role === 'owner') return { allowed: true }
    const capability = KIND_CAPS[kind]
    if (!allowed(a, capability)) return { allowed: false, reason: guardMessage(a, capability) }
    const c = config()
    const daily = intValue(c[qu.dailyKey], qu.dailyDefault, 0, qu.dailyMax)
    const groupDaily = qu.groupKey ? intValue(c[qu.groupKey], qu.groupDefault, 0, qu.groupMax) : Infinity
    if (daily <= 0 || groupDaily <= 0) return { allowed: false, reason: MSG_CLOSED }
    const day = clock.day()
    const keys = quotaKeys(a, kind)
    return deps.store.transact((db) => {
      if (!db.usage || typeof db.usage !== 'object' || Array.isArray(db.usage)) db.usage = {}
      let bucket = db.usage[day]
      if (!bucket || typeof bucket !== 'object' || Array.isArray(bucket)) {
        bucket = {}
      }
      // 只保留当日桶：跨日自然重置，旧日计数不堆积
      db.usage = { [day]: bucket }
      const countOf = (key, field) => {
        const row = key && bucket[key]
        const n = Number(row?.[field] ?? 0)
        return Number.isFinite(n) && n > 0 ? n : 0
      }
      const bump = (key, field) => {
        if (!bucket[key] || typeof bucket[key] !== 'object') bucket[key] = { search: 0, view: 0, request: 0 }
        bucket[key][field] = Number(bucket[key][field] || 0) + 1
      }
      if (kind === 'request') {
        const used = countOf(keys.request, 'request')
        if (used >= daily) return { allowed: false, reason: qu.personalReason }
        bump(keys.request, 'request')
        return { allowed: true, remaining: daily - used - 1 }
      }
      if (!keys.group) return { allowed: false, reason: MSG_STRANGER }
      const usedUser = countOf(keys.user, kind)
      const usedGroup = countOf(keys.group, kind)
      if (usedUser >= daily) return { allowed: false, reason: qu.personalReason }
      if (usedGroup >= groupDaily) return { allowed: false, reason: qu.groupReason }
      bump(keys.user, kind)
      bump(keys.group, kind)
      return {
        allowed: true,
        remaining: Math.max(0, Math.min(daily - usedUser - 1, groupDaily - usedGroup - 1)),
      }
    })
  }

  async function peek(actor) {
    ready('policy.peek')
    const a = actorOf(actor)
    if (a.role !== 'member') return { search: 0, view: 0, request: 0 }
    const day = clock.day()
    const snap = deps.store.snapshot()
    const bucket = snap?.usage?.[day]
    const countOf = (key, field) => {
      const row = key && bucket && typeof bucket === 'object' ? bucket[key] : null
      const n = Number(row?.[field] ?? 0)
      return Number.isFinite(n) && n > 0 ? n : 0
    }
    const keys = quotaKeys(a, 'search')
    return {
      search: countOf(keys.user, 'search'),
      view: countOf(keys.user, 'view'),
      request: countOf(keys.request, 'request'),
    }
  }

  async function refund(kind, a) {
    const day = clock.day()
    const keys = quotaKeys(a, kind)
    await deps.store.transact((db) => {
      const bucket = db.usage?.[day]
      if (!bucket || typeof bucket !== 'object') return
      const drop = (key, field) => {
        if (!key || !bucket[key] || typeof bucket[key] !== 'object') return
        const n = Number(bucket[key][field] || 0)
        if (n > 0) bucket[key][field] = n - 1
      }
      if (kind === 'request') drop(keys.request, 'request')
      else {
        drop(keys.user, kind)
        drop(keys.group, kind)
      }
    })
  }

  async function withQuerySlot(task, opts) {
    ready('policy.withQuerySlot')
    if (typeof task !== 'function') throw new FishError(ERROR_CODES.INVALID_INPUT, '缺少要执行的任务。')
    const o = opts && typeof opts === 'object' ? opts : {}
    const kind = o.kind
    if (kind !== 'search' && kind !== 'view') throw new FishError(ERROR_CODES.INVALID_INPUT, '未知的查询类型。')
    const a = actorOf(o.actor)
    if (a.role === 'owner') return await task()
    guard(a, KIND_CAPS[kind])
    const now = clock.now()
    if (busy) throw new FishError(ERROR_CODES.BUSY, MSG_BUSY)
    if (lastFinishedAt !== null && now - lastFinishedAt < cooldownMs()) {
      throw new FishError(ERROR_CODES.COOLDOWN, MSG_COOLDOWN)
    }
    busy = true
    let ran = false
    try {
      const r = await consume(kind, a)
      if (!r.allowed) throw new FishError(ERROR_CODES.QUOTA_EXCEEDED, r.reason || MSG_CLOSED)
      ran = true
      try {
        return await task()
      } catch (error) {
        try {
          await refund(kind, a)
        } catch {
          // 回滚失败不掩盖原始错误
        }
        throw error
      }
    } finally {
      busy = false
      if (ran) lastFinishedAt = clock.now()
    }
  }

  return {
    classify,
    allowed,
    guard,
    consume,
    peek,
    withQuerySlot,
  }
}
