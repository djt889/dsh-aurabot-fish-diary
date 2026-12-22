/**
 * 鱼游记自有 B 站 provider（归属：accounts，W1；A01/E08）。
 * 对齐 SDK BilibiliService：accounts(): string[]；account(uid): BilibiliAccount（保留 comments/messages/internal 等原生能力）。
 * 凭据来自 ctx.createPlatformAccountBackend()，不由本模块保存、读取或打印。
 * 额外挂 biliRequest(path, query, opts)（见 bili-web.mjs），供 lead 整合阶段注入 W5/W11。
 */
import { ERROR_CODES, FishError } from '../core/errors.mjs'
import { createBiliWeb } from './bili-web.mjs'

function normalizeUid(uid) {
  let text = ''
  if (typeof uid === 'string') text = uid.trim()
  else if (typeof uid === 'number' && Number.isFinite(uid)) text = String(uid)
  if (!/^\d{1,32}$/.test(text)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的哔哩哔哩账号 UID')
  return text
}

/**
 * @param {any} [deps] { getBackend?: () => backend|null, backend?, provider?, biliWeb?, getBiliWeb?, ...biliWeb deps }
 * @returns {{ accounts: () => string[], account: (uid: string) => any, forget: (uid: string) => Promise<void>, biliRequest: Function }}
 */
export function createBilibiliProvider(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {}
  let lazyWeb = null

  function backendOf() {
    if (typeof options.getBackend === 'function') {
      try { return options.getBackend() || null } catch { return null }
    }
    return options.backend || null
  }

  function providerOf() {
    const backend = backendOf()
    if (backend && backend.provider) return backend.provider
    if (options.provider) return options.provider
    return null
  }

  function accounts() {
    const provider = providerOf()
    if (!provider || typeof provider.accounts !== 'function') return []
    let raw
    try {
      raw = provider.accounts()
    } catch {
      return []
    }
    const list = Array.isArray(raw) ? raw : []
    const out = []
    const seen = new Set()
    for (const item of list) {
      if (item === null || item === undefined) continue
      const uid = String(item).trim()
      if (!uid || seen.has(uid)) continue
      seen.add(uid)
      out.push(uid)
    }
    return out
  }

  function account(uid) {
    const id = normalizeUid(uid)
    const provider = providerOf()
    if (!provider) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '需要先在网上冲浪登录 B 站账号')
    const ids = accounts()
    if (ids.length === 0) {
      throw new FishError(ERROR_CODES.NOT_FOUND, '还没有可用的 B 站账号，请先在网上冲浪登录或扫码添加。')
    }
    if (!ids.includes(id)) {
      throw new FishError(ERROR_CODES.NOT_FOUND, '没有找到这个 B 站账号，请重新登录或重新选择。')
    }
    if (typeof provider.account !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, 'B 站账号服务尚未就绪，请稍后再试。')
    }
    return provider.account(id)
  }

  async function forget(uid) {
    const id = normalizeUid(uid)
    const backend = backendOf()
    if (!backend) throw new FishError(ERROR_CODES.NOT_CONFIGURED, '需要先在网上冲浪登录 B 站账号')
    if (typeof backend.forget !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, 'B 站账号服务尚未就绪，请稍后再试。')
    }
    if (!accounts().includes(id)) {
      throw new FishError(ERROR_CODES.NOT_FOUND, '没有找到这个 B 站账号，请重新登录或重新选择。')
    }
    await backend.forget(id)
  }

  function webOf() {
    if (options.biliWeb && typeof options.biliWeb.biliRequest === 'function') return options.biliWeb
    if (typeof options.getBiliWeb === 'function') {
      try {
        const web = options.getBiliWeb()
        if (web && typeof web.biliRequest === 'function') return web
      } catch {}
    }
    if (!lazyWeb) {
      const cfg = typeof options.getConfig === 'function' ? options.getConfig() : options.config
      lazyWeb = createBiliWeb({
        clock: options.clock,
        fetch: options.fetch,
        accountDir: options.accountDir !== undefined ? options.accountDir : options.biliAccountDir,
        config: cfg,
        signal: options.signal,
        timeoutMs: options.timeoutMs,
        signer: options.signer,
        getProvider: providerOf,
        getAccounts: accounts,
        getConfiguredUid:
          typeof options.getConfiguredUid === 'function'
            ? options.getConfiguredUid
            : () => {
                const c = cfg && typeof cfg === 'object' ? cfg : {}
                return String(c.accountUid || c.bili || '').trim()
              },
      })
    }
    return lazyWeb
  }

  return {
    accounts,
    account,
    forget,
    biliRequest: (...args) => webOf().biliRequest(...args),
  }
}
