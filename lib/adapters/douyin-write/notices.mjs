/**
 * 抖音 @ 通知（C15）的离线归一与草稿（归属：adapters/douyin-write，W12）。
 *
 * 只读：把通知接口的 notice_list_v2 归一成结构化条目，并为每条生成「待主人确认」的回复草稿。
 * 绝不自动回复、绝不调用网关/执行器。通知接口结构来自第三方 Go 实现的旁证（research §5.2），
 * 本机未实号验证，字段名做了容错。
 */
import { HOME } from './selectors.mjs'

export const MAX_COMMENT_LENGTH = 1000
const FORBIDDEN_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function str(v) {
  if (typeof v === 'string') return v
  if (typeof v === 'number' && Number.isFinite(v)) return String(v)
  return ''
}

function toMs(raw) {
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.round(n * 1000) : Math.round(n)
}

/** 校验回复草稿文本；合法返回 ''，否则返回中文原因。 */
export function validateReplyText(text, max = MAX_COMMENT_LENGTH) {
  if (typeof text !== 'string' || !text.trim()) return '回复内容不能是空的。'
  if (text.length > (Number.isFinite(max) ? max : MAX_COMMENT_LENGTH)) return `回复内容太长了，最多 ${max} 个字。`
  if (FORBIDDEN_CTRL.test(text)) return '回复内容里有不能用的字符。'
  return ''
}

/**
 * 原始通知条目 → 归一条目（字段容错）。
 * 2026-12-25 实号的「回复了你的评论」：{ nid_str, type, create_time, aweme_id,
 *   comment: { comment: { cid, text, user }, aweme: { desc } } }，评论包在两层 comment 里。
 */
export function normalizeMention(raw, index = 0) {
  if (!isObj(raw)) return null
  const bag = isObj(raw.comment) ? raw.comment : {}
  const comment = isObj(bag.comment) ? bag.comment : bag
  const from = isObj(raw.from_user) ? raw.from_user : (isObj(raw.user) ? raw.user : (isObj(raw.from) ? raw.from : (isObj(raw.user_info) ? raw.user_info : (isObj(comment.user) ? comment.user : {}))))
  const aweme = isObj(raw.aweme) ? raw.aweme : (isObj(raw.item) ? raw.item : (isObj(bag.aweme) ? bag.aweme : (isObj(comment.aweme) ? comment.aweme : (isObj(comment.video) ? comment.video : {}))))
  const awemeId = str(raw.aweme_id ?? raw.awemeId ?? aweme.aweme_id ?? aweme.awemeId ?? raw.item_id ?? '')
  const commentId = str(raw.cid ?? raw.comment_id ?? raw.commentId ?? comment.cid ?? comment.comment_id ?? '')
  const id = str(raw.id ?? raw.notice_id ?? raw.nid_str ?? raw.nid ?? raw.notification_id ?? '') || `mention-${index}-${toMs(raw.create_time ?? raw.timestamp ?? raw.at ?? raw.time) || index}`
  const nickname = str(from.nickname ?? from.nick_name ?? from.nickName ?? raw.from_nickname ?? raw.nickname ?? '').slice(0, 60)
  const uid = str(from.uid ?? from.user_id ?? from.userId ?? raw.from_uid ?? raw.uid ?? '')
  const text = str(raw.content ?? raw.text ?? comment.content ?? comment.text ?? raw.comment_text ?? raw.title ?? '').replace(/\u0000/g, '').slice(0, 1000)
  const at = toMs(raw.create_time ?? raw.timestamp ?? raw.at ?? raw.time ?? 0)
  const link = awemeId ? `${HOME}video/${awemeId}` : HOME
  return {
    id,
    type: 'mention',
    awemeId,
    commentId,
    from: { uid, nickname },
    text,
    videoTitle: str(aweme.desc ?? aweme.title ?? '').replace(/\s+/g, ' ').slice(0, 120),
    at,
    link,
  }
}

/**
 * 通知接口 JSON → { ok, items, drafts, unread } 或 { ok:false, reason }。
 * status_code 非 0 的语义交给调用方 classify，这里只做结构解析。
 */
export function normalizeNoticeList(json, { limit = 20, now = 0 } = {}) {
  const payload = json
  if (!isObj(payload)) return { ok: false, reason: '通知接口没有返回可读的 JSON。' }
  // 实号的 notice_list_v2 是空数组、数据在 notice_list：v2 有内容才用 v2
  const pickList = (o) => (Array.isArray(o.notice_list_v2) && o.notice_list_v2.length ? o.notice_list_v2 : o.notice_list ?? o.notice_list_v2)
  const listRaw = pickList(payload) ?? (isObj(payload.data) ? pickList(payload.data) : undefined)
  if (listRaw !== undefined && !Array.isArray(listRaw)) return { ok: false, reason: '通知列表格式不对。' }
  const list = Array.isArray(listRaw) ? listRaw : []
  const max = Math.max(1, Math.min(50, Number.isFinite(Number(limit)) ? Math.floor(Number(limit)) : 20))
  const items = []
  for (let i = 0; i < list.length && items.length < max; i++) {
    const item = normalizeMention(list[i], i)
    // 只留评论类通知（回复我的、@我的）；赞和关注没有评论编号，回不了
    if (!item || !item.commentId || !item.awemeId) continue
    items.push({ ...item, draft: buildDraft(item, '', now) })
  }
  const unread = Number(payload.unread_count ?? payload.unread ?? payload.data?.unread_count)
  return { ok: true, items, drafts: items.map((it) => it.draft), unread: Number.isFinite(unread) ? unread : null }
}

/** 生成一条「待主人确认」的回复草稿；autoSend 恒为 false。 */
export function buildDraft(mention, replyText = '', now = 0) {
  const awemeId = str(mention && mention.awemeId)
  const commentId = str(mention && (mention.commentId ?? mention.cid ?? mention.rootRpid))
  const link = str(mention && mention.link) || (awemeId ? `${HOME}video/${awemeId}` : HOME)
  const target = { site: 'douyin', awemeId }
  if (commentId) target.commentId = commentId
  const payload = { text: typeof replyText === 'string' ? replyText : '' }
  if (commentId) payload.rootRpid = commentId
  return {
    id: `draft:${str(mention && mention.id) || 'mention'}`,
    state: 'pending-owner-confirm',
    requiresOwnerConfirm: true,
    autoSend: false,
    action: 'replyComment',
    site: 'douyin',
    link,
    target,
    payload,
    originalText: str(mention && mention.text),
    replyText: typeof replyText === 'string' ? replyText : '',
    createdAt: Number.isFinite(Number(now)) ? Number(now) : 0,
  }
}
