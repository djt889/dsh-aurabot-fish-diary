/**
 * B 站写适配公共工具（归属：adapters/bili-write，W11）。
 *
 * 失败分类与 `lib/fallback` 的平台失败码表对齐（见 lib/fallback/index.mjs 文件头）：
 *   captcha → PLATFORM_VERIFY；login → PLATFORM_LOGIN；missing-entry → PLATFORM_NO_UI /
 *   PLATFORM_UNSUPPORTED；risk → PLATFORM_RESTRICTED / PLATFORM_RATE_LIMITED；
 *   timeout → PLATFORM_TIMEOUT；unknown → UNKNOWN_SENT；rejected → PLATFORM_REFUSED /
 *   TARGET_UNAVAILABLE / PLATFORM_UNAVAILABLE。
 *
 * 接口与错误码依据（均为只读调研，未登录、未发真实请求）：
 * - 本机 SDK `dsh-aurabot-qq@2.0.0-beta.48`：packages/modules/bilibili/comments.ts（评论回执/错误）、
 *   protocol/apis/user.ts（关注/取关/isFollowing）、protocol/temp_error_codes.ts（公共错误码）。
 * - 公开文档整理 `pskdje/bilibili-API-collect`（经调研文档 bili.md 转述）：relation、reply/action、
 *   video/action、danmaku/action、message/msg。
 */

export const ALL_ACTIONS = Object.freeze([
  'like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku',
])

/** SDK 公开契约里已有可靠接口的写动作。 */
export const SDK_ACTIONS = Object.freeze(['follow', 'unfollow', 'comment', 'replyComment'])

/** SDK 未封装、只能走 Web API 的动作；本包只在注入 `deps.web` 时启用。 */
export const WEB_ACTIONS = Object.freeze(['like', 'favorite', 'coin', 'danmaku'])

const CATEGORY_OF_CODE = Object.freeze({
  PLATFORM_VERIFY: 'captcha',
  PLATFORM_LOGIN: 'login',
  PLATFORM_NO_UI: 'missing-entry',
  PLATFORM_UNSUPPORTED: 'missing-entry',
  PLATFORM_RESTRICTED: 'risk',
  PLATFORM_RATE_LIMITED: 'risk',
  PLATFORM_TIMEOUT: 'timeout',
  UNKNOWN_SENT: 'unknown',
  PLATFORM_REFUSED: 'rejected',
  PLATFORM_UNAVAILABLE: 'unavailable',
  TARGET_UNAVAILABLE: 'rejected',
  INVALID_INPUT: 'rejected',
})

export function categoryOf(code) {
  return CATEGORY_OF_CODE[code] || 'rejected'
}

const DEFAULT_MESSAGES = Object.freeze({
  PLATFORM_VERIFY: 'B 站要验证码或滑块才能继续，鱼游记不会去绕过它。',
  PLATFORM_LOGIN: 'B 站登录状态好像过期了，重新登录后再试试吧。',
  PLATFORM_RESTRICTED: 'B 站这会儿把它拦住了（风控），先歇一歇，不重试啦。',
  PLATFORM_RATE_LIMITED: 'B 站说操作太快了，先缓一缓，不重试啦。',
  PLATFORM_REFUSED: 'B 站没有接受这一步，这次没有发出去。',
  PLATFORM_UNAVAILABLE: 'B 站暂时没响应，这次没有发出去。',
  PLATFORM_TIMEOUT: '等 B 站回执等超时了，这次先不重试。',
  UNKNOWN_SENT: '没收到 B 站明确回执，不确定有没有发出去，不会自动重试。',
  TARGET_UNAVAILABLE: '目标不存在或现在不能操作。',
  PLATFORM_UNSUPPORTED: 'B 站现在没有开放这个入口，暂时做不了。',
  PLATFORM_NO_UI: '网页端找不到这个入口，暂时做不了。',
  INVALID_INPUT: '请求内容不对，这次没有发出去。',
})

export function messageFor(code) {
  return DEFAULT_MESSAGES[code] || DEFAULT_MESSAGES.PLATFORM_REFUSED
}

/** 明确没有发出（可安全再次申请）。 */
export function notSent(code, message) {
  return {
    ok: false,
    definitelyNotSent: true,
    code,
    category: categoryOf(code),
    message: cleanText(message, 200) || messageFor(code),
  }
}

/** 结果不明（不得自动重试）；显式带 definitelyNotSent:false（不确定，绝不说没发出去），与抖音侧形状一致。 */
export function uncertain(message, code = 'UNKNOWN_SENT') {
  return {
    ok: false,
    uncertain: true,
    definitelyNotSent: false,
    code,
    category: categoryOf(code),
    message: cleanText(message, 200) || messageFor(code),
  }
}

export function ok(receipt, extra = {}) {
  const out = { ok: true, receipt }
  for (const key of ['idempotent', 'meta']) {
    if (extra[key] !== undefined) out[key] = extra[key]
  }
  return out
}

/** 去掉控制字符并截断；空值返回 ''。 */
export function cleanText(value, max = 500) {
  if (value === undefined || value === null) return ''
  const s = typeof value === 'string' ? value : String(value)
  // 保留换行由业务字段自己控制；诊断/名称类统一压成单行。
  return s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '').replace(/\s+/g, ' ').trim().slice(0, max)
}

/**
 * 示例文案：把内部错误文本收敛成短中文（英文/堆栈不外露）。
 * 已带中文的短消息保留（来自平台/SDK 的拒绝原因）；
 * 其余一律用平台错误码对应的固定话术。
 */
export function readableMessage(raw, code) {
  const m = cleanText(raw, 120)
  if (m && /[\u4e00-\u9fff]/.test(m) && !/stack|TypeError|ReferenceError|at\s+\w+\s*\(/i.test(m)) {
    // 去掉尾部的 "(Code: N)" 诊断尾巴
    return m.replace(/\s*\(Code:\s*-?\d+\)\s*$/i, '').slice(0, 120)
  }
  return messageFor(code)
}

/** 仅接受 BV 号（尾 10 位大小写敏感；前缀 bv 归一为 BV）。 */
export function normalizeBvid(value) {
  const s = cleanText(value, 40)
  const m = /^(?:bv|BV)([0-9A-Za-z]{10})$/.exec(s)
  return m ? 'BV' + m[1] : ''
}

export function normalizeUid(value) {
  const s = cleanText(value, 40)
  return /^[1-9]\d{0,19}$/.test(s) ? s : ''
}

export function normalizeRpid(value) {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return String(value)
  const s = cleanText(value, 40)
  return /^[1-9]\d{0,24}$/.test(s) ? s : ''
}

/** 从 target 里取视频标识：{bvid?, aid?, id?, url?}。 */
export function videoRefOf(target) {
  const t = target && typeof target === 'object' ? target : {}
  let bvid = normalizeBvid(t.bvid) || normalizeBvid(t.id) || normalizeBvid(t.videoId)
  let aid = ''
  if (t.aid !== undefined && t.aid !== null) aid = normalizeUid(String(t.aid).replace(/^av/i, ''))
  if (!bvid && !aid && typeof t.url === 'string') {
    const m = /[?&/](?:bvid=)?((?:BV|bv)[0-9A-Za-z]{10})(?:[\/?#&]|$)/.exec(t.url)
    if (m) bvid = normalizeBvid(m[1])
  }
  if (!bvid && !aid) {
    const raw = cleanText(t.id, 40)
    if (/^(?:av)?[1-9]\d{0,19}$/i.test(raw)) aid = raw.replace(/^av/i, '')
  }
  return { bvid, aid }
}

// ── SDK / 平台错误码 → 平台失败码 ─────────────────────────────────────────

/** 错误码表：biliCode / apiCode。键为字符串数字。 */
const BILI_CODE_MAP = Object.freeze({
  '-1': 'PLATFORM_UNAVAILABLE',
  '-2': 'PLATFORM_LOGIN',
  '-3': 'PLATFORM_REFUSED',
  '-4': 'PLATFORM_REFUSED',
  '-101': 'PLATFORM_LOGIN',
  '-102': 'PLATFORM_RESTRICTED',
  '-104': 'PLATFORM_REFUSED',
  '-105': 'PLATFORM_VERIFY',
  '-106': 'PLATFORM_REFUSED',
  '-108': 'PLATFORM_REFUSED',
  '-110': 'PLATFORM_REFUSED',
  '-111': 'PLATFORM_LOGIN',
  '-112': 'PLATFORM_UNAVAILABLE',
  '-113': 'PLATFORM_REFUSED',
  '-114': 'PLATFORM_REFUSED',
  '-115': 'PLATFORM_REFUSED',
  '-304': 'PLATFORM_REFUSED',
  '-352': 'PLATFORM_RESTRICTED',
  '-400': 'PLATFORM_REFUSED',
  '-401': 'PLATFORM_VERIFY',
  '-403': 'PLATFORM_RESTRICTED',
  '-404': 'TARGET_UNAVAILABLE',
  '-405': 'PLATFORM_UNSUPPORTED',
  '-412': 'PLATFORM_RESTRICTED',
  '-500': 'PLATFORM_UNAVAILABLE',
  '-503': 'PLATFORM_UNAVAILABLE',
  '-504': 'PLATFORM_UNAVAILABLE',
  '-509': 'PLATFORM_RATE_LIMITED',
  '-799': 'PLATFORM_RATE_LIMITED',
  '-8888': 'PLATFORM_UNAVAILABLE',
  // 业务码（据 bili.md §2 / 附录 A）
  10003: 'TARGET_UNAVAILABLE',
  12002: 'TARGET_UNAVAILABLE',
  12006: 'TARGET_UNAVAILABLE',
  12009: 'TARGET_UNAVAILABLE',
  12015: 'PLATFORM_REFUSED',
  12022: 'PLATFORM_RATE_LIMITED',
  12035: 'PLATFORM_REFUSED',
  12051: 'PLATFORM_RATE_LIMITED',
  12052: 'PLATFORM_REFUSED',
  34002: 'PLATFORM_REFUSED',
  34003: 'PLATFORM_REFUSED',
  34004: 'PLATFORM_RATE_LIMITED',
  34005: 'PLATFORM_RATE_LIMITED',
  36700: 'PLATFORM_UNAVAILABLE',
  36701: 'PLATFORM_REFUSED',
  36702: 'PLATFORM_REFUSED',
  36703: 'PLATFORM_RATE_LIMITED',
  36704: 'PLATFORM_REFUSED',
  36705: 'PLATFORM_REFUSED',
  65004: 'PLATFORM_REFUSED',
  65006: 'PLATFORM_REFUSED',
  11201: 'PLATFORM_REFUSED',
  11202: 'PLATFORM_REFUSED',
  11203: 'PLATFORM_REFUSED',
  2001000: 'PLATFORM_REFUSED',
  72010017: 'PLATFORM_REFUSED',
})

/**
 * post 阶段判定表（写后读回执 / 写请求可能已经生效）：错误码 → 平台失败码 + 依据。
 * 只有「B 站明确表示请求被拒、肯定没生效」的码才列入；其余码（风控、频繁、封停、系统升级、
 * 服务端异常、业务语义不明、未知码）以及没有数字错误码的异常，post 阶段一律 uncertain。
 * 依据：bili.md 行 23/125-126/329/335-360/392-400 与 SDK temp_error_codes.ts。
 * 每个码的依据与不确定处详见 docs/worklog/fix-classify.md §5。
 * 收紧（fix3-misc，问题 14）：只留入口级鉴权/准入/参数/方法拒绝；业务级结果码 -404、10003、12002、
 *   12035、34002、34003、36701、36702、36704、36705 移出白名单 → post 一律 uncertain（见 fix3-misc.md）。
 */
export const POST_STAGE_NOT_SENT_CODES = Object.freeze({
  '-1': { code: 'PLATFORM_UNAVAILABLE', why: '应用不存在或已被封禁：应用级拒绝，请求不会被处理' },
  '-2': { code: 'PLATFORM_LOGIN', why: 'Access Key 错误：鉴权失败，请求被拒' },
  '-3': { code: 'PLATFORM_REFUSED', why: 'API 校验密钥错误：请求在入口被拒' },
  '-4': { code: 'PLATFORM_REFUSED', why: '调用方对该 Method 没有权限：权限校验拒绝' },
  '-104': { code: 'PLATFORM_REFUSED', why: '硬币不足：余额不够，投币不会生效' },
  '-105': { code: 'PLATFORM_VERIFY', why: '验证码错误：提交的验证码不对，请求被拒' },
  '-106': { code: 'PLATFORM_REFUSED', why: '账号非正式会员或在适应期：资格不符，请求被拒' },
  '-108': { code: 'PLATFORM_REFUSED', why: '未绑定手机：资格不符，请求被拒' },
  '-110': { code: 'PLATFORM_REFUSED', why: '未绑定手机：资格不符，请求被拒' },
  '-113': { code: 'PLATFORM_REFUSED', why: '账号尚未实名认证：资格不符，请求被拒' },
  '-114': { code: 'PLATFORM_REFUSED', why: '绑定手机/实名要求未满足：请求被拒' },
  '-115': { code: 'PLATFORM_REFUSED', why: '绑定手机/实名要求未满足：请求被拒' },
  '-400': { code: 'PLATFORM_REFUSED', why: '请求错误：参数或格式不对，平台在入口拒绝' },
  '-405': { code: 'PLATFORM_UNSUPPORTED', why: '不支持该方法：方法不存在，不会被执行' },
  // 只保留入口级（鉴权/准入/参数/方法）的明确拒绝；业务级结果码一律不入表、post → uncertain：
  //   -404（目标不存在）与 10003/12002（稿件/评论不存在）、12035（评论不合规）、34002/34003（投币规则）、
  //   36701/36702/36704/36705（弹幕内容/长度/审核/等级）都是请求进入业务处理后才知道的结果；
  //   post 阶段是「写后读回执」，不能排除写请求已被受理/已生效（目标可能在下发之后才被删、
  //   内容/等级判定可能发生在受理之后，或读回执时才回到该码）。依据与复核过程见 worklog fix3-misc.md 与 fix-classify.md §5。
  // 故意不在表内的码（post → uncertain，依据与不确定处见 worklog §5）：
  // -101（账号未登录）、-111（csrf 校验失败）：post 阶段的实际场景是「写后读回执」，只能说明读回时登录/CSRF 失效，不能排除写请求已生效 → 从严不确定；
  // -102（账号被封停）、-112（系统升级中）、-304/-307（木有改动/撞车跳转）、-352/-412/-401/-403（风控/人机/账号异常）、
  // -409（冲突）、-500/-503/-504/-8888（服务端）、-509/-799（频繁）、12022/12051/34004/34005/36703（频繁）、
  // 65004/65006（取消点赞失败/重复点赞）、11201-11203/72010017（收藏业务码）、12006/12009/12015/12052/2001000（语义未核实）、36700（系统升级中）。
})

/**
 * send 阶段判定表（写请求正在下发，平台明确业务拒绝即未生效）：错误码 → {code, why}。
 * 口径（lead 2026-12-20 / 问题 14）：仅「平台明确业务拒绝码」算 notSent，逐码列理由；
 * 表外未知数字码、服务端 5xx、语义不明/冲突类一律 uncertain（不能证明没发出去）。
 * 与 post 的差别：send 时错误码是同步返回的「请求被拒」，请求尚未落业务（评论/投币/弹幕均为原子提交），
 * 因此业务级拒绝码可判 notSent；post 是写后读回执，同样的业务码不能排除已生效，仍 uncertain。
 */
const SEND_STAGE_REFUSAL_CODES = Object.freeze({
  ...POST_STAGE_NOT_SENT_CODES,
  '-101': { code: 'PLATFORM_LOGIN', why: '账号未登录：鉴权入口拒绝，请求不会下发' },
  '-102': { code: 'PLATFORM_RESTRICTED', why: '账号被封停：账号级拒绝，写请求不生效' },
  '-111': { code: 'PLATFORM_LOGIN', why: 'csrf 校验失败：请求在安全校验处被拒' },
  '-112': { code: 'PLATFORM_UNAVAILABLE', why: '系统升级中：平台拒绝受理' },
  '-352': { code: 'PLATFORM_RESTRICTED', why: '风控/账号异常：请求被安全侧拒绝' },
  '-401': { code: 'PLATFORM_VERIFY', why: '未认证/需人机验证：请求在验证入口被拒' },
  '-403': { code: 'PLATFORM_RESTRICTED', why: '权限/风控拒绝：请求未进入业务处理' },
  '-404': { code: 'TARGET_UNAVAILABLE', why: '目标不存在：评论/稿件入口即拒绝' },
  '-412': { code: 'PLATFORM_RESTRICTED', why: '请求被风控拦截：未下发' },
  '-509': { code: 'PLATFORM_RATE_LIMITED', why: '操作频繁：限流拒绝，未生效' },
  '-799': { code: 'PLATFORM_RATE_LIMITED', why: '请求过于频繁：限流拒绝，未生效' },
  '10003': { code: 'TARGET_UNAVAILABLE', why: '稿件不存在：目标级拒绝' },
  '12002': { code: 'TARGET_UNAVAILABLE', why: '评论区已关闭/评论不存在：拒绝写入' },
  '12006': { code: 'TARGET_UNAVAILABLE', why: '目标不可用：拒绝写入' },
  '12009': { code: 'TARGET_UNAVAILABLE', why: '目标不可用：拒绝写入' },
  '12015': { code: 'PLATFORM_REFUSED', why: '评论被平台拒绝（内容/权限）' },
  '12022': { code: 'PLATFORM_RATE_LIMITED', why: '评论频率限制：未写入' },
  '12035': { code: 'PLATFORM_REFUSED', why: '评论内容不合规：平台拒绝' },
  '12051': { code: 'PLATFORM_RATE_LIMITED', why: '评论频率限制：未写入' },
  '12052': { code: 'PLATFORM_REFUSED', why: '评论被平台拒绝' },
  '34002': { code: 'PLATFORM_REFUSED', why: '投币规则不符（如给自己投币）：拒绝' },
  '34003': { code: 'PLATFORM_REFUSED', why: '投币规则不符：拒绝' },
  '34004': { code: 'PLATFORM_RATE_LIMITED', why: '投币频繁：限流拒绝' },
  '34005': { code: 'PLATFORM_RATE_LIMITED', why: '投币频繁：限流拒绝' },
  '36700': { code: 'PLATFORM_UNAVAILABLE', why: '弹幕系统升级：拒绝受理' },
  '36701': { code: 'PLATFORM_REFUSED', why: '弹幕内容被拒绝' },
  '36702': { code: 'PLATFORM_REFUSED', why: '弹幕长度/格式被拒绝' },
  '36703': { code: 'PLATFORM_RATE_LIMITED', why: '弹幕发送频繁：限流拒绝' },
  '36704': { code: 'PLATFORM_REFUSED', why: '弹幕审核未通过：拒绝' },
  '36705': { code: 'PLATFORM_REFUSED', why: '弹幕等级/权限不足：拒绝' },
  '65004': { code: 'PLATFORM_REFUSED', why: '取消点赞失败（未点赞）：无写入生效' },
  '65006': { code: 'PLATFORM_REFUSED', why: '重复点赞：平台拒绝' },
  '11201': { code: 'PLATFORM_REFUSED', why: '收藏业务拒绝' },
  '11202': { code: 'PLATFORM_REFUSED', why: '收藏业务拒绝' },
  '11203': { code: 'PLATFORM_REFUSED', why: '收藏业务拒绝' },
  '2001000': { code: 'PLATFORM_REFUSED', why: '业务规则拒绝' },
  '72010017': { code: 'PLATFORM_REFUSED', why: '业务规则拒绝' },
})

/** send 阶段白名单判定：只认上面明确业务拒绝码；不在表内 → null（调用方转 uncertain）。 */
function sendStageRefusal(error, raw) {
  const e = error && typeof error === 'object' ? error : {}
  let numeric = numericCodeOf(e)
  if (!numeric) {
    const m = /\(Code:\s*(-?\d+)\)/.exec(raw || '')
    if (m) numeric = m[1]
  }
  if (!numeric) return null
  return SEND_STAGE_REFUSAL_CODES[numeric] || null
}

/** 取错误对象上的数字错误码（biliCode / apiCode / status / code，只认整数）。 */
function numericCodeOf(error) {
  const e = error && typeof error === 'object' ? error : {}
  for (const key of ['biliCode', 'apiCode', 'status', 'code']) {
    const v = e[key]
    if (typeof v === 'number' && Number.isInteger(v)) return String(v)
  }
  return ''
}

/**
 * post 阶段白名单判定：返回 { code, why } 或 null。
 * 数字码可来自字段，也可来自文案尾巴的 "(Code: -105)"；不在表内（含表外已知码）一律返回 null → uncertain。
 */
function postStageRefusal(error, raw) {
  const e = error && typeof error === 'object' ? error : {}
  let numeric = numericCodeOf(e)
  if (!numeric) {
    const m = /\(Code:\s*(-?\d+)\)/.exec(raw || '')
    if (m) numeric = m[1]
  }
  if (!numeric) return null
  return POST_STAGE_NOT_SENT_CODES[numeric] || null
}

const RULES = [
  // 数字码只在明确知道含义时分类；文字规则只作没有数字码（或数字码未收录）时的兜底。
  // 注意：-401 在本机被实测为投币的人机验证入口，但普通接口的 -401 是「未认证」，按数字码优先。
  ['PLATFORM_VERIFY', /验证码|滑块|人机|安全验证|二次验证|gaia|captcha/i],
  ['PLATFORM_LOGIN', /未登录|请先登录|登录失效|登录已过期|登录状态|重新登录|-101\b/i],
  ['PLATFORM_RESTRICTED', /风控|账号异常|账号受限|封停|封禁|异常环境|-352\b|-412\b/i],
  ['PLATFORM_RATE_LIMITED', /过于频繁|太频繁|太快|稍后再试|限流|冷却|间隔太短|达到上限|已达上限|频繁|-799\b|-509\b|36703|34004|34005/i],
  ['TARGET_UNAVAILABLE', /不存在|已删除|不可见|找不到|评论区(?:已)?关闭|评论已关闭|稿件.*(?:消失|不见)|已失效|已关闭/i],
  ['PLATFORM_REFUSED', /敏感|违规|禁止|不允许|没有权限|权限不足|等级不足|仅粉丝|仅限|未关注|审核|拒绝|失败|不能|折叠|不合规|硬币不足|给自己/i],
]

/**
 * 把 B 站 SDK/Web 抛出的错误归一为平台失败对象。
 * @param {unknown} error
 * @param {'pre'|'send'|'post'} [stage] pre=发送前（读目标/查关系）；send=写请求中；post=写后读回执
 *   stage='post' 时请求已经发出：只有 POST_STAGE_NOT_SENT_CODES 里的明确拒单错误码才 notSent，
 *   其余（登录/CSRF -101/-111、风控 -412/-352/-401/-403、频繁 -509/-799、封停 -102、系统升级 -112、服务端、未知码、无码异常）一律 uncertain。
 * @returns {{ok:false, definitelyNotSent:boolean, uncertain?:true, code:string, category:string, message:string}}
 */
export function fromBiliError(error, stage = 'send') {
  const e = error && typeof error === 'object' ? error : {}
  const raw = e.message !== undefined && e.message !== null ? String(e.message) : String(error ?? '')

  // 0) 写后读回执阶段（post）：请求已经发出。先按「不确定」保守看：只有 POST_STAGE_NOT_SENT_CODES 白名单里的
  //    明确错误码（平台表示请求被拒、肯定没生效）才 notSent；其余一律 uncertain（不自动重试）。
  if (stage === 'post') {
    if (e.outcome === 'unknown') return uncertain(messageFor('UNKNOWN_SENT'))
    const hit = postStageRefusal(e, raw)
    if (hit) return notSent(hit.code, readableMessage(raw, hit.code))
    return uncertain(messageFor('UNKNOWN_SENT'))
  }

  // 1) SDK 评论发布：DeliveryError.outcome 明确区分 rejected（确定未发出）/ unknown（结果不明）
  if (e.outcome === 'unknown') return uncertain(messageFor('UNKNOWN_SENT'))
  if (e.outcome === 'rejected') {
    const numericRejected = typeof e.apiCode === 'number' && BILI_CODE_MAP[String(e.apiCode)]
      ? BILI_CODE_MAP[String(e.apiCode)]
      : ''
    const code = numericRejected || codeFromMessage(raw)
    return notSent(code, readableMessage(raw, code))
  }

  // 2) send 阶段：只认「已知业务拒绝码」白名单（含从文案尾巴 (Code: -xxx) 取的码）。
  //    未知数字码、服务端/冲突/语义不明的码都不在此断言未发出，留给后面 uncertain。
  const numeric = numericCodeOf(e)
  if (stage !== 'pre') {
    const hitSend = sendStageRefusal(e, raw)
    if (hitSend) return notSent(hitSend.code, readableMessage(raw, hitSend.code))
  }

  // 2.5) W1 biliRequest 抛出的 PlatformError（lib/core/errors.mjs）：带 kind，请求在 fetch 前就失败或 HTTP 非 2xx
  const kind = typeof e.kind === 'string' ? e.kind : ''
  // 传输层明说没发出（如 WBI 签名失败，发生在 fetch 之前）→ 确定没发出
  if (kind && e.sent === false && stage !== 'post') return notSent('PLATFORM_UNAVAILABLE', readableMessage(raw, 'PLATFORM_UNAVAILABLE'))
  if (kind) {
    const kindMap = {
      auth: 'PLATFORM_LOGIN', login: 'PLATFORM_LOGIN', verify: 'PLATFORM_VERIFY',
      restricted: 'PLATFORM_RESTRICTED', unsupported: 'PLATFORM_UNSUPPORTED',
    }
    if (kindMap[kind]) return notSent(kindMap[kind], readableMessage(raw, kindMap[kind]))
    if (kind === 'rate_limit') {
      // HTTP 412 是 B 站风控拦截页，HTTP 429 才是限流
      const httpStatus = Number(e.details?.httpStatus)
      const code = httpStatus === 429 ? 'PLATFORM_RATE_LIMITED' : 'PLATFORM_RESTRICTED'
      return notSent(code, readableMessage(raw, code))
    }
    if (kind === 'timeout' || kind === 'unavailable' || kind === 'unknown') {
      // 网络层异常：写请求可能已经到达平台，不能断言未发出；发送前读取则一定没写
      if (stage === 'pre') return notSent('PLATFORM_UNAVAILABLE', readableMessage(raw, 'PLATFORM_UNAVAILABLE'))
      return uncertain(kind === 'timeout'
        ? '等 B 站回执超时了，不确定有没有发出去，不会自动重试。'
        : messageFor('UNKNOWN_SENT'))
    }
  }

  const timeout = e.name === 'TimeoutError' || e.name === 'AbortError' || /timeout|timed out|abort/i.test(raw)

  // 3) 明确的发送前阶段：任何异常都确定未发出
  if (stage === 'pre') {
    if (timeout) return notSent('PLATFORM_UNAVAILABLE', '读取 B 站状态超时了，这次没有发出去。')
    const code = numeric ? codeFromMessage(raw) : 'PLATFORM_UNAVAILABLE'
    return notSent(code, readableMessage(raw, code))
  }

  // 4) 写请求阶段：非白名单数字码（含未知码）无法证明未发出 → 结果不明
  if (numeric) return uncertain(messageFor('UNKNOWN_SENT'))
  if (timeout) return uncertain('等 B 站回执超时了，不确定有没有发出去，不会自动重试。')
  return uncertain(messageFor('UNKNOWN_SENT'))
}

function codeFromMessage(raw) {
  const m = /\(Code:\s*(-?\d+)\)/.exec(raw)
  if (m && BILI_CODE_MAP[m[1]]) return BILI_CODE_MAP[m[1]]
  // SDK 发送前的自校验文案（comments.ts:57-64）
  if (/评论正文为空|正文为空/.test(raw)) return 'INVALID_INPUT'
  if (/无效的目标评论|无效的目标/.test(raw)) return 'TARGET_UNAVAILABLE'
  if (/无效的视频\s*BV\s*号/.test(raw)) return 'INVALID_INPUT'
  for (const [code, re] of RULES) if (re.test(raw)) return code
  return 'PLATFORM_REFUSED'
}

/**
 * 把 `biliRequest` 返回的 `{code, message}` 归一为平台失败对象，口径与 `fromBiliError(error, stage)` 一致：
 * - `send`（默认，写请求）：只认 `SEND_STAGE_REFUSAL_CODES` 白名单才 definitelyNotSent，其余（-500/-8888/未知码）uncertain；
 * - `post`（写后读回执）：同样的码不能排除已生效，一律 uncertain；
 * - `pre`（发送前读取）：读失败本来就什么都没写，照旧确定没发出。
 */
export function fromBiliCode(code, message, stage = 'send') {
  const raw = String(message || '')
  if (stage === 'post') return uncertain('B 站说写请求收到了，但读回执时平台返回了错误，不确定有没有生效。')
  const key = String(code)
  const hit = stage === 'pre' ? null : SEND_STAGE_REFUSAL_CODES[key]
  if (stage !== 'pre' && !hit) return uncertain(messageFor('UNKNOWN_SENT'))
  const mapped = hit ? hit.code : (BILI_CODE_MAP[key] || codeFromMessage(raw))
  return notSent(mapped, readableMessage(raw, mapped))
}

/** 供测试与上层复用的错误分类：返回 `{category, code}`。 */
export function classifyBiliError(error, stage = 'send') {
  const out = fromBiliError(error, stage)
  return { code: out.code, category: out.category }
}

/** 把失败结果映射成 PlatformError 以便直接抛给不认识三态返回的调用方。 */
export function categoryFromError(error) {
  return classifyBiliError(error, 'send').category
}
