/**
 * 抖音写适配的失败分类（归属：adapters/douyin-write，W12）。
 *
 * 执行器返回给网关的形状（见 lib/gateway/index.mjs classifyOutcome）：
 *   { ok:false, definitelyNotSent:true, code, message, kind?, ... } → 网关记 failed（可降级）
 *   { ok:false, uncertain:true, code:'UNKNOWN_SENT', message, kind? } → 网关记 unknown（不重试）
 *   { ok:true, receipt:{ id, at, url } } → 网关记 done
 *
 * 失败类别（用户约定）：
 *   captcha      验证码/滑块/短信验证 → PLATFORM_VERIFY
 *   login        未登录/登录失效       → PLATFORM_LOGIN
 *   missing-entry 找不到按钮/输入框/入口，或入口点不开 → PLATFORM_NO_UI
 *   risk         风控/限流/异常响应     → PLATFORM_RESTRICTED | PLATFORM_RATE_LIMITED
 *   timeout      超时（点击前：确定未发；点击后：不确定）
 *   unknown      已点击但缺回执/状态没变 → UNKNOWN_SENT（uncertain）
 *   rejected     平台明确拒绝且确定未发出 → PLATFORM_REFUSED
 * 另外：unsupported（投币/弹幕/实验关闭）→ PLATFORM_UNSUPPORTED；unavailable → PLATFORM_UNAVAILABLE；
 *       invalid → INVALID_INPUT（本地校验，不降级）；target → TARGET_UNAVAILABLE（不降级）。
 *
 * 注意：fallback 把 PLATFORM_TIMEOUT 归为「不确定」，所以「点之前」的超时用
 * PLATFORM_UNAVAILABLE（确定未发、会降级），只有「点之后」没等到回执才走 uncertain。
 * 所有 code 与 lib/fallback/index.mjs 的 PLATFORM_FAILURE_CODES 对齐。
 */

/** 用户约定的失败类别（顺序稳定）。 */
export const FAILURE_KINDS = Object.freeze([
  'captcha', 'login', 'missing-entry', 'risk', 'timeout', 'unknown', 'rejected',
])

export const KIND_TO_CODE = Object.freeze({
  captcha: 'PLATFORM_VERIFY',
  login: 'PLATFORM_LOGIN',
  'missing-entry': 'PLATFORM_NO_UI',
  risk: 'PLATFORM_RESTRICTED',
  timeout: 'PLATFORM_UNAVAILABLE', // 点击前的超时：确定没发出去
  unknown: 'UNKNOWN_SENT',
  rejected: 'PLATFORM_REFUSED',
  unsupported: 'PLATFORM_UNSUPPORTED',
  unavailable: 'PLATFORM_UNAVAILABLE',
  target: 'TARGET_UNAVAILABLE',
  invalid: 'INVALID_INPUT',
})

/**
 * 构造失败结果。
 * @param {string} kind
 * @param {string} message 短中文原因（会进网关 reason.message 与降级话术 {reason}）
 * @param {{ code?: string, sent?: boolean, stage?: 'pre'|'post', detail?: string }} [opts] sent=true 表示可能已经发出
 */
/**
 * 阶段归一：只有显式传 'pre'（点击/发请求之前）才算「确定未发」；不传按 'post' 保守处理。
 * 一旦已经点击或已发出请求，除非平台明确返回拒单（带业务错误码），否则一律 unknown/UNKNOWN_SENT。
 */
function stageOf(stage) {
  return stage === 'pre' ? 'pre' : 'post'
}

export function fail(kind, message, opts = {}) {
  // 缺省即 post 保守：只有显式 stage:'pre'（点击/发请求之前）才算确定未发
  const stage = stageOf(opts.stage)
  const sent = opts.sent === true || kind === 'unknown' || stage === 'post'
  const detail = typeof opts.detail === 'string' && opts.detail ? opts.detail : undefined
  if (sent) {
    // 已经点过按钮：拿不到回执只能是 unknown，网关会记 unknown 且不重试
    const out = {
      ok: false,
      uncertain: true,
      definitelyNotSent: false,
      kind: 'unknown',
      code: 'UNKNOWN_SENT',
      message,
    }
    if (detail) out.detail = detail
    return out
  }
  const code = opts.code || KIND_TO_CODE[kind] || 'PLATFORM_UNAVAILABLE'
  const out = { ok: false, definitelyNotSent: true, kind, code, message }
  if (detail) out.detail = detail
  return out
}

export function failUnsupported(message, detail) {
  return { ok: false, definitelyNotSent: true, kind: 'missing-entry', code: 'PLATFORM_UNSUPPORTED', message, ...(detail ? { detail } : {}) }
}

/**
 * 页面守卫信号（快照里的 facts.guard）按「点击之前」的口径归类；顺序：风控/限流 > 验证 > 登录。
 */
function guardHit(guard) {
  if (!guard || typeof guard !== 'object') return null
  const rate = guard.rate === true
  const risk = guard.risk === true || guard.restricted === true
  if (rate || risk) {
    if (rate && !risk) {
      return fail('risk', '抖音说我动作太快啦，让我歇一会儿', { code: 'PLATFORM_RATE_LIMITED', detail: 'rate-limit', stage: 'pre' })
    }
    return fail('risk', '抖音的风控把这次操作拦住了', {
      code: rate ? 'PLATFORM_RATE_LIMITED' : 'PLATFORM_RESTRICTED',
      detail: rate ? 'rate-limit' : 'risk',
      stage: 'pre',
    })
  }
  if (guard.captcha === true || guard.sms === true) {
    const sms = guard.sms === true && guard.captcha !== true
    return fail('captcha', sms ? '抖音要我收短信验证码，我没敢乱点' : '抖音弹出了滑块或安全验证，我没敢乱点', {
      detail: sms ? 'sms' : 'captcha',
      stage: 'pre',
    })
  }
  if (guard.login === true) return fail('login', '抖音登录失效了，得请主人重新登录一下', { stage: 'pre' })
  return null
}

/**
 * 页面守卫信号 → 失败结果；没有命中返回 null。
 * stage='pre'：点击/发请求之前看到的守卫 → 确定未发（旧口径）。
 * stage='post'（缺省，保守）：点击/发请求之后才看到的守卫 → unknown/UNKNOWN_SENT（不确定），
 *   不能再说「没发出去」（验证码出现在点击之后，动作本身可能已经生效）。
 */
export function classifyGuard(guard, stage = 'post') {
  const hit = guardHit(guard)
  if (!hit) return null
  if (stageOf(stage) === 'pre') return hit
  return fail('unknown', '已经点过了，随后页面弹出验证或风控，不确定有没有成功，没敢再试', {
    sent: true,
    detail: `post-guard:${hit.detail || hit.kind}`,
  })
}

/**
 * withPage 的 onBlocked 状态 / PlatformError.kind 按点击前口径归类。
 */
function blockedHit(state) {
  const s = String(state || '').toLowerCase()
  if (s === 'verify' || s === 'captcha') return fail('captcha', '抖音弹出了验证，我没敢乱点', { detail: s, stage: 'pre' })
  if (s === 'login' || s === 'auth') return fail('login', '抖音登录失效了，得请主人重新登录一下', { detail: s, stage: 'pre' })
  if (s === 'restricted' || s === 'risk' || s === 'rate_limit' || s === 'rate-limit') {
    return fail('risk', '抖音的风控把这次操作拦住了', {
      code: s === 'rate_limit' || s === 'rate-limit' ? 'PLATFORM_RATE_LIMITED' : 'PLATFORM_RESTRICTED',
      detail: s,
      stage: 'pre',
    })
  }
  if (s === 'unsupported') return failUnsupported('抖音这边没有这个入口')
  return null
}

/**
 * withPage 的 onBlocked 状态 → 失败结果。
 * stage='pre'：点击/发请求之前就被拦 → 确定未发（旧口径）。
 * stage='post'（缺省，保守）：操作途中才被拦 → unknown/UNKNOWN_SENT（不确定），不能再说没发出去。
 */
export function classifyBlocked(state, stage = 'post') {
  const hit = blockedHit(state)
  if (!hit) return null
  if (stageOf(stage) === 'pre') return hit
  return fail('unknown', '操作途中页面被拦了下来，不确定有没有成功，没敢再试', {
    sent: true,
    detail: `post-blocked:${hit.detail || hit.kind}`,
  })
}

/** 低层解析：响应体 → JSON 对象（失败返回 null）。 */
export function parseResponseJson(response) {
  if (!response || typeof response !== 'object') return null
  if (response.json && typeof response.json === 'object') return response.json
  const body = typeof response.bodyText === 'string' ? response.bodyText : ''
  if (!body.trim()) return null
  try {
    const v = JSON.parse(body)
    return v && typeof v === 'object' ? v : null
  } catch {
    return null
  }
}

function headerOf(response, name) {
  const h = response && typeof response === 'object' ? response.headers : null
  if (!h || typeof h !== 'object') return ''
  const want = name.toLowerCase()
  for (const k of Object.keys(h)) {
    if (k.toLowerCase() === want) return String(h[k] ?? '')
  }
  return ''
}

/** 平台 status_msg / status_code → 失败类别。确定未发出。 */
export function classifyPlatformRefusal(statusCode, statusMsg) {
  const msg = String(statusMsg ?? '').trim()
  if (/验证|滑块|短信|captcha|verify/i.test(msg)) {
    return fail('captcha', '抖音说要先过验证，这次被拦住了', { detail: `status_code:${statusCode}`, stage: 'pre' })
  }
  if (/频繁|稍后再试|操作过|访问频繁|限流|风控|限制/.test(msg)) {
    return fail('risk', '抖音说我动作太快啦，让我歇一会儿', { code: 'PLATFORM_RATE_LIMITED', detail: `status_code:${statusCode}`, stage: 'pre' })
  }
  if (/登录|未登录|login/i.test(msg)) {
    return fail('login', '抖音登录失效了，得请主人重新登录一下', { detail: `status_code:${statusCode}`, stage: 'pre' })
  }
  if (/风险|异常|环境/.test(msg)) {
    return fail('risk', '抖音的风控把这次操作拦住了', { code: 'PLATFORM_RESTRICTED', detail: `status_code:${statusCode}`, stage: 'pre' })
  }
  const short = msg.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 60)
  return fail('rejected', short ? `抖音没有接受这次操作（${short}）` : '抖音没有接受这次操作', { detail: `status_code:${statusCode}`, stage: 'pre' })
}

/**
 * 平台响应 → null（status_code===0，成功路径，交由调用方核对回执）或失败结果。
 * 覆盖调研 §7.2 的信号：验证响应头、bdturing 风控头、HTTP 错误、非 JSON/空文本、status_code 8/2190008、status_msg 文本。
 * stage='post'（缺省，保守）：请求已经发出。只有平台明确拒单的信号（验证/风控响应头、401/403/429、其他 4xx、
 *   非 0 业务 status_code 含频繁/内容违规/未登录）才 definitelyNotSent:true；
 *   5xx、没响应、空体、非 JSON、缺 status_code 一律 unknown/UNKNOWN_SENT（不确定，绝不说没发出去）。
 * stage='pre'：没有发请求的只读场景（如 readMentions），保留旧的「确定未发」分类。
 */
export function classifyResponse(response, stage = 'post') {
  const post = stageOf(stage) === 'post'
  if (!response || typeof response !== 'object') {
    if (post) return fail('unknown', '页面没有拿到平台的回执，不确定有没有发出去，没敢再试', { sent: true, detail: 'no-response' })
    return fail('risk', '平台没有回正常内容，可能被风控拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'no-response', stage: 'pre' })
  }
  if (headerOf(response, 'x-tt-verify-passport-decision')) {
    return fail('captcha', '抖音要做本人验证，这次被拦住了', { detail: 'passport-decision', stage: 'pre' })
  }
  if (headerOf(response, 'x-vc-bdturing-parameters')) {
    return fail('risk', '抖音的风控把这次操作拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'bdturing', stage: 'pre' })
  }
  const status = Number(response.status)
  if (Number.isFinite(status)) {
    if (status === 401 || status === 403) {
      if (status === 401) return fail('login', '抖音登录失效了，得请主人重新登录一下', { detail: 'http-401', stage: 'pre' })
      return fail('risk', '抖音的风控把这次操作拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'http-403', stage: 'pre' })
    }
    if (status === 429) return fail('risk', '抖音说我动作太快啦，让我歇一会儿', { code: 'PLATFORM_RATE_LIMITED', detail: 'http-429', stage: 'pre' })
    if (status >= 500) {
      // 5xx 是服务端异常：平台没有给出「拒单」回执，请求可能已经生效
      if (post) return fail('unknown', '平台回了服务端错误，不确定有没有发出去，没敢再试', { sent: true, detail: `http-${status}` })
      return fail('unavailable', '抖音那边暂时不可用，没有发出去', { detail: `http-${status}`, stage: 'pre' })
    }
    if (status >= 400) return fail('rejected', '抖音没有接受这次请求', { detail: `http-${status}`, stage: 'pre' })
  }
  const json = parseResponseJson(response)
  if (!json) {
    const body = typeof response.bodyText === 'string' ? response.bodyText.trim() : ''
    if (post) {
      return fail('unknown', body ? '平台回的内容看不懂，不确定有没有发出去，没敢再试' : '平台没有回内容，不确定有没有发出去，没敢再试', {
        sent: true,
        detail: body ? 'non-json' : 'empty-body',
      })
    }
    if (!body) return fail('risk', '平台没有回正常内容，可能被风控拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'empty-body', stage: 'pre' })
    return fail('risk', '平台回的内容看不懂，可能被风控拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'non-json', stage: 'pre' })
  }
  const raw = json.status_code ?? json.statusCode
  const code = Number(raw)
  if (raw === undefined || raw === null || !Number.isFinite(code)) {
    if (post) return fail('unknown', '平台回的内容里没有状态码，不确定有没有发出去，没敢再试', { sent: true, detail: 'no-status-code' })
    return fail('risk', '平台回的内容看不懂，可能被风控拦住了', { code: 'PLATFORM_RESTRICTED', detail: 'no-status-code', stage: 'pre' })
  }
  if (code === 8 || code === 2190008) {
    return fail('login', '抖音登录失效了，得请主人重新登录一下', { detail: `status_code:${code}`, stage: 'pre' })
  }
  if (code === 0) return null
  return classifyPlatformRefusal(code, json.status_msg ?? json.statusMsg ?? json.message ?? json.msg ?? '')
}

const THROWN_KINDS = { verify: 'captcha', captcha: 'captcha', login: 'login', auth: 'login', restricted: 'risk', rate_limit: 'risk', unsupported: 'unsupported', unavailable: 'unavailable', timeout: 'timeout', unknown: 'unknown' }

function shortError(error) {
  const m = error && typeof error.message === 'string' ? error.message : ''
  return m.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, 120)
}

/**
 * withPage / 页面调用抛错 → 失败结果。
 * 已点击过（state.clicked===true）、显式 stage='post'、或没传 stage（缺省按 post 保守）：
 *   一律 unknown/UNKNOWN_SENT（点下去之后出的任何岔子都不敢当没发）。
 * 只有显式 stage='pre' 且没点过（clicked!==true）才按 blocked/kind/message 归为确定未发。
 * @param {unknown} error
 * @param {{ blocked?: string|null, clicked?: boolean, stage?: string }} [state]
 * @param {'pre'|'post'} [stage] 缺省 'post'
 */
export function classifyThrown(error, state = {}, stage = 'post') {
  if (state.clicked === true || stageOf(stage) === 'post') {
    const detail = typeof state.blocked === 'string' && state.blocked ? `post-thrown:${state.blocked}` : 'post-thrown'
    return fail('unknown', '点下去之后页面出了岔子，不确定有没有成功，没敢再点第二次', { sent: true, detail })
  }
  const blocked = classifyBlocked(state.blocked, 'pre')
  if (blocked) return blocked
  const errKind = error && typeof error === 'object' ? String(error.kind || '') : ''
  const code = error && typeof error === 'object' && typeof error.code === 'string' ? error.code : ''
  let kind = THROWN_KINDS[errKind] || ''
  if (!kind) {
    if (error && error.name === 'AbortError') kind = 'timeout'
    else if (code === 'PLATFORM_VERIFY') kind = 'captcha'
    else if (code === 'PLATFORM_LOGIN') kind = 'login'
    else if (code === 'PLATFORM_RESTRICTED' || code === 'PLATFORM_RATE_LIMITED') kind = 'risk'
    else if (code === 'PLATFORM_TIMEOUT' || code === 'TIMEOUT') kind = 'timeout'
    else if (code === 'PLATFORM_UNSUPPORTED') kind = 'unsupported'
    else if (code === 'UNKNOWN_SENT') kind = 'unknown'
  }
  const msg = shortError(error)
  if (!kind) {
    if (/验证|captcha|verify/i.test(msg)) kind = 'captcha'
    else if (/登录|login|auth/i.test(msg)) kind = 'login'
    else if (/频繁|风控|限制|rate.?limit|restricted/i.test(msg)) kind = 'risk'
    else if (/超时|timeout|timed out|abort/i.test(msg)) kind = 'timeout'
    else kind = 'unavailable'
  }
  switch (kind) {
    case 'captcha':
      return fail('captcha', '抖音弹出了验证，我没敢乱点', { detail: errKind || code || 'thrown', stage: 'pre' })
    case 'login':
      return fail('login', '抖音登录失效了，得请主人重新登录一下', { detail: errKind || code || 'thrown', stage: 'pre' })
    case 'risk':
      return fail('risk', '抖音的风控把这次操作拦住了', {
        code: code === 'PLATFORM_RATE_LIMITED' || errKind === 'rate_limit' ? 'PLATFORM_RATE_LIMITED' : 'PLATFORM_RESTRICTED',
        detail: errKind || code || 'thrown',
        stage: 'pre',
      })
    case 'unsupported':
      return failUnsupported('抖音这边没有这个入口', 'unsupported')
    case 'timeout':
      // 点击之前超时：确定没有发出去。用 PLATFORM_UNAVAILABLE，避免 fallback 误说成「不确定有没有发出去」。
      return fail('timeout', '等页面响应等太久了，这次没有发出去', { code: 'PLATFORM_UNAVAILABLE', detail: 'thrown-timeout', stage: 'pre' })
    case 'unknown':
      return fail('unknown', '页面状态突然变了，不确定有没有操作成功，没敢再试', { detail: 'unknown-before-click' })
    default:
      return fail('unavailable', '抖音那边暂时没响应，这次没有发出去', { detail: errKind || code || 'unavailable', stage: 'pre' })
  }
}
