/**
 * 鱼游记统一错误约定。
 *
 * - 领域失败一律用 FishError：稳定的 `code` 给程序判断，短中文 `message` 给用户看，
 *   `details` 只放可公开的诊断字段（绝不放 cookie / token / 私信原文 / 手机号）。
 * - 适配器把平台异常归一为 PlatformError：`kind` 区分未登录、验证、受限、限流、
 *   不可用、不支持、超时、结果不明；网关只信「明确未发送」的错误才允许后续重试。
 * - 桩函数抛 NotImplementedError（code = NOT_IMPLEMENTED）。
 */
export const ERROR_CODES = Object.freeze({
  NOT_IMPLEMENTED: 'NOT_IMPLEMENTED',
  INVALID_INPUT: 'INVALID_INPUT',
  FORBIDDEN: 'FORBIDDEN',
  NOT_CONFIGURED: 'NOT_CONFIGURED',
  NOT_FOUND: 'NOT_FOUND',
  CONFLICT: 'CONFLICT',
  QUOTA_EXCEEDED: 'QUOTA_EXCEEDED',
  COOLDOWN: 'COOLDOWN',
  BUSY: 'BUSY',
  BLOCKED: 'BLOCKED',
  NEED_APPROVAL: 'NEED_APPROVAL',
  WRITE_DISABLED: 'WRITE_DISABLED',
  PLATFORM_UNSUPPORTED: 'PLATFORM_UNSUPPORTED',
  UNKNOWN_SENT: 'UNKNOWN_SENT',
  EXPIRED: 'EXPIRED',
  TIMEOUT: 'TIMEOUT',
  INTERNAL: 'INTERNAL',
})

export class FishError extends Error {
  /**
   * @param {string} code ERROR_CODES 之一
   * @param {string} message 短中文用户文案
   * @param {Record<string, unknown>} [details] 可公开诊断字段
   */
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'FishError'
    this.code = code
    this.details = details
  }
}

/** 桩函数专用：表示该能力尚未由对应工作包实现。 */
export class NotImplementedError extends FishError {
  /** @param {string} where 形如 "gateway.execute" 的位置标记 */
  constructor(where) {
    super(ERROR_CODES.NOT_IMPLEMENTED, `尚未实现：${where}`, { where })
    this.name = 'NotImplementedError'
  }
}

/** 适配器抛出/返回的平台侧失败，kind 见文件头说明。 */
export class PlatformError extends FishError {
  /**
   * @param {'auth'|'verify'|'restricted'|'login'|'rate_limit'|'unavailable'|'unsupported'|'timeout'|'unknown'} kind
   * @param {string} message
   * @param {{ sent?: boolean, details?: Record<string, unknown> }} [opts]
   */
  constructor(kind, message, opts = {}) {
    super(kind === 'unsupported' ? ERROR_CODES.PLATFORM_UNSUPPORTED : ERROR_CODES.BLOCKED, message, opts.details || {})
    this.name = 'PlatformError'
    this.kind = kind
    /** true=明确没有发出；false=明确已发出；undefined=结果不明 */
    this.sent = opts.sent
  }
}

/** @param {string} where */
export function notImplemented(where) {
  return new NotImplementedError(where)
}

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, unknown>} [details]
 */
export function fail(code, message, details) {
  return new FishError(code, message, details)
}

/** @param {unknown} error */
export function isFishError(error) {
  return error instanceof FishError
}

/**
 * 把任意抛出值收敛成可展示的短文案；不泄露堆栈与内部路径。
 * @param {unknown} error
 * @param {string} [fallback]
 */
export function messageOf(error, fallback = '操作失败，请稍后再试') {
  if (error instanceof FishError) return error.message
  if (error instanceof Error && error.message && error.message.length <= 200) return error.message
  return fallback
}
