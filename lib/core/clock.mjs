/**
 * 时钟与北京时间口径。全模块只通过注入的 clock 取时间，禁止直接 Date.now()，
 * 这样 fake clock 能离线跨日、跨重启、跨窗口验收。
 */
export const BEIJING_OFFSET_MS = 8 * 60 * 60 * 1000

/** @param {number} ms @returns {string} 北京时间自然日 YYYY-MM-DD */
export function beijingDay(ms) {
  return new Date(ms + BEIJING_OFFSET_MS).toISOString().slice(0, 10)
}

/** @param {number} ms @returns {number} 北京时间当日已过分钟数 0..1439 */
export function beijingMinuteOfDay(ms) {
  const d = new Date(ms + BEIJING_OFFSET_MS)
  return d.getUTCHours() * 60 + d.getUTCMinutes()
}

/**
 * @param {number | (() => number)} [now] 毫秒时间戳或取时函数
 * @returns {{ now: () => number, day: () => string, minuteOfDay: () => number }}
 */
export function createClock(now = Date.now) {
  const read = typeof now === 'function' ? now : () => Number(now)
  const clock = {
    now: () => Number(read()),
    day: () => beijingDay(read()),
    minuteOfDay: () => beijingMinuteOfDay(read()),
  }
  return clock
}

/**
 * 把 "HH:MM" 解析为当日分钟数；非法返回 null。
 * @param {string} hhmm
 */
export function parseHHMM(hhmm) {
  const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(String(hhmm || '').trim())
  return m ? Number(m[1]) * 60 + Number(m[2]) : null
}
