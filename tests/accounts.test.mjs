/**
 * W1 accounts 离线测试（A01/A02/E08）。
 * 全部用临时目录/假 backend/假 puppeteer/假 fetch；不联网、不读真实账号目录或 cookie。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { createAccounts, normalizeAccountSite, profileDirFor, profileRootOf, desktopAvailable } from '../lib/accounts/index.mjs'
import { createBrowserSessions, AccountRequired, reasons, OFFSCREEN_ARGS } from '../lib/accounts/browser.mjs'
import { createBilibiliProvider } from '../lib/accounts/bilibili.mjs'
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

/** 假 B 站 App：只认绑定的 mid；request 记下调用并回脚本里的平台 envelope；绑定流程按 phases 依次返回。 */
function fakeApp({ mid = '1001', usable = true, reply, phases } = {}) {
  const calls = []
  const binds = { started: 0, cancelled: [], checks: 0 }
  let next = reply || { code: 0, message: '0', data: { ok: 1 } }
  const steps = phases || [{ ok: true, site: 'biliapp', state: 'pending', ticket: 'app-1', message: '等你用手机 B 站 App 扫码…' }]
  const app = {
    info: () => ({ bound: !!mid, usable: !!mid && usable, mid, expiresAt: 0, broken: !mid || usable ? '' : 'B 站 App 凭据失效（-101）' }),
    usable: (m) => !!mid && usable && (!m || String(m) === mid),
    notice: () => null,
    request: async (url, params, opts) => {
      calls.push({ url, params, opts })
      return typeof next === 'function' ? next(url, params, opts) : next
    },
    sendMsg: async () => ({ ok: true, receipt: { id: 'app-msg-1', at: 1 } }),
    startBind: async () => { binds.started += 1; return { ok: true, site: 'biliapp', state: 'pending', ticket: 'app-1', qr: 'data:image/png;base64,AAA' } },
    checkBind: async (id) => {
      if (id !== 'app-1') return { ok: false, site: 'biliapp', state: 'error', ticket: id, message: '绑定会话不存在或已结束，请重新打开。' }
      const step = steps[Math.min(binds.checks, steps.length - 1)]
      binds.checks += 1
      return typeof step === 'function' ? step() : step
    },
    cancelBind: (id) => { binds.cancelled.push(id); return true },
  }
  return { app, calls, binds, setReply: (r) => { next = r } }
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
  const { app } = fakeApp({ mid: '1001' })
  const base = fakeCtx()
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
  const accounts = createAccounts({ ctx, clock: fakeClock(), biliApp: app })
  const r = accounts.register(ctx)
  assert.deepEqual(r, { provided: true })
  assert.deepEqual(calls, ['bilibili', 'platform-accounts'])
  const provider = ctx.get('bilibili')
  assert.deepEqual(provider.accounts(), ['1001'])
  const pa = ctx.get('platform-accounts')
  assert.equal(pa.bilibili(), provider)
  for (const name of ['status', 'withPage', 'check', 'openLogin', 'clear']) assert.equal(typeof pa[name], 'function')
  assert.equal(schemaCalls.length, 1)
  assert.equal(schemaCalls[0][0], 'bilibili.accounts')
  const field = schemaCalls[0][1]()
  assert.equal(field.kind, 'union')
  assert.equal(field.items.length, 2)
  assert.equal(field.items[0].value, '')
  assert.ok(field.items[0].label.length > 0)
  assert.equal(field.items[1].value, '1001')
  assert.equal(field.items[1].label, 'UID 1001')

  // 重复 register 不重复 provide
  const r2 = accounts.register(ctx)
  assert.deepEqual(r2, { provided: true })
  assert.equal(calls.length, 2)
  assert.equal(schemaCalls.length, 1)
})

test('register 让位：已有 platform-accounts / 已有 bilibili；各自独立判断、已存在的不覆盖', () => {
  const { app } = fakeApp()
  const withPa = fakeCtx()
  withPa.provide('platform-accounts', { marker: true })
  const r2 = createAccounts({ ctx: withPa, clock: fakeClock(), biliApp: app }).register(withPa)
  assert.equal(r2.provided, true)
  assert.deepEqual(r2.skipped, ['platform-accounts'])
  assert.equal(typeof withPa.get('bilibili')?.accounts, 'function', 'platform-accounts 已被别人提供，不影响我们提供 bilibili')
  assert.equal(withPa.get('platform-accounts').marker, true)

  const withBili = fakeCtx()
  withBili.provide('bilibili', { marker: 'existing' })
  const r3 = createAccounts({ ctx: withBili, clock: fakeClock(), biliApp: app }).register(withBili)
  assert.equal(r3.provided, true)
  assert.deepEqual(r3.skipped, ['bilibili'])
  assert.equal(typeof withBili.get('platform-accounts')?.status, 'function', 'bilibili 已被别人提供，不影响我们提供 platform-accounts')
  assert.equal(withBili.get('bilibili').marker, 'existing')

  // 两个服务都已被别人提供：两项都让位，不覆盖。
  const both = fakeCtx()
  both.provide('platform-accounts', { marker: 'pa' })
  both.provide('bilibili', { marker: 'bl' })
  const r6 = createAccounts({ ctx: both, clock: fakeClock(), biliApp: app }).register(both)
  assert.equal(r6.provided, false)
  assert.equal(r6.reason, 'accounts-exist')
  assert.equal(both.get('platform-accounts').marker, 'pa')
  assert.equal(both.get('bilibili').marker, 'bl')

  // 没有 schema 也不抛
  const plain = fakeCtx()
  assert.deepEqual(createAccounts({ ctx: plain, clock: fakeClock(), biliApp: app }).register(plain), { provided: true })
})

test('register 让位后重试：provide 中途失败可下次重试，只补失败的那一项、不重复 provide 已成功的', () => {
  const calls = []
  let failOnce = true
  const ctx = fakeCtx({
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

test('B 站 provider：只认绑定的 App 号；internal/comments 走 request 且 code≠0 抛带平台码的错', async () => {
  const empty = createBilibiliProvider({})
  assert.deepEqual(empty.accounts(), [])
  assert.throws(() => empty.account('1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND && /绑定 B 站 App/.test(e.message))
  await assert.rejects(() => empty.forget('1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)

  let current = null
  const f = fakeApp({ mid: '1001' })
  const reqs = []
  let reply = (path) => path === '/x/web-interface/view' ? { code: 0, data: { aid: 170001 } } : { code: 0, data: { attribute: 2, rpid_str: '2631645000000000099' } }
  const provider = createBilibiliProvider({ getApp: () => current, request: async (path, query, opts) => { reqs.push({ path, query, opts }); return reply(path) } })
  assert.deepEqual(provider.accounts(), [])
  current = f.app
  assert.deepEqual(provider.accounts(), ['1001'])
  assert.throws(() => provider.account('1002'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND && /另一个号/.test(e.message))
  assert.throws(() => provider.account('abc'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  const acct = provider.account('1001')
  assert.equal(await acct.internal('isFollowing', { uid: '2002' }), true)
  assert.deepEqual(reqs.at(-1), { path: '/x/relation', query: { fid: '2002' }, opts: { method: 'GET' } })
  assert.equal(await acct.internal('followUser', { uid: '2002' }), true)
  assert.deepEqual(reqs.at(-1), { path: '/x/relation/modify', query: {}, opts: { method: 'POST', form: { fid: '2002', act: 1, re_src: 11 } } })
  // 评论：先用 bvid 换 aid，再发；rpid 取字符串版（超出安全整数）
  assert.deepEqual(await acct.comments.create({ bvid: 'BV1GJ411x7h7', text: '你好' }), { rpid: '2631645000000000099' })
  assert.deepEqual(reqs.at(-1).opts.form, { type: 1, plat: 2, oid: '170001', message: '你好' })
  await assert.rejects(() => acct.internal('nope', {}), (e) => e instanceof FishError && e.code === ERROR_CODES.PLATFORM_UNSUPPORTED)
  reply = () => ({ code: 12002, message: '评论区已关闭' })
  await assert.rejects(() => acct.comments.create({ bvid: 'BV1GJ411x7h7', text: '你好' }), (e) => e.apiCode === 12002)
  // 凭据失效：一个号都不给
  current = fakeApp({ mid: '1001', usable: false }).app
  assert.deepEqual(provider.accounts(), [])
})

// ───────────────────────────── B 站账号流程 ─────────────────────────────

test('B 站账号：list/status/select 只认绑定的 App 号；没绑、失效各有明确提示', async () => {
  const clock = fakeClock()
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const store = openStore({ file, clock })
  await store.load()
  const patches = []
  const ctx = fakeCtx({ dataDir: () => dir, updateConfig: async (p) => patches.push(p) })

  const none = createAccounts({ ctx, clock, store, biliApp: fakeApp({ mid: '' }).app })
  assert.deepEqual(await none.list(), [])
  const unbound = none.status('bili')
  assert.equal(unbound.state, 'not_configured')
  assert.equal(unbound.uid, '')
  assert.match(unbound.message, /绑定 B 站 App/)
  assert.equal(none.accountId('bili'), '')

  const broken = createAccounts({ ctx, clock, store, biliApp: fakeApp({ mid: '1001', usable: false }).app })
  const st = broken.status('bili')
  assert.equal(st.state, 'login_required')
  assert.equal(st.uid, '1001')
  assert.match(st.message, /失效/)
  assert.equal(broken.accountId('bili'), '')

  const accounts = createAccounts({ ctx, clock, store, biliApp: fakeApp({ mid: '1001' }).app })
  assert.deepEqual(await accounts.list(), [{ site: 'bili', uid: '1001' }])
  assert.equal(accounts.status('bili').state, 'ok')
  assert.equal(accounts.status('bili').uid, '1001')
  assert.equal(accounts.accountId('bili'), '1001')
  await accounts.select('bili', '1001')
  assert.deepEqual(patches, [{ accountUid: '1001' }])
  const snap = store.snapshot()
  assert.ok(snap.accounts.bili.some((r) => r.uid === '1001'))
  assert.deepEqual(snap.accounts.douyin, [])
  assert.equal(existsSync(file), true)

  await assert.rejects(() => accounts.select('bili', 'abc'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.select('bili', '9999'), (e) => e instanceof FishError && e.code === ERROR_CODES.NOT_FOUND)
  await assert.rejects(() => accounts.select('weibo', '1'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.select('bili', ''), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await store.close()
})

test('B 站 App 扫码绑定：bili/biliapp 都走 App 绑定；done 记元数据并发 account.login；取消转给 App', async () => {
  const f = fakeApp({
    mid: '1001',
    phases: [
      { ok: true, site: 'biliapp', state: 'pending', ticket: 'app-1', message: '等你用手机 B 站 App 扫码…' },
      { ok: true, site: 'biliapp', state: 'done', ticket: 'app-1', uid: '2002', message: '绑定好了' },
      { ok: false, site: 'biliapp', state: 'error', ticket: 'app-1', message: '绑定会话不存在或已结束，请重新打开。' },
    ],
  })
  const clock = fakeClock()
  const store = openStore({ file: join(tempDir(), 'fish.json'), clock })
  await store.load()
  const bus = createBus()
  const loginEvents = []
  bus.on('account.login', (p) => loginEvents.push(p))
  const accounts = createAccounts({ ctx: fakeCtx(), clock, bus, store, biliApp: f.app })

  const opened = await accounts.openLogin('bili')
  assert.equal(opened.state, 'pending')
  assert.equal(opened.ticket, 'app-1')
  assert.equal((await accounts.openLogin('biliapp')).ticket, 'app-1')
  assert.equal(f.binds.started, 2)
  assert.ok(!/cookie|sessdata|csrf|buvid|jct|access/i.test(JSON.stringify(opened)))

  assert.equal((await accounts.checkLogin('app-1')).state, 'pending')
  assert.equal(loginEvents.length, 0)
  const done = await accounts.checkLogin('app-1')
  assert.equal(done.state, 'done')
  assert.equal(done.uid, '2002')
  assert.equal(loginEvents.length, 1)
  assert.deepEqual(loginEvents[0], { site: 'bili', state: 'signedIn', uid: '2002', at: clock.now() })
  assert.ok(store.snapshot().accounts.bili.some((r) => r.uid === '2002'))
  // 绑定结束后再查：App 那边会话已清，不重复发事件
  assert.equal((await accounts.checkLogin('app-1')).state, 'error')
  assert.equal(loginEvents.length, 1)

  const cancelled = await accounts.cancelLogin('app-1')
  assert.equal(cancelled.ok, true)
  assert.equal(cancelled.state, 'cancelled')
  assert.deepEqual(f.binds.cancelled, ['app-1'])
  assert.equal((await accounts.cancelLogin('nope')).ok, false)
  const gone = await accounts.checkLogin('nope')
  assert.equal(gone.ok, false)
  assert.equal(gone.state, 'error')
  assert.match(gone.message, /不存在/)
  await store.close()
})

test('B 站 forget：App 绑定不用删，提示到面板重新绑定；非法 UID 报 INVALID_INPUT', async () => {
  const accounts = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: fakeApp().app })
  await assert.rejects(() => accounts.forget('bili', '1001'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT && /重新绑定/.test(e.message))
  await assert.rejects(() => accounts.forget('bili', 'x'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  await assert.rejects(() => accounts.forget('weibo', '1'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('默认构造（没有数据目录、没绑 App）：status 给出绑定提示，checkLogin/cancelLogin 不抛', async () => {
  const accounts = createAccounts({ clock: fakeClock() })
  const st = accounts.status('bili')
  assert.equal(st.state, 'not_configured')
  assert.match(st.message, /绑定 B 站 App/)
  const r = await accounts.checkLogin('some-ticket')
  assert.equal(r.ok, false)
  assert.equal(r.state, 'error')
  assert.ok(r.message.length > 0)
  const c = await accounts.cancelLogin('some-ticket')
  assert.equal(c.ok, false)
  assert.deepEqual(await accounts.list(), [])
  await assert.rejects(() => accounts.biliRequest('/x/web-interface/nav'), (e) => e instanceof PlatformError && e.kind === 'auth')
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

// ───────────────────────────── B 站请求（App 签名） ─────────────────────────────

test('biliRequest：相对路径补 api 域名，query/URL 参数/form 合并交给 App 签名；返回平台原样 envelope（code≠0 不抛）', async () => {
  const f = fakeApp({ mid: '1001' })
  const accounts = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: f.app })
  const res = await accounts.biliRequest('/x/web-interface/nav', { mid: 42 })
  assert.deepEqual(res, { code: 0, message: '0', data: { ok: 1 } })
  assert.deepEqual(f.calls[0], { url: 'https://api.bilibili.com/x/web-interface/nav', params: { mid: 42 }, opts: { method: 'GET' } })

  await accounts.biliRequest('https://app.bilibili.com/x/v2/view/like?x=1', { aid: 7 }, { method: 'POST', form: { aid: 9, like: 0 } })
  assert.deepEqual(f.calls[1], { url: 'https://app.bilibili.com/x/v2/view/like', params: { x: '1', aid: 9, like: 0 }, opts: { method: 'POST' } })
  // 只给 form 不给 method 也按 POST；旧的 signed/accountUid 选项不再影响
  await accounts.biliRequest('/x/v3/fav/resource/deal', {}, { form: { rid: 1 }, signed: true, accountUid: '1001' })
  assert.deepEqual(f.calls[2].opts, { method: 'POST' })

  f.setReply({ code: -101, message: '账号未登录', data: null })
  const failed = await accounts.biliRequest('/x/web-interface/nav', {})
  assert.equal(failed.code, -101)
  assert.equal(failed.message, '账号未登录')
})

test('biliRequest 地址校验：只放行 bilibili.com / biliapi.net 的 https 地址', async () => {
  const f = fakeApp({ mid: '1001' })
  const accounts = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: f.app })
  for (const bad of ['', 'x/relative', 'http://api.bilibili.com/x', 'https://evil.com/x', 'https://bilibili.com.evil.com/x', 'file:///etc/passwd']) {
    await assert.rejects(() => accounts.biliRequest(bad), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT, bad)
  }
  await accounts.biliRequest('https://api.vc.bilibili.com/x')
  await accounts.biliRequest('https://grpc.biliapi.net/x')
  assert.equal(f.calls.length, 2)
})

test('biliRequest 失败路径：没绑/失效报 auth 且不发请求；超时报 timeout；其它异常报 unavailable', async () => {
  const unbound = fakeApp({ mid: '' })
  const a1 = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: unbound.app })
  await assert.rejects(() => a1.biliRequest('/x/web-interface/nav'), (e) => e instanceof PlatformError && e.kind === 'auth' && /还没绑定/.test(e.message))
  const broken = fakeApp({ mid: '1001', usable: false })
  const a2 = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: broken.app })
  await assert.rejects(() => a2.biliRequest('/x/web-interface/nav'), (e) => e instanceof PlatformError && e.kind === 'auth' && /失效/.test(e.message))
  assert.equal(unbound.calls.length + broken.calls.length, 0)

  const f = fakeApp({ mid: '1001' })
  const a3 = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: f.app })
  f.setReply(() => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }) })
  await assert.rejects(() => a3.biliRequest('/x/a'), (e) => e instanceof PlatformError && e.kind === 'timeout')
  f.setReply(() => { throw new Error('ECONNRESET') })
  await assert.rejects(() => a3.biliRequest('/x/a'), (e) => e instanceof PlatformError && e.kind === 'unavailable')
})


// ───────────────────────────── 机器人 / 账号隔离键 ─────────────────────────────

test('robotKey 与 accountId：对齐 schedule 的 JSON 三元组；bili/douyin 选择隔离', async () => {
  const ctx = fakeCtx()
  const accounts = createAccounts({ ctx, clock: fakeClock(), config: {}, biliApp: fakeApp({ mid: '1001' }).app })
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
  await accounts.select('douyin', 'dy-2')
  assert.equal(accounts.accountId('bili'), '1001', '两个站点的选择互不影响')
  assert.equal(accounts.status('douyin').uid, 'dy-2')
  assert.throws(() => accounts.accountId('weibo'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('bus 缺失/抛错不影响主流程', async () => {
  const f = fakeApp({ mid: '1001', phases: [{ ok: true, site: 'biliapp', state: 'done', ticket: 'app-1', uid: '1001' }] })
  const ctx = fakeCtx()
  const accounts = createAccounts({
    ctx,
    clock: fakeClock(),
    biliApp: f.app,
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
  const ctx = fakeCtx({ dataDir: () => tempDir() })
  const accounts = createAccounts({ ctx, clock: fakeClock(), biliApp: fakeApp({ mid: '1001' }).app })
  accounts.register(ctx)
  const opened = await accounts.openLogin('bili')
  const seen = [await accounts.list(), accounts.status('bili'), accounts.status('douyin'), opened, await accounts.checkLogin(opened.ticket)]
  const forbidden = /^(cookie|token|secret|sessdata|csrf|csrf_token|buvid3?|bili_jct|access_?key|access_token|refresh_?token)$/i
  const scan = (value, path) => {
    if (!value || typeof value !== 'object') return
    for (const key of Object.keys(value)) {
      assert.equal(forbidden.test(key), false, '不应出现字段 ' + path + '.' + key)
      scan(value[key], path + '.' + key)
    }
  }
  seen.forEach((value, i) => scan(value, 'result' + i))
})


// ───────────────────────── v1.1 检查登录状态 ─────────────────────────

test('verifyLogin(bili)：App 调 nav，isLogin=true 记昵称；-101 判失效并发 account.status；30 秒内走缓存；没绑直接提示绑定', async () => {
  const f = fakeApp({ mid: '1001', reply: { code: 0, message: '0', data: { isLogin: true, uname: '小鱼', mid: 1001 } } })
  const clock = fakeClock()
  const bus = createBus()
  const statusEvents = []
  bus.on('account.status', (p) => statusEvents.push(p))
  const accounts = createAccounts({ ctx: fakeCtx(), clock, bus, biliApp: f.app })
  const ok = await accounts.verifyLogin('bili')
  assert.equal(ok.state, 'ok')
  assert.equal(ok.nickname, '小鱼')
  assert.match(ok.message, /小鱼/)
  assert.equal(f.calls.at(-1).url, 'https://api.bilibili.com/x/web-interface/nav')
  const again = await accounts.verifyLogin('bili')
  assert.equal(again.cached, true)
  assert.equal(f.calls.length, 1)
  clock.advance(31_000)
  f.setReply({ code: -101, message: '账号未登录', data: { isLogin: false } })
  const bad = await accounts.verifyLogin('bili')
  assert.equal(bad.state, 'login_required')
  assert.equal(f.calls.length, 2)
  assert.equal(statusEvents.length, 1)
  await assert.rejects(() => accounts.verifyLogin('weibo'))

  const none = createAccounts({ ctx: fakeCtx(), clock: fakeClock(), biliApp: fakeApp({ mid: '' }).app })
  const nb = await none.verifyLogin('bili')
  assert.equal(nb.state, 'login_required')
  assert.match(nb.message, /绑定 B 站 App/)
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
