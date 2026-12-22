/**
 * 通用硬超时（归属：core，H4）。
 *
 * withDeadline 用 Promise.race + AbortController 给任意外部 await 兜底：
 * - work 可以是 Promise，也可以是 (signal) => Promise；signal 可传给 fetch / ffmpeg.run / ask 等下游。
 * - 超时统一抛出 kind='timeout' 的错误，并在 reject 前调用 controller.abort() 通知下游停手。
 * - ms<=0 立即拒绝且不启动 work；ms 非有限（Infinity/NaN）按 fallback 兜底，缺省 10 分钟硬上限；
 *   任何超时都钳到 DEADLINE_HARD_MAX_MS（10 分钟），永不无限等待。
 * - 定时器无论成功/失败/超时都在 finally 里清掉并 unref，不留活性句柄。
 * - deadline=true 只标记「是这层定时器/预算到点」，供 createBudget 识别整体预算耗尽。
 */

const DEADLINE_MARK = true

/** 硬上限：任何一次外部等待最多 10 分钟（缺省兜底、也钳住调用方给的过大有限值/Infinity）。 */
export const DEADLINE_HARD_MAX_MS = 600000

export function timeoutError(label = 'timeout') {
  const name = typeof label === 'string' && label.trim() ? label.trim() : 'timeout'
  const error = new Error(`${name} 超时`)
  error.kind = 'timeout'
  error.label = name
  error.deadline = DEADLINE_MARK
  return error
}

export function isTimeout(error) {
  return Boolean(error && typeof error === 'object' && error.kind === 'timeout')
}

/**
 * @param {Promise|Function} work Promise，或 (signal) => Promise 的函数
 * @param {number} ms 最大等待毫秒（非有限按 fallbackMs 兜底；超过硬上限一律钳到 10 分钟）
 * @param {string} [label] 超时错误标签（也进错误消息）
 * @param {Function} [onTimeout] 超时回调（createBudget 用它标记预算耗尽）
 * @param {number} [fallbackMs] ms 非有限时的兜底（缺省 DEADLINE_HARD_MAX_MS）
 */
export function withDeadline(work, ms, label = 'timeout', onTimeout, fallbackMs = DEADLINE_HARD_MAX_MS) {
  // N17：只有 number 才按数值；null/undefined/字符串/布尔/数组一律走 fallback 上限，避免 Number(null)=0 立刻 reject。
  const limit = typeof ms === 'number' ? ms : NaN
  if (Number.isFinite(limit) && limit <= 0) return Promise.reject(timeoutError(label))
  let waitMs = limit
  if (!Number.isFinite(waitMs)) {
    const fallback = Number(fallbackMs)
    waitMs = Number.isFinite(fallback) && fallback > 0 ? fallback : DEADLINE_HARD_MAX_MS
  }
  if (waitMs > DEADLINE_HARD_MAX_MS) waitMs = DEADLINE_HARD_MAX_MS
  const controller = new AbortController()
  const signal = controller.signal
  const running = Promise.resolve().then(() => (typeof work === 'function' ? work(signal) : work))
  let timer = null
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      try {
        controller.abort()
      } catch {
        // 中止通知失败不影响超时结论
      }
      try {
        if (typeof onTimeout === 'function') onTimeout()
      } catch {
        // 预算回调失败不影响超时结论
      }
      reject(timeoutError(label))
    }, waitMs)
    if (timer && typeof timer.unref === 'function') timer.unref()
  })
  return Promise.race([running, timeout]).finally(() => {
    if (timer) {
      clearTimeout(timer)
      timer = null
    }
  })
}

/**
 * 整档预算：deadlineAt 是绝对到点时刻（epoch ms）。非有限（Infinity/NaN）按 now()+硬上限兜底；
 * 有限值也钳到不超过 now()+DEADLINE_HARD_MAX_MS，deadlineAt 永远是有限数。
 * remaining() 按传入的 now() 算剩余（永远有限）；now() 非有限视为已超时返回 0；一旦到点，remaining() 恒为 0。
 * run(work, label) 把剩余时间交给 withDeadline；剩余不足时不启动 work 直接超时。
 */
export function createBudget(deadlineAt, now = () => Date.now()) {
  const rawNow = Number(now())
  const base = Number.isFinite(rawNow) ? rawNow : Number(Date.now())
  const rawAt = Number(deadlineAt)
  const hardAt = base + DEADLINE_HARD_MAX_MS
  const at = Number.isFinite(rawAt) ? Math.min(rawAt, hardAt) : hardAt
  let fired = false
  function remaining() {
    if (fired) return 0
    const n = Number(now())
    // N17：时钟读不到（NaN/Infinity）视为已超时，不能传出 NaN 让 withDeadline 回落 600000 越过原 at。
    if (!Number.isFinite(n)) {
      fired = true
      return 0
    }
    const left = at - n
    if (left <= 0) {
      fired = true
      return 0
    }
    return Math.min(left, DEADLINE_HARD_MAX_MS)
  }
  function exhaust() {
    fired = true
  }
  function run(work, label = 'deadline') {
    const left = remaining()
    if (left <= 0) return Promise.reject(timeoutError(label))
    return withDeadline(work, left, label, () => {
      fired = true
    })
  }
  return { remaining, run, exhaust, deadlineAt: at }
}
