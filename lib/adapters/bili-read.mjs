/**
 * B 站只读适配（归属：adapters/bili-read，W5）。
 * 数据来源：鱼游记自有 bilibili provider（SDK internal 只读动作：关注列表/关注动态/动态详情）
 * 与 B 站公开 Web 接口（热门/搜索/详情/用户主页/投稿/评论/字幕/播放流）。
 * 不登录、不打印/不保存 cookie；所有网络失败归一为 PlatformError（kind 见 BILI_READ_KINDS）。
 * WBI 签名与公开请求移植自 vendor/bilibili-browse-64e30a7（CC BY-NC-SA 4.0），改动见各辅助文件头。
 *
 * 公开性 public 采用「严格正向证据」：缺字段/否定/解析异常一律 false，
 * 在真实响应字段被实号确认前不得用 title/owner 存在推断 public。
 *
 * 追加给 W7（视频理解/转写）的方法（见 docs/worklog/W05.md 接口表）：
 *   subtitles(ref) → {text, segments:[{from,to,content}], language, lang, automatic, source}|null|{reason:'login-required'}
 *   captureFrames(ref, {count?, seconds?}) → {shots:[{data:Buffer, second, mime:'image/jpeg'}], reason?, source?}
 *   audio(ref, {download?, maxBytes?}) → {url?, headers?, buffer?, container?, reason?}
 * 追加给通知/关注更新的只读方法：thread/commentReplies、followedDynamics、userDynamics、dynamicDetail、
 *   notifications、unreadNotifications。
 */
import { FishError, PlatformError } from '../core/errors.mjs'
import {
  BILI_UA,
  BiliHttp,
  normalizeThrown,
  platformErrorFromCode,
  platformErrorFromStatus,
} from './bili/http.mjs'
import {
  cleanText,
  flattenNotificationRows,
  isPublic,
  locateBiliTarget,
  mediaUrl,
  normalizeCandidate,
  normalizeDynamic,
  normalizeFollowing,
  normalizeReply,
  normalizeSearchItem,
  normalizeUser,
  normalizeVideoDetail,
  parseBiliUrl,
  parseCount,
  resolveBiliInput,
} from './bili/parse.mjs'
import { createBiliStreams } from './bili/streams.mjs'

const DEFAULT_TIMEOUT_MS = 15000
const DEFAULT_MEDIA_TIMEOUT_MS = 30000
const BV_RE = /^BV[0-9A-Za-z]{10}$/
const MAX_PAGE_SIZE = 50
const COMMENT_MAX_PAGE_SIZE = 20

/** SDK 抛出的错误可能带英文/URL/cookie 片段；这里只保留分类与中文短文案，绝不透传原始 message。 */
function sdkError(error) {
  if (error instanceof FishError) return error
  if (error && typeof error === 'object') {
    const code = Number(error.code)
    if (Number.isFinite(code) && code !== 0) return platformErrorFromCode(code)
    const message = String(error.message || '')
    let m = /(?:平台 API|B 站返回|B 站业务码|code[=: ]+)\s*(-?\d+)/i.exec(message)
    if (m) return platformErrorFromCode(Number(m[1]))
    m = /平台 HTTP\s*(\d{3})/i.exec(message)
    if (m) return platformErrorFromStatus(Number(m[1]))
    if (/需要登录|未登录|账号未登录|not\s*logged|unauthor/i.test(message)) {
      return new PlatformError('auth', '需要先登录 B 站账号。')
    }
  }
  return normalizeThrown(error)
}

function intIn(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(n)))
}

/**
 * @param {{
 *   bili?: any, clock?: any, fetch?: Function, publicClient?: any, ctx?: any, config?: any,
 *   biliRequest?: Function, ffmpeg?: any, timeoutMs?: number, mediaTimeoutMs?: number,
 *   ffmpegTimeoutMs?: number, maxBytes?: number
 * }} [deps]
 * @returns {{
 *   resolveInput: (raw: string) => Promise<{ site: 'bili', bvid?: string, aid?: string, part?: number, url: string, kind: 'video' | 'user' | 'dynamic' | 'unsupported' }>,
 *   hot: (opts?: { limit?: number, page?: number }) => Promise<any[]>,
 *   search: (keyword: string, opts?: { limit?: number, page?: number }) => Promise<any[]>,
 *   videoDetail: (ref: { bvid?: string, aid?: string, part?: number } | string) => Promise<any>,
 *   partDetail: (ref: { bvid?: string, aid?: string, part: number } | string) => Promise<any>,
 *   userProfile: (mid: string) => Promise<any>,
 *   userVideos: (mid: string, opts?: { limit?: number, page?: number, order?: string }) => Promise<any[]>,
 *   followings: (opts?: { uid?: string, limit?: number, page?: number, maxPages?: number }) => Promise<any[]>,
 *   subtitles: (ref: any) => Promise<any>,
 *   comments: (ref: any, opts?: { limit?: number, page?: number, sort?: any }) => Promise<any>,
 *   isPublic: (info: any) => boolean,
 * }} & Record<string, any>
 */
export function createBiliRead(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {}
  const config = d.config && typeof d.config === 'object' ? d.config : {}
  const ctx = d.ctx || null

  const http = new BiliHttp({
    fetch: typeof d.fetch === 'function' ? d.fetch : typeof d.publicClient === 'function' ? d.publicClient : undefined,
    clock: d.clock,
    biliRequest: typeof d.biliRequest === 'function' ? d.biliRequest : typeof ctx?.biliRequest === 'function' ? ctx.biliRequest : undefined,
    timeoutMs: Number.isFinite(d.timeoutMs) && d.timeoutMs > 0 ? d.timeoutMs : DEFAULT_TIMEOUT_MS,
  })

  // 惰性取 provider：构造期不碰宿主服务；deps.bili 优先，其次 ctx.bilibili / ctx.get('bilibili') / platformAccounts。
  function provider() {
    try {
      if (d.bili && typeof d.bili === 'object') return d.bili
      if (ctx && ctx.bilibili && typeof ctx.bilibili === 'object') return ctx.bilibili
      if (ctx && typeof ctx.get === 'function') {
        const viaGet = ctx.get('bilibili')
        if (viaGet) return viaGet
      }
      let accounts = d.platformAccounts || (ctx && ctx.platformAccounts) || null
      if (!accounts && ctx && typeof ctx.get === 'function') accounts = ctx.get('platformAccounts')
      const fromAccounts = accounts && typeof accounts.bilibili === 'function' ? accounts.bilibili() : null
      if (fromAccounts) return fromAccounts
    } catch {
      // 宿主服务不可用按未登录处理
    }
    return null
  }

  function accountsList() {
    const p = provider()
    if (!p) return []
    try {
      let raw = typeof p.accounts === 'function' ? p.accounts() : Array.isArray(p.accounts) ? p.accounts : []
      if (raw && !Array.isArray(raw) && Array.isArray(raw.items)) raw = raw.items
      if (!Array.isArray(raw)) return []
      return raw
        .map((item) => (item && typeof item === 'object' ? item.uid ?? item.id ?? item.mid ?? item.accountUid ?? '' : item))
        .map((uid) => String(uid ?? '').trim())
        .filter(Boolean)
    } catch {
      return []
    }
  }

  /** 多账号选择：显式 uid > config.accountUid > 唯一账号；required 时缺/离线给中文 auth 错误。 */
  function pickUid(opts = {}) {
    const required = opts.required === true
    const explicit = opts.uid !== undefined && opts.uid !== null && String(opts.uid).trim() !== '' ? String(opts.uid).trim() : ''
    const configured = config.accountUid !== undefined && config.accountUid !== null ? String(config.accountUid).trim() : ''
    const want = explicit || configured
    const list = accountsList()
    if (want) {
      if (list.includes(want)) return want
      if (explicit) return want // 调用方显式指定（通知/关注等仍由 provider.account 校验）
      if (required) throw new PlatformError('auth', '所选 B 站账号已离线，请重新登录或重新选择。')
      return null
    }
    if (list.length === 1) return list[0]
    if (required) {
      if (!list.length) throw new PlatformError('auth', '请先登录 B 站账号后再操作。')
      throw new PlatformError('auth', '请先选择一个 B 站账号后再操作。')
    }
    return null
  }

  function accountOf(uid) {
    const p = provider()
    if (!p || typeof p.account !== 'function') {
      throw new PlatformError('auth', '请先登录 B 站账号后再操作。')
    }
    let acct
    try {
      acct = p.account(uid)
    } catch (error) {
      throw sdkError(error)
    }
    if (!acct || typeof acct.internal !== 'function') {
      throw new PlatformError('auth', '所选 B 站账号不可用，请重新登录。')
    }
    return acct
  }

  async function sdkCall(uid, action, params) {
    const acct = accountOf(uid)
    try {
      return await acct.internal(action, params)
    } catch (error) {
      throw sdkError(error)
    }
  }

  const ffmpeg =
    (d.ffmpeg && typeof d.ffmpeg === 'object' ? d.ffmpeg : null) ||
    (ctx && ctx.ffmpeg && typeof ctx.ffmpeg === 'object' ? ctx.ffmpeg : null)

  const streams = createBiliStreams({
    http,
    ffmpeg,
    detailOf: (ref) => resolveDetail(ref),
    timeoutMs: Number.isFinite(d.mediaTimeoutMs) && d.mediaTimeoutMs > 0 ? d.mediaTimeoutMs : DEFAULT_MEDIA_TIMEOUT_MS,
    ffmpegTimeoutMs: d.ffmpegTimeoutMs,
    maxBytes: d.maxBytes,
  })

  // ---------- 输入解析 ----------

  async function resolveInput(raw) {
    return resolveBiliInput(raw, async (url) => http.shortFetch(url.href))
  }

  // ---------- 身份与详情 ----------

  function normalizeIdentity(ref, { needPart = true } = {}) {
    let bvid = ''
    let aid = ''
    let part = 1
    let fromUrl = null
    if (typeof ref === 'string') {
      const loc = locateBiliTarget(ref)
      if (loc.kind !== 'video') {
        if (loc.kind === 'short') throw new FishError('INVALID_INPUT', '短链需要先解析为视频链接')
        throw new FishError('INVALID_INPUT', '请提供 B 站视频链接、BV 号或 av 号')
      }
      fromUrl = loc
    } else if (ref && typeof ref === 'object') {
      const rawBvid = typeof ref.bvid === 'string' ? ref.bvid.trim() : ''
      const rawId = typeof ref.videoId === 'string' ? ref.videoId.trim() : typeof ref.id === 'string' ? ref.id.trim() : ''
      const rawAid = ref.aid !== undefined && ref.aid !== null && String(ref.aid).trim() !== '' ? String(ref.aid).trim() : ''
      if (/^bv/i.test(rawBvid)) {
        const fixed = 'BV' + rawBvid.slice(2)
        if (!BV_RE.test(fixed)) throw new FishError('INVALID_INPUT', 'BV 号格式不正确')
        bvid = fixed
      } else if (/^BV[0-9A-Za-z]{10}$/.test(rawId)) {
        bvid = rawId
      } else if (/^av\d+$/i.test(rawId)) {
        aid = rawId.slice(2).replace(/^0+(?=\d)/, '')
      }
      if (!bvid && !aid) {
        if (/^av\d+$/i.test(rawAid)) aid = rawAid.slice(2).replace(/^0+(?=\d)/, '')
        else if (/^\d{1,20}$/.test(rawAid)) aid = rawAid
        else if (rawAid) throw new FishError('INVALID_INPUT', 'av 号格式不正确')
      }
      if (ref.part !== undefined && ref.part !== null) {
        const p = Number(ref.part)
        if (!Number.isSafeInteger(p) || p < 1) throw new FishError('INVALID_INPUT', '分 P 编号无效（从 1 开始）')
        part = p
      }
      if (typeof ref.url === 'string' && ref.url.trim()) {
        try {
          const u = new URL(ref.url.trim(), 'https://www.bilibili.com')
          const loc = parseBiliUrl(u)
          if (loc.kind === 'video') {
            fromUrl = loc
            if (!bvid && !aid) {
              bvid = loc.bvid || ''
              aid = loc.aid || ''
            }
            if ((ref.part === undefined || ref.part === null) && loc.part > 1) part = loc.part
          }
        } catch {
          // 忽略无效的 url 字段，继续用 bvid/aid
        }
      }
    } else {
      throw new FishError('INVALID_INPUT', '请提供 B 站视频 BV 号、av 号或链接')
    }
    if (fromUrl) {
      bvid = bvid || fromUrl.bvid || ''
      aid = aid || fromUrl.aid || ''
      if (part === 1 && fromUrl.part > 1) part = fromUrl.part
    }
    if (!bvid && !aid) throw new FishError('INVALID_INPUT', '请提供 B 站视频 BV 号、av 号或链接')
    if (!needPart) part = 1
    return { bvid: bvid || '', aid: aid || '', part }
  }

  async function resolveDetail(ref) {
    const identity = normalizeIdentity(ref)
    const params = identity.bvid ? { bvid: identity.bvid } : { aid: identity.aid }
    const data = await http.get('/x/web-interface/view', params, { signed: false })
    return normalizeVideoDetail(data, identity.part)
  }

  async function videoDetail(ref) {
    return resolveDetail(ref)
  }

  async function partDetail(ref) {
    let part
    if (ref && typeof ref === 'object' && ref.part !== undefined && ref.part !== null) {
      part = Number(ref.part)
    } else if (typeof ref === 'string') {
      const loc = locateBiliTarget(ref)
      part = loc.kind === 'video' ? loc.part : Number.NaN
    } else {
      part = Number.NaN
    }
    if (!Number.isSafeInteger(part) || part < 1) {
      throw new FishError('INVALID_INPUT', '请提供有效的分 P 编号（从 1 开始）')
    }
    const identity = normalizeIdentity(ref)
    if (typeof ref === 'object' && ref !== null) return resolveDetail({ ...ref, part: identity.part || part })
    return resolveDetail({ ...identity, part })
  }

  // ---------- 热门 / 搜索 ----------

  async function hot(opts = {}) {
    const limit = intIn(opts.limit, 20, 1, MAX_PAGE_SIZE)
    const page = intIn(opts.page, 1, 1, 1000)
    const data = await http.get('/x/web-interface/popular', { ps: limit, pn: page }, { signed: false })
    const list = Array.isArray(data?.list) ? data.list : []
    return list
      .map((item) => normalizeCandidate(item, { source: 'bilibili-popular' }))
      .filter(Boolean)
      .slice(0, limit)
  }

  async function search(keyword, opts = {}) {
    if (typeof keyword !== 'string' || !keyword.trim()) throw new FishError('INVALID_INPUT', '请输入搜索关键词')
    const query = keyword.trim().slice(0, 80)
    const limit = intIn(opts.limit, 20, 1, MAX_PAGE_SIZE)
    const page = intIn(opts.page, 1, 1, 1000)
    // 不使用 SDK searchVideos（上游疑似参数拼写 bug，且吞错返回 []）；直接走公开 WBI 搜索接口。
    const data = await http.get(
      '/x/web-interface/wbi/search/type',
      { search_type: 'video', keyword: query, page, page_size: limit },
      { signed: true },
    )
    const list = Array.isArray(data?.result) ? data.result : []
    return list
      .map((item) => normalizeSearchItem(item, { source: 'bilibili-search' }))
      .filter(Boolean)
      .slice(0, limit)
  }

  // ---------- 用户 / 关注 ----------

  function normalizeMid(mid) {
    const raw = typeof mid === 'number' ? String(mid) : typeof mid === 'string' ? mid.trim() : ''
    const digits = /^https?:\/\//i.test(raw) ? (() => {
      try {
        const loc = parseBiliUrl(new URL(raw))
        return loc.kind === 'user' ? String(loc.mid) : ''
      } catch {
        return ''
      }
    })() : raw.replace(/^@/, '')
    if (!/^[1-9]\d{0,19}$/.test(digits)) throw new FishError('INVALID_INPUT', '用户 UID 无效')
    return digits
  }

  async function userProfile(mid) {
    const id = normalizeMid(mid)
    const data = await http.get('/x/web-interface/card', { mid: id }, { signed: false })
    return normalizeUser(data, id)
  }

  async function userVideos(mid, opts = {}) {
    const id = normalizeMid(mid)
    const limit = intIn(opts.limit, 20, 1, MAX_PAGE_SIZE)
    const page = intIn(opts.page, 1, 1, 1000)
    const order = ['pubdate', 'click', 'stow'].includes(opts.order) ? opts.order : 'pubdate'
    // App 凭据下网页投稿列表回 HTML：第一页按时间排就用 App 的投稿接口（param 是 aid）
    if (page === 1 && order === 'pubdate' && http.biliRequest && pickUid({ required: false })) {
      try {
        const d = (await http.authorized('https://app.bilibili.com/x/v2/space/archive/cursor', { vmid: id, ps: limit }, { signed: false })).data
        const rows = Array.isArray(d?.item) ? d.item : []
        return rows
          .map((item) => normalizeCandidate({ ...item, aid: item.param, mid: id, author: item.author, pubdate: item.ctime, play: item.play }, { source: 'bilibili-space' }))
          .filter(Boolean)
          .slice(0, limit)
      } catch { /* 回落到公开接口 */ }
    }
    const data = await readSmart(
      '/x/space/wbi/arc/search',
      { mid: id, ps: limit, pn: page, order, platform: 'web', web_location: 1550101 },
      { signed: true },
    )
    const listData = data && typeof data === 'object' ? data.list : null
    const list = Array.isArray(listData?.vlist)
      ? listData.vlist
      : Array.isArray(listData)
        ? listData
        : Array.isArray(data?.vlist)
          ? data.vlist
          : []
    return list
      .map((item) => {
        const c = normalizeCandidate(item, { source: 'bilibili-space' })
        return c
      })
      .filter(Boolean)
      .slice(0, limit)
  }

  async function followings(opts = {}) {
    const uid = pickUid({ required: true, uid: opts.uid })
    const maxPages = intIn(opts.maxPages, 10, 1, 50)
    const raw = await sdkCall(uid, 'getFollowedUsers', { maxPages })
    if (!Array.isArray(raw)) throw new PlatformError('unavailable', 'B 站没有返回关注列表')
    const list = raw.map(normalizeFollowing).filter(Boolean)
    const page = intIn(opts.page, 1, 1, 1000)
    const limit = intIn(opts.limit, 50, 1, 500)
    return list.slice((page - 1) * limit, (page - 1) * limit + limit)
  }

  async function followedDynamics(opts = {}) {
    const uid = pickUid({ required: true, uid: opts.uid })
    const raw = await sdkCall(uid, 'getAllFollowedDynamics', {
      offset: typeof opts.offset === 'string' ? opts.offset : '',
      updateBaseline: false,
    })
    if (!Array.isArray(raw)) throw new PlatformError('unavailable', 'B 站没有返回关注动态')
    const limit = intIn(opts.limit, 50, 1, 200)
    return raw.map(normalizeDynamic).filter(Boolean).slice(0, limit)
  }

  async function userDynamics(mid, opts = {}) {
    const id = normalizeMid(mid)
    const uid = pickUid({ required: true })
    const raw = await sdkCall(uid, 'getPersonalDynamics', { uid: id, offset: typeof opts.offset === 'string' ? opts.offset : '' })
    if (!Array.isArray(raw)) throw new PlatformError('unavailable', 'B 站没有返回用户动态')
    let items = raw.map(normalizeDynamic).filter(Boolean)
    // SDK 吞错会返回 []：有带凭据请求钩子时再用公开动态接口兜底一次，区分「真的没有」与「静默失败」。
    if (!items.length && http.biliRequest) {
      try {
        const data = (await http.authorized('/x/polymer/web-dynamic/v1/feed/space', {
          host_mid: id,
          offset: typeof opts.offset === 'string' ? opts.offset : '',
        }, { signed: false })).data
        const list = Array.isArray(data?.items) ? data.items : []
        items = list.map(normalizeDynamic).filter(Boolean)
      } catch (error) {
        throw sdkError(error)
      }
    }
    const limit = intIn(opts.limit, 20, 1, 100)
    return items.slice(0, limit)
  }

  async function dynamicDetail(id) {
    const dynamicId = typeof id === 'number' ? String(id) : typeof id === 'string' ? id.trim() : ''
    if (!/^[0-9A-Za-z]{6,40}$/.test(dynamicId)) throw new FishError('INVALID_INPUT', '动态 ID 无效')
    const uid = pickUid({ required: true })
    let raw = null
    try {
      raw = await sdkCall(uid, 'getDynamicDetail', { dynamicId })
    } catch (error) {
      if (!http.biliRequest) throw error
    }
    let item = normalizeDynamic(raw)
    if (!item && http.biliRequest) {
      try {
        const data = (await http.authorized('/x/polymer/web-dynamic/v1/detail', { id: dynamicId }, { signed: false })).data
        item = normalizeDynamic(data?.item)
      } catch (error) {
        throw sdkError(error)
      }
    }
    if (!item) throw new PlatformError('unavailable', 'B 站没有返回这条动态')
    return item
  }

  // ---------- 评论 / 楼中楼 ----------

  async function fetchCommentsPage(aid, opts) {
    const limit = intIn(opts.limit ?? opts.ps, COMMENT_MAX_PAGE_SIZE, 1, COMMENT_MAX_PAGE_SIZE)
    const page = intIn(opts.page ?? opts.pn, 1, 1, 100000)
    let sortNum = 1
    const sort = opts.sort
    if (typeof sort === 'number' && [0, 1, 2].includes(sort)) sortNum = sort
    else if (typeof sort === 'string') {
      const s = sort.trim().toLowerCase()
      if (['time', 'new', 'pubdate', '0'].includes(s)) sortNum = 0
      else if (['reply', 'replies', '2'].includes(s)) sortNum = 2
      else sortNum = 1
    }
    const data = await readSmart(
      '/x/v2/reply',
      { type: 1, oid: aid, sort: sortNum, nohot: 0, ps: limit, pn: page },
      { signed: false },
    )
    return { data, limit, page, sortNum }
  }

  function commentsFrom(data, aid, bvid, part, cid, limit, page, sortNum) {
    const items = (Array.isArray(data?.replies) ? data.replies : []).map(normalizeReply).filter(Boolean)
    const hots = (Array.isArray(data?.hots) ? data.hots : []).map(normalizeReply).filter(Boolean)
    const rawPage = data?.page && typeof data.page === 'object' ? data.page : {}
    const num = Number.isFinite(Number(rawPage.num)) && Number(rawPage.num) > 0 ? Number(rawPage.num) : page
    const size = Number.isFinite(Number(rawPage.size)) && Number(rawPage.size) > 0 ? Number(rawPage.size) : limit
    const count = Number.isFinite(Number(rawPage.count)) && Number(rawPage.count) >= 0 ? Number(rawPage.count) : 0
    const hasMore = count > num * size
    return {
      site: 'bili',
      kind: 'comments',
      aid: String(aid),
      bvid: bvid || '',
      part: part || 1,
      cid: cid || 0,
      sort: sortNum === 0 ? 'time' : sortNum === 2 ? 'replies' : 'likes',
      page: { num, size, count, total: count, hasMore },
      hasMore,
      total: count,
      hots,
      items,
      // 兼容了解模块的 `items ?? list ?? comments` 读取；不重复嵌套。
    }
  }

  async function comments(ref, opts = {}) {
    const detail = await resolveDetail(ref)
    if (!detail.aid) throw new PlatformError('unavailable', '这个视频没有可用的评论对象')
    const { data, limit, page, sortNum } = await fetchCommentsPage(detail.aid, opts || {})
    return commentsFrom(data, detail.aid, detail.bvid, detail.part, detail.cid, limit, page, sortNum)
  }

  async function thread(ref, rootRpid, opts = {}) {
    const detail = await resolveDetail(ref)
    if (!detail.aid) throw new PlatformError('unavailable', '这个视频没有可用的评论对象')
    const root = typeof rootRpid === 'number' ? String(rootRpid) : typeof rootRpid === 'string' ? rootRpid.trim() : ''
    if (!/^\d{1,25}$/.test(root) || root === '0') throw new FishError('INVALID_INPUT', '请提供有效的根评论 rpid')
    const limit = intIn(opts.limit ?? opts.ps, COMMENT_MAX_PAGE_SIZE, 1, COMMENT_MAX_PAGE_SIZE)
    const page = intIn(opts.page ?? opts.pn, 1, 1, 100000)
    const data = await readSmart(
      '/x/v2/reply/reply',
      { type: 1, oid: detail.aid, root, pn: page, ps: limit },
      { signed: false },
    )
    const rawReplies = Array.isArray(data?.replies) ? data.replies : Array.isArray(data?.root?.replies) ? data.root.replies : []
    const items = rawReplies.map(normalizeReply).filter(Boolean)
    const rawPage = data?.page && typeof data.page === 'object' ? data.page : {}
    const num = Number.isFinite(Number(rawPage.num)) && Number(rawPage.num) > 0 ? Number(rawPage.num) : page
    const size = Number.isFinite(Number(rawPage.size)) && Number(rawPage.size) > 0 ? Number(rawPage.size) : limit
    const count = Number.isFinite(Number(rawPage.count)) && Number(rawPage.count) >= 0 ? Number(rawPage.count) : items.length
    const hasMore = count > num * size
    return {
      site: 'bili',
      kind: 'thread',
      aid: detail.aid,
      bvid: detail.bvid,
      part: detail.part || 1,
      cid: detail.cid || 0,
      rootRpid: root,
      page: { num, size, count, total: count, hasMore },
      hasMore,
      total: count,
      items,
    }
  }

  // ---------- 字幕 ----------

  function chooseSubtitle(list) {
    let best = null
    let bestScore = -1
    for (const s of list) {
      const lan = String(s?.lan ?? '').toLowerCase()
      const auto = /^ai[-_]/i.test(lan) || Number(s?.ai_type) === 1
      const zh = lan.includes('zh') || /中文|汉语|普通话|简体|繁体/.test(String(s?.lan_doc ?? ''))
      const usable = Boolean(mediaUrl(s?.subtitle_url)) && Number(s?.is_lock) !== 1
      const score = (usable ? 100 : 0) + (auto ? 0 : 30) + (zh ? 20 : 0)
      if (score > bestScore) {
        best = s
        bestScore = score
      }
    }
    return best
  }

  async function subtitles(ref) {
    const detail = await resolveDetail(ref)
    if (!detail.bvid || !detail.cid) throw new PlatformError('unavailable', '这个视频没有可用的分 P 信息')
    const params = { bvid: detail.bvid, cid: detail.cid }
    const canCred = Boolean(http.biliRequest) && Boolean(pickUid({ required: false }))
    let data
    if (canCred) {
      data = (await http.authorized('/x/player/wbi/v2', params, { signed: true })).data
    } else {
      // 未登录：匿名接口通常返回空列表；-101 直接按需登录处理。
      try {
        data = await http.get('/x/player/wbi/v2', params, { signed: true })
      } catch (error) {
        const pe = normalizeThrown(error)
        if (pe instanceof PlatformError && pe.kind === 'auth') return { reason: 'login-required' }
        throw pe
      }
    }
    const list = Array.isArray(data?.subtitle?.subtitles)
      ? data.subtitle.subtitles.filter((s) => s && typeof s === 'object')
      : []
    if (!list.length) return canCred ? null : { reason: 'login-required' }
    const chosen = chooseSubtitle(list)
    const url = mediaUrl(chosen?.subtitle_url)
    if (!url) {
      // 有列表但无可访问地址（被锁/缺地址）：未登录按需登录，已登录按无字幕处理，不编造文本。
      return canCred ? null : { reason: 'login-required' }
    }
    const dl = await http.fetchBinary(url, { maxBytes: 4 * 1024 * 1024, allowAkamai: false })
    let body
    try {
      body = JSON.parse(dl.buffer.toString('utf8'))
    } catch {
      throw new PlatformError('unavailable', 'B 站字幕数据无法解析')
    }
    const lines = Array.isArray(body?.body) ? body.body : []
    const segments = []
    for (const line of lines) {
      if (!line || typeof line !== 'object') continue
      const content = cleanText(line.content ?? '', 1000)
      if (!content) continue
      const from = Number(line.from)
      const to = Number(line.to)
      segments.push({
        // B 站字幕 body[].from/to 文档单位为秒（浮点）；保留原始数值，W7 的 formatTime 也按秒格式化。
        from: Number.isFinite(from) && from >= 0 ? from : null,
        to: Number.isFinite(to) && to >= 0 ? to : null,
        content,
      })
    }
    if (!segments.length) return canCred ? null : { reason: 'login-required' }
    const lan = String(chosen.lan ?? '')
    const automatic = /^ai[-_]/i.test(lan) || Number(chosen.ai_type) === 1
    return {
      text: segments.map((s) => s.content).join('\n'),
      segments,
      language: lan,
      languageName: cleanText(chosen.lan_doc ?? '', 40),
      lang: lan,
      automatic,
      source: 'platform',
    }
  }

  // ---------- 弹幕（只读，匿名公开接口） ----------

  /**
   * 读当前分 P 的弹幕：/x/v1/dm/list.so?oid=cid 返回 XML（<d p="秒,...">文字</d>），匿名可读（2026-12-24 实测）。
   * 返回 { site, cid, total, items:[{at:秒, text}] }，按时间排好；最多 maxItems 条（默认 3000）。
   */
  async function danmaku(ref, opts = {}) {
    const detail = await resolveDetail(ref)
    if (!detail.cid) throw new PlatformError('unavailable', '这个视频没有可用的分 P 信息')
    const res = await http.rawFetch(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(String(detail.cid))}`, {
      method: 'GET',
      headers: { referer: 'https://www.bilibili.com/', 'user-agent': BILI_UA, accept: 'text/xml,*/*' },
      redirect: 'error',
    })
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 200
    if (status !== 200) throw platformErrorFromStatus(status)
    const xml = String(await res.text()).slice(0, 4 * 1024 * 1024)
    const max = Number.isFinite(Number(opts.maxItems)) && Number(opts.maxItems) > 0 ? Math.floor(Number(opts.maxItems)) : 3000
    const ent = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" }
    const items = []
    for (const m of xml.matchAll(/<d p="([^"]*)">([^<]*)<\/d>/g)) {
      const at = Number(String(m[1]).split(',')[0])
      const text = cleanText(m[2].replace(/&(amp|lt|gt|quot|apos);/g, (_, k) => ent[k]), 100)
      if (text) items.push({ at: Number.isFinite(at) && at >= 0 ? at : 0, text })
      if (items.length >= max) break
    }
    items.sort((a, b) => a.at - b.at)
    return { site: 'bili', kind: 'danmaku', cid: detail.cid, total: items.length, items }
  }

  // ---------- 通知（只读；需登录，走 biliRequest 钩子） ----------
  async function notifications(feed = 'at', opts = {}) {
    const name = typeof feed === 'string' ? feed.trim().toLowerCase() : ''
    if (name !== 'at' && name !== 'reply') throw new FishError('INVALID_INPUT', '通知类型只能是 at 或 reply')
    pickUid({ required: true })
    if (!http.biliRequest) throw new PlatformError('auth', '读取 B 站通知需要先登录，请先登录账号。')
    const params = { platform: 'web', mobi_app: 'web', build: 0 }
    const cursor = opts && opts.cursor && typeof opts.cursor === 'object' ? opts.cursor : null
    const id = cursor && cursor.id !== undefined ? cursor.id : opts && opts.id
    const time = cursor && cursor.time !== undefined ? cursor.time : opts && opts.time
    if (id !== undefined && id !== null && String(id) !== '') params.id = id
    if (time !== undefined && time !== null && Number.isFinite(Number(time))) params[name === 'at' ? 'at_time' : 'reply_time'] = Number(time)
    const data = (await http.authorized('/x/msgfeed/' + name, params, { signed: false })).data || {}
    const items = flattenNotificationRows(data.items, name)
    const rawCursor = data.cursor && typeof data.cursor === 'object' ? data.cursor : null
    const isEnd = rawCursor ? rawCursor.is_end === true || Number(rawCursor.is_end) === 1 : true
    const outCursor = rawCursor
      ? { isEnd, id: rawCursor.id !== undefined && rawCursor.id !== null ? String(rawCursor.id) : '', time: Number(rawCursor.time) || 0 }
      : null
    return {
      site: 'bili',
      kind: 'notifications',
      feed: name,
      items,
      cursor: outCursor,
      hasMore: rawCursor ? !isEnd : false,
      total: items.length,
    }
  }

  async function unreadNotifications() {
    pickUid({ required: true })
    if (!http.biliRequest) throw new PlatformError('auth', '读取 B 站通知需要先登录，请先登录账号。')
    const data = (await http.authorized('/x/msgfeed/unread', { mobi_app: 'web', build: 0 }, { signed: false })).data || {}
    const src = data.unread && typeof data.unread === 'object' ? data.unread : data
    return {
      site: 'bili',
      kind: 'unread',
      at: parseCount(src.at),
      reply: parseCount(src.reply),
      like: parseCount(src.like),
      chat: parseCount(src.chat),
      system: parseCount(src.system),
    }
  }

  // ---------- 带凭据优先的通用读取（有可用账号与钩子时先带 cookie；失败再匿名公开回退） ----------

  async function readSmart(path, params, opts = {}) {
    const canCred = Boolean(http.biliRequest) && Boolean(pickUid({ required: false }))
    if (canCred) {
      try {
        return (await http.authorized(path, params, { signed: opts.signed === true })).data
      } catch (error) {
        const pe = normalizeThrown(error)
        if (pe instanceof PlatformError && (pe.kind === 'verify' || pe.kind === 'rate_limit' || pe.kind === 'timeout')) throw pe
        // 账号/权限/不可用 → 匿名公开回退
      }
    }
    return http.get(path, params, { signed: opts.signed === true })
  }

  return {
    resolveInput,
    hot,
    search,
    videoDetail,
    partDetail,
    userProfile,
    userVideos,
    followings,
    subtitles,
    comments,
    danmaku,
    thread,
    commentReplies: thread,
    isPublic(info) {
      try {
        return isPublic(info) === true
      } catch {
        return false
      }
    },
    // W7 追加：截帧与音频（均为「失败返回 reason，不抛」）
    captureFrames: (ref, opts) => streams.captureFrames(ref, opts),
    audio: (ref, opts) => streams.audio(ref, opts),
    // 关注更新/动态（只读）
    followedDynamics,
    userDynamics,
    dynamicDetail,
    // 通知只读（@ 我 / 回复我的 / 未读数）
    notifications,
    unreadNotifications,
  }
}
