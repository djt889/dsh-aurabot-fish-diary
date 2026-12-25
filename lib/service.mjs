/**
 * 对外 `fish` 服务契约（只读；供日记、订阅等其它插件读取鱼游记的公开记录）。
 * 其它插件通过 ctx.get('fish') 取得；写操作一律不通过本服务暴露。
 * 方法在对应工作包实现前会抛 NOT_IMPLEMENTED；info() 始终可用。
 */
export function createFishService(runtime) {
  return {
    /** @returns {{ name: string, version: string, license: string, upstream: string, status: string }} */
    info() {
      return {
        name: '鱼游记',
        version: '0.4.1',
        license: 'CC-BY-NC-SA-4.0',
        upstream: 'shangxueink/dsh-aurabot-qq-market-dev-plugins@64e30a7f01c837be8959f5a122e0c0543796ec05',
        status: 'skeleton',
      }
    },
    accounts: {
      /** @returns {Promise<Array<{site: string, uid: string, nickname?: string}>>} 只返回账号元数据，绝不含凭据 */
      list: () => runtime.services.accounts.list(),
      /** @returns {Promise<{site: string, state: string, updatedAt?: number}[]>} */
      status: () => Promise.all(['bili', 'douyin'].map((site) => runtime.services.accounts.status(site))),
    },
    diary: {
      /** @param {{ robotKey?: string, accountId: string, site?: string, limit?: number, since?: number }} filter */
      list: (filter) => runtime.services.journal.list(filter),
    },
    shares: {
      /** @param {string} scopeKey @param {number} [limit] */
      recent: (scopeKey, limit) => runtime.services.sharecenter.recent(scopeKey, limit),
    },
  }
}

/**
 * 向宿主 provide('fish', ...)；已有同名服务时让位，不覆盖。
 * @param {any} ctx @param {any} runtime
 */
export function provideFishService(ctx, runtime) {
  if (!ctx || typeof ctx.provide !== 'function') return { provided: false, reason: 'host-unsupported' }
  if (typeof ctx.get === 'function' && ctx.get('fish')) return { provided: false, reason: 'exists' }
  ctx.provide('fish', createFishService(runtime))
  return { provided: true }
}
