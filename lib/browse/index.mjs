/**
 * 自主浏览管线（归属：browse，W8；B01/B02/E06）。
 * 只编排：取兴趣 → 选候选 → 过滤（已看/已不感兴趣/平台门槛/公开性）→ 看详情 → 理解 →
 * 写日记/兴趣/记忆 → 生成分享草稿交 sharecenter.offer（不直接投递）。
 * preview(site, {term}) 只读 3 条标题+链接，不写历史/不占额度/不通知。
 * run({manual:true}) 由主人私聊显式触发，走同一管线但 proactive:false；自动模式受 autoBrowse 开关。
 * 平台受阻（登录/验证）停该平台、通知主人一次，不阻止另一平台，不重试风暴。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/browse.ts（一轮按兴趣选候选、过滤、深读、
 * 生成感想交分享；来源只标热门/关键词，不冒充个性化推荐）与 src/sources.ts（B 站热门/搜索、
 * 抖音搜索候选），CC BY-NC-SA 4.0（见 THIRD_PARTY、NOTICE）。
 * 改动：改为纯 ESM 零依赖并经 W1–W13 注入接口调用（不直接碰 SDK/浏览器/文件）；
 * 候选来源可追溯到搜索词并参与兴趣账本；B 站严格执行 public 正向证据且门槛过滤；
 * 已看经 journal.list 判定；兴趣分数/已不感兴趣过滤；探索占比按配额混入；
 * 每次真实 view 才 record；分享只 offer 不 publish；受阻时 notify.block 并停止该站本轮。
 */
import { FishError, ERROR_CODES, messageOf } from '../core/errors.mjs'
import { stableKey } from '../core/ids.mjs'
import { robotKeyOf } from '../schedule/index.mjs'
import { DISLIKE_THRESHOLD } from '../interests/index.mjs'
import { CASUAL_SHARE_LINES, pickOne } from '../core/casual.mjs'

export const SITES = Object.freeze(['bili', 'douyin'])
export const MAX_PREVIEW_ITEMS = 3
/** 一轮最多看几条（按条数或按分钟都受它限制，免得被平台当成机器号）。 */
export const MAX_PER_RUN = 20

const HOUR_MS = 60 * 60 * 1000
const DAY_MS = 24 * 60 * 60 * 1000
/** 平台受阻类错误：停该站并通知主人（不重试）。 */
const BLOCK_KINDS = new Set(['auth', 'login', 'verify', 'restricted', 'rate_limit'])
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g

/** 统一站点名：'bili' | 'douyin'（兼容 B站/抖音/bilibili/dy）；无法识别返回 ''。 */
export function normalizeSite(site) {
  const s = cleanText(site, 20).toLowerCase()
  if (s === 'bili' || s === 'bilibili' || s === 'b站') return 'bili'
  if (s === 'douyin' || s === 'dy' || s === '抖音') return 'douyin'
  return ''
}

function cleanText(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * 分享时那句话：大肥鱼自己写的优先；她自己决定转、但故意留空（转评论时多半这样）就不说话；
 * 没接 autoact、没人写话时用口语保底，不再是「浏览时觉得不错：标题」（2026-12-28 主人：活人感不够）。
 */
function shareNote(selfShare, actResult, forward, video) {
  if (selfShare) return cleanText(actResult?.shareWhy, 300)
  return pickOne(CASUAL_SHARE_LINES, video?.videoId || video?.url || forward?.text || '')
}

/** 多行简介保留换行但去控制字符、限长。 */
function cleanMultiline(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).replace(CONTROL_RE, ' ').replace(/\r\n?/g, '\n').trim().slice(0, max)
}

function finiteNumber(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function finiteTime(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

/** 发布时间归一为毫秒：≤1e11 视为秒；数字字符串同样处理；ISO 字符串按 Date.parse。 */
function toMs(value) {
  if (value === undefined || value === null || value === '') return 0
  const n = Number(value)
  if (Number.isFinite(n) && n > 0) return n > 1e11 ? Math.floor(n) : Math.floor(n * 1000)
  const parsed = Date.parse(String(value))
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0
}

function errorKind(error) {
  if (!error || typeof error !== 'object') return ''
  if (typeof error.kind === 'string' && error.kind) return error.kind
  if (error.code === ERROR_CODES.NOT_IMPLEMENTED) return 'not_implemented'
  return ''
}

function isNotImplemented(error) {
  return Boolean(error && error.code === ERROR_CODES.NOT_IMPLEMENTED)
}

/** 识别平台受阻（PlatformError kind 或带 BLOCKED 码的错误）。 */
function blockingKind(error) {
  if (!error || typeof error !== 'object') return ''
  if (BLOCK_KINDS.has(error.kind)) return error.kind
  // PlatformError 带明确 kind（如 unavailable/timeout）时以 kind 为准，不凭消息猜测受阻。
  if (typeof error.kind === 'string' && error.kind) return ''
  if (error.code === 'BLOCKED' || error.code === 'PLATFORM_BLOCKED') {
    const msg = String(error.message || '')
    if (/验证/.test(msg)) return 'verify'
    if (/登录|未登录|登录失效/.test(msg)) return 'login'
    if (/受限|限流|频繁/.test(msg)) return 'restricted'
  }
  return ''
}

function blockStateOf(kind) {
  if (kind === 'verify') return 'verify'
  if (kind === 'rate_limit') return 'rate_limit'
  if (kind === 'restricted') return 'restricted'
  return 'login'
}

/**
 * 探索配额：本轮 perRun 个位置里分给探索话题的个数（四舍五入；0→0，100→全部）。
 * explorePercent 越界按 0–100 夹取。
 */
export function exploreQuota(total, explorePercent) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const p = Number(explorePercent)
  const pct = Math.min(100, Math.max(0, Number.isFinite(p) ? p : 0))
  return Math.min(n, Math.round((n * pct) / 100))
}

/**
 * 按探索配额混合候选：先取至多 exploreQuota 个探索候选，再用兴趣候选补满，不足时用探索候选兜底。
 * 纯函数：同一输入输出稳定，不修改入参；按 key/url/videoId 去重。
 */
export function mixCandidates(interestPool, explorePool, { total, explorePercent } = {}) {
  const n = Math.max(0, Math.floor(Number(total) || 0))
  const quota = exploreQuota(n, explorePercent)
  const out = []
  const used = new Set()
  const keyOf = (c) => (c && (c.key || c.url || c.videoId || c.title)) || ''
  const take = (pool, limit) => {
    let taken = 0
    for (const c of Array.isArray(pool) ? pool : []) {
      if (out.length >= n || taken >= limit) break
      const k = keyOf(c)
      if (!k || used.has(k)) continue
      used.add(k)
      out.push(c)
      taken++
    }
  }
  take(explorePool, quota)
  take(interestPool, n)
  take(explorePool, n - out.length)
  return out
}

/** 取 B 站候选的 bvid（或抖音 aweme id）。 */
function candidateVideoId(site, raw) {
  if (!raw || typeof raw !== 'object') return ''
  if (site === 'bili') {
    const direct = cleanText(raw.bvid || raw.videoId || raw.bv, 40)
    if (/^BV[0-9A-Za-z]{6,}$/.test(direct)) return direct
    const url = String(raw.url || raw.link || '')
    const m = /\/video\/(BV[0-9A-Za-z]{6,})/.exec(url)
    if (m) return m[1]
    if (typeof raw.id === 'string' && /^BV[0-9A-Za-z]{6,}$/.test(raw.id)) return raw.id
    return ''
  }
  const direct = raw.awemeId || raw.aweme_id || raw.videoId || (typeof raw.id === 'string' || typeof raw.id === 'number' ? raw.id : '')
  if (direct !== undefined && direct !== null && String(direct).trim()) {
    const text = cleanText(direct, 40)
    if (/^[0-9A-Za-z_-]{6,}$/.test(text)) return text
  }
  const url = String(raw.url || raw.link || '')
  const m = /\/video\/([0-9A-Za-z_-]{6,})/.exec(url)
  return m ? m[1] : ''
}

function candidateUrl(site, raw, videoId) {
  let url = cleanText(raw && (raw.url || raw.link || raw.shareUrl), 500)
  if (url.startsWith('//')) url = `https:${url}`
  if (site === 'bili' && videoId && /^BV/.test(videoId)) {
    return `https://www.bilibili.com/video/${videoId}`
  }
  if (site === 'douyin' && videoId) {
    if (!url || !/^https?:\/\//i.test(url)) return `https://www.douyin.com/video/${videoId}`
  }
  return url
}

/** 把不同只读适配器的候选归一为统一形状（保留原始对象在 raw 供 isPublic 判定）。 */
function normalizeCandidate(site, raw, topic, source) {
  if (!raw || typeof raw !== 'object') return null
  const videoId = candidateVideoId(site, raw)
  const url = candidateUrl(site, raw, videoId)
  if (!url) return null
  const stat = raw.stat && typeof raw.stat === 'object' ? raw.stat : {}
  const owner = raw.owner && typeof raw.owner === 'object' ? raw.owner : {}
  const title = cleanText(raw.title ?? raw.desc ?? '', 200)
  const author = cleanText(raw.author ?? raw.ownerName ?? owner.name ?? raw.up ?? '', 100)
  const cover = cleanText(raw.cover ?? raw.pic ?? raw.thumbnail ?? raw.coverUrl ?? '', 500)
  const duration = finiteNumber(raw.duration ?? raw.durationMs ?? raw.length) || 0
  const views = finiteNumber(raw.views ?? raw.play ?? raw.view ?? stat.view ?? stat.views ?? stat.play ?? 0) || 0
  const published = toMs(raw.published ?? raw.pubdate ?? raw.pubDate ?? raw.ctime ?? raw.createTime ?? raw.create_time ?? raw.createdAt ?? raw.publishTime ?? 0)
  const key = videoId
    ? `${site}:${videoId}`
    : `${site}-url:${stableKey('video', site, url).slice(0, 24)}`
  return {
    site,
    key,
    url,
    videoId,
    part: 1,
    title,
    author,
    cover,
    duration,
    views,
    published,
    // 抖音候选没有公开性字段（只读适配只读公开页）；B 站仅显式 public:true 算正向。
    public: raw.public === true,
    explicitPublic: raw.public === true || raw.public === false,
    topic: cleanText(topic, 80),
    source,
    raw,
  }
}

function shortReason(error, fallback) {
  const msg = messageOf(error, fallback)
  return cleanText(msg, 120) || fallback
}

/**
 * @param {{ config?: any, store?: any, clock?: any, interests?: any, schedule?: any, biliRead?: any, douyinRead?: any, understand?: any, journal?: any, sharecenter?: any, memory?: any, notify?: any, policy?: any, account?: any, accounts?: any }} [deps]
 * @returns {{
 *   preview: (site: 'bili' | 'douyin', opts: { term: string }) => Promise<{ items: Array<{ title: string, url: string }>, reason?: string }>,
 *   run: (input: { site: 'bili' | 'douyin', manual: boolean, trigger: 'auto' | 'manual' | 'dm', robotKey: string, accountId: string }) => Promise<{ viewed: number, skipped: number, drafts: number, reason?: string }>,
 *   tick: (now?: number) => Promise<any>,
 * }}
 */
export function createBrowse(deps = {}) {
  const config = deps.config || {}
  const clock = deps.clock || { now: () => Date.now() }
  const schedule = deps.schedule
  const interests = deps.interests
  const biliRead = deps.biliRead
  const douyinRead = deps.douyinRead
  const understand = deps.understand
  const journal = deps.journal
  const sharecenter = deps.sharecenter
  const memory = deps.memory
  const notify = deps.notify
  const accounts = deps.accounts || deps.account
  // 抖音连搜间隔：app 注入真实等待；不注入（测试）就不等
  const sleep = typeof deps.sleep === 'function' ? deps.sleep : async () => {}
  const random = typeof deps.random === 'function' ? deps.random : Math.random
  // 插话：刷抖音时私信要用同一个浏览器。每一步（读详情、看视频、顺手互动）之前看一眼，
  // 有私信在等就停下，等回完再接着刷；最多让 3 分钟，免得卡死。B 站私信走接口不抢浏览器，不用让。
  async function yieldToDm(site) {
    if (site !== 'douyin') return
    const dmBusy = typeof deps.dmBusy === 'function' ? deps.dmBusy : null
    for (let i = 0; i < 180 && dmBusy && dmBusy() === true; i++) await sleep(1000)
  }

  const nowMs = () => finiteTime(clock.now(), 0)
  const cooldownUntil = new Map()

  /**
   * 自动浏览允许的站点集合：读 config.subscriptions（['B站','抖音'] 中文名映射 bili/douyin）。
   * 空数组 = 不自动刷任何平台；未配置（undefined/null，例如直接传原始 config 的调用方）按 schema 默认两站都刷。
   */
  function autoSites() {
    const raw = config.subscriptions
    if (!Array.isArray(raw)) return new Set(SITES)
    const set = new Set()
    for (const name of raw) {
      const site = normalizeSite(name)
      if (site) set.add(site)
    }
    return set
  }

  // B 站公开性严格判定：优先 biliRead.isPublic（任一信息源为真即可）；函数不可用/未实现时才看显式 public===true。
  async function publicOf(site, infos) {
    const list = (Array.isArray(infos) ? infos : [infos]).filter(Boolean)
    if (site === 'douyin') {
      // 抖音只读适配器只读公开页且候选不带 public 字段；只有原始对象明确给出 public:false 才视为非公开。
      return !list.some((info) => (info.raw && info.raw.public === false) || (info.public === false && info.explicitPublic === true))
    }
    if (biliRead && typeof biliRead.isPublic === 'function') {
      let notImplemented = false
      let threw = false
      for (const info of list) {
        const arg = info.raw && typeof info.raw === 'object' ? info.raw : info
        try {
          const verdict = await biliRead.isPublic(arg)
          if (verdict === true) return true
          if (verdict !== false && verdict !== undefined && verdict !== null && verdict !== 0) {
            // 非布尔但为真的对象（部分适配器返回 {public:true}）也算正向证据
            if (verdict === true || verdict.public === true) return true
          }
        } catch (error) {
          if (isNotImplemented(error)) notImplemented = true
          else threw = true
        }
      }
      if (threw) return false
      if (!notImplemented) return false
    }
    return list.some((info) => info.public === true || (info.raw && info.raw.public === true))
  }

  // 详情页公开性：B 站以详情响应的严格正向证据为准（候选列表的 public 不能覆盖详情否定）；
  // 只有 biliRead.isPublic 未实现/缺失时才退回显式 public===true 字段。
  async function detailPublicOf(site, detail, cand) {
    if (site === 'douyin') return detail.public !== false && !(cand && cand.raw && cand.raw.public === false)
    if (biliRead && typeof biliRead.isPublic === 'function') {
      try {
        const verdict = await biliRead.isPublic(detail)
        if (verdict === true || (verdict && typeof verdict === 'object' && verdict.public === true)) return true
        return false
      } catch (error) {
        if (!isNotImplemented(error)) return false
      }
    }
    return detail.public === true || cand.public === true
  }

  // B 站搜索/空间列表项没有 state，适配器给 public:null（未知）；只能靠详情页定，不能在候选阶段当成不公开。
  const unknownBiliPublic = (site, c) => site === 'bili' && !!c && !!c.raw && c.raw.public === null

  async function noteBlocked(site, kind, detail) {
    const state = blockStateOf(kind)
    // 主人过完验证，notify 会立刻恢复；自动浏览再冷却 3 小时，别马上又去连搜
    if (state === 'verify' || state === 'restricted') cooldownUntil.set(site, nowMs() + 3 * HOUR_MS)
    try {
      if (notify && typeof notify.block === 'function') {
        await notify.block({ site, state, detail: cleanText(detail, 80) || kind })
      }
    } catch {
      // W13 未就绪或提醒失败都不改变「本轮停该站、不重试」的结论。
    }
  }

  async function resolveAccountId(site, explicit) {
    const given = cleanText(explicit, 200)
    if (given) return given
    const fromConfig = site === 'bili'
      ? cleanText(config.accountUid || config.bili, 200)
      : cleanText(config.douyinUid, 200)
    if (fromConfig) return fromConfig
    try {
      if (accounts && typeof accounts.list === 'function') {
        const rows = await accounts.list()
        const hit = (Array.isArray(rows) ? rows : [])
          .filter((row) => row && normalizeSite(row.site) === site && (row.uid || row.accountId))
          .sort((a, b) => String(a.uid || a.accountId).localeCompare(String(b.uid || b.accountId)))[0]
        if (hit) return cleanText(hit.uid || hit.accountId, 200)
      }
    } catch {
      // 账号服务未就绪时退回匿名/默认作用域
    }
    return site === 'bili' ? 'anonymous' : 'default'
  }

  // 分享草稿的主人归属：显式入参 → config.owner → fish.json 已绑定主人（与 notify 的取法一致）；
  // 都没有时返回空串，不猜主人、不生成草稿。
  function resolveOwnerId(input) {
    const explicit = cleanText(input && input.ownerId, 120)
    if (explicit) return explicit
    const configured = cleanText(config.owner, 120)
    if (configured) return configured
    try {
      const owners = deps.store && typeof deps.store.snapshot === 'function' ? deps.store.snapshot()?.identities?.owners : null
      if (Array.isArray(owners)) {
        const hit = owners.find((o) => typeof o === 'string' && o.trim())
        if (hit) return cleanText(hit, 120)
      }
    } catch {
      // 读不到绑定信息时不猜主人
    }
    return ''
  }

  async function resolveRobotKey(input) {
    let robotKey = cleanText(input && input.robotKey, 300)
    if (robotKey) return robotKey
    let robot = null
    try {
      if (schedule && typeof schedule.pickRobot === 'function') robot = await schedule.pickRobot()
    } catch {
      robot = null
    }
    return robot ? robotKeyOf(robot) : 'manual'
  }

  async function adapterSearch(site, term) {
    if (site === 'bili') {
      if (!biliRead || typeof biliRead.search !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, 'B 站只读适配未就绪')
      const rows = await biliRead.search(term, { limit: 10 })
      return Array.isArray(rows) ? rows : []
    }
    if (!douyinRead || typeof douyinRead.search !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, '抖音只读适配未就绪')
    const rows = await douyinRead.search(term, { limit: 10 })
    return Array.isArray(rows) ? rows : []
  }

  async function preview(site, opts = {}) {
    const s = normalizeSite(site)
    if (!s) return { items: [], reason: 'UNSUPPORTED_SITE' }
    const term = cleanText(opts && opts.term, 80)
    let rows = []
    try {
      if (s === 'bili') {
        if (term) {
          rows = await adapterSearch('bili', term)
        } else {
          if (!biliRead || typeof biliRead.hot !== 'function') return { items: [], reason: 'ADAPTER_NOT_AVAILABLE' }
          const hot = await biliRead.hot({ limit: 10 })
          rows = Array.isArray(hot) ? hot : []
        }
      } else {
        rows = await adapterSearch('douyin', term || '热门')
      }
    } catch (error) {
      if (isNotImplemented(error)) return { items: [], reason: 'ADAPTER_NOT_AVAILABLE' }
      if (error && error.code === ERROR_CODES.NOT_CONFIGURED) return { items: [], reason: 'ADAPTER_NOT_AVAILABLE' }
      return { items: [], reason: blockingKind(error) || errorKind(error) || 'PREVIEW_FAILED' }
    }
    const items = []
    const seen = new Set()
    for (const raw of rows) {
      const c = normalizeCandidate(s, raw, term, 'preview')
      if (!c || !c.title || !c.url || seen.has(c.key)) continue
      seen.add(c.key)
      let ok = await publicOf(s, c)
      if (!ok && unknownBiliPublic(s, c) && typeof biliRead.videoDetail === 'function') {
        try {
          ok = await detailPublicOf(s, await biliRead.videoDetail({ bvid: c.videoId, part: 1, url: c.url }), c)
        } catch {
          ok = false
        }
      }
      if (!ok) continue
      items.push({ title: c.title, url: c.url })
      if (items.length >= MAX_PREVIEW_ITEMS) break
    }
    return items.length ? { items } : { items: [], reason: 'NO_PUBLIC_ITEMS' }
  }

  async function run(input = {}) {
    const site = normalizeSite(input && input.site)
    if (!site) return { viewed: 0, skipped: 0, drafts: 0, reason: 'UNSUPPORTED_SITE' }
    const triggerIn = cleanText(input && input.trigger, 20)
    const manual = input.manual === true || triggerIn === 'manual' || triggerIn === 'dm'
    const trigger = triggerIn === 'manual' || triggerIn === 'dm' ? triggerIn : (manual ? 'manual' : 'auto')
    if (!manual) {
      if (config.autoBrowse !== true) return { viewed: 0, skipped: 0, drafts: 0, reason: 'AUTO_BROWSE_DISABLED' }
      // 自动运行只刷订阅里选中的平台；手动（manual:true / trigger:'manual'|'dm'）不受 autoBrowse 与 subscriptions 限制。
      if (!autoSites().has(site)) return { viewed: 0, skipped: 0, drafts: 0, reason: 'AUTO_BROWSE_UNSUBSCRIBED' }
      if (nowMs() < (cooldownUntil.get(site) || 0)) return { viewed: 0, skipped: 0, drafts: 0, reason: 'COOLDOWN' }
    }
    const now = finiteTime(input && input.now, nowMs())
    const robotKey = await resolveRobotKey(input)
    const accountId = await resolveAccountId(site, input && input.accountId)
    const perRunRaw = Number(config.perRun)
    // 每轮刷多少：按条数（1-20）或按分钟（5-120，期间最多看 MAX_PER_RUN 条，到点看完手上这条就停）。
    const byMinutes = config.browseBy === 'minutes'
    const perRun = byMinutes ? MAX_PER_RUN : Math.min(MAX_PER_RUN, Math.max(1, Number.isFinite(perRunRaw) ? Math.floor(perRunRaw) : 3))
    const minutesRaw = Number(config.browseMinutes)
    const deadline = byMinutes ? nowMs() + Math.min(120, Math.max(5, Number.isFinite(minutesRaw) ? minutesRaw : 15)) * 60 * 1000 : 0
    const minViewsRaw = Number(config.minViews)
    const minViews = Number.isFinite(minViewsRaw) && minViewsRaw >= 0 ? minViewsRaw : 5000
    const maxAgeRaw = Number(config.maxAgeDays)
    const maxAgeDays = Number.isFinite(maxAgeRaw) && maxAgeRaw > 0 ? maxAgeRaw : 60
    const actRound = {} // 交给 autoact 记本轮状态（评论区表情包每轮最多收 1 个）

    if (!journal || typeof journal.record !== 'function' || typeof journal.list !== 'function') {
      return { viewed: 0, skipped: 0, drafts: 0, reason: 'JOURNAL_NOT_AVAILABLE' }
    }
    if (site === 'bili' && (!biliRead || typeof biliRead.videoDetail !== 'function')) {
      return { viewed: 0, skipped: 0, drafts: 0, reason: 'ADAPTER_NOT_AVAILABLE' }
    }
    if (site === 'douyin' && (!douyinRead || typeof douyinRead.videoDetail !== 'function')) {
      return { viewed: 0, skipped: 0, drafts: 0, reason: 'ADAPTER_NOT_AVAILABLE' }
    }
    // 已被 notify 标记为暂停（登录失效/验证/受限/限流）的站点：读路径直接跳过，不打网络也不重复通知。
    if (notify && typeof notify.paused === 'function') {
      let paused = false
      try {
        paused = (await notify.paused(site)) === true
      } catch {
        paused = false
      }
      if (paused) return { viewed: 0, skipped: 0, drafts: 0, blocked: true, reason: 'PAUSED' }
    }

    // 1) 兴趣 → 本轮搜索词（按小时轮转，固定时钟下确定；不随机漂移）
    let cur = { topics: [], explore: undefined, explorePool: [] }
    try {
      if (interests && typeof interests.current === 'function') {
        cur = (await interests.current({ personaId: input.personaId, now })) || cur
      } else if (Array.isArray(config.topics)) {
        cur = { topics: config.topics, explore: config.explorePercent, explorePool: [] }
      }
    } catch (error) {
      if (blockingKind(error)) {
        const kind = blockingKind(error)
        await noteBlocked(site, kind, shortReason(error, kind))
        return { viewed: 0, skipped: 0, drafts: 0, blocked: true, reason: kind }
      }
      cur = { topics: [], explore: undefined, explorePool: [] }
    }
    let scores = {}
    try {
      if (interests && typeof interests.scores === 'function') scores = (await interests.scores()) || {}
    } catch {
      scores = {}
    }
    const topicList = []
    for (const t of Array.isArray(cur.topics) ? cur.topics : []) {
      const w = cleanText(t, 80)
      if (w && !topicList.includes(w)) topicList.push(w)
    }
    const explorePool = []
    for (const t of Array.isArray(cur.explorePool) ? cur.explorePool : []) {
      const w = cleanText(t, 80)
      if (w && !explorePool.includes(w)) explorePool.push(w)
    }
    const clampPct = (v, fallback) => {
      const n = Number(v)
      return v === undefined || v === null || v === '' || !Number.isFinite(n) ? fallback : Math.min(100, Math.max(0, n))
    }
    const exploreRaw = cur.explore
    const explorePercent = clampPct(exploreRaw, clampPct(config.explorePercent, 20))
    const hourIndex = Math.floor(now / HOUR_MS) + Math.floor(now / (24 * HOUR_MS)) * 7
    const interestTerms = []
    if (topicList.length) {
      const start = ((hourIndex % topicList.length) + topicList.length) % topicList.length
      // 每个词约 10 个候选，刷得多就多搜几个词
      // 抖音风控对连续搜索敏感：每轮最多搜 2 个词
      const termCount = Math.min(topicList.length, site === 'douyin' ? 2 : Math.max(3, Math.ceil(perRun / 4)))
      for (let i = 0; i < termCount; i++) interestTerms.push(topicList[(start + i) % topicList.length])
    }
    const needExplore = exploreQuota(perRun, explorePercent) > 0 && explorePool.length > 0
    const exploreTerms = needExplore
      ? [explorePool[((hourIndex % explorePool.length) + explorePool.length) % explorePool.length]]
      : []

    // 2) 候选采集：每个候选带来源搜索词；平台受阻立即停止并通知主人一次
    const interestCands = []
    const exploreCands = []
    const seenCand = new Set()
    const pushRows = (target, rows, topic, source) => {
      for (const raw of rows) {
        const c = normalizeCandidate(site, raw, topic, source)
        if (!c || seenCand.has(c.key)) continue
        seenCand.add(c.key)
        target.push(c)
      }
    }
    let blockedKind = ''
    let blockDetail = ''
    try {
      let searched = 0
      const paced = async (term) => {
        // 抖音两次搜索之间随机停 8–20 秒，像人一样翻完一页再搜下一个
        if (site === 'douyin' && searched++ > 0) await sleep(8000 + Math.floor(random() * 12000))
        return adapterSearch(site, term)
      }
      for (const term of interestTerms) {
        pushRows(interestCands, await paced(term), term, 'interest')
      }
      for (const term of exploreTerms) {
        pushRows(exploreCands, await paced(term), term, 'explore')
      }
      if (!interestCands.length && !exploreCands.length) {
        if (site === 'bili' && typeof biliRead.hot === 'function') {
          const hot = await biliRead.hot({ limit: 10 })
          pushRows(interestCands, Array.isArray(hot) ? hot : [], interestTerms[0] || '热门', 'interest')
        } else if (site === 'douyin') {
          // 抖音只读适配没有独立热榜接口；空关键词搜索首页兜底一次（失败不重试）
          try {
            const home = await adapterSearch('douyin', '')
            pushRows(interestCands, home, interestTerms[0] || '热门', 'interest')
          } catch (error) {
            if (blockingKind(error)) throw error
          }
        }
      }
    } catch (error) {
      const kind = blockingKind(error)
      if (kind) {
        blockedKind = kind
        blockDetail = shortReason(error, kind)
      } else if (isNotImplemented(error) || (error && error.code === ERROR_CODES.NOT_CONFIGURED)) {
        return { viewed: 0, skipped: 0, drafts: 0, reason: 'ADAPTER_NOT_AVAILABLE' }
      } else {
        return { viewed: 0, skipped: 0, drafts: 0, reason: errorKind(error) || 'CANDIDATE_SOURCE_FAILED' }
      }
    }
    if (blockedKind) {
      await noteBlocked(site, blockedKind, blockDetail)
      return { viewed: 0, skipped: 0, drafts: 0, blocked: true, reason: blockedKind }
    }

    // 3) 过滤：已看（journal.list）/已不感兴趣/公开性/平台门槛（B 站）
    const seen = new Set()
    try {
      const rows = await journal.list({ robotKey, accountId, site, limit: 200 })
      for (const row of Array.isArray(rows) ? rows : []) {
        if (!row) continue
        if (row.key) seen.add(String(row.key))
        if (row.url) seen.add(String(row.url))
        if (row.videoId) seen.add(`${site}:${row.videoId}`)
      }
    } catch (error) {
      if (blockingKind(error)) {
        await noteBlocked(site, blockingKind(error), shortReason(error, blockingKind(error)))
        return { viewed: 0, skipped: 0, drafts: 0, blocked: true, reason: blockingKind(error) }
      }
    }
    let skipped = 0
    const eligibleInterest = []
    const eligibleExplore = []
    const checkEligible = async (c, pool) => {
      if (seen.has(c.key) || seen.has(c.url) || (c.videoId && seen.has(`${site}:${c.videoId}`))) {
        skipped++
        return
      }
      const score = Number(scores[c.topic])
      if (c.raw && c.raw.dismissed === true) {
        skipped++
        return
      }
      if (c.topic && Number.isFinite(score) && score <= DISLIKE_THRESHOLD) {
        skipped++
        return
      }
      // 未知公开性的 B 站候选放行，进入第 4 步后由 detailPublicOf 按详情严格判定。
      if (!unknownBiliPublic(site, c) && !(await publicOf(site, c))) {
        skipped++
        return
      }
      if (site === 'bili') {
        if (!Number.isFinite(c.views) || c.views < minViews) {
          skipped++
          return
        }
        if (!(c.published > 0)) {
          skipped++
          return
        }
        if (now - c.published > maxAgeDays * DAY_MS) {
          skipped++
          return
        }
      }
      pool.push(c)
    }
    for (const c of interestCands) await checkEligible(c, eligibleInterest)
    for (const c of exploreCands) await checkEligible(c, eligibleExplore)
    const chosen = mixCandidates(eligibleInterest, eligibleExplore, { total: perRun, explorePercent })
    if (!chosen.length) {
      return { viewed: 0, skipped, drafts: 0, reason: 'NO_ELIGIBLE_CANDIDATES' }
    }

    // 4) 逐个深读 → 理解 → 落账 → 草稿
    let viewed = 0
    let drafts = 0
    let acted = 0
    const ownerId = resolveOwnerId(input)
    for (const c of chosen) {
      if (blockedKind) break
      if (deadline && nowMs() >= deadline) break
      await yieldToDm(site)
      let detail = null
      try {
        if (site === 'bili') {
          let ref = { bvid: c.videoId, part: 1, url: c.url }
          if (!c.videoId && typeof biliRead.resolveInput === 'function') ref = await biliRead.resolveInput(c.url)
          if (!ref) {
            skipped++
            continue
          }
          detail = await biliRead.videoDetail(ref)
        } else {
          detail = await douyinRead.videoDetail({ url: c.url, videoId: c.videoId || undefined })
        }
      } catch (error) {
        const kind = blockingKind(error)
        if (kind) {
          blockedKind = kind
          blockDetail = shortReason(error, kind)
          break
        }
        skipped++
        continue
      }
      if (!detail || typeof detail !== 'object') {
        skipped++
        continue
      }
      // 详情信息合并（不覆盖原始 raw，供 isPublic 判定）
      const d = detail
      const stat = d.stat && typeof d.stat === 'object' ? d.stat : {}
      const owner = d.owner && typeof d.owner === 'object' ? d.owner : {}
      const merged = {
        ...c,
        title: cleanText(d.title, 200) || c.title,
        author: cleanText(d.author ?? d.ownerName ?? owner.name ?? d.up ?? '', 100) || c.author,
        cover: cleanText(d.cover ?? d.pic ?? d.thumbnail ?? '', 500) || c.cover,
        duration: finiteNumber(d.duration ?? d.length) || c.duration,
        views: finiteNumber(d.views ?? d.play ?? d.view ?? stat.view ?? stat.views ?? stat.play) ?? c.views,
        published: toMs(d.published ?? d.pubdate ?? d.pubDate ?? d.ctime ?? d.createTime ?? d.create_time ?? d.createdAt) || c.published,
        videoId: (site === 'bili' ? cleanText(d.bvid || d.videoId, 40) : cleanText(d.awemeId || d.aweme_id || d.videoId || '', 40)) || c.videoId,
        detail: d,
      }
      merged.url = candidateUrl(site, { ...d, url: d.url || c.url }, merged.videoId) || c.url
      merged.key = merged.videoId ? `${site}:${merged.videoId}` : c.key
      const desc = cleanMultiline(d.desc ?? d.description ?? d.intro ?? '', 1000)
      merged.summary = desc

      // 详情页再次确认公开性（B 站严格正向证据）
      let isPub = false
      try {
        isPub = await detailPublicOf(site, d, c)
      } catch {
        isPub = false
      }
      if (!isPub) {
        skipped++
        continue
      }

      // 理解（失败或未就绪时只用真实元数据，不把标题猜测说成看到了内容）
      let understanding = null
      if (understand && typeof understand.understand === 'function') {
        await yieldToDm(site)
        try {
          // W7 约定：video 为归一后的公开视频信息（description/desc、统计字段、字幕/评论如有）；
          // public 只有正向证据才传 true，frames 等下游据此判断能否截取。
          understanding = await understand.understand({
            ...d,
            site,
            url: merged.url,
            videoId: merged.videoId,
            bvid: site === 'bili' ? merged.videoId : undefined,
            part: 1,
            title: merged.title,
            author: merged.author,
            cover: merged.cover,
            duration: merged.duration,
            views: merged.views,
            published: merged.published,
            description: desc,
            desc,
            summary: desc,
            public: isPub,
          }, {
            depth: cleanText(input.depth, 20) || cleanText(config.understandDepth, 20) || 'normal',
            // 像真人一样翻评论区：要挑评论转给主人时抖音也读评论（B 站本来就读）
            ...(!manual && config.autoShare === true ? { comments: true, commentPool: true } : {}),
          })
        } catch (error) {
          const kind = blockingKind(error)
          if (kind) {
            blockedKind = kind
            blockDetail = shortReason(error, kind)
            break
          }
          understanding = null
        }
      }
      let summary = ''
      if (understanding && typeof understanding === 'object') {
        for (const key of ['summary', 'abstract', 'text', 'gist']) {
          const val = cleanMultiline(understanding[key], 1000)
          if (val) {
            summary = val
            break
          }
        }
        if (!summary && Array.isArray(understanding.points)) {
          summary = cleanMultiline(understanding.points.map((p) => cleanText(p, 200)).filter(Boolean).join('；'), 1000)
        }
      }
      if (!summary) summary = desc

      // 真实 view 才写日记（失败则不计 viewed、不生成草稿）
      let recorded = null
      try {
        recorded = await journal.record({
          robotKey,
          accountId,
          site,
          videoId: merged.videoId,
          part: 1,
          url: merged.url,
          title: merged.title,
          author: merged.author,
          summary,
          topics: merged.topic ? [merged.topic] : [],
          trigger,
          at: now,
          publicOnly: true,
        })
      } catch (error) {
        if (blockingKind(error)) {
          blockedKind = blockingKind(error)
          blockDetail = shortReason(error, blockedKind)
          break
        }
        skipped++
        continue
      }
      viewed++

      // 兴趣账本：曝光 + 完成（非关键路径，失败不推翻已完成的浏览）
      if (interests) {
        try {
          if (typeof interests.recordExposure === 'function') {
            await interests.recordExposure({ topic: merged.topic, site, url: merged.url, at: now })
          }
        } catch { /* 兴趣账本失败不影响本轮 */ }
        try {
          if (typeof interests.recordFeedback === 'function') {
            await interests.recordFeedback({ topic: merged.topic, signal: 'finish', at: now })
          }
        } catch { /* 同上 */ }
      }
      // 经历记忆：只写本次作用域（robotKey + accountId），不把标题/摘要写成主人私有事实
      if (memory && typeof memory.rememberExperience === 'function') {
        try {
          await memory.rememberExperience({
            at: now,
            ownerId: ownerId || undefined,
            site,
            scopeKey: stableKey('browse', robotKey, accountId),
            url: merged.url,
            title: merged.title,
            summary,
          })
        } catch { /* 记忆服务未就绪或校验失败不影响浏览 */ }
      }
      // v1.1 自主互动：看完后让大肥鱼自己决定要不要点赞/收藏/评论/关注/分享（autoact 内部管开关、额度、告知）。
      // 只在自动浏览（非主人手动预览）里做；失败不影响浏览。
      const autoact = typeof deps.autoact === 'function' ? deps.autoact() : deps.autoact
      let actResult = null
      if (autoact && typeof autoact.afterView === 'function' && !manual) {
        await yieldToDm(site)
        try {
          const d = merged.detail && typeof merged.detail === 'object' ? merged.detail : {}
          const ownerObj = d.owner && typeof d.owner === 'object' ? d.owner : {}
          const authorObj = d.author && typeof d.author === 'object' ? d.author : {}
          // 最近几条已发给主人的话给模型看，让它开头别重样（2026-12-28 主人：分享活人感不够）
          let recentLines = []
          if (sharecenter && typeof sharecenter.recent === 'function' && ownerId) {
            try {
              recentLines = (await sharecenter.recent(stableKey('owner', ownerId), 5))
                .map((x) => cleanText(x.summary, 80)).filter((x) => x && !x.startsWith('浏览时觉得不错：'))
            } catch { recentLines = [] }
          }
          actResult = await autoact.afterView({
            site,
            videoId: merged.videoId,
            url: merged.url,
            title: merged.title,
            author: merged.author,
            authorId: site === 'bili' ? cleanText(ownerObj.mid ?? d.mid ?? d.ownerMid ?? '', 32) : '',
            authorSecUid: site === 'douyin' ? cleanText(authorObj.sec_uid ?? authorObj.secUid ?? d.authorSecUid ?? '', 120) : '',
            summary,
            topic: merged.topic,
            accountId,
          }, {
            summary,
            points: understanding && Array.isArray(understanding.points) ? understanding.points : [],
            comments: understanding && Array.isArray(understanding.comments) ? understanding.comments : [],
            danmaku: understanding && Array.isArray(understanding.danmaku) ? understanding.danmaku : [],
          }, { round: actRound, recentLines })
          if (actResult && Array.isArray(actResult.done) && actResult.done.some((x) => x.ok)) acted++
        } catch { /* 自主互动失败不影响浏览 */ }
      }
      // 分享：接了 autoact 时由大肥鱼自己判断：视频好就转视频卡片，评论区有好笑的一起转那条评论，谁先谁后它自己排，都一般就不转（2026-12-24）；
      // 没接 autoact（旧装配）仍只生成视频草稿。主人手动让它刷时不分享。
      const selfShare = !!autoact && !manual
      const forward = selfShare && actResult?.forward && actResult.forward.text ? actResult.forward : null
      const wantShare = selfShare ? actResult?.share === true : true
      if (wantShare && sharecenter && typeof sharecenter.offer === 'function' && ownerId) {
        try {
          const res = await sharecenter.offer({
            ownerId,
            scopeKey: stableKey('owner', ownerId),
            reason: cleanText(shareNote(selfShare, actResult, forward, merged), 300),
            ...(forward ? { comment: { text: forward.text, author: forward.author, likes: forward.likes, ...(forward.cid ? { cid: forward.cid } : {}), ...(forward.media ? { media: forward.media } : {}) } } : {}),
            ...(selfShare && Array.isArray(actResult.order) ? { order: actResult.order } : {}),
            video: {
              site,
              videoId: merged.videoId,
              part: 1,
              url: merged.url,
              title: merged.title,
              author: merged.author,
              cover: merged.cover,
              duration: merged.duration,
              summary,
            },
            allowed: true,
            propose: true,
            silent: false,
            ...(selfShare ? { autonomous: true } : {}),
          })
          if (res && res.id && res.state && res.state !== 'blocked' && res.state !== 'duplicate') drafts++
          if (selfShare && res && res.id && res.state === 'approved' && typeof sharecenter.publish === 'function') {
            await sharecenter.publish(res.id)
          }
        } catch { /* 草稿失败不影响浏览记录 */ }
      }
      void recorded
    }

    if (blockedKind) {
      await noteBlocked(site, blockedKind, blockDetail)
      return { viewed, skipped, drafts, acted, blocked: true, reason: blockedKind }
    }
    return { viewed, skipped, drafts, acted }
  }

  async function tick(now) {
    const t = finiteTime(now, nowMs())
    if (config.autoBrowse !== true) return { ran: 0, results: [], reason: 'AUTO_BROWSE_DISABLED' }
    const selected = autoSites()
    if (selected.size === 0) return { ran: 0, results: [], reason: 'AUTO_BROWSE_UNSUBSCRIBED' }
    if (schedule && typeof schedule.tick === 'function') {
      return schedule.tick(t, (slot) => {
        if (!selected.has(normalizeSite(slot && slot.site))) {
          return { viewed: 0, skipped: 0, drafts: 0, reason: 'AUTO_BROWSE_UNSUBSCRIBED' }
        }
        return run({ site: slot.site, manual: false, trigger: 'auto', robotKey: slot.robotKey })
      })
    }
    // 无调度对象时的兜底：只读/写仍走同一管线，但每个 tick 都跑（无 claim 落盘）。
    const results = []
    for (const site of SITES) {
      if (!selected.has(site)) continue
      try {
        const result = await run({ site, manual: false, trigger: 'auto' })
        results.push({ site, ok: !(result && (result.blocked === true || result.reason)), result })
      } catch (error) {
        results.push({ site, ok: false, result: { reason: shortReason(error, 'RUN_FAILED') } })
      }
    }
    return { ran: results.length, results }
  }

  const browse = { preview, run, tick }

  // 把自动浏览执行函数登记到调度器（仅内存回调，构造期不碰磁盘/网络/定时器），
  // 使 app.mjs 里 runtime.tick() → schedule.tick(now) 无需改动共享文件也能跑到 browse.run。
  if (schedule && typeof schedule.setRunner === 'function') {
    schedule.setRunner((slot) => run({
      site: slot.site,
      manual: false,
      trigger: 'auto',
      robotKey: slot.robotKey,
      accountId: slot.accountId,
    }))
  }
  return browse
}
