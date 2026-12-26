/**
 * 账号服务（归属：accounts，W1；A01/A02/E08）。
 *
 * 对外职责：
 *   - register(ctx) 时自己 provide `bilibili`（B 站 provider）与 `platform-accounts`（受管浏览器会话），
 *     宿主/其它插件已提供时让位（不重复 provide、不覆盖）；并注册动态候选项 `bilibili.accounts`；
 *   - B 站只走手机 App 凭据（bili-app.mjs，面板「绑定 B 站 App」扫码），不用网页 cookie（2026-12-25 主人）；
 *   - 抖音走受管浏览器资料目录（W15 统一规则 profileDirFor），不碰日常浏览器；
 *   - 账号元数据（uid/nickname/选中/登录时间）只写 store 的 db.accounts.bili / db.accounts.douyin；
 *   - 暴露 biliRequest（App 签名）给读写适配器；
 *   - 暴露 robotKey(bot) / accountId(site) 给 W10/W7/W8 做按机器人/账号隔离。
 *
 * 离线测试可注入：ctx、config、clock、bus、store、biliApp、fetch、delay、
 *   desktopAvailable、puppeteer、navigateMs、pollMs、loginWaitMs、stableMs。
 */
import { ERROR_CODES, FishError, PlatformError, messageOf } from '../core/errors.mjs'
import { createClock } from '../core/clock.mjs'
import { createBrowserSessions, profileDirFor, profileRootOf, desktopAvailable } from './browser.mjs'
import { createBilibiliProvider } from './bilibili.mjs'
import { createBiliApp } from './bili-app.mjs'
import { sites, platforms, assertSite, isSite } from './sites.mjs'

export { profileDirFor, profileRootOf, desktopAvailable, createBrowserSessions } from './browser.mjs'
export { createBilibiliProvider } from './bilibili.mjs'

const BILI_API = 'https://api.bilibili.com'
const BILI_HOSTS = /^https:\/\/([a-z0-9-]+\.)*(bilibili\.com|biliapi\.net)(\/|$)/i
const BIND_HINT = '到鱼游记面板「账号管理」点「绑定 B 站 App」扫一下。'

/** 账号站点键归一：'bili' | 'douyin'，未知返回 ''。 */
export function normalizeAccountSite(site) {
  const raw = typeof site === 'string' ? site.trim() : ''
  if (!raw) return ''
  const low = raw.toLowerCase()
  if (low === 'bili' || low === 'bilibili' || low === 'b站' || low === '哔哩哔哩') return 'bili'
  if (low === 'douyin' || low === '抖音') return 'douyin'
  return ''
}

function siteLabel(name) {
  return name === 'bili' ? 'B 站' : name === 'douyin' ? '抖音' : String(name || '')
}

/** 浏览器会话站点名：已知中文站名原样；'douyin' → '抖音'；其它抛 INVALID_INPUT。 */
function toBrowserSite(site) {
  const raw = typeof site === 'string' ? site.trim() : ''
  if (isSite(raw)) return raw
  if (raw.toLowerCase() === 'douyin') return '抖音'
  assertSite(raw)
  return raw
}

function mapDouyinState(raw) {
  if (raw === 'signedIn') return 'ok'
  if (raw === 'login') return 'login_required'
  if (raw === 'verify') return 'verify'
  if (raw === 'restricted') return 'restricted'
  if (raw === 'public') return 'not_configured'
  if (raw === 'unknown') return 'unknown'
  return typeof raw === 'string' && raw ? raw : 'unknown'
}

function mapBrowserError(error) {
  if (error instanceof PlatformError || error instanceof FishError) return error
  return new PlatformError('unavailable', '受管浏览器暂时不可用，请稍后再试')
}

/**
 * @param {{ ctx?: any, config?: any, clock?: any, bus?: any, audit?: any, store?: any }} [deps]
 */
export function createAccounts(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {}
  let ctx = options.ctx && typeof options.ctx === 'object' ? options.ctx : {}
  const clock = options.clock && typeof options.clock.now === 'function' ? options.clock : createClock()
  const bus = options.bus || null
  const store = options.store || null
  const local = { bili: '', douyin: '' }
  let registration = null
  let retryable = false
  /** v1.1：「检查登录状态」结果缓存 30 秒。 */
  const verifyCache = new Map()
  const blockedSent = new Map()
  const lastState = new Map()
  const pendingWrites = new Set()
  let biliProvider = null
  let sessions = null
  let sessionsCtx = null
  let disposing = null

  // ── 配置读取（ctx.config 实时优先，deps.config 兜底）─────────────────────────
  function cfgString(key) {
    try {
      const live = ctx && ctx.config && typeof ctx.config === 'object' ? ctx.config[key] : undefined
      if (typeof live === 'string' && live.trim()) return live.trim()
      const fixed = options.config && typeof options.config === 'object' ? options.config[key] : undefined
      if (typeof fixed === 'string' && fixed.trim()) return fixed.trim()
    } catch {}
    return ''
  }
  function cfgBool(key) {
    try {
      const live = ctx && ctx.config && typeof ctx.config === 'object' ? ctx.config[key] : undefined
      if (live === true || live === false) return live
      const fixed = options.config && typeof options.config === 'object' ? options.config[key] : undefined
      if (fixed === true || fixed === false) return fixed
    } catch {}
    return false
  }
  function selectedUid(site) {
    if (site === 'bili') return local.bili || cfgString('accountUid') || cfgString('bili')
    return local.douyin || cfgString('douyinUid')
  }

  // ── store 元数据（只写 db.accounts）────────────────────────────────────────
  function track(promise) {
    const p = Promise.resolve(promise).catch(() => {}).finally(() => pendingWrites.delete(p))
    pendingWrites.add(p)
    return p
  }
  function snapshotAccounts() {
    try {
      if (!store || typeof store.snapshot !== 'function') return null
      const db = store.snapshot()
      if (!db || typeof db !== 'object') return null
      const accounts = db.accounts
      if (!accounts || typeof accounts !== 'object') return null
      return accounts
    } catch {
      return null
    }
  }
  function metaRows(site) {
    const accounts = snapshotAccounts()
    if (!accounts) return []
    const rows = accounts[site]
    return Array.isArray(rows) ? rows.filter((r) => r && typeof r === 'object') : []
  }
  function metaRowFor(site, uid) {
    const id = String(uid ?? '')
    return metaRows(site).find((r) => String(r.uid ?? '') === id) || null
  }
  function pickNickname(row) {
    if (!row || typeof row !== 'object') return ''
    const value = row.nickname !== undefined ? row.nickname : row.name !== undefined ? row.name : row.uname
    return typeof value === 'string' && value.trim() ? value.trim().slice(0, 100) : ''
  }
  async function mutateAccounts(site, mutate) {
    if (!store || typeof store.transact !== 'function') return false
    try {
      await store.transact((db) => {
        if (!db || typeof db !== 'object') return
        if (!db.accounts || typeof db.accounts !== 'object') db.accounts = { bili: [], douyin: [] }
        if (!Array.isArray(db.accounts[site])) db.accounts[site] = []
        mutate(db.accounts[site])
      })
      return true
    } catch {
      return false
    }
  }
  async function upsertAccountRow(site, row) {
    return mutateAccounts(site, (rows) => {
      const id = String(row.uid ?? '')
      const index = rows.findIndex((r) => r && typeof r === 'object' && String(r.uid ?? '') === id)
      if (index >= 0) rows[index] = { ...rows[index], ...row }
      else rows.push({ ...row })
    })
  }
  async function removeAccountRows(site, uid) {
    return mutateAccounts(site, (rows) => {
      const id = uid === undefined || uid === null ? '' : String(uid)
      const kept = rows.filter((r) => r && typeof r === 'object' && (id ? String(r.uid ?? '') !== id : false))
      rows.length = 0
      for (const row of kept) rows.push(row)
    })
  }
  async function flushWrites() {
    if (pendingWrites.size === 0) return
    await Promise.allSettled([...pendingWrites])
  }

  async function patchConfig(patch) {
    try {
      if (ctx && typeof ctx.updateConfig === 'function') {
        await ctx.updateConfig(patch)
        return true
      }
    } catch {}
    return false
  }

  // ── 账号标识与机器人隔离 ────────────────────────────────────────────────────
  function biliAccountId() {
    let ids = []
    try { ids = biliProvider ? biliProvider.accounts() : [] } catch { ids = [] }
    // 只有绑定的那一个 App 号；配置里留着的旧网页号不再算
    return ids.length ? String(ids[0]) : ''
  }
  function douyinAccountId() {
    const chosen = selectedUid('douyin')
    if (chosen) return chosen
    const row = metaRows('douyin').find((r) => typeof r.uid === 'string' && r.uid.trim())
    return row ? String(row.uid).trim() : 'douyin-web'
  }
  /** 按机器人隔离用的稳定键：与 W10 schedule.robotKeyOf 同构（JSON 数组）。 */
  function robotKey(bot) {
    const b = bot && typeof bot === 'object' ? bot : {}
    return JSON.stringify([String(b.platform ?? 'qq'), String(b.id ?? ''), String(b.selfId ?? '')])
  }
  /** 当前选用的账号标识：bili=accountUid/bili/唯一账号；douyin=douyinUid/元数据/douyin-web。 */
  function accountId(site) {
    const name = normalizeAccountSite(site)
    if (name === 'bili') return biliAccountId()
    if (name === 'douyin') return douyinAccountId()
    throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
  }

  // ── 事件 ────────────────────────────────────────────────────────────────────
  function emit(event, payload) {
    if (!bus || typeof bus.emit !== 'function') return
    try { bus.emit(event, payload) } catch {}
  }
  async function recordDouyinLogin(uid) {
    const id = String(uid || '').trim() || 'douyin-web'
    if (metaRowFor('douyin', id)) return
    await upsertAccountRow('douyin', { uid: id, loggedInAt: clock.now() })
  }
  function handleBrowserState(siteName, state) {
    if (siteName !== '抖音') return
    const prev = lastState.get('抖音')
    if (prev === state) return
    lastState.set('抖音', state)
    const at = clock.now()
    const uid = douyinAccountId()
    if (state === 'signedIn') {
      blockedSent.delete('douyin')
      track(recordDouyinLogin(uid))
      emit('account.login', { site: 'douyin', state: 'signedIn', uid, at })
      return
    }
    if (state === 'login' || state === 'verify' || state === 'restricted') {
      if (blockedSent.get('douyin') !== state) {
        blockedSent.set('douyin', state)
        emit('account.blocked', { site: 'douyin', state, uid, at })
      }
    }
  }

  // ── 受管浏览器会话 ──────────────────────────────────────────────────────────
  function sessionOptions(ctxValue) {
    return {
      ctx: ctxValue,
      config: options.config,
      clock,
      bus,
      profileRoot: options.profileRoot,
      dataDir: options.dataDir,
      enabledSites: options.enabledSites,
      pollMs: options.pollMs,
      loginWaitMs: options.loginWaitMs,
      navigateMs: options.navigateMs,
      stableMs: options.stableMs,
      verifyRecheckMs: options.verifyRecheckMs,
      delay: options.delay,
      desktopAvailable: options.desktopAvailable,
      puppeteer: options.puppeteer,
      onState: handleBrowserState,
    }
  }
  function rebuildSessions(ctxValue) {
    if (sessions && sessionsCtx === ctxValue) return sessions
    const old = sessions
    sessionsCtx = ctxValue
    sessions = createBrowserSessions(sessionOptions(ctxValue))
    if (old && old !== sessions) {
      try { Promise.resolve(old.dispose()).catch(() => {}) } catch {}
    }
    return sessions
  }
  rebuildSessions(ctx)

  // ── B 站：只用手机 App 凭据（扫码绑定后存在插件数据目录）──────────────────────
  const biliApp = options.biliApp || createBiliApp({
    dir: () => { try { return typeof ctx.dataDir === 'function' ? ctx.dataDir() : null } catch { return null } },
    fetch: options.fetch,
    now: () => clock.now(),
    logger: ctx.logger,
  })

  /**
   * 带凭据的 B 站请求：(path|url, query, {method, form}) → 平台 envelope {code,message,data}，code≠0 不抛。
   * 相对路径默认 api.bilibili.com；query 与 form 合并后整体做 App 签名（signed/accountUid 不再需要）。
   */
  async function biliRequest(path, query = {}, requestOptions = {}) {
    const raw = typeof path === 'string' ? path.trim() : ''
    const url = raw.startsWith('/') ? BILI_API + raw : raw
    if (!BILI_HOSTS.test(url)) throw new FishError(ERROR_CODES.INVALID_INPUT, 'B 站请求地址不对')
    if (!biliApp.usable()) {
      const i = biliApp.info()
      throw new PlatformError('auth', `${i.bound ? 'B 站 App 绑定失效了' : 'B 站 App 还没绑定'}，${BIND_HINT}`)
    }
    const opts = requestOptions && typeof requestOptions === 'object' ? requestOptions : {}
    const method = String(opts.method || (opts.form ? 'POST' : 'GET')).toUpperCase() === 'POST' ? 'POST' : 'GET'
    const [base, qs] = url.split('?')
    const params = { ...Object.fromEntries(new URLSearchParams(qs || '')), ...(query || {}), ...(opts.form || {}) }
    try {
      return await biliApp.request(base, params, { method })
    } catch (error) {
      if (error?.name === 'TimeoutError' || error?.name === 'AbortError') throw new PlatformError('timeout', 'B 站请求超时了。')
      throw new PlatformError('unavailable', 'B 站暂时连不上，稍后再试。')
    }
  }
  // 晚绑定：测试替换 accounts.biliRequest 后 provider 也跟着走假实现
  biliProvider = createBilibiliProvider({ getApp: () => biliApp, request: (...a) => accounts.biliRequest(...a) })

  // ── 动态候选项 bilibili.accounts ────────────────────────────────────────────
  function registerBiliAccountsSchema(target) {
    try {
      const schema = target && target.schema
      if (!schema || typeof schema.set !== 'function' || typeof schema.union !== 'function' || typeof schema.const !== 'function') return false
      schema.set('bilibili.accounts', () => {
        let ids = []
        try { ids = biliProvider.accounts() } catch { ids = [] }
        try {
          const emptyNode = schema.const('')
          const label = ids.length === 0 ? '请先在鱼游记面板绑定 B 站 App' : '自动使用绑定的 B 站 App 账号'
          const items = [typeof emptyNode.title === 'function' ? emptyNode.title(label) : emptyNode]
          for (const uid of ids) {
            const node = schema.const(String(uid))
            items.push(typeof node.title === 'function' ? node.title('UID ' + String(uid)) : node)
          }
          return schema.union(items)
        } catch {
          return schema.const('')
        }
      })
      return true
    } catch {
      return false
    }
  }

  // ── platform-accounts 服务（供宿主/网上冲浪/读取器复用）──────────────────────
  const platformAccounts = {
    status: (site) => sessions.status(toBrowserSite(site)),
    withPage: (site, read, signal, onBlocked) => withPage(site, read, signal, onBlocked),
    check: (site) => sessions.check(toBrowserSite(site)),
    openLogin: (site) => sessions.openLogin(toBrowserSite(site)),
    clear: (site, forget) => sessions.clear(toBrowserSite(site), forget === true),
    bilibili: () => biliProvider,
  }

  // ── 注册 ────────────────────────────────────────────────────────────────────
  function register(nextCtx) {
    if (nextCtx && typeof nextCtx === 'object') ctx = nextCtx
    if (registration && !retryable) return registration
    registration = null
    retryable = false
    let existingPlatform = null
    try { existingPlatform = typeof ctx.get === 'function' ? ctx.get('platform-accounts') : null } catch {}
    if (!existingPlatform) { try { existingPlatform = ctx.platformAccounts || null } catch {} }
    let existingBili = null
    try { existingBili = typeof ctx.get === 'function' ? ctx.get('bilibili') : null } catch {}
    if (!existingBili) { try { existingBili = ctx.bilibili || null } catch {} }
    // bilibili 与 platform-accounts 各自独立判断让位：另一个已被别人提供，不阻止我们补上缺的那个。
    if (existingPlatform && existingBili) {
      registration = { provided: false, reason: 'accounts-exist' }
      return registration
    }
    rebuildSessions(ctx)
    if (typeof ctx.provide !== 'function') {
      registration = { provided: false, reason: 'provide-failed' }
      retryable = true
      return registration
    }
    // 只补还没被别人提供的服务；已存在的保持原样，不覆盖也不重复 provide。
    let biliProvided = false
    let platformProvided = false
    let failed = false
    if (!existingBili) {
      try { ctx.provide('bilibili', biliProvider); biliProvided = true } catch { failed = true }
    }
    if (!existingPlatform) {
      try { ctx.provide('platform-accounts', platformAccounts); platformProvided = true } catch { failed = true }
    }
    if (failed || (!existingBili && !biliProvided) || (!existingPlatform && !platformProvided)) {
      // 已成功 provide 的那一项保留；下次 register 会跳过它，只重试失败的那一项（retryable 不锁 registration）。
      registration = { provided: false, reason: 'provide-failed' }
      retryable = true
      return registration
    }
    registerBiliAccountsSchema(ctx)
    registration = { provided: true }
    if (existingBili || existingPlatform) {
      registration.skipped = [
        ...(existingBili ? ['bilibili'] : []),
        ...(existingPlatform ? ['platform-accounts'] : []),
      ]
    }
    return registration
  }

  // ── 账号列表 / 状态 ─────────────────────────────────────────────────────────
  async function list() {
    await flushWrites()
    const out = []
    const seen = new Set()
    let ids = []
    try { ids = biliProvider ? biliProvider.accounts() : [] } catch { ids = [] }
    for (const raw of ids) {
      const uid = String(raw ?? '').trim()
      if (!uid || seen.has('bili:' + uid)) continue
      seen.add('bili:' + uid)
      const nick = pickNickname(metaRowFor('bili', uid))
      out.push({ site: 'bili', uid, ...(nick ? { nickname: nick } : {}) })
    }
    for (const row of metaRows('douyin')) {
      const uid = String(row.uid ?? '').trim()
      if (!uid || seen.has('douyin:' + uid)) continue
      seen.add('douyin:' + uid)
      const nick = pickNickname(row)
      out.push({ site: 'douyin', uid, ...(nick ? { nickname: nick } : {}) })
    }
    return out
  }

  function status(site) {
    const name = normalizeAccountSite(site)
    if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
    const now = clock.now()
    if (name === 'bili') {
      const i = biliApp.info()
      if (!i.bound) return { site: 'bili', state: 'not_configured', updatedAt: now, uid: '', message: `B 站 App 还没绑定，${BIND_HINT}` }
      if (!i.usable) return { site: 'bili', state: 'login_required', updatedAt: now, uid: String(i.mid || ''), message: `${i.broken || 'B 站 App 绑定已到期'}，${BIND_HINT}` }
      const uid = String(i.mid)
      const nick = pickNickname(metaRowFor('bili', uid))
      return { site: 'bili', state: 'ok', updatedAt: now, uid, ...(nick ? { nickname: nick } : {}) }
    }
    // 抖音：会话原始态 → 面板词汇
    const s = sessions.status('抖音')
    const state = mapDouyinState(s.state)
    const uid = douyinAccountId()
    const nick = pickNickname(metaRowFor('douyin', uid))
    let message
    if (state === 'not_configured') message = s.state === 'public' ? '尚未登录抖音，请打开登录窗口扫码。' : '尚未检查抖音登录状态。'
    else if (state === 'login_required') message = '请在宿主机窗口登录抖音。'
    else if (state === 'verify') message = '需要在宿主机窗口完成人工验证。'
    else if (state === 'restricted') message = '当前网络访问受限，暂不重试。'
    else if (state === 'unknown') message = '重启后还没去抖音看过，到「账号管理」点「检查登录状态」就知道了。'
    return {
      site: 'douyin',
      state,
      updatedAt: Number(s.updated) || 0,
      uid,
      ...(nick ? { nickname: nick } : {}),
      ...(message ? { message } : {}),
      retryAt: Number(s.retryAt) || 0,
      pending: s.pending ?? null,
      windowOpen: !!s.windowOpen,
      busy: !!s.busy,
    }
  }

  // ── 选择账号 ────────────────────────────────────────────────────────────────
  async function select(site, uid) {
    const name = normalizeAccountSite(site)
    if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
    let id = ''
    if (typeof uid === 'string') id = uid.trim()
    else if (typeof uid === 'number' && Number.isFinite(uid)) id = String(uid)
    if (!id) throw new FishError(ERROR_CODES.INVALID_INPUT, '账号 UID 不能为空')
    if (id.length > 128) throw new FishError(ERROR_CODES.INVALID_INPUT, '账号 UID 过长')
    if (name === 'bili') {
      if (!/^\d{1,32}$/.test(id)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站账号 UID')
      let ids = []
      try { ids = biliProvider.accounts() } catch { ids = [] }
      if (ids.length > 0 && !ids.includes(id)) throw new FishError(ERROR_CODES.NOT_FOUND, '没有找到这个 B 站账号，请重新登录或重新选择。')
      local.bili = id
      await patchConfig({ accountUid: id })
      await upsertAccountRow('bili', { uid: id, selectedAt: clock.now() })
      return
    }
    local.douyin = id
    await patchConfig({ douyinUid: id })
    await upsertAccountRow('douyin', { uid: id, selectedAt: clock.now() })
  }

  // ── 登录 ────────────────────────────────────────────────────────────────────
  async function openLogin(site) {
    // B 站只剩 App 绑定一种登录
    if (site === 'biliapp' || normalizeAccountSite(site) === 'bili') return biliApp.startBind()
    const name = normalizeAccountSite(site)
    if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
    let st
    try {
      st = await sessions.openLogin('抖音')
    } catch (error) {
      throw mapBrowserError(error)
    }
    const state = mapDouyinState(st.state)
    if (state === 'ok') await track(recordDouyinLogin(douyinAccountId()))
    // v1.1：窗口在屏幕外，把二维码带回鱼游记面板，主人在面板里扫。
    let qr = ''
    if (state !== 'ok' && typeof sessions.loginQr === 'function') {
      try { qr = (await sessions.loginQr('抖音')).qr || '' } catch { qr = '' }
    }
    return {
      site: 'douyin',
      state: state === 'ok' ? 'ok' : state === 'restricted' ? 'error' : 'pending',
      ticket: 'douyin',
      message: state === 'ok' ? '抖音已经登录好了。' : state === 'verify' ? '抖音要人工验证，点「在电脑上打开窗口」处理。' : '请用抖音 App 扫下面的二维码。',
      ...(qr ? { qr } : {}),
      pending: st.pending ?? null,
      windowOpen: !!st.windowOpen,
      updatedAt: Number(st.updated) || 0,
    }
  }

  async function cancelLogin(ticket) {
    const id = typeof ticket === 'string' ? ticket.trim() : ''
    if (!id) return { ok: false, state: 'error', message: '缺少登录票据。' }
    if (id.startsWith('app-')) { biliApp.cancelBind(id); return { ok: true, state: 'cancelled', message: '已取消绑定。' } }
    if (id === 'douyin') {
      try { await sessions.clear('抖音', false) } catch {}
      return { ok: true, state: 'cancelled', message: '已关闭抖音登录窗口。' }
    }
    return { ok: false, state: 'error', message: '登录会话不存在或已结束，请重新打开登录入口。' }
  }

  /**
   * v1.1「检查登录状态」：真去平台问一次。
   *   B 站：用 App 凭据调 /x/web-interface/nav，isLogin=true 才算登录着；顺手记下昵称。
   *   抖音：受管浏览器在屏幕外打开首页看一眼（不弹窗）；没开浏览器开关就只报本地记录。
   * 30 秒内重复点直接返回上次结果，避免频繁请求平台。
   * @returns {Promise<{ ok: boolean, site: string, state: 'ok'|'login_required'|'verify'|'restricted'|'unknown'|'error', message: string, nickname?: string, checkedAt: number }>}
   */
  async function verifyLogin(site) {
    const name = normalizeAccountSite(site)
    if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
    const now = clock.now()
    const last = verifyCache.get(name)
    if (last && now - last.checkedAt < 30_000) return { ...last, cached: true }
    let out
    if (name === 'bili') {
      out = await verifyBili()
    } else {
      out = await verifyDouyin()
    }
    out = { ...out, site: name, checkedAt: now }
    verifyCache.set(name, out)
    if (out.state === 'ok') {
      if (name === 'bili' && out.uid) track(upsertAccountRow('bili', { uid: out.uid, verifiedAt: now, ...(out.nickname ? { nickname: out.nickname } : {}) }))
    } else if (out.state === 'login_required' || out.state === 'verify' || out.state === 'restricted') {
      emit('account.status', { site: name, state: out.state, at: now })
    }
    return out
  }

  async function verifyBili() {
    let res
    try {
      res = await biliRequest('/x/web-interface/nav', {}, { signed: false })
    } catch (error) {
      const kind = error && error.kind
      if (kind === 'auth' || kind === 'login') return { ok: false, state: 'login_required', message: messageOf(error, `B 站 App 没绑定或已失效，${BIND_HINT}`) }
      if (kind === 'restricted' || kind === 'rate_limit') return { ok: false, state: 'restricted', message: 'B 站暂时限制了访问，过一会儿再查。' }
      if (kind === 'verify') return { ok: false, state: 'verify', message: 'B 站要人工验证，请在手机 App 上处理。' }
      return { ok: false, state: 'unknown', message: messageOf(error, '暂时查不到，可能是网络问题，稍后再试。') }
    }
    const data = res && res.data && typeof res.data === 'object' ? res.data : {}
    if (res && res.code === -101) return { ok: false, state: 'login_required', message: `B 站 App 登录已失效，${BIND_HINT}` }
    if (res && res.code === 0 && data.isLogin === true) {
      const nickname = typeof data.uname === 'string' ? data.uname.slice(0, 40) : ''
      const uid = data.mid !== undefined && data.mid !== null ? String(data.mid) : ''
      return { ok: true, state: 'ok', message: nickname ? `登录着，账号「${nickname}」。` : '登录着。', nickname, uid }
    }
    if (res && res.code === 0) return { ok: false, state: 'login_required', message: `没登录，${BIND_HINT}` }
    return { ok: false, state: 'unknown', message: `B 站返回 ${res ? res.code : '空'}，暂时判断不了。` }
  }

  async function verifyDouyin() {
    if (!(options.config && options.config.browserEnabled === true)) {
      const st = safeDouyinStatus()
      const known = mapDouyinState(st.state)
      return {
        ok: known === 'ok',
        state: known === 'ok' ? 'ok' : 'unknown',
        message: known === 'ok'
          ? '上次记录是登录着的（「抖音」页的「用本机浏览器」开关关着，没法现场去抖音确认）。'
          : '「抖音」页的「用本机浏览器」开关关着，没法去抖音确认。可以先点「扫码登录抖音」。',
      }
    }
    let st
    try {
      st = await sessions.check('抖音')
    } catch (error) {
      return { ok: false, state: 'unknown', message: messageOf(error, '暂时查不到抖音状态，稍后再试。') }
    }
    const state = mapDouyinState(st.state)
    if (state === 'ok') {
      await track(recordDouyinLogin(douyinAccountId()))
      return { ok: true, state: 'ok', message: '登录着。' }
    }
    if (state === 'verify') return { ok: false, state: 'verify', message: '抖音要人工验证，点「扫码登录抖音」后按提示处理。' }
    if (state === 'restricted') return { ok: false, state: 'restricted', message: '抖音暂时限制了访问，先别频繁检查，过一阵再试。' }
    return { ok: false, state: 'login_required', message: '没登录，点「扫码登录抖音」扫一下。' }
  }

  function safeDouyinStatus() {
    try { return sessions.status('抖音') || {} } catch { return {} }
  }

  /** v1.1：抖音需要人工验证时，把屏幕外的受管窗口挪回桌面。 */
  async function showLoginWindow(site) {
    const name = normalizeAccountSite(site)
    if (name !== 'douyin') return { ok: false, message: '只有抖音有登录窗口。' }
    if (typeof sessions.showWindow !== 'function') return { ok: false, message: '当前版本不支持。' }
    const r = await sessions.showWindow('抖音')
    return r.shown ? { ok: true } : { ok: false, message: '登录窗口已经关了，请重新点「扫码登录抖音」。' }
  }

  async function checkLogin(ticket) {
    const id = typeof ticket === 'string' ? ticket.trim() : ''
    if (!id) return { ok: false, state: 'error', message: '缺少登录票据。' }
    if (id.startsWith('app-')) {
      const r = await biliApp.checkBind(id)
      if (r?.state === 'done' && r.uid) {
        verifyCache.delete('bili')
        await upsertAccountRow('bili', { uid: String(r.uid), loggedInAt: clock.now() })
        emit('account.login', { site: 'bili', state: 'signedIn', uid: String(r.uid), at: clock.now() })
      }
      return r
    }
    if (id === 'douyin' || id === '抖音') {
      let st
      try {
        st = await sessions.check('抖音')
      } catch (error) {
        return { ok: false, state: 'error', message: messageOf(error, '检查抖音登录状态失败，请稍后再试。') }
      }
      const state = mapDouyinState(st.state)
      if (state === 'ok') await track(recordDouyinLogin(douyinAccountId()))
      let message
      if (state === 'ok') message = '已登录抖音。'
      else if (state === 'login_required') message = '请用抖音 App 扫下面的二维码。'
      else if (state === 'verify') message = '抖音要人工验证，点「在电脑上打开窗口」处理。'
      else if (state === 'restricted') message = '当前网络访问受限，暂不重试。'
    else if (state === 'unknown') message = '重启后还没去抖音看过，到「账号管理」点「检查登录状态」就知道了。'
      else message = '尚未登录抖音。'
      // v1.1：登录等待中把最新二维码带回去（二维码会过期刷新），面板轮询时跟着换图。
      let qr = ''
      let hint = ''
      if (state !== 'ok' && st.windowOpen && typeof sessions.loginQr === 'function') {
        try { const q = await sessions.loginQr('抖音'); qr = q.qr || ''; hint = q.hint || '' } catch { qr = '' }
      }
      if (hint === 'scanned') message = '扫到了，请在手机上点确认。'
      else if (hint === 'verify') message = '抖音要人工验证，点「在电脑上打开窗口」处理。'
      const waiting = state !== 'ok' && state !== 'restricted' && !!st.windowOpen
      return {
        ok: state === 'ok',
        site: 'douyin',
        state: waiting ? 'pending' : state,
        rawState: state,
        message,
        ...(qr ? { qr } : {}),
        ...(hint ? { hint } : {}),
        pending: st.pending ?? null,
        windowOpen: !!st.windowOpen,
      }
    }
    return { ok: false, state: 'error', message: '登录会话不存在或已结束，请重新打开登录入口。' }
  }

  // ── 忘记账号 ────────────────────────────────────────────────────────────────
  async function forget(site, uid) {
    const name = normalizeAccountSite(site)
    if (!name) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
    let id = ''
    if (typeof uid === 'string') id = uid.trim()
    else if (typeof uid === 'number' && Number.isFinite(uid)) id = String(uid)
    if (name === 'bili') {
      if (!/^\d{1,32}$/.test(id)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的 B 站账号 UID')
      return biliProvider.forget(id)
    }
    try {
      await sessions.clear('抖音', true)
    } catch (error) {
      throw mapBrowserError(error)
    }
    await removeAccountRows('douyin', id)
    const wasSelected = local.douyin === id || (id && cfgString('douyinUid') === id)
    if (local.douyin === id) local.douyin = ''
    if (wasSelected) await patchConfig({ douyinUid: '' })
    blockedSent.delete('douyin')
    lastState.delete('抖音')
    emit('account.status', { site: 'douyin', state: 'removed', uid: id, at: clock.now() })
  }

  // ── 受管浏览器读取（仅抖音）──────────────────────────────────────────────────
  async function withPage(site, read, signal, onBlocked) {
    const raw = typeof site === 'string' ? site.trim() : ''
    let siteName = ''
    if (isSite(raw)) siteName = raw
    else if (raw.toLowerCase() === 'douyin') siteName = '抖音'
    else if (normalizeAccountSite(raw) === 'bili') {
      throw new PlatformError('unsupported', 'B 站不通过受管浏览器读取，请使用 B 站账号接口。')
    } else {
      throw new FishError(ERROR_CODES.INVALID_INPUT, '未知信息平台')
    }
    if (typeof read !== 'function') throw new FishError(ERROR_CODES.INVALID_INPUT, '读取回调必须是函数')
    let blockedNotified = false
    const notifyBlocked = (state) => {
      if (blockedNotified) return
      blockedNotified = true
      try { if (typeof onBlocked === 'function') onBlocked(state) } catch {}
    }
    try {
      const value = await sessions.withPage(siteName, read, signal, notifyBlocked)
      if (siteName === '抖音') {
        const st = sessions.status('抖音')
        if (st.state === 'signedIn') await track(recordDouyinLogin(douyinAccountId()))
      }
      return value
    } catch (error) {
      if (error instanceof PlatformError && (error.kind === 'login' || error.kind === 'verify' || error.kind === 'restricted')) {
        if (!blockedNotified) notifyBlocked(error.kind)
      }
      throw error
    }
  }

  // ── 释放 ────────────────────────────────────────────────────────────────────
  async function dispose() {
    if (disposing) return disposing
    disposing = (async () => {
      try { await sessions.dispose() } catch {}
      blockedSent.clear()
      lastState.clear()
    })()
      .catch(() => {})
      .finally(() => { disposing = null })
    return disposing
  }

  const accounts = {
    register,
    list,
    status,
    select,
    openLogin,
    cancelLogin,
    checkLogin,
    verifyLogin,
    showLoginWindow,
    forget,
    withPage,
    dispose,
    robotKey,
    accountId,
    biliRequest,
    biliApp,
    bilibili: biliProvider,
    profileDirFor: (site) =>
      profileDirFor(site, { profileRoot: options.profileRoot, config: options.config, dataDir: options.dataDir, ctx }),
    profileRootOf: () => profileRootOf({ profileRoot: options.profileRoot, config: options.config, dataDir: options.dataDir, ctx }),
  }
  return accounts
}
