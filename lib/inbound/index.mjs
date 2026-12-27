/**
 * 平台私信入站（归属：inbound，W9；C01/C02）。
 * B 站：ctx.bilibili.account(uid).messages 的 history/newSessions；抖音：受管页面读取私信。
 * 每个会话维护游标 + 去重键（平台+账号+会话+消息号）防重复处理；只对显式绑定的
 * 主人账号自动回复，其他人按 responder 的拒答策略；永不自动执行私信里的指令。
 *
 * 实号接口核实（dsh-aurabot-qq 2.0.0-beta.48）：BilibiliAccount.messages 仅有
 * sendText/sendImage/recall，没有 history/newSessions/watch（SDK 内部 messages 的
 * newSessions/history 只活在 adapter-bilibili 的 openAccount 对象里）。因此：
 * - 实时入站优先挂宿主 ctx.middleware（平台私信会话）与 ctx.on('message')；
 * - pollOnce 只在宿主/未来 SDK 真的提供 messages.newSessions/history 时才拉取，
 *   否则如实返回 {available:false, reason:'bili_messages_inbox_unavailable'}，绝不伪造；
 * - 兼容两套字段名：宿主 v0.1 形状（peerId/id/senderId/text/at）与 B 站真实接口形状
 *   （new_sessions 的 session_list[].talker_id/session_type/max_seqno；fetch_session_msgs 的
 *    messages[].msg_key/sender_uid/receiver_id/msg_type/msg_status/content/timestamp；
 *    只收 session_type===1 单聊、只收 sender_uid===talker_id && receiver_id===自己、
 *    跳过已撤回与撤回通知、content 按 msg_type 解析，msg_key/msg_seqno 保持字符串）；
 * - 低频轮询：fish-inbound-poll 每 60000ms 一次（落在调研建议的 30–60 秒区间），
 *   且只在功能开启时（config.dmAutoReply===true || config.dmAutoSendVideo===true）真的拉取；
 *   pollOnce 仍可被宿主显式调用。与 adapter-bilibili 的 3000ms 轮询不同频，避免成倍请求；
 * - 抖音私信页面 DOM 尚未实号确认：必须注入 deps.douyinReader(page)（或平台包提供
 *   等价适配器）才会经 accounts.withPage / ctx.platformAccounts.withPage('抖音') 读取；
 *   没有 reader 时如实返回不可用。
 * 来源参考：vendor/bilibili-browse-64e30a7（网上冲浪 1.4.0，提交 64e30a7，CC BY-NC-SA 4.0）
 * 的 src/schedule.ts 入站轮询与 v0.1 lib/entry.mjs 的 B 站私信中间件思路。
 * 改动：统一事件信封、持久化游标/去重/冷却、blocked 只通知一次、任何异常 pollOnce 不崩。
 */
import { messageOf } from '../core/errors.mjs'
import { stableKey, hashText, hash12 } from '../core/ids.mjs'
import { normalizeEnvelope } from '../router/index.mjs'

const PLATFORM_DM_ALIASES = new Set(['bili', 'bilibili', 'douyin', '抖音'])

// 私信连发合并：最后一条后安静 BATCH_QUIET_MS 没新消息就开始回；从第一条算最多等 BATCH_MAX_MS，
// 到点先回已收到的，之后来的进下一批。config.dmBatchQuietSeconds 可改安静时长（0 = 来一条回一条）。
export const BATCH_QUIET_MS = 6000
export const BATCH_MAX_MS = 30000

function toText(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

function isDmSession(input) {
  const s = input?.session && typeof input.session === 'object' ? input.session : input
  if (!s || typeof s !== 'object') return false
  const platform = String(s.platform ?? s.bot?.platform ?? s.target?.platform ?? '').toLowerCase()
  if (!PLATFORM_DM_ALIASES.has(platform)) return false
  if (s.type === 'group' || s.target?.type === 'group' || s.isDirect === false || s.kind === 'group') return false
  return true
}

function listFrom(raw, keys) {
  if (Array.isArray(raw)) return raw.filter((x) => x && typeof x === 'object')
  if (raw && typeof raw === 'object') {
    for (const key of keys) {
      if (Array.isArray(raw[key])) return raw[key].filter((x) => x && typeof x === 'object')
    }
  }
  return []
}

function normalizeSessions(raw) {
  const list = listFrom(raw, ['sessions', 'session_list', 'sessionList', 'items', 'data', 'list'])
  if (list.length) return list
  if (raw && typeof raw === 'object' && Array.isArray(raw.messages)) return [raw]
  return []
}

function normalizeMessageList(raw) {
  return listFrom(raw, ['messages', 'items', 'data', 'list'])
}

/** B 站消息：跳过已撤回（msg_status===1 且 msg_type!==5）与撤回通知（msg_type===5）。 */
function biliSkipMessage(m) {
  const type = m.msg_type ?? m.msgType
  const status = m.msg_status ?? m.msgStatus
  if (type !== undefined && type !== null && Number(type) === 5) return true
  if (status !== undefined && status !== null && Number(status) === 1 && (type === undefined || type === null || Number(type) !== 5)) return true
  return false
}

function biliBody(m) {
  let body = m.content
  if (typeof body === 'string') {
    const t = body.trim()
    const looksJson = t.length > 1 && ((t[0] === '{' && t[t.length - 1] === '}') || (t[0] === '"' && t[t.length - 1] === '"'))
    if (looksJson) {
      try {
        const pin = JSON.parse(t)
        if (pin !== undefined && pin !== null) body = pin
      } catch {
        // 非法 JSON 就按原字符串用
      }
    }
  }
  return body
}

/** B 站图片（msg_type 2）和自定义表情（msg_type 6）的地址：两者都是 {url,width,height,...}（bilibili-API-collect private_msg_content.md）。 */
function biliMessageMedia(m) {
  const type = Number(m.msg_type ?? m.msgType ?? 0)
  if (type !== 2 && type !== 6) return null
  const body = biliBody(m)
  const url = body && typeof body === 'object' ? toText(body.url) : ''
  return { type: type === 6 ? 'sticker' : 'image', ...(/^https?:\/\//i.test(url) ? { url: url.slice(0, 2000) } : {}) }
}

/** 兼容宿主形状（text）与 B 站真实形状（msg_type + content JSON 字符串 / 分享卡片字段）。 */
function biliMessageText(m) {
  const hasType = m.msg_type !== undefined || m.msgType !== undefined
  if (!hasType) return String(m.text ?? m.content ?? m.message ?? '')
  const type = Number(m.msg_type ?? m.msgType ?? 0)
  const body = biliBody(m)
  if (type === 7) {
    const card = body && typeof body === 'object' ? body : m
    const title = toText(card.title ?? m.title)
    const author = toText(card.author ?? m.author)
    const jump = toText(card.jump_url ?? card.jumpUrl ?? m.jump_url ?? m.jumpUrl)
    const bvid = toText(card.bvid ?? m.bvid)
    const url = jump || (bvid ? `https://www.bilibili.com/video/${bvid}` : '')
    return [`分享视频${title ? `：${title}` : ''}`, author ? `UP：${author}` : '', url].filter(Boolean).join('\n')
  }
  if (typeof body === 'string') return body
  if (body && typeof body === 'object') {
    if (typeof body.content === 'string') return body.content
    if (typeof body.text === 'string') return body.text
  }
  // 图片/表情给回复流程一句话，模型能接着聊（能看图时另附 media）
  if (type === 2) return '[发了一张图片]'
  if (type === 6) return '[发了一个表情包]'
  if (type) return `[消息类型 ${type}]`
  return String(m.text ?? m.message ?? '')
}

function blockedStateOf(error) {
  if (!error || typeof error !== 'object') return null
  const kind = String(error.kind ?? error.state ?? '').toLowerCase()
  if (kind === 'login' || kind === 'auth') return 'login'
  if (kind === 'verify' || kind === 'captcha') return 'verify'
  if (kind === 'restricted' || kind === 'rate_limit' || kind === 'unavailable') return 'restricted'
  if (error.code === 'BLOCKED' || error.code === 'TIMEOUT') return 'restricted'
  return null
}

/**
 * @param {{ ctx?: any, config?: any, store?: any, clock?: any, responder?: any, bus?: any, accounts?: any, biliRead?: any, biliMessages?: { newSessions?: Function, history?: Function } | Function, douyinReader?: Function, signal?: any }} [deps]
 * @returns {{
 *   start: () => Promise<{ started: boolean, reason?: string }>,
 *   stop: () => Promise<void>,
 *   ingest: (event: any) => Promise<{ accepted: boolean, duplicate?: boolean }>,
 *   pollOnce: (now?: number) => Promise<{ ingested: number }>,
 * }}
 */
export function createInbound(deps = {}) {
  const config = deps.config || {}
  const groupsOn = () => config.douyin === true && config.douyinGroupChat !== false
  const dmOn = () => config.dmAutoReply === true || config.dmAutoSendVideo === true
  const clock = deps.clock || { now: () => 0 }
  const memoryInbox = { processed: {}, cursors: {}, blocked: {}, capabilities: {} }
  let running = false
  let queue = Promise.resolve()
  let disposers = []
  let cachedDouyinAccountId = ''
  let lastDouyinRead = 0
  let polling = null
  // 盯未读：上次看到的未读数；-1 表示停靠页上没找到私信入口（退回定时轮询）
  let lastUnread = 0
  let peeking = false
  // 盯未读最近一次是否真读到了角标：读到了就把兜底轮询拉长
  let peekHealthy = false
  let peekPausedUntil = 0
  let nextPeekAt = 0
  // 挂着听：douyinPeek.listen 装好的 WS 信号对象（见 lib/accounts/browser.mjs watchWs）；没有就只靠角标
  let imSignal = null
  // 已经处理过的最后一个信号时间；自己读私信期间（含收尾 5 秒）冒出的帧不算，防止读一次又触发一次
  let signalSeen = 0
  let signalQuietUntil = 0
  // 一小时内跳页到上限：停掉盯角标；听到信号仍去读但 2 分钟最多一次，兜底读缩到 5 分钟（网关 10 分钟就判过期）
  let navOver = false
  let navOverReadAt = 0
  // 只记私信自己跳的页（刷视频的跳页不占私信的额度）
  const dmNavs = []
  // 抖音浏览器正被别的事占着（刷视频/截帧）没读成：到点只重读抖音，别等兜底
  let douyinRetryAt = 0
  // 正在回的私信批数：刷视频看它让路（插话）
  let working = 0
  const random = typeof deps.random === 'function' ? deps.random : Math.random
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  // 合并等待用的定时器：返回取消函数；测试可注入假定时器
  const setTimer = typeof deps.setTimer === 'function'
    ? deps.setTimer
    : (fn, ms) => { const t = setTimeout(fn, ms); t.unref?.(); return () => clearTimeout(t) }
  // 正在等安静的批：convKey → { preps, firstAt, lastAt, cancel }；pendingKeys 防同一条在等待期被重复读到
  const pending = new Map()
  const pendingKeys = new Set()
  // 启动时刻（毫秒）：早于它的旧私信不补回；会话最新序号没变就不再拉历史，省请求。
  let startedAt = 0
  const lastSeq = new Map()

  function now() {
    const value = Number(clock.now?.())
    return Number.isFinite(value) ? value : 0
  }

  function cooldownMs() {
    const hours = Number(config.notifyCooldownHours)
    return (Number.isFinite(hours) && hours >= 0 ? hours : 24) * 3600 * 1000
  }

  function normalizeInboxShape(inbox) {
    if (!inbox.processed || typeof inbox.processed !== 'object') inbox.processed = {}
    if (!inbox.cursors || typeof inbox.cursors !== 'object') inbox.cursors = {}
    if (!inbox.blocked || typeof inbox.blocked !== 'object') inbox.blocked = {}
    if (!inbox.capabilities || typeof inbox.capabilities !== 'object') inbox.capabilities = {}
    return inbox
  }

  async function withInbox(mutator) {
    const store = deps.store
    if (store && typeof store.transact === 'function') {
      try {
        return await store.transact((db) => {
          if (!db || typeof db !== 'object') throw new Error('store db 不可用')
          if (!db.inbox || typeof db.inbox !== 'object') db.inbox = {}
          return mutator(normalizeInboxShape(db.inbox))
        })
      } catch (error) {
        if (error?.code !== 'NOT_IMPLEMENTED') throw error
      }
    }
    return mutator(normalizeInboxShape(memoryInbox))
  }

  function pruneProcessed(inbox) {
    const entries = Object.entries(inbox.processed)
    if (entries.length <= 2000) return
    entries.sort((a, b) => Number(b[1]?.at || 0) - Number(a[1]?.at || 0))
    for (const [key] of entries.slice(2000)) delete inbox.processed[key]
  }

  function emit(name, payload) {
    try {
      deps.bus?.emit?.(name, payload)
    } catch {
      // 事件总线异常不影响入站
    }
  }

  function warn(message) {
    try {
      deps.ctx?.logger?.warn?.(message)
    } catch {
      // ignore logger failures
    }
  }

  /** 归一化 + 算去重键；不合格返回 { reject }。 */
  function prepare(event) {
    let env
    try {
      env = normalizeEnvelope(event, now())
    } catch (error) {
      return { reject: { accepted: false, reason: error?.code === 'INVALID_INPUT' ? 'invalid_envelope' : (error?.code || 'invalid_envelope') } }
    }
    if (!env.messageId) return { reject: { accepted: false, reason: 'missing_message_id' } }
    if (env.platform === 'douyin' && env.kind === 'group') {
      if (!groupsOn() || !/^group:[1-9]\d{0,29}$/.test(env.chatId) || env.fromSelf || !env.text.trim()) return { reject: { accepted: false, reason: 'group_skipped' } }
      if (env.atKnown === false || now() - env.at > 2 * 86400000 || env.at > now() + 60000) return { reject: { accepted: false, reason: 'group_stale' } }
    }
    if (env.selfId && env.senderId === env.selfId) return { reject: { accepted: false, reason: 'self_message' } }
    const accountId = env.selfId || env.botId || ''
    return {
      env,
      accountId,
      dedupeKey: stableKey('inbox-msg', env.platform, accountId, env.chatId, env.messageId),
      convKey: stableKey('inbox-conv', env.platform, accountId, env.kind, env.chatId),
    }
  }

  async function ingest(event) {
    const prep = prepare(event)
    if (prep.reject) return prep.reject
    return processGroup([prep])
  }

  /**
   * 处理一批（同一会话、按时间排好）：一次事务把每条都占成 processing（重启后判重复，不会再回），
   * 只交给回复流程一次，回完每条各记同一个结果，游标停在最后一条。
   */
  async function processGroup(preps) {
    const stamp = now()
    let fresh
    let existing = null
    try {
      fresh = await withInbox((inbox) => {
        const out = []
        for (const p of preps) {
          if (Object.hasOwn(inbox.processed, p.dedupeKey)) {
            existing = inbox.processed[p.dedupeKey]
            continue
          }
          // fix8：入站持久层只留不可逆打码，不存对方会话 id / 消息 id 明文。
          inbox.processed[p.dedupeKey] = {
            status: 'processing',
            at: stamp,
            convKey: p.convKey,
            platform: p.env.platform,
            chatHash: hash12(p.env.chatId),
            messageHash: hash12(p.env.messageId),
          }
          out.push(p)
        }
        pruneProcessed(inbox)
        return out
      })
    } catch (error) {
      return { accepted: false, reason: error?.code || 'store_error' }
    }
    if (!fresh.length) {
      return { accepted: false, duplicate: true, status: existing?.status || 'processing' }
    }
    if (fresh[0].env.platform === 'douyin' && fresh[0].env.kind === 'group') return processDouyinGroup(fresh, stamp)
    if (fresh.length > 1 && typeof deps.responder?.handleBatch !== 'function') {
      // 回复流程不会合并时退回逐条
      let last
      for (const p of fresh) last = await settle([p], await respond([p.env]), stamp)
      return last
    }
    return settle(fresh, await respond(fresh.map((p) => p.env)), stamp)
  }

  async function processDouyinGroup(fresh, stamp) {
    const { convKey } = fresh[0]
    const quiet = (reason) => settle(fresh, { handled: false, reason }, stamp)
    if (!groupsOn()) return quiet('group_off')
    for (const { env } of fresh) {
      try { await deps.journal?.(env, 'user', env.text) } catch { warn('抖音群聊流水写入失败') }
      await deps.responder?.observeGroup?.(env)
    }
    // 跟 QQ 安静模式一样，默认只听；主动插话只对这一批抽一次，避免刷屏。
    const called = fresh.filter(({ env }) => env.mentionedMe || env.text.includes('大肥鱼'))
    const chance = Math.min(0.3, Math.max(0, Number(config.douyinGroupChimeIn) || 0))
    if (!called.length && (!chance || random() >= chance)) return quiet('group_listen')
    // 先占一天的名额，明确没发才退；中途重启和结果不明都不补发。
    const day = clock.day?.() ?? new Date(stamp + 8 * 3600000).toISOString().slice(0, 10)
    const dailyMax = Math.max(0, Math.round(Number(config.douyinGroupDailyMax ?? 30) || 0))
    const reserved = await withInbox((inbox) => {
      const counts = inbox.groupReplies ??= {}
      if (counts[convKey]?.day !== day) counts[convKey] = { day, count: 0 }
      // 填 0 表示不限次数，但照样记数，面板上看得见今天说了多少句。
      if (dailyMax > 0 && counts[convKey].count >= dailyMax) return false
      counts[convKey].count++
      return true
    })
    if (!reserved) return quiet('group_daily_limit')
    const targets = called.length ? called : fresh
    const result = await respond(typeof deps.responder?.handleBatch === 'function' ? targets.map(p => p.env) : [targets.at(-1).env])
    if (!result.replied && !result.unknown && !['UNKNOWN_SENT', 'unknown'].includes(result.reason)) {
      await withInbox((inbox) => {
        const rec = inbox.groupReplies?.[convKey]
        if (rec?.day === day) rec.count--
      })
    }
    return settle(fresh, result, stamp)
  }

  async function respond(envs) {
    let result
    try {
      if (!deps.responder || typeof deps.responder.handle !== 'function') {
        result = { handled: false, reason: 'responder_unavailable' }
      } else {
        result = envs.length > 1 ? await deps.responder.handleBatch(envs) : await deps.responder.handle(envs[0])
      }
    } catch (error) {
      result = { handled: false, unknown: envs[0].kind === 'group', reason: error?.code || 'responder_error' }
    }
    if (!result || typeof result !== 'object') result = { handled: false, reason: 'empty_result' }
    return result
  }

  async function settle(preps, result, stamp) {
    const status = result.replied
      ? 'done'
      : (result.unknown || result.reason === 'UNKNOWN_SENT' || result.reason === 'unknown' ? 'unknown' : (result.handled ? 'done' : 'ignored'))
    try {
      await withInbox((inbox) => {
        for (const { env, accountId, dedupeKey, convKey } of preps) {
          const rec = inbox.processed[dedupeKey]
          if (rec) {
            rec.status = status
            rec.at = stamp
            rec.replied = !!result.replied
            if (result.requestId) rec.requestId = String(result.requestId).slice(0, 120)
            if (result.receipt) rec.receipt = String(result.receipt).slice(0, 120)
            if (result.reason) rec.reason = String(result.reason).slice(0, 80)
          }
          const prev = inbox.cursors[convKey]
          const at = Number(env.at) || stamp
          if (!prev || at >= Number(prev.lastAt || 0)) {
            inbox.cursors[convKey] = {
              platform: env.platform,
              accountHash: hash12(accountId),
              kind: env.kind,
              chatHash: hash12(env.chatId),
              lastMessageHash: hash12(env.messageId),
              lastAt: at,
              at: stamp,
            }
          }
        }
      })
    } catch (error) {
      warn(`游游记入站状态写入失败：${messageOf(error, 'store_error')}`)
    }
    // 事件只带元数据（平台/会话类型/发送者打码/消息 id/字数）；正文可能含凭据或手机号，绝不上总线。
    for (let i = 0; i < preps.length; i++) {
      const { env } = preps[i]
      const meta = {
        platform: env.platform,
        kind: env.kind,
        senderHash: env.senderId ? hash12(String(env.senderId)) : '',
        messageHash: hash12(env.messageId),
        chars: [...String(env.text ?? '')].length,
      }
      emit('inbound.message', {
        ...meta,
        requestId: result.requestId,
        handled: !!result.handled,
        replied: !!result.replied,
      })
      // 一批只回了一句：回执事件只发一次，挂在最后一条上
      if (i === preps.length - 1 && result.replied && result.receipt) {
        emit('inbound.reply', { ...meta, requestId: result.requestId, receipt: result.receipt })
      }
    }
    const out = {
      accepted: true,
      duplicate: false,
      handled: !!result.handled,
      replied: !!result.replied,
      status,
    }
    if (preps.length > 1) out.batch = preps.length
    if (result.requestId) out.requestId = result.requestId
    if (result.reason) out.reason = result.reason
    if (result.receipt) out.receipt = result.receipt
    return out
  }

  function batchQuietMs() {
    const s = Number(config.dmBatchQuietSeconds)
    return Number.isFinite(s) && s >= 0 ? Math.min(s * 1000, BATCH_MAX_MS) : BATCH_QUIET_MS
  }

  /**
   * 所有私信来源（轮询、宿主钩子、挂着听的新消息信号）都从这里进：同一会话的消息先攒着，
   * 安静够了或等满上限再一起处理。安静时长为 0 时立即处理（等同 ingest）。
   */
  async function offer(event) {
    const prep = prepare(event)
    if (prep.reject) return prep.reject
    const quiet = batchQuietMs()
    if (!quiet) return processGroup([prep])
    if (pendingKeys.has(prep.dedupeKey)) return { accepted: false, duplicate: true, status: 'pending' }
    let existing = null
    try {
      existing = await withInbox((inbox) => inbox.processed[prep.dedupeKey] || null)
    } catch {
      existing = null
    }
    if (existing) return { accepted: false, duplicate: true, status: existing.status || 'processing' }
    if (pendingKeys.has(prep.dedupeKey)) return { accepted: false, duplicate: true, status: 'pending' }
    pendingKeys.add(prep.dedupeKey)
    const t = now()
    let b = pending.get(prep.convKey)
    if (!b) {
      b = { preps: [], firstAt: t, lastAt: t, cancel: null }
      pending.set(prep.convKey, b)
    }
    b.preps.push(prep)
    b.lastAt = t
    if (b.cancel) b.cancel()
    const due = Math.min(b.lastAt + quiet, b.firstAt + BATCH_MAX_MS)
    b.cancel = setTimer(() => { fire(prep.convKey, b) }, Math.max(0, due - t))
    return { accepted: true, duplicate: false, status: 'pending' }
  }

  /** 等够了：这批从等待表里摘下（之后来的进下一批），排进串行队列处理。 */
  function fire(convKey, b) {
    if (pending.get(convKey) !== b) return queue
    pending.delete(convKey)
    if (b.cancel) b.cancel()
    const preps = b.preps.sort((x, y) => Number(x.env.at || 0) - Number(y.env.at || 0))
    working++
    queue = queue
      .then(() => processGroup(preps))
      .catch((error) => warn(`鱼游记私信合并处理失败：${messageOf(error, 'batch_failed')}`))
      .finally(() => { working--; for (const p of preps) pendingKeys.delete(p.dedupeKey) })
    return queue
  }

  /** 挂着听的新消息信号接这里：清掉抖音兜底节流，马上读一次；读到的消息照样进 offer 的合并等待。 */
  async function wake() {
    if (!dmOn() && !groupsOn()) return { woke: false, reason: 'dm_off' }
    // 正在读的那一轮可能已经错过这条新消息：等它读完再读一次
    if (polling) await polling.catch(() => {})
    lastDouyinRead = 0
    return pollOnce()
  }

  /** 整合注入的 B 站 messages 适配（由 biliRequest 实现）；未注入或形状不对时回退 ctx.bilibili 原生路径。 */
  function injectedBiliMessages() {
    const injected = deps.biliMessages
    if (injected === undefined || injected === null) return null
    let messages = injected
    if (typeof injected === 'function') {
      try {
        messages = injected()
      } catch {
        messages = null
      }
    }
    if (!messages || (typeof messages.newSessions !== 'function' && typeof messages.history !== 'function')) return null
    return messages
  }

  async function readBili(nowMs) {
    const injected = injectedBiliMessages()
    const ctx = deps.ctx
    const bili = ctx?.bilibili ?? (typeof ctx?.get === 'function' ? ctx.get('bilibili') : null)
    if (!injected && (!bili || typeof bili.account !== 'function')) {
      return { available: false, reason: 'bilibili_unavailable', items: [] }
    }
    let uids = []
    try {
      uids = typeof bili.accounts === 'function' ? bili.accounts() : []
    } catch {
      uids = []
    }
    uids = (Array.isArray(uids) ? uids : []).map(String).filter(Boolean)
    const configured = toText(config.accountUid || config.bili)
    if (configured) uids = [configured]
    if (!uids.length && !injected) return { available: false, reason: 'no_bound_account', items: [] }
    // 注入的 reader 走 biliRequest 的自动选号，不依赖 ctx.bilibili 的账号列表；只读一遍，避免重复会话。
    const targets = injected ? ['*'] : uids
    const items = []
    let available = false
    let failed = false
    let reason = ''
    let blockedState = null
    for (const uid of targets) {
      let messages = injected
      if (!messages) {
        let account
        try {
          account = bili.account(uid)
        } catch (error) {
          const st = blockedStateOf(error)
          if (st) blockedState = st
          if (!reason) reason = error?.code || error?.kind || 'account_unavailable'
          continue
        }
        messages = account?.messages
      }
      const hasNew = typeof messages?.newSessions === 'function'
      const hasHistory = typeof messages?.history === 'function'
      if (!hasNew && !hasHistory) {
        if (!reason) reason = 'bili_messages_inbox_unavailable'
        continue
      }
      available = true
      try {
        let sessions = []
        if (hasNew) sessions = normalizeSessions(await messages.newSessions())
        if (!sessions.length && hasHistory) {
          const raw = await messages.history()
          sessions = normalizeSessions(raw)
          if (!sessions.length) {
            const flat = normalizeMessageList(raw)
            if (flat.length) sessions = [{ peerId: null, messages: flat }]
          }
        }
        for (const sess of sessions) {
          // 只碰用户单聊（session_type===1）；其它会话类型（粉丝团等）不处理。
          const sessType = sess.session_type ?? sess.sessionType
          if (sessType !== undefined && sessType !== null && Number(sessType) !== 1) continue
          const peer = toText(sess.peerId ?? sess.peer_id ?? sess.uid ?? sess.userId ?? sess.talkerId ?? sess.talker_id ?? sess.accountId ?? sess.senderId ?? (typeof sess.id === 'string' || typeof sess.id === 'number' ? sess.id : ''))
          const seq = toText(sess.max_seqno ?? sess.maxSeqno)
          const seqKey = `${uid}:${peer}`
          if (peer && seq && lastSeq.get(seqKey) === seq) continue
          let msgs = Array.isArray(sess.messages) ? sess.messages : null
          // 注入的 reader 走 biliRequest 的自动选号时 uid 为 '*'（未指定账号）：不拿它做自己的 uid 过滤。
          const selfUid = uid === '*' ? '' : String(uid)
          if (!msgs && hasHistory && peer) {
            try {
              msgs = normalizeMessageList(await messages.history(peer))
            } catch (error) {
              const st = blockedStateOf(error)
              if (st) blockedState = st
              continue
            }
          }
          if (peer && seq) lastSeq.set(seqKey, seq)
          for (const m of msgs || []) {
            if (biliSkipMessage(m)) continue
            const mid = toText(m.id ?? m.msgId ?? m.messageId ?? m.msg_key ?? m.msgKey ?? m.msg_seqno ?? m.msgSeqno)
            if (!mid) continue
            if (m.fromSelf === true || m.self === true) continue
            const from = toText(m.senderId ?? m.from ?? m.sender_uid ?? m.senderUid ?? m.uid ?? m.userId ?? peer)
            if (!from || (selfUid && from === selfUid)) continue
            // 真实形状：只收发给自己的（receiver_id===自己）且来自对方单聊（sender_uid===talker_id）。
            if (selfUid && m.receiver_id !== undefined && m.receiver_id !== null && String(m.receiver_id) !== selfUid) continue
            if (peer && m.sender_uid !== undefined && m.receiver_id !== undefined && from !== peer) continue
            const chatId = peer || from
            const rawAt = Number(m.at ?? m.timestamp ?? m.time ?? m.ctime)
            const atKnown = Number.isFinite(rawAt) && rawAt > 0
            // B 站 timestamp 是秒，统一成毫秒：网关拿它和 now() 比 10 分钟时效，秒值会被当成 1970 年而判过期。
            const at = atKnown && rawAt < 1e12 ? rawAt * 1000 : rawAt
            // 启动前的旧消息只当已读，不回。
            if (startedAt && atKnown && at < startedAt) continue
            const media = biliMessageMedia(m)
            items.push({
              platform: 'bili',
              kind: 'dm',
              botId: String(uid),
              selfId: String(uid),
              chatId: String(chatId),
              senderId: from,
              messageId: mid,
              text: biliMessageText(m),
              ...(media ? { media } : {}),
              at: atKnown ? at : nowMs,
              ...(atKnown ? {} : { atKnown: false }),
              site: 'bili',
            })
          }
        }
      } catch (error) {
        failed = true
        const st = blockedStateOf(error)
        if (st) blockedState = st
        if (!reason) reason = error?.code || error?.kind || 'bili_read_failed'
      }
    }
    if (blockedState) return { available: false, blocked: blockedState, reason: reason || blockedState, items: [] }
    if (!available) return { available: false, reason: reason || 'bili_messages_inbox_unavailable', items: [] }
    if (failed && !items.length) return { available: false, reason: reason || 'bili_read_failed', items: [] }
    return { available: true, items }
  }

  async function resolveDouyinAccountId() {
    if (cachedDouyinAccountId) return cachedDouyinAccountId
    let list = []
    try {
      if (deps.accounts && typeof deps.accounts.list === 'function') list = await deps.accounts.list()
    } catch {
      list = []
    }
    const hit = Array.isArray(list) ? list.find((a) => a && (a.site === 'douyin' || a.site === '抖音')) : null
    cachedDouyinAccountId = hit?.uid ? String(hit.uid) : (toText(config.douyinUid) || 'douyin-web')
    return cachedDouyinAccountId
  }

  function douyinItem(m, peer, accountId, nowMs, group = false) {
    if (!m || typeof m !== 'object') return null
    if (group) {
      if (!groupsOn() || !peer.startsWith('group:') || (m.chatId && m.chatId !== peer)) return null
    } else if (peer.startsWith('group:') || m.kind === 'group' || m.type === 'group') return null
    if (m.fromSelf === true || m.self === true) return null
    const mid = toText(m.messageId ?? m.id ?? m.msgId ?? m.msg_id)
    if (!mid) return null
    const senderId = toText(m.senderId ?? m.from ?? m.userId ?? m.uid ?? (group ? '' : peer))
    if (!senderId || senderId === accountId) return null
    const chatId = peer || senderId
    if (!chatId) return null
    const at = Number(m.at ?? m.time ?? m.timestamp ?? m.ctime)
    const atKnown = Number.isFinite(at) && at > 0
    // 启动前的旧消息只当已读，不回（抖音 createdAt 是毫秒）。
    if (startedAt && atKnown && at < startedAt) return null
    return {
      platform: 'douyin',
      kind: group ? 'group' : 'dm',
      ...(group ? { senderName: m.senderName, mentionedMe: m.mentionedMe === true } : {}),
      botId: accountId,
      selfId: accountId,
      chatId: String(chatId),
      senderId,
      messageId: mid,
      text: String(m.text ?? m.content ?? ''),
      ...(m.media && typeof m.media === 'object' ? { media: m.media } : {}),
      at: atKnown ? at : nowMs,
      ...(atKnown ? {} : { atKnown: false }),
      site: 'douyin',
    }
  }

  async function readDouyin(nowMs) {
    const reader = typeof deps.douyinReader === 'function'
      ? deps.douyinReader
      : (typeof deps.readDouyinInbox === 'function' ? deps.readDouyinInbox : null)
    if (!reader) return { available: false, reason: 'douyin_inbox_unavailable', items: [] }
    if (typeof reader.ready === 'function' && reader.ready() !== true) return { available: false, reason: 'douyin_dm_off', items: [] }
    // 每次都要点进会话（会标已读），比 B 站接口重得多：平时靠 peekUnread 盯未读触发，这里只是兜底节流。
    const everyMs = douyinEveryMs()
    if (lastDouyinRead && nowMs - lastDouyinRead < everyMs) return { available: false, reason: 'douyin_throttled', items: [] }
    lastDouyinRead = nowMs
    const found = douyinAccess()
    if (!found) return { available: false, reason: 'platform_accounts_unavailable', items: [] }
    const { pa, siteArg } = found
    let blockedState = null
    let raw
    try {
      raw = await pa.withPage(siteArg, async (page) => {
        const before = navCount(page)
        try { return await reader(page, { now: nowMs }) } finally { noteNav(page, before) }
      }, deps.signal, (state) => {
        if (state === 'login' || state === 'verify' || state === 'restricted') blockedState = state
      })
    } catch (error) {
      const st = blockedStateOf(error) || blockedState
      // 刷视频/截帧正占着浏览器：这次没读成，3–5 秒后再试；刷视频看到 busy() 会在手上这一步做完后让路
      if (!st && error?.code === 'BUSY') {
        lastDouyinRead = 0
        douyinRetryAt = now() + 3000 + Math.floor(random() * 2000)
      }
      const out = { available: false, reason: error?.code || error?.kind || 'douyin_read_failed', items: [] }
      if (st) out.blocked = st
      return out
    } finally {
      signalQuietUntil = now() + 5000
    }
    if (blockedState) return { available: false, blocked: blockedState, reason: blockedState, items: [] }
    if (raw && typeof raw === 'object' && raw.blocked) {
      return { available: false, blocked: String(raw.blocked), reason: String(raw.blocked), items: [] }
    }
    const accountId = await resolveDouyinAccountId()
    const items = []
    if (raw && typeof raw === 'object' && Array.isArray(raw.conversations)) {
      for (const conv of raw.conversations) {
        if (!conv || typeof conv !== 'object') continue
        const peer = toText(conv.peerId ?? conv.conversationId ?? conv.userId ?? conv.chatId ?? conv.id)
        for (const m of Array.isArray(conv.messages) ? conv.messages : []) {
          const item = douyinItem(m, peer, accountId, nowMs, conv.kind === 'group')
          if (item) items.push(item)
        }
      }
    } else {
      const list = listFrom(raw, ['messages', 'items', 'data', 'list'])
      for (const m of list) {
        const peer = toText(m.chatId ?? m.conversationId ?? m.peerId ?? m.senderId ?? m.from ?? m.userId)
        const item = douyinItem(m, peer, accountId, nowMs)
        if (item) items.push(item)
      }
    }
    return { available: true, items }
  }

  async function noteBlocked(site, state, nowMs) {
    let first = false
    try {
      first = await withInbox((inbox) => {
        const prev = inbox.blocked[site]
        if (prev && prev.state === state && nowMs - Number(prev.at || 0) < cooldownMs()) return false
        inbox.blocked[site] = { state, at: nowMs }
        return true
      })
    } catch {
      first = false
    }
    if (first) {
      emit('account.blocked', { site, state, at: nowMs })
      warn(`鱼游记私信入站被平台拦截：${site} ${state}`)
    }
    return first
  }

  async function clearBlocked(site) {
    try {
      await withInbox((inbox) => {
        if (inbox.blocked[site]) delete inbox.blocked[site]
      })
    } catch {
      // ignore
    }
  }

  function douyinEveryMs() {
    const base = Number(deps.douyinEveryMs) || 0
    // 盯未读正常工作时（角标读得到）不用频繁点进会话，兜底间隔拉长到 15 分钟；
    // 跳页超限时角标停了，兜底要短于网关的 10 分钟过期（2026-12-24 🔥 就是 15 分钟才读到、过期没回）
    if (navOver) return Math.max(base, 300000)
    return peekHealthy ? Math.max(base, 900000) : base
  }

  function navCount(page) {
    let st = null
    try { st = typeof page?.navStats === 'function' ? page.navStats() : null } catch { st = null }
    return st && typeof st === 'object' ? { count: Number(st.count) || 0, limit: Number(st.limit) || 0 } : null
  }

  /** 记下这次私信读/盯角标跳了几次页（before 是进浏览器时的计数）；一小时内到上限时报一次警。 */
  function noteNav(page, before) {
    const st = navCount(page)
    if (!st) return
    const t = now()
    for (let i = Math.max(0, st.count - (before ? before.count : st.count)); i > 0; i--) dmNavs.push(t)
    while (dmNavs.length && dmNavs[0] <= t - 3600000) dmNavs.shift()
    const over = st.limit > 0 && dmNavs.length >= st.limit
    if (over && !navOver) warn(`鱼游记读私信一小时内已跳页 ${dmNavs.length} 次（上限 ${st.limit}）：先停掉盯角标，听到新消息 2 分钟最多读一次，兜底 5 分钟读一次`)
    navOver = over
  }

  /** WS 还活着：连着、并且 2 分钟内有过帧（心跳也算）。 */
  function listenHealthy() {
    const w = imSignal
    if (!w || w.alive === false || !w.open) return false
    return now() - Math.max(Number(w.lastHeartbeatAt) || 0, Number(w.openedAt) || 0) < 120000
  }

  /** 听到大帧就去读主人私信（合并回复的去抖由入站之后的流程负责）。 */
  async function onSignal() {
    const at = Number(imSignal?.lastSignalAt) || 0
    if (!at || at <= signalSeen || peeking || polling) return { triggered: false }
    // 超限只限频不停：信号先不消费，2 分钟后下一次醒来再读
    if (navOver && now() - navOverReadAt < 120000) return { triggered: false, reason: 'nav_limit' }
    signalSeen = at
    if (at <= signalQuietUntil) return { triggered: false, reason: 'own_read' }
    if (typeof deps.douyinPeek?.ready === 'function' && deps.douyinPeek.ready() !== true) return { triggered: false }
    if (navOver) navOverReadAt = now()
    await sleep(500 + Math.floor(random() * 1000))
    lastDouyinRead = 0
    await pollOnce().catch(() => {})
    return { triggered: true }
  }

  /** 受管浏览器入口：宿主的 platform-accounts 优先，退回自己的 accounts。 */
  function douyinAccess() {
    const ctx = deps.ctx
    if (ctx?.platformAccounts && typeof ctx.platformAccounts.withPage === 'function') return { pa: ctx.platformAccounts, siteArg: '抖音' }
    let svc = null
    try { svc = typeof ctx?.get === 'function' ? ctx.get('platform-accounts') : null } catch { svc = null }
    if (svc && typeof svc.withPage === 'function') return { pa: svc, siteArg: '抖音' }
    if (deps.accounts && typeof deps.accounts.withPage === 'function') return { pa: deps.accounts, siteArg: 'douyin' }
    return null
  }

  /**
   * 盯抖音未读：浏览器停在不触发已读的停靠页，只读顶栏私信角标。
   * 未读数比上次多就随机等几秒，再读一次主人会话。
   * 停靠页上找不到私信入口（-1，页面改版/没登录）就不接管，照旧按 douyinEveryMs 兜底轮询。
   */
  async function peekDouyin() {
    const peek = deps.douyinPeek
    if (typeof peek !== 'function') return { peeked: false, reason: 'no_peek' }
    if (typeof peek.ready === 'function' && peek.ready() !== true) return { peeked: false, reason: 'douyin_dm_off' }
    if (peeking || polling) return { peeked: false, reason: 'busy' }
    if (now() < peekPausedUntil) return { peeked: false, reason: 'paused' }
    // 跳页超限：盯角标可能要跳回停靠页，先停；私信交给 15 分钟的兜底读
    if (navOver) return { peeked: false, reason: 'nav_limit' }
    const found = douyinAccess()
    if (!found) return { peeked: false, reason: 'platform_accounts_unavailable' }
    peeking = true
    let unread
    try {
      unread = Number(await found.pa.withPage(found.siteArg, async (page) => {
        const before = navCount(page)
        // 顺手装上（或续上）WS 监听；装不上不影响读角标
        if (typeof peek.listen === 'function') {
          try { imSignal = (await peek.listen(page)) || null } catch { imSignal = null }
        }
        try { return await peek(page) } finally { noteNav(page, before) }
      }, deps.signal))
    } catch (error) {
      // BUSY（写动作正占着浏览器）和登录态问题都交给兜底轮询，不在这里报警
      peekHealthy = false
      // 掉登录/要验证：别反复去撞，歇 30 分钟（提醒主人由兜底轮询负责）
      if (blockedStateOf(error)) peekPausedUntil = now() + 1800000
      return { peeked: false, reason: error?.code || error?.kind || 'peek_failed' }
    } finally {
      peeking = false
    }
    if (!Number.isFinite(unread)) unread = -1
    // 刚跳回停靠页，角标没渲染完：这次不算数，基线和健康状态都不动
    if (unread === -2) return { peeked: true, unread, triggered: false, reason: 'parked' }
    const prev = lastUnread
    lastUnread = unread
    peekHealthy = unread >= 0
    if (unread < 0) return { peeked: true, unread, triggered: false, reason: 'no_entry' }
    if (unread <= prev) return { peeked: true, unread, triggered: false }
    // 主人要秒回：只随机歇 0.5–1.5 秒
    await sleep(500 + Math.floor(random() * 1000))
    lastDouyinRead = 0
    await pollOnce().catch(() => {})
    return { peeked: true, unread, triggered: true }
  }

  async function doPoll(nowArg, sites = groupsOn() && !dmOn() ? ['douyin'] : ['bili', 'douyin']) {
    const nowMs = Number.isFinite(Number(nowArg)) && nowArg !== undefined && nowArg !== null ? Number(nowArg) : now()
    const summary = { at: nowMs, ingested: 0, duplicates: 0, sites: {} }
    for (const site of sites) {
      let source
      try {
        source = site === 'bili' ? await readBili(nowMs) : await readDouyin(nowMs)
      } catch (error) {
        source = { available: false, reason: error?.code || 'read_failed', items: [], blocked: blockedStateOf(error) }
      }
      if (!source || typeof source !== 'object') source = { available: false, reason: 'empty_source', items: [] }
      if (source.blocked) {
        const rawState = String(source.blocked)
        const state = rawState === 'login' || rawState === 'auth' ? 'login' : (rawState === 'verify' ? 'verify' : 'restricted')
        const notified = await noteBlocked(site, state, nowMs)
        summary.sites[site] = { available: false, blocked: state, notified, reason: source.reason || state }
        continue
      }
      if (!source.available) {
        summary.sites[site] = { available: false, reason: source.reason || 'unavailable', ingested: 0 }
        continue
      }
      await clearBlocked(site)
      const sorted = [...(Array.isArray(source.items) ? source.items : [])].sort((a, b) => Number(a.at || 0) - Number(b.at || 0))
      let count = 0
      let dup = 0
      for (const item of sorted) {
        try {
          const r = await offer(item)
          if (r.accepted) count++
          else if (r.duplicate) dup++
        } catch (error) {
          warn(`鱼游记入站消息处理失败：${messageOf(error, 'ingest_failed')}`)
        }
      }
      summary.ingested += count
      summary.duplicates += dup
      summary.sites[site] = { available: true, fetched: sorted.length, ingested: count, duplicates: dup }
    }
    return summary
  }

  async function pollOnce(nowArg, sites) {
    if (polling) return polling
    polling = doPoll(nowArg, sites).finally(() => {
      polling = null
    })
    return polling
  }

  function schedule(session) {
    queue = queue
      .then(async () => {
        if (!running) return
        try {
          await offer(session)
        } catch (error) {
          warn(`鱼游记入站钩子处理失败：${messageOf(error, 'hook_failed')}`)
        }
      })
      .catch(() => {})
    return queue
  }

  async function start() {
    if (running) return { started: false, reason: 'already_started' }
    running = true
    startedAt = now()
    disposers = []
    const ctx = deps.ctx
    const hooks = { middleware: false, message: false, poll: false }
    if (ctx && typeof ctx.middleware === 'function') {
      try {
        const off = ctx.middleware((session, next) => {
          try {
            if (running && isDmSession(session) && session?.messageId) schedule(session)
          } catch {
            // 不吞消息、不影响宿主中间件链
          }
          return typeof next === 'function' ? next() : undefined
        })
        if (typeof off === 'function') disposers.push(off)
        hooks.middleware = true
      } catch (error) {
        warn(`鱼游记入站中间件注册失败：${messageOf(error, 'middleware_failed')}`)
      }
    }
    if (ctx && typeof ctx.on === 'function') {
      try {
        const off = ctx.on('message', (session) => {
          if (!running) return
          try {
            if (isDmSession(session)) schedule(session)
          } catch {
            // ignore
          }
        })
        if (typeof off === 'function') disposers.push(off)
        hooks.message = true
      } catch (error) {
        warn(`鱼游记入站事件监听注册失败：${messageOf(error, 'on_failed')}`)
      }
    }
    if (ctx && typeof ctx.setInterval === 'function') {
      try {
        const handle = ctx.setInterval(() => {
          if (!running) return
          if (!dmOn() && !groupsOn()) return
          pollOnce().catch(() => {})
        }, 60000, 'fish-inbound-poll')
        if (typeof handle === 'function') {
          disposers.push(handle)
        } else if (handle && typeof handle.dispose === 'function') {
          disposers.push(() => handle.dispose())
        } else if (handle !== undefined && typeof ctx.clearInterval === 'function') {
          disposers.push(() => ctx.clearInterval(handle))
        }
        hooks.poll = true
      } catch (error) {
        warn(`鱼游记入站轮询注册失败：${messageOf(error, 'interval_failed')}`)
      }
      try {
        const handle = ctx.setInterval(() => {
          if (!running) return
          if (!dmOn() && !groupsOn()) return
          // 上次读私信撞上浏览器忙：到点只重读抖音
          if (douyinRetryAt && now() >= douyinRetryAt && !polling) {
            douyinRetryAt = 0
            lastDouyinRead = 0
            pollOnce(undefined, ['douyin']).catch(() => {})
            return
          }
          // 每 3 秒醒一次：先看 WS 有没有新的大帧，有就去读
          if (imSignal && Number(imSignal.lastSignalAt) > signalSeen) {
            onSignal().catch(() => {})
            return
          }
          // 角标兜底：WS 正常时 2–3 分钟看一眼，WS 断了或没装上照旧 8–15 秒随机，别像机器一样准点
          if (now() < nextPeekAt) return
          const next = () => now() + (listenHealthy() ? 120000 + Math.floor(random() * 60000) : 8000 + Math.floor(random() * 7000))
          nextPeekAt = next()
          // 这次读角标时可能刚装上监听：读完按 WS 现状重新排下一次
          peekDouyin().then(() => { nextPeekAt = next() }, () => {})
        }, 3000, 'fish-inbound-douyin-peek')
        if (typeof handle === 'function') {
          disposers.push(handle)
        } else if (handle && typeof handle.dispose === 'function') {
          disposers.push(() => handle.dispose())
        } else if (handle !== undefined && typeof ctx.clearInterval === 'function') {
          disposers.push(() => ctx.clearInterval(handle))
        }
        hooks.peek = true
      } catch (error) {
        warn(`鱼游记抖音盯未读注册失败：${messageOf(error, 'interval_failed')}`)
      }
    }
    return { started: true, hooks }
  }

  async function stop() {
    if (!running && !disposers.length && !pending.size) return
    running = false
    for (const dispose of disposers.splice(0)) {
      try {
        dispose()
      } catch {
        // ignore
      }
    }
    // 还在等安静的批不丢：停之前先把已收到的回掉（重启后旧消息不再补读，丢了就永远没人回）
    for (const [key, b] of [...pending]) fire(key, b)
    try {
      await queue
    } catch {
      // ignore
    }
  }

  async function flush() {
    // 不等安静了：把正在攒的批立刻处理掉（测试与停机用）
    for (const [key, b] of [...pending]) fire(key, b)
    await queue
  }

  return {
    start,
    stop,
    ingest,
    offer,
    wake,
    pollOnce,
    // 插话：有私信在等安静、在回、或读私信撞上浏览器忙等着重读时为真；刷抖音每一步之前看它，真就先停下让私信用浏览器
    busy: () => running && (!!polling || pending.size > 0 || working > 0 || douyinRetryAt > 0),
    // 扩展方法：测试等待队列、读取已持久化的入站元数据（不含消息正文）。
    flush,
    peekDouyin,
    // 挂着听的现状（给面板/日志看）：WS 是否健康、累计信号数、是否因跳页超限停了主动跳页
    listenStatus: () => ({ healthy: listenHealthy(), signals: Number(imSignal?.signals) || 0, lastSignalAt: Number(imSignal?.lastSignalAt) || 0, navOver }),
    onSignal,
    cursors: async () => withInbox((inbox) => JSON.parse(JSON.stringify(inbox.cursors))),
  }
}
