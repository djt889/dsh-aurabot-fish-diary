/**
 * fish-integrate 端到端离线夹具：真实 createApp（内存 store、不联网、不写真实数据目录）+ 假宿主 ctx。
 * 在有工具面的 W13 夹具基础上补齐 ctx.provide/get、ctx.createPlatformAccountBackend、ctx.bots，
 * 让 createApp 里的 accounts.register / biliRequest / tools.register 都能真正接线跑起来。
 */
import { createApp } from '../../lib/app.mjs'
import { buildConfig } from '../../lib/config/index.mjs'
import { fakeClock } from './fakes.mjs'
import { createFakeSchema } from './fake-schema.mjs'

export const DEFAULTS = buildConfig(createFakeSchema()).defaults

export function makeAppHost(config, opts = {}) {
  const provided = new Map()
  const intervals = []
  const offs = []
  const sent = []
  const logs = []
  const accounts = opts.accounts ?? ['12345']
  const fakeAccount = opts.account ?? {}
  const backend = opts.backend ?? {
    provider: {
      accounts: () => [...accounts],
      account: (uid) => (accounts.includes(uid) ? fakeAccount : null),
    },
  }
  const botList = opts.bots ?? [{
    id: 'bot1',
    platform: 'qq',
    async sendMessage(channelId, element, options) {
      sent.push({ kind: 'private', channelId, element, options })
      return { id: `qq-msg-${sent.length}` }
    },
    async sendGroupMessage(groupId, element, options) {
      sent.push({ kind: 'group', channelId: groupId, element, options })
      return { id: `qq-msg-${sent.length}` }
    },
  }]
  const host = {
    config, intervals, offs, sent, logs, provided,
    logger: {
      info: (...a) => logs.push(['info', ...a]),
      warn: (...a) => logs.push(['warn', ...a]),
      debug: (...a) => logs.push(['debug', ...a]),
      error: (...a) => logs.push(['error', ...a]),
    },
    factories: [],
    tool(factory, names) {
      host.factories.push({ factory, names })
      return () => { host.toolUnregisters = (host.toolUnregisters || 0) + 1 }
    },
    middleware() { return () => {} },
    command() { return () => {} },
    setInterval(fn, ms) {
      const row = { fn, ms, cancelled: false }
      intervals.push(row)
      return () => { row.cancelled = true }
    },
    on(event, fn) {
      const off = () => {}
      offs.push({ event, fn, off })
      return off
    },
    get(name) { return provided.get(name) },
    provide(name, impl) {
      provided.set(name, impl)
      try { host[name] = impl } catch { /* ignore */ }
    },
    createPlatformAccountBackend() { return backend },
    bots: {
      get: (id, platform) => botList.find((b) => b.id === id || b.selfId === id) ?? null,
      list: () => [...botList],
    },
    ask: opts.ask ?? (async () => null),
  }
  host.ctx = host
  return host
}

export async function makeAppRuntime(overrides = {}, opts = {}) {
  const clock = opts.clock ?? fakeClock()
  const config = {
    ...DEFAULTS,
    platform: 'qq',
    instance: 'bot1',
    self: '555000',
    owner: '10001',
    groups: ['g1'],
    bili: '12345',
    biliOwner: '90001',
    douyin: true,
    quietStart: '00:00',
    quietEnd: '00:00',
    ...overrides,
  }
  const host = makeAppHost(config, opts)
  const biliApp = opts.biliApp ?? fakeBiliApp((opts.accounts ?? ['12345'])[0] || '', clock)
  const runtime = createApp({ ctx: host.ctx, config, now: clock.now, biliApp })
  runtime.ctx = host.ctx
  const registered = opts.noTools ? null : await runtime.tools.register(host.ctx, runtime)
  return { runtime, host, clock, config, registered }
}

/** 假 B 站 App：绑定的就是 mid；请求由测试替换 runtime.accounts.biliRequest / biliApp.sendMsg 接住，不联网。 */
export function fakeBiliApp(mid, clock) {
  return {
    info: () => ({ bound: !!mid, usable: !!mid, mid, expiresAt: 0, broken: '' }),
    usable: () => !!mid,
    notice: () => null,
    request: async () => ({ code: 0, data: {} }),
    sendMsg: async () => ({ ok: true, receipt: { id: 'app-msg-1', at: clock.now() } }),
    startBind: async () => ({ ok: true, site: 'biliapp', state: 'pending', ticket: 'app-1' }),
    checkBind: async () => ({ ok: true, site: 'biliapp', state: 'pending', ticket: 'app-1' }),
    cancelBind: () => true,
  }
}

export function defsFor(host, where) {
  const latest = host.factories[host.factories.length - 1]
  return latest ? latest.factory(where) : []
}

export function callTool(host, where, name, args = {}) {
  const def = defsFor(host, where).find((d) => d.name === name)
  if (!def) return { ok: false, message: '（工具未暴露）', hidden: true }
  return def.execute(args)
}

export { ownerWhere, groupWhere } from '../fixtures/tools/harness.mjs'
