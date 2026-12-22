/**
 * B 站公开 Web API 客户端与错误归一（W5）。
 * 移植自 vendor/bilibili-browse-64e30a7/src/public-client.ts（CC BY-NC-SA 4.0，上游「网上冲浪」1.4.0，
 * 提交 64e30a7）。改动：只做匿名公开 GET，不读取/不发送任何 cookie；WBI 密钥缓存基于注入 clock；
 * 所有失败归一为 PlatformError（kind 见 BILI_READ_KINDS）；可经 deps.biliRequest 钩子走带凭据请求；
 * 增加二进制下载与短链手动跟随。
 */
import { createHash } from 'node:crypto'
import { FishError, PlatformError } from '../../core/errors.mjs'

export const API_ORIGIN = 'https://api.bilibili.com'
export const DEFAULT_TIMEOUT_MS = 15000
export const MEDIA_MAX_BYTES = 48 * 1024 * 1024
export const BILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/** WBI 混淆表（上游 public-client.ts 原样）。 */
const MIX = [
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
]

/**
 * B 站业务码 → PlatformError 类型与中文短文案。只列只读场景会遇到的码。
 * -101/-102/-111 账号侧；-352/-412/-401 风控验证；-509/-799 限流；
 * -403/620xx/12002 不可见/受限；-404/12009 不存在；其余未知码归 unavailable。
 */
export function classifyBiliCode(code) {
  const n = Number(code)
  if (!Number.isFinite(n)) return null
  if (n === 0) return null
  if (n === -101) return { kind: 'auth', message: '需要先登录 B 站账号' }
  if (n === -102) return { kind: 'restricted', message: 'B 站账号状态异常，请稍后再试' }
  if (n === -111) return { kind: 'restricted', message: 'B 站请求校验失败，请稍后再试' }
  if (n === -352 || n === -412 || n === -401) return { kind: 'verify', message: '触发了 B 站风控验证，请稍后再试' }
  if (n === -509 || n === -799 || n === -796) return { kind: 'rate_limit', message: 'B 站请求过于频繁，请稍后再试' }
  if (n === -403) return { kind: 'restricted', message: '没有权限访问这个 B 站内容' }
  if (n === -404 || n === 12009) return { kind: 'unavailable', message: 'B 站内容不存在或已下线' }
  if (n === 62002) return { kind: 'restricted', message: '这个视频当前不可见' }
  if (n === 62004) return { kind: 'restricted', message: '这个视频正在审核中，暂时无法查看' }
  if (n === 62006) return { kind: 'restricted', message: '这个视频已被退回，暂时无法查看' }
  if (n === 62012) return { kind: 'restricted', message: '这个视频仅 UP 主自己可见' }
  if (n === 12002 || n === 12061) return { kind: 'restricted', message: '这个视频的评论区已关闭' }
  if (n === -400) return { kind: 'unavailable', message: 'B 站请求参数有误' }
  if (n === -500 || n === -504 || n === -502 || n === -503) return { kind: 'unavailable', message: 'B 站服务暂时不可用，请稍后再试' }
  return { kind: 'unavailable', message: 'B 站请求没有成功，请稍后再试' }
}

export function platformErrorFromCode(code, extra = {}) {
  const hit = classifyBiliCode(code) || { kind: 'unavailable', message: 'B 站请求没有成功，请稍后再试' }
  return new PlatformError(hit.kind, hit.message, { details: { platformCode: Number(code), ...(extra.details || {}) } })
}

export function platformErrorFromStatus(status, extra = {}) {
  const n = Number(status)
  if (n === 412) return new PlatformError('verify', '触发了 B 站风控验证，请稍后再试', { details: { httpStatus: n, ...(extra.details || {}) } })
  if (n === 429) return new PlatformError('rate_limit', 'B 站请求过于频繁，请稍后再试', { details: { httpStatus: n, ...(extra.details || {}) } })
  if (n === 401 || n === 403) return new PlatformError('restricted', '没有权限访问这个 B 站内容', { details: { httpStatus: n, ...(extra.details || {}) } })
  if (n === 404 || n === 410) return new PlatformError('unavailable', 'B 站内容不存在或已下线', { details: { httpStatus: n, ...(extra.details || {}) } })
  if (n >= 300 && n < 400) return new PlatformError('unavailable', 'B 站返回了意外的跳转', { details: { httpStatus: n, ...(extra.details || {}) } })
  return new PlatformError('unavailable', 'B 站服务暂时不可用，请稍后再试', { details: { httpStatus: n, ...(extra.details || {}) } })
}

/** 把任意抛出值收敛成 PlatformError 或原样返回 FishError（INVALID_INPUT 等不吞）。 */
export function normalizeThrown(error) {
  if (error instanceof PlatformError) return error
  if (error instanceof FishError) return error
  const name = error && typeof error === 'object' ? String(error.name || '') : ''
  const code = error && typeof error === 'object' ? error.code : undefined
  if (name === 'AbortError' || name === 'TimeoutError' || code === 'ABORT_ERR' || code === 'ETIMEDOUT' || code === 'UND_ERR_HEADERS_TIMEOUT') {
    return new PlatformError('timeout', 'B 站响应超时，请稍后再试')
  }
  if (typeof code === 'number') return platformErrorFromCode(code)
  const status = error && typeof error === 'object' ? (error.status ?? error.statusCode) : undefined
  if (typeof status === 'number' && status >= 400) return platformErrorFromStatus(status)
  return new PlatformError('unavailable', 'B 站暂时无法连接，请稍后再试')
}

export function wbiSign(params, key, nowSeconds) {
  const values = {}
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null) continue
    values[k] = v
  }
  values.wts = Math.floor(nowSeconds)
  const encoded = Object.keys(values)
    .sort()
    .map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(String(values[k]).replace(/[!'()*]/g, '')))
    .join('&')
  const wRid = createHash('md5').update(encoded + key).digest('hex')
  return encoded + '&w_rid=' + wRid
}

/** 从 nav 的 wbi_img 派生 32 位 mixin key；不合法返回 ''。 */
export function wbiKeyFromNavi(info) {
  const img = info && typeof info === 'object' ? info.wbi_img : null
  if (!img || typeof img.img_url !== 'string' || typeof img.sub_url !== 'string') return ''
  const name = (raw) => {
    try {
      const seg = new URL(raw).pathname.split('/').pop() || ''
      return seg.split('.')[0] || ''
    } catch {
      return ''
    }
  }
  const source = name(img.img_url) + name(img.sub_url)
  if (source.length < 64) return ''
  const mixed = MIX.map((i) => source[i] ?? '').join('')
  return mixed.length >= 32 ? mixed.slice(0, 32) : ''
}

function headerOf(res, name) {
  const headers = res && typeof res === 'object' ? res.headers : null
  if (!headers) return ''
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name)
      if (v !== null && v !== undefined) return String(v)
    } catch {
      // fall through to plain object lookup
    }
  }
  if (typeof headers === 'object') {
    const lower = name.toLowerCase()
    for (const key of Object.keys(headers)) {
      if (key.toLowerCase() === lower) return String(headers[key])
    }
  }
  return ''
}

async function readJsonBody(res) {
  try {
    if (res && typeof res.json === 'function') return await res.json()
    if (res && typeof res.text === 'function') return JSON.parse(await res.text())
  } catch {
    throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
  }
  if (res && typeof res === 'object') return res
  throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
}

/** 读取响应体并限制大小（防止超大媒体/响应撑爆内存）。 */
async function readBodyLimited(res, maxBytes) {
  const declared = Number(headerOf(res, 'content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    throw new PlatformError('unavailable', '内容过大，已停止读取')
  }
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? maxBytes : MEDIA_MAX_BYTES
  try {
    if (res && res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader()
      const chunks = []
      let total = 0
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        const chunk = Buffer.from(value)
        total += chunk.length
        if (total > limit) {
          try { await reader.cancel() } catch { /* ignore */ }
          throw new PlatformError('unavailable', '内容过大，已停止读取')
        }
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }
    if (res && typeof res.arrayBuffer === 'function') {
      const ab = await res.arrayBuffer()
      const buf = Buffer.from(ab)
      if (buf.length > limit) throw new PlatformError('unavailable', '内容过大，已停止读取')
      return buf
    }
    if (res && typeof res[Symbol.asyncIterator] === 'function') {
      const chunks = []
      let total = 0
      for await (const value of res) {
        const chunk = Buffer.from(value)
        total += chunk.length
        if (total > limit) throw new PlatformError('unavailable', '内容过大，已停止读取')
        chunks.push(chunk)
      }
      return Buffer.concat(chunks)
    }
  } catch (error) {
    throw normalizeThrown(error)
  }
  throw new PlatformError('unavailable', 'B 站返回了空内容')
}

export class BiliHttp {
  /**
   * @param {{ fetch?: Function, clock?: any, biliRequest?: Function, timeoutMs?: number }} [deps]
   */
  constructor(deps = {}) {
    this.fetcher = typeof deps.fetch === 'function' ? deps.fetch : (...args) => globalThis.fetch(...args)
    this.clock = deps.clock && typeof deps.clock.now === 'function' ? deps.clock : null
    this.biliRequest = typeof deps.biliRequest === 'function' ? deps.biliRequest : null
    this.timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : DEFAULT_TIMEOUT_MS
    this.key = null
  }

  now() {
    return this.clock ? this.clock.now() : Date.now()
  }

  /** 底层 fetch，带超时；所有异常归一 PlatformError（FishError 透传）。 */
  async rawFetch(url, init = {}, timeoutMs = this.timeoutMs) {
    const controller = new AbortController()
    const budget = Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : this.timeoutMs
    const timer = setTimeout(() => { try { controller.abort() } catch { /* ignore */ } }, budget)
    if (typeof timer.unref === 'function') timer.unref()
    try {
      return await this.fetcher(url, { ...init, signal: controller.signal })
    } catch (error) {
      throw normalizeThrown(error)
    } finally {
      clearTimeout(timer)
    }
  }

  /** 匿名公开 GET，返回原始 envelope {code,message,data}。 */
  async envelope(path, params = {}, opts = {}) {
    const url = new URL(path, API_ORIGIN)
    if (url.origin !== API_ORIGIN) throw new PlatformError('unavailable', 'B 站接口地址无效')
    const signed = opts.signed === true
    let query
    if (signed) {
      await this.ensureKey()
      query = wbiSign(params, this.key.value, Math.floor(this.now() / 1000))
    } else {
      const usp = new URLSearchParams()
      for (const [k, v] of Object.entries(params || {})) {
        if (v === undefined || v === null) continue
        usp.append(k, String(v))
      }
      query = usp.toString()
    }
    url.search = query
    const res = await this.rawFetch(url.href, {
      method: 'GET',
      headers: { referer: 'https://www.bilibili.com/', 'user-agent': BILI_UA, accept: 'application/json' },
      redirect: 'error',
    }, opts.timeoutMs)
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 200
    if (status !== 200 || res?.ok === false) {
      if (status === 200) throw new PlatformError('unavailable', 'B 站服务暂时不可用，请稍后再试')
      throw platformErrorFromStatus(status)
    }
    const body = await readJsonBody(res)
    if (!body || typeof body !== 'object' || typeof body.code !== 'number') {
      throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
    }
    return body
  }

  /** 匿名公开 GET，解包 data；非 0 业务码抛对应 PlatformError。 */
  async get(path, params = {}, opts = {}) {
    const body = await this.envelope(path, params, opts)
    if (body.code !== 0) throw platformErrorFromCode(body.code)
    return body.data
  }

  /**
   * 带凭据请求（deps.biliRequest 钩子，由 W1/整合层注入 cookie/WBI/csrf）。
   * 钩子签名：(path, params, {signed, method?, form?}) → envelope {code,message?,data}。
   * 未注入钩子时抛 PlatformError('auth')。
   */
  async authorized(path, params = {}, opts = {}) {
    if (!this.biliRequest) throw new PlatformError('auth', '需要先登录 B 站账号')
    let result
    try {
      result = await this.biliRequest(path, params, {
        signed: opts.signed === true,
        method: opts.method || 'GET',
        ...(opts.form !== undefined ? { form: opts.form } : {}),
      })
    } catch (error) {
      throw normalizeThrown(error)
    }
    if (result && typeof result === 'object' && typeof result.code === 'number') {
      if (result.code !== 0) throw platformErrorFromCode(result.code)
      return { envelope: result, data: result.data }
    }
    if (result && typeof result === 'object' && typeof result.json === 'function') {
      const body = await readJsonBody(result)
      if (!body || typeof body.code !== 'number') throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
      if (body.code !== 0) throw platformErrorFromCode(body.code)
      return { envelope: body, data: body.data }
    }
    return { envelope: { code: 0, data: result }, data: result }
  }

  async ensureKey() {
    if (this.key && this.key.expires > this.now()) return this.key
    let body
    try {
      body = await this.envelope('/x/web-interface/nav', {})
    } catch (error) {
      const pe = normalizeThrown(error)
      if (pe instanceof PlatformError) {
        throw new PlatformError(pe.kind, pe.message === 'B 站返回了无法识别的数据' ? 'B 站签名服务暂时不可用，请稍后再试' : pe.message)
      }
      throw pe
    }
    // 未登录时 nav 返回 code -101，但 data 里同样带 wbi_img，可用来签名公开接口。
    if (body.code !== 0 && body.code !== -101) throw platformErrorFromCode(body.code)
    const value = wbiKeyFromNavi(body.data)
    if (!value) throw new PlatformError('unavailable', 'B 站签名服务暂时不可用，请稍后再试')
    this.key = { value, expires: this.now() + 6 * 3600 * 1000 }
    return this.key
  }

  /** 手动跟随跳转（短链用）：只调用注入的 fetch，不自动跟到站外。 */
  async shortFetch(url) {
    const res = await this.rawFetch(url, {
      method: 'GET',
      headers: { referer: 'https://www.bilibili.com/', 'user-agent': BILI_UA, accept: '*/*' },
      redirect: 'manual',
    })
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0
    return { status, location: headerOf(res, 'location') }
  }

  /** 拉取字幕 JSON（只允许 B 站白名单域）；返回解析后的对象。 */
  async getJsonUrl(rawUrl, opts = {}) {
    const url = new URL(rawUrl)
    if (url.origin !== API_ORIGIN) throw new PlatformError('unavailable', 'B 站字幕地址无效')
    const body = await this.envelope(url.pathname, Object.fromEntries(url.searchParams.entries()), opts)
    if (body.code !== 0) throw platformErrorFromCode(body.code)
    return body.data
  }

  /** 拉取媒体/字幕 CDN 地址（校验白名单、跟随至多 3 次白名单跳转、限制大小）。 */
  async fetchBinary(rawUrl, opts = {}) {
    const { mediaUrl } = await import('./parse.mjs')
    const maxBytes = Number.isFinite(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MEDIA_MAX_BYTES
    let current = mediaUrl(rawUrl, { allowAkamai: opts.allowAkamai === true })
    if (!current) throw new PlatformError('restricted', '媒体地址不在 B 站白名单内，已拒绝读取')
    for (let hop = 0; hop <= 3; hop++) {
      const res = await this.rawFetch(current, {
        method: 'GET',
        headers: {
          referer: 'https://www.bilibili.com/',
          'user-agent': BILI_UA,
          accept: '*/*',
          ...(opts.headers && typeof opts.headers === 'object' ? opts.headers : {}),
        },
        redirect: 'manual',
      }, opts.timeoutMs)
      const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 200
      if (status >= 300 && status < 400) {
        const location = headerOf(res, 'location')
        if (!location || hop === 3) throw new PlatformError('unavailable', '媒体地址跳转异常，已停止读取')
        const next = mediaUrl(new URL(location, current).href, { allowAkamai: opts.allowAkamai === true })
        if (!next) throw new PlatformError('restricted', '媒体跳转到了非 B 站地址，已拒绝读取')
        current = next
        continue
      }
      if (status !== 200 && status !== 206) throw platformErrorFromStatus(status)
      const buffer = await readBodyLimited(res, maxBytes)
      if (!buffer.length) throw new PlatformError('unavailable', 'B 站返回了空内容')
      return { buffer, contentType: headerOf(res, 'content-type'), url: current }
    }
    throw new PlatformError('unavailable', '媒体地址跳转异常，已停止读取')
  }
}

export { headerOf, readJsonBody }
