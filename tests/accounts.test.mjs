/**
 * W1 accounts 离线测试（A01/A02/E08）。
 * 全部用临时目录/假 backend/假 puppeteer/假 fetch；不联网、不读真实账号目录或 cookie。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAccounts, normalizeAccountSite, profileDirFor, profileRootOf, desktopAvailable } from '../lib/accounts/index.mjs'
import { createBrowserSessions, AccountRequired, reasons, OFFSCREEN_ARGS } from '../lib/accounts/browser.mjs'
import { createBilibiliProvider } from '../lib/accounts/bilibili.mjs'
import { createBiliWeb, wbiSign, wbiMixin, csrfFromCookie, BILI_MIX, defaultBiliAccountDir } from '../lib/accounts/bili-web.mjs'
import { sites, checkOrigin, assertSite } from '../lib/accounts/sites.mjs'
import { configModule, schema } from '../lib/accounts/schema.mjs'
import { createBus } from '../lib/core/bus.mjs'
import { openStore } from '../lib/store/index.mjs'
import { ERROR_CODES, FishError, PlatformError } from '../lib/core/errors.mjs'
import { fakeClock, tempDir, fakeCtx } from './helpers/fakes.mjs'

// ───────────────────────────── 夹具 ─────────────────────────────

function waitUntil(fn, tries = 100) {
  return (async () => {
    for (let i = 0; i < tries; i += 1) {
      if (fn()) return true
      await new Promise((resolve) => setTimeout(resolve, 0))
    }
    return false
  })()
}

function createFakeDouyin(options = {}) {
  const ps = {
    url: 'https://www.douyin.com/',
    pageState: options.pageState || 'signedIn',
    httpStatus: 200,
    goto: [],
    clicks: [],
    focused: [],
    typed: [],
    keyboardTyped: [],
    scrolls: [],
    cdpCalls: [],
    cdpDetached: 0,
    brings: 0,
    prepareClicks: 0,
    zeroArgCalls: 0,
    zeroArgResult: undefined,
    evalResult: undefined,
    waitFail: false,
    video: null,
    log: [],
    listeners: new Map(),
  }
  const page = {
    url: () => ps.url,
    goto: async (url, gotoOptions) => {
      ps.goto.push({ url, options: gotoOptions })
      ps.url = url
      return { status: () => ps.httpStatus }
    },
    evaluate: async (script, ...args) => {
      if (typeof script === 'function') {
        if (args.length >= 1) return typeof ps.pageState === 'function' ? ps.pageState() : ps.pageState
        ps.zeroArgCalls += 1
        return ps.zeroArgResult
      }
      if (typeof script === 'string') {
        if (script.startsWith('(function (sel)')) {
          ps.scrolls.push(script)
          ps.log.push('scroll')
          return true
        }
        if (script === 'PING') return ps.evalResult !== undefined ? ps.evalResult : 'pong'
        if (script === 'WAIT_STATE') return typeof ps.pageState === 'function' ? ps.pageState() : ps.pageState
      }
      return undefined
    },
    click: async (selector) => {
      ps.clicks.push(selector)
      ps.log.push('click:' + selector)
    },
    focus: async (selector) => {
      ps.focused.push(selector)
    },
    type: async (selector, text) => {
      ps.typed.push([selector, text])
    },
    keyboard: {
      type: async (text) => {
        ps.keyboardTyped.push(text)
      },
    },
    createCDPSession: async () => ({
      send: async (method, params) => {
        ps.cdpCalls.push([method, params])
      },
      detach: async () => {
        ps.cdpDetached += 1
      },
    }),
    waitForSelector: async (selector, waitOptions) => {
      if (ps.waitFail) throw new Error('timeout waiting for selector')
      return { selector, waitOptions }
    },
    $: async (selector) => (selector === 'video' ? ps.video : null),
    isClosed: () => false,
    once: () => {},
    on: (event, fn) => {
      if (!ps.listeners.has(event)) ps.listeners.set(event, new Set())
      ps.listeners.get(event).add(fn)
    },
    off: (event, fn) => {
      if (ps.listeners.has(event)) ps.listeners.get(event).delete(fn)
    },
    bringToFront: async () => {
      ps.brings += 1
    },
  }
  const launchOptions = []
  const browsers = []
  const puppeteer = {
    launch: async (opts) => {
      launchOptions.push(opts)
      // 模拟真实 puppeteer 建立受管资料目录（临时目录内，不碰真实数据）
      try {
        if (opts.userDataDir) {
          mkdirSync(opts.userDataDir, { recursive: true })
          writeFileSync(join(opts.userDataDir, 'Cookies'), 'fake-cookis-only', 'utf8')
        }
      } catch {}
      const bs = { closeCalls: 0 }
      const browser = {
        pages: async () => [page],
        newPage: async () => page,
        close: async () => {
          bs.closeCalls += 1
        },
        once: () => {},
      }
      browsers.push({ browser, bs })
      return browser
    },
    touch: () => {},
  }
  const emit = (event, payload) => {
    for (const fn of [...(ps.listeners.get(event) || [])]) fn(payload)
  }
  return { page, ps, puppeteer, launchOptions, browsers, emit }
}

function gateDelay(clock) {
  const gates = []
  const delay = (ms, signal) =>
    new Promise((resolve, reject) => {
      if (signal && signal.aborted) {
        const error = new Error('aborted')
        error.name = 'AbortError'
        reject(error)
        return
      }
      gates.push({
        ms,
        resolve: () => {
          clock.advance(ms)
          resolve()
        },
      })
    })
  delay.size = () => gates.length
  delay.next = () => {
    const gate = gates.shift()
    if (!gate) throw new Error('没有待放行的等待')
    gate.resolve()
  }
  return delay
}

function fakeBackend(options = {}) {
  const state = {
    uids: [...(options.uids || ['1001'])],
    scanRequests: [],
    cancelled: [],
    forgotten: [],
    signCalls: [],
    scans: new Map(),
    failStatus: false,
    statusCalls: 0,
  }
  const provider = {
    accounts: () => [...state.uids],
    account(uid) {
      return {
        uid,
        comments: { create: async () => ({}) },
        messages: { sendText: async () => ({}) },
        internal(action, params) {
          state.signCalls.push([action, params])
          if (action === 'getWbiSignature') return { wts: '1700000000', w_rid: 'abc123' }
          throw new Error('未知的哔哩哔哩 API ' + action)
        },
      }
    },
  }
  const backend = {
    provider,
    profileRoot: join(tempDir(), 'unused-profile-root'),
    async forget(uid) {
      state.forgotten.push(uid)
      state.uids = state.uids.filter((u) => u !== uid)
    },
    startScan(requestId) {
      state.scanRequests.push(requestId)
      const ticket = 'ticket-' + state.scanRequests.length
      const phases = options.scanPhases || [{ phase: 'waiting' }]
      state.scans.set(ticket, { phases: [...phases], i: 0 })
      return ticket
    },
    async status(ticket) {
      state.statusCalls += 1
      const scan = state.scans.get(ticket)
      let phase = null
      if (scan) {
        phase = scan.phases[Math.min(scan.i, scan.phases.length - 1)]
        scan.i += 1
      }
      if (state.failStatus) throw new Error('backend status failed')
      if (!scan) return { phase: 'expired' }
      if (typeof phase === 'function') return phase()
      return phase
    },
    async cancel(ticket) {
      state.cancelled.push(ticket)
      state.scans.delete(ticket)
    },
  }
  return { backend, state, provider }
}

function makeAccounts({ backendState, accountDir, fetch, config, ...rest } = {}) {
  const clock = fakeClock()
  const dir = tempDir()
  const ctx = fakeCtx({ dataDir: () => dir })
  const accounts = createAccounts({
    ctx,
    config: config || {},
    clock,
    fetch,
    biliAccountDir: accountDir,
    ...rest,
  })
  return { accounts, ctx, clock, dir }
}

function writeCookie(accountDir, uid, cookie) {
  writeFileSync(join(accountDir, uid + '.json'), JSON.stringify({ cookie }), 'utf8')
}

// ───────────────────────────── 配置与形状 ─────────────────────────────

test('accounts schema 四键与默认值不变（configModule=accounts）', () => {
  assert.equal(configModule, 'accounts')
  const node = (kind) => {
    const n = { kind, value: undefined, label: '' }
    n.default = (v) => {
      n.value = v
      return n
    }
    n.title = (t) => {
      n.label = t
      return n
    }
    return n
  }
  const defs = schema({ string: () => node('string'), boolean: () => node('boolean') })
  assert.deepEqual(Object.keys(defs), ['accountUid', 'douyinUid', 'browserEnabled', 'profileRoot'])
  assert.equal(defs.accountUid.value, '')
  assert.equal(defs.douyinUid.value, '')
  assert.equal(defs.browserEnabled.value, false)
  assert.equal(defs.profileRoot.value, '')
  assert.equal(defs.accountUid.kind, 'string')
  assert.equal(defs.browserEnabled.kind, 'boolean')
})

test('三个工厂空参构造不抛、不碰盘、形状完整', () => {
  const accounts = createAccounts({})
  for (const name of ['register', 'list', 'status', 'select', 'openLogin', 'cancelLogin', 'checkLogin', 'forget', 'withPage', 'dispose', 'robotKey', 'accountId', 'biliRequest', 'profileDirFor']) {
    assert.equal(typeof accounts[name], 'function', 'accounts.' + name)
  }
  const sessions = createBrowserSessions({})
  for (const name of ['status', 'withPage', 'check', 'openLogin', 'clear', 'dispose']) {
    assert.equal(typeof sessions[name], 'function', 'sessions.' + name)
  }
  const provider = createBilibiliProvider({})
  for (const name of ['accounts', 'account', 'forget']) assert.equal(typeof provider[name], 'function')
  assert.deepEqual(provider.accounts(), [])
  assert.equal(typeof createBiliWeb({}).biliRequest, 'function')
})

test('站点键归一与 profileDirFor/profileRootOf/desktopAvailable 规则', () => {
  assert.equal(normalizeAccountSite('bili'), 'bili')
  assert.equal(normalizeAccountSite('B站'), 'bili')
  assert.equal(normalizeAccountSite('哔哩哔哩'), 'bili')
  assert.equal(normalizeAccountSite('douyin'), 'douyin')
  assert.equal(normalizeAccountSite('抖音'), 'douyin')
  assert.equal(normalizeAccountSite('小红书'), '')
  assert.equal(normalizeAccountSite(null), '')

  const root = join(tempDir(), 'profiles-root')
  assert.equal(profileDirFor('抖音', { config: { profileRoot: root } }), join(root, '抖音'))
  assert.equal(profileDirFor('抖音', { profileRoot: join(root, 'injected') }), join(root, 'injected', '抖音'))
  const dataDir = tempDir()
  assert.equal(profileRootOf({ dataDir }), join(dataDir, 'browser'))
  assert.equal(profileDirFor('抖音', { dataDir }), join(dataDir, 'browser', '抖音'))
  assert.equal(profileDirFor('小红书', { dataDir }), join(dataDir, 'browser', '小红书'))
  const ctx = fakeCtx({ dataDir: () => dataDir })
  assert.equal(profileDirFor('抖音', { ctx }), join(dataDir, 'browser', '抖音'))
  assert.throws(() => profileDirFor('不存在', { dataDir }), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  assert.throws(() => profileDirFor('抖音', {}), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_CONFIGURED)

  assert.equal(desktopAvailable({}, 'linux'), false)
  assert.equal(desktopAvailable({ DISPLAY: ':0' }, 'linux'), true)
  assert.equal(desktopAvailable({ WAYLAND_DISPLAY: 'wayland-0' }, 'linux'), true)
  assert.equal(desktopAvailable({}, 'win32'), true)
})

test('站点元数据与站外拦截（只允许同源 https）', () => {
  assert.deepEqual(Object.keys(sites), ['抖音', '小红书', '小黑盒', '红果短剧'])
  assert.equal(sites['抖音'].home, 'https://www.douyin.com/')
  // 首页顶栏头像是登录判据（短信验证后回到首页也要认出已登录）
  assert.match(sites['抖音'].profile, /#douyin-header a\[href\*="\/user\/self"\] img/)
  assert.match(sites['抖音'].profile, /live-avatar/)
  assert.ok(checkOrigin('抖音', 'https://www.douyin.com/user/abc?x=1'))
  for (const bad of [
    'https://www.douyin.com.evil.invalid/',
    'http://www.douyin.com/',
    'https://user@www.douyin.com/',
    'https://user:secret@www.douyin.com/',
    'https://www.douyin.com:8443/',
    'file:///etc/passwd',
    'not a url',
    '',
  ]) {
    assert.throws(
      () => checkOrigin('抖音', bad),
      (e) => e instanceof PlatformError && e.kind === 'unsupported' && e.code === ERROR_CODES.PLATFORM_UNSUPPORTED && /站外/.test(e.message),
      '应拒绝 ' + bad,
    )
  }
  assert.throws(() => checkOrigin('小红书', 'https://www.douyin.com/'), (e) => e instanceof PlatformError && /站外/.test(e.message))
  assert.throws(() => assertSite('不存在'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  assert.doesNotThrow(() => assertSite('抖音'))
})

// ───────────────────────────── 注册与让位 ─────────────────────────────

test('register 正常路径 provide 两个服务并注册 bilibili.accounts 动态候选项', () => {
  const fb = fakeBackend({ uids: ['1001', '1002'] })
  const base = fakeCtx({ createPlatformAccountBackend: () => fb.backend })
  const calls = []
  const schemaCalls = []
  const fakeSchemaApi = {
    set(key, fn) {
      schemaCalls.push([key, fn])
    },
    const(value) {
      return {
        value,
        title(text) {
          return { value, label: text }
        },
      }
    },
    union(items) {
      return { kind: 'union', items }
    },
  }
  const ctx = {
    ...base,
    schema: fakeSchemaApi,
    provide(name, impl) {
      calls.push(name)
      return base.provide(name, impl)
    },
  }
  const accounts = createAccounts({ ctx, clock: fakeClock() })
  const r = accounts.register(ctx)
  assert.deepEqual(r, { provided: true })
  assert.deepEqual(calls, ['bilibili', 'platform-accounts'])
  const provider = ctx.get('bilibili')
  assert.deepEqual(provider.accounts(), ['1001', '1002'])
  assert.equal(typeof provider.biliRequest, 'function')
  const pa = ctx.get('platform-accounts')
  assert.equal(pa.bilibili(), provider)
  for (const name of ['status', 'withPage', 'check', 'openLogin', 'clear']) assert.equal(typeof pa[name], 'function')
  assert.equal(schemaCalls.length, 1)
  assert.equal(schemaCalls[0][0], 'bilibili.accounts')
  const field = schemaCalls[0][1]()
  assert.equal(field.kind, 'union')
  assert.equal(field.items.length, 3)
  assert.equal(field.items[0].value, '')
  assert.ok(field.items[0].label.length > 0)
  assert.equal(field.items[1].value, '1001')
  assert.equal(field.items[1].label, 'UID 1001')
  assert.equal(field.items[2].value, '1002')

  // 重复 register 不重复 provide
  const r2 = accounts.register(ctx)
  assert.deepEqual(r2, { provided: true })
  assert.equal(calls.length, 2)
  assert.equal(schemaCalls.length, 1)
})

test('register 让位：缺 factory / 已有 platform-accounts / 已有 bilibili；各自独立判断、已存在的不覆盖', () => {
  const plain = fakeCtx()
  const a1 = createAccounts({ ctx: plain, clock: fakeClock() })
  const r1 = a1.register(plain)
  assert.equal(r1.provided, false)
  assert.match(r1.reason, /createPlatformAccountBackend/)
  assert.equal(plain.__provided.size, 0)

  const fb = fakeBackend()
  let factoryCalls = 0
  const base = fakeCtx({
    createPlatformAccountBackend: () => {
      factoryCalls += 1
      return fb.backend
    },
  })
  const withPa = fakeCtx({ createPlatformAccountBackend: base.createPlatformAccountBackend })
  withPa.provide('platform-accounts', { marker: true })
  const a2 = createAccounts({ ctx: withPa, clock: fakeClock() })
  const r2 = a2.register(withPa)
  assert.equal(r2.provided, true)
  assert.deepEqual(r2.skipped, ['platform-accounts'])
  assert.equal(typeof withPa.get('bilibili')?.accounts, 'function', 'platform-accounts 已被别人提供，不影响我们提供 bilibili')
  assert.equal(factoryCalls, 1)
  assert.equal(withPa.get('platform-accounts').marker, true)

  const withBili = fakeCtx({ createPlatformAccountBackend: base.createPlatformAccountBackend })
  withBili.provide('bilibili', { marker: 'existing' })
  const a3 = createAccounts({ ctx: withBili, clock: fakeClock() })
  const r3 = a3.register(withBili)
  assert.equal(r3.provided, true)
  assert.deepEqual(r3.skipped, ['bilibili'])
  assert.equal(typeof withBili.get('platform-accounts')?.status, 'function', 'bilibili 已被别人提供，不影响我们提供 platform-accounts')
  assert.equal(withBili.get('bilibili').marker, 'existing')
  const factoryCallsBeforeBoth = factoryCalls

  // 两个服务都已被别人提供：两项都让位，不调用 factory，不覆盖。
  const both = fakeCtx({ createPlatformAccountBackend: base.createPlatformAccountBackend })
  both.provide('platform-accounts', { marker: 'pa' })
  both.provide('bilibili', { marker: 'bl' })
  const a6 = createAccounts({ ctx: both, clock: fakeClock() })
  const r6 = a6.register(both)
  assert.equal(r6.provided, false)
  assert.equal(r6.reason, 'accounts-exist')
  assert.equal(both.get('platform-accounts').marker, 'pa')
  assert.equal(both.get('bilibili').marker, 'bl')
  assert.equal(factoryCalls, factoryCallsBeforeBoth)

  const broken = fakeCtx({
    createPlatformAccountBackend: () => {
      throw new Error('boom')
    },
  })
  const a4 = createAccounts({ ctx: broken, clock: fakeClock() })
  const r4 = a4.register(broken)
  assert.equal(r4.provided, false)
  assert.match(r4.reason, /backend/)
  assert.equal(broken.__provided.size, 0)

  // 没有 schema 也不抛
  const okBase = fakeCtx({ createPlatformAccountBackend: () => fakeBackend().backend })
  const a5 = createAccounts({ ctx: okBase, clock: fakeClock() })
  assert.deepEqual(a5.register(okBase), { provided: true })
})

test('register 让位后重试：provide 中途失败可下次重试，只补失败的那一项、不重复 provide 已成功的', () => {
  const fb = fakeBackend()
  const calls = []
  let failOnce = true
  const ctx = fakeCtx({
    createPlatformAccountBackend: () => fb.backend,
    provide(name, impl) {
      calls.push(name)
      if (name === 'platform-accounts' && failOnce) {
        failOnce = false
        throw new Error('simulated provide failure')
      }
      ctx.__provided.set(name, impl)
      return () => ctx.__provided.delete(name)
    },
  })
  const accounts = createAccounts({ ctx, clock: fakeClock() })
  const first = accounts.register(ctx)
  assert.equal(first.provided, false)
  assert.equal(first.reason, 'provide-failed')
  assert.deepEqual(calls, ['bilibili', 'platform-accounts'])
  const biliFirst = ctx.get('bilibili')
  assert.equal(typeof biliFirst?.accounts, 'function', '第一步已成功的 bilibili 保留')
  assert.equal(ctx.get('platform-accounts'), null)

  const second = accounts.register(ctx)
  assert.equal(second.provided, true, '不能因为 bilibili 已存在就永远跳过 platform-accounts')
  assert.deepEqual(second.skipped, ['bilibili'])
  assert.deepEqual(calls, ['bilibili', 'platform-accounts', 'platform-accounts'], '重试只补失败项')
  assert.equal(ctx.get('bilibili'), biliFirst, '已成功的不被重复 provide 覆盖')
  assert.equal(typeof ctx.get('platform-accounts')?.status, 'function')
  assert.equal(typeof ctx.get('platform-accounts')?.withPage, 'function')

  const third = accounts.register(ctx)
  assert.equal(third.provided, true)
  assert.deepEqual(calls, ['bilibili', 'platform-accounts', 'platform-accounts'], '成功后幂等，不再 provide')
})

// ───────────────────────────── B 站 provider ─────────────────────────────

test('B 站 provider：accounts/account/forget 与明确错误', async () => {
  const empty = createBilibiliProvider({})
  assert.deepEqual(empty.accounts(), [])
  assert.throws(() => empty.account('1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_CONFIGURED)
  await assert.rejects(() => empty.forget('1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_CONFIGURED)

  const fb = fakeBackend({ uids: ['1001', '1002'] })
  let current = null
  const provider = createBilibiliProvider({ getBackend: () => current })
  assert.deepEqual(provider.accounts(), [])
  current = fb.backend
  assert.deepEqual(provider.accounts(), ['1001', '1002'])
  const acct = provider.account('1002')
  assert.equal(typeof acct.internal, 'function')
  assert.equal(typeof acct.comments.create, 'function')
  assert.equal(acct.uid, '1002')
  assert.throws(() => provider.account('9999'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND)
  assert.throws(() => provider.account('abc'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await provider.forget('1001')
  assert.deepEqual(fb.state.forgotten, ['1001'])
  assert.deepEqual(provider.accounts(), ['1002'])
  await assert.rejects(() => provider.forget('1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND)
})

// ───────────────────────────── B 站账号流程 ─────────────────────────────

test('B 站账号：list/status/select 写 config.accountUid 与 store 元数据；多账号需选择', async () => {
  const fb = fakeBackend({ uids: ['1001', '1002'] })
  const clock = fakeClock()
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const store = openStore({ file, clock })
  await store.load()
  const bus = createBus()
  const patches = []
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend, dataDir: () => dir, updateConfig: async (p) => patches.push(p) })
  const accounts = createAccounts({ ctx, config: {}, clock, bus, store })
  assert.deepEqual(accounts.register(ctx), { provided: true })

  assert.deepEqual(await accounts.list(), [
    { site: 'bili', uid: '1001' },
    { site: 'bili', uid: '1002' },
  ])
  const before = accounts.status('bili')
  assert.equal(before.site, 'bili')
  assert.equal(before.state, 'not_configured')
  assert.equal(before.uid, '')
  assert.match(before.message, /选择/)
  assert.equal(typeof before.updatedAt, 'number')
  assert.equal(accounts.accountId('bili'), '')

  await accounts.select('bili', '1002')
  assert.deepEqual(patches, [{ accountUid: '1002' }])
  assert.equal(accounts.accountId('bili'), '1002')
  assert.equal(accounts.status('bili').state, 'ok')
  assert.equal(accounts.status('bili').uid, '1002')
  const snap = store.snapshot()
  assert.ok(snap.accounts.bili.some((r) => r.uid === '1002'))
  assert.deepEqual(snap.accounts.douyin, [])
  assert.equal(existsSync(file), true)

  await assert.rejects(() => accounts.select('bili', 'abc'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.select('bili', '9999'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND)
  await assert.rejects(() => accounts.select('weibo', '1'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.select('bili', ''), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await store.close()
})

test('B 站扫码状态机：pending→done（只发一次 account.login）→取消；失败/过期/抛错不炸', async () => {
  const fb = fakeBackend({
    uids: ['1001'],
    scanPhases: [
      { phase: 'starting' },
      { phase: 'waiting', image: 'data:image/png;base64,AAA' },
      { phase: 'authorized' },
      () => {
        if (!fb.state.uids.includes('2002')) fb.state.uids.push('2002')
        return { phase: 'authorized', instance: '2002' }
      },
    ],
  })
  const clock = fakeClock()
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const bus = createBus()
  const loginEvents = []
  bus.on('account.login', (p) => loginEvents.push(p))
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend })
  const accounts = createAccounts({ ctx, clock, bus, store })
  accounts.register(ctx)

  const opened = await accounts.openLogin('bili')
  assert.equal(opened.site, 'bili')
  assert.equal(opened.state, 'pending')
  assert.equal(typeof opened.ticket, 'string')
  assert.match(fb.state.scanRequests[0], /^[0-9a-f]{32}$/)
  assert.ok(!/cookie|sessdata|csrf|buvid|jct/i.test(JSON.stringify(opened)))

  const s1 = await accounts.checkLogin(opened.ticket)
  assert.equal(s1.state, 'pending')
  assert.equal(s1.ok, true)
  assert.match(s1.message, /二维码/)
  const s2 = await accounts.checkLogin(opened.ticket)
  assert.equal(s2.state, 'pending')
  assert.equal(s2.qr, 'data:image/png;base64,AAA')
  const s3 = await accounts.checkLogin(opened.ticket)
  assert.equal(s3.state, 'pending')
  assert.match(s3.message, /保存/)
  const s4 = await accounts.checkLogin(opened.ticket)
  assert.equal(s4.ok, true)
  assert.equal(s4.state, 'done')
  assert.equal(s4.uid, '2002')
  assert.equal(loginEvents.length, 1)
  assert.deepEqual(loginEvents[0], { site: 'bili', state: 'signedIn', uid: '2002', at: clock.now() })
  const rows = store.snapshot().accounts.bili
  assert.ok(rows.some((r) => r.uid === '2002'))
  assert.ok((await accounts.list()).some((r) => r.site === 'bili' && r.uid === '2002'))
  // 重复查询不重复发事件
  const s5 = await accounts.checkLogin(opened.ticket)
  assert.equal(s5.state, 'done')
  assert.equal(loginEvents.length, 1)

  // 取消登录
  const cancelled = await accounts.cancelLogin(opened.ticket)
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'cancelled')
  assert.deepEqual(fb.state.cancelled, [opened.ticket])
  const gone = await accounts.checkLogin(opened.ticket)
  assert.equal(gone.ok, false)
  assert.equal(gone.state, 'error')
  assert.match(gone.message, /不存在/)
  const unknownCancel = await accounts.cancelLogin('nope')
  assert.equal(unknownCancel.ok, false)

  // 失败 / 过期 / 抛错：不抛，返回 {ok:false,state:'error',message}
  const fb2 = fakeBackend({
    uids: ['1001'],
    scanPhases: [{ phase: 'waiting' }, { phase: 'failed', message: '扫码被拒绝' }, { phase: 'waiting' }, { phase: 'expired' }],
  })
  const ctx2 = fakeCtx({ createPlatformAccountBackend: () => fb2.backend })
  const a2 = createAccounts({ ctx: ctx2, clock, store })
  a2.register(ctx2)
  const t1 = await a2.openLogin('bili')
  await a2.checkLogin(t1.ticket)
  const failed = await a2.checkLogin(t1.ticket)
  assert.equal(failed.ok, false)
  assert.equal(failed.state, 'error')
  assert.match(failed.message, /拒绝/)
  fb2.state.failStatus = true
  const threw = await a2.checkLogin(t1.ticket)
  assert.equal(threw.ok, false)
  assert.equal(threw.state, 'error')
  assert.match(threw.message, /失败/)
  fb2.state.failStatus = false
  const expired = await a2.checkLogin(t1.ticket)
  assert.equal(expired.ok, false)
  assert.equal(expired.state, 'error')
  assert.match(expired.message, /过期/)
  await store.close()
})

test('B 站 forget：调用 backend.forget、清元数据与选中；查无账号报 NOT_FOUND', async () => {
  const fb = fakeBackend({ uids: ['1001', '1002'] })
  const clock = fakeClock()
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const patches = []
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend, updateConfig: async (p) => patches.push(p) })
  const accounts = createAccounts({ ctx, clock, store })
  accounts.register(ctx)
  await accounts.select('bili', '1002')
  assert.equal(accounts.accountId('bili'), '1002')
  await accounts.forget('bili', '1002')
  assert.deepEqual(fb.state.forgotten, ['1002'])
  assert.deepEqual(await accounts.list(), [{ site: 'bili', uid: '1001' }])
  assert.ok(!store.snapshot().accounts.bili.some((r) => r.uid === '1002'))
  assert.equal(accounts.accountId('bili'), '1001')
  assert.ok(patches.some((p) => p.accountUid === ''))
  await assert.rejects(() => accounts.forget('bili', '1002'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND)
  await assert.rejects(() => accounts.forget('bili', 'x'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await store.close()
})

test('无 backend：openLogin 报 NOT_CONFIGURED、checkLogin 不抛；status 给出明确提示', async () => {
  const accounts = createAccounts({ clock: fakeClock() })
  const st = accounts.status('bili')
  assert.equal(st.state, 'unavailable')
  assert.ok(st.message.length > 0)
  await assert.rejects(() => accounts.openLogin('bili'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_CONFIGURED)
  const r = await accounts.checkLogin('some-ticket')
  assert.equal(r.ok, false)
  assert.equal(r.state, 'error')
  assert.ok(r.message.length > 0)
  const c = await accounts.cancelLogin('some-ticket')
  assert.equal(c.ok, false)
  assert.deepEqual(await accounts.list(), [])
  assert.throws(() => accounts.status('weibo'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

// ───────────────────────────── 受管浏览器：抖音 ─────────────────────────────

test('withPage 正常读：资料目录按 W15 规则、launch 选项、capabilities 与 PlatformPage 助手', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const clock = fakeClock()
  const dir = tempDir()
  const ctx = fakeCtx({ dataDir: () => dir })
  const bus = createBus()
  const events = []
  bus.on('account.login', (p) => events.push(p))
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const accounts = createAccounts({ ctx, clock, bus, store, puppeteer: d.puppeteer, navigateMs: 0 })
  const expectedDir = join(dir, 'browser', '抖音')
  assert.equal(accounts.profileDirFor('抖音'), expectedDir)
  assert.equal(accounts.profileRootOf(), join(dir, 'browser'))

  const out = await accounts.withPage('douyin', async (page) => {
    assert.equal(page.capabilities.url, true)
    assert.equal(page.capabilities.goto, true)
    assert.equal(page.capabilities.evaluate, true)
    assert.equal(page.capabilities.waitForSelector, true)
    assert.equal(page.capabilities.videoFrame, true)
    assert.equal(page.capabilities.click, true)
    assert.equal(page.capabilities.insertText, true)
    assert.equal(page.capabilities.type, true)
    assert.equal(page.capabilities.waitForResponse, true)
    assert.equal(page.url(), 'https://www.douyin.com/')

    // 真实点击前先 scrollIntoView
    await page.click('.editor')
    await page.insertText('你好，抖音')
    await page.type('.title', '标题')
    assert.equal(typeof page.evaluate, 'function')
    const value = await page.evaluate('PING')
    assert.equal(value, 'pong')

    // waitForResponse：忽略不匹配的，命中后返回状态/方法/文本/解析体
    const pending = page.waitForResponse('/api/comment', { timeoutMs: 500 })
    d.emit('response', { url: () => 'https://www.douyin.com/api/other', status: () => 200, request: () => ({ method: () => 'GET' }), text: async () => '{}' })
    d.emit('response', {
      url: () => 'https://www.douyin.com/api/comment/list?x=1',
      status: () => 200,
      request: () => ({ method: () => 'POST' }),
      text: async () => JSON.stringify({ ok: true, n: 1 }),
    })
    const response = await pending
    assert.equal(response.url, 'https://www.douyin.com/api/comment/list?x=1')
    assert.equal(response.status, 200)
    assert.equal(response.ok, true)
    assert.equal(response.method, 'POST')
    assert.equal(response.text, '{"ok":true,"n":1}')
    assert.deepEqual(response.body, { ok: true, n: 1 })
    return value
  })
  assert.equal(out, 'pong')
  assert.equal(d.launchOptions.length, 1)
  assert.equal(d.launchOptions[0].userDataDir, expectedDir)
  assert.equal(d.launchOptions[0].defaultViewport, null)
  assert.deepEqual(d.launchOptions[0].args, [...OFFSCREEN_ARGS])
  assert.deepEqual(d.launchOptions[0].ignoreDefaultArgs, ['--enable-automation'])
  assert.ok(OFFSCREEN_ARGS.includes('--disable-blink-features=AutomationControlled'))
  assert.equal(Object.values(d.launchOptions[0]).includes(true), false, '不能把受管窗口做成可见/无头以外的其他模式')
  // 点击/输入顺序与 CDP
  assert.equal(d.ps.clicks[0], '.editor')
  assert.equal(d.ps.scrolls.length >= 2, true)
  assert.ok(d.ps.log.indexOf('scroll') < d.ps.log.indexOf('click:.editor'))
  assert.deepEqual(d.ps.cdpCalls, [['Input.insertText', { text: '你好，抖音' }]])
  assert.equal(d.ps.cdpDetached, 1)
  assert.deepEqual(d.ps.focused, ['.title'])
  assert.deepEqual(d.ps.keyboardTyped, ['标题'])
  // 登录态已确认：写元数据 + 发一次 account.login
  const rows = await accounts.list()
  assert.deepEqual(rows, [{ site: 'douyin', uid: 'douyin-web' }])
  assert.equal(events.length, 1)
  assert.deepEqual(events[0], { site: 'douyin', state: 'signedIn', uid: 'douyin-web', at: clock.now() })
  assert.equal(accounts.status('douyin').state, 'ok')
  assert.equal(accounts.status('douyin').uid, 'douyin-web')
  assert.equal(accounts.accountId('douyin'), 'douyin-web')

  // 再次读取复用已有会话，不再 launch、不重复发登录事件
  const again = await accounts.withPage('抖音', async () => 'ok')
  assert.equal(again, 'ok')
  assert.equal(d.launchOptions.length, 1)
  assert.equal(events.length, 1)
  await accounts.dispose()
  assert.equal(d.browsers[0].bs.closeCalls, 1)
  await store.close()
})

test('挂着听：watchWs 单独开一个 CDP 会话盯 frontier-im；大二进制帧才算信号，心跳只记时间；断开后 alive=false；跳页每小时计数', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const handlers = new Map()
  const cdp = { connected: true, sends: [], detached: 0 }
  d.page.createCDPSession = async () => ({
    send: async (method) => { cdp.sends.push(method) },
    on: (ev, fn) => handlers.set(ev, fn),
    connection: () => (cdp.connected ? {} : undefined),
    detach: async () => { cdp.detached += 1 },
  })
  const fire = (ev, p) => handlers.get(ev)(p)
  const clock = fakeClock()
  const accounts = createAccounts({ ctx: fakeCtx({ dataDir: () => tempDir() }), clock, puppeteer: d.puppeteer, navigateMs: 0 })
  const w = await accounts.withPage('抖音', (page) => page.watchWs({ match: 'frontier-im', minBytes: 200 }))
  assert.deepEqual(cdp.sends, ['Network.enable'])
  assert.equal(w.alive, true)
  assert.equal(w.open, false, '装上之前的连接看不到')
  // 同一个浏览器会话只装一次
  assert.equal(await accounts.withPage('抖音', (page) => page.watchWs({ match: 'frontier-im', minBytes: 200 })), w)
  assert.equal(cdp.sends.length, 1)
  const heard = []
  w.on((t) => heard.push(t))
  fire('Network.webSocketCreated', { requestId: 'other', url: 'wss://example.douyin.com/live' })
  fire('Network.webSocketCreated', { requestId: 'im', url: 'wss://frontier-im.douyin.com/ws/v2?x=1' })
  assert.equal(w.open, true)
  clock.advance(1000)
  // 2 字节心跳：只更新 lastHeartbeatAt
  fire('Network.webSocketFrameReceived', { requestId: 'im', response: { opcode: 2, payloadData: 'AAA=' } })
  assert.equal(w.lastHeartbeatAt, clock.now())
  assert.equal(w.lastSignalAt, 0)
  // 别的连接上的大帧不算
  fire('Network.webSocketFrameReceived', { requestId: 'other', response: { opcode: 2, payloadData: 'A'.repeat(800) } })
  // 文本大帧也不算
  fire('Network.webSocketFrameReceived', { requestId: 'im', response: { opcode: 1, payloadData: 'A'.repeat(800) } })
  assert.equal(w.signals, 0)
  clock.advance(1000)
  fire('Network.webSocketFrameReceived', { requestId: 'im', response: { opcode: 2, payloadData: 'A'.repeat(800) } })
  assert.equal(w.signals, 1)
  assert.equal(w.lastSignalAt, clock.now())
  assert.deepEqual(heard, [clock.now()])
  fire('Network.webSocketClosed', { requestId: 'im' })
  assert.equal(w.open, false)
  cdp.connected = false
  assert.equal(w.alive, false, 'CDP 断开后不再算活着')
  // 普通读写不碰这个 CDP 会话：断开后再要会重新装一个
  cdp.connected = true
  // 跳页计数：每次 goto 都算，一小时滑动窗口
  const stats = await accounts.withPage('抖音', async (page) => {
    for (let i = 0; i < 3; i++) await page.goto('https://www.douyin.com/user/self')
    return page.navStats()
  })
  assert.equal(stats.count, 3)
  assert.equal(stats.limit, 20)
  assert.equal(stats.over, false)
  clock.advance(3600001)
  assert.equal(await accounts.withPage('抖音', async (page) => page.navStats().count), 0, '一小时前的不算')
  await accounts.dispose()
  assert.equal(cdp.detached >= 1, true, '关浏览器时把监听的 CDP 会话也断掉')
})

test('跳页到每小时上限：navStats.over=true（由调用方决定停掉主动跳页）', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const sessions = createBrowserSessions({ ctx: fakeCtx({ dataDir: () => tempDir() }), clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0, navLimitPerHour: 2 })
  const st = await sessions.withPage('抖音', async (page) => {
    await page.goto('https://www.douyin.com/user/self')
    await page.goto('https://www.douyin.com/user/self')
    return page.navStats()
  })
  assert.deepEqual(st, { count: 2, limit: 2, over: true })
  await sessions.dispose()
})

test('能力不足的页面：不挂载不支持的方法且 capabilities 为 false', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  for (const key of ['click', '$', 'keyboard', 'type', 'createCDPSession', 'target', 'on', 'off', 'waitForSelector', 'evaluate', 'goto', 'url']) {
    delete d.page[key]
  }
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  const caps = await accounts.withPage('抖音', async (page) => {
    assert.equal(typeof page.click, 'undefined')
    assert.equal(typeof page.insertText, 'undefined')
    assert.equal(typeof page.type, 'undefined')
    assert.equal(typeof page.waitForResponse, 'undefined')
    assert.equal(typeof page.waitForSelector, 'undefined')
    assert.equal(typeof page.videoFrame, 'undefined')
    assert.equal(typeof page.evaluate, 'undefined')
    assert.equal(typeof page.goto, 'undefined')
    assert.equal(typeof page.url, 'undefined')
    return { ...page.capabilities }
  })
  assert.deepEqual(caps, {
    url: false,
    goto: false,
    evaluate: false,
    waitForSelector: false,
    videoFrame: false,
    click: false,
    hover: false,
    insertText: false,
    type: false,
    waitForResponse: false,
  })
  await accounts.dispose()
})

test('部分能力：没有 CDP 但有键盘 → insertText 不挂载，type 走 keyboard.type', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  delete d.page.createCDPSession
  delete d.page.target
  delete d.page.type
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  const caps = await accounts.withPage('抖音', async (page) => {
    assert.equal(typeof page.insertText, 'undefined')
    assert.equal(page.capabilities.insertText, false)
    assert.equal(typeof page.type, 'function')
    await page.type('.title', 'abc')
    return { ...page.capabilities }
  })
  assert.equal(caps.insertText, false)
  assert.equal(caps.type, true)
  assert.equal(caps.click, true)
  assert.deepEqual(d.ps.keyboardTyped, ['abc'])
  await accounts.dispose()
})

test('videoFrame：可见时返回 base64 截图，不可见返回 undefined', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  let shotArgs = null
  d.ps.video = {
    screenshot: async (opts) => {
      shotArgs = opts
      return 'BASE64JPG'
    },
  }
  d.ps.zeroArgResult = true
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  const shot = await accounts.withPage('抖音', async (page) => page.videoFrame())
  assert.equal(shot, 'BASE64JPG')
  assert.deepEqual(shotArgs, { type: 'jpeg', quality: 75, encoding: 'base64' })
  d.ps.zeroArgResult = false
  const hidden = await accounts.withPage('抖音', async (page) => page.videoFrame())
  assert.equal(hidden, undefined)
  await accounts.dispose()
})

test('waitForResponse 超时与非法参数', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  await accounts.withPage('抖音', async (page) => {
    await assert.rejects(
      () => page.waitForResponse('/never', { timeoutMs: 20 }),
      (e) => e instanceof PlatformError && e.kind === 'timeout',
    )
    await assert.rejects(
      () => page.waitForResponse('', {}),
      (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT,
    )
    assert.equal(d.ps.listeners.get('response').size, 0, '超时/非法后要移除监听')
  })
  await accounts.dispose()
})

test('withPage 站点校验：未知站 INVALID_INPUT；bili/小红书 unsupported；桌面不可用不 launch', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  await assert.rejects(() => accounts.withPage('微博', async () => 1), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.withPage('bili', async () => 1), (e) => e instanceof PlatformError && e.code === ERROR_CODES.PLATFORM_UNSUPPORTED && /B 站/.test(e.message))
  await assert.rejects(() => accounts.withPage('小红书', async () => 1), (e) => e instanceof PlatformError && e.kind === 'unsupported')
  await assert.rejects(() => accounts.withPage('抖音', 'not a function'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  assert.equal(d.launchOptions.length, 0)

  const s = createBrowserSessions({ ctx: fakeCtx({ dataDir: () => tempDir() }), clock: fakeClock(), puppeteer: d.puppeteer, desktopAvailable: () => false, navigateMs: 0 })
  await assert.rejects(() => s.withPage('抖音', async () => 1), (e) => e instanceof PlatformError && /桌面/.test(e.message))
  assert.equal(d.launchOptions.length, 0)
  assert.equal(s.status('小红书').state, 'unknown')
  assert.throws(() => s.status('不存在'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('站外 goto 被拒（https 同源白名单）；错误文案含站外', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  for (const bad of ['https://www.douyin.com.evil.invalid/x', 'http://www.douyin.com/', 'https://q@www.douyin.com/', 'file:///x']) {
    await assert.rejects(
      () => accounts.withPage('抖音', async (page) => page.goto(bad)),
      (e) => e instanceof PlatformError && e.code === ERROR_CODES.PLATFORM_UNSUPPORTED && /站外/.test(e.message),
      '应拒绝 ' + bad,
    )
  }
  assert.equal(d.ps.goto.length, 0, '站外地址不能到达 page.goto')
  await accounts.dispose()
})

test('并发 withPage 抛 BUSY；read 抛错后释放锁', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  let release
  const gate = new Promise((resolve) => {
    release = resolve
  })
  let started = false
  const first = accounts.withPage('抖音', async () => {
    started = true
    return await gate
  })
  assert.equal(await waitUntil(() => started), true)
  await assert.rejects(() => accounts.withPage('抖音', async () => 'second'), (e) => e instanceof FishError && e.code === ERROR_CODES.BUSY)
  release('first')
  assert.equal(await first, 'first')

  await assert.rejects(
    () => accounts.withPage('抖音', async () => {
      throw new Error('reader boom')
    }),
    /reader boom/,
  )
  // 锁已释放，可以再次使用
  assert.equal(await accounts.withPage('抖音', async () => 'recovered'), 'recovered')
  await accounts.dispose()
})

test('登录态阻塞：withPage 等待人工登录，onBlocked 一次、account.blocked 一次、成功后 account.login', async () => {
  const d = createFakeDouyin({ pageState: 'login' })
  const clock = fakeClock()
  const delay = gateDelay(clock)
  const bus = createBus()
  const events = []
  bus.on('account.blocked', (p) => events.push(['blocked', p]))
  bus.on('account.login', (p) => events.push(['login', p]))
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const accounts = createAccounts({
    ctx,
    clock,
    bus,
    store,
    puppeteer: d.puppeteer,
    delay,
    desktopAvailable: () => true,
    navigateMs: 0,
    pollMs: 1500,
    loginWaitMs: 60000,
    stableMs: 1000,
  })
  const blocked = []
  const p = accounts.withPage('douyin', async (page) => page.evaluate('PING'), undefined, (state) => blocked.push(state))
  assert.equal(await waitUntil(() => delay.size() === 1), true)
  const during = accounts.status('douyin')
  assert.equal(during.state, 'login_required')
  assert.equal(during.pending, 'desktop')
  assert.equal(during.windowOpen, true)
  assert.deepEqual(blocked, ['login'])
  assert.equal(events.filter(([n]) => n === 'blocked').length, 1)
  const blockedEvent = events.find(([n]) => n === 'blocked')[1]
  assert.equal(blockedEvent.site, 'douyin')
  assert.equal(blockedEvent.state, 'login')
  assert.equal(typeof blockedEvent.at, 'number')
  assert.equal(during.retryAt, clock.now() + 3600000)

  // 模拟主人登录成功：稳定窗口 1000ms，轮询 1500ms → 连续两次 signedIn
  d.ps.pageState = 'signedIn'
  delay.next()
  assert.equal(await waitUntil(() => delay.size() === 1), true)
  delay.next()
  assert.equal(await p, 'pong')
  assert.deepEqual(blocked, ['login'], 'onBlocked 每次 withPage 只回调一次')
  const after = accounts.status('douyin')
  assert.equal(after.state, 'ok')
  assert.equal(after.pending, null)
  assert.equal(after.windowOpen, true)
  const loginEvents = events.filter(([n]) => n === 'login')
  assert.equal(loginEvents.length, 1)
  assert.equal(loginEvents[0][1].site, 'douyin')
  assert.equal(loginEvents[0][1].uid, 'douyin-web')
  assert.equal(loginEvents[0][1].state, 'signedIn')
  assert.equal(events.filter(([n]) => n === 'blocked').length, 1)
  assert.ok((await accounts.list()).some((r) => r.site === 'douyin' && r.uid === 'douyin-web'))
  await accounts.dispose()
  await store.close()
})

test('verify / restricted：阻塞类型、重试冷却与错误码', async () => {
  const clock = fakeClock()
  const d = createFakeDouyin({ pageState: 'verify' })
  const bus = createBus()
  const events = []
  bus.on('account.blocked', (p) => events.push(p))
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({
    ctx,
    clock,
    bus,
    puppeteer: d.puppeteer,
    navigateMs: 0,
    loginWaitMs: 3000,
    pollMs: 1500,
    stableMs: 1000,
    delay: async (ms) => {
      clock.advance(ms)
    },
  })
  const blocked = []
  await assert.rejects(
    () => accounts.withPage('抖音', async () => 'never', undefined, (s) => blocked.push(s)),
    (e) => e instanceof PlatformError && e.kind === 'verify' && e.code === ERROR_CODES.BLOCKED && e.state === 'verify',
  )
  assert.deepEqual(blocked, ['verify'])
  assert.equal(events.length, 1)
  assert.equal(events[0].state, 'verify')
  const st = accounts.status('douyin')
  assert.equal(st.state, 'verify')
  assert.equal(st.retryAt, st.updatedAt + 3600000)
  assert.equal(st.windowOpen, false, '超时后会话要关闭')

  const d2 = createFakeDouyin({ pageState: 'restricted' })
  const ctx2 = fakeCtx({ dataDir: () => tempDir() })
  const a2 = createAccounts({ ctx: ctx2, clock, puppeteer: d2.puppeteer, navigateMs: 0 })
  const blocked2 = []
  await assert.rejects(
    () => a2.withPage('抖音', async () => 'never', undefined, (s) => blocked2.push(s)),
    (e) => e instanceof PlatformError && e.kind === 'restricted' && e.code === ERROR_CODES.BLOCKED,
  )
  assert.deepEqual(blocked2, ['restricted'])
  const st2 = a2.status('douyin')
  assert.equal(st2.state, 'restricted')
  assert.equal(st2.retryAt, st2.updatedAt + 6 * 3600000)
  await accounts.dispose()
  await a2.dispose()
})

test('验证框一闪而过：等一会儿再看已经好了 → 不报验证、不暂停，读取照常完成', async () => {
  const clock = fakeClock()
  const d = createFakeDouyin({ pageState: 'verify' })
  const bus = createBus()
  const events = []
  bus.on('account.blocked', (p) => events.push(p))
  const waits = []
  const accounts = createAccounts({
    ctx: fakeCtx({ dataDir: () => tempDir() }),
    clock,
    bus,
    puppeteer: d.puppeteer,
    navigateMs: 0,
    verifyRecheckMs: 12000,
    delay: async (ms) => {
      waits.push(ms)
      clock.advance(ms)
      if (ms === 12000) d.ps.pageState = 'signedIn'
    },
  })
  const blocked = []
  assert.equal(await accounts.withPage('抖音', async (page) => page.evaluate('PING'), undefined, (s) => blocked.push(s)), 'pong')
  assert.ok(waits.includes(12000), '先等了一会儿再复看')
  assert.deepEqual(blocked, [])
  assert.equal(events.length, 0)
  assert.notEqual(accounts.status('douyin').state, 'verify')
  await accounts.dispose()
})

test('read 抛错但页面已掉登录：guard 成 AccountRequired 并通知 onBlocked', async () => {
  const d = createFakeDouyin({ pageState: 'login' })
  const clock = fakeClock()
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock, puppeteer: d.puppeteer, navigateMs: 0, loginWaitMs: 1 })
  const blocked = []
  await assert.rejects(
    () => accounts.withPage('抖音', async () => {
      throw new Error('page script failed')
    }, undefined, (s) => blocked.push(s)),
    (e) => e instanceof PlatformError && e.kind === 'login' && e.code === ERROR_CODES.BLOCKED,
  )
  assert.deepEqual(blocked, ['login'])
  await accounts.dispose()
})

test('openLogin 抖音：进入等待（pending=desktop），后台登录成功后发 account.login；checkLogin(douyin) 复用窗口并关闭', async () => {
  const d = createFakeDouyin({ pageState: 'login' })
  const clock = fakeClock()
  const delay = gateDelay(clock)
  const bus = createBus()
  const events = []
  bus.on('account.blocked', (p) => events.push(['blocked', p]))
  bus.on('account.login', (p) => events.push(['login', p]))
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock, bus, puppeteer: d.puppeteer, delay, desktopAvailable: () => true, navigateMs: 0, pollMs: 1500, loginWaitMs: 60000, stableMs: 1000 })
  const opened = await accounts.openLogin('douyin')
  assert.equal(opened.site, 'douyin')
  assert.equal(opened.state, 'pending')
  assert.equal(opened.pending, 'desktop')
  assert.equal(opened.windowOpen, true)
  assert.equal(d.ps.goto[0].url, 'https://www.douyin.com/')
  assert.equal(d.ps.brings, 0)
  assert.equal(await waitUntil(() => delay.size() === 1), true)
  const waiting = accounts.status('douyin')
  assert.equal(waiting.pending, 'desktop')
  assert.equal(waiting.state, 'login_required')
  assert.equal(events.filter(([n]) => n === 'blocked').length, 1)

  d.ps.pageState = 'signedIn'
  delay.next()
  assert.equal(await waitUntil(() => delay.size() === 1), true)
  delay.next()
  assert.equal(await waitUntil(() => accounts.status('douyin').state === 'ok'), true)
  const after = accounts.status('douyin')
  assert.equal(after.windowOpen, true)
  assert.equal(after.pending, null)
  assert.equal(events.filter(([n]) => n === 'login').length, 1)
  assert.equal(events.filter(([n]) => n === 'blocked').length, 1)

  // checkLogin('douyin') 复用已打开窗口，不再 launch，不关闭
  const launchesBefore = d.launchOptions.length
  const checked = await accounts.checkLogin('douyin')
  assert.equal(checked.ok, true)
  assert.equal(checked.state, 'ok')
  assert.equal(checked.windowOpen, true)
  assert.equal(d.launchOptions.length, launchesBefore)
  assert.equal(d.browsers[0].bs.closeCalls, 0)

  await accounts.dispose()
  assert.equal(d.browsers[0].bs.closeCalls, 1)
  assert.equal(accounts.status('douyin').windowOpen, false)
  await accounts.dispose()
  assert.equal(d.browsers[0].bs.closeCalls, 1)
})

test('checkLogin(douyin) 新开窗口检查后关闭；openLogin 登录窗口可被 cancelLogin 关闭', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const clock = fakeClock()
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const accounts = createAccounts({ ctx, clock, store, puppeteer: d.puppeteer, navigateMs: 0 })
  const r = await accounts.checkLogin('douyin')
  assert.equal(r.ok, true)
  assert.equal(r.state, 'ok')
  assert.equal(r.windowOpen, false)
  assert.equal(d.launchOptions.length, 1)
  assert.equal(d.browsers[0].bs.closeCalls, 1)
  assert.equal(d.ps.goto[0].url, 'https://www.douyin.com/')
  assert.ok((await accounts.list()).some((row) => row.site === 'douyin'))
  await accounts.dispose()
  await store.close()

  const d2 = createFakeDouyin({ pageState: 'login' })
  const clock2 = fakeClock()
  const delay = gateDelay(clock2)
  const ctx2 = fakeCtx({ dataDir: () => tempDir() })
  const a2 = createAccounts({ ctx: ctx2, clock: clock2, puppeteer: d2.puppeteer, delay, desktopAvailable: () => true, navigateMs: 0, pollMs: 1500, loginWaitMs: 60000 })
  await a2.openLogin('douyin')
  assert.equal(a2.status('douyin').windowOpen, true)
  const cancelled = await a2.cancelLogin('douyin')
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'cancelled')
  assert.equal(a2.status('douyin').windowOpen, false)
  await a2.dispose()
})

test('clear/forget 抖音：删资料目录、清元数据；dispose 幂等；ctx.on(dispose) 注册不抛', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const dir = tempDir()
  const clock = fakeClock()
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const bus = createBus()
  const statusEvents = []
  bus.on('account.status', (p) => statusEvents.push(p))
  let disposeHandlers = []
  const ctx = fakeCtx({
    dataDir: () => dir,
    on: (event, fn) => {
      if (event === 'dispose') disposeHandlers.push(fn)
    },
  })
  const accounts = createAccounts({ ctx, clock, bus, store, puppeteer: d.puppeteer, navigateMs: 0 })
  assert.equal(disposeHandlers.length, 1)
  await accounts.withPage('抖音', async () => 'ok')
  const profileDir = join(dir, 'browser', '抖音')
  assert.equal(existsSync(profileDir), true)
  assert.ok((await accounts.list()).some((r) => r.site === 'douyin'))
  await accounts.forget('douyin', 'douyin-web')
  assert.equal(existsSync(profileDir), false)
  assert.deepEqual(store.snapshot().accounts.douyin, [])
  assert.equal(accounts.status('douyin').state, 'unknown')
  assert.equal(accounts.status('douyin').windowOpen, false)
  assert.ok(statusEvents.some((p) => p.site === 'douyin' && p.state === 'removed'))
  // 再登录一次后走 dispose
  await accounts.withPage('抖音', async () => 'ok2')
  assert.ok((await accounts.list()).some((r) => r.site === 'douyin'))
  await accounts.dispose()
  assert.equal(d.browsers.length, 2)
  assert.equal(d.browsers[1].bs.closeCalls, 1)
  await accounts.dispose()
  assert.equal(d.browsers[1].bs.closeCalls, 1)
  // 通过 ctx.on('dispose') 注册的回调可调用
  await disposeHandlers[0]()
  await store.close()
})

test('withPage 透传 signal：预取消 signal 立即拒绝且不 launch', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, navigateMs: 0 })
  const controller = new AbortController()
  controller.abort()
  await assert.rejects(() => accounts.withPage('抖音', async () => 'x', controller.signal), (e) => e && (e.name === 'AbortError' || e.code === 'ABORT_ERR'))
  assert.equal(d.launchOptions.length, 0)
})

// ───────────────────────────── B 站 Web 请求 ─────────────────────────────

function makeBiliWebAccounts({ uids = ['1001', '1002'], cookie = 'SESSDATA=fake-sess; bili_jct=csrf123; buvid3=buvid-value', dir, selected } = {}) {
  const accountDir = dir || tempDir()
  const fb = fakeBackend({ uids })
  for (const uid of uids) writeCookie(accountDir, uid, cookie.replace('csrf123', 'csrf' + uid))
  const clock = fakeClock()
  const requests = []
  let nextResponse = { status: 200, body: JSON.stringify({ code: 0, message: '0', data: { ok: 1 } }) }
  const fetch = async (url, init) => {
    requests.push({ url, init })
    if (typeof nextResponse === 'function') return nextResponse(url, init)
    return { status: nextResponse.status, text: async () => nextResponse.body }
  }
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend, dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock, biliAccountDir: accountDir, fetch })
  assert.deepEqual(accounts.register(ctx), { provided: true })
  if (selected) return accounts.select('bili', selected).then(() => ({ accounts, fb, requests, clock, accountDir, setResponse: (r) => { nextResponse = r } }))
  return { accounts, fb, requests, clock, accountDir, setResponse: (r) => { nextResponse = r } }
}

test('biliRequest GET：query 拼 URL、Cookie/Referer/UA/redirect、返回完整 envelope（code!=0 不抛）', async () => {
  const { accounts, requests, setResponse } = await makeBiliWebAccounts({ selected: '1001' })
  const res = await accounts.biliRequest('/x/web-interface/nav', { mid: 42, empty: undefined, nil: null, name: 'a b&c' })
  assert.deepEqual(res, { code: 0, message: '0', data: { ok: 1 } })
  const req = requests[0]
  const url = new URL(req.url)
  assert.equal(url.origin, 'https://api.bilibili.com')
  assert.equal(url.pathname, '/x/web-interface/nav')
  assert.equal(url.searchParams.get('mid'), '42')
  assert.equal(url.searchParams.get('name'), 'a b&c')
  assert.equal(url.searchParams.has('empty'), false)
  assert.equal(url.searchParams.has('nil'), false)
  assert.equal(req.init.method, 'GET')
  assert.equal(req.init.redirect, 'error')
  assert.equal(req.init.body, undefined)
  assert.equal(req.init.headers.Cookie, 'SESSDATA=fake-sess; bili_jct=csrf1001; buvid3=buvid-value')
  assert.equal(req.init.headers.Referer, 'https://www.bilibili.com/')
  assert.match(req.init.headers['User-Agent'], /Mozilla\/5\.0/)
  assert.equal(req.init.headers['Content-Type'], undefined)
  assert.ok(!JSON.stringify(res).includes('SESSDATA'))
  assert.ok(!JSON.stringify(res).includes('csrf1001'))

  setResponse({ status: 200, body: JSON.stringify({ code: -101, message: '账号未登录', data: null }) })
  const failed = await accounts.biliRequest('/x/web-interface/nav', {})
  assert.equal(failed.code, -101)
  assert.equal(failed.message, '账号未登录')
  assert.equal(failed.data, null)
})

test('biliRequest POST：form 作 x-www-form-urlencoded body，自动补 csrf/csrf_token，已有不覆盖', async () => {
  const { accounts, requests } = await makeBiliWebAccounts({ selected: '1001' })
  await accounts.biliRequest('/x/web-interface/archive/like', { aid: 7 }, { method: 'POST', form: { aid: 9, like: 1 } })
  const req = requests[0]
  assert.equal(req.init.method, 'POST')
  assert.equal(req.init.headers['Content-Type'], 'application/x-www-form-urlencoded')
  const url = new URL(req.url)
  assert.equal(url.searchParams.get('aid'), '7', 'query 永远在 URL 上')
  const body = new URLSearchParams(req.init.body)
  assert.equal(body.get('aid'), '9')
  assert.equal(body.get('like'), '1')
  assert.equal(body.get('csrf'), 'csrf1001')
  assert.equal(body.get('csrf_token'), 'csrf1001')
  assert.equal(url.searchParams.has('like'), false)

  await accounts.biliRequest('/x/test', {}, { method: 'POST', form: { csrf: 'mine', csrf_token: 'mine-token', foo: 'bar baz' } })
  const body2 = new URLSearchParams(requests[1].init.body)
  assert.equal(body2.get('csrf'), 'mine')
  assert.equal(body2.get('csrf_token'), 'mine-token')
  assert.equal(body2.get('foo'), 'bar baz')
})

test('biliRequest 签名：signed=true 调 getWbiSignature({params}) 并加 wts/w_rid；签名失败抛 unavailable', async () => {
  const { accounts, fb, requests } = await makeBiliWebAccounts({ selected: '1001' })
  const res = await accounts.biliRequest('/x/web-interface/wbi/search/type', { keyword: '鱼', page: 2 }, { signed: true })
  assert.equal(res.code, 0)
  const url = new URL(requests[0].url)
  assert.equal(url.searchParams.get('wts'), '1700000000')
  assert.equal(url.searchParams.get('w_rid'), 'abc123')
  assert.equal(url.searchParams.get('keyword'), '鱼')
  assert.equal(url.searchParams.get('page'), '2')
  assert.equal(fb.state.signCalls.length, 1)
  assert.equal(fb.state.signCalls[0][0], 'getWbiSignature')
  assert.equal(fb.state.signCalls[0][1].params.keyword, '鱼')
  assert.equal(fb.state.signCalls[0][1].params.page, '2')
  assert.equal('wts' in fb.state.signCalls[0][1].params, false, '签名由 SDK 生成，原始 query 不含 wts')

  // 签名失败：unavailable 且文案不含 cookie
  const web = createBiliWeb({
    clock: fakeClock(),
    accountDir: tempDir(),
    fetch: async () => ({ status: 200, text: async () => '{"code":0,"data":{}}' }),
    getProvider: () => ({ account: () => ({ internal: async () => { throw new Error('sign boom') } }) }),
    getAccounts: () => ['1001'],
    getConfiguredUid: () => '1001',
  })
  writeCookie(web.resolveAccountDir(), '1001', 'SESSDATA=fake-sess; bili_jct=csrf123')
  await assert.rejects(
    () => web.biliRequest('/x/wbi', { a: 1 }, { signed: true }),
    (e) => e instanceof PlatformError && e.kind === 'unavailable' && /签名/.test(e.message) && !/SESSDATA|csrf/.test(e.message),
  )
})

test('biliRequest 选号：显式 accountUid 优先、单账号自动、多账号未选报错、离线报错', async () => {
  const { accounts, requests } = await makeBiliWebAccounts({ selected: '1001' })
  await accounts.biliRequest('/x/a', {}, { accountUid: '1002' })
  assert.match(requests[0].init.headers.Cookie, /bili_jct=csrf1002/)
  await assert.rejects(
    () => accounts.biliRequest('/x/a', {}, { accountUid: '9999' }),
    (e) => e instanceof PlatformError && e.kind === 'auth' && /离线/.test(e.message),
  )
  const fbMulti = fakeBackend({ uids: ['1001', '1002'] })
  const ctx2 = fakeCtx({ createPlatformAccountBackend: () => fbMulti.backend })
  const multi = createAccounts({ ctx: ctx2, clock: fakeClock(), biliAccountDir: tempDir(), fetch: async () => ({ status: 200, text: async () => '{"code":0}' }) })
  multi.register(ctx2)
  await assert.rejects(() => multi.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'auth' && /选择/.test(e.message))

  const singleDir = tempDir()
  writeCookie(singleDir, '1001', 'SESSDATA=single; bili_jct=csrf1001')
  const fbSingle = fakeBackend({ uids: ['1001'] })
  const ctx3 = fakeCtx({ createPlatformAccountBackend: () => fbSingle.backend })
  const single = createAccounts({ ctx: ctx3, clock: fakeClock(), biliAccountDir: singleDir, fetch: async () => ({ status: 200, text: async () => '{"code":0,"message":"ok","data":null}' }) })
  single.register(ctx3)
  const res = await single.biliRequest('/x/a', {})
  assert.equal(res.code, 0)
  assert.equal(single.accountId('bili'), '1001')
})

test('biliRequest 凭据错误：缺文件/坏 JSON/缺 CSRF；错误文案不含 cookie', async () => {
  const dir = tempDir()
  const fb = fakeBackend({ uids: ['1001'] })
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend })
  const accounts = createAccounts({ ctx, clock: fakeClock(), biliAccountDir: dir, fetch: async () => ({ status: 200, text: async () => '{"code":0}' }) })
  accounts.register(ctx)
  await assert.rejects(
    () => accounts.biliRequest('/x/a', {}),
    (e) => e instanceof PlatformError && e.kind === 'auth' && /登录/.test(e.message),
  )
  writeFileSync(join(dir, '1001.json'), '{broken', 'utf8')
  await assert.rejects(
    () => accounts.biliRequest('/x/a', {}),
    (e) => e instanceof PlatformError && e.kind === 'auth' && /损坏/.test(e.message) && !/broken|SESSDATA/.test(e.message),
  )
  writeCookie(dir, '1001', 'SESSDATA=no-jct-secret; buvid3=b')
  // GET 不要求 CSRF，可以成功
  const ok = await accounts.biliRequest('/x/a', {})
  assert.equal(ok.code, 0)
  await assert.rejects(
    () => accounts.biliRequest('/x/a', {}, { method: 'POST', form: { a: 1 } }),
    (e) => e instanceof PlatformError && e.kind === 'auth' && /CSRF/.test(e.message) && !/no-jct-secret/.test(e.message),
  )
  // 换行注入的 cookie 也按损坏处理
  writeCookie(dir, '1001', 'SESSDATA=x\nEvil: 1')
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'auth' && /损坏/.test(e.message))
})

test('biliRequest 地址校验：全地址白名单/相对路径/非法输入', async () => {
  const { accounts, requests } = await makeBiliWebAccounts({ selected: '1001' })
  await accounts.biliRequest('https://api.vc.bilibili.com/web_im/session_list', { a: 1 })
  assert.equal(new URL(requests[0].url).hostname, 'api.vc.bilibili.com')
  await accounts.biliRequest('x/web-interface/nav', {})
  assert.equal(new URL(requests[1].url).origin, 'https://api.bilibili.com')
  assert.equal(new URL(requests[1].url).pathname, '/x/web-interface/nav')
  for (const bad of [
    'https://evil.example/x',
    'http://api.bilibili.com/x',
    'https://user@api.bilibili.com/x',
    'https://api.bilibili.com:444/x',
    '//evil.example/x',
    'javascript:alert(1)',
    '',
  ]) {
    await assert.rejects(() => accounts.biliRequest(bad, {}), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT, '应拒绝 ' + bad)
  }
  await assert.rejects(() => accounts.biliRequest('/x', {}, { method: 'DELETE' }), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  assert.equal(requests.length, 2)
})

test('biliRequest 失败路径：HTTP 412/429/500、网络错、超时、坏 JSON、缺 code', async () => {
  const { accounts, setResponse } = await makeBiliWebAccounts({ selected: '1001' })
  setResponse({ status: 412, body: 'blocked' })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'rate_limit' && e.details.httpStatus === 412)
  setResponse({ status: 429, body: 'slow down' })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'rate_limit' && e.details.httpStatus === 429)
  setResponse({ status: 500, body: 'oops' })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'unavailable' && e.details.httpStatus === 500 && !/oops/.test(e.message))
  setResponse({ status: 200, body: '<html>not json</html>' })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'unavailable' && /无法识别/.test(e.message))
  setResponse({ status: 200, body: '{"message":"no code"}' })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'unavailable' && /无法识别/.test(e.message))
  setResponse(() => {
    throw new Error('socket hang up')
  })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'unavailable')
  setResponse(() => {
    const error = new Error('This operation was aborted')
    error.name = 'AbortError'
    throw error
  })
  await assert.rejects(() => accounts.biliRequest('/x/a', {}), (e) => e instanceof PlatformError && e.kind === 'timeout' && /超时/.test(e.message))
})

test('WBI 纯函数：wts 取整秒、键排序、字符过滤与 md5 向量；csrf 提取；默认账号目录', () => {
  const keys = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789-_'
  assert.equal(keys.length, 64)
  const mixin = wbiMixin(keys)
  assert.equal(mixin.length, 64)
  assert.equal(mixin, BILI_MIX.map((i) => keys[i]).join(''))
  const sig = wbiSign({ foo: 'bar', num: 42, nil: null, skip: undefined, bang: "a!b'c(d)e*f" }, keys, 1700000000123)
  assert.equal(sig.wts, '1700000000')
  assert.match(sig.w_rid, /^[0-9a-f]{32}$/)
  const params = { foo: 'bar', num: '42', bang: "a!b'c(d)e*f", wts: '1700000000' }
  const enc = (v) => encodeURIComponent(String(v).replace(/[!'()*]/g, ''))
  const base = Object.keys(params).sort().map((k) => enc(k) + '=' + enc(params[k])).join('&')
  const expected = createHash('md5').update(base + mixin, 'utf8').digest('hex')
  assert.equal(sig.w_rid, expected)
  assert.equal(wbiSign({ foo: 'bar', num: 42, bang: "a!b'c(d)e*f" }, keys, 1700000000123).w_rid, expected)
  assert.notEqual(wbiSign({ foo: 'bar', num: 42, bang: "a!b'c(d)e*f" }, keys, 1700000001123).w_rid, expected)
  assert.equal(wbiSign({ a: 1 }, keys, 0).wts, '0')

  assert.equal(csrfFromCookie('SESSDATA=x; bili_jct=abc123; buvid3=b'), 'abc123')
  assert.equal(csrfFromCookie('bili_jct=only'), 'only')
  assert.equal(csrfFromCookie('SESSDATA=x'), '')

  const home = tempDir()
  const root = join(home, 'plugins-data', 'aurabot', 'v2')
  assert.equal(defaultBiliAccountDir({ DSH_HOME: home }), join(root, 'modules-data', 'bilibili', 'accounts'))
  mkdirSync(join(root, 'config'), { recursive: true })
  writeFileSync(join(root, 'config', '.layout-v2'), '')
  assert.equal(defaultBiliAccountDir({ DSH_HOME: home }), join(root, 'data', 'plugins', '@aurabot-plugin', 'bilibili', 'accounts'))
  const custom = join(tempDir(), 'custom', 'v2')
  assert.equal(defaultBiliAccountDir({ DSH_HOME: home, AURABOT_DATA_DIR: custom }), join(custom, 'modules-data', 'bilibili', 'accounts'))
})

// ───────────────────────────── 机器人 / 账号隔离键 ─────────────────────────────

test('robotKey 与 accountId：对齐 schedule 的 JSON 三元组；bili/douyin 选择隔离', async () => {
  const fb = fakeBackend({ uids: ['1001', '1002'] })
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend })
  const accounts = createAccounts({ ctx, clock: fakeClock(), config: {} })
  accounts.register(ctx)
  assert.equal(accounts.robotKey({ platform: 'qq', id: 'bot1', selfId: 'self1' }), JSON.stringify(['qq', 'bot1', 'self1']))
  assert.equal(accounts.robotKey({ platform: 'qq' }), JSON.stringify(['qq', '', '']))
  assert.equal(accounts.robotKey({}), JSON.stringify(['qq', '', '']))
  assert.equal(accounts.robotKey({ platform: 'douyin', id: 'acc', selfId: 'x' }), JSON.stringify(['douyin', 'acc', 'x']))

  await accounts.select('bili', '1001')
  await accounts.select('douyin', 'dy-acc')
  assert.equal(accounts.accountId('bili'), '1001')
  assert.equal(accounts.accountId('douyin'), 'dy-acc')
  assert.equal(accounts.accountId('抖音'), 'dy-acc')
  await accounts.select('bili', '1002')
  assert.equal(accounts.accountId('bili'), '1002')
  assert.equal(accounts.accountId('douyin'), 'dy-acc', '两个站点的选择互不影响')
  assert.equal(accounts.status('douyin').uid, 'dy-acc')
  assert.throws(() => accounts.accountId('weibo'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('bus 缺失/抛错不影响主流程', async () => {
  const fb = fakeBackend({ uids: ['1001'], scanPhases: [{ phase: 'authorized', instance: '1001' }] })
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend })
  const accounts = createAccounts({
    ctx,
    clock: fakeClock(),
    bus: {
      emit() {
        throw new Error('bus broken')
      },
    },
  })
  accounts.register(ctx)
  const opened = await accounts.openLogin('bili')
  assert.equal(opened.state, 'pending')
  const done = await accounts.checkLogin(opened.ticket)
  assert.equal(done.ok, true)
  assert.equal(done.state, 'done')
  await accounts.select('bili', '1001')
  assert.equal(accounts.accountId('bili'), '1001')
})

test('凭据扫描：list/status/openLogin/checkLogin 返回值不含 cookie/token/secret 类字段', async () => {
  const fb = fakeBackend({ uids: ['1001'] })
  const clock = fakeClock()
  const ctx = fakeCtx({ createPlatformAccountBackend: () => fb.backend, dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock, biliAccountDir: tempDir(), fetch: async () => ({ status: 200, text: async () => '{"code":0}' }) })
  accounts.register(ctx)
  const opened = await accounts.openLogin('bili')
  const seen = [await accounts.list(), accounts.status('bili'), accounts.status('douyin'), opened, await accounts.checkLogin(opened.ticket)]
  const forbidden = /^(cookie|token|secret|sessdata|csrf|csrf_token|buvid3?|bili_jct)$/i
  const scan = (value, path) => {
    if (!value || typeof value !== 'object') return
    for (const key of Object.keys(value)) {
      assert.equal(forbidden.test(key), false, '不应出现字段 ' + path + '.' + key)
      scan(value[key], path + '.' + key)
    }
  }
  seen.forEach((value, i) => scan(value, 'result' + i))
})

test('fix11 A 层：bili-web readCookie 读取即登记已知凭据（文件路径与注入 readCookie）', async () => {
  const { redactText, clearSecretValues } = await import('../lib/notify/redact.mjs')
  clearSecretValues()
  try {
    const dir = tempDir()
    const cookie = 'SESSDATA=fakeSessVal42AA; bili_jct=fakeJctVal88BB; DedeUserID__ckMd5=fakeUidVal77CC'
    writeCookie(dir, '1001', cookie)
    let fetched = 0
    const web = createBiliWeb({
      clock: fakeClock(),
      accountDir: dir,
      fetch: async () => { fetched += 1; return { status: 200, text: async () => '{"code":0}' } },
      getAccounts: () => ['1001'],
      getConfiguredUid: () => '1001',
    })
    await web.biliRequest('/x/a', {}, { accountUid: '1001' })
    assert.equal(fetched, 1)
    assert.equal(redactText('看 ' + cookie + ' 结束'), '看 *** 结束', '整串 cookie 已登记')
    for (const part of ['fakeSessVal42AA', 'fakeJctVal88BB', 'fakeUidVal77CC']) {
      assert.equal(redactText('任意格式 **' + part + '** 结束').includes(part), false, `分段值 ${part} 已登记`)
    }
    // 注入 readCookie 路径同样登记。
    const cookie2 = 'SESSDATA=fakeInejctVal51; bili_jct=fakeInejctVal52'
    const web2 = createBiliWeb({
      clock: fakeClock(),
      readCookie: () => cookie2,
      fetch: async () => ({ status: 200, text: async () => '{"code":0}' }),
      getAccounts: () => ['1001'],
      getConfiguredUid: () => '1001',
    })
    await web2.biliRequest('/x/a', {}, { accountUid: '1001' })
    assert.equal(redactText('看 ' + cookie2 + ' 结束'), '看 *** 结束', '注入 readCookie 整串已登记')
    assert.equal(redactText('x fakeInejctVal51 y').includes('fakeInejctVal51'), false)
  } finally {
    clearSecretValues()
  }
})

// ───────────────────────── v1.1 检查登录状态 ─────────────────────────

test('verifyLogin(bili)：nav isLogin=true 记昵称；-101 判失效并发 account.status；30 秒内走缓存', async () => {
  const { accounts, requests, setResponse, clock } = await makeBiliWebAccounts({ selected: '1001' })
  setResponse({ status: 200, body: JSON.stringify({ code: 0, message: '0', data: { isLogin: true, uname: '小鱼', mid: 1001 } }) })
  const ok = await accounts.verifyLogin('bili')
  assert.equal(ok.state, 'ok')
  assert.equal(ok.nickname, '小鱼')
  assert.match(ok.message, /小鱼/)
  assert.equal(new URL(requests.at(-1).url).pathname, '/x/web-interface/nav')
  const again = await accounts.verifyLogin('bili')
  assert.equal(again.cached, true)
  assert.equal(requests.length, 1)
  clock.advance(31_000)
  setResponse({ status: 200, body: JSON.stringify({ code: -101, message: '账号未登录', data: { isLogin: false } }) })
  const bad = await accounts.verifyLogin('bili')
  assert.equal(bad.state, 'login_required')
  assert.equal(requests.length, 2)
  await assert.rejects(() => accounts.verifyLogin('weibo'))
})

test('verifyLogin(douyin)：浏览器开关关着不碰浏览器，只报本地记录', async () => {
  const d = createFakeDouyin({ pageState: 'signedIn' })
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), puppeteer: d.puppeteer, desktopAvailable: () => true, config: { browserEnabled: false } })
  const out = await accounts.verifyLogin('douyin')
  assert.equal(out.state, 'unknown')
  assert.equal(d.launchOptions.length, 0)
  assert.equal((await accounts.showLoginWindow('bili')).ok, false)
  assert.equal((await accounts.showLoginWindow('douyin')).ok, false)
  await accounts.dispose()
})
