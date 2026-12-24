/**
 * 抖音只读适配（归属：adapters/douyin-read，W6；功能 B04/B07/B09/B11/B15/B18）。
 *
 * 数据只通过 platformAccounts.withPage('抖音', ...) 的受管浏览器页面读取：
 *   1) 页面内同源 fetch 调抖音网页自己的只读接口（/aweme/v1/web/...，由页面带凭据并签名）；
 *   2) 接口失败/风控空响应时降级为页面 HTML 的 DOM/内嵌状态解析（固定 HTML 夹具可测）。
 * 不写任何内容、不点击/发布、不绕过验证码；页面被挡（login/verify/restricted）或限流时
 * 抛 PlatformError 并回调 onBlocked 一次，绝不把空内容当结果返回。
 *
 * 配置门槛（唯一新键，均在 accounts/schema.mjs 已有）：config.douyin===true 且
 * config.browserEnabled===true；否则不发 withPage，抛 FishError(NOT_CONFIGURED)。
 *
 * 失败分类（PlatformError.kind，供网关/降级判断）：
 *   login / verify / restricted / rate_limit / timeout / unavailable / unsupported。
 *   details.cause 进一步给出 captcha 页面、http-403、empty-body、keyword-mismatch 等细因。
 *
 * 来源：项目内部抖音网页端调研笔记（§3 只读接口与 DOM 兜底、§6 视频直链，未随仓库发布）；
 *       vendor/bilibili-browse-64e30a7/src/sources.ts、sites.ts（CC BY-NC-SA 4.0，已改编：搜索页跳转与
 *       关键词一致性校验、状态探针「大而可见」判定、videoFrame 取帧）；旧 AuraBot 抖音模块 site.mjs 的
 *       字段命名只作参考，未复制其代码。
 */
import { FishError, PlatformError, ERROR_CODES } from '../core/errors.mjs'
import {
  DOUYIN_ORIGIN, canonicalUserUrl, canonicalVideoUrl, parseDouyinUrl, playableMediaUrl,
  resolveInput, resolveUserTarget, resolveVideoTarget,
} from './douyin/url.mjs'
import {
  API, BASE_PARAMS, FRAME_INFO_SCRIPT, HTML_PROBE, NOT_LOGIN_CODES, PRIVACY_CODE,
  SEL, STATE_PROBE, VIDEO_SRC_SCRIPT, frameSeekScript,
} from './douyin/selectors.mjs'
import {
  parseAwemeListPayload, parseCommentsHtml, parseCommentsPayload, parseDetailHtml, parseDetailPayload,
  parseFollowingPayload, parseProfileHtml, parseProfilePayload, parseRepliesPayload, parseSearchHtml,
  parseSearchPayload, parseShareMedia, parseUserVideosHtml,
} from './douyin/parse.mjs'

const SITE = '抖音'
const GOTO_OPTIONS = Object.freeze({ waitUntil: 'domcontentloaded', timeout: 15000 })
const MEDIA_HEADERS = Object.freeze({
  Referer: 'https://www.douyin.com/',
  'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
})
const MAX_HTML = 12 * 1024 * 1024

function clampInt(value, fallback, min, max) {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.max(min, Math.min(max, Math.trunc(n)))
}

function isAbortError(error) {
  return !!error && (error.name === 'AbortError' || error.code === 'ABORT_ERR')
}

function abortError(signal) {
  if (signal && signal.reason instanceof Error) return signal.reason
  try { return new DOMException('This operation was aborted', 'AbortError') } catch {
    const e = new Error('This operation was aborted'); e.name = 'AbortError'; return e
  }
}

function isBlockingKind(kind) {
  return kind === 'login' || kind === 'verify' || kind === 'restricted'
}

function blockedError(state) {
  if (state === 'verify') return new PlatformError('verify', '抖音弹出了验证码或安全验证，需要主人在电脑上手动完成，我不会绕过去的。', { sent: false, details: { state: 'verify' } })
  if (state === 'restricted') return new PlatformError('restricted', '抖音提示当前网络或账号访问受限，先停下来，请主人看看账号状态。', { sent: false, details: { state: 'restricted' } })
  return new PlatformError('login', '抖音现在需要登录后才能继续看，请在电脑上打开抖音登录一下；我不会自动登录的。', { sent: false, details: { state: 'login' } })
}

/** 把页面/浏览器抛出的第三方异常归一为 PlatformError（不携带原始报错文本，避免泄露链接参数或本地路径）。 */
function normalizePageError(error) {
  if (error instanceof PlatformError || error instanceof FishError) return error
  const msg = error && typeof error.message === 'string' ? error.message : ''
  const name = error && error.name ? String(error.name) : ''
  if (name === 'TimeoutError' || /timeout|timed out|超时/i.test(msg)) {
    return new PlatformError('timeout', '抖音页面打开得有点慢，超时了，请稍后再试。', { sent: false, details: { kind: 'timeout' } })
  }
  if (/验证|captcha|滑块|verify/i.test(msg)) {
    return new PlatformError('verify', '抖音要求先完成验证，请在电脑上手动处理一下。', { sent: false, details: { kind: 'verify' } })
  }
  if (/登录|login|passport/i.test(msg)) {
    return new PlatformError('login', '抖音需要登录后才能继续，请在电脑上打开抖音登录一下。', { sent: false, details: { kind: 'login' } })
  }
  if (/频繁|限流|rate.?limit|too many/i.test(msg)) {
    return new PlatformError('rate_limit', '抖音访问太频繁了，我们先休息一会儿吧。', { sent: false, details: { kind: 'rate_limit' } })
  }
  return new PlatformError('unavailable', '抖音页面暂时读不到内容，请稍后再试。', { sent: false, details: { kind: 'unavailable' } })
}

function failureError(cause, message) {
  const c = String(cause || 'unavailable')
  const kind = c === 'http-403' || c === 'http-429' ? 'rate_limit' : 'unavailable'
  return new PlatformError(kind, message, { sent: false, details: { cause: c } })
}

/** 判定同源接口响应：HTTP 200 + 非空 body + JSON + status_code===0 才算成功（调研 §3 的联合判定）。 */
export function classifyApiRaw(raw) {
  if (!raw || typeof raw !== 'object') return { ok: false, cause: 'no-response' }
  if (raw.error === 'fetch-timeout') return { ok: false, cause: 'fetch-timeout' }
  if (raw.error === 'fetch-failed' || !raw.status) return { ok: false, cause: 'network' }
  const status = Number(raw.status) || 0
  if (status === 401) return { ok: false, login: true, cause: 'http-401' }
  if (status !== 200) return { ok: false, cause: `http-${status}` }
  const text = typeof raw.text === 'string' ? raw.text : ''
  if (!text.trim()) return { ok: false, cause: 'empty-body' }
  let json
  try { json = JSON.parse(text) } catch { return { ok: false, cause: 'non-json' } }
  if (!json || typeof json !== 'object') return { ok: false, cause: 'non-json' }
  const code = json.status_code
  if (code === undefined || code === null) return { ok: false, json, cause: 'missing-status-code' }
  const n = Number(code)
  if (Number.isFinite(n) && n !== 0) {
    if (NOT_LOGIN_CODES.includes(n)) return { ok: false, login: true, json, statusCode: n, cause: `status-code-${n}` }
    return { ok: false, json, statusCode: Number.isFinite(n) ? n : null, cause: `status-code-${String(code).slice(0, 20)}` }
  }
  if (!Number.isFinite(n)) return { ok: false, json, cause: 'bad-status-code' }
  return { ok: true, json }
}

function buildApiUrl(path, params) {
  if (!Object.values(API).includes(path)) throw new Error('douyin api path not allowed')
  const qs = new URLSearchParams()
  for (const [k, v] of Object.entries({ ...BASE_PARAMS, ...(params || {}) })) {
    if (v === undefined || v === null || v === '') continue
    qs.set(k, String(v))
  }
  return `${path}?${qs.toString()}`
}

/**
 * 页面内同源 fetch（relative path，页面自动带凭据/签名）；返回分类后的结果，不抛网络错。
 * 抖音页面把 window.fetch 换成了自己的签名包装（非 native），偶发永不 resolve（v14 实测评论读取卡 184s，
 * 直到 puppeteer protocolTimeout）；所以页内自带时限：到点 abort 并用 race 兜底（包装可能不理会 signal）。
 */
export const API_FETCH_TIMEOUT_MS = 15000
async function apiGet(page, path, params) {
  const url = buildApiUrl(path, params)
  const script = `/*douyin:api*/ (async () => { const ac = typeof AbortController === 'function' ? new AbortController() : null; let tm; const late = new Promise((res) => { tm = setTimeout(() => { try { if (ac) ac.abort(); } catch (e) {} res({ status: 0, ok: false, text: '', error: 'fetch-timeout' }); }, ${API_FETCH_TIMEOUT_MS}); }); const work = (async () => { try { const r = await fetch(${JSON.stringify(url)}, { credentials: 'include', headers: { accept: 'application/json, text/plain, */*' }, signal: ac ? ac.signal : undefined }); const text = await r.text(); return { status: Number(r.status) || 0, ok: !!r.ok, text: String(text == null ? '' : text).slice(0, 4000000) }; } catch (e) { return { status: 0, ok: false, text: '', error: 'fetch-failed' }; } })(); try { return await Promise.race([work, late]); } finally { clearTimeout(tm); } })()`
  const raw = await page.evaluate(script)
  return classifyApiRaw(raw)
}

/**
 * 抖音弹幕：接口一次最多回 32 秒，按时长均匀挑最多 4 段读（时长不知道就只读开头一段）。
 * 返回 { total, items:[{at(秒), text, likes}] }；读不到返回 { total:0, items:[], reason }，不抛错。
 */
const DANMAKU_SEG_MS = 32000
async function readDanmaku(page, id, durationMs) {
  const segs = Math.max(1, Math.min(4, Math.ceil(durationMs / DANMAKU_SEG_MS)))
  const span = Math.max(0, durationMs - DANMAKU_SEG_MS)
  const items = []
  let total = 0
  let reason = ''
  for (let i = 0; i < segs; i++) {
    const start = segs === 1 ? 0 : Math.floor((span * i) / (segs - 1))
    const res = await apiGet(page, API.danmaku, { group_id: id, item_id: id, start_time: start, end_time: start + DANMAKU_SEG_MS, duration: durationMs || DANMAKU_SEG_MS, format: 'json' })
    if (!res.ok || !Array.isArray(res.json?.danmaku_list)) { reason = res.ok ? 'danmaku-missing' : (res.cause || 'api-failed'); break }
    total = Math.max(total, Number(res.json.total) || 0)
    for (const d of res.json.danmaku_list) {
      const text = typeof d?.text === 'string' ? d.text.replace(/\s+/g, ' ').trim().slice(0, 60) : ''
      if (!text || d.is_ad === true) continue
      items.push({ at: Math.floor((Number(d.offset_time) || 0) / 1000), text, likes: Number(d.digg_count) || 0 })
    }
  }
  return { total: total || items.length, items, ...(items.length ? {} : { reason: reason || 'none' }) }
}

async function readHtml(page) {
  const html = await page.evaluate(HTML_PROBE)
  if (typeof html !== 'string' || !html) return ''
  return html.length > MAX_HTML ? html.slice(0, MAX_HTML) : html
}

function safePageUrl(page) {
  try { return typeof page.url === 'function' ? String(page.url() || '') : '' } catch { return '' }
}

/** 解出 videoFrame() 返回值（base64 或 data URL）为 JPEG Buffer；非 JPEG/空数据返回 null。 */
function decodeFrame(frame) {
  if (typeof frame !== 'string' || !frame.trim()) return null
  let b64 = frame.trim()
  const m = /^data:image\/[a-z0-9.+-]+;base64,(.*)$/is.exec(b64)
  if (m) b64 = m[1]
  b64 = b64.replace(/\s+/g, '')
  if (!/^[A-Za-z0-9+/]+=*$/.test(b64)) return null
  let buf
  try { buf = Buffer.from(b64, 'base64') } catch { return null }
  if (!buf || buf.length < 4 || buf.length > 4 * 1024 * 1024) return null
  if (!(buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff)) return null
  return buf
}

/**
 * @param {{ platformAccounts?: any, ctx?: any, clock?: any, config?: any, ask?: Function, signal?: AbortSignal, onBlocked?: Function }} [deps]
 */
export function createDouyinRead(deps = {}) {
  const config = deps.config && typeof deps.config === 'object' ? deps.config : {}
  const clock = deps.clock && typeof deps.clock.now === 'function' ? deps.clock : { now: () => Date.now() }
  const paOf = () => deps.platformAccounts ?? (deps.ctx && deps.ctx.platformAccounts) ?? null
  const signalOf = (opts) => (opts && opts.signal) || deps.signal || (deps.ctx && deps.ctx.signal) || undefined

  function ensureEnabled() {
    if (config.douyin !== true) {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, '抖音还没有开启，请主人先在设置里打开「抖音」开关，我才能去看。')
    }
    if (config.browserEnabled !== true) {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, '本机浏览器资料读取还没有开启，请主人先在设置里打开「浏览器读取」开关。')
    }
    const pa = paOf()
    if (!pa || typeof pa.withPage !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, '抖音的浏览器账号服务还没准备好，暂时读不了。')
    }
    return pa
  }

  /** 每次调用只通知一次的外部回调（deps.onBlocked + 本次 opts.onBlocked）。回调抛错不影响主流程。 */
  function makeNotifier(opts) {
    const listeners = [deps.onBlocked, opts && opts.onBlocked].filter((f) => typeof f === 'function')
    let done = false
    return (state) => {
      if (done) return
      done = true
      for (const fn of listeners) { try { fn(state) } catch { /* 通知失败不影响主流程 */ } }
    }
  }

  /**
   * 受管页面执行器：配置门槛 → withPage('抖音', read, signal, onBlocked) → 统一异常归一。
   * 传进 withPage 的 onBlocked 是「守卫」：记录被挡状态并通知外部一次；
   * 无论 withPage 自己回调 blocked 后抛错、还是我们在页面里探测到被挡，最终都抛对应 PlatformError。
   */
  async function withDouyinPage(opts, read) {
    const pa = ensureEnabled()
    const signal = signalOf(opts)
    if (signal && signal.aborted) throw abortError(signal)
    const notify = makeNotifier(opts)
    let blockedState = null
    const onBlocked = (state) => {
      if (!isBlockingKind(state)) return
      if (blockedState) return
      blockedState = state
      notify(state)
    }
    let result
    try {
      result = await pa.withPage(SITE, async (page) => {
        if (signal && signal.aborted) throw abortError(signal)
        const r = await read({ page, notify: onBlocked, signal })
        if (signal && signal.aborted) throw abortError(signal)
        return r
      }, signal, onBlocked)
    } catch (error) {
      if (signal && signal.aborted) {
        if (isAbortError(error)) throw error
        throw abortError(signal)
      }
      if (isAbortError(error)) throw error
      if (error instanceof FishError) throw error
      if (blockedState) throw blockedError(blockedState)
      throw normalizePageError(error)
    }
    if (signal && signal.aborted) throw abortError(signal)
    if (blockedState) throw blockedError(blockedState)
    return result
  }

  async function pageState(page) {
    const state = await page.evaluate(STATE_PROBE)
    return typeof state === 'string' ? state : 'unknown'
  }

  /** 页面状态守卫：被挡住时通知并抛错；返回可继续读取的状态（'signedIn'|'public'|'unknown'）。 */
  async function guardPage(page, notify) {
    const state = await pageState(page)
    if (isBlockingKind(state)) { notify(state); throw blockedError(state) }
    if (state === 'rate_limit') throw new PlatformError('rate_limit', '抖音现在有点忙，访问太频繁了，我们歇一会儿再试吧。', { sent: false, details: { state: 'rate_limit' } })
    return state
  }

  // ---------- 只读方法 ----------

  /**
   * 关键词搜索（B04）：最多 3 条同站规范长链接候选；按接口 → 搜索页 DOM 的顺序取，不混用别的内容。
   * @param {string} keyword
   * @param {{ limit?: number, onBlocked?: Function, signal?: AbortSignal }} [opts]
   */
  async function search(keyword, opts = {}) {
    const kw = typeof keyword === 'string' ? keyword.replace(/\s+/g, ' ').trim() : ''
    if (!kw) throw new FishError(ERROR_CODES.INVALID_INPUT, '想搜什么关键词呢？给我一个词吧。')
    if ([...kw].length > 80) throw new FishError(ERROR_CODES.INVALID_INPUT, '关键词太长啦，短一点（80 个字以内）我再搜。')
    const limit = clampInt(opts && opts.limit, 3, 1, 3)
    return withDouyinPage(opts, async ({ page, notify }) => {
      const target = `${DOUYIN_ORIGIN}/search/${encodeURIComponent(kw)}?type=video`
      await page.goto(target, GOTO_OPTIONS)
      await guardPage(page, notify)
      // 落地地址必须是同一搜索词（改编自 v0.1 platforms.mjs 的关键词一致性校验）。
      const landed = safePageUrl(page)
      if (landed) {
        let landedUrl = null
        try { landedUrl = new URL(landed) } catch { landedUrl = null }
        const isDouyin = landedUrl && (landedUrl.hostname === 'www.douyin.com' || landedUrl.hostname === 'douyin.com')
        if (isDouyin) {
          if (!/^\/search\//.test(landedUrl.pathname)) {
            await guardPage(page, notify)
            throw new PlatformError('unavailable', '抖音搜索页没有正常打开，请稍后再试。', { sent: false, details: { cause: 'search-redirected' } })
          }
          let landedKeyword = ''
          try { landedKeyword = decodeURIComponent(landedUrl.pathname.slice('/search/'.length)).replace(/\/+$/, '') } catch { landedKeyword = '' }
          if (landedKeyword && landedKeyword !== kw) {
            throw new PlatformError('unavailable', '抖音搜索页跳到了别的内容，这一次没搜成，请稍后再试。', { sent: false, details: { cause: 'keyword-mismatch' } })
          }
        }
      }
      try { await page.waitForSelector(`${SEL.searchCard}, ${SEL.searchVideoAnchor}`, { timeout: 6000 }) } catch { /* 没结果/改版由后面判定 */ }
      await guardPage(page, notify)
      const res = await apiGet(page, API.search, { keyword: kw, count: Math.max(limit * 4, 10), offset: 0 })
      if (res.login) { notify('login'); throw blockedError('login') }
      const apiList = res.ok && Array.isArray(res.json.data) ? parseSearchPayload(res.json, { limit }) : null
      if (apiList && apiList.length) return apiList
      const cause = res.ok ? (Array.isArray(res.json.data) ? 'api-empty' : 'search-data-missing') : res.cause
      // DOM 兜底
      await guardPage(page, notify)
      const html = await readHtml(page)
      const domList = parseSearchHtml(html, { limit })
      if (domList.length) {
        for (const item of domList) item.fallbackReason = cause || 'api-failed'
        return domList.slice(0, limit)
      }
      // 接口明确成功但没有可展示的视频：如实返回空列表，不算失败。
      if (apiList) return []
      throw failureError(cause, '这次没搜到抖音的结果，可能页面还没加载好或者改版了，请稍后再试。')
    })
  }

  /**
   * 视频详情（B11）：标题/作者/简介/统计/时长/封面等；接口读不到再解析页面内嵌状态或 DOM 字段。
   * 缺失字段为 null；subtitle 恒为 null（B15：抖音没有可读字幕轨）。
   * @param {{ url?: string, id?: string, awemeId?: string, onBlocked?: Function, signal?: AbortSignal }|string} ref
   */
  async function videoDetail(ref) {
    let target = resolveVideoTarget(ref)
    const opts = ref && typeof ref === 'object' ? ref : {}
    return withDouyinPage(opts, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      if (target.short) {
        const landed = safePageUrl(page)
        const parsed = landed ? parseDouyinUrl(landed) : { kind: 'unsupported' }
        if (parsed.kind !== 'video') {
          await guardPage(page, notify)
          throw new PlatformError('unavailable', '这条抖音短链打开后没找到视频，可能已经失效了。', { sent: false, details: { cause: 'short-link-unresolved' } })
        }
        target = { id: parsed.id, url: canonicalVideoUrl(parsed.id), short: false }
      }
      await guardPage(page, notify)
      const id = target.id
      // 1) 详情接口
      const res = await apiGet(page, API.detail, { aweme_id: id })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok) {
        const detail = parseDetailPayload(res.json, { route: 'api' })
        if (detail && detail.id === id) return detail
      }
      const cause = res.ok ? 'detail-missing' : res.cause
      // 2) DOM/内嵌状态兜底：必须是目标视频页，或内嵌状态里明确带目标 aweme_id
      await guardPage(page, notify)
      const landed = safePageUrl(page)
      const landedParsed = landed ? parseDouyinUrl(landed) : { kind: 'unsupported' }
      const samePage = landedParsed.kind === 'video' && landedParsed.id === id
      const html = await readHtml(page)
      const detail = parseDetailHtml(html, { id })
      if (detail && detail.id === id && (detail.embedded === true || samePage)) {
        detail.fallbackReason = cause || 'api-failed'
        return detail
      }
      throw failureError(cause, '这条抖音视频的内容没读到，可能还没加载好或者页面改版了，请稍后再试。')
    })
  }

  /**
   * 指定用户主页（B09）：id 可为 sec_uid 或主页链接。
   * 返回 {site, secUid, uid, nickname, uniqueId, signature, avatar, followers, following, videos, likes, url, route}；
   * 读不到的字段 null；接口读不到时解析主页 HTML 兜底。
   */
  async function userProfile(id) {
    const target = resolveUserTarget(id)
    return withDouyinPage({}, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      await guardPage(page, notify)
      const res = await apiGet(page, API.profileOther, { sec_user_id: target.secUid, source: 'channel_pc_web' })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok) {
        const user = parseProfilePayload(res.json, { route: 'api' })
        if (user && user.secUid && user.secUid !== target.secUid) {
          throw new PlatformError('unavailable', '抖音返回的主页不是这一位，这一次没读成，请稍后再试。', { sent: false, details: { cause: 'id-mismatch' } })
        }
        if (user) {
          if (!user.secUid) user.secUid = target.secUid
          user.url = canonicalUserUrl(target.secUid)
          return user
        }
      }
      const cause = res.ok ? 'profile-missing' : res.cause
      await guardPage(page, notify)
      const html = await readHtml(page)
      const user = parseProfileHtml(html, { secUid: target.secUid })
      if (user) {
        user.fallbackReason = cause || 'api-failed'
        return user
      }
      throw failureError(cause, '这个抖音主页的资料没读到，可能还没加载好或者页面改版了，请主人再试试。')
    })
  }

  /**
   * 指定用户的视频列表（B09/B11）：id 为 sec_uid 或主页链接；返回候选数组（最多 limit，默认 12，上限 30）。
   * @param {string} id
   * @param {{ limit?: number, cursor?: number|string, onBlocked?: Function, signal?: AbortSignal }} [opts]
   */
  async function userVideos(id, opts = {}) {
    const target = resolveUserTarget(id)
    const limit = clampInt(opts && opts.limit, 12, 1, 30)
    const cursorRaw = opts && opts.cursor !== undefined ? opts.cursor : 0
    const cursor = /^\d+$/.test(String(cursorRaw)) ? String(cursorRaw) : '0'
    return withDouyinPage(opts, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      await guardPage(page, notify)
      const res = await apiGet(page, API.userPosts, { sec_user_id: target.secUid, count: limit, max_cursor: cursor, publish_video_strategy_type: 2 })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok && Array.isArray(res.json.aweme_list)) return parseAwemeListPayload(res.json, { limit })
      const cause = res.ok ? 'user-posts-missing' : res.cause
      await guardPage(page, notify)
      const html = await readHtml(page)
      const dom = parseUserVideosHtml(html, { limit })
      if (dom.length) {
        for (const item of dom) item.fallbackReason = cause || 'api-failed'
        return dom
      }
      throw failureError(cause, '这个抖音主页的作品列表没读到，可能还没加载好或者页面改版了。')
    })
  }

  /**
   * 当前账号的关注列表（B07）。不走 DOM 兜底；读不到时返回 reason 而不是编造：
   * {users:[], hasMore:false, reason:'login-required'|'verify-required'|'restricted'|'rate-limit'|'privacy-restricted'|<cause>}。
   * @param {{ count?: number, limit?: number, maxTime?: number, cursor?: number, onBlocked?: Function, signal?: AbortSignal }} [opts]
   */
  async function followings(opts = {}) {
    const count = clampInt(opts && (opts.count ?? opts.limit), 20, 1, 50)
    const maxTimeRaw = opts && (opts.maxTime ?? opts.max_time ?? opts.nextMaxTime)
    const maxTimeNum = maxTimeRaw === undefined || maxTimeRaw === null ? NaN : Number(maxTimeRaw)
    const maxTime = Number.isFinite(maxTimeNum) && maxTimeNum > 0 ? Math.floor(maxTimeNum) : Math.floor(clock.now() / 1000)
    try {
      return await withDouyinPage(opts, async ({ page, notify }) => {
        await page.goto(`${DOUYIN_ORIGIN}/`, GOTO_OPTIONS)
        const state = await guardPage(page, notify)
        const self = await apiGet(page, API.profileSelf, { publish_video_strategy_type: 2, source: 'channel_pc_web', personal_center_strategy: 1 })
        if (self.login) { notify('login'); return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'login-required' } }
        const me = self.ok ? parseProfilePayload(self.json) : null
        if (!me || !me.uid || !me.secUid) {
          return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: self.ok ? 'self-missing' : (self.cause || 'self-unavailable') }
        }
        // 关注列表沿用第三方参考实现（yunsur api_relation.go）验证过的一组参数：旧版 version_code 与 is_top/gps 开关。
        const res = await apiGet(page, API.followingList, { user_id: me.uid, sec_user_id: me.secUid, offset: 0, min_time: 0, max_time: maxTime, count, source_type: 1, is_top: 1, gps_access: 0, address_book_access: 0, version_code: '170400', version_name: '17.4.0' })
        if (res.login) { notify('login'); return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'login-required' } }
        if (res.statusCode === PRIVACY_CODE) return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'privacy-restricted' }
        if (res.ok) {
          if (!Array.isArray(res.json.followings) && !Array.isArray(res.json.following_list) && !Array.isArray(res.json.data)) {
            return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'following-list-missing' }
          }
          return { ...parseFollowingPayload(res.json), route: 'api' }
        }
        return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: res.cause || 'following-unavailable' }
      })
    } catch (error) {
      if (error instanceof PlatformError) {
        if (error.kind === 'login') return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'login-required' }
        if (error.kind === 'verify') return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'verify-required' }
        if (error.kind === 'restricted') return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'restricted' }
        if (error.kind === 'rate_limit') return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'rate-limit' }
        if (error.kind === 'timeout') return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'timeout' }
        return { users: [], hasMore: false, total: null, nextMaxTime: null, reason: error.details?.cause || 'following-unavailable' }
      }
      throw error
    }
  }

  /**
   * 关注流更新（B07 的「关注更新」）：当前账号关注的博主最近发了什么，返回候选数组。
   * @param {{ limit?: number, cursor?: number|string, onBlocked?: Function, signal?: AbortSignal }} [opts]
   */
  async function followingFeed(opts = {}) {
    const limit = clampInt(opts && opts.limit, 10, 1, 30)
    const cursorRaw = opts && opts.cursor !== undefined ? opts.cursor : 0
    const cursor = /^\d+$/.test(String(cursorRaw)) ? String(cursorRaw) : '0'
    return withDouyinPage(opts, async ({ page, notify }) => {
      await page.goto(`${DOUYIN_ORIGIN}/`, GOTO_OPTIONS)
      await guardPage(page, notify)
      const res = await apiGet(page, API.followingFeed, { count: limit, cursor })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok && (Array.isArray(res.json.aweme_list) || Array.isArray(res.json.data))) {
        return parseAwemeListPayload(res.json, { limit })
      }
      throw failureError(res.ok ? 'following-feed-missing' : res.cause, '抖音的关注更新现在读不到，可能还没登录或者页面改版了，请稍后再试。')
    })
  }

  /**
   * 视频评论（B18）：一级评论 + 热评（按点赞数降序取前 hotLimit 条）+ 楼中楼（对回复数>0 的前几楼串行补读）。
   * 返回 {site, awemeId, url, route, total, cursor, hasMore, hot, comments, fallbackReason?}。
   * 接口失败降级页面 DOM：只拿 data-e2e 文本节点，点赞/时间/楼中楼读不到保持 null/空并带 route:'dom'。
   * @param {{url?: string, id?: string, awemeId?: string}} ref
   * @param {{ limit?: number, cursor?: number, pages?: number, hotLimit?: number, includeReplies?: boolean, replyLimit?: number, maxReplyThreads?: number, onBlocked?: Function, signal?: AbortSignal }} [opts]
   */
  async function comments(ref, opts = {}) {
    let target = resolveVideoTarget(ref)
    const callOpts = { ...(ref && typeof ref === 'object' ? { onBlocked: ref.onBlocked, signal: ref.signal } : {}), ...opts }
    const limit = clampInt(opts && opts.limit, 20, 1, 50)
    const cursorNum = Number((opts && opts.cursor) ?? 0)
    const cursor = Number.isFinite(cursorNum) && cursorNum >= 0 ? Math.trunc(cursorNum) : 0
    const hotLimit = clampInt(opts && opts.hotLimit, 5, 0, 20)
    const includeReplies = !(opts && opts.includeReplies === false)
    const replyLimit = clampInt(opts && opts.replyLimit, 10, 1, 50)
    const maxReplyThreads = clampInt(opts && opts.maxReplyThreads, 3, 0, 10)
    const pages = clampInt(opts && opts.pages, 1, 1, 5)
    // 顺手读弹幕：同一个页面里多调几次接口，不多开页
    const danmakuMs = opts && opts.danmaku ? Math.max(0, Number(opts.danmaku.durationMs) || 0) : -1
    return withDouyinPage(callOpts, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      if (target.short) {
        const landed = safePageUrl(page)
        const parsed = landed ? parseDouyinUrl(landed) : { kind: 'unsupported' }
        if (parsed.kind !== 'video') {
          await guardPage(page, notify)
          throw new PlatformError('unavailable', '这条抖音短链打开后没找到视频，可能已经失效了。', { sent: false, details: { cause: 'short-link-unresolved' } })
        }
        target = { id: parsed.id, url: canonicalVideoUrl(parsed.id), short: false }
      }
      await guardPage(page, notify)
      const res = await apiGet(page, API.comments, { aweme_id: target.id, cursor, count: limit, item_type: 0 })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok && Array.isArray(res.json.comments)) {
        const data = parseCommentsPayload(res.json, { route: 'api' })
        // 翻页都在同一个已打开的页面里调接口，不重复跳转，少碰验证码
        for (let p = 1; p < pages && data.hasMore && data.cursor !== null; p++) {
          const more = await apiGet(page, API.comments, { aweme_id: target.id, cursor: data.cursor, count: limit, item_type: 0 })
          if (!more.ok || !Array.isArray(more.json.comments)) break
          const next = parseCommentsPayload(more.json, { route: 'api' })
          const seen = new Set(data.comments.map((c) => c.id))
          for (const c of next.comments) if (!seen.has(c.id)) data.comments.push(c)
          data.cursor = next.cursor
          data.hasMore = next.hasMore
        }
        if (includeReplies && maxReplyThreads > 0) {
          let threads = 0
          let stalled = false
          for (const c of data.comments) {
            if (threads >= maxReplyThreads) break
            if (!c.id) continue
            if (!((c.replyCount ?? 0) > 0) && !c.replyId) continue
            // 楼中楼接口一旦挂住，后面几楼大概率同样挂，每楼白等 15s；直接标原因跳过
            if (stalled) { c.repliesReason = 'fetch-timeout'; continue }
            threads++
            const rr = await apiGet(page, API.commentReplies, { item_id: target.id, comment_id: c.id, cursor: 0, count: replyLimit, item_type: 0 })
            if (rr.login) { c.repliesReason = 'login-required'; continue }
            if (rr.ok && Array.isArray(rr.json.comments)) {
              const parsed = parseRepliesPayload(rr.json, { route: 'api' })
              c.replies = parsed.replies.slice(0, replyLimit)
              c.repliesHasMore = parsed.hasMore
            } else {
              c.repliesReason = rr.ok ? 'replies-missing' : (rr.cause || 'api-failed')
              if (rr.cause === 'fetch-timeout') stalled = true
            }
          }
        }
        const hot = hotLimit > 0
          ? data.comments.filter((c) => c.likes !== null).slice().sort((a, b) => b.likes - a.likes).slice(0, hotLimit)
          : []
        const out = { site: 'douyin', awemeId: target.id, url: target.url, route: 'api', total: data.total, cursor: data.cursor, hasMore: data.hasMore, hot, comments: data.comments }
        if (danmakuMs >= 0) out.danmaku = await readDanmaku(page, target.id, danmakuMs)
        return out
      }
      const cause = res.ok ? 'comments-missing' : res.cause
      await guardPage(page, notify)
      const html = await readHtml(page)
      const domComments = parseCommentsHtml(html, { limit })
      if (domComments.length) {
        return { site: 'douyin', awemeId: target.id, url: target.url, route: 'dom', fallbackReason: cause || 'api-failed', total: null, cursor: null, hasMore: false, hot: [], comments: domComments }
      }
      throw failureError(cause, '抖音的评论这次没读到，可能还没加载好或者页面改版了，请稍后再试。')
    })
  }

  /**
   * 单独读某一楼的楼中楼（B18）：返回 {site, awemeId, commentId, route, total, cursor, hasMore, replies}。
   */
  async function replies(ref, commentId, opts = {}) {
    const target = resolveVideoTarget(ref)
    const cid = String(commentId ?? '').trim()
    if (!/^\d{5,30}$/.test(cid)) throw new FishError(ERROR_CODES.INVALID_INPUT, '评论编号不对哦。')
    const callOpts = { ...(ref && typeof ref === 'object' ? { onBlocked: ref.onBlocked, signal: ref.signal } : {}), ...opts }
    const limit = clampInt(opts && opts.limit, 10, 1, 50)
    const cursorNum = Number((opts && opts.cursor) ?? 0)
    const cursor = Number.isFinite(cursorNum) && cursorNum >= 0 ? Math.trunc(cursorNum) : 0
    return withDouyinPage(callOpts, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      await guardPage(page, notify)
      const res = await apiGet(page, API.commentReplies, { item_id: target.id, comment_id: cid, cursor, count: limit, item_type: 0 })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok && Array.isArray(res.json.comments)) {
        const data = parseRepliesPayload(res.json, { route: 'api' })
        return { site: 'douyin', awemeId: target.id, commentId: cid, url: target.url, route: 'api', total: data.total, cursor: data.cursor, hasMore: data.hasMore, replies: data.replies.slice(0, limit) }
      }
      throw failureError(res.ok ? 'replies-missing' : res.cause, '这条评论的楼中楼没读到，请稍后再试。')
    })
  }

  /**
   * 字幕（B15）：调研确认抖音网页端没有可读的字幕轨参考实现，如实返回 null（与 W5 约定一致）。
   * 不联网、不因配置关闭而抛错；只校验 ref 形状。
   */
  async function subtitle(ref) {
    resolveVideoTarget(ref)
    return null
  }

  /**
   * 视频直链（W7 音频转写的输入）：iesdouyin 分享页 _ROUTER_DATA → play_addr（playwm→play），
   * 拿不到再试详情接口 play_addr / 页面 <video> 非 blob 直链。
   * 成功：{url, headers:{Referer, 'User-Agent'}, container:'video', route}
   * 拿不到：{reason:'douyin-audio-unavailable', supported:false}（不抛）；
   * 配置关/被登录验证挡住/取消仍按约定抛错。
   */
  async function audio(ref) {
    const target = resolveVideoTarget(ref)
    const callOpts = ref && typeof ref === 'object' ? ref : {}
    return withDouyinPage(callOpts, async ({ page, notify }) => {
      // 1) 分享页（移动端直链页）
      let shareFailed = null
      try {
        await page.goto(`https://www.iesdouyin.com/share/video/${target.id}/`, GOTO_OPTIONS)
        await guardPage(page, notify)
        const html = await readHtml(page)
        const media = parseShareMedia(html)
        if (media) return { url: media, headers: { ...MEDIA_HEADERS }, container: 'video', route: 'share' }
        shareFailed = 'share-no-media'
      } catch (error) {
        if (isAbortError(error)) throw error
        if (error instanceof FishError && error.code === ERROR_CODES.NOT_CONFIGURED) throw error
        if (error instanceof PlatformError && isBlockingKind(error.kind)) throw error
        if (error instanceof PlatformError && error.kind === 'rate_limit') throw error
        shareFailed = error instanceof PlatformError ? (error.details?.cause || error.kind) : 'share-page-failed'
      }
      // 2) 详情接口
      await page.goto(target.url, GOTO_OPTIONS)
      await guardPage(page, notify)
      const res = await apiGet(page, API.detail, { aweme_id: target.id })
      if (res.login) { notify('login'); throw blockedError('login') }
      if (res.ok) {
        const detail = parseDetailPayload(res.json, { route: 'api' })
        if (detail && detail.id === target.id && detail.videoUrl) {
          const url = playableMediaUrl(detail.videoUrl)
          if (url) return { url, headers: { ...MEDIA_HEADERS }, container: 'video', route: 'api' }
        }
      }
      // 3) 页面 <video> 非 blob 直链
      try {
        const info = await page.evaluate(VIDEO_SRC_SCRIPT)
        const src = info && info.ok ? playableMediaUrl(info.src) : null
        if (src) return { url: src, headers: { ...MEDIA_HEADERS }, container: 'video', route: 'dom' }
      } catch (error) {
        if (isAbortError(error)) throw error
        if (error instanceof PlatformError && (isBlockingKind(error.kind) || error.kind === 'rate_limit')) throw error
      }
      return { reason: 'douyin-audio-unavailable', supported: false, cause: shareFailed || 'media-url-unavailable' }
    })
  }

  /**
   * 截帧（B12/B13 的抖音帧输入，供 W7 frames 调用）：
   * 页面提供 videoFrame() 且拿到 JPEG 才返回帧；没有能力/没拿到 → {shots:[], reason} 不抛（平台不支持）。
   * 配置关/登录/验证/取消/选择器超时按约定抛错（W7 侧 try/catch 视作无帧）。
   * @param {{url?: string, id?: string}} ref
   * @param {{ count?: number, seconds?: number[], onBlocked?: Function, signal?: AbortSignal }} [opts]
   * @returns {Promise<{shots: Array<{data: Buffer, second: number, mime: 'image/jpeg'}>, reason?: string}>}
   */
  async function captureFrames(ref, opts = {}) {
    const target = resolveVideoTarget(ref)
    const callOpts = { ...(ref && typeof ref === 'object' ? { onBlocked: ref.onBlocked, signal: ref.signal } : {}), ...opts }
    const count = clampInt(opts && opts.count, 2, 1, 6)
    let seconds = null
    if (Array.isArray(opts && opts.seconds)) {
      const arr = opts.seconds.map(Number).filter((n) => Number.isFinite(n) && n >= 0).map((n) => Math.min(n, 36000))
      if (arr.length) seconds = [...new Set(arr)].sort((a, b) => a - b).slice(0, 6)
    }
    return withDouyinPage(callOpts, async ({ page, notify }) => {
      await page.goto(target.url, GOTO_OPTIONS)
      await guardPage(page, notify)
      try { await page.waitForSelector(SEL.video, { timeout: 6000 }) } catch { /* 可能没有视频（图文/未加载） */ }
      await guardPage(page, notify)
      if (typeof page.videoFrame !== 'function') return { shots: [], reason: 'no-video-frame-capability' }
      let info = null
      try { info = await page.evaluate(FRAME_INFO_SCRIPT) } catch (error) {
        if (isAbortError(error)) throw error
        info = null
      }
      if (!info || !info.ok) return { shots: [], reason: (info && info.reason) || 'video-unavailable' }
      const duration = Number.isFinite(Number(info.duration)) && Number(info.duration) > 0 ? Number(info.duration) : null
      let targets
      if (seconds) targets = seconds
      // 只在前 80% 里均匀取：临近结尾播放器会弹「自动播放下一个」提示盖住画面（v14 实测），截图会被遮挡检查拒绝
      else if (duration !== null) targets = Array.from({ length: count }, (_, i) => Math.round((duration * 0.8 * (i + 0.5) / count) * 10) / 10)
      else targets = [0]
      const shots = []
      let lastReason = null
      for (const t of targets) {
        let seeked = null
        try { seeked = await page.evaluate(frameSeekScript(t)) } catch (error) {
          if (isAbortError(error)) throw error
          lastReason = 'seek-failed'
          continue
        }
        if (!seeked || !seeked.ok) { lastReason = (seeked && seeked.reason) || 'seek-failed'; continue }
        let frame = null
        try { frame = await page.videoFrame() } catch (error) {
          if (isAbortError(error)) throw error
          lastReason = 'video-frame-failed'
          continue
        }
        // videoFrame 返回空 = 视频被遮挡/太小/不可见，和「拿到了但不是 JPEG」分开报
        if (frame === undefined || frame === null || frame === '') { lastReason = 'video-frame-hidden'; continue }
        const data = decodeFrame(frame)
        if (!data) { lastReason = 'invalid-frame-data'; continue }
        const actual = Number(seeked.currentTime)
        const at = Number.isFinite(actual) ? actual : t
        shots.push({ data, second: Math.max(0, Math.round(at * 10) / 10), mime: 'image/jpeg' })
      }
      if (!shots.length) return { shots: [], reason: lastReason || 'video-frame-unavailable' }
      return { shots }
    })
  }

  return {
    resolveInput,
    search,
    videoDetail,
    userProfile,
    userVideos,
    followings,
    followingFeed,
    comments,
    replies,
    subtitle,
    // 与 W5 biliRead 同名别名（W7 约定）：没有字幕时返回 null。
    subtitles: subtitle,
    audio,
    captureFrames,
  }
}
