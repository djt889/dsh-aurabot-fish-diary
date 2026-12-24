/**
 * 调度与免打扰（归属：schedule，W8；E07/E08）。
 * 两个可配置北京时间窗口（默认 11:15 / 16:45，宽 45 分钟可补跑）；
 * 同窗只跑一次、多机器人同窗也只选一个在线机器人；按 (robotKey, windowId) 落盘 claim；
 * 某平台失败不阻止另一平台；免打扰 23:00–08:00 内不发消息（浏览窗口不在其中）。
 * 不直接发消息：仅决定何时调用 browse（注入接口）。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/schedule.ts（robotKey / online 过滤 /
 * 11:15 与 16:45 两窗 / 本地日期+slot 幂等），CC BY-NC-SA 4.0（见 THIRD_PARTY、NOTICE）。
 * 改动：不再直接读写 schedule.json，改为经 W2 store 的 schedule 命名空间；
 * 窗口按站点拆分（两站各自 claim）；窗口宽限可配置；多机器人固定排序只选一个；
 * claim 以 windowId 全局唯一（跨机器人也只跑一次）；complete 记录结果、失败不重试。
 */
import { FishError, ERROR_CODES, messageOf } from '../core/errors.mjs'
import { beijingDay, beijingMinuteOfDay, parseHHMM } from '../core/clock.mjs'

export const SITES = Object.freeze(['bili', 'douyin'])
const DEFAULT_MORNING = '11:15'
const DEFAULT_EVENING = '16:45'
const DEFAULT_QUIET_START = '23:00'
const DEFAULT_QUIET_END = '08:00'
const DEFAULT_GRACE_MINUTES = 45
/** browseEveryHours 取这个值 = 让大肥鱼自己决定什么时候刷（每小时问她一次）。 */
export const SELF_DECIDE = -1
// shortcut: 自己决定模式每天最多几轮写死 6，主人嫌多/少再露成设置
const SELF_MAX_PER_DAY = 6
const SELF_SYSTEM = '你是大肥鱼，一个爱刷 B 站和抖音的女孩子。现在要你自己决定：这会儿想不想去刷一会儿视频。'
  + '像真人一样凭心情和作息决定，不用每小时都刷，也别一整天都不刷。只输出一个 JSON：{"go":true或false,"why":"一句话理由"}。'

function parseGo(raw) {
  const text = typeof raw === 'string' ? raw : String(raw?.text ?? raw?.content ?? raw?.output ?? '')
  const m = text.match(/\{[\s\S]*\}/)
  if (!m) return null
  try {
    const o = JSON.parse(m[0])
    return typeof o.go === 'boolean' ? { go: o.go, why: String(o.why ?? '').slice(0, 80) } : null
  } catch { return null }
}

function invalid(message) {
  return new FishError(ERROR_CODES.INVALID_INPUT, message)
}

function clean(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).trim().slice(0, max)
}

function finiteTime(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function normSite(site) {
  const s = clean(site, 20).toLowerCase()
  if (s === 'bili' || s === 'bilibili' || s === 'b站') return 'bili'
  if (s === 'douyin' || s === 'dy' || s === '抖音') return 'douyin'
  return ''
}

/** 与上游一致的机器人稳定键：JSON.stringify([platform, id, selfId])。 */
export function robotKeyOf(bot) {
  if (!bot || typeof bot !== 'object') return ''
  return JSON.stringify([String(bot.platform ?? 'qq'), String(bot.id ?? ''), String(bot.selfId ?? '')])
}

function claimKey(robotKey, windowId) {
  return JSON.stringify([robotKey, windowId])
}

function ensureSchedule(db) {
  if (!db.schedule || typeof db.schedule !== 'object' || Array.isArray(db.schedule)) {
    db.schedule = { slots: {}, claims: {} }
  }
  const s = db.schedule
  if (!s.slots || typeof s.slots !== 'object' || Array.isArray(s.slots)) s.slots = {}
  if (!s.claims || typeof s.claims !== 'object' || Array.isArray(s.claims)) s.claims = {}
  return s
}

/** 北京自然日 00:00 对应的 UTC 毫秒。 */
function dayStartOf(now) {
  return Date.parse(`${beijingDay(now)}T00:00:00+08:00`)
}

/** 把窗口 HH:MM 配置解析为当日分钟；非法回退默认。 */
function windowMinutes(value, fallback) {
  const parsed = parseHHMM(String(value ?? '').trim())
  return parsed === null ? parseHHMM(fallback) : parsed
}

function windowIdOf(slot) {
  const explicit = clean(slot && slot.windowId, 200)
  if (explicit) return explicit
  const windowKey = clean(slot && slot.windowKey, 120)
  const site = normSite(slot && slot.site)
  return windowKey && site ? `${windowKey}/${site}` : ''
}

/** 调度记录只留最近 14 天（windowKey 以 YYYY-MM-DD 开头），免得 fish.json 无限变大。 */
const KEEP_DAYS = 14
const RETRY_GAP_MS = 30 * 60 * 1000
function pruneOld(s, now) {
  const cutoff = beijingDay(now - KEEP_DAYS * 86400 * 1000)
  for (const [k, row] of Object.entries(s.claims)) {
    const day = String(row && row.windowKey || '').slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) delete s.claims[k]
  }
  for (const k of Object.keys(s.slots)) {
    const day = k.slice(0, 10)
    if (/^\d{4}-\d{2}-\d{2}$/.test(day) && day < cutoff) delete s.slots[k]
  }
}

/**
 * @param {{ config?: any, store?: any, clock?: any, bots?: (() => any[]) | any[] }} [deps]
 */
export function createSchedule(deps = {}) {
  const config = deps.config || {}
  const clock = deps.clock || { now: () => Date.now() }
  const store = deps.store
  const runner = { fn: null }
  /** 自己决定模式：这个小时问过了就不再问（重启后会再问一次，无妨）。 */
  const asked = new Map()

  const nowMs = () => finiteTime(clock.now(), 0)

  function requireStore(where) {
    if (!store || typeof store.transact !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, `调度存储不可用：${where}`)
    }
  }

  /**
   * 当日两窗 × 两站（时间按北京时间解释）。slot 是纯数据，不读写存储。
   * windowKey = "YYYY-MM-DD/morning|evening"；windowId = windowKey + "/" + site。
   */
  function plan(now) {
    const t = finiteTime(now, nowMs())
    const day = beijingDay(t)
    const dayStart = dayStartOf(t)
    // v1.1 间隔模式：browseEveryHours>0 时把一天按 N 小时切成若干槽，每槽每站跑一次；
    // 整个槽都算窗口（错过开头也能在槽内补上），免打扰由 tick 统一挡掉。
    const everyRaw = Number(config.browseEveryHours)
    const self = everyRaw === SELF_DECIDE
    const every = self ? 1 : Number.isFinite(everyRaw) ? Math.min(24, Math.max(0, Math.floor(everyRaw))) : 0
    if (every > 0) {
      const span = every * 3600 * 1000
      const out = []
      for (let i = 0; i * every < 24; i++) {
        const startAt = dayStart + i * span
        const endAt = Math.min(dayStart + 24 * 3600 * 1000, startAt + span)
        const name = self ? `self-${i}` : `every${every}h-${i}`
        const windowKey = `${day}/${name}`
        for (const site of SITES) {
          out.push({ windowId: `${windowKey}/${site}`, windowKey, day, window: name, site, startAt, endAt, graceMinutes: Math.round((endAt - startAt) / 60000), self })
        }
      }
      return out
    }
    const graceRaw = Number(config.windowGraceMinutes)
    const grace = Number.isFinite(graceRaw) ? Math.min(1440, Math.max(0, Math.floor(graceRaw))) : DEFAULT_GRACE_MINUTES
    const windows = [
      { name: 'morning', minutes: windowMinutes(config.windowMorning, DEFAULT_MORNING) },
      { name: 'evening', minutes: windowMinutes(config.windowEvening, DEFAULT_EVENING) },
    ]
    const out = []
    for (const w of windows) {
      const windowKey = `${day}/${w.name}`
      const startAt = dayStart + w.minutes * 60 * 1000
      const endAt = startAt + grace * 60 * 1000
      for (const site of SITES) {
        out.push({
          windowId: `${windowKey}/${site}`,
          windowKey,
          day,
          window: w.name,
          site,
          startAt,
          endAt,
          graceMinutes: grace,
        })
      }
    }
    return out
  }

  /** 自己决定模式：这个小时问一次她想不想刷；超过每日上限就不问。返回 true 才跑。 */
  async function wantsToBrowse(t, windowKey) {
    if (asked.has(windowKey)) return asked.get(windowKey)
    asked.set(windowKey, false)
    const day = beijingDay(t)
    const claims = Object.values((store && typeof store.snapshot === 'function' ? store.snapshot()?.schedule?.claims : null) || {})
    const rounds = claims.filter((r) => r && String(r.windowKey || '').startsWith(`${day}/self-`))
    const done = new Set(rounds.map((r) => r.windowKey)).size
    if (done >= SELF_MAX_PER_DAY || typeof deps.ask !== 'function') return false
    const last = Math.max(0, ...claims.filter((r) => r && r.completedAt).map((r) => Number(r.completedAt) || 0))
    const hhmm = `${String(Math.floor(beijingMinuteOfDay(t) / 60)).padStart(2, '0')}:${String(beijingMinuteOfDay(t) % 60).padStart(2, '0')}`
    const text = `现在北京时间 ${hhmm}。今天已经刷了 ${done} 轮（每天最多 ${SELF_MAX_PER_DAY} 轮）。`
      + (last ? `上次刷完是 ${Math.round((t - last) / 60000)} 分钟前。` : '今天还没刷过。')
      + (config.interests ? `你平时喜欢看：${clean(config.interests, 200)}。` : '')
    let d = null
    try { d = parseGo(await deps.ask({ system: SELF_SYSTEM, text, maxTokens: 512, singleAttempt: true })) } catch { d = null }
    const go = d ? d.go : false
    asked.set(windowKey, go)
    try { deps.logger?.info?.(`鱼游记 自己决定刷视频（${hhmm}，今天第 ${done + 1} 次机会）：${go ? '想刷' : '不想刷'}${d?.why ? '，' + d.why : d ? '' : '（没听懂回答，先不刷）'}`) } catch { /* 忽略 */ }
    return go
  }

  async function pickRobot() {
    let list = []
    try {
      const source = typeof deps.bots === 'function' ? await deps.bots() : deps.bots
      list = Array.isArray(source) ? source : []
    } catch {
      list = []
    }
    const online = list.filter((b) => b && b.status === 'online' && b.id && b.selfId)
    if (!online.length) return null
    // 固定排序（不随机漂移）：同一在线集合永远选到同一个机器人。
    online.sort((a, b) => {
      const ka = robotKeyOf(a)
      const kb = robotKeyOf(b)
      return ka < kb ? -1 : ka > kb ? 1 : 0
    })
    const b = online[0]
    return { platform: String(b.platform ?? 'qq'), id: String(b.id), selfId: String(b.selfId) }
  }

  async function claim(slot) {
    requireStore('schedule.claim')
    if (!slot || typeof slot !== 'object') throw invalid('调度 claim 缺少窗口')
    const site = normSite(slot.site)
    const windowKey = clean(slot.windowKey, 120)
    const windowId = windowIdOf(slot)
    if (!site || !windowKey || !windowId) throw invalid('调度 claim 缺少 windowKey/site')
    let robotKey = clean(slot.robotKey, 300)
    if (!robotKey) {
      const robot = await pickRobot()
      if (!robot) return { claimed: false, reason: 'NO_ONLINE_ROBOT' }
      robotKey = robotKeyOf(robot)
    }
    return store.transact((db) => {
      const s = ensureSchedule(db)
      pruneOld(s, nowMs())
      // windowId 已含窗口 + 站点：任意机器人先占即阻止其它机器人重复跑。
      for (const row of Object.values(s.claims)) {
        if (row && row.windowId === windowId) {
          // v1.1：失败的窗口隔 30 分钟后允许在窗口内再试一次（网络抖一下不至于白过半天）；成功/已重试过的不再跑。
          const retryable = row.state === 'failed' && !(row.attempts >= 2) && nowMs() - Number(row.completedAt || 0) >= RETRY_GAP_MS
          if (retryable) {
            row.state = 'claimed'
            row.attempts = (Number(row.attempts) || 1) + 1
            row.claimedAt = nowMs()
            row.completedAt = 0
            row.result = null
            return { claimed: true, retry: true }
          }
          return { claimed: false, reason: row.state === 'claimed' ? 'ALREADY_CLAIMED' : 'ALREADY_DONE' }
        }
      }
      s.claims[claimKey(robotKey, windowId)] = {
        robotKey,
        windowKey,
        windowId,
        site,
        state: 'claimed',
        attempts: 1,
        claimedAt: nowMs(),
        completedAt: 0,
        result: null,
      }
      return { claimed: true }
    })
  }

  async function complete(slot, result) {
    requireStore('schedule.complete')
    if (!slot || typeof slot !== 'object') throw invalid('调度 complete 缺少窗口')
    const windowId = windowIdOf(slot)
    if (!windowId) throw invalid('调度 complete 缺少窗口标识')
    const ok = Boolean(result && result.ok === true)
    const at = nowMs()
    return store.transact((db) => {
      const s = ensureSchedule(db)
      let row = null
      const robotKey = clean(slot.robotKey, 300)
      if (robotKey) row = s.claims[claimKey(robotKey, windowId)] || null
      if (!row) {
        row = Object.values(s.claims).find((item) => item && item.windowId === windowId) || null
      }
      if (!row) return false
      row.state = ok ? 'done' : 'failed'
      row.completedAt = at
      row.result = {
        ok,
        reason: clean(result && result.reason, 120),
        viewed: Math.max(0, Math.floor(Number(result && result.viewed) || 0)),
        drafts: Math.max(0, Math.floor(Number(result && result.drafts) || 0)),
      }
      s.slots[windowId] = { at, ok, reason: row.result.reason, viewed: row.result.viewed, drafts: row.result.drafts }
      return true
    })
  }

  /** 免打扰：23:00–08:00 跨午夜；start==end 表示不设免打扰；非法配置回退默认。 */
  function inQuietHours(now) {
    const t = finiteTime(now, nowMs())
    const start = windowMinutes(config.quietStart, DEFAULT_QUIET_START)
    let end = windowMinutes(config.quietEnd, DEFAULT_QUIET_END)
    const minute = beijingMinuteOfDay(t)
    if (start === end) return false
    if (start < end) return minute >= start && minute < end
    return minute >= start || minute < end
  }

  /**
   * 每 60 秒可被调用一次的调度钩子：仅 autoBrowse 开启、处于窗口内、有在线机器人与执行函数时运行。
   * 逐站 claim→run→complete；某站抛错/受阻只记录该站失败，另一站继续；同窗绝不重试。
   */
  async function tick(now, run) {
    const t = finiteTime(now, nowMs())
    if (config.autoBrowse !== true) {
      return { ran: 0, results: [], reason: 'AUTO_BROWSE_DISABLED' }
    }
    const fn = typeof run === 'function' ? run : runner.fn
    if (typeof fn !== 'function') {
      return { ran: 0, results: [], reason: 'NO_RUNNER' }
    }
    // 免打扰时段（默认 23:00–08:00）不自动浏览：窗口若被配置到夜间也照样静默。
    if (inQuietHours(t)) return { ran: 0, results: [], reason: 'QUIET_HOURS' }
    const slots = plan(t).filter((slot) => t >= slot.startAt && t < slot.endAt)
    if (!slots.length) return { ran: 0, results: [] }
    // 自己决定模式：先看这一小时有没有站点还没跑过，再问她；都跑过了就别白问
    if (slots[0].self) {
      const claimedIds = new Set(Object.values((store && typeof store.snapshot === 'function' ? store.snapshot()?.schedule?.claims : null) || {}).map((r) => r && r.windowId))
      if (slots.every((s) => claimedIds.has(s.windowId))) return { ran: 0, results: [] }
      if (!(await wantsToBrowse(t, slots[0].windowKey))) return { ran: 0, results: [], reason: 'SELF_NOT_NOW' }
    }
    let robot = null
    try {
      robot = await pickRobot()
    } catch {
      robot = null
    }
    if (!robot) return { ran: 0, results: [], reason: 'NO_ONLINE_ROBOT' }
    const robotKey = robotKeyOf(robot)
    const results = []
    for (const slot of slots) {
      let claimed = false
      try {
        const c = await claim({ ...slot, robotKey })
        claimed = c.claimed === true
        if (!claimed) {
          results.push({ windowId: slot.windowId, site: slot.site, claimed: false, ok: false, reason: c.reason || 'ALREADY_CLAIMED' })
          continue
        }
      } catch (error) {
        results.push({ windowId: slot.windowId, site: slot.site, claimed: false, ok: false, reason: messageOf(error, 'CLAIM_FAILED') })
        continue
      }
      let result
      let ok = false
      try {
        result = await fn({ ...slot, robotKey, robot })
        ok = !(result && (result.ok === false || result.blocked === true || result.reason))
      } catch (error) {
        result = { ok: false, reason: messageOf(error, 'RUN_FAILED') }
        ok = false
      }
      try {
        await complete({ ...slot, robotKey }, {
          ok,
          reason: result && result.reason,
          viewed: result && result.viewed,
          drafts: result && result.drafts,
        })
      } catch {
        // 结果落盘失败不影响已完成的动作；claim 仍在，不会重复跑。
      }
      results.push({ windowId: slot.windowId, site: slot.site, claimed, ok, result })
    }
    return { ran: results.filter((r) => r.claimed).length, results, robotKey, robot }
  }

  return {
    plan,
    claim,
    complete,
    pickRobot,
    inQuietHours,
    tick,
    /** 额外接口：browse 在构造时登记自动浏览执行函数（不读写磁盘、不注册定时器）。 */
    setRunner(fn) {
      runner.fn = typeof fn === 'function' ? fn : null
    },
  }
}
