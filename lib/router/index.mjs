/**
 * 来源 / 执行 / 回执路由（归属：router，W9；A07/C04/C05）。
 * 统一信封：{ platform:'qq'|'bili'|'douyin', kind:'group'|'private'|'dm', botId, selfId,
 *   chatId, senderId, senderRole, messageId?, text, site?, at }。
 * 默认回原会话（原平台 + 原 chatId）；不把主人在私聊的审批/内容发到群里。
 * 回执带 requestId 与目标平台，unknown 时回「结果不明，请站内核对，勿重试」。
 *
 * 来源参考：vendor/bilibili-browse-64e30a7（网上冲浪 1.4.0，提交 64e30a7，CC BY-NC-SA 4.0）
 * 的 src/index.ts 与 src/share.ts 的分享目标/真实回执思路；回执号解析思路同 v0.1
 * lib/entry.mjs 的 receiptIds。
 * 改动：新增统一信封归一化（QQ 群/私聊、B 站私信、抖音私信）；所有业务发送经
 * gateway.execute（share/dmReply/dmSendVideo）；缺回执一律 unknown，不宣称已发；
 * 卡片明确未发出才降级文本，unknown 绝不降级重发；新增仅主人私聊的审批保护与
 * 可选直连宿主传输（用于主人提醒/降级话术/审批卡）。
 */
import { FishError, ERROR_CODES, messageOf } from '../core/errors.mjs'
import { stableKey } from '../core/ids.mjs'
import { redactText, deepRedact } from '../notify/redact.mjs'

export const UNKNOWN_TEXT = '结果不明，请站内核对，勿重试'

const PLATFORM_ALIASES = Object.freeze({
  qq: 'qq',
  bilibili: 'bili',
  bili: 'bili',
  'b站': 'bili',
  'b 站': 'bili',
  douyin: 'douyin',
  '抖音': 'douyin',
})

const SITE_ALIASES = Object.freeze({ bili: 'bili', bilibili: 'bili', douyin: 'douyin' })

/** @param {unknown} value */
export function mapPlatform(value) {
  const key = String(value ?? '').trim().toLowerCase()
  return PLATFORM_ALIASES[key] || ''
}

function toText(value) {
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/** 按码点截断，不把代理对切成两半。 */
function clampText(value, max) {
  const chars = Array.from(String(value ?? ''))
  return chars.length <= max ? chars.join('') : chars.slice(0, max).join('')
}

/**
 * 把宿主会话事件 / 旧 v0.1 session / 已归一化信封统一成信封。
 * 纯函数；at 缺失时使用传入的 now（由调用方从注入 clock 取，不直接 Date.now）。
 * @param {any} event
 * @param {number} [now]
 */
export function normalizeEnvelope(event, now = 0) {
  if (!event || typeof event !== 'object') {
    throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的消息事件')
  }
  const src = event.envelope && typeof event.envelope === 'object'
    ? event.envelope
    : (event.session && typeof event.session === 'object' ? event.session : event)
  const platform = mapPlatform(src.platform ?? src.bot?.platform ?? src.target?.platform ?? src.channel?.platform)
  if (!platform) throw new FishError(ERROR_CODES.INVALID_INPUT, '未知的消息平台')
  const explicitKind = typeof src.kind === 'string' ? src.kind.toLowerCase() : ''
  const looksDirect = src.isDirect === true || src.type === 'private' || src.target?.type === 'private' || explicitKind === 'private' || explicitKind === 'dm'
  let kind
  if (platform === 'qq') {
    const looksGroup = explicitKind === 'group' || src.type === 'group' || src.isDirect === false
    kind = looksGroup ? 'group' : (looksDirect ? 'private' : 'group')
  } else {
    kind = platform === 'douyin' && (explicitKind === 'group' || src.type === 'group' || src.target?.type === 'group') ? 'group' : 'dm'
  }
  const chatId = toText(src.chatId ?? src.channelId ?? src.target?.id ?? src.channel?.id ?? src.groupId ?? (kind === 'private' || kind === 'dm' ? src.userId : '') ?? src.senderId)
  const senderId = toText(src.senderId ?? src.userId ?? src.author?.id ?? src.target?.userId ?? (kind === 'private' ? chatId : ''))
  if (!chatId) throw new FishError(ERROR_CODES.INVALID_INPUT, '消息缺少会话编号')
  if (!senderId) throw new FishError(ERROR_CODES.INVALID_INPUT, '消息缺少发送者')
  const botId = toText(src.botId ?? src.bot?.id ?? src.target?.botId ?? src.instance)
  const selfId = toText(src.selfId ?? src.bot?.selfId ?? src.target?.selfId ?? src.self)
  const messageId = toText(src.messageId ?? src.message_id ?? src.msgId ?? src.id)
  const text = typeof src.text === 'string'
    ? src.text
    : (typeof src.content === 'string' ? src.content : (typeof src.plain === 'string' ? src.plain : ''))
  const site = SITE_ALIASES[String(src.site ?? '').toLowerCase()] || (platform === 'bili' || platform === 'douyin' ? platform : undefined)
  const rawAt = Number(src.at ?? src.timestamp ?? src.time)
  const atKnown = Number.isFinite(rawAt) && rawAt > 0 && src.atKnown !== false
  const at = atKnown ? rawAt : (Number.isFinite(Number(now)) ? Number(now) : 0)
  const role = typeof src.senderRole === 'string' ? src.senderRole : (['owner', 'member', 'stranger'].includes(src.role) ? src.role : 'unknown')
  const env = {
    platform,
    kind,
    botId,
    selfId,
    chatId,
    senderId,
    senderRole: role,
    messageId,
    text,
    at,
  }
  if (site) env.site = site
  if (platform === 'douyin' && kind === 'group') {
    env.senderName = toText(src.senderName).replace(/[\r\n]/g, ' ').slice(0, 60) || '群友'
    env.mentionedMe = src.mentionedMe === true
    env.fromSelf = src.fromSelf === true || src.self === true
  }
  // 时间戳不可得（回退为「现在」）时打标：网关对这类入站私信不自动放行，转主人逐条批准。
  if (!atKnown) env.atKnown = false
  if (src.authority !== undefined && Number.isFinite(Number(src.authority))) env.authority = Number(src.authority)
  if (src.request && typeof src.request === 'object' && typeof src.request.action === 'string') env.request = src.request
  // 平台私信里的表情/图片：只留类型、图片地址、表情名、消息号，给回复流程识图或收藏用
  const media = src.media && typeof src.media === 'object' ? src.media : null
  if (media && (media.type === 'sticker' || media.type === 'image')) {
    const url = typeof media.url === 'string' && /^https?:\/\/\S+$/i.test(media.url) ? media.url.slice(0, 2000) : ''
    env.media = { type: media.type }
    if (url) env.media.url = url
    if (typeof media.name === 'string' && media.name.trim()) env.media.name = media.name.trim().slice(0, 20)
    const mid = toText(media.messageId)
    if (mid) env.media.messageId = mid.slice(0, 40)
  }
  return env
}

function actorOf(env) {
  const actor = { platform: env.platform, userId: env.senderId, role: env.senderRole, owner: env.senderRole === 'owner' }
  if (env.kind === 'group') actor.groupId = env.chatId
  return actor
}

function originOf(env) {
  return {
    platform: env.platform,
    kind: env.kind,
    botId: env.botId,
    selfId: env.selfId,
    chatId: env.chatId,
    senderId: env.senderId,
    messageId: env.messageId,
    at: env.at,
    ...(env.atKnown === false ? { atKnown: false } : {}),
  }
}

/**
 * 从宿主返回值里只挑出可信的真实消息号。缺号/false/模拟/排队/失败都不是回执。
 * @param {unknown} value
 * @returns {string | null}
 */
export function receiptIdOf(value) {
  const idOf = (x) => {
    if (typeof x === 'number' && Number.isFinite(x) && x > 0) return String(x)
    if (typeof x !== 'string') return null
    const t = x.trim()
    if (!t || t.length > 200) return null
    if (/^(?:null|undefined|none|false|0|unknown|simulat|sim[-_]|queu|skip|cancel|cancl|error|fail|pending)/i.test(t)) return null
    return t
  }
  const one = (x) => {
    if (Array.isArray(x)) {
      if (!x.length) return null
      const out = []
      for (const item of x) {
        const ids = one(item)
        if (!ids) return null
        out.push(...ids)
      }
      return out
    }
    if (typeof x === 'string' || typeof x === 'number') {
      const id = idOf(x)
      return id ? [id] : null
    }
    if (!x || typeof x !== 'object') return null
    if (x.ok === false) return null
    for (const [k, v] of Object.entries(x)) {
      if (v && /^(?:simulat|queu|skip|cancel|cancl|error|fail|pending)/i.test(k)) return null
    }
    if (typeof x.status === 'string' && /(?:error|fail|queu|skip|cancel|cancl|simulat|unknown|blocked|rejected|pending)/i.test(x.status)) return null
    const raw = x.id ?? x.message_id ?? x.messageId ?? x.msgId ?? x.msg_key ?? x.msgKey
      ?? (x.receipt && typeof x.receipt === 'object' ? (x.receipt.id ?? x.receipt.messageId) : x.receipt)
    const id = idOf(raw)
    return id ? [id] : null
  }
  const ids = one(value)
  return ids && ids.length ? ids[0] : null
}

/**
 * @param {{ config?: any, clock?: any, presenter?: any, gateway?: any, sharecenter?: any, transport?: Function, ctx?: any, sendText?: Function }} [deps]
 * @returns {{
 *   envelopeFromEvent: (event: any) => any,
 *   targetOf: (envelope: any) => { platform: string, kind: string, botId?: string, selfId?: string, chatId: string, messageId?: string },
 *   replyText: (envelope: any, text: string) => Promise<{ ok: boolean, receipt?: string, reason?: string }>,
 *   replyVideo: (envelope: any, video: any) => Promise<{ ok: boolean, receipt?: string, reason?: string }>,
 * }}
 */
export function createRouter(deps = {}) {
  const config = deps.config || {}
  const clock = deps.clock || { now: () => 0 }
  const gateway = deps.gateway || null
  const presenter = deps.presenter || {
    sanitize: (v, max = 300) => String(v ?? '').trim().slice(0, max),
    text: (v) => String(v ?? ''),
    video: (v) => ({ kind: 'text', title: String(v?.title ?? ''), author: '', url: String(v?.url ?? ''), covers: [], text: `${v?.title ?? ''}\n${v?.url ?? ''}` }),
    approvalCard: (j) => ({ kind: 'approval', text: `单号：${redactText(String(j?.id ?? ''))}`, jobId: String(j?.id ?? '') }),
  }
  let transport = typeof deps.transport === 'function' ? deps.transport : null

  function now() {
    const value = Number(clock.now?.())
    return Number.isFinite(value) ? value : 0
  }

  /** 允许后续由组合根/W13 注入宿主直连发送器（不落盘、不发起网络）。 */
  function setTransport(fn) {
    transport = typeof fn === 'function' ? fn : null
  }

  function hasDirectTransport() {
    return !!(transport || typeof deps.sendText === 'function' || (deps.ctx?.bots && typeof deps.ctx.bots.get === 'function'))
  }

  function envelopeFromEvent(event) {
    return normalizeEnvelope(event, now())
  }

  function targetOf(envelope) {
    const env = normalizeEnvelope(envelope, now())
    const target = {
      platform: env.platform,
      kind: env.kind,
      chatId: env.chatId,
    }
    if (env.botId) target.botId = env.botId
    if (env.selfId) target.selfId = env.selfId
    if (env.messageId) target.messageId = env.messageId
    if (env.platform === 'bili' || env.platform === 'douyin') target.site = env.platform
    return target
  }

  function ownerTarget() {
    const owner = toText(config.owner)
    const platform = mapPlatform(config.platform || 'qq')
    if (!owner || !platform) return null
    const target = {
      platform,
      kind: 'private',
      botId: toText(config.instance),
      selfId: toText(config.self),
      chatId: owner,
    }
    if (platform !== 'qq') target.site = platform
    return target
  }

  function isOwnerPrivate(envelope) {
    const t = targetOf(envelope)
    const owner = toText(config.owner)
    return !!(owner && t.platform === 'qq' && t.kind === 'private' && String(t.chatId) === owner)
  }

  async function sendDirect(target, payload) {
    // fix8 A2：直发 QQ/主人的文本与卡片最后一步脱敏（gateway/job exec 的原话走执行器，不经过这里）。
    const safePayload = payload && typeof payload === 'object'
      ? {
        ...payload,
        ...(typeof payload.text === 'string' ? { text: redactText(payload.text) } : {}),
        ...(typeof payload.element === 'string'
          ? { element: redactText(payload.element) }
          : payload.element && typeof payload.element === 'object' ? { element: deepRedact(payload.element) } : {}),
        ...(payload.presented !== undefined ? { presented: deepRedact(payload.presented) } : {}),
      }
      : payload
    try {
      let raw
      if (transport) {
        raw = await transport(target, safePayload)
      } else if (typeof deps.sendText === 'function') {
        raw = await deps.sendText(target, safePayload.text, safePayload)
      } else {
        const bots = deps.ctx?.bots
        let bot = null
        if (bots && typeof bots.get === 'function') {
          bot = bots.get(target.botId, target.platform) ?? bots.get(target.botId)
          if (!bot && typeof bots.list === 'function') {
            const list = bots.list()
            if (Array.isArray(list)) bot = list.find((b) => b && (b.id === target.botId || b.selfId === target.botId || b.platform === target.platform)) || null
          }
        }
        if (!bot) return { ok: false, reason: 'NO_TRANSPORT', platform: target.platform }
        const arg = safePayload.element ?? safePayload.text
        // OneBot 的 sendMessage 把编号当群号发，私聊必须先走 sendPrivateMessage。
        if (target.kind !== 'group' && typeof bot.sendPrivateMessage === 'function') {
          raw = await bot.sendPrivateMessage(target.chatId, arg, { proactive: true })
        } else if (typeof bot.sendMessage === 'function') {
          raw = await bot.sendMessage(target.chatId, arg, { proactive: true })
        } else if (target.kind === 'group' && typeof bot.sendGroupMessage === 'function') {
          raw = await bot.sendGroupMessage(target.chatId, arg)
        } else {
          return { ok: false, reason: 'NO_TRANSPORT', platform: target.platform }
        }
      }
      if (raw && typeof raw === 'object' && raw.status && raw.receipt !== undefined) {
        if (raw.status === 'done') raw = raw.receipt
        else if (raw.status === 'unknown' || raw.status === 'uncertain') return { ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT, platform: target.platform }
        else return { ok: false, reason: raw.reason?.code || raw.status, message: raw.reason?.message || '', platform: target.platform }
      }
      const id = receiptIdOf(raw)
      if (!id) return { ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT, platform: target.platform }
      return { ok: true, receipt: id, platform: target.platform, target }
    } catch (error) {
      if (error?.sent === false) {
        return { ok: false, reason: error.code || error.kind || 'failed', message: messageOf(error), platform: target.platform }
      }
      return { ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT, platform: target.platform }
    }
  }

  async function runGateway(intent) {
    const platform = intent.target?.platform
    if (!gateway || typeof gateway.execute !== 'function') {
      return { ok: false, reason: 'GATEWAY_UNAVAILABLE', platform }
    }
    let result
    try {
      result = await gateway.execute(intent)
    } catch (error) {
      if (error?.code === 'NOT_IMPLEMENTED') return { ok: false, reason: 'GATEWAY_UNAVAILABLE', platform }
      if (error?.sent === false) return { ok: false, reason: error.code || error.kind || 'failed', message: messageOf(error), definitelyNotSent: true, platform }
      return { ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT, platform }
    }
    if (!result || typeof result !== 'object') {
      return { ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT, platform }
    }
    const status = String(result.status ?? '')
    const code = result.reason?.code || result.code || ''
    const message = result.reason?.message || result.message || ''
    const base = { platform, requestId: result.requestId, action: intent.action }
    // 网关终态钩子（W4 attachFallback → W13 fallback.handleFailure）已发过降级话术时，
    // 结果会带 fallback 字段；透传给调用方，避免 responder 对同一次失败再兜底一次（双发）。
    const withGatewayFallback = (out) => (result.fallback !== undefined ? { ...out, fallback: result.fallback } : out)
    if (status === 'done') {
      const id = receiptIdOf(result.receipt)
      if (!id) return withGatewayFallback({ ...base, ok: false, unknown: true, uncertain: true, reason: 'UNKNOWN_SENT', message: UNKNOWN_TEXT })
      const out = { ...base, ok: true, receipt: id }
      if (result.receipt?.url) out.receiptUrl = String(result.receipt.url)
      if (result.via) out.via = result.via
      return withGatewayFallback(out)
    }
    if (status === 'unknown' || status === 'uncertain') {
      return withGatewayFallback({ ...base, ok: false, unknown: true, uncertain: true, reason: code || 'UNKNOWN_SENT', message: message || UNKNOWN_TEXT })
    }
    if (status === 'failed') {
      return withGatewayFallback({ ...base, ok: false, reason: code || 'failed', message, definitelyNotSent: true })
    }
    return withGatewayFallback({ ...base, ok: false, reason: code || status || 'failed', message })
  }

  async function replyText(envelope, text, opts = {}) {
    let env
    try {
      env = normalizeEnvelope(envelope, now())
    } catch (error) {
      return { ok: false, reason: error.code || 'INVALID_INPUT', message: messageOf(error) }
    }
    const privateOnly = opts.privateOnly === true
    if (privateOnly && !(env.platform === 'qq' && env.kind === 'private')) {
      return { ok: false, reason: 'PRIVATE_ONLY', message: '审批内容只能私聊主人，不能发到群或平台私信' }
    }
    const target = targetOf(env)
    // R6：notify 的「超长链接补发」是一条只含纯链接的私聊；链接单独存到 8KB 后不能再按 2000 截，
    // 否则主人收到的是截断串、调用方还写着 linkDelivered:true。正文仍按 2000 上限。
    const raw = String(text ?? '')
    const pureLink = /^https?:\/\/\S+$/.test(raw.trim())
    // presenter.text 自带 2000 截断；长纯链接改走只洗不截的清洗串，再按码点封到 8192（与 fallback 链接存储上限一致）。
    const element = pureLink && Array.from(raw).length > 2000
      ? clampText(presenter.sanitize(raw.trim(), 1e9), 8192)
      : presenter.text(raw)
    const payloadText = typeof element === 'string' ? element : presenter.sanitize(raw, 2000)
    if (!payloadText) return { ok: false, reason: 'INVALID_INPUT', platform: target.platform }
    const payload = { text: payloadText, element, kind: 'text', purpose: opts.purpose || 'reply' }
    if (opts.direct === true) {
      if (!hasDirectTransport()) return { ok: false, reason: 'NO_TRANSPORT', platform: target.platform }
      return { ...(await sendDirect(target, payload)), target }
    }
    if (opts.preferDirect === true && hasDirectTransport()) {
      return { ...(await sendDirect(target, payload)), target }
    }
    const action = target.platform === 'qq' ? 'share' : 'dmReply'
    const intent = {
      actor: actorOf(env),
      origin: originOf(env),
      action,
      target,
      payload,
      idempotencyKey: opts.idempotencyKey || stableKey('router', action, target.platform, target.kind, target.chatId, env.messageId || '', opts.nonce || '', payloadText),
    }
    if (opts.approvalId) intent.approvalId = opts.approvalId
    return { ...(await runGateway(intent)), target }
  }

  async function replyVideo(envelope, video, opts = {}) {
    let env
    try {
      env = normalizeEnvelope(envelope, now())
    } catch (error) {
      return { ok: false, reason: error.code || 'INVALID_INPUT', message: messageOf(error) }
    }
    const privateOnly = opts.privateOnly === true
    if (privateOnly && !(env.platform === 'qq' && env.kind === 'private')) {
      return { ok: false, reason: 'PRIVATE_ONLY', message: '该内容只能私聊主人' }
    }
    const target = targetOf(env)
    let presented
    try {
      // B 站 web 私信只支持文字/图片，视频卡片发不了（fish-research/bili.md §5.1）：
      // 平台私信一律强制文本（标题+UP+链接）；QQ 群/私聊仍可走宿主卡片。
      const forceText = target.platform === 'bili' && target.kind === 'dm'
      presented = presenter.video(video || {}, forceText ? { card: false } : {})
    } catch (error) {
      return { ok: false, reason: error.code || 'INVALID_INPUT', message: messageOf(error), platform: target.platform }
    }
    const payload = {
      kind: presented.kind,
      title: presented.title,
      author: presented.author || '',
      url: presented.url || '',
      text: presented.text,
      covers: presented.covers || [],
      site: presented.site || target.site || '',
      video: {
        site: presented.site || target.site || '',
        bvid: video?.bvid,
        id: video?.id ?? video?.videoId ?? video?.awemeId,
        url: presented.url || video?.url || '',
        duration: video?.duration,
        cover: presented.cover || '',
      },
    }
    if (presented.card) payload.card = presented.card
    if (opts.coverage) payload.coverage = opts.coverage
    const directPayload = { text: presented.text, element: presenter.text(presented.text), kind: 'video', presented }
    if (opts.direct === true) {
      if (!hasDirectTransport()) return { ok: false, reason: 'NO_TRANSPORT', platform: target.platform, via: presented.kind }
      return { ...(await sendDirect(target, directPayload)), target, via: presented.kind }
    }
    if (opts.preferDirect === true && hasDirectTransport()) {
      return { ...(await sendDirect(target, directPayload)), target, via: presented.kind }
    }
    const action = target.platform === 'qq' ? 'share' : 'dmSendVideo'
    const makeIntent = (payloadPatch, nonce) => {
      const intent = {
        actor: actorOf(env),
        origin: originOf(env),
        action,
        target,
        payload: { ...payload, ...payloadPatch },
        idempotencyKey: opts.idempotencyKey
          ? (nonce ? `${opts.idempotencyKey}:${nonce}` : opts.idempotencyKey)
          : stableKey('router-video', action, target.platform, target.kind, target.chatId, env.messageId || '', nonce || '', payload.url || presented.title),
      }
      if (opts.approvalId) intent.approvalId = opts.approvalId
      return intent
    }
    const first = await runGateway(makeIntent({}, ''))
    if (first.ok) return { ...first, target, via: presented.kind }
    // 只有「明确未发出」的卡片才降级为纯文本链接；unknown/blocked/pending 不重发。
    if (presented.kind === 'card' && first.definitelyNotSent === true) {
      const second = await runGateway(makeIntent({ kind: 'text' }, 'text'))
      return { ...second, target, via: 'text', degraded: true, cardFailure: first.reason }
    }
    return { ...first, target, via: presented.kind }
  }

  async function replyApproval(envelope, job) {
    let env
    try {
      env = normalizeEnvelope(envelope, now())
    } catch (error) {
      return { ok: false, reason: error.code || 'INVALID_INPUT', message: messageOf(error) }
    }
    if (env.platform !== 'qq' || env.kind !== 'private') {
      return { ok: false, reason: 'PRIVATE_ONLY', message: '审批单只发主人 QQ 私聊，绝不进群' }
    }
    if (config.owner && String(env.chatId) !== String(config.owner)) {
      return { ok: false, reason: 'OWNER_ONLY', message: '审批单只发绑定主人私聊' }
    }
    const card = presenter.approvalCard(job)
    // V8-6：兜底卡片/自定义 presenter 的文本在回复前统一 redactText（直发与非直发同净）。
    const result = await replyText(env, redactText(String(card?.text ?? '')), { privateOnly: true, purpose: 'approval', preferDirect: true })
    return { ...result, kind: 'approval', jobId: card.jobId }
  }

  async function sendOwnerNotice(text, opts = {}) {
    const target = ownerTarget()
    if (!target) return { ok: false, reason: 'NO_OWNER' }
    const env = {
      platform: target.platform,
      kind: 'private',
      botId: target.botId,
      selfId: target.selfId,
      chatId: target.chatId,
      senderId: target.chatId,
      senderRole: 'owner',
      messageId: '',
      text: String(text ?? ''),
      at: now(),
    }
    const result = await replyText(env, text, { privateOnly: true, purpose: 'notice', preferDirect: true, nonce: opts.nonce })
    return { ...result, target }
  }

  return {
    envelopeFromEvent,
    targetOf,
    replyText,
    replyVideo,
    // 扩展方法（非骨架必需）：主人私聊专用与主人提醒。
    replyApproval,
    sendOwnerNotice,
    ownerTarget,
    isOwnerPrivate,
    setTransport,
  }
}
