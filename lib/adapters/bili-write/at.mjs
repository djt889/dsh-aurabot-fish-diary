/**
 * B 站 @ 我 / 回复我的通知（C14）的只读归一与审批草稿（归属：adapters/bili-write，W11）。
 *
 * 只读、只出草稿：本文件绝不发回复、绝不调用网关/执行器、绝不写任何平台内容。
 * 每条通知只产出一份「请求主人是否回复」的审批草稿（state='pending-owner-confirm'，
 * autoSend=false，needsOwnerText=true），由宿主/responder 拿给主人确认后再走网关。
 *
 * 通道（按优先顺序，失败逐级回退）：
 * 1) provider 的 `bili.account(uid).comments.notifications`（若存在；便于测试注入）；
 * 2) provider 未文档化的 `bili.connect(uid, signal, timeout)` 富对象里的 `comments.notifications`；
 * 3) W1 的 `biliRequest('/x/msgfeed/at' | '/x/msgfeed/reply', …, {signed:false, method:'GET'})`；
 * 4) 都没有 → `{ok:false, items:[], drafts:[], reason, code:'NO_NOTIFICATION_CAPABILITY'}`。
 *
 * 结构与过滤规则照抄 SDK `packages/modules/bilibili/comments.ts:97-98` 与
 * `packages/adapters/bilibili/src/comments.ts:43-72`（只读参考，未复制许可证代码），
 * 以及调研文档 fish-research/bili.md §6；字段做了容错，未在实号上验证。
 */
import { cleanText, fromBiliCode, fromBiliError, normalizeBvid, normalizeRpid } from './common.mjs'

export const AT_FEEDS = Object.freeze(['at', 'reply'])

function toMs(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

function flattenParts(row) {
  const out = []
  const parts = Array.isArray(row?.items) ? row.items : [row]
  for (const part of parts) {
    if (!part || typeof part !== 'object') continue
    const inner = part.item
    if (Array.isArray(inner)) {
      for (const it of inner) if (it && typeof it === 'object') out.push(it)
    } else if (inner && typeof inner === 'object') {
      if (Array.isArray(inner.items)) for (const it of inner.items) if (it && typeof it === 'object') out.push(it)
      else out.push(inner)
    } else {
      out.push(part)
    }
  }
  return out
}

function memberIds(list) {
  const out = []
  if (!Array.isArray(list)) return out
  for (const p of list) {
    if (!p) continue
    if (typeof p === 'string' || typeof p === 'number') out.push(String(p))
    else if (typeof p === 'object') {
      const id = p.mid ?? p.uid ?? p.userId ?? p.user_id ?? p.id
      if (id !== undefined && id !== null) out.push(String(id))
    }
  }
  return out
}

/**
 * 一条原始通知项 → 归一条目；不是「视频 + 回复类 + 确实 @ 我/回复我」的返回 null。
 * @param {any} item
 * @param {{ feed: 'at'|'reply', selfUid: string, at?: number }} context
 */
export function normalizeNotificationItem(item, { feed, selfUid, at = 0 } = {}) {
  if (!item || typeof item !== 'object') return null
  if (item.type !== 'reply' || Number(item.business_id) !== 1) return null
  const oid = normalizeRpid(item.subject_id)
  const rpid = normalizeRpid(item.source_id)
  const rootRaw = item.root_id === undefined || item.root_id === null ? '' : String(item.root_id)
  if (!oid || !rpid || !/^\d+$/.test(rootRaw)) return null
  const rootRpid = normalizeRpid(rootRaw) || rpid

  const uri = typeof item.uri === 'string' ? item.uri : ''
  if (/\/(?:opus|read|dynamic)\//.test(uri)) return null
  const linked = /\/video\/(BV[0-9A-Za-z]{10})(?:[/?#&]|$)/.exec(uri)?.[1] || ''
  const linkedBvid = normalizeBvid(linked)
  const ownBvid = normalizeBvid(item.bvid)
  if (item.bvid && linked && normalizeBvid(item.bvid) !== linkedBvid) return null
  const bvid = ownBvid || linkedBvid
  if (!bvid) return null // 没有 BV 号的通知不做草稿（不猜目标）

  const author = item.user && typeof item.user === 'object' ? item.user : {}
  const authorUid = cleanText(author.mid ?? item.mid ?? item.user_mid ?? author.id ?? '', 40)
  if (authorUid && selfUid && authorUid === String(selfUid)) return null // 自己发的不算通知
  const nickname = cleanText(author.uname ?? author.nickname ?? author.name ?? item.uname ?? item.member?.uname ?? '', 40)

  // 是否真的 @ 我 / 回复我：at_details 或 content.members 里有自己；reply 流视为回复我的评论。
  const mentionedIds = [
    ...memberIds(item.at_details),
    ...memberIds(item.source?.content?.members),
    ...memberIds(item.content?.members),
    ...memberIds(item.source_content?.members),
  ]
  const mentioned = !!selfUid && mentionedIds.includes(String(selfUid))
  const repliedToMe = feed === 'reply'
  if (feed === 'at' && !mentioned) return null
  if (!mentioned && !repliedToMe) return null

  let rawText = ''
  for (const cand of [
    item.source_content, item.target_reply_content, item.content,
    item.source?.content?.message, item.source_content?.content, item.source_content?.message, item.content?.message,
  ]) {
    if (typeof cand === 'string' && cand.trim()) { rawText = cand; break }
  }
  const originalText = rawText.replace(/\u0000/g, '').slice(0, 500)
  const textPreview = cleanText(originalText, 120)
  const rowTime = at || toMs(item.at_time ?? item.reply_time ?? item.time)
  const created = toMs(item.ctime ?? item.created_at ?? item.time) || rowTime

  return {
    id: rpid,
    feed,
    type: 'reply',
    bvid,
    oid,
    rootRpid,
    parentRpid: rpid,
    from: { uid: authorUid, nickname },
    text: originalText,
    textPreview,
    mentioned,
    at: rowTime,
    createdAt: created,
    link: 'https://www.bilibili.com/video/' + bvid,
  }
}

/** 生成一条「请求主人是否回复」的审批草稿；autoSend 恒为 false，绝不发送。 */
export function buildBiliDraft(item, now = 0) {
  const created = Number(item?.createdAt) || Number(item?.at) || (Number.isFinite(Number(now)) ? Number(now) : 0)
  return {
    id: `bili:draft:${item.feed}:${item.id}`,
    state: 'pending-owner-confirm',
    requiresOwnerConfirm: true,
    requiresApproval: true,
    needsOwnerText: true,
    autoSend: false,
    action: 'replyComment',
    site: 'bili',
    link: item.link,
    target: { site: 'bili', bvid: item.bvid, uid: item.from.uid, url: item.link },
    payload: { text: '', rootRpid: item.rootRpid, parentRpid: item.parentRpid },
    notification: {
      id: item.id,
      feed: item.feed,
      at: item.at,
      bvid: item.bvid,
      oid: item.oid,
      rootRpid: item.rootRpid,
      parentRpid: item.parentRpid,
      uid: item.from.uid,
      nickname: item.from.nickname,
      textPreview: item.textPreview,
    },
    originalText: item.text,
    textPreview: item.textPreview,
    replyText: '',
    question: '@ 你 / 回复你的评论来啦，要回一句吗？',
    createdAt: created,
  }
}

/**
 * 通知接口返回（`{code, data}` 或直接 `data`）→ `{ok, items, drafts, cursor, skipped, reason?}`。
 * 只做结构解析与过滤；不发送任何东西。
 */
export function normalizeNotificationPage(payload, { feed, selfUid, limit = 20, now = 0 } = {}) {
  let data = payload
  if (data && typeof data === 'object' && data.data !== undefined && data.items === undefined) data = data.data
  if (!data || typeof data !== 'object') {
    return { ok: false, items: [], drafts: [], skipped: 0, reason: 'B 站通知接口没有返回可读的内容。' }
  }
  const rows = data.items
  if (rows !== undefined && !Array.isArray(rows)) {
    return { ok: false, items: [], drafts: [], skipped: 0, reason: 'B 站通知列表格式不对。' }
  }
  const max = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 20))
  const items = []
  const seen = new Set()
  let skipped = 0
  for (const row of Array.isArray(rows) ? rows : []) {
    const at = toMs(row?.[feed + '_time'] ?? row?.at_time ?? row?.reply_time ?? row?.time)
    for (const raw of flattenParts(row)) {
      const item = normalizeNotificationItem(raw, { feed, selfUid: selfUid ? String(selfUid) : '', at })
      if (!item || seen.has(item.id)) { skipped += 1; continue }
      seen.add(item.id)
      items.push(item)
      if (items.length >= max) break
    }
    if (items.length >= max) break
  }
  const c = data.cursor && typeof data.cursor === 'object' ? data.cursor : null
  const cursor = c
    ? {
        isEnd: c.is_end === true || c.is_end === 1 || c.is_end === '1',
        id: cleanText(c.id ?? '', 40),
        time: Number(c.time) || 0,
      }
    : null
  return {
    ok: true,
    items,
    drafts: items.map((it) => buildBiliDraft(it, now)),
    skipped,
    cursor,
  }
}

function emptyResult(reason, code = 'NO_NOTIFICATION_CAPABILITY') {
  return { ok: false, items: [], drafts: [], reason, code }
}

/**
 * @ 通知读取与草稿（不发送）。
 * @param {{ bili?: any, biliRequest?: Function, clock?: any, uid?: string, signal?: any, timeout?: number, notifications?: Function }} deps
 */
export function createBiliAt(deps = {}) {
  const { bili, clock } = deps
  const biliRequest = typeof deps.biliRequest === 'function' ? deps.biliRequest : null
  const now = () => Number(clock?.now?.() ?? Date.now())

  async function resolveUid(input) {
    const ref = input?.uid ?? input?.accountRef
    const refUid = ref && typeof ref === 'object' ? (ref.uid ?? ref.accountUid ?? ref.id ?? '') : (ref ?? '')
    let wanted = cleanText(refUid || deps.uid || '', 40)
    let ids = []
    if (bili && typeof bili.accounts === 'function') {
      try {
        const list = await bili.accounts()
        if (Array.isArray(list)) ids = list.map((x) => String(x)).filter(Boolean)
      } catch { ids = [] }
    }
    if (!wanted && ids.length === 1) wanted = ids[0]
    return { uid: wanted, ids }
  }

  function queryOf(feed, input) {
    let q = 'platform=web&mobi_app=web&build=0'
    const c = input?.cursor
    if (c && c.id) q += `&id=${encodeURIComponent(String(c.id))}&${feed}_time=${encodeURIComponent(String(Number(c.time) || 0))}`
    return q
  }

  async function readViaProvider(uid, feed, input) {
    // 注入的 notifications 优先（测试/宿主可接它，不必碰 provider 私有 connect）
    const injected = deps.notifications
    if (typeof injected === 'function') {
      return { data: await injected(feed, queryOf(feed, input), { uid }) }
    }
    if (!bili) return null
    let direct = null
    if (typeof bili.account === 'function') {
      try { direct = bili.account(uid) } catch { direct = null }
    }
    if (direct && direct.comments && typeof direct.comments.notifications === 'function') {
      return { data: await direct.comments.notifications(feed, queryOf(feed, input)) }
    }
    // 未文档化机会式路径：provider.connect(uid, signal, timeout) 富对象
    if (typeof bili.connect === 'function') {
      let rich = null
      try { rich = await bili.connect(uid, deps.signal, deps.timeout ?? 10000) } catch (error) {
        return { connectError: error }
      }
      if (rich && rich.comments && typeof rich.comments.notifications === 'function') {
        return { data: await rich.comments.notifications(feed, queryOf(feed, input)) }
      }
      return { connectMissing: true }
    }
    return null
  }

  /**
   * 读取一个通知流并归一出草稿。
   * @param {{ feed?: 'at'|'reply', uid?: string, limit?: number, cursor?: {id:string, time:number} }} [input]
   * @returns {Promise<{ok:boolean, items:any[], drafts:any[], reason?:string, code?:string, category?:string, cursor?:any}>}
   */
  async function atFeed(input = {}) {
    const feed = input.feed === 'reply' ? 'reply' : 'at'
    const { uid, ids } = await resolveUid(input)
    if (!uid) {
      return ids.length > 1
        ? emptyResult('还没选定要查哪个 B 站账号的通知。', 'INVALID_INPUT')
        : emptyResult('B 站账号还没接好，暂时读不了 @ 通知。', 'PLATFORM_LOGIN')
    }
    const limit = input.limit
    const selfUid = uid
    let raw = null
    // 1) provider / 注入通知读取
    try {
      raw = await readViaProvider(uid, feed, input)
    } catch (error) {
      // provider 读取失败：先记下，尝试 biliRequest 兜底
      raw = { providerError: error }
    }
    if (raw && raw.data !== undefined && raw.data !== null) {
      return normalizeNotificationPage(raw.data, { feed, selfUid, limit, now: now() })
    }
    const providerError = raw && (raw.providerError || raw.connectError)
    // 2) W1 的 biliRequest 只读兜底（无需 signature，用登录 cookie）
    if (biliRequest) {
      const params = { platform: 'web', mobi_app: 'web', build: '0' }
      const c = input.cursor
      if (c && c.id) {
        params.id = String(c.id)
        params[feed + '_time'] = String(Number(c.time) || 0)
      }
      let res
      try {
        res = await biliRequest('/x/msgfeed/' + feed, params, { signed: false, method: 'GET', accountUid: uid })
      } catch (error) {
        const mapped = fromBiliError(error, 'pre')
        return emptyResult(mapped.message, mapped.code)
      }
      if (!res || typeof res !== 'object') return emptyResult('B 站通知接口没有回应，暂时读不到通知。', 'PLATFORM_UNAVAILABLE')
      const code = Number(res.code)
      if (code !== 0) {
        // 读通知是只读路径：读到什么码都说明这次什么都没写，按 pre 口径确定没发出。
        const mapped = fromBiliCode(code, res.message, 'pre')
        return emptyResult(mapped.message, mapped.code)
      }
      return normalizeNotificationPage(res.data, { feed, selfUid, limit, now: now() })
    }
    // 3) 无任何通知通道：返回空 + 原因
    if (providerError) {
      const mapped = fromBiliError(providerError, 'pre')
      return emptyResult(mapped.message, mapped.code)
    }
    return emptyResult('B 站通知读取能力还没准备好（公开 SDK 没有通知接口，也没有 Web 请求通道）。', 'NO_NOTIFICATION_CAPABILITY')
  }

  /** 只把已读到的条目转成草稿（不发）。 */
  function drafts(items, extra = {}) {
    const list = Array.isArray(items) ? items : []
    const at = Number.isFinite(Number(extra.now)) ? Number(extra.now) : now()
    return list.map((it) => buildBiliDraft(it, at))
  }

  return { atFeed, drafts, now }
}
