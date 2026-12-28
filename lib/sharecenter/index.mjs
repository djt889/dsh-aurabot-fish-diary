/**
 * 分享 / 订阅中心（归属：sharecenter，W10；D02/D03/E09）。
 * 草稿 → 主人确认（requireOwnerConfirm 默认 true；未确认绝不投递）→ 去重 → 计额度 →
 * 逐目标投递并记录真实回执（messageId）。自动分享默认关；静默时段不发送。
 * 额度按「同一条内容多群只算一次」；去重键=视频站点+ID（同一视频不重复推）。
 * 发言身份使用主人已授权群与绑定频道；群友不能批准/改目标。回复的最近分享只进
 * 本会话作用域，供模型上下文。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/share.ts（sharing：offer/decide/send/
 * remember/额度/去重）、src/journal.ts（deliveries/recent/hasShared）、src/settings.ts
 * （shareLimit/autoContext）。许可：CC BY-NC-SA 4.0（见 THIRD_PARTY 与 NOTICE）。
 * 改动：投递统一走 W4 gateway.execute({action:'share'})，不再直调宿主发送接口；
 * 状态经 W2 store 写 shares 命名空间；新增跨平台合并 key、逐目标回执/失败/unknown
 * 记录、免打扰、主人确认/订阅目标管理；额度改为按主人按自然日共享。
 */
import { FishError, ERROR_CODES, isFishError } from '../core/errors.mjs'
import { beijingDay, beijingMinuteOfDay, parseHHMM } from '../core/clock.mjs'
import { stableKey, newId } from '../core/ids.mjs'
import { normalizeVideoRef } from '../journal/index.mjs'
import { redactText, deepRedact } from '../notify/redact.mjs'
import { configOwnerIds } from '../identity/index.mjs'
import { commentMediaOf } from '../understand/comment-media.mjs'

const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g
const TARGET_KINDS = new Set(['group', 'private', 'dm'])
const CONFIRMED_STATES = new Set(['approved', 'partial', 'failed', 'unknown'])
const DAILY_KEEP_DAYS = 14

const fail = (code, message, details) => new FishError(code, message, details)
const invalid = (message) => fail(ERROR_CODES.INVALID_INPUT, message)

function clean(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).replace(CONTROL_RE, ' ').replace(/[ \t]+/g, ' ').trim().slice(0, max)
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

function normLoose(text) {
  return String(text || '').normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '')
}

/**
 * 规范分享的视频。去重键：`${site}:${videoId}`（B 站分 P 追加 #pN）；
 * 跨平台合并 key：显式 `canonicalId`（强 key）或「规范化标题+作者」（弱 key，仅跨站点生效）。
 */
export function normalizeShareVideo(raw) {
  if (!raw || typeof raw !== 'object') throw invalid('分享内容无效')
  const site = String(raw.site || '')
  if (site !== 'bili' && site !== 'douyin') throw invalid('站点只能是 bili 或 douyin')
  const ref = normalizeVideoRef(site, raw.url, { videoId: raw.videoId ?? raw.bvid ?? raw.id, part: raw.part })
  const title = redactText(clean(raw.title, 200))
  const author = redactText(clean(raw.author, 100))
  const canonicalSource = clean(raw.canonicalId ?? raw.canonicalKey, 120)
  const nt = normLoose(title)
  const na = normLoose(author)
  let canonicalKey = ''
  if (canonicalSource) canonicalKey = 'c:' + stableKey('canonical', canonicalSource.toLowerCase()).slice(0, 24)
  else if (nt.length >= 4 && na) canonicalKey = 't:' + stableKey('title-author', nt, na).slice(0, 24)
  let duration = null
  if (raw.duration !== undefined && raw.duration !== null) {
    const n = Number(raw.duration)
    if (Number.isFinite(n) && n >= 0) duration = Math.floor(n)
  }
  return {
    site,
    videoId: ref.videoId,
    part: ref.part,
    url: redactText(ref.url),
    key: ref.key,
    title,
    author,
    cover: redactText(clean(raw.cover, 500)),
    duration,
    summary: redactText(clean(raw.summary, 1000)),
    canonicalKey,
  }
}

/** 分享来源只复用已规范化的视频字段，避免第二份原文落盘/上屏。 */
function sourceOf(video) {
  return { site: video.site, videoId: video.videoId, url: video.url, title: video.title, author: video.author }
}

/**
 * 规范分享目标。兼容 `{platform,kind,botId,selfId,chatId}` 与旧 `{platform,botId,type,id}`。
 * 非法返回 null。
 */
export function normalizeShareTarget(raw, defaults = {}) {
  if (!raw || typeof raw !== 'object') return null
  const platform = (clean(raw.platform ?? defaults.platform ?? 'qq', 24) || 'qq').toLowerCase()
  const kindRaw = raw.kind ?? raw.type
  if (!TARGET_KINDS.has(kindRaw)) return null
  const kind = kindRaw
  const chatId = clean(raw.chatId ?? raw.id ?? raw.groupId ?? raw.userId, 80)
  if (!chatId || chatId.includes('*')) return null
  return {
    platform,
    kind,
    botId: clean(raw.botId ?? defaults.botId, 80),
    selfId: clean(raw.selfId ?? defaults.selfId, 80),
    chatId,
    label: clean(raw.label, 60),
  }
}

export function targetKeyOf(target) {
  return stableKey('share-target', target.platform, target.kind, target.botId || '', target.selfId || '', target.chatId).slice(0, 24)
}

function normalizeOwnerId(value) {
  if (typeof value !== 'string') throw invalid('缺少分享归属主人')
  const ownerId = clean(value, 120)
  if (!ownerId) throw invalid('缺少分享归属主人')
  return ownerId
}

function ensureShares(db) {
  if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
  const s = db.shares
  if (!s.items || typeof s.items !== 'object' || Array.isArray(s.items)) s.items = {}
  if (!Array.isArray(s.destinations)) s.destinations = []
  if (!s.daily || typeof s.daily !== 'object' || Array.isArray(s.daily)) s.daily = {}
  return s
}

function lastDelivery(item, tkey) {
  const rows = Array.isArray(item.deliveries) ? item.deliveries : []
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i] && rows[i].targetKey === tkey) return rows[i]
  return null
}

/** 以条目的全部累计目标为准计算整体状态。 */
function overallState(item) {
  const targets = Array.isArray(item.targets) ? item.targets : []
  if (!targets.length) return item.state
  let delivered = 0
  let unknown = 0
  let attempted = 0
  for (const target of targets) {
    const last = lastDelivery(item, targetKeyOf(target))
    if (!last) continue
    attempted++
    if (last.state === 'delivered') delivered++
    else if (last.state === 'unknown') unknown++
  }
  if (!attempted) return 'approved'
  if (delivered === targets.length) return 'delivered'
  if (delivered > 0) return 'partial'
  if (unknown > 0) return 'unknown'
  return 'failed'
}

function mergeTargets(existing, incoming) {
  const out = []
  const seen = new Set()
  for (const t of [...(Array.isArray(existing) ? existing : []), ...(Array.isArray(incoming) ? incoming : [])]) {
    if (!t || typeof t !== 'object') continue
    const key = targetKeyOf(t)
    if (seen.has(key)) continue
    seen.add(key)
    out.push(clone(t))
  }
  return out
}

/**
 * @param {{ config?: any, store?: any, clock?: any, gateway?: any, journal?: any, memory?: any, notify?: any, router?: any, presenter?: any, schedule?: any, bus?: any, audit?: any }} [deps]
 */
export function createSharecenter(deps = {}) {
  const config = deps.config || {}
  const store = deps.store
  const clock = deps.clock || { now: () => Date.now() }
  const gateway = deps.gateway
  const presenter = deps.presenter
  const memory = deps.memory
  const router = deps.router
  const nowMs = () => Number(clock.now())

  const autoShareOn = () => config.autoShare === true
  const confirmRequired = () => config.requireOwnerConfirm !== false
  const dailyLimit = () => {
    const n = Number(config.shareDaily ?? 3)
    if (!Number.isFinite(n) || n < 0) return 3
    return Math.floor(n)
  }

  function inQuiet(now) {
    if (deps.schedule && typeof deps.schedule.inQuietHours === 'function') {
      try { return deps.schedule.inQuietHours(now) === true } catch { /* 落到本地配置计算 */ }
    }
    const start = parseHHMM(config.quietStart === undefined ? '23:00' : config.quietStart)
    const end = parseHHMM(config.quietEnd === undefined ? '08:00' : config.quietEnd)
    if (start === null || end === null || start === end) return false
    const minute = beijingMinuteOfDay(now)
    return start < end ? minute >= start && minute < end : minute >= start || minute < end
  }

  function emit(event, payload) {
    try { deps.bus?.emit?.(event, payload) } catch { /* 事件是进程内通知，失败不影响主流程 */ }
    if (deps.audit && typeof deps.audit.record === 'function') {
      try {
        Promise.resolve(deps.audit.record({
          at: nowMs(), event,
          actor: payload.ownerId ? { owner: true, userId: payload.ownerId } : undefined,
          action: 'share', code: payload.reason || payload.state || undefined,
          target: payload.target ? { platform: payload.target.platform, kind: payload.target.kind } : undefined,
          requestId: payload.requestId || payload.id,
        })).catch(() => {})
      } catch { /* 忽略审计失败 */ }
    }
  }

  function targetAuthorized(target) {
    const qq = String(config.platform || 'qq').toLowerCase()
    if (target.platform === qq) {
      if (target.kind === 'group') {
        if (!Array.isArray(config.groups)) return true
        return config.groups.map((g) => String(g)).includes(target.chatId)
      }
      const owner = clean(config.owner, 80)
      if (!owner) return true
      if (target.chatId !== owner) return false
      const self = clean(config.self, 80)
      return !self || target.chatId !== self
    }
    // 平台私信（bili / douyin）由网关执行器再校验目标
    return target.kind === 'dm' || target.kind === 'private'
  }

  function present(item) {
    const v = item.video
    // 这里只管视频那条；那句话和评论由执行器另发，先后按 item.order
    if (presenter && typeof presenter.video === 'function') {
      try {
        const out = presenter.video({ site: v.site, title: v.title, author: v.author, url: v.url, cover: v.cover || undefined, duration: v.duration ?? undefined })
        if (out && typeof out.text === 'string' && out.text.trim()) return { text: out.text, kind: out.kind === 'card' ? 'card' : 'text' }
      } catch { /* 呈现失败时退回纯文本 */ }
    }
    const text = (v.author ? `《${v.title || '未命名视频'}》 ${v.author}` : `《${v.title || '未命名视频'}》`) + '\n' + v.url
    return { text, kind: 'text' }
  }

  async function readItem(id) {
    return read((db) => {
      ensureShares(db)
      const item = db.shares.items[id]
      return item ? deepRedact(clone(item)) : null
    })
  }

  // 纯读走 snapshot（不触发 W2 store 的磁盘回写）；没有 snapshot 的桩退回 transact。
  async function read(fn) {
    if (typeof store.snapshot === 'function') return fn(store.snapshot())
    return store.transact(fn)
  }

  async function sendOwnerReminder(item) {
    const owner = clean(config.owner, 80)
    const self = clean(config.self, 80)
    if (!router || (typeof router.sendOwnerNotice !== 'function' && typeof router.replyText !== 'function') || !owner || !self) return false
    const text = redactText(`有一条新的分享草稿等你确认：《${item.video.title || '视频'}》\n${item.video.url}\n编号 ${item.id}`)
    try {
      let res
      if (typeof router.sendOwnerNotice === 'function') {
        // W9 router 的主人提醒扩展：优先直连，不冒充 share 动作（share 需分享确认单）
        res = await router.sendOwnerNotice(text, { nonce: `share-draft:${item.id}` })
      } else {
        const envelope = {
          platform: String(config.platform || 'qq'),
          kind: 'private',
          botId: clean(config.instance, 80) || self,
          selfId: self,
          chatId: owner,
          senderId: owner,
          senderRole: 'owner',
          text,
        }
        res = await router.replyText(envelope, text, { privateOnly: true, purpose: 'notice', preferDirect: true, nonce: `share-draft:${item.id}` })
      }
      if (res && res.ok && res.receipt) {
        await store.transact((db) => {
          ensureShares(db)
          const cur = db.shares.items[item.id]
          if (cur) { cur.remindedAt = nowMs(); cur.updatedAt = nowMs() }
        })
        return true
      }
    } catch { /* 提醒失败不影响草稿；主人仍可在面板/工具里看到待确认草稿 */ }
    return false
  }

  async function remember(item) {
    if (!memory || typeof memory.rememberExperience !== 'function') return
    if (!item.scopeKey) return
    try {
      await memory.rememberExperience({
        ownerId: item.ownerId,
        site: item.video.site,
        scopeKey: item.scopeKey,
        url: item.video.url,
        title: item.video.title,
        summary: (item.reason || item.video.summary || '').slice(0, 1000),
        at: nowMs(),
      })
    } catch { /* 记忆失败不影响已送达的事实 */ }
  }

  /**
   * 没订阅目标时发给主人本人，各平台只发自己的视频：B 站视频发 B 站私信，抖音视频发抖音私信（要 secUid 才能打开主页），
   * 再按「B 站」「抖音」页里各自的开关决定要不要同时发 QQ。设置没填站内号时用面板里绑定过的主人号。
   */
  function channelTargets(db, item) {
    const site = item?.video?.site
    const out = []
    const owner = clean(config.owner, 80)
    const bound = (site) => (Array.isArray(db?.identities?.bindings) ? db.identities.bindings : [])
      .filter((b) => b && b.site === site && typeof b.accountId === 'string').map((b) => b.accountId.trim())
    const ids = (site) => [...configOwnerIds(config, site), ...bound(site)]
    if (site === 'bili') {
      const bili = ids('bili').find((id) => /^\d+$/.test(id))
      if (bili) out.push({ platform: 'bili', kind: 'dm', chatId: bili, label: '主人 B 站' })
    } else if (site === 'douyin') {
      const dy = ids('douyin').find((id) => id && !/^\d+$/.test(id))
      if (dy) out.push({ platform: 'douyin', kind: 'dm', chatId: dy, label: '主人抖音' })
    }
    const qq = site === 'douyin' ? config.douyinShareQQ : config.biliShareQQ
    if (qq !== false && owner) out.push({ kind: 'private', chatId: owner, label: '主人 QQ' })
    return out
  }

  function resolveTargets(db, item, opts) {
    const s = ensureShares(db)
    let raw
    let strict = false
    if (opts && Array.isArray(opts.targets) && opts.targets.length) {
      raw = opts.targets
      strict = true
    } else if (Array.isArray(item.proposedTargets) && item.proposedTargets.length) {
      raw = item.proposedTargets
    } else {
      raw = s.destinations.filter((d) => d && d.enabled !== false)
      if (!raw.length) raw = channelTargets(db, item)
    }
    const defaults = { platform: config.platform || 'qq', botId: config.instance, selfId: config.self }
    const out = []
    const seen = new Set()
    for (const entry of raw) {
      const target = normalizeShareTarget(entry, defaults)
      if (!target) {
        if (strict) throw invalid('分享目标无效')
        continue
      }
      if (!targetAuthorized(target)) {
        throw fail(ERROR_CODES.FORBIDDEN, '分享目标不在主人已授权的群或会话内')
      }
      const key = targetKeyOf(target)
      if (seen.has(key)) continue
      seen.add(key)
      out.push(target)
    }
    return out
  }

  async function callGateway(intent) {
    if (!gateway || typeof gateway.execute !== 'function') return { state: 'failed', reason: 'NOT_CONFIGURED' }
    let res
    try {
      res = await gateway.execute(intent)
    } catch (error) {
      const code = isFishError(error) || (error && typeof error.code === 'string') ? String(error.code || '') : ''
      // 网关桩/未配置明确没有发出；其它异常无法确认是否已发 → unknown，绝不重试。
      if (code === 'NOT_IMPLEMENTED' || code === 'NOT_CONFIGURED' || code === 'WRITE_DISABLED' || code === 'NEED_APPROVAL') {
        return { state: 'failed', reason: code }
      }
      return { state: 'unknown', reason: clean(error?.message, 120) || 'GATEWAY_ERROR' }
    }
    if (!res || typeof res !== 'object') return { state: 'unknown', reason: 'BAD_GATEWAY_RESPONSE' }
    const requestId = clean(res.requestId, 100)
    const code = res.reason && typeof res.reason === 'object'
      ? clean(res.reason.code || res.reason.message, 100)
      : ''
    const status = String(res.status || '')
    if (status === 'done') {
      const receipt = res.receipt && typeof res.receipt === 'object' ? res.receipt : null
      const rawId = receipt ? (receipt.id ?? receipt.messageId ?? receipt.message_id) : undefined
      const messageId = rawId === undefined || rawId === null ? '' : String(rawId).trim()
      // 只认真实回执号：done 但没有 messageId 仍按未成功（unknown）处理。
      if (!messageId) return { state: 'unknown', reason: 'MISSING_RECEIPT', requestId }
      return { state: 'delivered', messageId: messageId.slice(0, 120), requestId }
    }
    if (status === 'unknown') return { state: 'unknown', reason: code || 'UNKNOWN_SENT', requestId }
    if (status === 'failed' || status === 'rejected' || status === 'blocked' || status === 'pending' || status === 'not_configured') {
      return { state: 'failed', reason: code || status.toUpperCase(), requestId }
    }
    return { state: 'unknown', reason: 'BAD_GATEWAY_RESPONSE', requestId }
  }

  let chain = Promise.resolve()
  function serial(task) {
    const run = chain.then(task, task)
    chain = run.then(() => {}, () => {})
    return run
  }

  async function doPublish(id, opts) {
    const key = typeof id === 'string' ? id.trim() : ''
    if (!key) throw invalid('缺少分享编号')
    const now = nowMs()
    const quiet = inQuiet(now)

    const prep = await store.transact((db) => {
      ensureShares(db)
      const item = db.shares.items[key]
      if (!item) throw fail(ERROR_CODES.NOT_FOUND, '分享草稿不存在')
      if (item.state === 'rejected') return { stop: 'REJECTED' }
      if (item.state === 'blocked') return { stop: 'BLOCKED' }
      if (item.state === 'pending-owner' || item.confirmed !== true) return { stop: 'NEED_APPROVAL' }
      const targets = resolveTargets(db, item, opts).map(clone)
      const pending = targets.filter((t) => {
        const last = lastDelivery(item, targetKeyOf(t))
        return !last || (last.state !== 'delivered' && last.state !== 'unknown')
      })
      item.targets = mergeTargets(item.targets, targets)
      if (!pending.length) {
        item.updatedAt = now
        return { targets, pending: [], stop: null, item: clone(item) }
      }
      if (quiet) {
        item.updatedAt = now
        return { targets, pending, stop: 'QUIET_HOURS', item: clone(item) }
      }
      const day = beijingDay(now)
      const ownerKey = item.ownerId
      const daily = db.shares.daily
      const bucket = daily[day] || (daily[day] = {})
      const used = Number(bucket[ownerKey]) || 0
      if (item.quotaDay !== day) {
        if (used >= dailyLimit()) {
          item.updatedAt = now
          return { targets, pending, stop: 'QUOTA_EXCEEDED', item: clone(item) }
        }
        bucket[ownerKey] = used + 1
        item.quotaDay = day
      }
      // 只保留最近若干天的日额度桶
      const cutoff = beijingDay(now - DAILY_KEEP_DAYS * 86400000)
      for (const d of Object.keys(daily)) if (d < cutoff) delete daily[d]
      item.updatedAt = now
      return { targets, pending, stop: null, item: clone(item) }
    })

    if (prep.stop === 'NEED_APPROVAL') throw fail(ERROR_CODES.NEED_APPROVAL, '分享尚未经主人确认，未投递')
    if (prep.stop === 'REJECTED') return { delivered: [], failed: [], skipped: true, reason: 'REJECTED', state: 'rejected' }
    if (prep.stop === 'BLOCKED') return { delivered: [], failed: [], skipped: true, reason: 'BLOCKED', state: 'blocked' }
    if (prep.stop === 'QUOTA_EXCEEDED') return { delivered: [], failed: [], rejected: true, reason: 'QUOTA_EXCEEDED', state: prep.item.state }
    if (prep.stop === 'QUIET_HOURS') return { delivered: [], failed: [], deferred: true, reason: 'QUIET_HOURS', state: prep.item.state }
    if (!prep.targets.length) return { delivered: [], failed: [], reason: 'NO_TARGET', state: prep.item.state }

    let item = prep.item
    for (const target of prep.pending) {
      const tkey = targetKeyOf(target)
      const priorFailed = (item.deliveries || []).filter((d) => d && d.targetKey === tkey && d.state === 'failed').length
      const attempt = priorFailed + 1
      const presented = present(item)
      const intent = {
        approvalId: item.id,
        confirmToken: item.id,
        actor: { owner: true, userId: item.ownerId, role: 'owner' },
        origin: { source: 'sharecenter', shareId: item.id, scopeKey: item.scopeKey || '', ownerId: item.ownerId },
        action: 'share',
        target: clone(target),
        payload: {
          shareId: item.id,
          ...(Array.isArray(item.order) && item.order.length ? { order: item.order.slice() } : {}),
          ...(item.comment ? { comment: true, commentText: item.comment.text, ...(item.comment.author ? { commentAuthor: item.comment.author } : {}), ...(item.comment.cid ? { cid: item.comment.cid } : {}), ...(item.comment.media ? { commentMedia: item.comment.media } : {}) } : {}),
          kind: presented.kind,
          text: presented.text,
          title: item.video.title,
          author: item.video.author,
          url: item.video.url,
          site: item.video.site,
          videoId: item.video.videoId,
          cover: item.video.cover || '',
          reason: item.reason || '',
          scopeKey: item.scopeKey || '',
        },
        idempotencyKey: stableKey('share', item.id, tkey, attempt),
      }
      const outcome = await callGateway(intent)
      const at = nowMs()
      const saved = await store.transact((db) => {
        ensureShares(db)
        const cur = db.shares.items[item.id]
        if (!cur) return null
        if (!Array.isArray(cur.deliveries)) cur.deliveries = []
        cur.deliveries.push({
          targetKey: tkey,
          target: clone(target),
          state: outcome.state,
          messageId: outcome.messageId || '',
          requestId: outcome.requestId || '',
          reason: outcome.reason || '',
          at,
          attempt,
        })
        cur.updatedAt = at
        cur.state = overallState(cur)
        return clone(cur)
      })
      if (!saved) break
      item = saved
      if (outcome.state === 'delivered') {
        emit('share.delivered', { id: item.id, ownerId: item.ownerId, target: clone(target), state: 'delivered', messageId: outcome.messageId, requestId: outcome.requestId || '', at })
      } else {
        emit('share.failed', { id: item.id, ownerId: item.ownerId, target: clone(target), state: outcome.state, reason: outcome.reason || '', requestId: outcome.requestId || '', at })
      }
    }

    if (item.deliveries && item.deliveries.some((d) => d && d.state === 'delivered') && !item.rememberedAt) {
      await remember(item)
      const at = nowMs()
      item = (await store.transact((db) => {
        ensureShares(db)
        const cur = db.shares.items[item.id]
        if (!cur) return item
        if (!cur.rememberedAt) { cur.rememberedAt = at; cur.updatedAt = at }
        return clone(cur)
      })) || item
    }

    const delivered = []
    const failed = []
    for (const target of prep.targets) {
      const last = lastDelivery(item, targetKeyOf(target))
      if (!last) continue
      if (last.state === 'delivered') delivered.push({ target: clone(target), messageId: last.messageId, requestId: last.requestId || '' })
      else failed.push({ target: clone(target), state: last.state, reason: last.reason || '', requestId: last.requestId || '' })
    }
    return { delivered, failed, state: item.state }
  }

  return {
    async offer(draft) {
      if (!draft || typeof draft !== 'object') throw invalid('分享草稿无效')
      const ownerId = normalizeOwnerId(draft.ownerId)
      if (!autoShareOn()) return { id: '', state: 'blocked', reason: 'AUTO_SHARE_DISABLED' }
      if (draft.silent === true) return { id: '', state: 'blocked', reason: 'SILENT' }
      if (draft.allowed === false || draft.propose === false) return { id: '', state: 'blocked', reason: 'NOT_ALLOWED' }
      const video = normalizeShareVideo(draft.video)
      const scopeKey = clean(draft.scopeKey, 120)
      const reason = redactText(clean(draft.reason, 300))
      const rawComment = draft.comment && typeof draft.comment === 'object' ? draft.comment : null
      const comment = rawComment && clean(rawComment.text, 300)
        ? {
          text: redactText(clean(rawComment.text, 300)),
          author: redactText(clean(rawComment.author, 40)),
          likes: Number(rawComment.likes) > 0 ? Math.floor(Number(rawComment.likes)) : 0,
          ...(/^\d{5,30}$/.test(String(rawComment.cid ?? '')) ? { cid: String(rawComment.cid) } : {}),
          // 评论带的表情包/配图（图床公开地址，不过 redactText：签名参数被掩了图就打不开）
          ...(commentMediaOf(rawComment).length ? { media: commentMediaOf(rawComment) } : {}),
        }
        : null
      // 视频、那句话、评论谁先发由大肥鱼自己排（执行器按这个发）
      const order = Array.isArray(draft.order) ? draft.order.filter((x, i, a) => ['video', 'why', 'comment'].includes(x) && a.indexOf(x) === i) : []
      const defaults = { platform: config.platform || 'qq', botId: config.instance, selfId: config.self }
      let proposedTargets = []
      if (Array.isArray(draft.proposedTargets)) {
        for (const raw of draft.proposedTargets) {
          const target = normalizeShareTarget(raw, defaults)
          if (!target) continue
          if (!proposedTargets.some((t) => targetKeyOf(t) === targetKeyOf(target))) proposedTargets.push(target)
        }
      }
      const now = nowMs()
      // autonomous：大肥鱼自己刷视频时判断值得分享（2026-12-22 主人：分享不用请求我，让他自己决定）。
      const selfPick = draft.autonomous === true
      const bypass = selfPick || (!confirmRequired() && draft.ownerConfirmed === true && draft.owner && draft.owner.owner === true
        && (draft.owner.authority === undefined || draft.owner.authority === null || Number(draft.owner.authority) === 5))
      let outcome
      let created = null
      await store.transact((db) => {
        const s = ensureShares(db)
        const items = s.items
        const all = Object.values(items)
        const same = all.find((it) => it && it.video && it.video.site === video.site && it.video.key === video.key)
        if (same) {
          outcome = { id: same.id, state: 'duplicate', reason: 'SAME_VIDEO' }
          return
        }
        if (video.canonicalKey) {
          const cross = all.find((it) => it && it.video && it.video.canonicalKey === video.canonicalKey && it.video.site !== video.site)
          if (cross) {
            if (!Array.isArray(cross.sources)) cross.sources = []
            const src = sourceOf(video)
            if (!cross.sources.some((row) => row && row.url === src.url)) cross.sources.push(src)
            cross.updatedAt = now
            outcome = { id: cross.id, state: 'duplicate', reason: 'CROSS_PLATFORM_MERGED' }
            return
          }
        }
        const id = newId('sh')
        const item = deepRedact({
          id,
          state: bypass ? 'approved' : 'pending-owner',
          ownerId,
          scopeKey,
          reason,
          video,
          ...(comment ? { comment } : {}),
          ...(order.length ? { order } : {}),
          sources: [sourceOf(video)],
          proposedTargets,
          targets: [],
          createdAt: now,
          updatedAt: now,
          decidedAt: bypass ? now : 0,
          decidedBy: selfPick ? 'self' : bypass ? clean(draft.owner.userId, 80) || 'owner' : '',
          confirmed: bypass,
          quotaDay: '',
          deliveries: [],
          remindedAt: 0,
          rememberedAt: 0,
        })
        items[id] = item
        outcome = { id, state: item.state }
        created = clone(item)
      })
      if (outcome.state === 'duplicate') return outcome
      if (created) {
        emit('share.draft', deepRedact({ id: created.id, ownerId: created.ownerId, title: created.video.title, url: created.video.url }))
        if (created.state === 'pending-owner') await sendOwnerReminder(created)
      }
      return outcome
    },

    async list(filter = {}) {
      const f = filter && typeof filter === 'object' ? filter : {}
      let limit = 50
      if (f.limit !== undefined && f.limit !== null) {
        const n = Number(f.limit)
        if (!Number.isFinite(n)) throw invalid('limit 无效')
        limit = Math.max(0, Math.min(200, Math.floor(n)))
      }
      const rows = await read((db) => {
        const s = ensureShares(db)
        return Object.values(s.items).filter((item) => {
          if (!item) return false
          if (f.state && item.state !== f.state) return false
          if (f.ownerId && item.ownerId !== f.ownerId) return false
          if (f.scopeKey && item.scopeKey !== f.scopeKey) return false
          return true
        }).map((item) => deepRedact(clone(item)))
      })
      rows.sort((a, b) => (Number(b.createdAt) || 0) - (Number(a.createdAt) || 0))
      return rows.slice(0, limit)
    },

    async get(id) {
      const key = typeof id === 'string' ? id.trim() : ''
      if (!key) return null
      return readItem(key)
    },

    async decide(owner, id, accept) {
      if (!owner || owner.owner !== true) throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以确认或跳过分享')
      if (owner.authority !== undefined && owner.authority !== null && Number(owner.authority) !== 5) {
        throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以确认或跳过分享')
      }
      const key = typeof id === 'string' ? id.trim() : ''
      if (!key) throw invalid('缺少分享编号')
      const now = nowMs()
      return store.transact((db) => {
        const s = ensureShares(db)
        const item = s.items[key]
        if (!item) throw fail(ERROR_CODES.NOT_FOUND, '分享草稿不存在')
        if (item.state !== 'pending-owner') {
          return { ok: false, state: item.state, reason: item.state === 'rejected' ? 'ALREADY_REJECTED' : 'ALREADY_DECIDED' }
        }
        item.decidedAt = now
        item.decidedBy = clean(owner.userId, 80) || 'owner'
        item.updatedAt = now
        if (accept === true) {
          item.state = 'approved'
          item.confirmed = true
        } else {
          item.state = 'rejected'
          item.confirmed = false
        }
        return { ok: true, state: item.state }
      })
    },

    async publish(id, opts = {}) {
      return serial(() => doPublish(id, opts))
    },

    async recent(scopeKey, limit = 5) {
      const scope = clean(scopeKey, 200)
      if (!scope) return []
      let n = 5
      if (limit !== undefined && limit !== null) {
        const parsed = Number(limit)
        if (Number.isFinite(parsed)) n = Math.max(0, Math.min(20, Math.floor(parsed)))
      }
      if (n === 0) return []
      const rows = await read((db) => {
        const s = ensureShares(db)
        return Object.values(s.items).filter((item) => item && item.scopeKey === scope).map((item) => deepRedact(clone(item)))
      })
      const out = []
      for (const item of rows) {
        const done = (item.deliveries || []).filter((d) => d && d.state === 'delivered')
        if (!done.length) continue
        const lastAt = Math.max(...done.map((d) => Number(d.at) || 0))
        const presented = present(item)
        out.push({
          id: item.id,
          at: lastAt,
          site: item.video.site,
          title: item.video.title,
          author: item.video.author,
          url: item.video.url,
          summary: item.reason || item.video.summary || '',
          text: presented.text,
          messageIds: [...new Set(done.map((d) => d.messageId).filter(Boolean))],
          targets: done.map((d) => clone(d.target)),
        })
      }
      out.sort((a, b) => b.at - a.at)
      return out.slice(0, n)
    },

    async quota(ownerId) {
      const owner = normalizeOwnerId(ownerId)
      const now = nowMs()
      const day = beijingDay(now)
      const used = await read((db) => {
        const s = ensureShares(db)
        const bucket = s.daily[day]
        return bucket ? Number(bucket[owner]) || 0 : 0
      })
      const limit = dailyLimit()
      return { used, limit, remaining: Math.max(0, limit - used), day }
    },

    /** 网关/W4 可用的确认单校验：已确认（approved/partial/failed/unknown/delivered）才允许 share。 */
    async getConfirm(id) {
      const key = typeof id === 'string' ? id.trim() : ''
      if (!key) return { ok: false, state: '', reason: 'INVALID_INPUT' }
      const item = await readItem(key)
      if (!item) return { ok: false, state: '', reason: 'NOT_FOUND' }
      const ok = item.confirmed === true && CONFIRMED_STATES.has(item.state)
      const reason = ok ? '' : item.state === 'rejected' ? 'REJECTED' : item.state === 'delivered' ? 'ALREADY_DELIVERED' : 'NEED_APPROVAL'
      return { ok, state: item.state, reason, ownerId: item.ownerId }
    },

    // ── 订阅 highlights 目标（shares.destinations）：仅主人可配置 ──
    async listDestinations() {
      const rows = await read((db) => clone(ensureShares(db).destinations))
      return rows.filter(Boolean)
    },

    async highlights() {
      return this.listDestinations()
    },

    async addDestination(owner, target) {
      if (!owner || owner.owner !== true) throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以管理分享目标')
      if (owner.authority !== undefined && owner.authority !== null && Number(owner.authority) !== 5) {
        throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以管理分享目标')
      }
      const normalized = normalizeShareTarget(target, { platform: config.platform || 'qq', botId: config.instance, selfId: config.self })
      if (!normalized) throw invalid('分享目标无效')
      if (!targetAuthorized(normalized)) throw fail(ERROR_CODES.FORBIDDEN, '分享目标不在主人已授权的群或会话内')
      const now = nowMs()
      return store.transact((db) => {
        const s = ensureShares(db)
        const key = targetKeyOf(normalized)
        const existing = s.destinations.find((d) => d && targetKeyOf(d) === key)
        if (existing) {
          existing.enabled = true
          existing.label = normalized.label || existing.label || ''
          existing.updatedAt = now
          return { ok: true, duplicate: true, destination: clone(existing) }
        }
        const row = { ...normalized, enabled: true, createdAt: now, createdBy: clean(owner.userId, 80) || 'owner' }
        s.destinations.push(row)
        return { ok: true, duplicate: false, destination: clone(row) }
      })
    },

    async removeDestination(owner, target) {
      if (!owner || owner.owner !== true) throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以管理分享目标')
      if (owner.authority !== undefined && owner.authority !== null && Number(owner.authority) !== 5) {
        throw fail(ERROR_CODES.FORBIDDEN, '仅主人可以管理分享目标')
      }
      const normalized = normalizeShareTarget(target, { platform: config.platform || 'qq', botId: config.instance, selfId: config.self })
      if (!normalized) throw invalid('分享目标无效')
      const key = targetKeyOf(normalized)
      return store.transact((db) => {
        const s = ensureShares(db)
        const before = s.destinations.length
        s.destinations = s.destinations.filter((d) => !d || targetKeyOf(d) !== key)
        return { ok: true, removed: before - s.destinations.length }
      })
    },

    /** 测试与诊断用：当前时刻是否在免打扰时段（北京时间，可跨午夜）。 */
    inQuietHours(now = nowMs()) {
      return inQuiet(now)
    },
  }
}
