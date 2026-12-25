/**
 * 抖音受管浏览器会话（归属：accounts，W1；A02/E08）。
 *
 * 移植自 vendor/bilibili-browse-64e30a7/src/sessions.ts（CC BY-NC-SA 4.0，
 * commit 64e30a7f01c837be8959f5a122e0c0543796ec05，作者 shangxueink）。
 * 改动：
 *   - 去掉 TS 类型；时间一律走注入 clock（clock.now()），不直接用系统时间；
 *   - 错误统一为 FishError/PlatformError（登录/验证/受限为 PlatformError(kind=state)，code=BLOCKED）；
 *   - 资料目录改用 W15 统一规则 profileDirFor(site)：join(config.profileRoot || join(dataDir,'browser'), 站点中文名)，
 *     不再使用 SDK backend.profileRoot；
 *   - 只启用「抖音」一个受管浏览器站（上游的 小红书/小黑盒/红果短剧 元数据保留，调用直接报 unsupported）；
 *   - 增加 PlatformPage 助手（click/insertText/type/evaluate(await Promise)/waitForResponse）与 capabilities，
 *     不支持的助手不挂载且 capabilities 对应项为 false；
 *   - 增加 deps.onState(site, state, prevState) 回调、deps.delay/deps.desktopAvailable 等可注入点，便于离线测试；
 *   - 退出（ctx.on('dispose')）与 dispose() 幂等清理；launch 的可见窗口参数为 headless:false（不碰日常浏览器）。
 * 不读 cookie、不落盘凭据；页面态识别见 sites.mjs。
 */
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { ERROR_CODES, FishError, PlatformError } from '../core/errors.mjs'
import { createClock } from '../core/clock.mjs'
import { sites, platforms, assertSite, isSite, checkOrigin, inspect, prepareLogin } from './sites.mjs'

/** 浏览器站点中文名（与 sites.mjs 一致）。 */
export const BROWSER_SITE_NAMES = platforms

/** 当前开放的受管浏览器站点；其余已知站保留元数据但调用报 unsupported。 */
export const ENABLED_BROWSER_SITES = Object.freeze(['抖音'])

/**
 * v1.1：受管窗口放到屏幕外（主人在鱼游记面板里扫码，不再在桌面弹窗）。
 * 关闭遮挡节流，否则屏幕外窗口会被 Chrome 当成「被挡住」而停止渲染，二维码出不来。
 * 需要人工验证时可用 showWindow() 把窗口挪回屏幕。
 */
export const OFFSCREEN_ARGS = Object.freeze([
  '--mute-audio',
  '--window-position=-32000,-32000',
  '--window-size=1200,860',
  '--disable-backgrounding-occluded-windows',
  '--disable-renderer-backgrounding',
  '--disable-features=CalculateNativeWinOcclusion',
  // 不让页面读到 navigator.webdriver=true（配合 launch 的 ignoreDefaultArgs 去掉 --enable-automation）；只是不自报机器人，验证码照旧交给主人
  '--disable-blink-features=AutomationControlled',
])

/** 阻塞态文案（来自上游 sessions.ts reasons）。 */
export const reasons = Object.freeze({
  login: '请在宿主机浏览器登录',
  verify: '需要在浏览器完成人工验证',
  restricted: '当前网络访问受限，暂不重试',
})

export const DEFAULT_POLL_MS = 1500
export const DEFAULT_LOGIN_WAIT_MS = 10 * 60 * 1000
export const DEFAULT_NAVIGATE_MS = 1600
export const DEFAULT_STABLE_MS = 1000
/** 看到验证态先等这么久再看一眼：页面跳转中验证框会一闪而过（2026-12-23/24 两次误报，十来秒后自己好了）。 */
export const DEFAULT_VERIFY_RECHECK_MS = 12000
/** 每小时最多跳页次数：超过就该停掉主动跳页（谁停由调用方决定，这里只计数）。 */
export const DEFAULT_NAV_LIMIT_PER_HOUR = 20

const NEVER_ABORT = new AbortController().signal

/** 新开一个独立的 CDP 会话（不跟 withPage 里用完就 detach 的那个共用）。 */
async function openCdp(page) {
  if (typeof page.createCDPSession === 'function') return await page.createCDPSession()
  const target = typeof page.target === 'function' ? page.target() : null
  if (target && typeof target.createCDPSession === 'function') return await target.createCDPSession()
  return null
}

/** 登录/验证/受限：既带 PlatformError(kind=state) 语义，也带 site/state 字段。 */
export class AccountRequired extends PlatformError {
  constructor(site, state) {
    super(state, site + '：' + (reasons[state] || '需要人工处理'))
    this.site = site
    this.state = state
    this.details = { site, state }
  }
}

/** 宿主机是否有可用图形桌面（Linux 无 DISPLAY/WAYLAND_DISPLAY 视为没有）。 */
export function desktopAvailable(env = process.env, platform = process.platform) {
  return platform !== 'linux' || !!(env && (env.DISPLAY || env.WAYLAND_DISPLAY))
}

function pickString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : ''
}

/**
 * 受管浏览器资料根目录。
 * 优先 deps.profileRoot（测试/迁移注入）→ config.profileRoot → join(dataDir, 'browser')。
 * dataDir 可为字符串、函数或 ctx.dataDir()；都没有时返回 ''。
 * @param {{ profileRoot?: string, config?: any, dataDir?: string|Function, ctx?: any }} [deps]
 */
export function profileRootOf(deps = {}) {
  const d = deps && typeof deps === 'object' ? deps : {}
  let root = pickString(d.profileRoot)
  if (root) return root
  const cfg = d.config && typeof d.config === 'object' ? d.config : null
  const live = d.ctx && d.ctx.config && typeof d.ctx.config === 'object' ? d.ctx.config : null
  root = pickString(cfg && cfg.profileRoot) || pickString(live && live.profileRoot)
  if (root) return root
  let base = ''
  if (typeof d.dataDir === 'string') base = pickString(d.dataDir)
  else if (typeof d.dataDir === 'function') {
    try { base = pickString(d.dataDir()) } catch { base = '' }
  }
  if (!base && d.ctx && typeof d.ctx.dataDir === 'function') {
    try { base = pickString(d.ctx.dataDir()) } catch { base = '' }
  }
  return base ? join(base, 'browser') : ''
}

/**
 * 站点资料目录（W15 迁移与面板共用）：join(profileRoot, 站点中文名)。
 * 未知站点抛 INVALID_INPUT；没有资料根目录抛 NOT_CONFIGURED。
 * @param {string} site 中文站点名（如 '抖音'）
 * @param {any} [deps] 同 profileRootOf
 */
export function profileDirFor(site, deps = {}) {
  assertSite(site)
  const root = profileRootOf(deps)
  if (!root) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '浏览器资料目录尚未配置')
  return join(root, site)
}

function abortError() {
  const error = new Error('操作已取消')
  error.name = 'AbortError'
  error.code = 'ABORT_ERR'
  return error
}

/** 可被 AbortSignal 取消的等待（仅用全局 setTimeout，不挂常驻定时器）。 */
function defaultDelay(ms, signal) {
  const wait = Number.isFinite(ms) && ms > 0 ? ms : 0
  return new Promise((resolve, reject) => {
    if (signal && signal.aborted) {
      reject(abortError())
      return
    }
    let settled = false
    const finish = (fn, value) => {
      if (settled) return
      settled = true
      if (signal && typeof signal.removeEventListener === 'function') {
        try { signal.removeEventListener('abort', onAbort) } catch {}
      }
      fn(value)
    }
    const onAbort = () => {
      try { clearTimeout(timer) } catch {}
      finish(reject, signal && signal.reason ? signal.reason : abortError())
    }
    const timer = setTimeout(() => finish(resolve), wait)
    if (signal && typeof signal.addEventListener === 'function') {
      try { signal.addEventListener('abort', onAbort, { once: true }) } catch {}
    }
  })
}

function combineSignals(list) {
  const sigs = []
  for (const item of list) {
    if (item && typeof item.throwIfAborted === 'function' && typeof item.addEventListener === 'function') sigs.push(item)
  }
  if (sigs.length === 0) return NEVER_ABORT
  if (sigs.length === 1) return sigs[0]
  try {
    if (typeof AbortSignal !== 'undefined' && AbortSignal && typeof AbortSignal.any === 'function') {
      const merged = AbortSignal.any(sigs)
      if (merged && typeof merged.throwIfAborted === 'function') return merged
    }
  } catch {}
  try {
    const controller = new AbortController()
    for (const sig of sigs) {
      if (sig.aborted) {
        controller.abort(sig.reason)
        break
      }
      try { sig.addEventListener('abort', () => controller.abort(sig.reason), { once: true }) } catch {}
    }
    return controller.signal
  } catch {
    return sigs[0]
  }
}

function throwIfAborted(signal) {
  if (signal && typeof signal.throwIfAborted === 'function') signal.throwIfAborted()
  if (signal && signal.aborted) throw signal.reason || abortError()
}

function isClosedPage(page) {
  try {
    return !page || typeof page.isClosed !== 'function' || page.isClosed()
  } catch {
    return true
  }
}

function pageUrl(page) {
  try {
    const u = page.url()
    return typeof u === 'string' ? u : String(u ?? '')
  } catch {
    return ''
  }
}

/**
 * 创建受管浏览器会话集合。
 * @param {any} [deps] { ctx, config, clock, bus, profileRoot, dataDir, enabledSites, puppeteer,
 *   desktopAvailable, delay, navigateMs, pollMs, loginWaitMs, stableMs, onState }
 */
export function createBrowserSessions(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {}
  let sessionCtx = options.ctx && typeof options.ctx === 'object' ? options.ctx : {}
  const config = options.config && typeof options.config === 'object' ? options.config : {}
  const clock = options.clock && typeof options.clock.now === 'function' ? options.clock : createClock()
  const active = new Map()
  const locks = new Set()
  const states = new Map()
  let disposing = null
  const enabled = new Set(
    Array.isArray(options.enabledSites) ? options.enabledSites.filter((n) => isSite(n)) : ENABLED_BROWSER_SITES,
  )
  const pollMs = Number.isFinite(options.pollMs) && options.pollMs > 0 ? options.pollMs : DEFAULT_POLL_MS
  const loginWaitMs = Number.isFinite(options.loginWaitMs) && options.loginWaitMs > 0 ? options.loginWaitMs : DEFAULT_LOGIN_WAIT_MS
  const navigateMs = Number.isFinite(options.navigateMs) && options.navigateMs >= 0 ? options.navigateMs : DEFAULT_NAVIGATE_MS
  const stableMs = Number.isFinite(options.stableMs) && options.stableMs >= 0 ? options.stableMs : DEFAULT_STABLE_MS
  const verifyRecheckMs = Number.isFinite(options.verifyRecheckMs) && options.verifyRecheckMs >= 0 ? options.verifyRecheckMs : DEFAULT_VERIFY_RECHECK_MS
  const desktopCheck = typeof options.desktopAvailable === 'function' ? options.desktopAvailable : desktopAvailable
  const delay = typeof options.delay === 'function' ? options.delay : defaultDelay
  const navLimit = Number.isFinite(options.navLimitPerHour) && options.navLimitPerHour > 0 ? options.navLimitPerHour : DEFAULT_NAV_LIMIT_PER_HOUR
  // 每个站点最近一小时每次跳页的时间
  const navLog = new Map()
  const puppeteerOf = () => (options.puppeteer !== undefined ? options.puppeteer : (sessionCtx ? sessionCtx.puppeteer : null)) || null
  const rootSignal = () => (sessionCtx && sessionCtx.signal && typeof sessionCtx.signal.throwIfAborted === 'function' ? sessionCtx.signal : NEVER_ABORT)
  const onState = typeof options.onState === 'function' ? options.onState : null
  const profileDeps = () => ({
    profileRoot: options.profileRoot,
    config,
    dataDir: options.dataDir,
    ctx: sessionCtx,
  })
  const directory = (site) => profileDirFor(site, profileDeps())

  function ensureEnabled(site) {
    assertSite(site)
    if (!enabled.has(site)) {
      throw new PlatformError('unsupported', site + ' 的浏览器读取暂未开放', { details: { site } })
    }
    return site
  }

  function mark(site, state) {
    const now = clock.now()
    const prev = states.get(site) ? states.get(site).state : undefined
    states.set(site, {
      state,
      updated: now,
      retryAt:
        state === 'restricted'
          ? now + 6 * 3600000
          : state === 'verify' || state === 'login'
            ? now + 3600000
            : 0,
    })
    if (prev !== state && onState) {
      try { onState(site, state, prev) } catch {}
    }
    return state
  }

  function status(site) {
    assertSite(site)
    const current = active.get(site)
    return {
      site,
      state: 'unknown',
      updated: 0,
      retryAt: 0,
      ...(states.get(site) || {}),
      pending: current && current.waiting ? 'desktop' : null,
      windowOpen: !!current,
      busy: locks.has(site),
    }
  }

  /** 最近一小时跳了几次页；over=true 表示已到上限。 */
  function navStats(site) {
    const since = clock.now() - 3600000
    const list = (navLog.get(site) || []).filter((t) => t > since)
    navLog.set(site, list)
    return { count: list.length, limit: navLimit, over: list.length >= navLimit }
  }

  function guard(site, state) {
    if (state === 'login' || state === 'verify' || state === 'restricted') {
      mark(site, state)
      throw new AccountRequired(site, state)
    }
  }

  async function lock(site, work) {
    assertSite(site)
    throwIfAborted(rootSignal())
    // 盯未读每 3 秒占一下浏览器（一两百毫秒）：别的读写撞上时先排一小会儿，长占用（浏览/验证）照旧报忙
    for (let i = 0; i < 30 && locks.has(site); i++) await delay(100, rootSignal())
    if (locks.has(site)) throw new FishError(ERROR_CODES.BUSY, site + ' 正在使用，请稍后再试')
    locks.add(site)
    try {
      return await work()
    } finally {
      locks.delete(site)
    }
  }

  async function close(site) {
    const s = active.get(site)
    if (!s) return
    if (s.imWatch) {
      s.imWatch.alive = false
      try { await s.imWatch.client.detach() } catch {}
    }
    try { s.stop.abort() } catch {}
    try { await s.browser.close() } catch {}
    if (active.get(site) === s) active.delete(site)
  }

  async function start(site) {
    const current = active.get(site)
    if (current && !isClosedPage(current.page) && !current.stop.signal.aborted) {
      const p = puppeteerOf()
      try { if (p && typeof p.touch === 'function') p.touch(current.page) } catch {}
      return current
    }
    if (current) await close(site)
    if (!desktopCheck()) {
      throw new PlatformError('unavailable', '宿主机没有可用桌面，请在图形桌面环境中启动 AuraBot')
    }
    const puppeteer = puppeteerOf()
    if (!puppeteer || typeof puppeteer.launch !== 'function') {
      throw new PlatformError('unavailable', '请启用内置浏览器服务')
    }
    let browser
    try {
      browser = await puppeteer.launch({
        headless: false,
        userDataDir: directory(site),
        defaultViewport: null,
        ignoreDefaultArgs: ['--enable-automation'],
        args: [...OFFSCREEN_ARGS],
      })
    } catch (error) {
      throw new PlatformError('unavailable', '受管浏览器启动失败，请稍后再试', { details: { cause: String(error && error.message ? error.message : '') } })
    }
    try {
      throwIfAborted(rootSignal())
      const pages = typeof browser.pages === 'function' ? await browser.pages() : []
      const page = (Array.isArray(pages) ? pages : [])[0] || (await browser.newPage())
      throwIfAborted(rootSignal())
      const session = { browser, page, waiting: false, stop: new AbortController() }
      active.set(site, session)
      if (typeof browser.once === 'function') {
        browser.once('disconnected', () => {
          try { session.stop.abort() } catch {}
          if (active.get(site) === session) active.delete(site)
        })
      }
      if (page && typeof page.once === 'function') {
        page.once('close', () => {
          if (!session.stop.signal.aborted && active.get(site) === session) void close(site)
        })
      }
      return session
    } catch (error) {
      try { await browser.close() } catch {}
      throw error
    }
  }

  async function navigate(site, page, url) {
    checkOrigin(site, url)
    // 所有跳页都走这里：读私信、回私信、跳回停靠页都照实各算一次
    navStats(site)
    navLog.get(site).push(clock.now())
    const res = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30000 })
    const httpStatus = res && typeof res.status === 'function' ? Number(res.status()) || 0 : 0
    if (httpStatus === 403 || httpStatus === 429) guard(site, 'restricted')
    if (httpStatus >= 400) throw new PlatformError('unavailable', site + ' 页面返回 HTTP ' + httpStatus, { details: { httpStatus } })
    if (navigateMs > 0) await delay(navigateMs, rootSignal())
    return inspect(site, page)
  }

  /**
   * 挂着听：在这个浏览器会话上常驻一个 CDP 会话，盯页面自己的 WebSocket。
   * 只认 url 含 match 的连接；二进制帧（opcode 2）且大于 minBytes 才算「来消息了」，2 字节心跳只记时间。
   * 返回的对象会一直更新：{ alive, open, sockets, lastSignalAt, lastHeartbeatAt, openedAt, signals, on(fn) }。
   * 注意：装上之前就连好的 WS 看不到（CDP 只报之后新建的），调用方要让页面重连一次。
   */
  async function watchWs(site, session, match, minBytes) {
    if (session.imWatch && session.imWatch.alive) return session.imWatch
    if (!match) return null
    const client = await openCdp(session.page)
    if (!client || typeof client.on !== 'function' || typeof client.send !== 'function') return null
    const sockets = new Set()
    const listeners = new Set()
    let closed = false
    const w = {
      client,
      // puppeteer 的 CDP 会话断开后 connection() 变成 undefined（断开事件是 Symbol，不好直接监听）
      get alive() {
        if (closed) return false
        try { return typeof client.connection !== 'function' || !!client.connection() } catch { return false }
      },
      set alive(v) { if (!v) closed = true },
      open: false,
      sockets: 0,
      openedAt: 0,
      lastHeartbeatAt: 0,
      lastSignalAt: 0,
      signals: 0,
      on(fn) {
        if (typeof fn !== 'function') return () => {}
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
    }
    const sync = () => { w.sockets = sockets.size; w.open = sockets.size > 0 }
    client.on('Network.webSocketCreated', (e) => {
      if (!e || !String(e.url || '').includes(match)) return
      sockets.add(e.requestId)
      w.openedAt = clock.now()
      sync()
    })
    client.on('Network.webSocketClosed', (e) => {
      if (e && sockets.delete(e.requestId)) sync()
    })
    client.on('Network.webSocketFrameReceived', (e) => {
      if (!e || !sockets.has(e.requestId)) return
      const t = clock.now()
      w.lastHeartbeatAt = t
      const r = e.response || {}
      // 二进制帧的 payloadData 是 base64，按 3/4 估字节数
      if (Number(r.opcode) !== 2 || (String(r.payloadData || '').length * 3) / 4 <= minBytes) return
      w.lastSignalAt = t
      w.signals += 1
      for (const fn of [...listeners]) { try { fn(t) } catch {} }
    })
    try {
      await client.send('Network.enable')
    } catch {
      try { await client.detach() } catch {}
      return null
    }
    session.imWatch = w
    return w
  }

  async function waitForDesktop(site, session, reason, signal, onBlocked) {
    const stop = combineSignals([rootSignal(), session.stop.signal, signal])
    const deadline = clock.now() + loginWaitMs
    let needsLogin = reason === 'login'
    let clearSince = 0
    session.waiting = true
    mark(site, reason)
    try {
      try { if (onBlocked) onBlocked(reason) } catch {}
      while (clock.now() < deadline) {
        throwIfAborted(stop)
        const p = puppeteerOf()
        try { if (p && typeof p.touch === 'function') p.touch(session.page) } catch {}
        await delay(pollMs, stop)
        const state = await inspect(site, session.page).catch(() => 'unknown')
        throwIfAborted(stop)
        if (state === 'restricted') guard(site, state)
        if (state === 'login') needsLogin = true
        if (state === 'signedIn' || (state === 'public' && !needsLogin)) {
          const now = clock.now()
          if (clearSince && now - clearSince >= stableMs) {
            mark(site, state)
            return
          }
          clearSince = now
        } else {
          clearSince = 0
          if ((state === 'login' || state === 'verify') && status(site).state !== state) mark(site, state)
        }
      }
      throw new AccountRequired(site, reason)
    } finally {
      session.waiting = false
    }
  }

  async function withPage(site, read, signal, onBlocked) {
    ensureEnabled(site)
    if (typeof read !== 'function') throw new FishError(ERROR_CODES.INVALID_INPUT, '读取回调必须是函数')
    return lock(site, async () => {
      throwIfAborted(rootSignal())
      throwIfAborted(signal)
      if (active.get(site) && active.get(site).waiting) {
        throw new PlatformError('unavailable', site + ' 请先在宿主机窗口完成验证', { details: { site, pending: 'desktop' } })
      }
      const session = await start(site)
      const { page } = session
      let interruptions = 0
      let destination = ''
      let cdpClient = null
      let cdpFailed = false

      async function ensure(state) {
        if (state !== 'login' && state !== 'verify') return guard(site, state)
        if (state === 'verify' && verifyRecheckMs > 0) {
          // 一闪而过的验证框不算：等一会儿同一页再看，好了就当没发生，不暂停、不打扰主人
          await delay(verifyRecheckMs, combineSignals([rootSignal(), session.stop.signal, signal]))
          state = await inspect(site, page).catch(() => 'verify')
          if (state !== 'login' && state !== 'verify') return guard(site, state)
        }
        interruptions += 1
        if (interruptions > 3) throw new AccountRequired(site, state)
        await waitForDesktop(site, session, state, signal, onBlocked)
        if (destination) {
          let cur
          let dest
          try {
            cur = new URL(pageUrl(page))
            dest = new URL(destination)
          } catch {
            cur = null
            dest = null
          }
          if (cur && dest && (cur.pathname !== dest.pathname || cur.searchParams.get('keyword') !== dest.searchParams.get('keyword'))) {
            await ensure(await navigate(site, page, destination))
          }
        }
      }

      const abort = () => {
        if (active.get(site) === session) void close(site)
      }
      if (signal && typeof signal.addEventListener === 'function') {
        try { signal.addEventListener('abort', abort, { once: true }) } catch {}
      }

      const canClick = typeof page.click === 'function' || typeof page.$ === 'function'
      const canEvaluate = typeof page.evaluate === 'function'
      const canWaitForSelector = typeof page.waitForSelector === 'function'
      const canVideoFrame = typeof page.$ === 'function' && typeof page.evaluate === 'function' && typeof page.url === 'function'
      const canKeyboardType = !!(page.keyboard && typeof page.keyboard.type === 'function')
      const canPageType = typeof page.type === 'function'
      const canInsertText =
        typeof page.createCDPSession === 'function' ||
        (typeof page.target === 'function' &&
          (() => {
            try {
              const target = page.target()
              return !!(target && typeof target.createCDPSession === 'function')
            } catch {
              return false
            }
          })())
      const canWaitForResponse = typeof page.on === 'function' && typeof page.off === 'function'
      const canHover = typeof page.hover === 'function' && !!(page.mouse && typeof page.mouse.move === 'function')
      const capabilities = Object.freeze({
        url: typeof page.url === 'function',
        goto: typeof page.goto === 'function',
        evaluate: canEvaluate,
        waitForSelector: canWaitForSelector,
        videoFrame: canVideoFrame,
        click: canClick,
        hover: canHover,
        insertText: canInsertText,
        type: canKeyboardType || canPageType,
        waitForResponse: canWaitForResponse,
      })

      async function afterAction() {
        const state = await inspect(site, page).catch(() => 'unknown')
        if (state === 'login' || state === 'verify' || state === 'restricted') await ensure(state)
        return state
      }

      async function scrollIntoView(selector) {
        try {
          if (typeof page.evaluate === 'function') {
            await page.evaluate(
              '(function (sel) { var el = document.querySelector(sel); if (el && typeof el.scrollIntoView === "function") el.scrollIntoView({ block: "center", inline: "center" }); return !!el; })(' +
                JSON.stringify(String(selector)) + ')',
            )
          }
        } catch {}
      }

      function cdp() {
        if (cdpClient) return cdpClient
        if (cdpFailed) return null
        try {
          if (typeof page.createCDPSession === 'function') {
            const maybe = page.createCDPSession()
            if (maybe && typeof maybe.then === 'function') {
              // 异步创建：记录 promise，调用方 await
              cdpClient = maybe
              return cdpClient
            }
            if (maybe && typeof maybe.send === 'function') {
              cdpClient = maybe
              return cdpClient
            }
          }
          if (typeof page.target === 'function') {
            const target = page.target()
            if (target && typeof target.createCDPSession === 'function') {
              cdpClient = target.createCDPSession()
              return cdpClient
            }
          }
        } catch {}
        cdpFailed = true
        return null
      }

      const scoped = {
        capabilities,
        url: () => page.url(),
        goto: async (url) => {
          destination = url
          try {
            await ensure(await navigate(site, page, url))
          } catch (error) {
            if (error instanceof AccountRequired) throw error
            if (!isClosedPage(page) && pageUrl(page).startsWith('https://')) {
              const state = await inspect(site, page).catch(() => 'unknown')
              guard(site, state)
            }
            throw error
          }
        },
        videoFrame: async () => {
          await ensure(await inspect(site, page))
          if (typeof page.$ !== 'function') return undefined
          const video = await page.$('video')
          if (!video) return undefined
          const visible = await page.evaluate(() => {
            const v = document.querySelector('video')
            if (!v) return false
            const r = v.getBoundingClientRect()
            if (r.width < 120 || r.height < 100 || r.width > 1500 || r.height > 1080) return false
            return [0.15, 0.5, 0.85].every((f) => document.elementFromPoint(r.left + r.width * f, r.top + r.height * f) === v)
          })
          if (!visible) return undefined
          try {
            return await video.screenshot({ type: 'jpeg', quality: 75, encoding: 'base64' })
          } catch {
            return undefined
          }
        },
        waitForSelector: async (selector, waitOptions) => {
          try {
            return await page.waitForSelector(selector, waitOptions)
          } catch (error) {
            const state = await inspect(site, page).catch(() => 'unknown')
            if (state === 'login' || state === 'verify') {
              await ensure(state)
              return await page.waitForSelector(selector, waitOptions)
            }
            guard(site, state)
            throw error
          }
        },
        evaluate: async (script, ...args) => {
          await ensure(await inspect(site, page))
          let result
          try {
            result = await page.evaluate(script, ...args)
          } catch (error) {
            const next = await inspect(site, page).catch(() => 'unknown')
            if (next !== 'verify' && next !== 'login') throw error
            await ensure(next)
            result = await page.evaluate(script, ...args)
          }
          const state = await inspect(site, page)
          if (state === 'verify' || state === 'login') {
            await ensure(state)
            return await page.evaluate(script, ...args)
          }
          guard(site, state)
          return await result
        },
      }

      if (canClick) {
        scoped.click = async (selector) => {
          if (typeof selector !== 'string' || !selector.trim()) {
            throw new FishError(ERROR_CODES.INVALID_INPUT, '点击目标选择器不能为空')
          }
          await ensure(await inspect(site, page))
          await scrollIntoView(selector)
          if (typeof page.click === 'function') {
            await page.click(selector)
          } else {
            const element = await page.$(selector)
            if (!element) throw new FishError(ERROR_CODES.NOT_FOUND, '页面上没有找到要点击的元素')
            if (typeof element.click === 'function') await element.click()
            else if (typeof element.evaluate === 'function') await element.evaluate((el) => el.click())
            else throw new PlatformError('unsupported', '当前浏览器不支持真实点击')
          }
          await afterAction()
        }
      }

      // 抖音分享按钮 2026-10 改版后要悬停才弹面板，点击无效；先移开再移回来才会触发 mouseenter
      if (canHover) {
        scoped.hover = async (selector) => {
          if (typeof selector !== 'string' || !selector.trim()) {
            throw new FishError(ERROR_CODES.INVALID_INPUT, '悬停目标选择器不能为空')
          }
          await ensure(await inspect(site, page))
          await page.mouse.move(5, 5)
          await page.hover(selector)
        }
      }

      if (canInsertText) {
        // 抖音私信发图（2026-12-25 实号）：往隐藏的 input[type=file] 塞本地文件，页面会弹「发送给 XX」确认框
        if (typeof page.$ === 'function') {
          scoped.upload = async (selector, file) => {
            await ensure(await inspect(site, page))
            const input = await page.$(selector)
            if (!input || typeof input.uploadFile !== 'function') throw new PlatformError('unsupported', '页面上没有能上传文件的地方')
            await input.uploadFile(String(file))
          }
        }
        scoped.insertText = async (text) => {
          await ensure(await inspect(site, page))
          const client = await cdp()
          if (!client || typeof client.send !== 'function') {
            throw new PlatformError('unsupported', '当前浏览器不支持真实文本输入')
          }
          await client.send('Input.insertText', { text: String(text ?? '') })
          await afterAction()
        }
      }

      if (canKeyboardType || canPageType) {
        scoped.type = async (selector, text) => {
          if (typeof selector !== 'string' || !selector.trim()) {
            throw new FishError(ERROR_CODES.INVALID_INPUT, '输入目标选择器不能为空')
          }
          await ensure(await inspect(site, page))
          await scrollIntoView(selector)
          const value = String(text ?? '')
          if (canKeyboardType) {
            if (typeof page.focus === 'function') await page.focus(selector)
            else if (typeof page.click === 'function') await page.click(selector)
            await page.keyboard.type(value)
          } else {
            await page.type(selector, value)
          }
          await afterAction()
        }
      }

      if (canWaitForResponse) {
        scoped.waitForResponse = (urlPart, waitOptions = {}) => {
          const opts = waitOptions && typeof waitOptions === 'object' ? waitOptions : {}
          const timeoutMs = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? opts.timeoutMs : 15000
          let matcher
          if (typeof urlPart === 'string' && urlPart) matcher = (url) => url.includes(urlPart)
          else if (urlPart instanceof RegExp) matcher = (url) => urlPart.test(url)
          else return Promise.reject(new FishError(ERROR_CODES.INVALID_INPUT, '要等待的接口地址不能为空'))
          return new Promise((resolve, reject) => {
            let done = false
            let timer = null
            const cleanup = () => {
              try { if (typeof page.off === 'function') page.off('response', onResponse) } catch {}
              try { if (typeof page.off === 'function') page.off('requestfailed', onFailed) } catch {}
              if (timer) {
                try { clearTimeout(timer) } catch {}
                timer = null
              }
            }
            const settle = (fn, value) => {
              if (done) return
              done = true
              cleanup()
              fn(value)
            }
            function onResponse(response) {
              let url = ''
              try { url = typeof response.url === 'function' ? response.url() : String(response.url ?? '') } catch { url = '' }
              if (!matcher(url)) return
              const read = async () => {
                let status = 0
                let method = ''
                let text = ''
                try { status = Number(typeof response.status === 'function' ? response.status() : response.status) || 0 } catch {}
                try {
                  const req = typeof response.request === 'function' ? response.request() : null
                  method = req ? String(typeof req.method === 'function' ? req.method() : (req.method ?? '')) : ''
                } catch {}
                try { text = await response.text() } catch { text = '' }
                let body = null
                if (typeof text === 'string' && text) {
                  try { body = JSON.parse(text) } catch { body = null }
                }
                return { url, status, ok: status >= 200 && status < 300, method, text: typeof text === 'string' ? text : '', body }
              }
              read().then((value) => settle(resolve, value), () => settle(resolve, { url, status: 0, ok: false, method: '', text: '', body: null }))
            }
            try { page.on('response', onResponse) } catch (error) {
              settle(reject, new PlatformError('unsupported', '当前浏览器不支持等待接口响应'))
              return
            }
            timer = setTimeout(() => settle(reject, new PlatformError('timeout', '等待页面接口响应超时')), timeoutMs)
          })
        }
      }

      // 不支持的能力不挂到 scoped 上（capabilities 同步标 false）。
      // 挂着听和跳页计数：只在显式调用时才装 CDP 监听，普通读写不多开会话
      scoped.navStats = () => navStats(site)
      if (canInsertText) {
        scoped.watchWs = (o = {}) => watchWs(site, session, String(o.match || ''), Number(o.minBytes) || 0)
      }
      if (!capabilities.url) delete scoped.url
      if (!capabilities.goto) delete scoped.goto
      if (!capabilities.evaluate) delete scoped.evaluate
      if (!capabilities.waitForSelector) delete scoped.waitForSelector
      if (!capabilities.videoFrame) delete scoped.videoFrame

      try {
        let value
        try {
          value = await read(scoped)
        } catch (error) {
          throwIfAborted(signal)
          throwIfAborted(rootSignal())
          if (!(error instanceof AccountRequired) && !isClosedPage(page) && pageUrl(page).startsWith('https://')) {
            const state = await inspect(site, page).catch(() => 'unknown')
            guard(site, state)
          }
          throw error
        }
        if (!isClosedPage(page) && pageUrl(page).startsWith('https://')) {
          const state = await inspect(site, page)
          await ensure(state)
          mark(site, await inspect(site, page))
        }
        throwIfAborted(signal)
        throwIfAborted(rootSignal())
        return value
      } catch (error) {
        if (active.get(site) === session && !session.stop.signal.aborted) await close(site)
        throw error
      } finally {
        if (signal && typeof signal.removeEventListener === 'function') {
          try { signal.removeEventListener('abort', abort) } catch {}
        }
        try {
          const client = cdpClient && typeof cdpClient.then === 'function' ? await cdpClient : cdpClient
          if (client && typeof client.detach === 'function') await client.detach()
        } catch {}
      }
    })
  }

  async function openLogin(site) {
    ensureEnabled(site)
    const current = active.get(site)
    if (current && (current.waiting || status(site).state === 'signedIn')) {
      return status(site)
    }
    await lock(site, async () => {
      const session = await start(site)
      try {
        const { page } = session
        await navigate(site, page, sites[site].home)
        const state = mark(site, await prepareLogin(site, page))
        if (state === 'restricted') guard(site, state)
        if (state === 'login' || state === 'verify') {
          void waitForDesktop(site, session, state).catch(async () => {
            if (active.get(site) === session && !session.stop.signal.aborted) await close(site)
          })
        }
      } catch (error) {
        await close(site)
        throw error
      }
    })
    return status(site)
  }

  /**
   * v1.1：读当前登录弹层里的二维码，给鱼游记面板显示。
   * 抖音二维码本身就是 data:image/png 的 <img>，直接取 src；取不到再截登录框。
   * 二维码失效时顺手点刷新。只在登录等待中（waiting）读，不碰正常浏览中的页面。
   * @returns {Promise<{ qr: string, hint: string }>}
   */
  async function loginQr(site) {
    ensureEnabled(site)
    const current = active.get(site)
    if (!current || !current.waiting || isClosedPage(current.page)) return { qr: '', hint: '' }
    const page = current.page
    let info = null
    try {
      info = await page.evaluate(() => {
        const text = (document.body && document.body.innerText) || ''
        let hint = ''
        if (/二维码已?(失效|过期)/.test(text)) hint = 'expired'
        else if (/扫码成功|请在手机上确认|手机上确认/.test(text)) hint = 'scanned'
        else if (/身份验证|安全验证|短信验证|验证码已发送|请输入验证码/.test(text)) hint = 'verify'
        if (hint === 'expired') {
          const btn = Array.from(document.querySelectorAll('button, a, span, div, p')).find(
            (n) => n.getClientRects().length && /^(点击)?刷新(二维码)?$/.test((n.innerText || '').trim()),
          )
          if (btn && typeof btn.click === 'function') btn.click()
        }
        let qr = ''
        let box = null
        for (const img of Array.from(document.querySelectorAll('img'))) {
          const r = img.getBoundingClientRect()
          if (r.width >= 120 && r.width <= 320 && Math.abs(r.width - r.height) < 12) {
            const src = String(img.getAttribute('src') || '')
            if (/^data:image\/png;base64,/.test(src)) { qr = src; break }
            if (!box) box = { x: r.x, y: r.y, width: r.width, height: r.height }
          }
        }
        return { qr, box, hint }
      })
    } catch {
      return { qr: '', hint: '' }
    }
    let qr = info && typeof info.qr === 'string' ? info.qr : ''
    if (!qr && info && info.box && typeof page.screenshot === 'function') {
      try {
        const b = info.box
        const data = await page.screenshot({ encoding: 'base64', type: 'png', clip: { x: Math.max(0, b.x - 8), y: Math.max(0, b.y - 8), width: b.width + 16, height: b.height + 16 } })
        if (typeof data === 'string' && data) qr = 'data:image/png;base64,' + data
      } catch {}
    }
    if (qr.length > 190_000) qr = ''
    return { qr, hint: info && typeof info.hint === 'string' ? info.hint : '' }
  }

  /** v1.1：需要人工验证（滑块/短信）时，把屏幕外的受管窗口挪回屏幕中间并置前。 */
  async function showWindow(site) {
    ensureEnabled(site)
    const current = active.get(site)
    if (!current || isClosedPage(current.page)) return { shown: false, reason: 'NO_WINDOW' }
    const page = current.page
    try {
      const client = typeof page.createCDPSession === 'function' ? await page.createCDPSession() : null
      if (client && typeof client.send === 'function') {
        const { windowId } = await client.send('Browser.getWindowForTarget')
        await client.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal' } })
        await client.send('Browser.setWindowBounds', { windowId, bounds: { left: 80, top: 60, width: 1200, height: 860 } })
        try { await client.detach() } catch {}
      }
    } catch {
      return { shown: false, reason: 'CDP_FAILED' }
    }
    try { if (typeof page.bringToFront === 'function') await page.bringToFront() } catch {}
    return { shown: true }
  }

  async function check(site) {
    ensureEnabled(site)
    if (active.get(site) && active.get(site).waiting) return status(site)
    await lock(site, async () => {
      const existing = active.get(site)
      const session = await start(site)
      try {
        const state =
          existing === session
            ? await inspect(site, session.page)
            : await navigate(site, session.page, sites[site].home)
        mark(site, state)
      } finally {
        if (existing !== session) await close(site)
      }
    })
    return status(site)
  }

  async function clear(site, forget = false) {
    ensureEnabled(site)
    if (!forget && active.get(site) && active.get(site).waiting) return close(site)
    return lock(site, async () => {
      await close(site)
      if (forget) {
        try { rmSync(directory(site), { recursive: true, force: true }) } catch {}
        states.delete(site)
      }
    })
  }

  async function dispose() {
    if (disposing) return disposing
    disposing = (async () => {
      for (const site of [...active.keys()]) {
        try { await close(site) } catch {}
      }
      states.clear()
    })()
      .catch(() => {})
      .finally(() => { disposing = null })
    return disposing
  }

  if (typeof sessionCtx.on === 'function') {
    try { sessionCtx.on('dispose', () => dispose()) } catch {}
  }

  return { status, withPage, check, openLogin, loginQr, showWindow, clear, dispose }
}
