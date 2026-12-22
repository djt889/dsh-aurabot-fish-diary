/**
 * 主人提醒与风险暂停（归属：notify，W13；D06）。
 * 登录失效、需要验证码、访问受限、连续失败冷却：只私聊绑定主人（绝不进群），
 * 同一站点同一状态在 notifyCooldownHours 内只提醒一次；提醒只说明「需要你在电脑上
 * 完成登录/验证」，不携带 cookie。验证码人工处理：本模块不自动识别、不绕过。
 * 同时把对应站点读取标记为 paused（风控暂停），由主人手动恢复。
 *
 * 存储命名空间：仅 fish.json 的 notices（本模块独占写者），形状：
 *   { paused: { [site]: {site,state,reason,at} },
 *     last: { ['site:state']: at },
 *     reminders: [{ id, site, state, key, message, at, attempts }],
 *     log: [{site,state,at,kind}],
 *     ownerSent?: { [dedupeKey]: { at, receipt } } }
 * ownerSent 只存去重键与回执摘要，不存消息正文，供 fallback 等模块的私聊主人做幂等。
 * 不存 cookie/token/私信原文；detail 只留清洗后的 80 字以内诊断。
 */
import { randomUUID } from 'node:crypto'
import { FishError, ERROR_CODES } from '../core/errors.mjs'
import { stableKey } from '../core/ids.mjs'
import { redactText } from './redact.mjs'

export const NOTIFY_STATES = Object.freeze(['login', 'verify', 'restricted', 'rate_limit', 'failed'])
const SITE_LABEL = Object.freeze({ bili: 'B 站', douyin: '抖音' })
const LOG_MAX = 50

const MESSAGES = Object.freeze({
  login: (site) =>
    `主人的${SITE_LABEL[site]}登录失效了，鱼游记先把${SITE_LABEL[site]}的浏览停一停。` +
    `需要你在电脑上重新扫码或登录，好了之后在面板点「恢复」就好；鱼游记不会自动绕过登录。`,
  verify: (site) =>
    `主人在${SITE_LABEL[site]}遇到验证码或人机验证了，鱼游记先把${SITE_LABEL[site]}的浏览停一停，` +
    `不会自动识别或绕过验证。需要你在电脑上完成验证，好了之后在面板点「恢复」就好。`,
  restricted: (site) =>
    `主人在${SITE_LABEL[site]}的访问被平台限制了，鱼游记先把${SITE_LABEL[site]}的浏览停一停。` +
    `需要你在电脑上确认账号状态，好了之后在面板点「恢复」就好；鱼游记不会换号或重试。`,
  rate_limit: (site) =>
    `${SITE_LABEL[site]}刚才提示操作太频繁，鱼游记先停一停，过一会儿再由主人决定是否恢复；不会自动重试。`,
  failed: (site) =>
    `${SITE_LABEL[site]}连续失败，鱼游记先暂停了这一边的浏览。需要你在电脑上看一眼登录状态，` +
    `好了之后在面板点「恢复」就好。`,
})

function cleanText(value, max = 80) {
  if (value === null || value === undefined) return ''
  return String(value)
    .replace(/[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

// N6：主人私聊正文 800 字上限，但链接行永不截断。
// 超长正文优先截其它行；链接整行保留；链接本身超长则逐条单列，每条单独再发一条只含该链接的私聊（B8）。
// B6：重启收口通知失败后，每次启动最多再补发一次，累计 3 次仍失败才停手并在面板日志里标「通知失败」。
const NOTIFY_RETRY_MAX = 3
const OWNER_TEXT_MAX = 800
function isLinkLine(line) {
  return /https?:\/\/|www\./i.test(line)
}
function linkOnly(line) {
  const m = /https?:\/\/\S+/i.exec(line)
  return m ? m[0] : line
}
// R11：所有长度判断与截断按码点走，不把代理对（emoji/生僻字）切成两半。
const cpChars = (s) => Array.from(String(s ?? ''))
const cpLen = (s) => cpChars(s).length
const cpSlice = (s, n) => cpChars(s).slice(0, Math.max(0, n)).join('')
// R6/N2：extra 只发纯链接，和 fallback 的链接存储上限对齐到 8KB（按 UTF-8 字节计，不切坏多字节字符）；
// 超了说明发不全，如实标 linkTruncated，links[].url 存截断后的值并标 truncated。
const LINK_SEND_MAX = 8192
const utf8Len = (s) => Buffer.byteLength(String(s ?? ''), 'utf8')
/** 按 UTF-8 字节上限安全截断：只在码点边界切，输出字节数永不超过 maxBytes。 */
function utf8Truncate(value, maxBytes) {
  const s = String(value ?? '')
  if (utf8Len(s) <= maxBytes) return s
  const out = []
  let used = 0
  for (const ch of s) {
    const n = utf8Len(ch)
    if (used + n > maxBytes) break
    out.push(ch)
    used += n
  }
  return out.join('')
}
const DEFAULT_SEND_TIMEOUT_MS = 15000
function planOwnerText(full) {
  if (cpLen(full) <= OWNER_TEXT_MAX) return { primary: full, links: [], linkTruncated: false }
  const lines = full.split('\n')
  const linkLines = lines.filter(isLinkLine)
  if (!linkLines.length) return { primary: cpSlice(full, OWNER_TEXT_MAX), links: [], linkTruncated: false }
  const keptLinks = []
  const longLinks = []
  let linkBudget = OWNER_TEXT_MAX
  for (const line of linkLines) {
    if (cpLen(line) <= linkBudget) {
      keptLinks.push(line)
      linkBudget -= cpLen(line) + 1
    } else {
      longLinks.push(linkOnly(line))
    }
  }
  const reserve = keptLinks.reduce((n, l) => n + cpLen(l), 0) + keptLinks.length
  // 预留正文与链接行之间的换行，保证 primary 不超过 800。
  const budget = Math.max(0, OWNER_TEXT_MAX - reserve - 1)
  const body = []
  let used = 0
  for (const line of lines) {
    if (isLinkLine(line)) continue
    const add = (body.length ? 1 : 0) + cpLen(line)
    if (used + add <= budget) {
      body.push(line)
      used += add
      continue
    }
    const room = budget - used - (body.length ? 1 : 0)
    if (room > 0) body.push(cpSlice(line, room))
    break
  }
  const primary = [...body, ...keptLinks].join('\n')
  const links = longLinks.map((url) => {
    const cut = utf8Truncate(url, LINK_SEND_MAX)
    const truncated = cut !== url
    return { url: cut, text: cut, truncated }
  })
  return { primary, links, linkTruncated: links.some((l) => l.truncated) }
}

/**
 * @param {{ config?: any, clock?: any, store?: any, router?: any, identity?: any }} [deps]
 */
export function createNotify(deps = {}) {
  const config = () => (deps.config && typeof deps.config === 'object' ? deps.config : {})
  const now = () => (typeof deps.clock?.now === 'function' ? Number(deps.clock.now()) || 0 : Date.now())
  const store = deps.store
  const router = deps.router

  function ready(where) {
    if (!store || typeof store.transact !== 'function' || typeof store.snapshot !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, '提醒服务尚未就绪。', { where })
    }
  }

  function normSite(site) {
    const s = String(site ?? '').trim().toLowerCase()
    if (s === 'bilibili' || s === 'b 站') return 'bili'
    if (s === '抖音') return 'douyin'
    return s
  }

  function checkSite(site) {
    const s = normSite(site)
    if (!SITE_LABEL[s]) throw new FishError(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin。')
    return s
  }

  function checkState(state) {
    const s = String(state ?? '').trim().toLowerCase()
    if (s === 'auth') return 'login'
    if (s === 'blocked' || s === 'captcha') return 'verify'
    if (NOTIFY_STATES.includes(s)) return s
    return 'login'
  }

  function cooldownMs() {
    const n = Number(config().notifyCooldownHours)
    const hours = Number.isFinite(n) && n >= 0 ? n : 24
    return Math.trunc(hours * 3600 * 1000)
  }

  function notifyEnabled() {
    return config().notifyOwnerOnBlock !== false
  }

  function ownerId() {
    const raw = config().owner
    const s = typeof raw === 'number' ? String(raw) : typeof raw === 'string' ? raw.trim() : ''
    if (/^[1-9]\d*$/.test(s)) return s
    try {
      const owners = store?.snapshot?.()?.identities?.owners
      if (Array.isArray(owners)) {
        const hit = owners.find((o) => typeof o === 'string' && /^[1-9]\d*$/.test(o))
        if (hit) return hit
      }
    } catch { /* 读不到绑定信息时不猜主人 */ }
    return ''
  }

  function hhmm(value, fallback) {
    const m = /^(\d{1,2}):(\d{2})$/.exec(String(value ?? '').trim())
    if (!m) return fallback
    const h = Number(m[1])
    const mi = Number(m[2])
    if (h > 23 || mi > 59) return fallback
    return h * 60 + mi
  }

  /** 免打扰时段（北京时间，可跨午夜）内不发送对外消息；提醒先排队，之后由 flush 补发。 */
  function inQuietHours(at = now()) {
    const c = config()
    const start = hhmm(c.quietStart, 23 * 60)
    const end = hhmm(c.quietEnd, 8 * 60)
    if (start === end) return false
    const d = new Date(at + 8 * 3600 * 1000)
    const mins = d.getUTCHours() * 60 + d.getUTCMinutes()
    return start < end ? mins >= start && mins < end : mins >= start || mins < end
  }

  function stateOf(notices) {
    const n = notices && typeof notices === 'object' ? notices : {}
    if (!n.paused || typeof n.paused !== 'object' || Array.isArray(n.paused)) n.paused = {}
    if (!n.last || typeof n.last !== 'object' || Array.isArray(n.last)) n.last = {}
    if (!Array.isArray(n.reminders)) n.reminders = []
    if (!Array.isArray(n.log)) n.log = []
    return n
  }

  /** 进行中的主人私聊通知（dedupeKey → Promise）：同进程并发的相同键共享一次发送结果，防双方都还没写去重记录就各发一遍。 */
  const ownerInflight = new Map()

  function envelopeFor(owner, text) {
    return {
      platform: String(config().platform || 'qq'),
      kind: 'private',
      botId: String(config().instance || ''),
      selfId: String(config().self || ''),
      chatId: String(owner),
      senderId: 'system',
      text,
      at: now(),
    }
  }

  // R13：同一轮通知的正文与「超长链接补发」是两条消息，各自要有独立的幂等键，
  // 否则两条共用一个键，遇到按 idempotencyKey 去重的直连通道时补发会被吞掉。
  async function send(text, site = '', state = '', part = '') {
    if (typeof router?.replyText !== 'function') return { ok: false, reason: 'router-unavailable' }
    try {
      const owner = ownerId()
      if (!owner) return { ok: false, reason: 'no-owner' }
      const env = envelopeFor(owner, text)
      // N3：发送限时 15s（deps.sendTimeoutMs 可覆盖）；超时按失败走 B6 重试，绝不拖住 app.start。
      const timeoutMs = Number(deps.sendTimeoutMs) > 0 ? Number(deps.sendTimeoutMs) : DEFAULT_SEND_TIMEOUT_MS
      // direct + privateOnly：主人提醒由宿主直连私聊发出，不进群、不等审批、不消耗分享额度。
      const pending = Promise.resolve().then(() => router.replyText(env, text, {
        direct: true,
        privateOnly: true,
        purpose: 'notify',
        idempotencyKey: stableKey('notify', site, state, String(owner), String(env.at), part).slice(0, 32),
      }))
      let timer = null
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ ok: false, reason: 'send-timeout' }), timeoutMs)
      })
      let res
      try {
        res = await Promise.race([pending, timeout])
      } finally {
        if (timer) clearTimeout(timer)
      }
      return res && res.ok === true ? { ok: true, receipt: res.receipt } : { ok: false, reason: res?.reason || 'send-failed' }
    } catch {
      return { ok: false, reason: 'send-failed' }
    }
  }

  async function markNotified(site, state) {
    const key = `${site}:${state}`
    const at = now()
    await store.transact((db) => {
      const n = stateOf(db.notices)
      n.last[key] = at
      n.reminders = n.reminders.filter((r) => r && `${r.site}:${r.state}` !== key)
      n.log.push({ site, state, at, kind: 'block', event: 'notify.blocked', text: '已私聊提醒主人；同一状态冷却内不重复打扰。' })
      if (n.log.length > LOG_MAX) n.log = n.log.slice(-LOG_MAX)
      db.notices = n
    })
  }

  const notify = {
    /**
     * 私聊通知主人（只走主人 QQ 私聊，绝不进群）。供降级等模块调用：
     * 同一 dedupeKey 只发一次；免打扰时段也照发（是本次操作的直接结果，不是主动提醒风暴）。
     * retryable/retryFailed 只给重启收口这类启动时的固定句式用：失败正文留档，下次启动最多再试到 3 次。
     * @param {{ text: string, kind?: string, dedupeKey?: string, data?: any,
     *   retryable?: boolean, retryFailed?: boolean }} input
     * @returns {Promise<{notified: boolean, deduped?: boolean, receipt?: any, reason?: string,
     *   linkDelivered?: boolean, links?: {url: string, delivered: boolean}[], linkTruncated?: boolean,
     *   linkFailed?: string, failed?: boolean, attempts?: number, exhausted?: boolean}>}
     */
    async owner(input = {}) {
      const rawText = input && typeof input.text === 'string' ? input.text : ''
      const cleaned = rawText
        .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g, ' ')
        .replace(/[ \t]+/g, ' ')
        .trim()
      // 主人通知正文过一遍敏感信息脱敏（cookie/token/Bearer/长串凭据等 → ***）。
      const full = redactText(cleaned).trim()
      if (!full) return { notified: false, reason: 'empty-text' }
      // N6：链接行整行保留，正文超 800 先截其它内容；链接本身超长则逐条单发（B8）。
      const plan = planOwnerText(full)
      const dedupeKey = typeof input.dedupeKey === 'string' && input.dedupeKey.trim()
        ? input.dedupeKey.trim().slice(0, 160)
        : ''
      let prevEntry = null
      if (dedupeKey) {
        try {
          const prev = store?.snapshot?.()?.notices?.ownerSent?.[dedupeKey]
          if (prev && prev.at !== undefined) {
            prevEntry = prev
            // R9：主条没发出去的记录也算「已经尝试过」，避免直调重发；但状态如实说没发成，不谎报已通知。
            if (prev.failed === true) {
              // B6：失败的单不能永久挡住。启动收口用 retryFailed 重新走一次，累计 3 次失败后如实标 exhausted。
              const attempts = Number(prev.attempts) || 1
              const canRetry = input.retryFailed === true && attempts < NOTIFY_RETRY_MAX
              if (!canRetry) {
                return {
                  notified: false, deduped: true, failed: true, reason: prev.reason || 'send-failed',
                  linkDelivered: false, attempts,
                  ...(attempts >= NOTIFY_RETRY_MAX ? { exhausted: true } : {}),
                }
              }
            } else {
              return {
                notified: true, deduped: true, receipt: prev.receipt ?? undefined,
                linkDelivered: prev.linkDelivered !== false,
                ...(Array.isArray(prev.links) ? { links: prev.links } : {}),
                ...(prev.linkTruncated === true ? { linkTruncated: true } : {}),
              }
            }
          }
        } catch { /* 读不到去重记录就当没发过 */ }
        // 同 dedupeKey 已经有发送在进行中：等那一次的结果（不重复发），并如实标成 deduped。
        if (ownerInflight.has(dedupeKey)) {
          const out = await ownerInflight.get(dedupeKey)
          return out && out.notified === true ? { ...out, deduped: true } : out
        }
      }
      const deliever = async () => {
        const parts = []
        if (plan.primary) parts.push({ text: plan.primary, part: 'primary', link: -1 })
        plan.links.forEach((link, i) => parts.push({ text: link.text, part: `link-${i + 1}`, link: i }))
        if (!parts.length) return { notified: false, reason: 'empty-text' }
        const delivered = plan.links.map(() => false)
        let receipt
        let failReason = ''
        let primaryFailed = false
        for (let i = 0; i < parts.length; i += 1) {
          const res = await send(parts[i].text, 'owner', String(input.kind || 'notice'), parts[i].part)
          if (!res.ok) {
            failReason = res.reason || 'send-failed'
            if (parts[i].part === 'primary') primaryFailed = true
            break // 正文没发出去，或正文已达主人只差超长链接那一条
          }
          if (parts[i].link < 0) receipt = res.receipt
          // 链接本身超 8KB 时只发出了前一段，不谎报「完整链接已送达」。
          else delivered[parts[i].link] = plan.links[parts[i].link].truncated !== true
        }
        const links = plan.links.map((link, i) => ({
          url: link.url,
          delivered: delivered[i],
          ...(link.truncated === true ? { truncated: true } : {}),
        }))
        // B8：每条超长链接都完整送达时 linkDelivered 才为真；截断或失败逐条如实记进 links。
        const linkDelivered = !primaryFailed && delivered.every(Boolean)
        const failedLink = plan.links.some((link, i) => !delivered[i] && link.truncated !== true)
        const attempts = (Number(prevEntry?.attempts) || 0) + 1
        if (dedupeKey && store && typeof store.transact === 'function') {
          try {
            await store.transact((db) => {
              const n = stateOf(db.notices)
              const sent = n.ownerSent && typeof n.ownerSent === 'object' && !Array.isArray(n.ownerSent) ? n.ownerSent : {}
              const entry = { at: now(), receipt: receipt ?? null, linkDelivered, attempts, kind: String(input.kind || 'notice') }
              if (plan.links.length) entry.links = links
              // R9：失败也落一条，带 failed 标记，让直调重发被挡住且状态如实。
              if (primaryFailed) {
                entry.failed = true
                entry.reason = failReason || 'send-failed'
                // 只给显式 retryable 的单（重启收口固定句）留一份正文副本，供下次启动有限重试。
                if (input.retryable === true) entry.text = utf8Truncate(full, LINK_SEND_MAX)
              } else if (failedLink) {
                entry.linkFailed = failReason || 'link-failed'
              }
              if (plan.linkTruncated === true) entry.linkTruncated = true
              sent[dedupeKey] = entry
              const keys = Object.keys(sent)
              if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete sent[k]
              n.ownerSent = sent
              if (primaryFailed && attempts >= NOTIFY_RETRY_MAX) {
                entry.exhausted = true
                // N1：耗尽只告警一次；retryFailed 之后看到该标记就跳过，不再计 tried/返回 items/写日志。
                entry.exhaustedNotified = true
                n.log.push({
                  site: 'owner', state: 'failed', at: now(), kind: 'notify', event: 'notify.failed',
                  text: `通知失败：主人私聊连续 ${NOTIFY_RETRY_MAX} 次没发出去，已停止自动重试；请检查主人私聊通道或绑定。`,
                })
                if (n.log.length > LOG_MAX) n.log = n.log.slice(-LOG_MAX)
              }
              db.notices = n
            })
          } catch { /* 去重记录失败不影响已发送结果 */ }
        }
        if (primaryFailed) {
          return {
            notified: false, deduped: false, failed: true, reason: failReason || 'send-failed', linkDelivered: false,
            attempts,
            ...(plan.linkTruncated === true ? { linkTruncated: true } : {}),
            ...(attempts >= NOTIFY_RETRY_MAX ? { exhausted: true } : {}),
          }
        }
        return {
          notified: true, deduped: false, linkDelivered, attempts,
          ...(plan.links.length ? { links } : {}),
          ...(plan.linkTruncated === true ? { linkTruncated: true } : {}),
          ...(receipt ? { receipt } : {}),
          ...(failedLink ? { linkFailed: failReason || 'link-failed' } : {}),
        }
      }
      if (!dedupeKey) return await deliever()
      let settle = null
      const gate = new Promise((resolve) => { settle = resolve })
      ownerInflight.set(dedupeKey, gate)
      let out
      try {
        out = await deliever()
      } catch (error) {
        out = { notified: false, reason: (error && typeof error.code === 'string' && error.code) || 'send-failed' }
      } finally {
        try { settle(out) } finally { ownerInflight.delete(dedupeKey) }
      }
      return out
    },

    /**
     * 记录一次平台阻断：立刻标记该站点暂停，并按冷却/免打扰决定是否私聊主人。
     * @param {{site:'bili'|'douyin', state?: string, detail?: string}} input
     * @returns {Promise<{paused:true, notified:boolean, deduped?:boolean, pending?:boolean, disabled?:boolean}>}
     */
    async block(input) {
      ready('notify.block')
      const site = checkSite(input?.site)
      const state = checkState(input?.state)
      const detail = cleanText(input?.detail)
      const key = `${site}:${state}`
      const at = now()
      let prev
      try {
        prev = await store.transact((db) => {
          const n = stateOf(db.notices)
          n.paused[site] = { site, state, reason: state, at }
          const lastAt = Number(n.last[key] || 0)
          const existing = n.reminders.find((r) => r && `${r.site}:${r.state}` === key)
          db.notices = n
          return { lastAt, queued: !!existing, changed: true }
        })
      } catch {
        // 存储失败也要让调用方知道没能持久化暂停（fail-closed 由读路径处理），不抛出平台细节。
        throw new FishError(ERROR_CODES.INTERNAL, '保存暂停状态失败。')
      }
      if (!notifyEnabled()) return { paused: true, notified: false, disabled: true }
      if (at - prev.lastAt < cooldownMs()) return { paused: true, notified: false, deduped: true }
      const text = MESSAGES[state](site)
      const queuedKey = key
      // 免打扰或无路由/发送失败：进入待发队列（同一站点同一状态只排一条），由 flush 补发。
      // why 落进日志：免打扰 / 没找到主人 / 发送失败原因，免得事后只剩一句「已排队」查不出根因。
      const queue = async (attempted, why) => {
        try { deps.logger?.warn?.(`鱼游记：${site} 被拦提醒没发出，先排队（${why}）`) } catch { /* 日志失败不影响排队 */ }
        await store.transact((db) => {
          const n = stateOf(db.notices)
          const existing = n.reminders.find((r) => r && `${r.site}:${r.state}` === queuedKey)
          if (existing) {
            existing.attempts = Number(existing.attempts || 0) + (attempted ? 1 : 0)
            existing.message = text
            existing.at = existing.at || at
          } else {
            n.reminders.push({
              id: 'nt_' + randomUUID().replace(/-/g, '').slice(0, 16),
              site,
              state,
              key: queuedKey,
              message: text,
              at,
              attempts: attempted ? 1 : 0,
            })
          }
          if (n.reminders.length > 20) n.reminders = n.reminders.slice(-20)
          n.log.push({ site, state, at, kind: 'queued', event: 'notify.queued', reason: why, text: '提醒已排队（免打扰、发送失败或暂未绑定主人），稍后补发。' })
          if (n.log.length > LOG_MAX) n.log = n.log.slice(-LOG_MAX)
          db.notices = n
        })
      }
      if (inQuietHours(at) || !ownerId()) {
        await queue(false, inQuietHours(at) ? 'quiet-hours' : 'no-owner')
        return { paused: true, notified: false, pending: true }
      }
      const sent = await send(text, site, state)
      if (!sent.ok) {
        await queue(true, cleanText(sent.reason, 40) || 'send-failed')
        return { paused: true, notified: false, pending: true }
      }
      await markNotified(site, state)
      return { paused: true, notified: true, deduped: false }
    },

    /** 主动暂停某站点（不发送提醒）。 */
    async pause(site, reason = 'manual') {
      ready('notify.pause')
      const s = checkSite(site)
      const at = now()
      await store.transact((db) => {
        const n = stateOf(db.notices)
        n.paused[s] = { site: s, state: 'manual', reason: cleanText(reason, 40) || 'manual', at }
        n.log.push({ site: s, state: 'manual', at, kind: 'pause', event: 'notify.paused', text: '主人手动暂停该站点。' })
        if (n.log.length > LOG_MAX) n.log = n.log.slice(-LOG_MAX)
        db.notices = n
      })
      return { paused: true, site: s }
    },

    /** 主人手动恢复：清除暂停标记与该站点未发的提醒；冷却时间保留，避免立刻再被提醒风暴淹没。 */
    async resume(site) {
      ready('notify.resume')
      const s = checkSite(site)
      await store.transact((db) => {
        const n = stateOf(db.notices)
        delete n.paused[s]
        n.reminders = n.reminders.filter((r) => !(r && r.site === s))
        // v1.1：恢复后清掉该站点的提醒冷却，否则冷却期内再次被拦截不会再告诉主人。
        if (n.last && typeof n.last === 'object') {
          for (const k of Object.keys(n.last)) if (k.startsWith(s + ':')) delete n.last[k]
        }
        n.log.push({ site: s, state: 'resume', at: now(), kind: 'resume', event: 'notify.resumed', text: '已恢复该站点。' })
        if (n.log.length > LOG_MAX) n.log = n.log.slice(-LOG_MAX)
        db.notices = n
      })
      return { resumed: true, site: s }
    },

    /** 该站点是否处于风控/登录暂停（读路径据此跳过而不打网络）。 */
    async paused(site) {
      const s = normSite(site)
      if (!SITE_LABEL[s]) return false
      try {
        const snap = store?.snapshot?.()
        return !!(snap?.notices?.paused && snap.notices.paused[s])
      } catch {
        return false
      }
    },

    /** 尚未送达主人的提醒（面板与测试用）。 */
    async pending() {
      try {
        const list = store?.snapshot?.()?.notices?.reminders
        return Array.isArray(list) ? JSON.parse(JSON.stringify(list)) : []
      } catch {
        return []
      }
    },

    /** 补发排队提醒（由 W13 心跳在 tick 后调用）：免打扰期间不动；发送成功才出队。 */
    async flush(at = now()) {
      if (!store || typeof store.snapshot !== 'function') return { sent: 0, pending: 0 }
      const snap = store.snapshot()
      const list = Array.isArray(snap?.notices?.reminders) ? snap.notices.reminders.slice() : []
      if (!list.length) return { sent: 0, pending: 0 }
      if (inQuietHours(at) || !ownerId()) return { sent: 0, pending: list.length }
      let sent = 0
      for (const r of list) {
        if (!r || !SITE_LABEL[r.site]) continue
        const key = `${r.site}:${r.state}`
        const last = Number(store.snapshot()?.notices?.last?.[key] || 0)
        if (at - last < cooldownMs()) {
          // 冷却内已经提醒过：直接丢掉重复排队项。
          await store.transact((db) => {
            const n = stateOf(db.notices)
            n.reminders = n.reminders.filter((x) => !(x && x.key === key))
            db.notices = n
          })
          continue
        }
        const text = MESSAGES[r.state]?.(r.site) || r.message || MESSAGES.login(r.site)
        const res = await send(text, r.site, r.state)
        if (res.ok) {
          sent += 1
          await markNotified(r.site, r.state)
        } else {
          await store.transact((db) => {
            const n = stateOf(db.notices)
            const hit = n.reminders.find((x) => x && x.key === key)
            if (hit) hit.attempts = Number(hit.attempts || 0) + 1
            db.notices = n
          })
          break // 路由不发就别轰炸，下一轮心跳再试
        }
      }
      const pending = Array.isArray(store.snapshot()?.notices?.reminders) ? store.snapshot().notices.reminders.length : 0
      return { sent, pending }
    },

    /**
     * B6：重试「启动时没发出去」的主人通知。只处理 ownerSent 里带正文副本的失败单（重启收口固定句），
     * 每单累计最多 3 次；返回逐单结果，供调用方打 warn 日志 / 面板状态。fallback 等其它通知不会被重试。
     */
    async retryFailed(prefix = '') {
      const pre = typeof prefix === 'string' ? prefix : ''
      const items = []
      try {
        const sent = store?.snapshot?.()?.notices?.ownerSent
        if (!sent || typeof sent !== 'object') return { tried: 0, notified: 0, failed: 0, exhausted: 0, items }
        // N1：耗尽的单只告警一次。标记写进 ownerSent[key].exhaustedNotified；之后每次启动直接跳过，不计 tried。
        const markExhaustedNotified = async (key) => {
          try {
            await store.transact((db) => {
              const n = stateOf(db.notices)
              const entry = n.ownerSent && typeof n.ownerSent === 'object' ? n.ownerSent[key] : null
              if (entry) {
                entry.exhausted = true
                entry.exhaustedNotified = true
              }
              db.notices = n
            })
          } catch { /* 标记写失败最多导致下次再报一次，不冒充成功 */ }
        }
        for (const key of Object.keys(sent)) {
          const prev = sent[key]
          if (!key.startsWith(pre) || !prev || prev.failed !== true) continue
          if (prev.exhaustedNotified === true) continue
          const attempts = Number(prev.attempts) || 1
          if (prev.exhausted === true || attempts >= NOTIFY_RETRY_MAX || typeof prev.text !== 'string' || !prev.text) {
            // 首次遇到已耗尽（或旧记录没带标记）的单：写标记并如实报一次 exhausted。
            await markExhaustedNotified(key)
            items.push({ key, id: key.slice(pre.length), attempts, notified: false, exhausted: true })
            continue
          }
          const res = await notify.owner({
            text: prev.text,
            kind: typeof prev.kind === 'string' ? prev.kind : 'restart',
            dedupeKey: key,
            retryable: true,
            retryFailed: true,
          })
          if (res?.exhausted === true) await markExhaustedNotified(key)
          items.push({
            key, id: key.slice(pre.length), attempts: Number(res?.attempts) || attempts + 1,
            notified: res?.notified === true,
            ...(typeof res?.reason === 'string' ? { reason: res.reason } : {}),
            ...(res?.exhausted === true ? { exhausted: true } : {}),
          })
        }
      } catch { /* 重试通道失败不冒泡，交给调用方按条记录 */ }
      const notified = items.filter((x) => x.notified === true).length
      const exhausted = items.filter((x) => x.exhausted === true).length
      return { tried: items.length, notified, failed: items.length - notified - exhausted, exhausted, items }
    },

    /** 脱敏视图（面板用）：只含状态与时间，不含消息细节/主人号。 */
    async view() {
      try {
        const snap = store?.snapshot?.()
        const n = stateOf(snap?.notices ? JSON.parse(JSON.stringify(snap.notices)) : {})
        return {
          paused: Object.fromEntries(Object.entries(n.paused).map(([k, v]) => [k, { state: v.state, at: v.at }])),
          last: { ...n.last },
          pending: n.reminders.length,
          log: n.log.slice(-10),
        }
      } catch {
        return { paused: {}, last: {}, pending: 0, log: [] }
      }
    },
  }
  return notify
}
