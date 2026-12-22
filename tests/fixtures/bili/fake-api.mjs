/**
 * W5 离线假 fetch：按 hostname+pathname 路由到 tests/fixtures/bili 下的固定 JSON / 假二进制，
 * 记录每个请求（url/params/headers/redirect）供测试断言。未登记的地址一律抛错，保证不联网。
 * 用法：
 *   const fake = createFakeBiliFetch({ '/x/web-interface/popular': () => fixture('popular-empty.json') })
 *   createBiliRead({ fetch: fake.fetch, clock: fake.clock })
 * override 返回值可为：JSON 对象 / Error（抛出）/ { __status, __location?, __body? } / { __binary: Buffer } /
 *   { __text: '...' } / { __hang: true }（等 signal abort）/ undefined（回退默认路由）。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export function fixture(name) {
  return JSON.parse(readFileSync(join(HERE, name), 'utf8'))
}

/** 假 JPEG：以 ff d8 ff 开头，供截帧/雪碧图校验。 */
export function jpegBytes(tag = 'jpg') {
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]),
    Buffer.from(String(tag)),
  ])
}

export function mp4Bytes(tag = 'mp4') {
  return Buffer.from('fake-mp4-' + tag)
}

const VIDEO_16 = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/16/video-30080-1-16.m4s'
const VIDEO_32 = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/32/video-30080-1-32.m4s'
const VIDEO_BACKUP = 'https://upos-sz-mirrorali.bilivideo.com/16/video.m4s'
const AUDIO_30216 = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/audio-30216.m4s'
const AUDIO_30232 = 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/audio-30232.m4s'
const SHEET_0 = 'https://i0.hdslb.com/bfs/videoshot/sheet-0.jpg'
const SHEET_1 = 'https://i0.hdslb.com/bfs/videoshot/sheet-1.jpg'
const SUB_HUMAN = 'https://aisubtitle.hdslb.com/bfs/subtitle/human-zh.json'
const SUB_AI = 'https://aisubtitle.hdslb.com/bfs/ai_subtitle/prod/ai-zh.json'

/** 默认 API 路由：返回 fixture 文件名（字符串）或函数 (url, init) => 对象。 */
function defaultApiRoute(pathname) {
  switch (pathname) {
    case '/x/web-interface/nav':
      return () => fixture('nav.json')
    case '/x/web-interface/popular':
      return () => fixture('popular.json')
    case '/x/web-interface/wbi/search/type':
      return () => fixture('search.json')
    case '/x/web-interface/view':
      return (url) => {
        const bvid = url.searchParams.get('bvid') || ''
        const aid = url.searchParams.get('aid') || ''
        if (bvid === 'BV1xx411c7mD') return fixture('view-multi.json')
        if (bvid === 'BV1Ab411c7mE') return fixture('view-single.json')
        if (aid === '170001') return fixture('view-av.json')
        return { code: -404, message: '啥都木有' }
      }
    case '/x/web-interface/card':
      return () => fixture('user-card.json')
    case '/x/space/wbi/arc/search':
      return () => fixture('space-videos.json')
    case '/x/player/wbi/v2':
      return () => fixture('player-subtitles.json')
    case '/x/player/wbi/playurl':
      return () => fixture('playurl.json')
    case '/x/player/videoshot':
      return () => fixture('videoshot.json')
    case '/x/v2/reply':
      return (url) => {
        const pn = url.searchParams.get('pn') || '1'
        if (pn === '2') return fixture('comments-page2.json')
        if (pn === '3') return fixture('comments-page3.json')
        if (pn === '9') return fixture('comments-page-beyond.json')
        return fixture('comments-page1.json')
      }
    case '/x/v2/reply/reply':
      return (url) => {
        const root = url.searchParams.get('root') || ''
        const pn = url.searchParams.get('pn') || '1'
        if (root === '9001') return fixture('thread-empty.json')
        if (root === '9101') return pn === '2' ? fixture('thread-page2.json') : fixture('thread-page1.json')
        if (root === '9500') return fixture('thread-deleted.json')
        return { code: -404, message: '啥都木有' }
      }
    case '/x/msgfeed/at':
      return () => fixture('msgfeed-at.json')
    case '/x/msgfeed/reply':
      return () => fixture('msgfeed-reply.json')
    case '/x/msgfeed/unread':
      return () => fixture('unread.json')
    default:
      return null
  }
}

function defaultCdnRoute(key) {
  switch (key) {
    case SUB_HUMAN: return () => fixture('subtitle-human.json')
    case SUB_AI: return () => fixture('subtitle-ai.json')
    case VIDEO_16: return () => ({ __binary: mp4Bytes('video-16') })
    case VIDEO_32: return () => ({ __binary: mp4Bytes('video-32') })
    case VIDEO_BACKUP: return () => ({ __binary: mp4Bytes('video-backup') })
    case AUDIO_30216: return () => ({ __binary: mp4Bytes('audio-30216') })
    case AUDIO_30232: return () => ({ __binary: mp4Bytes('audio-30232') })
    case SHEET_0: return () => ({ __binary: jpegBytes('sheet-0') })
    case SHEET_1: return () => ({ __binary: jpegBytes('sheet-1') })
    default: return null
  }
}

function normalizeHeaders(headers) {
  const out = {}
  if (!headers) return out
  if (typeof headers.forEach === 'function') {
    headers.forEach((value, key) => { out[String(key).toLowerCase()] = String(value) })
  } else if (typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) out[String(key).toLowerCase()] = String(value)
  }
  return out
}

function toResponse(result) {
  if (result && typeof result === 'object' && result.__hang) {
    return null
  }
  if (result && typeof result === 'object' && result.__binary) {
    return new Response(new Uint8Array(result.__binary), {
      status: result.__status || 200,
      headers: { 'content-type': result.__type || 'application/octet-stream', ...(result.__headers || {}) },
    })
  }
  if (result && typeof result === 'object' && (result.__status || result.__location !== undefined || result.__text !== undefined)) {
    let status = result.__status || 200
    let location = result.__location
    if (status >= 300 && status < 400 && location && !result.__locationRelative && /^https?:\/\//.test(location)) {
      // 吸顶到绝对地址，fetch 语义一致
    }
    const headers = { ...(result.__headers || {}) }
    if (location !== undefined) headers.location = location
    const body = result.__text !== undefined ? result.__text : result.__body !== undefined ? String(result.__body) : null
    return new Response(body, { status, headers })
  }
  return new Response(JSON.stringify(result), { status: 200, headers: { 'content-type': 'application/json' } })
}

/**
 * @param {Record<string, any>} [overrides] 键为 api.bilibili.com 的 pathname，或 CDN 的 origin+pathname
 */
export function createFakeBiliFetch(overrides = {}) {
  const requests = []
  let now = 1700000000000
  const clock = { now: () => now, advance(ms) { now += ms }, set(value) { now = value } }

  async function fetch(input, init = {}) {
    const raw = typeof input === 'string' ? input : input && typeof input.url === 'string' ? input.url : String(input)
    let url
    try {
      url = new URL(raw)
    } catch {
      throw new Error('假 fetch 收到非法 URL: ' + raw)
    }
    const isApi = url.hostname === 'api.bilibili.com'
    const key = isApi ? url.pathname : url.origin + url.pathname
    const record = {
      url: raw,
      origin: url.origin,
      pathname: url.pathname,
      params: Object.fromEntries(url.searchParams.entries()),
      method: String(init.method || 'GET').toUpperCase(),
      headers: normalizeHeaders(init.headers),
      redirect: init.redirect,
      signal: Boolean(init.signal),
    }
    requests.push(record)

    const hasOverride = Object.prototype.hasOwnProperty.call(overrides, key) || Object.prototype.hasOwnProperty.call(overrides, url.pathname)
    let handler = hasOverride
      ? Object.prototype.hasOwnProperty.call(overrides, key) ? overrides[key] : overrides[url.pathname]
      : isApi ? defaultApiRoute(url.pathname) : defaultCdnRoute(key)
    let result
    if (typeof handler === 'function') result = await handler(url, init, record)
    else result = handler
    if (result === undefined) {
      const fallback = isApi ? defaultApiRoute(url.pathname) : defaultCdnRoute(key)
      result = typeof fallback === 'function' ? await fallback(url, init, record) : fallback
    }
    if (result === null || result === undefined) throw new Error('假 fetch 未登记的地址（测试禁止联网）: ' + raw)
    if (result instanceof Error) throw result
    if (result && typeof result === 'object' && result.__throw) throw result.__throw
    if (result && typeof result === 'object' && result.__hang) {
      return await new Promise((resolve, reject) => {
        const signal = init.signal
        const abort = () => {
          const error = new Error('The operation was aborted')
          error.name = 'AbortError'
          reject(error)
        }
        if (signal && signal.aborted) abort()
        else if (signal && typeof signal.addEventListener === 'function') signal.addEventListener('abort', abort, { once: true })
      })
    }
    return toResponse(result)
  }

  return { fetch, requests, clock }
}

/** 便捷：从请求记录里找某 pathname 的调用列表。 */
export function callsTo(fake, pathname) {
  return fake.requests.filter((r) => r.pathname === pathname)
}
