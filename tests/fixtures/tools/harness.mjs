/**
 * W13 工具面离线夹具：真实 createApp（内存 store：不落盘、不联网）+ 假宿主 ctx。
 * 宿主 ctx 只提供 ctx.tool / setInterval / on('dispose') / bots / logger / config。
 * 测试可覆盖 runtime 的服务（如 biliRead/douyinRead/browse/accounts/gateway.execute）。
 */
import { createApp } from '../../../lib/app.mjs'
import { buildConfig } from '../../../lib/config/index.mjs'
import { fakeClock } from '../../helpers/fakes.mjs'
import { fakeBiliApp } from '../../helpers/app-fixtures.mjs'
import { createFakeSchema } from '../../helpers/fake-schema.mjs'

export const DEFAULTS = buildConfig(createFakeSchema()).defaults

export function makeHost(initialConfig = {}) {
  const sent = []
  const host = {
    factories: [],
    toolCalls: 0,
    commandCalls: 0,
    middlewareCalls: 0,
    intervals: [],
    disposers: [],
    logs: [],
    sent,
    config: initialConfig,
    logger: {
      debug: (m) => host.logs.push(['debug', String(m)]),
      info: (m) => host.logs.push(['info', String(m)]),
      warn: (m) => host.logs.push(['warn', String(m)]),
      error: (m) => host.logs.push(['error', String(m)]),
    },
    tool(factory, names) {
      host.toolCalls += 1
      host.factories.push({ factory, names })
      return () => { host.toolUnregisters = (host.toolUnregisters || 0) + 1 }
    },
    command() { host.commandCalls += 1; return { description() { return this }, action() { return this } } },
    middleware() { host.middlewareCalls += 1; return () => {} },
    setInterval(fn, ms, label) {
      const entry = { fn, ms, label, live: true }
      host.intervals.push(entry)
      return () => { entry.live = false; const i = host.intervals.indexOf(entry); if (i >= 0) host.intervals.splice(i, 1) }
    },
    on(event, fn) { if (event === 'dispose') host.disposers.push(fn) },
    get() { return null },
    bots: {
      sent,
      get: () => null,
      list: () => [],
    },
  }
  host.ctx = host
  return host
}

export async function makeRuntime(overrides = {}) {
  const clock = fakeClock()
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
  const host = makeHost(config)
  const runtime = createApp({ ctx: host.ctx, config, now: clock.now, biliApp: fakeBiliApp('12345', clock) })
  runtime.ctx = host.ctx
  const registered = await runtime.tools.register(host.ctx, runtime)
  return { runtime, host, clock, config, registered }
}

export function ownerWhere(mut = {}) {
  return {
    target: { type: 'private', id: '10001', botId: 'bot1', platform: 'qq' },
    session: {
      platform: 'qq', bot: { id: 'bot1', selfId: '555000' }, userId: '10001', authority: 5,
      type: 'private', isDirect: true, messageId: 'm-owner-1',
    },
    ...mut,
  }
}

export function groupWhere(mut = {}, user = '20002', authority = 2, groupId = 'g1') {
  return {
    target: { type: 'group', id: groupId, botId: 'bot1', platform: 'qq' },
    session: {
      platform: 'qq', bot: { id: 'bot1', selfId: '555000' }, userId: user, authority,
      type: 'group', isDirect: false, messageId: 'm-group-1',
    },
    ...mut,
  }
}

export function defsFor(host, where) {
  const latest = host.factories[host.factories.length - 1]
  return latest ? latest.factory(where) : []
}
export function namesFor(host, where) {
  return defsFor(host, where).map((d) => d.name)
}
export async function callTool(host, where, name, args) {
  const def = defsFor(host, where).find((d) => d.name === name)
  if (!def) return { ok: false, message: '（工具未暴露）', hidden: true }
  return def.execute(args)
}

/**
 * 以「主人私聊」拿到定义后，篡改同一个 where 对象再执行：模拟 /ctx.tool 工厂执行后会话变化，
 * 用于验证每个 execute 都会重新核验会话与权限。
 */
export async function callToolAs(host, name, args, mutate) {
  const where = ownerWhere()
  const def = defsFor(host, where).find((d) => d.name === name)
  if (!def) return { ok: false, message: '（工具未暴露）', hidden: true }
  const next = typeof mutate === 'function' ? mutate(where) : mutate
  for (const k of Object.keys(next || {})) where[k] = next[k]
  return def.execute(args)
}
