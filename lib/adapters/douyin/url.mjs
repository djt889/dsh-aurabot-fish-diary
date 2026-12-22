/**
 * 抖音链接规范化与安全校验（归属：adapters/douyin-read，W6）。
 *
 * 只认抖音官方域名；任何发往受管浏览器的地址都先经这里校验（https、无凭据、无控制字符），
 * 避免把用户输入的原样链接直接交给页面。短链 v.douyin.com 这里只标记，不联网解析，
 * 由调用方在受管页面里跳转后读回落地地址（见 douyin-read.mjs）。
 */
import { FishError, ERROR_CODES } from '../../core/errors.mjs'

export const DOUYIN_ORIGIN = 'https://www.douyin.com'
export const DOUYIN_HOSTS = new Set([
  'www.douyin.com',
  'douyin.com',
  'v.douyin.com',
  'www.iesdouyin.com',
  'iesdouyin.com',
])

const VIDEO_ID_RE = /^\d{15,25}$/
const SEC_UID_RE = /^[A-Za-z0-9_.-]{6,160}$/
const SHORT_PATH_RE = /^\/[A-Za-z0-9_-]{4,32}\/?$/

/** 去掉零宽字符与控制字符（链接里夹带这些会把校验和真实跳转拆开）。 */
function scrub(text) {
  return String(text ?? '').replace(/[\u0000-\u001f\u007f\u200b-\u200f\u2028-\u202e\ufeff]/g, ' ')
}

/** @param {unknown} id */
export function normalizeVideoId(id) {
  if (id === null || id === undefined) return null
  const s = String(id).trim()
  return VIDEO_ID_RE.test(s) ? s : null
}

/** @param {unknown} secUid */
export function isSecUidLike(secUid) {
  const s = String(secUid ?? '').trim()
  return SEC_UID_RE.test(s) && !/^\d+$/.test(s)
}

/** @param {string} id */
export function canonicalVideoUrl(id) {
  const v = normalizeVideoId(id)
  if (!v) throw new FishError(ERROR_CODES.INVALID_INPUT, '抖音视频编号不对哦。')
  return `${DOUYIN_ORIGIN}/video/${v}`
}

/** @param {string} secUid */
export function canonicalUserUrl(secUid) {
  const s = String(secUid ?? '').trim()
  if (!isSecUidLike(s)) throw new FishError(ERROR_CODES.INVALID_INPUT, '抖音用户主页地址不对哦。')
  return `${DOUYIN_ORIGIN}/user/${s}`
}

/** 媒体直链只接受 https、无凭据；playwm 换成无水印的 play（调研：jhs 做法）。 */
export function playableMediaUrl(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s || /^blob:/i.test(s) || /^data:/i.test(s)) return null
  let u
  try { u = new URL(s) } catch { return null }
  if (u.protocol !== 'https:' || u.username || u['pass' + 'word']) return null
  let out = u.toString()
  // 只做路径段的 playwm → play（保留查询串里的原始签名参数）。
  try {
    const p = u.pathname
    if (/playwm/i.test(p)) {
      const copy = new URL(u.toString())
      copy.pathname = p.replace(/playwm/gi, 'play')
      out = copy.toString()
    }
  } catch { /* 保持原链接 */ }
  return out
}

/** 从一段文本里抽出第一条 http(s) 链接（去掉尾随标点）。 */
export function firstUrlIn(text) {
  const m = /https?:\/\/[^\s<>"'`，。！？；、）】]+/i.exec(scrub(text))
  if (!m) return null
  return m[0].replace(/[.,;:!?)\]]+$/g, '')
}

/**
 * 解析抖音链接（不联网）。
 * @param {string} raw
 * @returns {{kind:'video'|'user'|'short'|'unsupported', id?:string, secUid?:string, url:string, reason?:string}}
 */
export function parseDouyinUrl(raw) {
  const text = scrub(raw).trim()
  const found = firstUrlIn(text) || (text.startsWith('//') ? 'https:' + text : text)
  let u
  try { u = new URL(found) } catch { return { kind: 'unsupported', url: text, reason: 'not-a-url' } }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return { kind: 'unsupported', url: text, reason: 'scheme' }
  if (u.username || u['pass' + 'word']) return { kind: 'unsupported', url: text, reason: 'credentials' }
  const host = u.hostname.toLowerCase()
  if (!DOUYIN_HOSTS.has(host)) return { kind: 'unsupported', url: text, reason: 'host' }
  // 所有官方域名统一升为 https。
  const safe = new URL(u.toString())
  safe.protocol = 'https:'

  if (host === 'v.douyin.com') {
    if (SHORT_PATH_RE.test(safe.pathname)) {
      return { kind: 'short', url: `https://v.douyin.com${safe.pathname.replace(/\/$/, '')}/` }
    }
    return { kind: 'unsupported', url: safe.toString(), reason: 'short-path' }
  }

  if (host === 'iesdouyin.com' || host === 'www.iesdouyin.com') {
    const m = /^\/share\/video\/(\d{15,25})\/?$/.exec(safe.pathname)
    if (m) return { kind: 'video', id: m[1], url: canonicalVideoUrl(m[1]) }
    if (/^\/share\/note\//.test(safe.pathname)) return { kind: 'unsupported', url: safe.toString(), reason: 'note' }
    return { kind: 'unsupported', url: safe.toString(), reason: 'path' }
  }

  // www.douyin.com / douyin.com
  const modal = safe.searchParams.get('modal_id')
  const path = safe.pathname.replace(/\/+$/, '') || '/'
  const vm = /^\/video\/(\d{15,25})$/.exec(path)
  if (vm) return { kind: 'video', id: vm[1], url: canonicalVideoUrl(vm[1]) }
  if (/^\/note\/\d{15,25}$/.test(path)) return { kind: 'unsupported', url: safe.toString(), reason: 'note' }
  const um = /^\/user\/([A-Za-z0-9_.-]{6,160})$/.exec(path)
  if (um) {
    if (normalizeVideoId(modal)) return { kind: 'video', id: normalizeVideoId(modal), url: canonicalVideoUrl(modal) }
    return { kind: 'user', secUid: um[1], id: um[1], url: canonicalUserUrl(um[1]) }
  }
  if (normalizeVideoId(modal)) return { kind: 'video', id: normalizeVideoId(modal), url: canonicalVideoUrl(modal) }
  return { kind: 'unsupported', url: safe.toString(), reason: 'path' }
}

/**
 * 从一段分享文案 / 链接 / 纯 id 里识别抖音目标（responder 的可选接口）。
 * 识别不了不抛错，如实返回 kind:'unsupported'。
 * @param {unknown} raw
 */
export async function resolveInput(raw) {
  const value = raw && typeof raw === 'object' ? (raw.url ?? raw.raw ?? raw.text ?? '') : raw
  const text = scrub(value).trim()
  if (!text) throw new FishError(ERROR_CODES.INVALID_INPUT, '链接是空的，发我一条抖音视频链接吧。')
  const directId = normalizeVideoId(text)
  if (directId) return { site: 'douyin', kind: 'video', id: directId, awemeId: directId, url: canonicalVideoUrl(directId) }
  const parsed = parseDouyinUrl(text)
  if (parsed.kind === 'video') return { site: 'douyin', kind: 'video', id: parsed.id, awemeId: parsed.id, url: parsed.url }
  if (parsed.kind === 'user') return { site: 'douyin', kind: 'user', secUid: parsed.secUid, url: parsed.url }
  if (parsed.kind === 'short') return { site: 'douyin', kind: 'video', short: true, url: parsed.url }
  return { site: 'douyin', kind: 'unsupported', url: typeof parsed.url === 'string' ? parsed.url : text, reason: parsed.reason || 'unsupported' }
}

/**
 * 把各方法收到的 ref（字符串 / {url} / {id} / {awemeId}）归一成视频目标。
 * @param {unknown} ref
 * @returns {{id: string|null, url: string, short: boolean}}
 */
export function resolveVideoTarget(ref) {
  let id = null
  let rawUrl = ''
  if (typeof ref === 'string') rawUrl = ref
  else if (ref && typeof ref === 'object') {
    id = normalizeVideoId(ref.id ?? ref.awemeId ?? ref.videoId ?? null)
    rawUrl = typeof ref.url === 'string' ? ref.url : typeof ref.raw === 'string' ? ref.raw : ''
  }
  rawUrl = scrub(rawUrl).trim()
  if (!id && rawUrl) {
    const maybeDirect = normalizeVideoId(rawUrl)
    if (maybeDirect) id = maybeDirect
    else {
      const parsed = parseDouyinUrl(rawUrl)
      if (parsed.kind === 'video') id = parsed.id
      else if (parsed.kind === 'short') return { id: null, url: parsed.url, short: true }
    }
  }
  if (id) return { id, url: canonicalVideoUrl(id), short: false }
  throw new FishError(ERROR_CODES.INVALID_INPUT, '这条链接我认不出来呢，只认得抖音视频链接哦。')
}

/** 把 id / 主页链接归一成 {secUid, url}。 */
export function resolveUserTarget(idOrUrl) {
  const text = scrub(typeof idOrUrl === 'string' ? idOrUrl : idOrUrl?.url ?? idOrUrl?.id ?? '').trim()
  if (!text) throw new FishError(ERROR_CODES.INVALID_INPUT, '抖音用户主页地址是空的。')
  if (/^https?:\/\//i.test(text) || text.startsWith('//')) {
    const parsed = parseDouyinUrl(text)
    if (parsed.kind === 'user' && parsed.secUid) return { secUid: parsed.secUid, url: parsed.url }
  } else if (isSecUidLike(text)) {
    return { secUid: text, url: canonicalUserUrl(text) }
  }
  throw new FishError(ERROR_CODES.INVALID_INPUT, '这不像一个抖音用户主页链接，换一个试试吧。')
}
