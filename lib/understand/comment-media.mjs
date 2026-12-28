/**
 * 评论里带的表情包 / 配图（归属：understand，2026-12-28 主人：转发的评论里表情包和图片没转出来）。
 * - commentLabel：给模型看的那一行，纯图评论也有字可看（「[配图]」「[表情:名字]」）。
 * - commentMediaOf：评论池里的一条 → [{ type:'sticker'|'image', url, name? }]，只认 http(s)，最多 3 个。
 * - fetchCommentImage / saveCommentImage：下载图（QQ 发 base64，抖音私信上传要本地文件）；失败返回 null / 空串。
 * - sendCommentMediaDouyin：抖音私信里把评论的图一张张发出去（复用 douyinWrite.sendSticker 的 { file } 上传通道）。
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'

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

export async function saveCommentImage(url, { dir = join(tmpdir(), 'fish-diary-media'), ...opts } = {}) {
  const got = await fetchCommentImage(url, opts)
  if (!got) return ''
  try {
    mkdirSync(dir, { recursive: true })
    const file = join(dir, `comment-${createHash('sha1').update(String(url)).digest('hex').slice(0, 16)}.${got.ext}`)
    writeFileSync(file, got.buf)
    return file
  } catch { return '' }
}

/**
 * 抖音私信发评论的图：每张一次 sendSticker({ file })，幂等键各带序号；下载失败的跳过。
 * 返回 [{ ok, code? }]（每张一个，结果不明也只发一次，不补发）。
 */
export async function sendCommentMediaDouyin(writer, intent, media, opts = {}) {
  const out = []
  if (!writer || typeof writer.sendSticker !== 'function') return out
  const list = Array.isArray(media) ? media.slice(0, 3) : []
  for (let i = 0; i < list.length; i++) {
    const file = await (opts.save || saveCommentImage)(list[i].url, opts)
    if (!file) { out.push({ ok: false, code: 'DOWNLOAD_FAILED' }); continue }
    let r = null
    try {
      r = await writer.sendSticker({
        ...intent,
        payload: { file },
        idempotencyKey: intent?.idempotencyKey ? `${intent.idempotencyKey}:img${i}` : undefined,
        requestId: intent?.requestId ? `${intent.requestId}:img${i}` : undefined,
      })
    } catch { r = null }
    out.push({ ok: r?.ok === true, ...(r?.ok ? {} : { code: String(r?.code || r?.kind || 'FAILED') }) })
  }
  return out
}
