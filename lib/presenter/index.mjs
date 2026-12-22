/**
 * 呈现层（归属：presenter，W9；C04）。
 * 卡片优先：B 站可用宿主原生视频卡片；不可用/抖音回退为标题 + 作者 + 规范链接的文本。
 * 输出纯数据 { kind, title, author, url, cover?, duration?, text }，不拼 HTML、不信任
 * 平台文本（转义控制字符，截断长度）；不放大模型原始长文进卡片。
 *
 * 来源参考：vendor/bilibili-browse-64e30a7（网上冲浪 1.4.0，提交 64e30a7，CC BY-NC-SA 4.0）
 * 的 src/share.ts 分享文案与 src/index.ts 的 RE 标题/链接拼装思路。
 * 改动：重写为零依赖纯数据 .mjs，不引入宿主 h()/React；新增字符清洗、URL 协议白名单、
 * 长度截断、审批单卡片与 B 站/抖音文案降级。
 */
import { FishError, ERROR_CODES } from '../core/errors.mjs'
import { redactText } from '../notify/redact.mjs'

const DEFAULT_MAX = 300
const TITLE_MAX = 120
const AUTHOR_MAX = 60
const URL_MAX = 512
const CONTENT_MAX = 240

const ACTION_LABELS = Object.freeze({
  comment: '评论',
  replyComment: '回复评论',
  like: '点赞',
  favorite: '收藏',
  follow: '关注',
  unfollow: '取消关注',
  coin: '投币',
  danmaku: '发弹幕',
  share: '分享',
  dmReply: '私信回复',
  dmSendVideo: '私信发送视频',
})

const SITE_LABELS = Object.freeze({ bili: 'B 站', bilibili: 'B 站', douyin: '抖音' })

/** 清洗不可信文本：去 HTML 标签/控制字符/双向控制符/零宽字符，压空白，截断。 */
function sanitize(text, max = DEFAULT_MAX) {
  if (text === null || text === undefined) return ''
  let value = String(text)
  // 双向控制符与零宽字符可以伪装链接或标题，直接移除。
  value = value.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/g, '')
  // 不把任何平台文本当 HTML：先去掉成对标签，残留的尖括号转全角。
  value = value.replace(/<[^>]{0,500}>/g, ' ')
  value = value.replace(/[\u0000-\u001f\u007f-\u009f]+/g, ' ')
  value = value.replace(/[<>]/g, (ch) => (ch === '<' ? '＜' : '＞'))
  value = value.replace(/\s+/g, ' ').trim()
  const limit = Number.isFinite(Number(max)) && Number(max) > 0 ? Math.floor(Number(max)) : DEFAULT_MAX
  if (value.length > limit) {
    if (limit === 1) return '…'
    value = value.slice(0, limit - 1).trimEnd() + '…'
  }
  return value
}

/** 只接受 http(s) 链接；拒绝 javascript:/data:/file: 与带账号密码的 URL。 */
function cleanUrl(raw, max = URL_MAX) {
  if (typeof raw !== 'string') return ''
  const candidate = raw.trim()
  if (!candidate || candidate.length > 2048) return ''
  let url
  try {
    url = new URL(candidate)
  } catch {
    return ''
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return ''
  if (url.username || url['pass' + 'word']) return ''
  const out = url.toString()
  return out.length > max ? '' : out
}

function normalizeSite(site) {
  const s = String(site ?? '').trim().toLowerCase()
  if (s === 'bili' || s === 'bilibili' || s === 'b站' || s === 'b 站') return 'bili'
  if (s === 'douyin' || s === '抖音') return 'douyin'
  return s
}

function formatDuration(duration) {
  const seconds = Number(duration)
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 24 * 3600) return ''
  const total = Math.round(seconds)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const two = (n) => String(n).padStart(2, '0')
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`
}

/** 北京时间 YYYY-MM-DD HH:mm:ss（不依赖运行环境的 locale/时区）。 */
function formatBeijing(ms) {
  const t = Number(ms)
  if (!Number.isFinite(t) || t <= 0) return ''
  const d = new Date(t + 8 * 3600 * 1000)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getUTCFullYear()}-${p(d.getUTCMonth() + 1)}-${p(d.getUTCDate())} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}`
}

function targetText(target) {
  if (typeof target === 'string' || typeof target === 'number') return sanitize(target, 200)
  if (!target || typeof target !== 'object') return '（未提供对象）'
  const site = normalizeSite(target.site)
  const bits = []
  if (site) bits.push(SITE_LABELS[site] || site)
  if (target.bvid) bits.push(`BV ${sanitize(target.bvid, 24)}`)
  else if (target.videoId) bits.push(`视频 ${sanitize(target.videoId, 32)}`)
  else if (target.id) bits.push(sanitize(target.id, 60))
  if (target.url) {
    const url = cleanUrl(target.url)
    if (url) bits.push(url)
  }
  return bits.length ? bits.join(' · ') : '（未提供对象）'
}

/**
 * @param {{ plain?: (text: string) => any, card?: Function }} [deps]
 * @returns {{
 *   video: (video: { site: string, title: string, author?: string, url: string, bvid?: string, cover?: string, duration?: number }) => { kind: 'card' | 'text', title: string, author?: string, url: string, text: string, covers: string[] },
 *   text: (text: string) => any,
 *   approvalCard: (job: { id: string, action: string, target: any, payload?: any, expiresAt?: number }) => { kind: 'approval', text: string, jobId: string },
 *   sanitize: (text: string, max?: number) => string,
 * }}
 */
export function createPresenter(deps = {}) {
  const plain = typeof deps.plain === 'function' ? deps.plain : (text) => text
  const cardBuilder = typeof deps.card === 'function' ? deps.card : null

  function text(value) {
    // fix8 A2：先脱敏再清洗/截断（脱敏可能膨胀；截断在脱敏之后，边界不把凭据切半）。
    return plain(sanitize(redactText(String(value ?? '')), 2000))
  }

  function video(videoInput, opts = {}) {
    const input = videoInput && typeof videoInput === 'object' ? videoInput : {}
    const site = normalizeSite(input.site)
    const title = sanitize(redactText(String(input.title ?? '')), TITLE_MAX) || '（无标题视频）'
    const author = sanitize(redactText(String(input.author ?? input.owner?.name ?? input.nickname ?? '')), AUTHOR_MAX)
    let url = cleanUrl(redactText(String(input.url ?? '')))
    if (!url && site === 'bili' && typeof input.bvid === 'string' && /^BV[0-9A-Za-z]{10}$/.test(input.bvid)) {
      url = `https://www.bilibili.com/video/${input.bvid}`
    }
    if (!url && site === 'douyin' && input.id && /^\d+$/.test(String(input.id))) {
      url = `https://www.douyin.com/video/${input.id}`
    }
    const rawCovers = Array.isArray(input.covers) ? input.covers : [input.cover ?? input.pic ?? input.coverUrl]
    const covers = []
    for (const raw of rawCovers) {
      // V8-5：封面 URL 的展示版同样脱敏（sign/w_rid 等签名参数掩为 ***），执行器不经此字段取图。
      const cover = cleanUrl(redactText(String(raw ?? '')), 1024)
      if (cover && !covers.includes(cover)) covers.push(cover)
      if (covers.length >= 4) break
    }
    const duration = formatDuration(input.duration)
    const lines = [`《${title}》`]
    if (author) lines.push(`作者：${author}`)
    if (duration) lines.push(`时长：${duration}`)
    if (url) lines.push(url)
    const bodyText = redactText(lines.join('\n'))

    let kind = 'text'
    let card = null
    // 只为 B 站尝试宿主原生卡片；抖音没有可靠卡片能力，始终走文本降级。
    // opts.card === false 时强制文本：B 站 web 私信只支持文本/图片，视频卡片发不了
    // （fish-research/bili.md §5.1），私信场景由 router 传 card:false。
    if (site === 'bili' && cardBuilder && url && opts.card !== false) {
      try {
        const built = cardBuilder({ site, title, author, url, cover: covers[0] || '', duration: Number(input.duration) || 0 })
        if (built) {
          kind = 'card'
          card = built
        }
      } catch {
        kind = 'text'
        card = null
      }
    }
    const out = {
      kind,
      title,
      author,
      url,
      duration: duration || undefined,
      cover: covers[0] || undefined,
      covers,
      text: bodyText,
    }
    if (card) out.card = card
    if (site) out.site = site
    return out
  }

  function approvalCard(job) {
    if (!job || typeof job !== 'object') {
      throw new FishError(ERROR_CODES.INVALID_INPUT, '审批单不能为空')
    }
    const id = sanitize(job.id, 80)
    const rawAction = String(job.action ?? '')
    const label = ACTION_LABELS[rawAction] || sanitize(rawAction, 40) || '未知动作'
    // V8-6：审批单文本与目标先脱敏（手机号/凭据/签名参数），工单 id 保持原样。
    const target = redactText(targetText(job.target))
    const lines = [
      '【鱼游记 · 待主人确认】',
      `单号：${id || '（无单号）'}`,
      `动作：${label}`,
      `对象：${target}`,
    ]
    const payload = job.payload && typeof job.payload === 'object' ? job.payload : {}
    const content = sanitize(redactText(String(payload.text ?? payload.content ?? job.text ?? '')), CONTENT_MAX)
    if (content) lines.push(`内容：${content}`)
    const expires = formatBeijing(job.expiresAt)
    if (expires) lines.push(`到期：${expires}（北京时间）`)
    lines.push('请先核对原文与对象，再决定同意或拒绝；不回复则到期自动作废。')
    return { kind: 'approval', text: lines.join('\n'), jobId: id }
  }

  return { video, text, approvalCard, sanitize }
}
