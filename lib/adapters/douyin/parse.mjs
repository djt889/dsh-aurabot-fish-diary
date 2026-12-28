/**
 * 抖音只读响应解析与归一化（归属：adapters/douyin-read，W6）。
 *
 * 全部是纯函数：输入是页面内同源 fetch 得到的接口 JSON，或固定 HTML 字符串；
 * 不发网络、不碰浏览器，测试直接用 tests/fixtures/douyin/** 的夹具。
 *
 * 诚实字段原则：读不到/接口没给的字段一律 null，不用 0、空串或猜测值填充；
 * 结果只保留可公开的业务字段（标题/作者/统计等），绝不带上 cookie、脚本源码或本地路径。
 */
import { canonicalUserUrl, canonicalVideoUrl, normalizeVideoId, parseDouyinUrl, playableMediaUrl } from './url.mjs'
import { SEL } from './selectors.mjs'
import { attrOf, collapsedText, firstAttr, firstText, linesOf, parseHtml, query, queryAll, textOf } from './html.mjs'

// ---------- 基础清洗 ----------

/** 折叠空白并按码点截断；永不抛错。 */
export function clean(value, max = 300) {
  const s = String(value ?? '').replace(/\s+/g, ' ').trim()
  return [...s].slice(0, max).join('')
}

/** 只接受 http(s) 链接（无凭据），其它（javascript:/data:/blob:）返回 null。 */
function safeHttpUrl(raw) {
  if (typeof raw !== 'string') return null
  const s = raw.trim()
  if (!s) return null
  let u
  try { u = new URL(s) } catch { return null }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null
  if (u.username || u['pass' + 'word']) return null
  return u.toString()
}

function firstHttp(urlList) {
  const list = Array.isArray(urlList) ? urlList : []
  for (const item of list) {
    const u = safeHttpUrl(typeof item === 'string' ? item : item?.url || '')
    if (u) return u
  }
  return null
}

/** 数值字段：缺失/NaN → null（0 是有效值，保留）。 */
export function numOrNull(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

/** 文本字段：空串/纯空白 → null，并按码点截断。 */
export function strOrNull(value, max = 300) {
  if (value === null || value === undefined) return null
  const s = clean(value, max)
  return s ? s : null
}

function isoDurationToSeconds(iso) {
  if (typeof iso !== 'string') return null
  const m = /^P(?:(\d+)D)?(?:T(?:(\d+(?:\.\d+)?)H)?(?:(\d+(?:\.\d+)?)M)?(?:(\d+(?:\.\d+)?)S)?)?$/i.exec(iso.trim())
  if (!m) return null
  const total = (Number(m[1]) || 0) * 86400 + (Number(m[2]) || 0) * 3600 + (Number(m[3]) || 0) * 60 + (Number(m[4]) || 0)
  return Number.isFinite(total) ? total : null
}

function datetimeToMs(value) {
  if (value === null || value === undefined || value === '') return null
  const ms = Date.parse(String(value))
  return Number.isFinite(ms) ? ms : null
}

// ---------- 视频（aweme） ----------

/**
 * 把抖音接口的 aweme 对象（详情/搜索/作品列表同构）归一成对外详情。
 * 广告、直播、带货等非普通视频返回 null。
 * @param {any} raw
 * @param {{ route?: 'api'|'dom'|'share' }} [opts]
 */
export function normalizeAweme(raw, { route = 'api' } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const a = raw.aweme_detail && typeof raw.aweme_detail === 'object' ? raw.aweme_detail
    : raw.aweme_info && typeof raw.aweme_info === 'object' ? raw.aweme_info
      : raw.aweme && typeof raw.aweme === 'object' ? raw.aweme : raw
  const id = normalizeVideoId(a.aweme_id)
  if (!id) return null
  if (a.is_ads === true || a.is_ads === 1 || (a.rawdata && (a.rawdata.is_ad === true || a.rawdata.is_ad === 1))) return null
  if (a.cell_room || a.is_live || a.live_reason) return null

  const st = a.statistics && typeof a.statistics === 'object' ? a.statistics : {}
  const au = a.author && typeof a.author === 'object' ? a.author : {}
  const v = a.video && typeof a.video === 'object' ? a.video : {}

  const desc = strOrNull(a.desc, 300)
  const explicitTitle = strOrNull(a.item_title ?? a.preview_title, 80)
  const title = explicitTitle || (desc ? strOrNull(desc.replace(/#[^\s#]+/g, ' ').replace(/\s+/g, ' ').trim(), 80) : null)

  const tags = Array.isArray(a.text_extra)
    ? [...new Set(a.text_extra.map((t) => strOrNull(t?.hashtag_name, 40)).filter(Boolean))].slice(0, 8)
    : []
  const category = Array.isArray(a.video_tag)
    ? [...new Set(a.video_tag.map((t) => strOrNull(t?.tag_name, 40)).filter(Boolean))].slice(0, 8)
    : []
  const chapters = Array.isArray(a.chapter_list)
    ? a.chapter_list.map((c) => strOrNull([c?.desc, c?.detail].filter(Boolean).join('：'), 120)).filter(Boolean).slice(0, 8)
    : []
  const musicTitle = strOrNull(a.music?.title, 50)
  const music = musicTitle ? strOrNull(`${musicTitle}${a.music?.author ? ' - ' + a.music.author : ''}`, 60) : null

  const durationMs = numOrNull(v.duration) ?? numOrNull(a.duration)
  const duration = durationMs === null || durationMs <= 0 ? null : Math.round(durationMs / 1000)
  const createSec = numOrNull(a.create_time)
  const createdAt = createSec === null || createSec <= 0 ? null : Math.round(createSec * 1000)

  const cover = firstHttp(v.cover?.url_list) || firstHttp(v.origin_cover?.url_list) || firstHttp(v.dynamic_cover?.url_list) || null
  const videoUrl = playableMediaUrl(firstHttp(v.play_addr?.url_list))
  const authorAvatar = firstHttp(au.avatar_thumb?.url_list) || firstHttp(au.avatar_medium?.url_list) || null

  return {
    site: 'douyin',
    id,
    awemeId: id,
    url: canonicalVideoUrl(id),
    title,
    desc,
    author: strOrNull(au.nickname, 40),
    authorUid: au.uid !== undefined && au.uid !== null && String(au.uid) !== '' ? String(au.uid) : null,
    authorSecUid: strOrNull(au.sec_uid, 128),
    authorAvatar,
    likes: numOrNull(st.digg_count),
    comments: numOrNull(st.comment_count),
    shares: numOrNull(st.share_count),
    collects: numOrNull(st.collect_count),
    duration,
    tags,
    category,
    summary: strOrNull(a.chapter_abstract, 600),
    chapters,
    music,
    isImages: Array.isArray(a.images) && a.images.length > 0,
    createdAt,
    cover,
    videoUrl,
    subtitle: null,
    route,
  }
}

/** 候选（搜索结果/用户作品/关注流）统一形状；页面缺的字段为 null。 */
export function candidateFromAweme(raw, { route = 'api' } = {}) {
  const d = normalizeAweme(raw, { route })
  if (!d) return null
  return {
    site: 'douyin',
    id: d.id,
    awemeId: d.id,
    url: d.url,
    title: d.title,
    desc: d.desc,
    author: d.author,
    authorSecUid: d.authorSecUid,
    cover: d.cover,
    duration: d.duration,
    likes: d.likes,
    comments: d.comments,
    shares: d.shares,
    collects: d.collects,
    tags: d.tags,
    isImages: d.isImages,
    route: d.route,
  }
}

function pickCandidates(items, limit) {
  const out = []
  const seen = new Set()
  for (const item of Array.isArray(items) ? items : []) {
    if (out.length >= limit) break
    const c = candidateFromAweme(item?.aweme_info || item?.aweme || item)
    if (!c || seen.has(c.id)) continue
    seen.add(c.id)
    out.push(c)
  }
  return out
}

/** 搜索接口：/aweme/v1/web/search/item/ → data[]（两种形状：aweme_info 包裹或直接 aweme）。 */
export function parseSearchPayload(payload, { limit = 3 } = {}) {
  const rows = Array.isArray(payload?.data) ? payload.data : Array.isArray(payload?.aweme_list) ? payload.aweme_list : []
  return pickCandidates(rows, Math.max(1, Math.min(3, Number(limit) || 3)))
}

/** 作品列表 / 关注流接口：aweme_list[]（或 data[]）。 */
export function parseAwemeListPayload(payload, { limit = 20 } = {}) {
  const rows = Array.isArray(payload?.aweme_list) ? payload.aweme_list : Array.isArray(payload?.data) ? payload.data : []
  return pickCandidates(rows, Math.max(1, Math.min(50, Number(limit) || 20)))
}

/** 详情接口：aweme_detail。 */
export function parseDetailPayload(payload, { route = 'api' } = {}) {
  return normalizeAweme(payload?.aweme_detail, { route })
}

// ---------- 评论 ----------

/**
 * 评论里带的表情包贴纸：comment.sticker = { id, id_str, static_url:{uri,url_list}, animate_url, sticker_type }，
 * 这种评论 content_type=3，text 常为空或一句配字。小黄脸 [笑哭] 是 text 里的文字，不算。
 * id 只认 id_str 或安全整数（19 位数字 id 经 JSON.parse 会丢精度）。
 */
export function commentSticker(raw) {
  const s = raw && typeof raw.sticker === 'object' && raw.sticker ? raw.sticker : null
  if (!s) return null
  const idStr = typeof s.id_str === 'string' && /^\d{1,30}$/.test(s.id_str) ? s.id_str : ''
  const id = idStr || (Number.isSafeInteger(s.id) && s.id > 0 ? String(s.id) : '')
  const url = firstHttp(s.static_url?.url_list) || firstHttp(s.animate_url?.url_list)
  if (!id || !url) return null
  return {
    id,
    uri: strOrNull(s.static_url?.uri ?? s.animate_url?.uri, 200),
    url,
    animated: Boolean(firstHttp(s.animate_url?.url_list)),
    name: strOrNull(s.display_name, 40),
  }
}

/**
 * 评论自己带的配图：comment.image_list = [{ origin_url:{uri,url_list}, medium_url, thumb_url }]，
 * 这种评论 text 可空可有字（和 sticker 不是一回事：sticker 是表情包商店里的，image_list 是评论者自己传的图）。
 * 字段名参考 justoneapi「抖音视频评论 API (V1)」的 data.comments[].image_list。只认 http(s) 图，最多 3 张。
 */
export function commentImages(raw) {
  const list = raw && Array.isArray(raw.image_list) ? raw.image_list : []
  const out = []
  for (const img of list) {
    if (!img || typeof img !== 'object') continue
    const url = firstHttp(img.origin_url?.url_list) || firstHttp(img.medium_url?.url_list) || firstHttp(img.thumb_url?.url_list)
    if (!url || out.includes(url)) continue
    out.push(url)
    if (out.length >= 3) break
  }
  return out
}

function normalizeComment(raw, { route = 'api' } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const sticker = commentSticker(raw)
  const images = commentImages(raw)
  const text = strOrNull(raw.text, 500) || (sticker ? '[表情包]' : (images.length ? '[图片]' : null))
  if (!text) return null
  const cid = raw.cid !== undefined && raw.cid !== null && String(raw.cid) !== '' ? String(raw.cid) : null
  if (route === 'api' && !cid) return null
  const u = raw.user && typeof raw.user === 'object' ? raw.user : {}
  const ct = numOrNull(raw.create_time)
  const replyCount = numOrNull(raw.reply_comment_total ?? raw.reply_comment_count ?? raw.reply_count)
  return {
    id: cid,
    cid,
    text,
    author: strOrNull(u.nickname, 40),
    authorUid: u.uid !== undefined && u.uid !== null && String(u.uid) !== '' ? String(u.uid) : null,
    authorSecUid: strOrNull(u.sec_uid, 128),
    likes: numOrNull(raw.digg_count),
    replyCount,
    createdAt: ct === null || ct <= 0 ? null : Math.round(ct * 1000),
    ipLabel: strOrNull(raw.ip_label, 20),
    replyToReplyId: raw.reply_to_reply_id ? String(raw.reply_to_reply_id) : null,
    replyId: raw.reply_id ? String(raw.reply_id) : null,
    replies: [],
    route,
    ...(sticker ? { sticker } : {}),
    ...(images.length ? { images } : {}),
  }
}

/** 一级评论接口：/aweme/v1/web/comment/list/。 */
export function parseCommentsPayload(payload, { route = 'api' } = {}) {
  const rows = Array.isArray(payload?.comments) ? payload.comments : []
  const comments = rows.map((c) => normalizeComment(c, { route })).filter(Boolean)
  const cursorRaw = payload?.cursor
  const cursor = cursorRaw === undefined || cursorRaw === null || String(cursorRaw) === '' ? null : String(cursorRaw)
  return {
    comments,
    total: numOrNull(payload?.total ?? payload?.total_count),
    cursor,
    hasMore: payload?.has_more === true || payload?.has_more === 1 || payload?.has_more === '1',
  }
}

/** 楼中楼接口：/aweme/v1/web/comment/list/reply/。按时间从旧到新。 */
export function parseRepliesPayload(payload, { route = 'api' } = {}) {
  const rows = Array.isArray(payload?.comments) ? payload.comments : []
  const replies = rows.map((c) => normalizeComment(c, { route })).filter(Boolean)
  replies.sort((x, y) => {
    if (x.createdAt === null || y.createdAt === null) return 0
    return x.createdAt - y.createdAt
  })
  const cursorRaw = payload?.cursor
  return {
    replies,
    total: numOrNull(payload?.total ?? payload?.total_count),
    cursor: cursorRaw === undefined || cursorRaw === null || String(cursorRaw) === '' ? null : String(cursorRaw),
    hasMore: payload?.has_more === true || payload?.has_more === 1 || payload?.has_more === '1',
  }
}

// ---------- 用户 ----------

/** 用户资料归一化（profile/other、profile/self、关注列表条目共用）。 */
export function normalizeUser(raw, { route = 'api' } = {}) {
  if (!raw || typeof raw !== 'object') return null
  const u = raw.user && typeof raw.user === 'object' ? raw.user : raw
  const secUid = strOrNull(u.sec_uid, 160)
  const uid = u.uid !== undefined && u.uid !== null && String(u.uid) !== '' ? String(u.uid) : null
  if (!secUid && !uid) return null
  const avatar = firstHttp(u.avatar_larger?.url_list) || firstHttp(u.avatar_medium?.url_list) || firstHttp(u.avatar_thumb?.url_list)
    || safeHttpUrl(u.avatar_larger?.uri) || null
  const uniqueId = strOrNull(u.unique_id, 40) || strOrNull(u.short_id, 40) || null
  return {
    site: 'douyin',
    secUid,
    uid,
    nickname: strOrNull(u.nickname, 40),
    uniqueId,
    signature: strOrNull(u.signature, 200),
    avatar,
    followers: numOrNull(u.follower_count),
    following: numOrNull(u.following_count),
    videos: numOrNull(u.aweme_count),
    likes: numOrNull(u.total_favorited),
    url: secUid ? canonicalUserUrl(secUid) : null,
    route,
  }
}

/** 主页资料接口：/aweme/v1/web/user/profile/other/ → {user}。 */
export function parseProfilePayload(payload, { route = 'api' } = {}) {
  return normalizeUser(payload?.user, { route })
}

/** 关注列表接口：/aweme/v1/web/user/following/list/ → followings[]。 */
export function parseFollowingPayload(payload) {
  const rows = Array.isArray(payload?.followings) ? payload.followings
    : Array.isArray(payload?.following_list) ? payload.following_list
      : Array.isArray(payload?.data) ? payload.data : []
  const users = rows.map((u) => normalizeUser(u, { route: 'api' })).filter(Boolean)
  const nextMaxTime = payload?.min_time !== undefined && payload?.min_time !== null && String(payload.min_time) !== ''
    ? String(payload.min_time) : null
  return {
    users,
    total: numOrNull(payload?.total),
    hasMore: payload?.has_more === true || payload?.has_more === 1 || payload?.has_more === '1',
    nextMaxTime,
  }
}

// ---------- HTML / 内嵌状态（DOM 兜底） ----------

/** 从 `start`（必须是 { 或 [）起做括号配平，返回完整 JSON 文本（跳过字符串里的括号）。 */
function sliceBalancedJson(text, start) {
  const open = text[start]
  if (open !== '{' && open !== '[') return null
  let depth = 0
  let inStr = false
  let esc = false
  for (let i = start; i < text.length; i++) {
    const c = text[i]
    if (inStr) {
      if (esc) esc = false
      else if (c === '\\') esc = true
      else if (c === '"') inStr = false
      continue
    }
    if (c === '"') { inStr = true; continue }
    if (c === '{' || c === '[') depth++
    else if (c === '}' || c === ']') {
      depth--
      if (depth === 0) return text.slice(start, i + 1)
    }
  }
  return null
}

/** 取 `window.NAME = {...}` / `var NAME = {...}` 这类赋值里的 JSON 对象。 */
function extractAssignedJson(scriptText, name) {
  const idx = scriptText.indexOf(name)
  if (idx < 0) return null
  let eq = -1
  for (let i = idx + name.length; i < scriptText.length; i++) {
    const c = scriptText[i]
    if (c === '=' && scriptText[i + 1] !== '=' && scriptText[i - 1] !== '=' && scriptText[i - 1] !== '!' && scriptText[i - 1] !== '<' && scriptText[i - 1] !== '>') { eq = i; break }
    if (c === '{' || c === '[' || c === ';') break
  }
  if (eq < 0) return null
  let start = eq + 1
  while (start < scriptText.length && /\s/.test(scriptText[start])) start++
  const open = scriptText[start]
  if (open !== '{' && open !== '[') return null
  const jsonText = sliceBalancedJson(scriptText, start)
  if (!jsonText) return null
  try { return JSON.parse(jsonText) } catch { return null }
}

/** 广度优先找目标 aweme（要求 aweme_id === wantedId；限制节点预算防超大状态对象卡死）。 */
function findAwemeDeep(root, wantedId, stats) {
  if (!root || typeof root !== 'object') return null
  const queue = [root]
  const seen = new Set()
  let budget = 60000
  for (let qi = 0; qi < queue.length && budget-- > 0; qi++) {
    const cur = queue[qi]
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    if (Array.isArray(cur)) {
      for (const it of cur) if (it && typeof it === 'object') queue.push(it)
      continue
    }
    if (cur.aweme_detail && typeof cur.aweme_detail === 'object') {
      const d = cur.aweme_detail
      if (!wantedId || String(d.aweme_id || '') === wantedId) return d
      if (stats) stats.sawOther = true
    }
    if (cur.aweme_id !== undefined && cur.aweme_id !== null && (cur.video || cur.desc || cur.statistics || cur.author)) {
      if (!wantedId || String(cur.aweme_id) === wantedId) return cur
      if (stats) stats.sawOther = true
    }
    for (const k of Object.keys(cur)) {
      const v = cur[k]
      if (v && typeof v === 'object') queue.push(v)
    }
  }
  return null
}

/** 找带 video.play_addr 的视频对象（分享页 _ROUTER_DATA 用）。 */
function findAnyAwemeWithVideo(root) {
  if (!root || typeof root !== 'object') return null
  const queue = [root]
  const seen = new Set()
  let budget = 60000
  for (let qi = 0; qi < queue.length && budget-- > 0; qi++) {
    const cur = queue[qi]
    if (!cur || typeof cur !== 'object' || seen.has(cur)) continue
    seen.add(cur)
    if (Array.isArray(cur)) {
      for (const it of cur) if (it && typeof it === 'object') queue.push(it)
      continue
    }
    if (cur.video && typeof cur.video === 'object' && cur.video.play_addr && typeof cur.video.play_addr === 'object') return cur
    if (cur.aweme_detail && typeof cur.aweme_detail === 'object' && cur.aweme_detail.video) return cur.aweme_detail
    for (const k of Object.keys(cur)) {
      const v = cur[k]
      if (v && typeof v === 'object') queue.push(v)
    }
  }
  return null
}

function videoObjectToRaw(obj, wantedId) {
  if (!obj || typeof obj !== 'object') return null
  const rawType = obj['@type']
  const type = Array.isArray(rawType) ? rawType.join(',') : String(rawType || '')
  if (!/VideoObject/i.test(type)) return null
  const url = String(obj.url || obj['@id'] || '')
  const contentUrl = String(obj.contentUrl || '')
  if (wantedId && !url.includes(wantedId) && !contentUrl.includes(wantedId)) return null
  const durSec = isoDurationToSeconds(obj.duration)
  const stats = Array.isArray(obj.interactionStatistic) ? obj.interactionStatistic
    : obj.interactionStatistic ? [obj.interactionStatistic] : []
  let likes = null
  for (const s of stats) {
    if (s && /WatchAction|LikeAction/i.test(String(s.interactionType?.['@type'] || s.interactionType || ''))) {
      const n = numOrNull(s.userInteractionCount)
      if (n !== null) likes = n
    }
  }
  const thumbs = obj.thumbnailUrl ? [].concat(obj.thumbnailUrl).filter((x) => typeof x === 'string') : []
  const author = obj.author && typeof obj.author === 'object' ? (obj.author.name || obj.author.alternateName) : (typeof obj.author === 'string' ? obj.author : null)
  return {
    aweme_id: wantedId || undefined,
    item_title: obj.name || obj.headline || undefined,
    desc: obj.description || undefined,
    author: { nickname: author || undefined },
    video: {
      duration: durSec !== null ? durSec * 1000 : undefined,
      cover: thumbs.length ? { url_list: thumbs } : undefined,
      play_addr: contentUrl ? { url_list: [contentUrl] } : undefined,
    },
    statistics: { digg_count: likes ?? undefined },
    create_time: obj.uploadDate ? Math.round((datetimeToMs(obj.uploadDate) ?? 0) / 1000) || undefined : undefined,
  }
}

/** 在页面内嵌状态里找目标视频（JSON-LD / RENDER_DATA / _ROUTER_DATA / __INIT_PROPS__）。
 *  stats.sawOther=true 表示状态里出现了「别的 aweme」——此时页面展示的可能是推荐视频，不能拿可见 DOM 猜。 */
function findEmbeddedRaw(doc, wantedId, stats) {
  const scripts = queryAll(doc, 'script')
  // 1) JSON-LD
  for (const s of scripts) {
    if (!/ld\+json/i.test(attrOf(s, 'type') || '')) continue
    try {
      const parsed = JSON.parse(textOf(s))
      const list = Array.isArray(parsed) ? parsed : parsed && Array.isArray(parsed['@graph']) ? parsed['@graph'] : [parsed]
      for (const obj of list) {
        const raw = videoObjectToRaw(obj, wantedId)
        if (raw) return raw
        const rawType = obj && obj['@type']
        if (/VideoObject/i.test(Array.isArray(rawType) ? rawType.join(',') : String(rawType || '')) && stats) stats.sawOther = true
      }
    } catch { /* 跳过坏 JSON */ }
  }
  // 2) RENDER_DATA（URL 编码的 JSON）
  for (const s of scripts) {
    if ((attrOf(s, 'id') || '') !== 'RENDER_DATA') continue
    const txt = textOf(s).trim()
    if (!txt) continue
    let state = null
    try { state = JSON.parse(txt) } catch {
      try { state = JSON.parse(decodeURIComponent(txt)) } catch { state = null }
    }
    if (state) {
      const found = findAwemeDeep(state, wantedId, stats)
      if (found) return found
    }
  }
  // 3) 赋值型内嵌状态
  for (const s of scripts) {
    const txt = textOf(s)
    if (!txt || txt.length > 8 * 1024 * 1024) continue
    if (!/_ROUTER_DATA|__INIT_PROPS__|__NEXT_DATA__/.test(txt)) continue
    for (const name of ['_ROUTER_DATA', '__INIT_PROPS__', '__NEXT_DATA__']) {
      if (!txt.includes(name)) continue
      const state = extractAssignedJson(txt, name)
      if (!state) continue
      const found = findAwemeDeep(state, wantedId, stats)
      if (found) return found
    }
  }
  return null
}

function secUidFromHref(href) {
  if (!href) return null
  const m = /\/user\/([A-Za-z0-9_.-]{6,160})/.exec(String(href))
  return m ? m[1] : null
}

function cleanPageTitle(raw) {
  if (!raw) return null
  let s = clean(raw, 160)
  s = s.replace(/\s*[-_|]\s*抖音(?:短视频)?(?:\s*[-_|].*)?$/u, '').trim()
  if (!s || /^(抖音|抖音短视频|记录美好生活|抖音[-－]记录美好生活)$/i.test(s)) return null
  return [...s].slice(0, 80).join('') || null
}

/**
 * 详情页 HTML 解析（DOM 兜底）。
 * 先找内嵌状态（可能是完整 aweme），找不到再从 [data-e2e="video-desc"] / 作者链接 / title / og 元信息拼；
 * 拿不到的字段保持 null。页面里没有目标 id 的可见证据时返回 null（不拿推荐视频冒充）。
 */
export function parseDetailHtml(html, { id } = {}) {
  const wanted = normalizeVideoId(id)
  if (!wanted) return null
  const doc = parseHtml(html)
  const stats = { sawOther: false }
  const embeddedRaw = findEmbeddedRaw(doc, wanted, stats)
  if (embeddedRaw) {
    const n = normalizeAweme(embeddedRaw, { route: 'dom' })
    if (n && (!wanted || n.id === wanted)) {
      n.embedded = true
      return n
    }
  }
  // 内嵌状态里只有别的视频（推荐流/跳转到了别处）：不拿可见 DOM 猜成目标视频。
  if (stats.sawOther) return null
  const descNode = firstText(doc, SEL.detailDesc, { max: 300 })
  const metaDesc = firstAttr(doc, 'meta[property="og:description"], meta[name="description"]', 'content', { max: 300 })
  const desc = descNode || (metaDesc && [...metaDesc].length >= 8 ? strOrNull(metaDesc, 300) : null)
  const authorAnchor = query(doc, SEL.detailAuthor) || query(doc, 'a[href*="/user/"]')
  const author = authorAnchor ? strOrNull(collapsedText(authorAnchor), 40) : null
  const authorSecUid = authorAnchor ? secUidFromHref(attrOf(authorAnchor, 'href')) : null
  const title = cleanPageTitle(firstText(doc, 'title', { max: 160 }))
  const cover = safeHttpUrl(firstAttr(doc, 'meta[property="og:image"], meta[name="twitter:image"]', 'content', { max: 500 }) || '')
  if (!desc && !author && !title) return null
  const raw = {
    aweme_id: wanted,
    item_title: title || undefined,
    desc: desc || undefined,
    author: { nickname: author || undefined, sec_uid: authorSecUid || undefined },
    video: { cover: cover ? { url_list: [cover] } : undefined },
  }
  const n = normalizeAweme(raw, { route: 'dom' })
  if (!n) return null
  n.route = 'dom'
  n.embedded = false
  return n
}

/** 分享页（iesdouyin /share/video/<id>/）HTML → 视频直链（_ROUTER_DATA → play_addr；playwm→play）。 */
export function parseShareMedia(html) {
  const doc = parseHtml(html)
  for (const s of queryAll(doc, 'script')) {
    const txt = textOf(s)
    if (!txt || txt.length > 8 * 1024 * 1024 || !txt.includes('_ROUTER_DATA')) continue
    const state = extractAssignedJson(txt, '_ROUTER_DATA')
    if (!state) continue
    const aweme = findAnyAwemeWithVideo(state)
    const rawUrl = aweme ? firstHttp(aweme.video?.play_addr?.url_list) : null
    const playable = playableMediaUrl(rawUrl)
    if (playable) return playable
  }
  const directSrc = attrOf(query(doc, 'video[src]'), 'src') || attrOf(query(doc, 'video source[src]'), 'src')
  return playableMediaUrl(directSrc) || null
}

// ----- 搜索页 DOM 兜底 -----

const DURATION_TOKEN_RE = /^(?:时长)?(\d{1,2}):(\d{2})(?::(\d{2}))?$/
const NOISE_RE = /^(?:置顶|合集|广告|直播|图文|下载|打开抖音|搜索|综合|视频|用户|音乐|话题|相关推荐|大家都在搜|展开|收起)$/
const TIME_TOKEN_RE = /^(?:·|刚刚|昨天|前天|(?:\d+\s*(?:秒|分钟|小时|天|周|个月)(?:前|以前)?)|(?:(?:\d{4}[-/.])?\d{1,2}[-/.月]\d{1,2}日?))$/
const COUNT_TOKEN_RE = /^\d+(?:\.\d+)?\s*[万亿wW]?$/

function parseDurationToken(token) {
  const m = DURATION_TOKEN_RE.exec(token)
  if (!m) return null
  if (m[3] !== undefined) return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
  return Number(m[1]) * 60 + Number(m[2])
}

/**
 * 把卡片里的一行切成「正文片段 + 元信息」：@作者、时长、相对时间、纯数字（点赞）都当元信息剥掉。
 * 同时兼容「元信息各占一行」和「挤在同一行（inline 节点用 · 分隔）」两种 DOM 结构。
 */
function stripMetaTokens(line) {
  const tokens = line.split(/[\s·]+/).filter(Boolean)
  const kept = []
  let author = null
  let duration = null
  for (let i = 0; i < tokens.length; i++) {
    const t = tokens[i]
    if (t === '@') {
      const next = tokens[i + 1]
      if (next && !parseDurationToken(next) && !COUNT_TOKEN_RE.test(next) && !TIME_TOKEN_RE.test(next)) {
        if (!author) author = next.replace(/^@/, '')
        i++
      }
      continue
    }
    if (t.startsWith('@') && t.length > 1) { if (!author) author = t.slice(1); continue }
    const dur = parseDurationToken(t)
    if (dur !== null) { if (duration === null) duration = dur; continue }
    if (TIME_TOKEN_RE.test(t) || COUNT_TOKEN_RE.test(t)) continue
    kept.push(t)
  }
  return { author, duration, rest: kept.join(' ').trim() }
}

/**
 * 搜索页 HTML 兜底解析。卡片容器 .search-result-card（bridge 实测），无卡片时退回所有视频锚点。
 * 标题取卡片正文行；作者/时长取得到才有，取不到为 null（不猜）。
 */
export function parseSearchHtml(html, { limit = 3 } = {}) {
  const max = Math.max(1, Math.min(3, Number(limit) || 3))
  const doc = parseHtml(html)
  const cards = queryAll(doc, SEL.searchCard)
  const out = []
  const pushCandidate = (c) => {
    if (!c || out.some((x) => x.id === c.id)) return
    out.push(c)
  }
  if (cards.length) {
    for (const card of cards) {
      if (out.length >= max) break
      let id = null
      for (const a of queryAll(card, SEL.searchVideoAnchor)) {
        const u = parseDouyinUrl(attrOf(a, 'href') || '')
        if (u.kind === 'video') { id = u.id; break }
      }
      if (!id) continue
      const userA = query(card, SEL.searchUserAnchor)
      let author = userA ? strOrNull(collapsedText(userA), 40) : null
      if (author) author = author.replace(/^@/, '')
      const lines = linesOf(card)
      const texts = []
      let duration = null
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i]
        if (line === '@') {
          const next = lines[i + 1]
          if (next && !author && !parseDurationToken(next) && !COUNT_TOKEN_RE.test(next) && !TIME_TOKEN_RE.test(next) && !NOISE_RE.test(next)) {
            author = strOrNull(next.replace(/^@/, ''), 40)
            i++
          }
          continue
        }
        if (NOISE_RE.test(line)) continue
        const meta = stripMetaTokens(line)
        if (!author && meta.author) author = strOrNull(meta.author, 40)
        if (duration === null && meta.duration !== null) duration = meta.duration
        if (meta.rest && [...meta.rest].length >= 2) texts.push(meta.rest)
      }
      const titleSource = texts.find((t) => t !== author) || null
      const title = titleSource ? strOrNull(titleSource, 80) : null
      const img = query(card, 'img')
      const cover = safeHttpUrl(attrOf(img, 'src') || '')
      pushCandidate({
        site: 'douyin', id, awemeId: id, url: canonicalVideoUrl(id),
        title, desc: null, author, authorSecUid: userA ? secUidFromHref(attrOf(userA, 'href')) : null,
        cover: cover && /^https:/i.test(cover) ? cover : null, duration, likes: null, route: 'dom',
      })
    }
  }
  if (!out.length) {
    for (const a of queryAll(doc, SEL.searchVideoAnchor)) {
      if (out.length >= max) break
      const u = parseDouyinUrl(attrOf(a, 'href') || '')
      if (u.kind !== 'video') continue
      const t = strOrNull(collapsedText(a), 80)
      const img = query(a, 'img')
      const cover = safeHttpUrl(attrOf(img, 'src') || '')
      const alt = strOrNull(attrOf(img, 'alt'), 80)
      pushCandidate({
        site: 'douyin', id: u.id, awemeId: u.id, url: u.url,
        title: t && [...t].length >= 2 ? t : alt,
        desc: null, author: null, authorSecUid: null,
        cover: cover && /^https:/i.test(cover) ? cover : null, duration: null, likes: null, route: 'dom',
      })
    }
  }
  return out.slice(0, max)
}

// ----- 评论 DOM 兜底 -----

/** 评论页 HTML 兜底：只取 data-e2e 确认过的节点；点赞数/时间/楼中楼读不到就如实 null/空。 */
export function parseCommentsHtml(html, { limit = 20 } = {}) {
  const max = Math.max(1, Math.min(50, Number(limit) || 20))
  const doc = parseHtml(html)
  const out = []
  for (const item of queryAll(doc, SEL.commentItem)) {
    if (out.length >= max) break
    const text = firstText(item, SEL.commentText, { max: 500 })
    if (!text) continue
    // 评论项里第一个用户链接常是纯头像（没有文字），作者名取第一个有文字的链接。
    let a = null
    for (const cand of queryAll(item, SEL.userAnchor)) {
      if (collapsedText(cand)) { a = cand; break }
    }
    const rawId = attrOf(item, 'data-cid') || attrOf(item, 'data-id')
    out.push({
      id: rawId ? String(rawId) : null,
      cid: rawId ? String(rawId) : null,
      text,
      author: a ? strOrNull(collapsedText(a), 40) : null,
      authorUid: null,
      authorSecUid: a ? secUidFromHref(attrOf(a, 'href')) : null,
      likes: null,
      replyCount: null,
      createdAt: null,
      ipLabel: null,
      replyToReplyId: null,
      replyId: null,
      replies: [],
      route: 'dom',
    })
  }
  return out
}

// ----- 用户主页 DOM 兜底 -----

const CN_COUNT = '((?:\\d+(?:\\.\\d+)?)\\s*[万亿]?)'

function cnToNumber(raw) {
  const m = /^(\d+(?:\.\d+)?)\s*([万亿]?)$/.exec(String(raw || '').trim())
  if (!m) return null
  const base = Number(m[1])
  if (!Number.isFinite(base)) return null
  const mult = m[2] === '万' ? 10000 : m[2] === '亿' ? 100000000 : 1
  return Math.round(base * mult)
}

function grabCount(text, label) {
  const after = new RegExp(label + '\\s*[:：]?\\s*' + CN_COUNT).exec(text)
  if (after) return cnToNumber(after[1])
  const before = new RegExp(CN_COUNT + '\\s*' + label).exec(text)
  if (before) return cnToNumber(before[1])
  return null
}

/** 主页 HTML 兜底：昵称取 title（须是「xx的主页」）或头像链接文字，计数从文本里抓，读不到为 null。 */
export function parseProfileHtml(html, { secUid } = {}) {
  const doc = parseHtml(html)
  const info = query(doc, SEL.userInfo)
  const scope = info || doc
  const rawTitle = firstText(doc, 'title', { max: 160 })
  let nickname = null
  if (rawTitle) {
    const t = clean(rawTitle, 160).replace(/\s*[-_|]\s*抖音(?:短视频)?(?:\s*[-_|].*)?$/u, '').trim()
    if (/的(?:抖音)?主页$/u.test(t)) nickname = strOrNull(t.replace(/的(?:抖音)?主页$/u, ''), 40)
  }
  if (!nickname) {
    const a = query(doc, SEL.userInfo + ' a[href*="/user/"]')
    if (a) nickname = strOrNull(collapsedText(a), 40)
  }
  const lines = linesOf(scope)
  const text = lines.join('\n')
  const uniqueMatch = /抖音号\s*[:：]\s*([A-Za-z0-9_.-]+)/.exec(text)
  const uniqueId = uniqueMatch ? strOrNull(uniqueMatch[1], 40) : null
  const followers = grabCount(text, '粉丝')
  const following = grabCount(text, '关注')
  const likes = grabCount(text, '获赞')
  const videos = grabCount(text, '作品')
  const signature = firstText(doc, SEL.userSignature, { max: 200 })
  const avatarRaw = firstAttr(doc, SEL.userAvatar + ' img', 'src', { max: 500 })
    || firstAttr(doc, 'meta[property="og:image"]', 'content', { max: 500 })
  const avatar = safeHttpUrl(avatarRaw || '')
  if (!nickname && followers === null && following === null && likes === null && videos === null && !uniqueId) return null
  const raw = {
    sec_uid: secUid,
    nickname: nickname || undefined,
    unique_id: uniqueId || undefined,
    signature: signature || undefined,
    avatar_larger: avatar ? { url_list: [avatar] } : undefined,
    follower_count: followers ?? undefined,
    following_count: following ?? undefined,
    aweme_count: videos ?? undefined,
    total_favorited: likes ?? undefined,
  }
  const user = normalizeUser(raw, { route: 'dom' })
  if (user && secUid) user.url = canonicalUserUrl(secUid)
  return user
}

/** 用户主页作品列表 DOM 兜底：只从视频锚点取 id/链接/文字/封面；作者与统计为 null。 */
export function parseUserVideosHtml(html, { limit = 12 } = {}) {
  const max = Math.max(1, Math.min(50, Number(limit) || 12))
  const doc = parseHtml(html)
  const out = []
  const seen = new Set()
  for (const a of queryAll(doc, SEL.searchVideoAnchor)) {
    if (out.length >= max) break
    const u = parseDouyinUrl(attrOf(a, 'href') || '')
    if (u.kind !== 'video' || seen.has(u.id)) continue
    seen.add(u.id)
    const img = query(a, 'img')
    const cover = safeHttpUrl(attrOf(img, 'src') || '')
    const text = strOrNull(collapsedText(a), 80)
    const title = (text && [...text].length >= 2 ? text : null) || strOrNull(attrOf(img, 'alt'), 80)
    out.push({
      site: 'douyin', id: u.id, awemeId: u.id, url: u.url,
      title, desc: null, author: null, authorSecUid: null,
      cover: cover && /^https:/i.test(cover) ? cover : null, duration: null, likes: null, route: 'dom',
    })
  }
  return out
}
