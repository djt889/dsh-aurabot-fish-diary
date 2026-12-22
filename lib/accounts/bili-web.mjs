/**
 * B 站 Web 接口传输层（归属：accounts，W1；A01/E08）。
 *
 * 唯一接触 B 站 cookie 的模块：只在调用瞬间从 SDK 账号目录的 <uid>.json 读 cookie 到内存，
 * 只放进 fetch 的 Cookie 头；不写日志、不返回、不进错误文案。
 *
 * 约定（与 W5/W11 协调后的最终签名）：
 *   biliRequest(path, query = {}, { signed = false, method = 'GET', form?, accountUid? })
 *     → Promise<{ code: number, message: string, data: any }>
 *   - query 永远是 URL 查询串；signed=true 时用 SDK 的 getWbiSignature 给 query 加 wts/w_rid；
 *   - method='POST' 且 form 为对象/URLSearchParams 时作 x-www-form-urlencoded body，
 *     自动补 csrf 与 csrf_token（均取 cookie 里的 bili_jct；form 已有的不覆盖）；
 *   - path 以 http(s):// 开头时按全地址（只允许 B 站 API 域名、必须 https），否则拼到 https://api.bilibili.com；
 *   - 永远带 Referer: https://www.bilibili.com/ 与正常桌面 UA；redirect:'error'；
 *   - 返回完整 envelope，code!==0 不抛；只有 HTTP/网络/解析失败才抛 PlatformError。
 *   - 写请求不重试；不伪造 buvid3。
 *
 * 账号目录默认值按 SDK 布局推导（见 defaultBiliAccountDir）；可用 deps.accountDir 注入（测试用临时目录）。
 * 不 import SDK TS，只用 node 内置模块。
 */
import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, resolve } from 'node:path'
import { ERROR_CODES, FishError, PlatformError } from '../core/errors.mjs'
import { createClock } from '../core/clock.mjs'
import { registerSecretValue } from '../notify/redact.mjs'

export const BILI_API_ORIGIN = 'https://api.bilibili.com'
export const BILI_REFERER = 'https://www.bilibili.com/'
export const BILI_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
export const BILI_TIMEOUT_MS = 15000

/** 允许的全地址 API 域名（与上游 native.ts/SDK 对齐）。 */
export const BILI_ALLOWED_HOSTS = Object.freeze([
  'api.bilibili.com',
  'api.vc.bilibili.com',
  'member.bilibili.com',
  'message.bilibili.com',
  'api.live.bilibili.com',
])

/** 上游 client.ts 的 WBI 重排表（64 项）。 */
export const BILI_MIX = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28, 14, 39, 12, 38, 41, 13,
  37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54, 21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
])

/**
 * 取 WBI 混合盐（与上游 client.ts sign() 第 82 行相同）：
 * wbiKeys 是 img_key + sub_key 的 64 字符源串，按 BILI_MIX 重排后仍是 64 字符。
 */
export function wbiMixin(wbiKeys) {
  const source = typeof wbiKeys === 'string' ? wbiKeys : ''
  if (!source) return ''
  return BILI_MIX.map((i) => source[i] || '').join('')
}

/**
 * WBI 签名纯函数（与上游 client.ts 的 sign(values) 同算法；供自检/向量测试，不用于主路径）。
 * @param {Record<string, any>} query
 * @param {string} wbiKeys img_key + sub_key 的 64 字符源串（由 SDK 的 getWbiSignature 在内部取用）
 * @param {number} [nowMs] 毫秒时间戳（必须来自 clock.now()）
 * @returns {{ wts: string, w_rid: string }}
 */
export function wbiSign(query, wbiKeys = '', nowMs = 0) {
  const wts = String(Math.floor(Number(nowMs) / 1000))
  const params = {}
  const src = query && typeof query === 'object' ? query : {}
  for (const key of Object.keys(src)) {
    const value = src[key]
    if (value === null || value === undefined) continue
    params[key] = String(value)
  }
  params.wts = wts
  const keys = Object.keys(params).sort()
  const enc = (v) => encodeURIComponent(String(v).replace(/[!'()*]/g, ''))
  const base = keys.map((k) => enc(k) + '=' + enc(params[k])).join('&')
  const mixin = wbiMixin(wbiKeys)
  const w_rid = createHash('md5').update(base + mixin, 'utf8').digest('hex')
  return { wts, w_rid }
}

/** 从 cookie 串取 bili_jct（CSRF）。 */
export function csrfFromCookie(cookie) {
  const m = /(?:^|;\s*)bili_jct=([^;]+)/.exec(String(cookie || ''))
  return m ? m[1].trim() : ''
}

/**
 * A 层兜底：把读进内存的 cookie 整串与各分段值登记为已知凭据（只进 redact 的内存集合，不落盘、不进日志）。
 * 短于 8 字的值由 registerSecretValue 自动拒收，避免短值误伤正文。
 */
function registerCookieSecrets(cookie) {
  if (typeof cookie !== 'string' || !cookie) return
  registerSecretValue(cookie)
  for (const part of cookie.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    registerSecretValue(part.slice(eq + 1).trim())
  }
}

/**
 * 按 SDK 布局推导 B 站账号目录（只算路径，不读文件）。
 * root = (AURABOT_DATA_DIR || <DSH_HOME||~/.dsh>/plugins-data/aurabot)，basename 非 v2 时追加 v2；
 * 有 <root>/config/.layout-v2 → <root>/data/plugins/@aurabot-plugin/bilibili/accounts，
 * 否则 → <root>/modules-data/bilibili/accounts。
 * @param {Record<string, string|undefined>} [env]
 */
export function defaultBiliAccountDir(env = process.env) {
  const e = env && typeof env === 'object' ? env : {}
  const home = e.DSH_HOME || join(homedir(), '.dsh')
  const raw = e.AURABOT_DATA_DIR || join(home, 'plugins-data', 'aurabot')
  const base = resolve(raw)
  const root = basename(base) === 'v2' ? base : join(base, 'v2')
  if (existsSync(join(root, 'config', '.layout-v2'))) {
    return join(root, 'data', 'plugins', '@aurabot-plugin', 'bilibili', 'accounts')
  }
  return join(root, 'modules-data', 'bilibili', 'accounts')
}

function formEntriesOf(form) {
  const out = []
  if (!form || typeof form !== 'object') return out
  if (typeof form.entries === 'function') {
    try {
      for (const pair of form.entries()) {
        const key = Array.isArray(pair) ? pair[0] : pair && pair[0]
        const value = Array.isArray(pair) ? pair[1] : pair && pair[1]
        if (value === undefined || value === null) continue
        out.push([String(key), String(value)])
      }
    } catch {}
    return out
  }
  for (const key of Object.keys(form)) {
    const value = form[key]
    if (value === undefined || value === null) continue
    out.push([String(key), String(value)])
  }
  return out
}

function encodeForm(entries) {
  return entries.map((pair) => encodeURIComponent(pair[0]) + '=' + encodeURIComponent(pair[1])).join('&')
}

function cleanQuery(query) {
  const out = {}
  if (!query || typeof query !== 'object') return out
  for (const key of Object.keys(query)) {
    const value = query[key]
    if (value === null || value === undefined) continue
    out[key] = String(value)
  }
  return out
}

/**
 * 创建 B 站 Web 请求器。
 * @param {any} [deps] { clock, fetch, accountDir|biliAccountDir, getProvider, getAccounts,
 *   getConfiguredUid, config, signer, signal, timeoutMs }
 */
export function createBiliWeb(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {}
  const clock = options.clock && typeof options.clock.now === 'function' ? options.clock : createClock()
  const timeoutMs = Number.isFinite(options.timeoutMs) && options.timeoutMs > 0 ? options.timeoutMs : BILI_TIMEOUT_MS
  const accountDirDep = options.accountDir !== undefined ? options.accountDir : options.biliAccountDir

  function resolveAccountDir() {
    if (typeof accountDirDep === 'function') {
      try {
        const value = accountDirDep()
        if (typeof value === 'string' && value.trim()) return value
      } catch {}
    } else if (typeof accountDirDep === 'string' && accountDirDep.trim()) {
      return accountDirDep
    }
    return defaultBiliAccountDir(process.env)
  }

  function readCookie(uid) {
    if (typeof options.readCookie === 'function') {
      const injected = options.readCookie(uid)
      registerCookieSecrets(injected)
      return injected
    }
    const dir = resolveAccountDir()
    const file = join(dir, String(uid) + '.json')
    let raw
    try {
      raw = readFileSync(file, 'utf8')
    } catch (error) {
      if (error && error.code === 'ENOENT') throw new PlatformError('auth', '需要先登录 B 站账号。')
      throw new PlatformError('auth', '读取 B 站登录凭据失败，请重新登录。')
    }
    let data
    try {
      data = JSON.parse(raw)
    } catch {
      throw new PlatformError('auth', 'B 站登录状态已损坏，请重新登录。')
    }
    const cookie = data && typeof data.cookie === 'string' ? data.cookie : ''
    if (!cookie || /[\r\n]/.test(cookie)) throw new PlatformError('auth', 'B 站登录状态已损坏，请重新登录。')
    registerCookieSecrets(cookie)
    return cookie
  }

  function providerOf() {
    if (typeof options.getProvider === 'function') {
      try { return options.getProvider() || null } catch { return null }
    }
    return options.provider || null
  }

  function accountsOf() {
    try {
      let list
      if (typeof options.getAccounts === 'function') list = options.getAccounts()
      else {
        const provider = providerOf()
        list = provider && typeof provider.accounts === 'function' ? provider.accounts() : []
      }
      return (Array.isArray(list) ? list : []).map((uid) => String(uid)).filter(Boolean)
    } catch {
      return []
    }
  }

  function configuredUid() {
    if (typeof options.getConfiguredUid === 'function') {
      try { return String(options.getConfiguredUid() || '').trim() } catch { return '' }
    }
    const cfg = options.config && typeof options.config === 'object' ? options.config : {}
    return String(cfg.accountUid || cfg.bili || '').trim()
  }

  async function signWbi(uid, plain) {
    let sig
    if (typeof options.signer === 'function') {
      try {
        sig = await options.signer(uid, { ...plain }, { clock, now: clock.now() })
      } catch {
        throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false })
      }
    } else {
      const provider = providerOf()
      let account = null
      try {
        account = provider && typeof provider.account === 'function' ? provider.account(uid) : null
      } catch {
        account = null
      }
      if (!account || typeof account.internal !== 'function') {
        throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false })
      }
      try {
        sig = await account.internal('getWbiSignature', { params: { ...plain } })
      } catch {
        throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false })
      }
    }
    if (!sig || typeof sig !== 'object' || sig.w_rid === undefined || sig.w_rid === null || sig.wts === undefined || sig.wts === null) {
      throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false })
    }
    const w_rid = String(sig.w_rid)
    const wts = String(sig.wts)
    if (!w_rid || !wts) throw new PlatformError('unavailable', 'B 站签名暂时不可用，请稍后再试', { sent: false })
    return { wts, w_rid }
  }

  /**
   * 见文件头约定。query 永远作 URL 查询串；返回完整 envelope；code!==0 不抛。
   * @param {string} path
   * @param {Record<string, any>} [query]
   * @param {{ signed?: boolean, method?: string, form?: any, accountUid?: string, signal?: any }} [requestOptions]
   */
  async function biliRequest(path, query = {}, requestOptions = {}) {
    const opts = requestOptions && typeof requestOptions === 'object' ? requestOptions : {}
    const rawPath = typeof path === 'string' ? path.trim() : ''
    if (!rawPath) throw new FishError(ERROR_CODES.INVALID_INPUT, 'B 站接口地址不能为空')
    const hasForm = opts.form !== undefined && opts.form !== null && typeof opts.form === 'object'
    const method = String(opts.method || (hasForm ? 'POST' : 'GET')).toUpperCase()
    if (method !== 'GET' && method !== 'POST') {
      throw new FishError(ERROR_CODES.INVALID_INPUT, 'B 站接口只支持 GET 或 POST')
    }

    let url
    if (/^https?:\/\//i.test(rawPath)) {
      try {
        url = new URL(rawPath)
      } catch {
        throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
      }
      if (
        url.protocol !== 'https:' ||
        !BILI_ALLOWED_HOSTS.includes(url.hostname) ||
        url.username ||
        url.password ||
        url.port
      ) {
        throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
      }
    } else {
      if (rawPath.startsWith('//')) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
      if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawPath)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
      try {
        url = new URL(rawPath.startsWith('/') ? rawPath : '/' + rawPath, BILI_API_ORIGIN)
      } catch {
        throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
      }
      if (url.origin !== BILI_API_ORIGIN) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站接口地址')
    }

    const explicitUid = opts.accountUid !== undefined && opts.accountUid !== null ? String(opts.accountUid).trim() : ''
    const wanted = explicitUid || configuredUid()
    const ids = accountsOf()
    let uid = ''
    if (wanted) {
      if (ids.length > 0 && !ids.includes(wanted)) {
        throw new PlatformError('auth', '所选 B 站账号已离线，请重新登录或重新选择。')
      }
      uid = wanted
    } else if (ids.length === 1) uid = ids[0]
    else if (ids.length === 0) throw new PlatformError('auth', '需要先登录 B 站账号。')
    else throw new PlatformError('auth', '请先选择一个 B 站账号。')
    if (!/^\d{1,32}$/.test(uid)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站账号 UID')

    const cookie = readCookie(uid)
    registerCookieSecrets(cookie)
    const plain = cleanQuery(query)
    for (const key of Object.keys(plain)) url.searchParams.set(key, plain[key])
    if (opts.signed === true) {
      const sig = await signWbi(uid, plain)
      url.searchParams.set('wts', sig.wts)
      url.searchParams.set('w_rid', sig.w_rid)
    }

    const headers = {
      Cookie: cookie,
      Referer: BILI_REFERER,
      'User-Agent': BILI_UA,
    }
    let body
    if (method === 'POST') {
      const entries = formEntriesOf(opts.form)
      let csrf = ''
      let csrfToken = ''
      for (const pair of entries) {
        if (pair[0] === 'csrf' && pair[1]) csrf = pair[1]
        if (pair[0] === 'csrf_token' && pair[1]) csrfToken = pair[1]
      }
      const token = csrfFromCookie(cookie)
      if (!token) throw new PlatformError('auth', 'B 站登录凭据缺少 CSRF，请重新登录。')
      if (!csrf) entries.push(['csrf', token])
      if (!csrfToken) entries.push(['csrf_token', token])
      body = encodeForm(entries)
      headers['Content-Type'] = 'application/x-www-form-urlencoded'
    }

    const fetchImpl = typeof options.fetch === 'function' ? options.fetch : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    if (!fetchImpl) throw new PlatformError('unavailable', '当前环境不支持网络请求，无法访问 B 站。')

    const signals = []
    for (const sig of [options.signal, opts.signal]) {
      if (sig && typeof sig.aborted === 'boolean') signals.push(sig)
    }
    try {
      if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function') signals.push(AbortSignal.timeout(timeoutMs))
    } catch {}
    let signal
    if (signals.length === 1) signal = signals[0]
    else if (signals.length > 1) {
      try { signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0] } catch { signal = signals[0] }
    }

    const init = { method, headers, redirect: 'error', ...(signal ? { signal } : {}), ...(method === 'POST' ? { body } : {}) }
    let res
    try {
      res = await fetchImpl(url.toString(), init)
    } catch (error) {
      const name = String((error && error.name) || '')
      const message = String((error && error.message) || '')
      if (name === 'AbortError' || name === 'TimeoutError' || /abort|timeout|timed out/i.test(name + ' ' + message)) {
        throw new PlatformError('timeout', 'B 站请求超时了，请稍后再试')
      }
      throw new PlatformError('unavailable', 'B 站请求没有成功，请稍后再试')
    }
    const status = res && Number.isFinite(Number(res.status)) ? Number(res.status) : 0
    if (status < 200 || status >= 300) {
      const kind = status === 412 || status === 429 ? 'rate_limit' : 'unavailable'
      throw new PlatformError(kind, 'B 站接口暂时不可用（HTTP ' + status + '）', { details: { httpStatus: status } })
    }
    let text = ''
    try {
      if (typeof res.text === 'function') text = await res.text()
      else if (typeof res.json === 'function') text = JSON.stringify(await res.json())
    } catch {
      throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
    }
    let json
    try {
      json = JSON.parse(String(text ?? ''))
    } catch {
      throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
    }
    if (!json || typeof json !== 'object' || json.code === undefined || json.code === null || !Number.isFinite(Number(json.code))) {
      throw new PlatformError('unavailable', 'B 站返回了无法识别的数据')
    }
    return {
      code: Number(json.code),
      message: typeof json.message === 'string' ? json.message : '',
      data: json.data === undefined ? null : json.data,
    }
  }

  return { biliRequest, readCookie, resolveAccountDir, signWbi }
}

/** 直接取一个绑定好的 biliRequest 函数（lead 整合 app.mjs 注入 W5/W11 用）。 */
export function createBiliRequest(deps = {}) {
  return createBiliWeb(deps).biliRequest
}
