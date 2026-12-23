/**
 * 社交关系与互动账本（归属：social，W11；功能 C19，配合 C06/C08/C10/C12/C16/C17）。
 *
 * 账本只写 fish.json 的 `social` 命名空间（经 store.transact），结构在 emptyFishV2 的
 * `{ follows, likes, favorites, relations }` 基础上增加本模块自用的子键：
 *   events[]      成功的互动轨迹（有界，最多 500 条；只存必要字段）
 *   preferences{} 主人「不喜欢」的偏好（持久化）
 *   coins{}       投币记录（每个视频最近一次投币数）
 *   comments{}    评论/回复回执索引（不存正文全文，只留 ≤120 字预览）
 *   danmaku{}     弹幕回执索引
 *   recommends{}  「推荐过」的本地记录
 *
 * 入账规则：
 * - 只记成功（done）的动作；unknown / failed / rejected 等假事件一律忽略。
 * - 同一个 jobId / receiptId / 显式 id 只入账一次（幂等去重）。
 * - 按 ownerId + site 严格隔离；查询与摘要都要求 ownerId。
 * - 不存 cookie、token、私信原文；评论文本只留脱敏后的短预览。
 *
 * 接线：createSocial({ store, clock, bus, config })；若宿主没传 bus，可稍后显式调用
 * social.attach(bus) 订阅 job.done，或用 social.record(...) / social.recordFromJob(job)。
 */
import { FishError, ERROR_CODES } from '../core/errors.mjs'
import { redactText } from '../notify/redact.mjs'

export const SOCIAL_KINDS = Object.freeze([
  'follow', 'unfollow', 'like', 'favorite', 'comment', 'replyComment', 'coin', 'danmaku', 'dislike', 'recommend', 'collectSticker',
])

const MAX_EVENTS = 500
const MAX_TEXT = 120

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function str(v, max = 200) {
  if (v === undefined || v === null) return ''
  const s = typeof v === 'string' ? v : (typeof v === 'number' && Number.isFinite(v) ? String(v) : '')
  return s.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function normKind(raw) {
  const k = str(raw, 40)
  if (k === 'reply') return 'replyComment'
  return SOCIAL_KINDS.includes(k) ? k : ''
}

function normSite(raw) {
  return str(raw, 32).toLowerCase()
}

function normAt(raw, fallback = 0) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n < 0) return fallback
  return Math.floor(n)
}

/** 脱敏短预览：去控制字符、折叠空白、截断到 120 字，并把明显的凭据样式隐去。 */
export function sanitizePreview(raw) {
  if (raw === undefined || raw === null) return ''
  let s = typeof raw === 'string' ? raw : (typeof raw === 'number' ? String(raw) : '')
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()
  return redactText(s).slice(0, MAX_TEXT)
}

/** 安全展示名：去掉控制字符、限长；凭据同口径复用 redactText。 */
function safeLabel(raw, max = 40) {
  return str(redactText(str(raw, 10000)), max)
}

function keyOf(ownerId, site, targetId) {
  return `${ownerId}|${site}|${targetId}`
}

/** 只保留来源里安全的两个字段（platform + 展示名），不保留任何聊天/用户 ID。 */
function sanitizeOrigin(raw) {
  if (!raw) return null
  if (typeof raw === 'string') {
    const label = safeLabel(raw, 40)
    return label ? { platform: '', label } : null
  }
  if (!isObj(raw)) return null
  const platform = normSite(raw.platform ?? raw.site ?? raw.channel ?? '')
  const label = safeLabel(raw.label ?? raw.nickname ?? raw.name ?? raw.displayName ?? raw.title ?? raw.alias ?? '', 40)
  if (!platform && !label) return null
  return { platform, label }
}

function defaultSocial() {
  return { follows: {}, likes: {}, favorites: {}, relations: {} }
}

function socialOf(db) {
  if (!isObj(db.social)) db.social = defaultSocial()
  const s = db.social
  for (const k of ['follows', 'likes', 'favorites', 'relations', 'preferences', 'coins', 'comments', 'danmaku', 'recommends']) {
    if (!isObj(s[k])) s[k] = {}
  }
  if (!Array.isArray(s.events)) s.events = []
  return s
}

function readOnlySocial(db) {
  const s = isObj(db) && isObj(db.social) ? db.social : {}
  const obj = (k) => (isObj(s[k]) ? s[k] : {})
  return {
    follows: obj('follows'), likes: obj('likes'), favorites: obj('favorites'), relations: obj('relations'),
    preferences: obj('preferences'), coins: obj('coins'), comments: obj('comments'), danmaku: obj('danmaku'),
    recommends: obj('recommends'), events: Array.isArray(s.events) ? s.events : [],
  }
}

function publicEvent(e) {
  const out = {
    id: e.id,
    ownerId: e.ownerId,
    site: e.site,
    kind: e.kind,
    targetId: e.targetId,
    targetName: e.targetName || '',
    at: e.at,
    source: e.source || 'manual',
  }
  for (const k of ['receiptId', 'jobId', 'requestId', 'folderId', 'coins', 'contentPreview', 'requestedBy']) {
    if (e[k] !== undefined && e[k] !== null && e[k] !== '') out[k] = e[k]
  }
  return out
}

/**
 * @param {{ store?: any, clock?: any, bus?: any, config?: any, ownerId?: string }} [deps]
 */
export function createSocial(deps = {}) {
  const store = deps.store
  const clock = deps.clock
  const config = deps.config
  let seq = 0
  let attachedBus = null
  let detach = null

  const now = () => {
    const t = Number(clock?.now?.())
    return Number.isFinite(t) && t > 0 ? Math.floor(t) : Date.now()
  }
  const nextId = () => `soc_${now().toString(36)}_${(++seq).toString(36)}`

  function hasStore() {
    return !!store && (typeof store.transact === 'function' || typeof store.load === 'function' || typeof store.snapshot === 'function')
  }

  async function readDb() {
    if (!hasStore()) return null
    try {
      if (typeof store.load === 'function') return await store.load()
      if (typeof store.snapshot === 'function') return store.snapshot()
    } catch { /* 读取失败按无数据处理 */ }
    return null
  }

  async function transact(mutator) {
    if (!store || typeof store.transact !== 'function') return { applied: false, value: undefined }
    let out
    await store.transact((db) => {
      out = mutator(db)
      return undefined
    })
    return { applied: true, value: out }
  }

  /** 根据 ownerId 配置回退：deps.ownerId / config.ownerId / config.owner / config.biliOwner。 */
  function defaultOwner() {
    for (const v of [deps.ownerId, config?.ownerId, config?.owner, config?.biliOwner]) {
      const s = str(v, 60)
      if (s) return s
    }
    return ''
  }

  /**
   * 记一条成功的互动。入参：
   * { ownerId?, site, kind, targetId, targetName?, receiptId?, jobId?, requestId?, at?, source?,
   *   folderId?, coins?, contentPreview?, requestedBy?, requesterOrigin?, meta?, id?, status?, state?, ok? }
   * 非 done（status/state 不是 'done'，或 ok===false / uncertain / definitelyNotSent）直接忽略。
   * @returns {Promise<{ok:boolean, recorded:boolean, duplicate?:boolean, reason?:string, event?:any}>}
   */
  async function record(event) {
    if (!isObj(event)) return { ok: false, recorded: false, reason: 'invalid' }
    if (event.status !== undefined && event.status !== 'done') return { ok: true, recorded: false, reason: 'not-done' }
    if (event.state !== undefined && event.state !== 'done') return { ok: true, recorded: false, reason: 'not-done' }
    if (event.ok === false || event.uncertain === true || event.definitelyNotSent === true) {
      return { ok: true, recorded: false, reason: 'not-done' }
    }
    const kind = normKind(event.kind ?? event.action)
    if (!kind) return { ok: false, recorded: false, reason: 'invalid-kind' }
    const ownerId = str(event.ownerId ?? defaultOwner(), 80)
    const site = normSite(event.site)
    const targetId = str(event.targetId, 120)
    if (!ownerId) return { ok: false, recorded: false, reason: 'missing-owner' }
    if (!site) return { ok: false, recorded: false, reason: 'missing-site' }
    if (!targetId) return { ok: false, recorded: false, reason: 'missing-target' }
    if (!hasStore()) return { ok: false, recorded: false, reason: 'no-store' }

    const at = normAt(event.at, now())
    const receiptId = str(event.receiptId ?? event.receipt?.id ?? '', 120)
    const jobId = str(event.jobId ?? '', 120)
    const requestId = str(event.requestId ?? '', 120)
    const targetName = safeLabel(event.targetName ?? '', 60)
    const dedupeKey = str(event.id ?? event.dedupeKey ?? '', 160) ||
      (jobId ? `job:${jobId}:${kind}` : (receiptId ? `receipt:${receiptId}:${kind}:${targetId}` : ''))

    let result = { ok: true, recorded: false }
    const tx = await transact((db) => {
      const s = socialOf(db)
      if (dedupeKey) {
        const found = s.events.find((e) => isObj(e) && e.dedupeKey === dedupeKey)
        if (found) return { ok: true, recorded: false, duplicate: true, event: publicEvent(found) }
      }
      const k = keyOf(ownerId, site, targetId)
      const requestedBy = sanitizeOrigin(event.requestedBy ?? event.requesterOrigin ?? event.origin)
      const folderId = str(event.folderId ?? '', 80)
      const coins = kind === 'coin' ? Number(event.coins ?? event.count) : undefined
      const contentPreview = kind === 'comment' || kind === 'replyComment' || kind === 'danmaku'
        ? sanitizePreview(event.contentPreview ?? event.text ?? '')
        : ''
      const id = nextId()
      const ev = {
        id, dedupeKey, ownerId, site, kind, targetId, targetName, at,
        source: str(event.source ?? 'manual', 40) || 'manual',
      }
      if (receiptId) ev.receiptId = receiptId
      if (jobId) ev.jobId = jobId
      if (requestId) ev.requestId = requestId
      if (folderId) ev.folderId = folderId
      if (kind === 'coin' && Number.isFinite(coins)) ev.coins = Math.max(0, Math.min(2, Math.floor(coins)))
      if (contentPreview) ev.contentPreview = contentPreview
      if (requestedBy) ev.requestedBy = requestedBy
      s.events.push(ev)
      if (s.events.length > MAX_EVENTS) s.events.splice(0, s.events.length - MAX_EVENTS)

      const relKey = k
      const rel = isObj(s.relations[relKey]) ? s.relations[relKey] : null
      const baseRel = rel || { ownerId, site, targetId, targetName, following: false, liked: false, favorited: false, lastActionAt: at }
      if (targetName) baseRel.targetName = targetName
      baseRel.lastActionAt = at
      baseRel.updatedAt = at
      if (receiptId) baseRel.lastReceiptId = receiptId

      const upsertMap = (map, extra) => {
        const prev = isObj(map[k]) ? map[k] : {}
        map[k] = { ...prev, ownerId, site, targetId, targetName: targetName || prev.targetName || '', ...extra, updatedAt: at }
        return map[k]
      }

      switch (kind) {
        case 'follow':
          upsertMap(s.follows, { following: true, at, source: ev.source, ...(receiptId ? { receiptId } : {}), ...(jobId ? { jobId } : {}) })
          baseRel.following = true
          s.relations[relKey] = baseRel
          break
        case 'unfollow':
          upsertMap(s.follows, { following: false, at, lastUnfollowAt: at, source: ev.source, ...(receiptId ? { receiptId } : {}), ...(jobId ? { jobId } : {}) })
          baseRel.following = false
          s.relations[relKey] = baseRel
          break
        case 'like':
          upsertMap(s.likes, { liked: true, at, ...(receiptId ? { receiptId } : {}) })
          baseRel.liked = true
          s.relations[relKey] = baseRel
          break
        case 'favorite':
          upsertMap(s.favorites, { favorited: true, at, ...(folderId ? { folderId } : {}), ...(receiptId ? { receiptId } : {}) })
          baseRel.favorited = true
          if (folderId) baseRel.folderId = folderId
          s.relations[relKey] = baseRel
          break
        case 'comment':
        case 'replyComment': {
          const ck = receiptId ? `${ownerId}|${site}|${receiptId}` : k
          const prev = isObj(s.comments[ck]) ? s.comments[ck] : {}
          s.comments[ck] = {
            ...prev, ownerId, site, targetId, targetName: targetName || prev.targetName || '', kind,
            at, ...(receiptId ? { receiptId } : {}), ...(contentPreview ? { contentPreview } : {}),
            count: (Number(prev.count) || 0) + 1,
          }
          baseRel.commented = true
          if (kind === 'replyComment') baseRel.replied = true
          s.relations[relKey] = baseRel
          break
        }
        case 'coin': {
          const n = Number.isFinite(ev.coins) ? ev.coins : 0
          const prev = isObj(s.coins[k]) ? s.coins[k] : {}
          s.coins[k] = { ownerId, site, targetId, targetName: targetName || prev.targetName || '', coins: (Number(prev.coins) || 0) + n, at, updatedAt: at }
          baseRel.coined = true
          baseRel.coins = s.coins[k].coins
          s.relations[relKey] = baseRel
          break
        }
        case 'danmaku': {
          const prev = isObj(s.danmaku[k]) ? s.danmaku[k] : {}
          s.danmaku[k] = { ownerId, site, targetId, targetName: targetName || prev.targetName || '', at, updatedAt: at, count: (Number(prev.count) || 0) + 1 }
          baseRel.danmaku = true
          s.relations[relKey] = baseRel
          break
        }
        case 'dislike':
          s.preferences[k] = { ownerId, site, targetId, targetName: targetName || '', disliked: true, at, updatedAt: at }
          baseRel.disliked = true
          s.relations[relKey] = baseRel
          break
        case 'recommend':
          s.recommends[k] = { ownerId, site, targetId, targetName: targetName || '', at, updatedAt: at, requestedBy: requestedBy || undefined }
          break
        default:
          break
      }
      return { ok: true, recorded: true, event: publicEvent(ev) }
    })
    result = tx.value || { ok: false, recorded: false, reason: 'no-store' }
    return result
  }

  /** 把网关终态工单映射入账（只认 state==='done' 且 receipt.id 非空）。 */
  async function recordFromJob(job) {
    if (!isObj(job)) return { ok: false, recorded: false, reason: 'invalid' }
    if (job.state !== 'done') return { ok: true, recorded: false, reason: 'not-done' }
    const receiptId = str(job.receipt && job.receipt.id, 120)
    if (!receiptId) return { ok: true, recorded: false, reason: 'missing-receipt' }
    const kind = normKind(job.action)
    if (!kind) return { ok: false, recorded: false, reason: 'invalid-kind' }
    const target = isObj(job.target) ? job.target : {}
    const actor = isObj(job.actor) ? job.actor : {}
    const site = normSite(target.site ?? target.platform ?? job.site ?? '')
    const targetId = str(
      kind === 'follow' || kind === 'unfollow'
        ? (target.uid ?? target.mid ?? target.userId ?? target.targetUid ?? target.id ?? '')
        : (target.bvid ?? target.aid ?? target.id ?? ''),
      120,
    )
    const targetName = str(target.name ?? target.nickname ?? target.uname ?? target.title ?? target.targetName ?? '', 60)
    const ownerId = ownerOfJob(job)
    const requestedBy = actor.role && actor.role !== 'owner'
      ? sanitizeOrigin({ platform: actor.platform, label: actor.nickname ?? actor.name ?? actor.label ?? '' })
      : null
    const payload = isObj(job.payload) ? job.payload : {}
    const contentRaw = kind === 'comment' || kind === 'replyComment' || kind === 'danmaku'
      ? (payload.text ?? payload.content ?? payload.message ?? '')
      : ''
    return record({
      ownerId, site, kind, targetId, targetName,
      receiptId,
      jobId: job.id,
      requestId: job.requestId,
      at: normAt(job.receipt?.at ?? job.finishedAt, now()),
      source: 'gateway',
      folderId: payload.folderId ?? payload.mediaId ?? payload.favId ?? payload.folder ?? '',
      coins: payload.coins ?? payload.count,
      contentPreview: contentRaw,
      requestedBy: requestedBy || undefined,
      origin: job.origin,
    })
  }

  /** 从 job 推断 ownerId：显式字段优先，其次主人角色自身的 uid，最后退回 'owner'。 */
  function ownerOfJob(job) {
    const actor = isObj(job?.actor) ? job.actor : {}
    const candidates = [
      actor.ownerId, actor.owner, job?.ownerId, job?.owner,
      deps.ownerId, config?.ownerId, config?.owner, config?.biliOwner,
      actor.role === 'owner' ? (actor.userId ?? actor.id) : undefined,
    ]
    for (const c of candidates) {
      const s = str(c, 80)
      if (s) return s
    }
    return 'owner'
  }

  /**
   * 查询互动轨迹（按 at 降序）。必须给 ownerId；site 可选。返回克隆后的公开字段数组。
   * @param {{ ownerId?: string, site?: string, kind?: string, targetId?: string, since?: number, until?: number, limit?: number }} [filter]
   */
  async function query(filter = {}) {
    const f = isObj(filter) ? filter : {}
    const ownerId = str(f.ownerId ?? '', 80)
    if (!ownerId) return []
    const db = await readDb()
    if (!db) return []
    const s = readOnlySocial(db)
    const site = f.site !== undefined && f.site !== null && f.site !== '' ? normSite(f.site) : ''
    const kind = f.kind !== undefined && f.kind !== null && f.kind !== '' ? normKind(f.kind) : ''
    const targetId = str(f.targetId ?? '', 120)
    const since = f.since === undefined || f.since === null || f.since === '' ? null : Number(f.since)
    const until = f.until === undefined || f.until === null || f.until === '' ? null : Number(f.until)
    const limRaw = Number(f.limit)
    const limit = Number.isFinite(limRaw) && limRaw > 0 ? Math.min(500, Math.floor(limRaw)) : 50
    const out = []
    for (let i = s.events.length - 1; i >= 0; i--) {
      const e = s.events[i]
      if (!isObj(e)) continue
      if (e.ownerId !== ownerId) continue
      if (site && e.site !== site) continue
      if (kind && e.kind !== kind) continue
      if (targetId && e.targetId !== targetId) continue
      if (since !== null && Number.isFinite(since) && Number(e.at) < since) continue
      if (until !== null && Number.isFinite(until) && Number(e.at) > until) continue
      out.push(publicEvent(e))
    }
    out.sort((a, b) => (b.at - a.at) || 0)
    return out.slice(0, limit)
  }

  /** 某个目标的当前关系视图；没有任何记录返回 null。 */
  async function relation(input = {}) {
    const q = isObj(input) ? input : {}
    const ownerId = str(q.ownerId ?? '', 80)
    const site = normSite(q.site)
    const targetId = str(q.targetId ?? q.uid ?? q.bvid ?? '', 120)
    if (!ownerId || !site || !targetId) return null
    const db = await readDb()
    if (!db) return null
    const s = readOnlySocial(db)
    const k = keyOf(ownerId, site, targetId)
    const follow = s.follows[k]
    const like = s.likes[k]
    const fav = s.favorites[k]
    const rel = s.relations[k]
    const pref = s.preferences[k]
    const coin = s.coins[k]
    const dm = s.danmaku[k]
    if (!follow && !like && !fav && !rel && !pref && !coin && !dm) return null
    const lastActionAt = Math.max(
      Number(rel?.lastActionAt) || 0, Number(follow?.updatedAt) || 0, Number(like?.updatedAt) || 0,
      Number(fav?.updatedAt) || 0, Number(pref?.updatedAt) || 0,
    ) || null
    const out = {
      ownerId,
      site,
      targetId,
      targetName: rel?.targetName || follow?.targetName || like?.targetName || fav?.targetName || pref?.targetName || coin?.targetName || dm?.targetName || '',
      following: follow ? follow.following === true : (rel ? rel.following === true : false),
      liked: like ? like.liked === true : (rel ? rel.liked === true : false),
      favorited: fav ? fav.favorited === true : (rel ? rel.favorited === true : false),
      disliked: pref ? pref.disliked === true : (rel ? rel.disliked === true : false),
      coins: Number(coin?.coins ?? rel?.coins) || 0,
      commented: rel?.commented === true,
      replied: rel?.replied === true,
      coined: rel?.coined === true,
      danmaku: Number(dm?.count) || 0,
      lastActionAt,
      updatedAt: Number(rel?.updatedAt ?? follow?.updatedAt ?? like?.updatedAt ?? fav?.updatedAt) || null,
    }
    if (fav?.folderId || rel?.folderId) out.folderId = fav?.folderId || rel?.folderId
    if (rel?.lastReceiptId) out.lastReceiptId = rel.lastReceiptId
    return out
  }

  /**
   * 与平台关注列表对账：rows 为当前正在关注的 [{id|uid|mid, name?}]。
   * 新增的记 added，消失的标 following:false 记 removed；其余只刷新名字/核对时间。
   * @returns {Promise<{ok:boolean, added:number, removed:number, following:number, addedIds:string[], removedIds:string[]}>}
   */
  async function syncFollowings(input = {}) {
    const q = isObj(input) ? input : {}
    const ownerId = str(q.ownerId ?? defaultOwner(), 80)
    const site = normSite(q.site ?? 'bili')
    if (!ownerId) throw new FishError(ERROR_CODES.INVALID_INPUT, '同步关注列表需要主人标识。')
    if (!site) throw new FishError(ERROR_CODES.INVALID_INPUT, '同步关注列表需要平台标识。')
    const rows = Array.isArray(q.rows) ? q.rows : []
    const at = normAt(q.at, now())
    const incoming = new Map()
    for (const row of rows) {
      let id = ''
      let name = ''
      if (row !== null && typeof row === 'object') {
        id = str(row.id ?? row.uid ?? row.mid ?? row.userId ?? row.targetId ?? '', 120)
        // R4：平台昵称是不可信外部数据，入盘前统一过唯一脱敏实现（含凭据/手机号/QQ 样式）。
        name = safeLabel(row.name ?? row.nickname ?? row.uname ?? row.targetName ?? '', 60)
      } else if (typeof row === 'string' || typeof row === 'number') {
        id = str(row, 120)
      }
      if (!id) continue
      if (!incoming.has(id)) incoming.set(id, { id, name })
      else if (!incoming.get(id).name && name) incoming.get(id).name = name
    }
    if (!hasStore()) return { ok: false, added: 0, removed: 0, following: 0, addedIds: [], removedIds: [] }
    let summary = null
    await transact((db) => {
      const s = socialOf(db)
      const prefix = `${ownerId}|${site}|`
      const addedIds = []
      const removedIds = []
      for (const [id, info] of incoming) {
        const k = prefix + id
        const prev = isObj(s.follows[k]) ? s.follows[k] : null
        const wasFollowing = prev ? prev.following === true : false
        if (!wasFollowing) addedIds.push(id)
        const next = {
          ...(prev || {}), ownerId, site, targetId: id,
          targetName: info.name || safeLabel(prev?.targetName || '', 60),
          following: true,
          at: wasFollowing ? (prev.at ?? at) : at,
          updatedAt: at,
          checkedAt: at,
          source: 'platform-sync',
        }
        s.follows[k] = next
        const rel = isObj(s.relations[k]) ? s.relations[k] : { ownerId, site, targetId: id, liked: false, favorited: false }
        rel.targetName = next.targetName || safeLabel(rel.targetName || '', 60)
        rel.following = true
        rel.updatedAt = at
        rel.lastActionAt = Math.max(Number(rel.lastActionAt) || 0, at)
        s.relations[k] = rel
      }
      for (const k of Object.keys(s.follows)) {
        if (!k.startsWith(prefix)) continue
        const entry = s.follows[k]
        if (!isObj(entry) || entry.following !== true) continue
        const id = entry.targetId || k.slice(prefix.length)
        if (incoming.has(id)) continue
        removedIds.push(id)
        entry.following = false
        entry.updatedAt = at
        entry.checkedAt = at
        entry.unfollowedAt = at
        entry.source = 'platform-sync'
        const rel = isObj(s.relations[k]) ? s.relations[k] : { ownerId, site, targetId: id }
        rel.following = false
        rel.updatedAt = at
        s.relations[k] = rel
      }
      const following = Object.keys(s.follows).filter((k) => k.startsWith(prefix) && s.follows[k]?.following === true).length
      summary = { ok: true, added: addedIds.length, removed: removedIds.length, following, addedIds, removedIds }
    })
    return summary || { ok: false, added: 0, removed: 0, following: 0, addedIds: [], removedIds: [] }
  }

  /** 记下/取消「不喜欢」偏好（持久化）。 */
  async function prefer(input = {}) {
    const q = isObj(input) ? input : {}
    const ownerId = str(q.ownerId ?? defaultOwner(), 80)
    const site = normSite(q.site)
    const targetId = str(q.targetId ?? q.id ?? '', 120)
    if (!ownerId) return { ok: false, reason: 'missing-owner' }
    if (!site) return { ok: false, reason: 'missing-site' }
    if (!targetId) return { ok: false, reason: 'missing-target' }
    const disliked = q.disliked === undefined ? true : q.disliked === true
    const at = normAt(q.at, now())
    const targetName = safeLabel(q.targetName ?? '', 60)
    const r = await record({
      ownerId, site, kind: 'dislike', targetId, targetName, at,
      id: `pref:${keyOf(ownerId, site, targetId)}:${disliked ? 'on' : 'off'}:${at}`,
      source: 'preference',
      // record 会把 dislike 记为 true；取消时下面单独覆盖
    })
    if (disliked === false) {
      await transact((db) => {
        const s = socialOf(db)
        const k = keyOf(ownerId, site, targetId)
        if (isObj(s.preferences[k])) {
          s.preferences[k].disliked = false
          s.preferences[k].updatedAt = at
        }
        if (isObj(s.relations[k])) {
          s.relations[k].disliked = false
          s.relations[k].updatedAt = at
        }
      })
      return { ok: true, preference: { ownerId, site, targetId, targetName, disliked: false, updatedAt: at }, recorded: r.recorded === true }
    }
    return { ok: true, preference: { ownerId, site, targetId, targetName, disliked: true, at, updatedAt: at }, recorded: r.recorded === true }
  }

  /** 列出「不喜欢」的目标（按更新时间降序）。 */
  async function disliked(filter = {}) {
    const f = isObj(filter) ? filter : {}
    const ownerId = str(f.ownerId ?? '', 80)
    if (!ownerId) return []
    const site = f.site ? normSite(f.site) : ''
    const db = await readDb()
    if (!db) return []
    const s = readOnlySocial(db)
    const out = []
    for (const k of Object.keys(s.preferences)) {
      const p = s.preferences[k]
      if (!isObj(p) || p.disliked !== true || p.ownerId !== ownerId) continue
      if (site && p.site !== site) continue
      out.push({ ownerId: p.ownerId, site: p.site, targetId: p.targetId, targetName: p.targetName || '', disliked: true, at: p.at || p.updatedAt || 0, updatedAt: p.updatedAt || p.at || 0 })
    }
    out.sort((a, b) => (b.updatedAt - a.updatedAt))
    return out
  }

  function joinNames(list, max = 6) {
    const names = list.slice(0, max).map((x) => x || '（未命名）')
    return names.join('、') + (list.length > max ? ` 等 ${list.length} 个` : '')
  }

  /**
   * 主人可读的社交摘要（中文短句）。按 ownerId + site 过滤；不含任何凭据、聊天 ID、私信原文。
   * @returns {Promise<string>}
   */
  async function summary(filter = {}) {
    const f = isObj(filter) ? filter : {}
    const ownerId = str(f.ownerId ?? defaultOwner(), 80)
    if (!ownerId) return '还没有社交互动的记录呢。'
    const site = f.site ? normSite(f.site) : ''
    const db = await readDb()
    if (!db) return '还没有社交互动的记录呢。'
    const s = readOnlySocial(db)
    const inScope = (x) => isObj(x) && x.ownerId === ownerId && (!site || x.site === site)
    const following = Object.values(s.follows).filter((x) => inScope(x) && x.following === true)
    const liked = Object.values(s.likes).filter((x) => inScope(x) && x.liked === true)
    const favs = Object.values(s.favorites).filter((x) => inScope(x) && x.favorited === true)
    const prefs = Object.values(s.preferences).filter((x) => inScope(x) && x.disliked === true)
    const recs = Object.values(s.recommends).filter((x) => inScope(x))
    const comments = Object.values(s.comments).filter((x) => inScope(x))
    const replies = comments.filter((x) => x.kind === 'replyComment').length
    const coins = Object.values(s.coins).filter((x) => inScope(x))
    const danmaku = Object.values(s.danmaku).filter((x) => inScope(x))
    const events = s.events.filter((e) => inScope(e))
    const label = (x) => safeLabel(x.targetName, 40) || safeLabel(x.targetId, 40)
    const lines = []
    if (following.length) lines.push(`正在关注（${following.length}）：${joinNames(following.map(label))}`)
    if (liked.length) lines.push(`点过赞（${liked.length}）：${joinNames(liked.map(label))}`)
    if (favs.length) {
      const withFolder = favs.filter((x) => x.folderId)
      lines.push(`收藏过（${favs.length}）：${joinNames(favs.map(label))}${withFolder.length ? `（其中 ${withFolder.length} 个指定了收藏夹）` : ''}`)
    }
    if (comments.length) lines.push(`评论/回复过（${comments.length} 条，其中回复 ${replies} 条）：${joinNames([...new Set(comments.map(label))])}`)
    if (coins.length) lines.push(`投过币（${coins.length} 个视频）：${joinNames(coins.map(label))}`)
    if (danmaku.length) lines.push(`发过弹幕（${danmaku.length} 个视频）：${joinNames(danmaku.map(label))}`)
    // 谁让关注：来自 follow 事件的请求来源（只展示安全别名/平台）
    const askers = []
    for (const e of events) {
      if (e.kind !== 'follow') continue
      const who = e.requestedBy
      if (!who) continue
      const name = who.label || (who.platform ? `来自 ${who.platform} 的朋友` : '')
      if (name && !askers.includes(name)) askers.push(name)
    }
    if (askers.length) lines.push(`谁让我关注的：${joinNames(askers)}`)
    if (recs.length) {
      const by = []
      for (const r of recs) {
        const who = r.requestedBy?.label || ''
        const item = label(r) + (who ? `（${who} 推荐）` : '')
        if (!by.includes(item)) by.push(item)
      }
      lines.push(`推荐过的：${joinNames(by)}`)
    }
    if (prefs.length) lines.push(`不太喜欢的：${joinNames(prefs.map(label))}`)
    if (!lines.length) return '还没有社交互动的记录呢。'
    return `鱼游记记下的社交小账本：\n` + lines.map((l) => `· ${l}`).join('\n')
  }

  /** 订阅总线 job.done，自动把 done 工单入账；重复 attach 不会重复订阅。 */
  function attach(bus) {
    if (!bus || typeof bus.on !== 'function') return () => {}
    if (attachedBus === bus && detach) return detach
    if (detach) { try { detach() } catch { /* 旧总线已销毁 */ } detach = null; attachedBus = null }
    const off = bus.on('job.done', (payload) => {
      const job = payload && isObj(payload.job) ? payload.job : payload
      Promise.resolve(recordFromJob(job)).catch(() => {})
    })
  attachedBus = bus
  detach = typeof off === 'function' ? () => { try { off() } catch { /* ignore */ } detach = null; attachedBus = null } : () => {}
  return detach
}

  function detachBus() {
    if (detach) { try { detach() } catch { /* ignore */ } }
    detach = null
    attachedBus = null
  }

  const api = {
    record, recordFromJob, query, relation, syncFollowings, summary, prefer, disliked,
    attach, detach: detachBus,
    /** 额外暴露：当前订阅状态（测试/自检用）。 */
    attached: () => !!attachedBus,
  }

  if (deps.bus && typeof deps.bus.on === 'function') attach(deps.bus)
  return api
}
