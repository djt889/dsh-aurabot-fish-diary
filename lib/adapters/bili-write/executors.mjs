/**
 * B 站写动作执行器（归属：adapters/bili-write，W11）。
 *
 * 所有执行器遵守 W4 网关的 executor 契约，只返回三态，不自己审批、不重试发送：
 *   {ok:true, receipt:{id, at?, url?}}                 明确平台回执
 *   {ok:false, definitelyNotSent:true, code, message}  确定没有发出
 *   {ok:false, uncertain:true, code, message}          结果不明（不得自动重试）
 *
 * 两类通道：
 * 1) SDK（ctx.bilibili 的 account）：follow / unfollow / comment / replyComment。
 * 2) W1 的 biliRequest 钩子（自动带 cookie/csrf/WBI）：like / favorite / coin / danmaku。
 *    未注入 biliRequest 时不注册这四个动作；coin 需 config.coinEnabled===true（默认关，
 *    实测投币会触发 -401 人机验证），danmaku 需 config.danmakuEnabled===true（默认关，
 *    尚未实号验证）。
 *
 * 平台接口与回执依据：fish-research/bili.md §2、§7.3（公开文档整理 pskdje/bilibili-API-collect
 * 与本机 SDK dsh-aurabot-qq@2.0.0-beta.48），全部离线用假实现验证，未登录、未发真实请求。
 */
import {
  classifyBiliError,
  cleanText,
  fromBiliCode,
  fromBiliError,
  messageFor,
  normalizeBvid,
  normalizeRpid,
  normalizeUid,
  notSent,
  ok,
  uncertain,
  videoRefOf,
} from './common.mjs'

/**
 * 风控硬上限（保守值，来源：fish-research/bili.md §7.1，第三方 dsh-bili-interact 的真机经验，
 * 不是 B 站官方限额）。只允许下调；本进程内按账号 + 自然日（北京时间）计数。
 * 注意：这是进程内计数，重启会归零；跨重启的持久配额属于后续整合项（见 worklog）。
 */
export const HARD_MAX = Object.freeze({
  totalPerDay: 25,
  like: 20,
  favorite: 20,
  follow: 10,
  comment: 10,
  replyComment: 10,
  danmaku: 10,
  perTargetPerDay: 2,
})

const UNDO_ACTIONS = new Set(['unfollow'])
const SHARED_BUCKET = { replyComment: 'comment' }

function dayKeyOf(clock) {
  try {
    if (clock && typeof clock.day === 'function') {
      const d = clock.day()
      if (typeof d === 'string' && d) return d
    }
  } catch { /* 用 now() 兜底 */ }
  const t = Number(clock?.now?.() ?? 0)
  return new Date(t + 8 * 3600 * 1000).toISOString().slice(0, 10)
}

/** 进程内每日风控计数（不是平台事实；只用来在本进程内限速，避免连续打平台）。 */
export function createRiskGuard(clock) {
  const days = new Map()
  function bucket(accountUid) {
    const key = dayKeyOf(clock)
    let byAccount = days.get(key)
    if (!byAccount) { byAccount = new Map(); days.set(key, byAccount) }
    let b = byAccount.get(accountUid)
    if (!b) { b = { total: 0, byAction: Object.create(null), byTarget: Object.create(null) }; byAccount.set(accountUid, b) }
    return b
  }
  return {
    check(accountUid, action, targetId) {
      if (UNDO_ACTIONS.has(action)) return { ok: true }
      const b = bucket(accountUid)
      const bucketName = SHARED_BUCKET[action] || action
      const cap = HARD_MAX[bucketName]
      if (b.total >= HARD_MAX.totalPerDay) {
        return { ok: false, result: notSent('QUOTA_EXCEEDED', '今天在 B 站已经做过不少操作啦，先歇一歇，明天再继续。') }
      }
      if (typeof cap === 'number' && (b.byAction[bucketName] || 0) >= cap) {
        return { ok: false, result: notSent('QUOTA_EXCEEDED', '今天这一类 B 站操作已经到保守上限啦，明天再继续吧。') }
      }
      if (targetId && (b.byTarget[targetId] || 0) >= HARD_MAX.perTargetPerDay) {
        return { ok: false, result: notSent('COOLDOWN', '同一个目标今天已经操作过几次啦，先不重复打扰它。') }
      }
      return { ok: true }
    },
    consume(accountUid, action, targetId) {
      if (UNDO_ACTIONS.has(action)) return
      const b = bucket(accountUid)
      const bucketName = SHARED_BUCKET[action] || action
      b.total += 1
      b.byAction[bucketName] = (b.byAction[bucketName] || 0) + 1
      if (targetId) b.byTarget[targetId] = (b.byTarget[targetId] || 0) + 1
    },
    /** 仅供测试观测。 */
    peek(accountUid) { return bucket(accountUid) },
  }
}

function boolState(v) {
  if (v === true || v === 1 || v === '1') return true
  if (v === false || v === 0 || v === '0') return false
  if (v && typeof v === 'object') {
    for (const k of ['like', 'liked', 'has_like', 'favoured', 'favorited']) {
      const x = v[k]
      if (x === true || x === 1 || x === '1') return true
      if (x === false || x === 0 || x === '0') return false
    }
  }
  return undefined
}

const READBACK_WAIT_MS = [1200, 2500]
const likedNow = (p) => !p.error && boolState(p.data) === true
const favedNow = (p) => !p.error && boolState(p.data?.favoured ?? p.data) === true

function normalizeFolderIds(value) {
  if (Array.isArray(value)) value = value.join(',')
  const s = cleanText(value, 80)
  if (!s) return ''
  return /^[1-9]\d{0,19}(,[1-9]\d{0,19})*$/.test(s) ? s : ''
}

function normalizeContent(value) {
  if (typeof value !== 'string') return ''
  return value.replace(/\r\n?/g, '\n')
}

function videoUrl(ref) {
  return 'https://www.bilibili.com/video/' + (ref.bvid || ('av' + ref.aid))
}

/**
 * @param {{ bili?: any, biliRequest?: Function, clock?: any, config?: any }} deps
 */
export function createExecutors(deps = {}) {
  const { bili, clock, config } = deps
  const biliRequest = typeof deps.biliRequest === 'function' ? deps.biliRequest : null
  const risk = createRiskGuard(clock)
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : async () => {}
  /** B 站写完后读接口要一两秒才更新，立刻读会误判成没生效：等一下再读，不行再读一次（只重读，绝不重写）。 */
  async function settle(read, done) {
    let last
    for (const ms of READBACK_WAIT_MS) { await sleep(ms); last = await read(); if (done(last)) break }
    return last
  }
  const now = () => {
    const t = Number(clock?.now?.())
    return Number.isFinite(t) ? t : 0
  }

  /** 选账号：intent.accountRef（或 target.accountUid）优先，其次唯一已登录账号。 */
  async function accountFor(intent) {
    const target = intent && intent.target && typeof intent.target === 'object' ? intent.target : {}
    if (!bili || typeof bili.account !== 'function') {
      return { error: notSent('PLATFORM_LOGIN', 'B 站账号还没接好，现在写不了。') }
    }
    let ids = []
    if (typeof bili.accounts === 'function') {
      try {
        const list = await bili.accounts()
        if (Array.isArray(list)) ids = list.map((x) => String(x)).filter(Boolean)
      } catch { ids = [] }
    }
    // intent.accountRef 可能是 '1001' 或 { site:'bili', uid:'1001' }（网关形状）；也兼容 target.accountUid。
    const ref = intent?.accountRef
    const refUid = ref && typeof ref === 'object' ? (ref.uid ?? ref.accountUid ?? ref.id ?? '') : (ref ?? '')
    const wanted = cleanText(refUid || target.accountUid || '', 40)
    if (wanted && ids.length && !ids.includes(wanted)) {
      return { error: notSent('PLATFORM_LOGIN', '这个 B 站账号还没登录。') }
    }
    const uid = wanted || (ids.length === 1 ? ids[0] : '')
    if (!uid) {
      if (!ids.length) return { error: notSent('PLATFORM_LOGIN', 'B 站账号还没登录。') }
      return { error: notSent('INVALID_INPUT', '还没选定用哪个 B 站账号，先不写。') }
    }
    let account = null
    try { account = bili.account(uid) } catch { account = null }
    if (!account) return { error: notSent('PLATFORM_LOGIN', '这个 B 站账号现在拿不到，先不写。') }
    return { uid, account }
  }

  // 三态口径统一收在 common.fromBiliCode：send 只认 SEND_STAGE_REFUSAL_CODES 白名单，其余 unknown 一律 uncertain。
  function mapWebCode(code, message, stage) {
    return fromBiliCode(code, message, stage)
  }

  /**
   * 调 W1 的 biliRequest。钩子签名（与 lib/adapters/bili/http.mjs 的 authorized 一致）：
   *   (path, params, {signed, method, form?}) → envelope {code, message?, data}
   * GET 时 params 作 query；POST 时 opts.form 作 x-www-form-urlencoded body（W1 自动补 csrf），params 为空对象。
   * 返回 `{data, res}` 或 `{error}`；不抛错、不重试。
   */
  async function webCall({ path, params = {}, form, signed = false, stage = 'pre', accountUid }) {
    if (!biliRequest) return { error: notSent('PLATFORM_UNSUPPORTED', 'B 站这个入口还没开放，暂时做不了。') }
    // accountUid：W1 的 biliRequest 支持用它指定本次请求用哪个 B 站账号的 cookie（多账号时必须）。
    const opts = form
      ? { signed: signed === true, method: 'POST', form, ...(accountUid ? { accountUid } : {}) }
      : { signed: signed === true, method: 'GET', ...(accountUid ? { accountUid } : {}) }
    let res
    try {
      // GET: params 是 query；POST: params 也作 query（弹幕 WBI 签名要对 query 签），form 是 body。
      res = await biliRequest(path, params, opts)
      if (res && typeof res === 'object' && typeof res.json === 'function' && res.code === undefined) res = await res.json()
    } catch (error) {
      return { error: { ...fromBiliError(error, stage), platform: { kind: String(error?.kind || error?.name || ''), status: Number(error?.details?.httpStatus) || undefined } } }
    }
    if (!res || typeof res !== 'object') {
      return { error: stage === 'post' ? uncertain() : uncertain('B 站返回格式不对，不确定有没有生效。') }
    }
    const code = Number(res.code)
    if (!Number.isFinite(code)) {
      // 没有明确的 code：写请求或读回执都无法判定 → 不明
      return { error: stage === 'pre' ? notSent('PLATFORM_UNAVAILABLE', 'B 站返回格式不对，这次没有发出去。') : uncertain() }
    }
    // 带上平台原始码，「不确定」时也能事后查清原因（message 只截短，不含 cookie）。
    if (code !== 0) return { error: { ...mapWebCode(code, res.message, stage), platform: { code, message: String(res.message || '').slice(0, 80) } }, code }
    return { data: res.data, res }
  }

  /**
   * 绑了 B 站 App 时走 App 接口写（点赞、投币；网页投币会被要求人机验证）。
   * 返回 null 表示 App 不可用或明确没写成，调用方接着走网页；否则同 webCall 的 {data,res}|{error}。
   */
  async function appWrite(url, ref, fields, accountUid) {
    const app = typeof deps.getBiliApp === 'function' ? deps.getBiliApp() : null
    if (!app?.usable?.(accountUid)) return null
    const aid = await aidOf(ref, accountUid)
    if (!aid) return null
    let res
    try {
      res = await app.request(url, { aid, ...fields }, { method: 'POST' })
    } catch (error) {
      return { error: fromBiliError(error, 'send') }
    }
    const code = Number(res?.code)
    if (!Number.isFinite(code)) return { error: uncertain('B 站 App 返回格式不对，不确定有没有生效。') }
    if (code === 0) return { data: res.data, res }
    const error = { ...mapWebCode(code, res.message, 'send'), platform: { code, message: String(res.message || '').slice(0, 80), via: 'app' } }
    return error.definitelyNotSent ? null : { error }
  }
  /** App 接口只认 aid：没有就查一次视频详情。 */
  async function aidOf(ref, accountUid) {
    if (ref.aid) return ref.aid
    const view = await webCall({ path: '/x/web-interface/view', params: { bvid: ref.bvid }, stage: 'pre', accountUid })
    return view.error ? '' : normalizeUid(view.data && view.data.aid)
  }

  // ── SDK：关注 / 取关 ─────────────────────────────────────────────────────

  async function executeRelation(intent, follow) {
    const actionName = follow ? 'follow' : 'unfollow'
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const uid = normalizeUid(target.uid ?? target.mid ?? target.userId ?? target.targetUid ?? target.id)
    if (!uid) {
      if (target.url) {
        const m = /space\.bilibili\.com\/(\d+)/.exec(String(target.url))
        if (m) return executeRelationWithUid(intent, follow, m[1])
      }
      return notSent('INVALID_INPUT', follow ? '缺少要关注的 UP 主 UID。' : '缺少要取消关注的 UP 主 UID。')
    }
    return executeRelationWithUid(intent, follow, uid)
  }

  async function executeRelationWithUid(intent, follow, uid) {
    const actionName = follow ? 'follow' : 'unfollow'
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    const { account, uid: accountUid } = acc
    if (typeof account.internal !== 'function') {
      return notSent('PLATFORM_UNSUPPORTED', '这个 B 站账号接口不支持关注/取关操作。')
    }
    const url = 'https://space.bilibili.com/' + uid
    // 1) 先读当前关系（失败 = 发送前阶段，确定未发出）
    let before
    try {
      before = await account.internal('isFollowing', { uid })
    } catch (error) {
      return fromBiliError(error, 'pre')
    }
    if (typeof before !== 'boolean') {
      return notSent('PLATFORM_UNAVAILABLE', '暂时读不到 B 站的关注状态，这次先不动手。')
    }
    if (before === follow) {
      return ok(
        { id: `bili:relation:${accountUid}:${uid}:${actionName}:noop`, at: now(), url },
        { idempotent: true },
      )
    }
    const quota = risk.check(accountUid, actionName, uid)
    if (!quota.ok) return quota.result
    risk.consume(accountUid, actionName, uid)
    // 2) 写（不重试）
    let writeError = null
    let confirmed = false
    try {
      const res = await account.internal(follow ? 'followUser' : 'unfollowUser', { uid })
      confirmed = res === true || (res && res.ok === true)
      if (!confirmed) writeError = new Error('平台没有确认关注结果')
    } catch (error) {
      writeError = error
    }
    // 3) 读回执（写后核对；写请求报错/超时也读一次，不是重试写）
    const readRelation = async () => { try { return await account.internal('isFollowing', { uid }) } catch { return undefined } }
    // 写请求本身报错时只核对一次；平台说成功才等它同步后重读。
    const after = writeError ? await readRelation() : await settle(readRelation, (a) => a === follow)
    if (after === follow) {
      return ok(
        { id: `bili:relation:${accountUid}:${uid}:${actionName}:${confirmed ? 'ok' : 'confirmed'}`, at: now(), url },
        confirmed ? {} : { meta: { confirmedAfterError: true } },
      )
    }
    if (writeError) {
      const mapped = fromBiliError(writeError, 'send')
      if (mapped.definitelyNotSent) return mapped
      return uncertain(mapped.message || '写请求超时或中断，读回也没看到变化，不确定有没有生效。')
    }
    return uncertain('平台说操作成功了，但读回来关注状态还没变，不确定有没有生效。')
  }

  // ── SDK：评论 / 回复评论 ─────────────────────────────────────────────────

  async function executeComment(intent, reply) {
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const payload = intent?.payload && typeof intent.payload === 'object' ? intent.payload : {}
    const ref = videoRefOf(target)
    if (!ref.bvid) return notSent('INVALID_INPUT', '缺少有效的视频 BV 号。')
    const rawText = normalizeContent(payload.text ?? payload.content ?? payload.message)
    if (!rawText.trim()) return notSent('INVALID_INPUT', '评论内容是空的。')
    if (rawText.length > 1000) return notSent('INVALID_INPUT', '评论内容太长了，最多 1000 个字。')
    let rootRpid = ''
    let parentRpid = ''
    if (reply) {
      rootRpid = normalizeRpid(payload.rootRpid ?? payload.root ?? payload.parentRpid)
      parentRpid = normalizeRpid(payload.parentRpid ?? payload.rootRpid ?? payload.root)
      if (!rootRpid || !parentRpid) return notSent('INVALID_INPUT', '缺少要回复的评论编号。')
    }
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    const comments = acc.account && acc.account.comments
    const fn = comments && comments[reply ? 'reply' : 'create']
    if (typeof fn !== 'function') {
      return notSent('PLATFORM_UNSUPPORTED', '这个 B 站账号接口不支持评论。')
    }
    const actionName = reply ? 'replyComment' : 'comment'
    const quota = risk.check(acc.uid, actionName, ref.bvid)
    if (!quota.ok) return quota.result
    risk.consume(acc.uid, actionName, ref.bvid)
    let res
    try {
      res = reply
        ? await comments.reply({ bvid: ref.bvid, text: rawText, rootRpid, parentRpid })
        : await comments.create({ bvid: ref.bvid, text: rawText })
    } catch (error) {
      return fromBiliError(error, 'send')
    }
    const rpid = normalizeRpid(res?.rpid ?? res?.rpid_str)
    if (!rpid) {
      return uncertain('B 站没有返回评论编号，不确定评论有没有发出去，不会自动重试。')
    }
    return ok({ id: rpid, at: now(), url: videoUrl(ref) })
  }

  // ── Web：点赞 ─────────────────────────────────────────────────────────────

  async function executeLike(intent) {
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const ref = videoRefOf(target)
    if (!ref.bvid && !ref.aid) return notSent('INVALID_INPUT', '缺少要点赞的视频。')
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    const key = ref.bvid || ref.aid
    const query = ref.bvid ? { bvid: ref.bvid } : { aid: ref.aid }
    const quota = risk.check(acc.uid, 'like', key)
    if (!quota.ok) return quota.result
    // 1) 先读当前点赞状态
    const pre = await webCall({ path: '/x/web-interface/archive/has/like', params: query, stage: 'pre', accountUid: acc.uid })
    if (pre.error) return pre.error
    const before = boolState(pre.data)
    if (before === undefined) return notSent('PLATFORM_UNAVAILABLE', '暂时读不到当前的点赞状态，这次先不动手。')
    const url = videoUrl(ref)
    if (before === true) {
      return ok({ id: `bili:like:${key}:noop`, at: now(), url }, { idempotent: true })
    }
    risk.consume(acc.uid, 'like', key)
    // 2) 写（不重试）：绑了 App 先走 App（like=0 是点赞），App 明确没写成才走网页
    const wr = (await appWrite('https://app.bilibili.com/x/v2/view/like', ref, { like: 0 }, acc.uid))
      || await webCall({ path: '/x/web-interface/archive/like', form: { ...query, like: 1 }, stage: 'send', accountUid: acc.uid })
    // 3) 读回执（写请求成功或异常/超时后都读一次核对）
    if (wr.error) {
      const post = await settle(() => webCall({ path: '/x/web-interface/archive/has/like', params: query, stage: 'post', accountUid: acc.uid }), likedNow)
      if (likedNow(post)) {
        return ok({ id: `bili:like:${key}:ok`, at: now(), url }, { meta: { confirmedAfterError: true } })
      }
      if (wr.error.definitelyNotSent) return wr.error
      return uncertain(wr.error.message)
    }
    const post = await settle(() => webCall({ path: '/x/web-interface/archive/has/like', params: query, stage: 'post', accountUid: acc.uid }), likedNow)
    if (post.error) return uncertain('B 站说点赞请求收到了，但读不到最新状态，不确定有没有点上。')
    if (boolState(post.data) === true) return ok({ id: `bili:like:${key}:ok`, at: now(), url })
    return uncertain('B 站说收到点赞请求了，但读回来还没有点上，不确定有没有生效。')
  }

  // ── Web：收藏（可指定收藏夹） ─────────────────────────────────────────────

  async function executeFavorite(intent) {
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const payload = intent?.payload && typeof intent.payload === 'object' ? intent.payload : {}
    const ref = videoRefOf(target)
    if (!ref.bvid && !ref.aid) return notSent('INVALID_INPUT', '缺少要收藏的视频。')
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    const url = videoUrl(ref)
    let aid = ref.aid
    if (!aid) {
      const view = await webCall({ path: '/x/web-interface/view', params: { bvid: ref.bvid }, stage: 'pre', accountUid: acc.uid })
      if (view.error) return view.error
      aid = normalizeUid(view.data && view.data.aid)
      if (!aid) return notSent('TARGET_UNAVAILABLE', '找不到这个视频，这次没有收藏。')
    }
    const explicit = payload.folderId ?? payload.mediaId ?? payload.favId ?? payload.folder ?? payload.mediaIds
    let mediaIds = ''
    if (explicit !== undefined && explicit !== null && explicit !== '') {
      mediaIds = normalizeFolderIds(explicit)
      if (!mediaIds) return notSent('INVALID_INPUT', '收藏夹编号格式不对。')
    }
    const key = `fav:${aid}${mediaIds ? '@' + mediaIds : ''}`
    const quota = risk.check(acc.uid, 'favorite', key)
    if (!quota.ok) return quota.result
    // 1) 先读当前收藏状态
    const pre = await webCall({ path: '/x/v2/fav/video/favoured', params: { aid }, stage: 'pre', accountUid: acc.uid })
    if (pre.error) return pre.error
    const before = boolState(pre.data?.favoured ?? pre.data)
    if (before === undefined) return notSent('PLATFORM_UNAVAILABLE', '暂时读不到当前的收藏状态，这次先不动手。')
    if (before === true && !mediaIds) {
      return ok({ id: `bili:favorite:${aid}:noop`, at: now(), url }, { idempotent: true })
    }
    if (!mediaIds) {
      // 没指定收藏夹：取账号的默认收藏夹（id 来自平台返回）
      const folders = await webCall({
        path: '/x/v3/fav/folder/created/list-all',
        params: { up_mid: acc.uid, type: 2, rid: aid },
        stage: 'pre',
        accountUid: acc.uid,
      })
      if (folders.error) return folders.error
      const list = Array.isArray(folders.data?.list) ? folders.data.list : []
      const picked = list.find((f) => f && (f.default === 1 || f.default === true)) || list[0]
      mediaIds = normalizeFolderIds(picked?.id)
      if (!mediaIds) return notSent('PLATFORM_UNAVAILABLE', '没找到能用的 B 站收藏夹，这次没有收藏。')
    }
    risk.consume(acc.uid, 'favorite', key)
    // 2) 写
    const wr = await webCall({
      path: '/x/v3/fav/resource/deal',
      form: { rid: aid, type: 2, add_media_ids: mediaIds },
      stage: 'send',
      accountUid: acc.uid,
    })
    // 3) 读回执
    if (wr.error) {
      const post = await settle(() => webCall({ path: '/x/v2/fav/video/favoured', params: { aid }, stage: 'post', accountUid: acc.uid }), favedNow)
      if (favedNow(post)) {
        return ok({ id: `bili:favorite:${aid}:${mediaIds}:ok`, at: now(), url }, { meta: { confirmedAfterError: true, folderId: mediaIds } })
      }
      if (wr.error.definitelyNotSent) return wr.error
      return uncertain(wr.error.message)
    }
    const post = await settle(() => webCall({ path: '/x/v2/fav/video/favoured', params: { aid }, stage: 'post', accountUid: acc.uid }), favedNow)
    if (post.error) return uncertain('B 站说收藏请求收到了，但读不到最新状态，不确定有没有收藏上。')
    if (boolState(post.data?.favoured ?? post.data) === true) {
      return ok({ id: `bili:favorite:${aid}:${mediaIds}:ok`, at: now(), url }, { meta: { folderId: mediaIds } })
    }
    return uncertain('B 站说收到收藏请求了，但读回来还没有收藏上，不确定有没有生效。')
  }

  // ── Web：投币（实验，默认关） ─────────────────────────────────────────────

  async function executeCoin(intent) {
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const payload = intent?.payload && typeof intent.payload === 'object' ? intent.payload : {}
    const ref = videoRefOf(target)
    if (!ref.bvid && !ref.aid) return notSent('INVALID_INPUT', '缺少要投币的视频。')
    const rawCoins = payload.coins ?? payload.count ?? payload.multiply
    const coins = Number(rawCoins)
    if (coins !== 1 && coins !== 2) return notSent('INVALID_INPUT', '投币数量只能是 1 枚或 2 枚。')
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    const key = ref.bvid || ref.aid
    const query = ref.bvid ? { bvid: ref.bvid } : { aid: ref.aid }
    const url = videoUrl(ref)
    const quota = risk.check(acc.uid, 'coin', key)
    if (!quota.ok) return quota.result
    // 1) 先读已投币数
    const pre = await webCall({ path: '/x/web-interface/archive/coins', params: query, stage: 'pre', accountUid: acc.uid })
    if (pre.error) return pre.error
    const before = Number(pre.data && pre.data.multiply)
    if (!Number.isFinite(before)) return notSent('PLATFORM_UNAVAILABLE', '暂时读不到这个视频已经投了几枚币，这次先不动手。')
    if (before + coins > 2) {
      return notSent('PLATFORM_REFUSED', before >= 2 ? '这个视频已经投满 2 枚硬币啦，不能再投了。' : '这个视频剩下的硬币额度不够投这么多枚，这次没有投。')
    }
    risk.consume(acc.uid, 'coin', key)
    // 2) 写：网页投币常被要求人机验证（-401），绑了 App 先走 App
    const wr = (await appWrite('https://app.bilibili.com/x/v2/view/coin/add', ref, { multiply: coins, select_like: 0 }, acc.uid)) || await webCall({
      path: '/x/web-interface/coin/add',
      form: { ...query, multiply: coins, select_like: 0 },
      stage: 'send',
      accountUid: acc.uid,
    })
    // 3) 读回执：读已投币数是否达到 before + coins
    const post = await settle(() => webCall({ path: '/x/web-interface/archive/coins', params: query, stage: 'post', accountUid: acc.uid }), (p) => !p.error && Number(p.data && p.data.multiply) >= before + coins)
    const after = post.error ? undefined : Number(post.data && post.data.multiply)
    if (!post.error && Number.isFinite(after) && after >= before + coins) {
      const meta = wr.error ? { confirmedAfterError: true } : {}
      return ok({ id: `bili:coin:${key}:${coins}:ok`, at: now(), url }, { meta })
    }
    if (wr.error) {
      if (wr.error.definitelyNotSent) return wr.error
      return uncertain(wr.error.message)
    }
    return uncertain('B 站说收到投币请求了，但读回来硬币数还没变，不确定有没有投上。')
  }

  // ── Web：弹幕（默认关，未实号验证） ───────────────────────────────────────

  async function executeDanmaku(intent) {
    const target = intent?.target && typeof intent.target === 'object' ? intent.target : {}
    const payload = intent?.payload && typeof intent.payload === 'object' ? intent.payload : {}
    const ref = videoRefOf(target)
    const bvid = ref.bvid
    if (!bvid) return notSent('INVALID_INPUT', '缺少有效的视频 BV 号。')
    const text = cleanText(payload.text ?? payload.content ?? payload.message, 500)
    if (!text) return notSent('INVALID_INPUT', '弹幕内容是空的。')
    if (text.length > 100) return notSent('INVALID_INPUT', '弹幕太长了，最多 100 个字。')
    const color = payload.color === undefined ? 16777215 : Number(payload.color)
    const mode = payload.mode === undefined ? 1 : Number(payload.mode)
    if (!Number.isInteger(color) || color < 0 || color > 16777215) return notSent('INVALID_INPUT', '弹幕颜色不对。')
    if (![1, 4, 5, 6].includes(mode)) return notSent('INVALID_INPUT', '弹幕模式不对。')
    const acc = await accountFor(intent)
    if (acc.error) return acc.error
    // 取 cid（视频详情）
    const view = await webCall({ path: '/x/web-interface/view', params: { bvid }, stage: 'pre', accountUid: acc.uid })
    if (view.error) return view.error
    const data = view.data || {}
    let cid = normalizeRpid(target.cid ?? payload.cid ?? data.cid)
    if (!cid && Array.isArray(data.pages) && payload.part !== undefined) {
      const page = data.pages[Number(payload.part) - 1]
      cid = normalizeRpid(page?.cid)
    }
    if (!cid) return notSent('INVALID_INPUT', '拿不到这个视频的弹幕编号（cid），这次没有发。')
    const quota = risk.check(acc.uid, 'danmaku', bvid)
    if (!quota.ok) return quota.result
    risk.consume(acc.uid, 'danmaku', bvid)
    // 弹幕表单字段同时放 query 与 form：W1 的 signed:true 只对 query 做 WBI 签名（wts/w_rid 加到 URL），
    // csrf/csrf_token 由 W1 从 cookie 取出后补进 form。该端点未实号验证（danmakuEnabled 默认 false）。
    const dmParams = {
      type: 1, oid: cid, msg: text, bvid, aid: data.aid ?? 0,
      progress: 0, mode, fontsize: 25, color, bubble: 0,
    }
    const wr = await webCall({
      path: '/x/v2/dm/post',
      params: dmParams,
      signed: true,
      form: dmParams,
      stage: 'send',
      accountUid: acc.uid,
    })
    if (wr.error) return wr.error
    const dmid = cleanText(wr.res?.data?.dmid_str ?? wr.data?.dmid_str ?? '', 64)
    if (!dmid) return uncertain('B 站说收到弹幕请求了，但没有返回弹幕编号，不确定有没有发出去。')
    return ok({ id: dmid, at: now(), url: videoUrl(ref) })
  }

  const map = {}

  if (bili && typeof bili.account === 'function') {
    map.follow = { execute: (intent) => executeRelation(intent, true) }
    map.unfollow = { execute: (intent) => executeRelation(intent, false) }
    map.comment = { execute: (intent) => executeComment(intent, false) }
    map.replyComment = { execute: (intent) => executeComment(intent, true) }
  }
  if (bili && typeof bili.account === 'function' && biliRequest) {
    map.like = { execute: executeLike }
    map.favorite = { execute: executeFavorite }
    if (config?.coinEnabled === true) map.coin = { execute: executeCoin }
    if (config?.danmakuEnabled === true) map.danmaku = { execute: executeDanmaku }
  }

  return { map, risk }
}

/** 给 probe 用的动作可用性（不看目标；只看通道与开关）。 */
export function probeReason(action, { bili, biliRequest, config } = {}) {
  const hasBili = !!(bili && typeof bili.account === 'function')
  const hasWeb = typeof biliRequest === 'function'
  if (!['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku'].includes(action)) {
    return '不支持的动作。'
  }
  if (action === 'follow' || action === 'unfollow' || action === 'comment' || action === 'replyComment') {
    return hasBili ? '' : 'B 站账号还没接好，暂时写不了。'
  }
  if (!hasWeb) return 'B 站这个入口还没开放，暂时做不了。'
  if (action === 'like') return hasBili ? '' : 'B 站账号还没接好，暂时点不了赞。'
  if (action === 'favorite') return hasBili ? '' : 'B 站账号还没接好，暂时收藏不了。'
  if (action === 'coin') {
    if (!hasBili) return 'B 站账号还没接好，暂时投不了币。'
    if (config?.coinEnabled !== true) return 'B 站投币还只是实验功能，现在没有打开，先不投啦。'
    return ''
  }
  if (action === 'danmaku') {
    if (!hasBili) return 'B 站账号还没接好，暂时发不了弹幕。'
    if (config?.danmakuEnabled !== true) return 'B 站弹幕还没在实号上验证过，先不发啦。'
    return ''
  }
  return '平台能力还没确认，先不执行。'
}

export { classifyBiliError, messageFor }
