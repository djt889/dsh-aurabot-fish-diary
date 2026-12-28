/**
 * 评论里带的表情包 / 配图（归属：understand，2026-12-28 主人：转发的评论里表情包和图片没转出来）。
 * - commentLabel：给模型看的那一行，纯图评论也有字可看（「[配图]」「[表情:名字]」）。
 * - commentMediaOf：评论池里的一条 → [{ type:'sticker'|'image', url, name? }]，只认 http(s)，最多 3 个。
 * - fetchCommentImage：下载图（QQ 转评论时图和文字放一条消息，发 base64）；失败返回 null。
 * 抖音私信转评论不再补发评论的图（2026-12-28 主人：要一起转过来，不是额外补图；评论卡片是抖音生成的，塞不进图）。
 */

const MAX_BYTES = 5 * 1024 * 1024
const EXT = { 'image/gif': 'gif', 'image/png': 'png', 'image/webp': 'webp', 'image/jpeg': 'jpg', 'image/jpg': 'jpg' }

function httpUrl(raw) {
  const s = String(raw ?? '').trim()
  return /^https?:\/\/[^\s]+$/i.test(s) ? s.slice(0, 1000) : ''
}

export function commentMediaOf(c) {
  if (!c || typeof c !== 'object') return []
  if (Array.isArray(c.media)) {
    return c.media
      .map((m) => (m && httpUrl(m.url) ? { type: m.type === 'sticker' ? 'sticker' : 'image', url: httpUrl(m.url), ...(m.name ? { name: String(m.name).slice(0, 20) } : {}) } : null))
      .filter(Boolean).slice(0, 3)
  }
  const out = []
  const s = httpUrl(c.sticker?.url)
  if (s) out.push({ type: 'sticker', url: s, ...(c.sticker.name ? { name: String(c.sticker.name).slice(0, 20) } : {}) })
  for (const u of Array.isArray(c.images) ? c.images : []) {
    const url = httpUrl(u)
    if (url && !out.some((m) => m.url === url)) out.push({ type: 'image', url })
  }
  return out.slice(0, 3)
}

export function commentLabel(c, max = 150) {
  const text = String(c?.text ?? '').replace(/\s+/g, ' ').trim()
  const tags = commentMediaOf(c).map((m) => (m.type === 'sticker' ? `[表情:${m.name || '表情包'}]` : '[配图]'))
  return [text, ...tags].filter(Boolean).join(' ').slice(0, max)
}

export async function fetchCommentImage(url, { fetch: fetchImpl = globalThis.fetch, timeoutMs = 10000 } = {}) {
  const u = httpUrl(url)
  if (!u || typeof fetchImpl !== 'function') return null
  try {
    // 抖音图床不带来源页时常回 403
    const res = await fetchImpl(u, { headers: { referer: 'https://www.douyin.com/' }, signal: AbortSignal.timeout(timeoutMs) })
    if (!res?.ok) return null
    const type = String(res.headers?.get?.('content-type') || '').split(';')[0].trim().toLowerCase()
    const ext = EXT[type]
    if (!ext) return null
    const buf = Buffer.from(await res.arrayBuffer())
    return buf.length && buf.length <= MAX_BYTES ? { buf, ext } : null
  } catch { return null }
}
