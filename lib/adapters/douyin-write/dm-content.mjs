/**
 * 抖音私信非文字消息 → 给回复流程用的一句话 + 可选媒体（纯函数，页面脚本只负责把字段摘出来）。
 * 字段名参考（未实号核对，候选兼容读）：
 * - terrytz/dy-mcp-server src/injected/api-server.js：type===5 或 aweType 500–599 是表情（url.url_list / display_name / keyword），
 *   type===27 或 aweType===2702 是图片（resource_url.origin_url_list），type===8 或 aweType===800 是分享视频（itemId / content_title / content_name）。
 * - 2061360308/DouYinSparkFlow core/douyin_im.py：分享 aweme_id/awemeId/itemId/item_id，表情 emoji/sticker_id/display_name/sticker_name/alt。
 * - pcmxiao/dsh-douyin-bridge：DOM 类名 MessageItemEmoji / MessageItemImage / MessageItemShareAweme / MessageItemVideo / MessageItemAudio。
 */

const AWEME_ID_RE = /^\d{6,25}$/

function clean(value, max = 60) {
  if (typeof value !== 'string' && typeof value !== 'number') return ''
  return String(value).replace(/[\u0000-\u001f\u007f\u200b-\u200f\ufeff]/g, ' ').replace(/[[\]【】]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function httpUrl(value) {
  const s = typeof value === 'string' ? value.trim() : ''
  return /^https?:\/\/\S+$/i.test(s) && s.length <= 2000 ? s : ''
}

/** 消息归类：share / sticker / image / video / audio / location / unsupported / text / ''（认不出就不回）。 */
export function douyinDmKind(m) {
  if (!m || typeof m !== 'object') return ''
  const type = Number(m.type)
  const awe = Number(m.aweType)
  const dom = String(m.dom || '')
  if (m.awemeId || dom === 'share' || type === 8 || awe === 800) return 'share'
  if (type === 5 || (awe >= 500 && awe < 600) || dom === 'emoji') return 'sticker'
  if (type === 27 || awe === 2702 || dom === 'image') return 'image'
  if (clean(m.text, 1)) return 'text'
  if (dom === 'video' || dom === 'audio' || dom === 'location') return dom
  if (dom === 'unsupport') return 'unsupported'
  return ''
}

/**
 * @param {{ text?: string, type?: number, aweType?: number, dom?: string, awemeId?: string, title?: string, author?: string, name?: string, url?: string }} m
 * @returns {{ text: string, media?: { type: 'sticker'|'image', url?: string, name?: string } } | null}
 */
export function douyinDmText(m) {
  const kind = douyinDmKind(m)
  if (!kind) return null
  if (kind === 'text') return { text: String(m.text) }
  if (kind === 'share') {
    const id = AWEME_ID_RE.test(String(m.awemeId ?? '')) ? String(m.awemeId) : ''
    const title = clean(m.title, 80)
    const author = clean(m.author, 30)
    const parts = ['[分享了一个视频]']
    if (title) parts.push(`《${title}》`)
    if (author) parts.push(`作者：${author}`)
    // 带上标准视频链接，回复流程的 findVideoCandidate 就会按「看视频」处理
    parts.push(id ? `https://www.douyin.com/video/${id}` : '（没拿到视频链接）')
    return { text: parts.join(' ') }
  }
  const url = httpUrl(m.url)
  if (kind === 'sticker') {
    const name = clean(m.name, 20)
    // 续火花在网页版上是一个名字带「火花」的表情（未实号核对）
    const label = /火花/.test(name) ? `[续火花：${name}]` : (name ? `[发了一个表情：${name}]` : '[发了一个表情包]')
    return {
      text: label,
      media: { type: 'sticker', ...(url ? { url } : {}), ...(name ? { name } : {}) },
    }
  }
  if (kind === 'image') return { text: '[发了一张图片]', media: { type: 'image', ...(url ? { url } : {}) } }
  if (kind === 'video') return { text: '[发了一段视频]' }
  if (kind === 'audio') return { text: '[发了一段语音]' }
  if (kind === 'location') return { text: '[发了一个位置]' }
  return { text: '[发了一条网页版看不了的消息]' }
}
