import { deepRedact } from '../notify/redact.mjs'

/**
 * 进程内事件总线。事件只做接线与解耦，不承载可靠队列；需要跨重启的状态
 * 必须写进 fish.json（由对应模块的命名空间拥有）。
 *
 * 事件名（带参数说明见 docs/architecture.md「接线点」）：
 *  account.status / account.blocked / account.login
 *  inbound.message / inbound.reply
 *  job.created / job.approved / job.rejected / job.running / job.done / job.unknown / job.failed
 *  share.draft / share.delivered / share.failed
 *  browse.finished / browse.blocked
 *  policy.blocked / gateway.denied
 *  fallback.sent / fallback.undelivered
 */
export const EVENTS = Object.freeze([
  'account.status',
  'account.blocked',
  'account.login',
  'inbound.message',
  'inbound.reply',
  'job.created',
  'job.approved',
  'job.rejected',
  'job.running',
  'job.done',
  'job.unknown',
  'job.failed',
  'share.draft',
  'share.delivered',
  'share.failed',
  'browse.finished',
  'browse.blocked',
  'policy.blocked',
  'gateway.denied',
  'fallback.sent',
  'fallback.undelivered',
])

/**
 * @param {{ onError?: (error: unknown, event: string) => void }} [opts]
 * @returns {{ on: (event: string, fn: (payload: any) => void) => () => void, off: (event: string, fn: Function) => void, emit: (event: string, payload?: any) => number, clear: () => void }}
 */
export function createBus(opts = {}) {
  /** @type {Map<string, Set<Function>>} */
  const handlers = new Map()
  const on = (event, fn) => {
    if (!handlers.has(event)) handlers.set(event, new Set())
    handlers.get(event).add(fn)
    return () => off(event, fn)
  }
  const off = (event, fn) => {
    handlers.get(event)?.delete(fn)
  }
  const emit = (event, payload) => {
    let count = 0
    // fix8：总线出口统一兜底——事件负载整份 deepRedact，任何模块新塞进事件的凭据都不外泄。
    const safePayload = payload === undefined ? undefined : deepRedact(payload)
    for (const fn of [...(handlers.get(event) || [])]) {
      count++
      try {
        fn(safePayload)
      } catch (error) {
        opts.onError?.(error, event)
      }
    }
    return count
  }
  const clear = () => handlers.clear()
  return { on, off, emit, clear }
}
