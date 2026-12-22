/**
 * B 站只读适配的解析与归一化辅助（W5）。
 * 移植自 vendor/bilibili-browse-64e30a7/src/public-video.ts、public-client.ts（CC BY-NC-SA 4.0，
 * 上游「网上冲浪」1.4.0，提交 64e30a7）。改动：拆成纯函数；补充 av/用户空间/动态/分享文案/
 * 短链识别；严格正向 isPublic；候选与评论/动态/通知归一化；媒体地址白名单；不读取 cookie。
 */
import { FishError, PlatformError } from '../../core/errors.mjs'

export const MAX_SHORT_HOPS = 5
const SHORT_HOSTS = new Set(['b23.tv', 'www.b23.tv', 'bili2233.cn', 'www.bili2233.cn'])
const KNOWN_HOSTS = new Set([
  'bilibili.com',
  'www.bilibili.com',
  'm.bilibili.com',
  'space.bilibili.com',
  't.bilibili.com',
  ...SHORT_HOSTS,
])
const BV_RE = /^BV[0-9A-Za-z]{10}$/

function invalid(message, details) {
  return new FishError('INVALID_INPUT', message, details)
}

/** 去标签、解码常见实体、去掉控制字符并收敛空白。 */
export function cleanText(value, max = 400) {
  if (typeof value === 'number' && Number.isFinite(value)) value = String(value)
  if (typeof value !== 'string') return ''
  const named = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ldquo: '“', rdquo: '”', hellip: '…', mdash: '—' }
  let text = value
    .replace(/<[^>]*>/g, '')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name) => {
      if (name[0] === '#') {
        const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : parseInt(name.slice(1), 10)
        try {
          return Number.isFinite(code) ? String.fromCodePoint(code) : ''
        } catch {
          return ''
        }
      }
      const hit = named[name.toLowerCase()]
      return hit === undefined ? '' : hit
    })
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim()
  return max > 0 ? text.slice(0, max) : text
}

/** 把「1.2万」「3.4亿」「1,234」「--」等计数转成非负整数；无法识别时为 0（不编造）。 */
export function parseCount(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0
  if (typeof value !== 'string') return 0
  const raw = value.trim().replace(/,/g, '').replace(/\+$/, '')
  if (!raw || raw === '-' || raw === '--') return 0
  const match = /^(\d+(?:\.\d+)?)\s*(万|亿|w|W)?/.exec(raw)
  if (!match) return 0
  const base = Number(match[1])
  if (!Number.isFinite(base)) return 0
  const unit = match[2]
  const scale = unit === '亿' ? 1e8 : unit ? 1e4 : 1
  return Math.trunc(base * scale)
}

/** 秒数或 "MM:SS" / "HH:MM:SS" → 非负整数秒。 */
export function parseDuration(value) {
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.round(value) : 0
  if (typeof value !== 'string') return 0
  const raw = value.trim()
  if (!raw) return 0
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const n = Number(raw)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
  const parts = raw.split(':').map((p) => Number(p))
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) return 0
  return Math.trunc(parts.reduce((acc, n) => acc * 60 + n, 0))
}

/** 秒级时间戳或毫秒时间戳 → 毫秒；缺失/非法 → 0。 */
export function toMs(value) {
  const n = typeof value === 'string' && value.trim() !== '' ? Number(value) : value
  if (typeof n !== 'number' || !Number.isFinite(n) || n <= 0) return 0
  return n < 1e12 ? Math.trunc(n * 1000) : Math.trunc(n)
}

function toSeconds(ms) {
  return ms > 0 ? Math.floor(ms / 1000) : 0
}

function stripTrailingPunct(text) {
  let out = text
  let prev = ''
  while (out !== prev) {
    prev = out
    out = out.replace(/[)\]}>.,;:!?'"，。；：！？、）】》”’…]+$/u, '')
  }
  return out
}

/** 从分享文案里抽出候选 URL（http/https，或无协议 b23.tv / bili2233.cn）。 */
function findUrls(text) {
  const out = []
  const re = /(?:https?:\/\/|\b(?:www\.)?(?:b23\.tv|bili2233\.cn)\/)[^\s<>"'`，。！？、；：）】》]+/gi
  let match
  while ((match = re.exec(text))) {
    out.push(stripTrailingPunct(match[0]))
    if (out.length >= 8) break
  }
  return out
}

function hostOf(url) {
  return url.hostname.toLowerCase()
}

function canonicalHost(host) {
  return host === 'bilibili.com' ? 'www.bilibili.com' : host
}

function videoLink(bvid, aid, part) {
  const base = bvid ? `https://www.bilibili.com/video/${bvid}` : `https://www.bilibili.com/video/av${aid}`
  return part > 1 ? `${base}?p=${part}` : base
}

function parsePart(value) {
  const n = Number(value)
  return Number.isSafeInteger(n) && n >= 1 ? n : 1
}

/** 同步解析一个规范 B 站 URL（不跟随短链）。 */
export function parseBiliUrl(input) {
  let url
  try {
    url = input instanceof URL ? new URL(input.href) : new URL(String(input))
  } catch {
    throw invalid('这不是可识别的 B 站链接')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('这不是可识别的 B 站链接')
  if (url.username || url.password) throw invalid('链接格式不安全')
  const host = hostOf(url)
  if (!KNOWN_HOSTS.has(host)) throw invalid('这不是可识别的 B 站链接')
  if (url.port && url.port !== '80' && url.port !== '443') throw invalid('链接格式不安全')
  const path = url.pathname || '/'

  // 视频：/video/BV… 或 /video/av…
  const vid = /^\/video\/(bv[0-9A-Za-z]{10}|av\d+)(?:\/|$)/i.exec(path)
  if (vid && ['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) {
    const token = vid[1]
    const part = parsePart(url.searchParams.get('p'))
    if (/^bv/i.test(token)) {
      const bvid = 'BV' + token.slice(2)
      if (!BV_RE.test(bvid)) throw invalid('BV 号格式不正确')
      return { site: 'bili', kind: 'video', bvid, part, url: videoLink(bvid, null, part) }
    }
    const aid = token.slice(2).replace(/^0+(?=\d)/, '')
    if (!aid) throw invalid('av 号格式不正确')
    return { site: 'bili', kind: 'video', aid, part, url: videoLink(null, aid, part) }
  }

  // 用户空间：space.bilibili.com/<mid>[/...]、m/www.bilibili.com/space/<mid>[/...]
  if (host === 'space.bilibili.com') {
    const m = /^\/(\d{1,20})(?:\/|$)/.exec(path)
    if (m) return userRef(m[1])
    return unsupportedUrl(url)
  }
  if (['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) {
    const m = /^\/space\/(\d{1,20})(?:\/|$)/.exec(path)
    if (m) return userRef(m[1])
  }

  // 动态：t.bilibili.com/<id>、www/m.bilibili.com/opus/<id>、m/www.bilibili.com/dynamic/<id>
  if (host === 't.bilibili.com') {
    const m = /^\/([0-9A-Za-z]{6,40})(?:\/|$)/.exec(path)
    if (m) return dynamicRef(m[1])
    return unsupportedUrl(url)
  }
  if (['bilibili.com', 'www.bilibili.com', 'm.bilibili.com'].includes(host)) {
    const m = /^\/(?:opus|dynamic)\/([0-9A-Za-z]{6,40})(?:\/|$)/.exec(path)
    if (m) return dynamicRef(m[1])
  }

  return unsupportedUrl(url)
}

function userRef(rawUid) {
  const mid = String(rawUid).replace(/^0+(?=\d)/, '')
  if (!/^[1-9]\d{0,19}$/.test(mid)) throw invalid('用户 UID 无效')
  return { site: 'bili', kind: 'user', mid, url: `https://space.bilibili.com/${mid}` }
}

function dynamicRef(id) {
  return { site: 'bili', kind: 'dynamic', dynamicId: id, url: `https://t.bilibili.com/${id}` }
}

function unsupportedUrl(url) {
  const host = canonicalHost(hostOf(url))
  return {
    site: 'bili',
    kind: 'unsupported',
    url: `https://${host}${url.pathname || '/'}`,
  }
}

/**
 * 同步解析原始输入中的第一个目标（不联网）。b23/短链只返回 { kind: 'short', url } 标记，
 * 由调用方通过 followShort 跟随（见 resolveBiliInput）。
 */
export function locateBiliTarget(raw) {
  if (typeof raw !== 'string') throw invalid('请提供 B 站链接或 BV 号')
  const text = raw.trim()
  if (!text) throw invalid('请提供 B 站链接或 BV 号')
  if (text.length > 4096) throw invalid('输入内容过长')

  const candidates = findUrls(text)
  if (candidates.length) {
    let short = null
    for (const candidate of candidates) {
      let url
      try {
        url = new URL(/^https?:\/\//i.test(candidate) ? candidate : `https://${candidate}`)
      } catch {
        continue
      }
      if (url.protocol !== 'http:' && url.protocol !== 'https:') continue
      const host = hostOf(url)
      if (!KNOWN_HOSTS.has(host)) continue
      if (url.username || url.password) throw invalid('链接格式不安全')
      if (url.port && url.port !== '80' && url.port !== '443') throw invalid('链接格式不安全')
      if (SHORT_HOSTS.has(host) && /^\/[0-9A-Za-z_-]+\/?$/.test(url.pathname) && url.pathname !== '/') {
        if (!short) short = url
        continue
      }
      return parseBiliUrl(url)
    }
    if (short) return { site: 'bili', kind: 'short', url: short }
    throw invalid('这不是可识别的 B 站链接')
  }

  // 裸 BV / av（可带 ?p=N / &p=N）
  const tokenRe = /(?:^|[^0-9A-Za-z])(bv[0-9A-Za-z]{10}|av\d+)(?![0-9A-Za-z])(\?[^\s#]*)?/i
  const m = tokenRe.exec(text)
  if (!m) throw invalid('请提供 B 站链接、BV 号或 av 号')
  const token = m[1]
  let part = 1
  if (m[2]) {
    const p = /(?:[?&])p=(\d+)/i.exec(m[2])
    if (p) part = parsePart(p[1])
  }
  if (/^bv/i.test(token)) {
    const bvid = 'BV' + token.slice(2)
    if (!BV_RE.test(bvid)) throw invalid('BV 号格式不正确')
    return { site: 'bili', kind: 'video', bvid, part, url: videoLink(bvid, null, part) }
  }
  const aid = token.slice(2).replace(/^0+(?=\d)/, '')
  if (!aid) throw invalid('av 号格式不正确')
  return { site: 'bili', kind: 'video', aid, part, url: videoLink(null, aid, part) }
}

/**
 * 解析输入；遇到 b23.tv / bili2233.cn 短链时调用 followShort(url) 拿 { location?, status?, error? }。
 * 最多跟随 MAX_SHORT_HOPS 次；循环、超次、落到非 B 站地址一律拒绝。
 */
export async function resolveBiliInput(raw, followShort) {
  let target = locateBiliTarget(raw)
  if (target.kind !== 'short') return stripShort(target)
  if (typeof followShort !== 'function') throw invalid('短链需要联网解析，当前无法读取')
  const seen = new Set()
  let current = target.url
  for (let hop = 0; hop <= MAX_SHORT_HOPS; hop++) {
    if (seen.has(current.href)) throw invalid('短链发生循环跳转，已停止解析')
    seen.add(current.href)
    if (hop === MAX_SHORT_HOPS) throw invalid('短链跳转次数过多，已停止解析')
    let step
    try {
      step = await followShort(current)
    } catch (error) {
      if (error instanceof FishError || error instanceof PlatformError) throw error
      throw new PlatformError('unavailable', 'B 站短链暂时无法解析，请稍后再试')
    }
    if (!step || typeof step !== 'object') throw invalid('短链无法解析')
    if (step.error) throw step.error
    const status = Number(step.status) || 0
    const location = typeof step.location === 'string' ? step.location : ''
    if (status < 300 || status >= 400 || !location) {
      if (status === 412) throw new PlatformError('verify', 'B 站短链触发了风控验证，请稍后再试')
      if (status >= 500) throw new PlatformError('unavailable', 'B 站短链暂时无法解析，请稍后再试')
      throw invalid('短链没有指向有效的 B 站视频')
    }
    let next
    try {
      next = new URL(location, current)
    } catch {
      throw invalid('短链指向的地址无效')
    }
    if (next.protocol !== 'https:' && next.protocol !== 'http:') throw invalid('短链指向的地址不安全')
    if (next.username || next.password) throw invalid('短链指向的地址不安全')
    const host = hostOf(next)
    if (!KNOWN_HOSTS.has(host)) throw invalid('短链没有指向 B 站地址')
    if (SHORT_HOSTS.has(host)) {
      current = next
      continue
    }
    return stripShort(parseBiliUrl(next))
  }
  throw invalid('短链跳转次数过多，已停止解析')
}

function stripShort(target) {
  return target
}

/**
 * 媒体地址白名单（图片/头像/字幕/视频/封面/CDN）。不允许凭据、非默认端口、非白名单域。
 * akamaized.net（如 upos-hz-mirrorakam.akamaized.net）是 B 站海外 CDN 常用域，纳入白名单。
 * allowAkamai 选项保留仅为向后兼容（现已无需打开）。
 */
export function mediaUrl(raw) {
  if (typeof raw !== 'string' || !raw.trim()) return ''
  let url
  try {
    url = new URL(raw.trim(), 'https://www.bilibili.com')
  } catch {
    return ''
  }
  if (url.protocol === 'http:') url.protocol = 'https:'
  if (url.protocol !== 'https:' || url.username || url.password || url.port) return ''
  const host = url.hostname.toLowerCase()
  const allowed = /(?:^|\.)(?:hdslb\.com|bilibili\.com|bilivideo\.(?:com|cn)|biliimg\.com|akamaized\.net)$/
  if (allowed.test(host)) return url.href
  return ''
}

/** 取 B 站 CDN 的图片/第一张封面。 */
export function firstMedia(raw) {
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const url = mediaUrl(item)
      if (url) return url
    }
    return ''
  }
  return mediaUrl(raw)
}

/** 取数值化 state；缺失/空/非数值返回 null。 */
function stateOf(info) {
  if (!info || typeof info !== 'object') return null
  const value = info.state
  if (value === undefined || value === null || value === '' || typeof value === 'boolean') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 付费/充电专属（不可公开浏览）：is_upower_exclusive / rights.pay / rights.ugc_pay / is_chargeable_season。 */
function paywalled(info) {
  const rights = info && typeof info.rights === 'object' && info.rights ? info.rights : {}
  const isOne = (v) => v === 1 || v === true || v === '1'
  return (
    info.is_upower_exclusive === true ||
    isOne(rights.pay) ||
    isOne(rights.ugc_pay) ||
    info.is_chargeable_season === true
  )
}

/** 是否有公开性证据（state 或显式公开字段）；都没有 → 未知。 */
function hasPublicEvidence(info) {
  if (!info || typeof info !== 'object' || Array.isArray(info)) return false
  if (stateOf(info) !== null) return true
  if (info.public === true || info.public === false) return true
  if (info.isPublic === true || info.isPublic === false) return true
  if (info.visibility !== undefined) return true
  if (info.is_upower_exclusive === true) return true
  if (info.is_chargeable_season === true) return true
  const rights = info.rights && typeof info.rights === 'object' ? info.rights : null
  if (rights && (rights.isPublic !== undefined || rights.pay === 1 || rights.pay === true || rights.pay === '1' || rights.ugc_pay === 1 || rights.ugc_pay === true || rights.ugc_pay === '1')) return true
  return false
}

/**
 * 公开性判定（boolean，永不抛）。来源：B 站真实 view / popular 字段（bili.md 与
 * SocialSisterYi/bilibili-API-collect 的 video/info 文档口径）：
 *   1. 显式否定优先：public===false / isPublic===false / visibility 非 'public' / rights.isPublic===false → false。
 *   2. 付费/充电专属 → false：is_upower_exclusive===true、rights.pay===1、rights.ugc_pay===1、is_chargeable_season===true。
 *   3. state（真实 B 站字段）：0 = 开放浏览 → true；负数（-4 待审/锁定、-40 定时发布、删除等）或其他非 0 → false。
 *   4. 兼容显式正向（假设字段）：public===true / isPublic===true / visibility==='public' / rights.isPublic===true → true。
 * 仅有 title/owner/aid 或缺失/异常 → false，不编造。
 */
export function isPublic(info) {
  try {
    if (!info || typeof info !== 'object' || Array.isArray(info)) return false
    const rights = info.rights && typeof info.rights === 'object' ? info.rights : {}
    const explicitNo =
      info.public === false ||
      info.isPublic === false ||
      (info.visibility !== undefined && info.visibility !== 'public') ||
      rights.isPublic === false
    if (explicitNo) return false
    if (paywalled(info)) return false
    const state = stateOf(info)
    if (state !== null) return state === 0
    return Boolean(
      info.public === true ||
      info.isPublic === true ||
      info.visibility === 'public' ||
      rights.isPublic === true
    )
  } catch {
    return false
  }
}

/**
 * 候选（列表项）的三态公开性：
 *   true / false —— 列表项带 state 或显式公开字段时按 isPublic 判定；
 *   null         —— 完全没有 state 与显式字段（如搜索结果项，真实 B 站搜索无 state）→ 未知，
 *                   由 W8 按详情 isPublic(detail) 决定，不误判成不公开。
 */
export function publicOfCandidate(raw) {
  try {
    if (!hasPublicEvidence(raw)) return null
    return isPublic(raw)
  } catch {
    return null
  }
}

function ownerOf(raw) {
  const owner = raw && typeof raw.owner === 'object' && raw.owner ? raw.owner : {}
  return {
    mid: String(owner.mid ?? raw?.mid ?? raw?.author_mid ?? raw?.up_mid ?? ''),
    name: cleanText(owner.name ?? raw?.author ?? raw?.upname ?? raw?.up ?? '', 80),
    face: mediaUrl(owner.face ?? raw?.upic ?? raw?.face ?? ''),
  }
}

/** 归一化视频候选（热门/搜索/空间投稿/关注动态里的视频）。字段对齐 W8 过滤需求。 */
export function normalizeCandidate(raw, extra = {}) {
  if (!raw || typeof raw !== 'object') return null
  let bvid = typeof raw.bvid === 'string' && BV_RE.test(raw.bvid) ? raw.bvid : ''
  let aid = raw.aid ?? raw.avid ?? (typeof raw.id === 'number' || /^\d+$/.test(String(raw.id ?? '')) ? raw.id : undefined)
  if (!aid && /^\d+$/.test(String(raw.id ?? ''))) aid = raw.id
  if (aid !== undefined && !/^\d{1,20}$/.test(String(aid))) aid = undefined
  if (!bvid && !aid) return null
  const aidStr = aid === undefined ? '' : String(aid)
  const author = ownerOf(raw)
  const stat = raw.stat && typeof raw.stat === 'object' ? raw.stat : {}
  const duration = parseDuration(raw.duration ?? raw.length ?? raw.durationSec)
  const cover = mediaUrl(raw.cover ?? raw.pic ?? raw.thumbnail ?? raw.coverUrl ?? raw.pic_url ?? '')
  const desc = cleanText(raw.desc ?? raw.description ?? raw.intro ?? '', 800)
  const publishedMs = toMs(raw.published ?? raw.pubdate ?? raw.pubDate ?? raw.senddate ?? raw.ctime ?? raw.create_time ?? raw.created ?? 0)
  const views = parseCount(raw.views ?? raw.play ?? raw.view ?? stat.view ?? stat.views ?? stat.play ?? stat.vv)
  const out = {
    site: 'bili',
    kind: 'video',
    id: bvid || `av${aidStr}`,
    bvid: bvid || undefined,
    aid: aidStr || undefined,
    videoId: bvid || (aidStr ? `av${aidStr}` : undefined),
    title: cleanText(raw.title ?? raw.name ?? '', 200) || (desc.slice(0, 60) || ''),
    author: author.name,
    ownerMid: author.mid,
    authorMid: author.mid,
    owner: { mid: author.mid, name: author.name, face: author.face },
    cover,
    desc,
    duration,
    views,
    likes: parseCount(raw.likes ?? raw.like ?? stat.like),
    coins: parseCount(raw.coins ?? raw.coin ?? stat.coin),
    favorites: parseCount(raw.favorites ?? raw.favorite ?? stat.favorite),
    danmaku: parseCount(raw.danmaku ?? raw.video_review ?? stat.danmaku),
    replies: parseCount(raw.replies ?? raw.comment ?? stat.reply),
    shares: parseCount(raw.shares ?? raw.share ?? stat.share),
    published: publishedMs,
    pubdate: toSeconds(publishedMs),
    url: videoLink(bvid, aidStr, 1),
    // 公开性三态：列表项带 state/显式字段 → isPublic；搜索等无 state 项 → null（未知，等详情确认）。
    public: publicOfCandidate(raw),
    state: stateOf(raw) ?? undefined,
    source: extra.source || 'bilibili',
  }
  if (extra.page !== undefined) out.page = extra.page
  return out
}

export function normalizeSearchItem(raw, extra = {}) {
  if (!raw || typeof raw !== 'object') return null
  // 搜索结果的 id 是 aid，另外带 bvid；个别返回 only bvid。
  const out = normalizeCandidate(raw, { ...extra, source: extra.source || 'bilibili-search' })
  if (!out) return null
  out.type = raw.type || 'video'
  out.tag = cleanText(raw.tag ?? '', 120)
  out.bvid = out.bvid || (typeof raw.bvid === 'string' ? raw.bvid : '')
  return out
}

function normalizePart(page, index, bvid, aid) {
  const pageNo = Number.isSafeInteger(Number(page.page)) && Number(page.page) > 0 ? Number(page.page) : index + 1
  const title = cleanText(page.part ?? page.title ?? '', 120) || `第 ${pageNo} P`
  return {
    page: pageNo,
    cid: Number.isSafeInteger(Number(page.cid)) && Number(page.cid) > 0 ? Number(page.cid) : 0,
    part: title,
    title,
    duration: parseDuration(page.duration),
    url: videoLink(bvid, aid, pageNo),
  }
}

/** 归一化视频详情，并按 part（默认 1）挑出对应 P 的 cid/标题/时长，不混用第一 P。 */
export function normalizeVideoDetail(raw, wantPart = 1) {
  if (!raw || typeof raw !== 'object') throw new PlatformError('unavailable', 'B 站没有返回视频信息')
  const base = normalizeCandidate(raw)
  if (!base) throw new PlatformError('unavailable', 'B 站没有返回可用的视频信息')
  const bvid = base.bvid || ''
  const aidStr = base.aid || String(raw.aid ?? '')
  let pages = Array.isArray(raw.pages) ? raw.pages.filter((p) => p && typeof p === 'object') : []
  if (!pages.length && raw.cid) pages = [{ page: 1, cid: raw.cid, part: base.title, duration: base.duration }]
  const parts = pages.map((p, i) => normalizePart(p, i, bvid, aidStr)).sort((a, b) => a.page - b.page)
  const partNo = Number(wantPart)
  const chosen = parts.find((p) => p.page === partNo)
  if (!chosen) {
    throw invalid(`该视频没有第 ${partNo} P`, { part: partNo, parts: parts.length })
  }
  return {
    ...base,
    bvid: bvid || undefined,
    aid: aidStr || undefined,
    videoId: bvid || (aidStr ? `av${aidStr}` : undefined),
    id: bvid || `av${aidStr}`,
    part: chosen.page,
    cid: chosen.cid,
    partTitle: chosen.title,
    duration: chosen.duration,
    totalDuration: base.duration,
    parts: parts.map((p) => ({ ...p, current: p.page === chosen.page })),
    url: videoLink(bvid, aidStr, chosen.page),
    // 详情一定是 boolean：state===0 → true；state 非 0 / 付费专属 / 否定 → false（§ isPublic）。
    public: isPublic(raw),
  }
}

/** 归一化用户资料。 */
export function normalizeUser(raw, mid) {
  if (!raw || typeof raw !== 'object') throw new PlatformError('unavailable', 'B 站没有返回用户信息')
  const card = raw.card && typeof raw.card === 'object' ? raw.card : raw
  const id = String(card.mid ?? raw.mid ?? mid ?? '')
  const name = cleanText(card.name ?? card.uname ?? '', 80)
  if (!name && !id) throw new PlatformError('unavailable', 'B 站没有返回用户信息')
  const levelInfo = raw.level_info ?? card.level_info ?? {}
  const fans = parseCount(raw.follower ?? raw.fans ?? card.fans ?? card.follower)
  const following = parseCount(raw.following ?? raw.followingCount ?? card.following)
  return {
    site: 'bili',
    kind: 'user',
    mid: id,
    name,
    face: mediaUrl(card.face ?? raw.face ?? ''),
    sign: cleanText(card.sign ?? raw.sign ?? '', 300),
    level: Number.isFinite(Number(card.level ?? levelInfo.current_level ?? raw.level)) ? Number(card.level ?? levelInfo.current_level ?? raw.level) : 0,
    sex: cleanText(card.sex ?? raw.sex ?? '', 20),
    fans,
    following,
    archiveCount: parseCount(raw.archive_count ?? raw.videoCount ?? card.archive_count ?? card.video ?? 0),
    likes: parseCount(raw.like_num ?? raw.likes ?? card.like_num ?? 0),
    url: `https://space.bilibili.com/${id}`,
  }
}

/** 归一化关注列表项（带变更对比所需字段：uid/mtime/attribute/name）。 */
export function normalizeFollowing(raw) {
  if (!raw || typeof raw !== 'object') return null
  const mid = raw.mid ?? raw.uid
  if (mid === undefined || mid === null || !/^\d{1,20}$/.test(String(mid))) return null
  const mtime = Number(raw.mtime ?? raw.followedAt ?? 0)
  return {
    site: 'bili',
    kind: 'following',
    uid: String(mid),
    mid: String(mid),
    name: cleanText(raw.uname ?? raw.name ?? '', 80),
    uname: cleanText(raw.uname ?? raw.name ?? '', 80),
    face: mediaUrl(raw.face ?? ''),
    sign: cleanText(raw.sign ?? '', 200),
    // mtime 是关注时间（秒），attribute 是关系类型（0 未关注/2 已关注/6 互粉/128 拉黑）。
    mtime: Number.isFinite(mtime) && mtime > 0 ? Math.trunc(mtime) : 0,
    followedAt: Number.isFinite(mtime) && mtime > 0 ? Math.trunc(mtime * 1000) : 0,
    attribute: Number.isFinite(Number(raw.attribute)) ? Number(raw.attribute) : 0,
    special: Number.isFinite(Number(raw.special)) ? Number(raw.special) : 0,
    tag: raw.tag === null || raw.tag === undefined ? null : cleanText(String(raw.tag), 60),
    url: `https://space.bilibili.com/${mid}`,
  }
}

function dynamicContentOf(item) {
  const modules = item && typeof item.modules === 'object' && item.modules ? item.modules : {}
  const author = modules.module_author && typeof modules.module_author === 'object' ? modules.module_author : {}
  const dynamic = modules.module_dynamic && typeof modules.module_dynamic === 'object' ? modules.module_dynamic : {}
  const major = dynamic.major && typeof dynamic.major === 'object' ? dynamic.major : {}
  const desc = dynamic.desc && typeof dynamic.desc === 'object' ? dynamic.desc : {}
  return { author, dynamic, major, desc }
}

/** 归一化 B 站动态（关注流 / 用户空间动态 / 动态详情）。 */
export function normalizeDynamic(raw) {
  if (!raw || typeof raw !== 'object') return null
  const { author, dynamic, major, desc } = dynamicContentOf(raw)
  const id = String(raw.id_str ?? raw.id ?? raw.dynamicId ?? '')
  if (!id) return null
  const pubMs = toMs(author.pub_ts ?? author.pub_time ?? raw.pub_ts ?? 0)
  let text = cleanText(desc.text ?? dynamic.text ?? '', 1000)
  let images = []
  if (major.draw && Array.isArray(major.draw.items)) {
    images = major.draw.items.map((it) => mediaUrl(it?.src ?? it?.url ?? '')).filter(Boolean).slice(0, 9)
  } else if (Array.isArray(dynamic.pics)) {
    images = dynamic.pics.map((p) => mediaUrl(p?.url ?? p?.src ?? '')).filter(Boolean).slice(0, 9)
  }
  let video = null
  if (major.archive && typeof major.archive === 'object') {
    const a = major.archive
    const bvid = typeof a.bvid === 'string' && BV_RE.test(a.bvid) ? a.bvid : ''
    video = {
      bvid: bvid || undefined,
      aid: a.aid !== undefined ? String(a.aid) : undefined,
      title: cleanText(a.title ?? '', 200),
      desc: cleanText(a.desc ?? '', 400),
      cover: mediaUrl(a.cover ?? ''),
      url: bvid ? `https://www.bilibili.com/video/${bvid}` : (a.jump_url ? mediaUrl(a.jump_url) : ''),
    }
  } else if (major.opus && typeof major.opus === 'object') {
    const pics = Array.isArray(major.opus.pics) ? major.opus.pics : []
    if (!images.length) images = pics.map((it) => mediaUrl(it?.url ?? '')).filter(Boolean).slice(0, 9)
    if (!text) text = cleanText(major.opus.summary?.text ?? major.opus.title ?? '', 1000)
  }
  return {
    site: 'bili',
    kind: 'dynamic',
    id,
    dynamicId: id,
    authorUid: String(author.mid ?? raw.mid ?? ''),
    authorName: cleanText(author.name ?? '', 80),
    authorFace: mediaUrl(author.face ?? ''),
    type: String(raw.type ?? ''),
    action: cleanText(author.pub_action ?? '', 20),
    text,
    images,
    video,
    publishedAt: pubMs,
    published: pubMs,
    url: `https://t.bilibili.com/${id}`,
  }
}

function normalizeReplyAuthor(raw) {
  const member = raw.member && typeof raw.member === 'object' ? raw.member : {}
  const members = Array.isArray(raw.content?.members) ? raw.content.members : []
  const rawMid = member.mid ?? raw.mid ?? members[0]?.mid ?? ''
  const mid = String(rawMid) === '0' ? '' : String(rawMid ?? '')
  const name = cleanText(member.uname ?? members[0]?.uname ?? '', 60)
  const avatar = mediaUrl(member.avatar ?? members[0]?.avatar ?? '')
  return { mid, name, avatar }
}

/** 归一化单条评论（含楼中楼/被删）。 */
export function normalizeReply(raw) {
  if (!raw || typeof raw !== 'object') return null
  const rpid = String(raw.rpid_str ?? raw.rpid ?? '')
  if (!rpid) return null
  const author = normalizeReplyAuthor(raw)
  const content = cleanText(raw.content?.message ?? raw.message ?? '', 1000)
  const state = raw.state === undefined ? 0 : Number(raw.state)
  const deleted =
    raw.deleted === 1 ||
    raw.deleted === true ||
    raw.invisible === true ||
    (Number.isFinite(state) && state < 0) ||
    !content
  const replies = Array.isArray(raw.replies) ? raw.replies.map(normalizeReply).filter(Boolean) : []
  return {
    site: 'bili',
    kind: 'comment',
    rpid,
    rootRpid: String(raw.root_str ?? raw.root ?? '0'),
    parentRpid: String(raw.parent_str ?? raw.parent ?? '0'),
    author: { mid: author.mid, name: author.name, avatar: author.avatar },
    content: deleted ? '' : content,
    text: deleted ? '' : content,
    likes: parseCount(raw.like),
    createdAt: toMs(raw.ctime ?? 0),
    replyCount: parseCount(raw.rcount ?? raw.count),
    deleted,
    replies,
  }
}

/** 归一化 `data.items[].items[]` 里的通知项（@ 我 / 回复我的）。 */
export function normalizeNotification(entry, feed) {
  if (!entry || typeof entry !== 'object') return null
  const atUsers = Array.isArray(entry.at_details) ? entry.at_details : []
  const businessId = Number(entry.business_id)
  const timeMs = toMs(entry.at_time ?? entry.reply_time ?? entry.ctime ?? entry.time ?? 0)
  const uri = cleanText(entry.uri ?? '', 300)
  const bvidMatch = /(BV[0-9A-Za-z]{10})/.exec(uri) || /(BV[0-9A-Za-z]{10})/.exec(String(entry.bvid ?? ''))
  return {
    site: 'bili',
    kind: 'notification',
    feed,
    // 单条通知项的稳定键（组合 id，避免只靠可能出现重复的 source_id）。
    id: `${feed}:${entry.id ?? ''}:${entry.source_id ?? ''}:${entry.root_id ?? ''}:${entry.subject_id ?? ''}`,
    type: String(entry.type ?? ''),
    businessId: Number.isFinite(businessId) ? businessId : 0,
    subjectId: entry.subject_id !== undefined ? String(entry.subject_id) : '',
    sourceId: entry.source_id !== undefined ? String(entry.source_id) : '',
    rootId: entry.root_id !== undefined ? String(entry.root_id) : '',
    bvid: bvidMatch ? bvidMatch[1] : '',
    uri,
    title: cleanText(entry.title ?? entry.source_title ?? '', 120),
    sourceContent: cleanText(entry.source_content ?? '', 600),
    targetReplyContent: cleanText(entry.target_reply_content ?? '', 600),
    atUsers: atUsers.map((u) => ({ mid: String(u?.mid ?? ''), name: cleanText(u?.name ?? '', 60) })),
    replyTime: timeMs,
    atTime: timeMs,
    url: bvidMatch ? `https://www.bilibili.com/video/${bvidMatch[1]}` : '',
  }
}

/** 把 `data.items[]` 的每行（含内部 items[]）摊平成通知项数组。 */
export function flattenNotificationRows(rows, feed) {
  const out = []
  if (!Array.isArray(rows)) return out
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue
    const inner = Array.isArray(row.items) ? row.items : [row]
    const rowTime = row.at_time ?? row.reply_time ?? row.ctime ?? row.time
    for (const entry of inner) {
      if (!entry || typeof entry !== 'object') continue
      const merged = { ...entry }
      // 行级时间在 at/reply 流里叫 at_time/reply_time，单项里可能没有；补上供排序与游标比较。
      if (merged.at_time === undefined && merged.reply_time === undefined && rowTime !== undefined) {
        if (feed === 'at') merged.at_time = rowTime
        else merged.reply_time = rowTime
      }
      const item = normalizeNotification(merged, feed)
      if (item) out.push(item)
    }
  }
  return out
}

export const BILI_READ_KINDS = Object.freeze(['auth', 'verify', 'restricted', 'rate_limit', 'unavailable', 'unsupported', 'timeout', 'unknown'])
