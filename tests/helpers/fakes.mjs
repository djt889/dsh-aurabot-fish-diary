/**
 * 离线测试公共夹具（架构师维护；工作包不要改本文件，可在自己的测试里组合）。
 * 所有夹具不联网、不读写真实用户数据目录。
 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

/**
 * 可控时钟：t 从 start 开始；advance 推进毫秒。
 * @param {number} [start] 默认 2026-12-19T04:00:00Z（北京 12:00）
 */
export function fakeClock(start = Date.UTC(2026, 11, 19, 4, 0, 0)) {
  const state = { t: start }
  const clock = {
    now: () => state.t,
    advance(ms) { state.t += ms; return state.t },
    set(ms) { state.t = ms; return state.t },
  }
  return clock
}

/** 每个测试独立的临时目录（不自动清理，位于系统 tmp）。 */
export function tempDir(prefix = 'fish-v1-test-') {
  return mkdtempSync(join(tmpdir(), prefix))
}

/**
 * 最小假宿主 ctx。只实现鱼游记模块会用到的字段；需要更多能力时在测试内覆盖。
 */
export function fakeCtx(overrides = {}) {
  const provided = new Map()
  const logs = []
  const base = {
    config: {},
    dataDir: () => overrides.__dir || tempDir(),
    logger: {
      debug: (message) => logs.push(['debug', message]),
      info: (message) => logs.push(['info', message]),
      warn: (message) => logs.push(['warn', message]),
      error: (message) => logs.push(['error', message]),
    },
    bots: { list: () => [] },
    ask: async () => '',
    provide(name, impl) { provided.set(name, impl); return () => provided.delete(name) },
    get(name) { return provided.get(name) ?? null },
    __provided: provided,
    __logs: logs,
  }
  const merged = { ...base, ...overrides }
  return merged
}

/**
 * 假 B 站服务：只实现 SDK BilibiliService 的 accounts/account 外形。
 * 测试若需要具体行为，传 handlers = { internal(action, params), comments: {...} }。
 */
export function fakeBili({ accounts = ['1001'], handlers = {} } = {}) {
  const calls = []
  const account = (uid) => ({
    uid,
    comments: {
      create: async (input) => { calls.push(['comments.create', uid, input]); return handlers.commentCreate?.(input) ?? { rpid: 'rpid-' + uid } },
      reply: async (input) => { calls.push(['comments.reply', uid, input]); return handlers.commentReply?.(input) ?? { rpid: 'rpid-reply-' + uid } },
    },
    messages: {
      sendText: async (to, text) => { calls.push(['messages.sendText', uid, to, text]); return handlers.sendText?.(to, text) ?? 'msg-' + uid },
      sendImage: async (to, blob) => { calls.push(['messages.sendImage', uid, to]); return handlers.sendImage?.(to, blob) ?? 'img-' + uid },
    },
    internal: async (action, params) => {
      calls.push(['internal', uid, action, params])
      if (handlers.internal) return handlers.internal(action, params, uid)
      throw new Error('离线假 B 站未提供 internal 处理：' + action)
    },
  })
  return {
    accounts: () => [...accounts],
    account,
    calls,
    setAccounts(next) { accounts = [...next] },
  }
}

/**
 * 假 platform-accounts：withPage 直接调用 read(fakePage)。
 * fakePage 提供 goto/waitForSelector/evaluate/url/videoFrame 的空实现。
 */
export function fakePlatformAccounts({ state = 'public', page = {} } = {}) {
  const calls = []
  const fakePage = {
    goto: async (url) => { calls.push(['goto', url]) },
    waitForSelector: async () => true,
    evaluate: async () => null,
    url: () => 'https://www.douyin.com/',
    videoFrame: async () => undefined,
    ...page,
  }
  return {
    calls,
    page: fakePage,
    status: (site) => ({ site, state, updated: 0, busy: false, pending: null, windowOpen: false, retryAt: 0 }),
    withPage: async (site, read, signal, onBlocked) => {
      calls.push(['withPage', site])
      if (state === 'login' || state === 'verify') {
        onBlocked?.(state)
        throw new Error('需要登录或验证：' + site)
      }
      return read(fakePage)
    },
    openLogin: async () => { calls.push(['openLogin']) },
    check: async (site) => ({ site, state }),
    bilibili: () => undefined,
  }
}
