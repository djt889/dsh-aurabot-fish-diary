/**
 * 全项目唯一的输出脱敏实现（notify / fallback / audit / panel / memory / journal / transcipt 共用，掩码统一为 ***）。
 * 覆盖 cookie（含 JSON 引号键、全角冒号、跨行续行、RFC 引号值与整段多值）、Authorization 等头里带引号的
 * 凭据、前导普通键之后的敏感键值对（note: sid: …）、SESSDATA / bili_jct / csrf / msToken / ttwid /
 * access_key / sessionid / token / sid / DedeUserID 等键值、URL 编码的 SESSDATA%3D…、URL 参数 sign / w_rid、Bearer 凭据、
 * sk- 密钥、JWT、敏感键名上下文里的长 hex / base64 / 裸长随机串、URL 里的 userinfo、邮箱与大陆手机号、
 * QQ/扣扣上下文里的 5-11 位 QQ 号、Windows 盘符/UNC/POSIX 绝对路径，以及参数传入的已知 owner/selfId。
 * 不误伤普通中文、B 站 BV 号（BV1xx411c7mD）、av 号、普通链接（含 vd_source=32hex）、
 * 时间戳、价格，以及 design / keyword / signal / tokenizer / secretary / sessions 等普通词。
 */

export const REDACT_MASK = '***'

const MASK = REDACT_MASK

/**
 * A 层兜底：已知凭据精确值（账号读取点登记）。redactCore 在全部正则规则之后按长度降序精确替换，
 * 不依赖格式识别；值长度 < 8 不收，避免短值误伤正文。
 */
const SECRET_VALUES = new Set()

export function registerSecretValue(value) {
  if (typeof value !== 'string') return false
  if (value.length < 8) return false
  SECRET_VALUES.add(value)
  return true
}

export function clearSecretValues() {
  SECRET_VALUES.clear()
}

/** 按值→编码变体（URL 编码、JSON 转义）→长度降序逐一 split/join 替换；不用正则，避免回溯。 */
function maskKnownSecrets(s) {
  if (SECRET_VALUES.size === 0) return s
  const variants = []
  for (const value of SECRET_VALUES) {
    variants.push(value)
    try {
      const encoded = encodeURIComponent(value)
      if (encoded && encoded !== value) variants.push(encoded)
    } catch { /* encodeURIComponent 不支持的字符：保留原样 */ }
    const jsoned = JSON.stringify(value)
    if (typeof jsoned === 'string' && jsoned.length >= 2) {
      const inner = jsoned.slice(1, -1)
      if (inner !== value) variants.push(inner)
    }
  }
  variants.sort((a, b) => b.length - a.length)
  const seen = new Set()
  for (const variant of variants) {
    if (variant.length < 8 || seen.has(variant)) continue
    seen.add(variant)
    if (s.indexOf(variant) >= 0) s = s.split(variant).join(MASK)
  }
  return s
}

/**
 * 唯一一张敏感键名表（词级、大小写不敏感；isSensitiveKey 与下面所有文本规则共用，不再另写子串表）。
 * - strong：凭据本体。JSON 引号键、未加引号的 key:"…"、key=value、URL 参数一律掩。
 * - soft：泛用英文词，只在带引号的 JSON 键、URL 查询参数或 ≥24 位长值上下文里掩，避免 sign=ok 这类表单文字误伤。
 * 复合词只有「凭据类前缀 + key」才算敏感键（apiKey / access_key / secret_key…）。
 */
const SENSITIVE_TABLE = Object.freeze({
  strong: [
    'sessdata', 'bili_jct', 'jct', 'dedeuserid', 'sessionid', 'session', 'csrf', 'csfr',
    'token', 'ttwid', 'secret', 'pass', 'passwd', 'password', 'pwd', 'credential', 'passcode',
    'sid', 'apikey', 'accesskey', 'accesstoken', 'refreshtoken', 'idtoken', 'mstoken',
    'buvid', 'buvid3', 'buvid4',
    'jwt', 'otp', 'vcode', 'secretkey', 'secret_key',
    '密钥', '秘钥', '密码', '口令', '凭据', '凭证', '令牌', '验证码', '授权码', '校验码', '安全码', '动态码',
  ],
  soft: ['cookie', 'sess', 'auth', 'authorization', 'authorisation', 'ticket', 'sign', 'signature', 'phone', 'mobile', 'email', '私信'],
})
const SENSITIVE_WORDS = new Set([...SENSITIVE_TABLE.strong, ...SENSITIVE_TABLE.soft])
const STRONG_WORDS = new Set(SENSITIVE_TABLE.strong)
/** 复合词只有「凭据类前缀 + key」才算敏感键（apiKey / api_key / access_key / secret_key…）。 */
const KEY_PREFIXES = new Set(['api', 'access', 'secret', 'sign', 'auth', 'private', 'session', 'refresh', 'id', 'client', 'cookie', 'token', 'ms', 'key'])
const STRONG_KEY_PREFIXES = new Set(['api', 'access', 'secret', 'session', 'refresh', 'id', 'token', 'ms', 'key'])

function keyTokens(key) {
  const raw = String(key ?? '').trim()
  if (!raw) return []
  const out = []
  for (const part of raw.split(/[_\-\s.\uFF0E\u3000]+/)) {
    if (!part) continue
    const pieces = part
      .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
      .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2')
      .split(' ')
    for (const piece of pieces) if (piece) out.push(piece.toLowerCase())
  }
  return out
}

/** 键名归一：token[] / token%5B%5D / token[0] 按 token 判定（输出仍保留原键名）。 */
function keyName(key) {
  return String(key ?? '')
    .trim()
    .replace(/^[*`]+|[*`]+$/g, '')
    .replace(/%5b/gi, '[')
    .replace(/%5d/gi, ']')
    .replace(/\[[0-9]*\]/g, '')
}

/** 敏感级别：'strong' | 'soft' | ''。文本层与 isSensitiveKey 共用这一份判定。 */
function keyStrength(key) {
  // 先按原始分隔符切块、整块小写比较：X-CsRF-TOken / BiLi_jCt / SeSsDaTa 这类随机大小写变体不拆驼峰也能认出。
  let chunkSoft = false
  for (const chunk of keyName(key).toLowerCase().split(/[^a-z0-9]+/)) {
    if (!chunk) continue
    if (STRONG_WORDS.has(chunk)) return 'strong'
    if (SENSITIVE_WORDS.has(chunk)) chunkSoft = true
  }
  const words = keyTokens(keyName(key))
  if (!words.length) return ''
  // DedeUserID / DedeUserID__ckMd5 这类带分隔符的变体按去分隔符后的整体判定。
  const compact = words.join('')
  if (compact.includes('dedeuserid')) return 'strong'
  // 大小写混合（SeSsDaTa）拆词后拼回整体仍与强键名相同才判强；sessions / max_tokens 不会命中。
  if (STRONG_WORDS.has(compact)) return 'strong'
  // 带分隔符的键随机大小写（BiLi_jCt / CoOkIe）：统一小写、分隔符归一后与表整体相等才判敏感。
  const flat = keyName(key).toLowerCase().replace(/[\s.\uFF0E\u3000-]+/g, '_')
  if (STRONG_WORDS.has(flat)) return 'strong'
  if (SENSITIVE_WORDS.has(flat)) return 'soft'
  let soft = false
  for (const word of words) {
    if (STRONG_WORDS.has(word)) return 'strong'
    if (SENSITIVE_WORDS.has(word)) soft = true
  }
  if (words.length === 1 && words[0] === 'key') return 'soft'
  // N-5 N31：自定义头 X-Auth / My-Auth（带前缀的横线键）按凭据头强掩；裸 auth 仍是软键。
  if (words.length > 1 && words.includes('auth')) return 'strong'
  for (let i = 1; i < words.length; i++) {
    if (words[i] === 'key' && KEY_PREFIXES.has(words[i - 1])) {
      if (STRONG_KEY_PREFIXES.has(words[i - 1])) return 'strong'
      soft = true
    }
  }
  return soft || chunkSoft ? 'soft' : ''
}

/** audit 等对象键掩码复用同一份敏感键名表。 */
export function isSensitiveKey(key) {
  return keyStrength(key) !== ''
}

// fix10：键名字符放宽到中文同义键（{"密码":"…"} / 口令: [..]），键名仍统一交 isSensitiveKey 判定。
// fix11 N1：键名允许被 Markdown 星号/反引号包裹（`token`=… / **token**=…），由 keyName 剥壳后再判强弱。
const KEY_NAME_SRC = String.raw`[A-Za-z0-9_%\[\]\-\u4e00-\u9fff*` + '`' + String.raw`]{1,80}`
// 引号键 + 引号值："sessdata":"…" / 'token':'…'（键名交给 isSensitiveKey 判定）。
const JSON_DQ = new RegExp(String.raw`("(${KEY_NAME_SRC})"\s*:\s*)"((?:[^"\\]|\\.)*)"`, 'gi')
const JSON_SQ = new RegExp(String.raw`('(${KEY_NAME_SRC})'\s*:\s*)'((?:[^'\\]|\\.)*)'`, 'gi')
// 引号键 + 裸值："sid": 123 / "note": abc（引号键统一用 isSensitiveKey）。
const JSON_BARE = new RegExp(String.raw`("(${KEY_NAME_SRC})"\s*:\s*)(?![ "'\[])[^,}\]]+`, 'gi')
// 引号键 + 数组值：逐项配平（支持嵌套数组），键名交给 isSensitiveKey。
const JSON_ARR_START = new RegExp(String.raw`(("(${KEY_NAME_SRC})"|'(${KEY_NAME_SRC})')\s*:\s*)(?=\[)`, 'gi')
// V8-2 分隔符：冒号/等号（含全角、连写 :: / ：: / ::: ）与制表符 \t；普通空格不算（保住「sid 1080」）。
const SEP_SRC = String.raw`(?:[ \t]*(?:[:=：＝]{1,3})[ \t]*|[ \t]*\t[ \t]*)`
// V8-2 引号值：ASCII 单双引号与中文引号。
// fix10 性能：中文引号值限 300 字（未闭合引号重复出现时不再从每个位置扫到串尾）；ASCII 引号值保持不限。
const QV_SRC = String.raw`"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|“[^”\r\n]{1,300}”|‘[^’\r\n]{1,300}’`

function maskArrayBody(inner) {
  let body = inner
    .replace(/"(?:[^"\\]|\\.)*"/g, `"${MASK}"`)
    .replace(/'(?:[^'\\]|\\.)*'/g, `'${MASK}'`)
    .replace(/[^,\s\[\]"']+/g, MASK)
  // fix11 N2：数组里引号不配对时（如 `["a“ , “b]`）残留单数引号会让二次扫描的引号感知配平失败；
  // 单数时去掉该引号（成对引号保留原样，满足 ["***", "***"] 精确断言）。
  for (const q of ['"', "'"]) {
    if ((body.split(q).length - 1) % 2 === 1) body = body.split(q).join('')
  }
  return body
}

function maskQuoted(val) {
  if (!val) return MASK
  const close = { '"': '"', "'": "'", '“': '”', '‘': '’' }[val[0]]
  return close ? `${val[0]}${MASK}${close}` : MASK
}

/** 引号键 + 数组值：配平括号后整段元素重写（支持嵌套数组；中文键走同一条路径）。 */
function maskJsonArrays(s) {
  if (s.indexOf('[') < 0) return s
  let out = ''
  let last = 0
  JSON_ARR_START.lastIndex = 0
  let m
  while ((m = JSON_ARR_START.exec(s)) !== null) {
    const key = m[3] ?? m[4] ?? ''
    if (!isSensitiveKey(key)) continue
    const open = JSON_ARR_START.lastIndex
    const close = matchBracket(s, open)
    if (close < 0) {
      // fix11 N2：超 4096 上限或未闭合时不放行，剩余到行尾按数组值整体掩。
      const end = lineEndOf(s, open)
      out += s.slice(last, open) + '[' + MASK
      last = end
      JSON_ARR_START.lastIndex = last
      continue
    }
    out += s.slice(last, open) + '[' + maskArrayBody(s.slice(open + 1, close)) + ']'
    last = close + 1
    JSON_ARR_START.lastIndex = last
  }
  return last === 0 ? s : out + s.slice(last)
}

/** 未加引号的键 + 流式数组：配平括号后整段元素重写（中文键、嵌套数组同样处理）。 */
function maskFlowArrays(s) {
  if (s.indexOf('[') < 0) return s
  let out = ''
  let last = 0
  FLOW_ARR_START.lastIndex = 0
  let m
  while ((m = FLOW_ARR_START.exec(s)) !== null) {
    if (!isSensitiveKey(m[2])) continue
    const open = FLOW_ARR_START.lastIndex
    const close = matchBracket(s, open)
    if (close < 0) {
      const end = lineEndOf(s, open)
      out += s.slice(last, open) + '[' + MASK
      last = end
      FLOW_ARR_START.lastIndex = last
      continue
    }
    out += s.slice(last, open) + '[' + maskArrayBody(s.slice(open + 1, close)) + ']'
    last = close + 1
    FLOW_ARR_START.lastIndex = last
  }
  return last === 0 ? s : out + s.slice(last)
}

// 未加引号的键 + 引号值：{token:"…"} / sid:'…'（不限值长，键名交给 isSensitiveKey）。
const KEY_DQ = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(${KEY_NAME_SRC})(${SEP_SRC})"(?:[^"\\]|\\.)*"`, 'gi')
const KEY_SQ = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(${KEY_NAME_SRC})(${SEP_SRC})'(?:[^'\\]|\\.)*'`, 'gi')
const KEY_CQ = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(${KEY_NAME_SRC})(${SEP_SRC})(“[^”\r\n]{1,300}”|‘[^’\r\n]{1,300}’)`, 'gi')
// V8-2：流式数组（token: [a, b] 所有元素都掩）、引号键+引号值、紧邻引号裸值（token“S”/token"S"）、空格+引号值（token "S"）。
const FLOW_ARR_START = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(${KEY_NAME_SRC})(${SEP_SRC})(?=\[)`, 'gi')
const KEY_WRAP_QV = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(["'“‘])(${KEY_NAME_SRC})(["'”’])(${SEP_SRC})(${QV_SRC})`, 'gi')
const KEY_ADJ_QV = new RegExp(String.raw`(^|[^A-Za-z0-9_"'“‘_-])(${KEY_NAME_SRC})(${QV_SRC})`, 'gi')
const KEY_SPACE_QV = new RegExp(String.raw`(^|[^A-Za-z0-9_-])(${KEY_NAME_SRC})([ \t]+)(${QV_SRC})`, 'gi')
// "token" "S"：引号键 + 裸空格 + 引号值（KEY_WRAP_QV 的分隔符不含普通空格）。
const KEY_WRAP_SPACE_QV = new RegExp(String.raw`(^|[^A-Za-z0-9_])(["'“‘])(${KEY_NAME_SRC})(["'”’])([ \t]+)(${QV_SRC})`, 'gi')

// 括号配平（数组/元素嵌套）：按引号状态扫描（引号内括号不计深度），最多扫 4096 字，未闭合返回 -1。
function matchBracket(s, open) {
  let depth = 0
  let quote = ''
  const limit = Math.min(s.length, open + 4097)
  for (let i = open; i < limit; i += 1) {
    const ch = s[i]
    if (quote) {
      if ((quote === '"' || quote === "'") && ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '"' || ch === "'") { quote = ch; continue }
    if (ch === '“') { quote = '”'; continue }
    if (ch === '‘') { quote = '’'; continue }
    if (ch === '[') depth += 1
    else if (ch === ']') {
      depth -= 1
      if (depth === 0) return i
    }
  }
  return -1
}

function lineEndOf(s, from) {
  const nl = s.indexOf('\n', from)
  return nl < 0 ? s.length : nl
}

// fix11 N3/N4：标签名/闭合标签匹配不再用整串 toLowerCase() 的索引（`İ` 等小写化会涨长度），
// 只在候选 `<` 处按 ASCII 忽略大小写逐字符比较原串。
function asciiLowerCh(ch) {
  return ch >= 'A' && ch <= 'Z' ? ch.toLowerCase() : ch
}

function asciiStartsAt(s, i, lowerPrefix) {
  if (i < 0 || i + lowerPrefix.length > s.length) return false
  for (let k = 0; k < lowerPrefix.length; k += 1) {
    if (asciiLowerCh(s[i + k]) !== asciiLowerCh(lowerPrefix[k])) return false
  }
  return true
}

function findNextAscii(s, from, lowerPrefix) {
  let pos = from
  while (pos < s.length) {
    const at = s.indexOf('<', pos)
    if (at < 0) return -1
    if (asciiStartsAt(s, at, lowerPrefix)) return at
    pos = at + 1
  }
  return -1
}

/** 从一个已判断敏感的开标签正文起点找配平的闭合标签；同名嵌套计深度，未闭合返回 -1。 */
function findTagClose(s, from, tag) {
  const openP = '<' + tag
  const closeP = '</' + tag
  let depth = 1
  let pos = from
  while (pos < s.length) {
    const at = s.indexOf('<', pos)
    if (at < 0) return -1
    if (asciiStartsAt(s, at, closeP)) {
      const next = s[at + closeP.length] || '>'
      if (/[\s>]/.test(next)) {
        depth -= 1
        if (depth === 0) return at
      }
      pos = at + closeP.length
      continue
    }
    if (asciiStartsAt(s, at, openP)) {
      const next = s[at + openP.length] || '>'
      if (/[\s>/]/.test(next)) {
        const gt = s.indexOf('>', at + openP.length)
        if (gt < 0) { pos = at + openP.length; continue }
        if (s[gt - 1] !== '/') depth += 1
        pos = gt + 1
        continue
      }
    }
    pos = at + 1
  }
  return -1
}

// V8-2：HTML input name/id + value 属性与 textarea 按键名掩。
const HTML_NAME_ATTR = /\b(?:name|id)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi
function htmlHasSecretName(tag) {
  HTML_NAME_ATTR.lastIndex = 0
  let m
  while ((m = HTML_NAME_ATTR.exec(tag)) !== null) {
    if (isSensitiveKey(m[1] ?? m[2] ?? m[3] ?? '')) return true
  }
  return false
}
function maskHtmlInputs(s) {
  return s.replace(/<input\b[^>]*>/gi, (tag) => {
    if (!htmlHasSecretName(tag)) return tag
    return tag.replace(/(\bvalue\s*=\s*)("[^"]*"|'[^']*'|[^\s>]+)/i, (whole, lead, val) => {
      const q = val[0]
      return q === '"' ? `${lead}"${MASK}"` : q === "'" ? `${lead}'${MASK}'` : `${lead}${MASK}`
    })
  })
}
function maskHtmlTextareas(s) {
  // fix11 N3/N4：不用整串 toLowerCase() 的索引（`İ` 会涨长度导致错位）；按原串 ASCII 忽略大小写扫描，
  // 同名嵌套配平，未闭合（且无匹配闭合）时保守掩到行尾。
  if (findNextAscii(s, 0, '<textarea') < 0) return s
  let out = ''
  let last = 0
  let noClose = false
  let i = findNextAscii(s, 0, '<textarea')
  while (i !== -1) {
    const openEnd = s.indexOf('>', i)
    if (openEnd < 0) break
    if (!htmlHasSecretName(s.slice(i, openEnd + 1))) {
      i = findNextAscii(s, openEnd + 1, '<textarea')
      continue
    }
    const closeAt = noClose ? -1 : findTagClose(s, openEnd + 1, 'textarea')
    if (closeAt < 0) {
      noClose = true
      const end = lineEndOf(s, openEnd + 1)
      out += s.slice(last, openEnd + 1) + MASK
      last = end
      i = end >= s.length ? -1 : findNextAscii(s, end, '<textarea')
      continue
    }
    out += s.slice(last, openEnd + 1) + MASK
    last = closeAt
    i = findNextAscii(s, closeAt + 1, '<textarea')
  }
  return last === 0 ? s : out + s.slice(last)
}

/**
 * fix11：XML/HTML 元素 <token>…</token>（键名过 isSensitiveKey）。标签名放宽到中文/长名（上限 256，
 * 超长敏感名保守掩到行尾），同名嵌套配平；未闭合或已判无闭合时保守掩到行尾。
 */
function maskXmlElements(s) {
  if (s.indexOf('<') < 0) return s
  let out = ''
  let last = 0
  const noClose = new Set()
  let i = s.indexOf('<')
  while (i !== -1) {
    let j = i + 1
    if (j < s.length && (s[j] === '/' || s[j] === '*' || s[j] === '`')) {
      i = s.indexOf('<', j + 1)
      continue
    }
    while (j < s.length && j - i - 1 < 256 && /[A-Za-z0-9_%\[\]\-\u4e00-\u9fff:.]/.test(s[j])) j += 1
    const name = s.slice(i + 1, j)
    const overLong = j - i - 1 >= 256 && j < s.length && /[A-Za-z0-9_%\[\]\-\u4e00-\u9fff:.]/.test(s[j])
    if (!name || !isSensitiveKey(name)) {
      i = s.indexOf('<', j + 1)
      continue
    }
    const openEnd = s.indexOf('>', j)
    if (openEnd < 0) break
    if (s[openEnd - 1] === '/') {
      i = s.indexOf('<', openEnd + 1)
      continue
    }
    const tag = name.toLowerCase()
    const closeAt = overLong || noClose.has(tag) ? -1 : findTagClose(s, openEnd + 1, tag)
    if (closeAt < 0) {
      if (!overLong) noClose.add(tag)
      const end = lineEndOf(s, openEnd + 1)
      out += s.slice(last, openEnd + 1) + MASK
      last = end
      i = end >= s.length ? -1 : s.indexOf('<', end)
      continue
    }
    out += s.slice(last, openEnd + 1) + MASK
    last = closeAt
    const closeEnd = s.indexOf('>', closeAt + 2 + tag.length)
    i = closeEnd < 0 ? -1 : s.indexOf('<', closeEnd + 1)
  }
  return last === 0 ? s : out + s.slice(last)
}

/**
 * fix10：curl 命令行参数（-H "Cookie: …" / -b "…" / --cookie "…" / --token …）。
 * -H 只掩敏感头名的值；-b/--cookie/--token 的值整段掩。
 */
function maskCurlArgs(s) {
  if (!/\bcurl\b/.test(s)) return s
  s = s.replace(/(\B(?:-H|--header)[ \t]+)(["'])([^"'\r\n]{1,200})\2/gi, (whole, lead, q, val) => {
    const at = val.indexOf(':')
    if (at <= 0 || !isSensitiveKey(val.slice(0, at))) return whole
    return `${lead}${q}${val.slice(0, at)}: ${MASK}${q}`
  })
  const maskArg = (whole, lead, dq, sq, bare) => {
    if (dq !== undefined) return `${lead}"${MASK}"`
    if (sq !== undefined) return `${lead}'${MASK}'`
    return `${lead}${MASK}`
  }
  s = s.replace(/(\B(?:-b|--cookie)(?:[ \t]+|[ \t]*=[ \t]*))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s;&|]+))/gi, maskArg)
  s = s.replace(/(\B--token(?:[ \t]+|[ \t]*=[ \t]*))(?:"([^"\r\n]*)"|'([^'\r\n]*)'|([^\s;&|]+))/gi, (whole, lead, dq, sq, bare) => (
    dq !== undefined ? `${lead}"${MASK}"` : sq !== undefined ? `${lead}'${MASK}'` : `${lead}${MASK}`
  ))
  return s
}

// V8-2：中文同义敏感键（已在强表）+ 是/为/冒号等号/制表符/空格后的值（中文正文如「密码写 …」不收）。
// fix10：覆盖「密钥为：」「密码是：」组合与 ::: 多冒号。
// fix11 N1/N7：补 凭证/校验码/安全码/动态码；允许 Markdown 星号/反引号包裹键名（`密码`：… / **密码**：…）。
const CN_KEY_PAIR = /([*`]{0,2})(密钥|秘钥|密码|口令|凭据|凭证|令牌|验证码|授权码|校验码|安全码|动态码)([*`]{0,2})([ \t]*(?:(?:是|为)[ \t]*)?[:=：＝]{1,3}[ \t]*|[ \t]*(?:是|为)[ \t]*|[ \t]*\t[ \t]*|[ \t]+)/g
const QV_CLOSERS = { '"': '"', "'": "'", '“': '”', '‘': '’' }
function maskChineseKeyPairs(s) {
  let out = ''
  let last = 0
  // fix10 性能：闭合引号位置只前进不回头（每个引号字符总扫描量 O(n)），未闭合时退回裸值规则，
  // 不再让每条「密码：“」都扫到串尾（原来未闭合重复模式 O(n²)，64KB 要 1.6s）。
  const cursors = new Map()
  CN_KEY_PAIR.lastIndex = 0
  let m
  while ((m = CN_KEY_PAIR.exec(s)) !== null) {
    const start = m.index
    const at = CN_KEY_PAIR.lastIndex
    let valEnd = -1
    const close = QV_CLOSERS[s[at]]
    if (close) {
      if (!cursors.has(close)) cursors.set(close, s.indexOf(close))
      let q = cursors.get(close)
      while (q !== -1 && q <= at) {
        q = s.indexOf(close, q + 1)
        cursors.set(close, q)
      }
      if (q !== -1 && q - at <= 4096) valEnd = q + 1
    }
    if (valEnd < 0) {
      BARE_VALUE.lastIndex = at + (close ? 1 : 0)
      const vm = BARE_VALUE.exec(s)
      if (vm && vm[0]) valEnd = BARE_VALUE.lastIndex
    }
    if (valEnd < 0) continue
    const value = s.slice(at, valEnd)
    // 已掩成 *** 的保持原样（幂等）；小于 3 个星号（如未闭合的 `**`）仍按值掩。
    if (!value || isMaskedBare(value)) continue
    // fix11 L20：「密码是 8 位数字」这类量词描述句不误掩。
    if (/^\d+$/.test(value) && /^[ \t]*(?:位|个字符)/.test(s.slice(valEnd))) continue
    out += s.slice(last, start) + m[1] + m[2] + m[3] + m[4] + MASK
    last = valEnd
    CN_KEY_PAIR.lastIndex = valEnd
  }
  return last === 0 ? s : out + s.slice(last)
}

// 等号式（cookie=… / authorization=…）只吃到分号分段为止，遇到空格就停，避免把同一行的后续键值对整段吞掉。
const HEADER_SET_ATOM = String.raw`[A-Za-z0-9._~+/=%:,\-` + '`' + String.raw`]|"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|“(?:[^”\\\r\n]|\\.)*”|‘(?:[^’\\\r\n]|\\.)*’`
const HEADER_SET_TOKEN = String.raw`(?:${HEADER_SET_ATOM})+`
const HEADER_SET_VALUE = String.raw`${HEADER_SET_TOKEN}(?:[ \t]*;[ \t]*${HEADER_SET_TOKEN})*`

// fix11 N5：Cookie/Set-Cookie/Authorization 头值不再靠字符白名单切 token —— 值到行尾（或明显正文标点）整段掩，
// 仅缩进续行并入头部；引号开头的值按引号闭合止步（保留引号后的同行后文），`[` 值走引号感知配平，未闭合掩到行尾。
const AUTH_HEADER_NAME = /\b((?:set-)?cookie|(?:proxy-)?authori[sz]ation)[ \t]*[:：][ \t]*/gi
const HEADER_STOP = /[，。；！？、（）【】《》“”‘’\u3000]/
function isHeaderValueChar(ch) {
  return ch !== ' ' && ch !== '\t' && ch !== '\r' && ch !== '\n' && !HEADER_STOP.test(ch)
}
function headerValueEnd(s, start) {
  let i = start
  if (i >= s.length || s[i] === '\n' || s[i] === '\r') return i
  const q = s[i]
  let end = -1
  if (q === '"' || q === "'" || q === '“' || q === '‘') {
    const closer = q === '"' ? '"' : q === "'" ? "'" : q === '“' ? '”' : '’'
    let j = i + 1
    while (j < s.length && s[j] !== closer && s[j] !== '\n' && s[j] !== '\r') {
      if ((q === '"' || q === "'") && s[j] === '\\') j += 1
      j += 1
    }
    if (j < s.length && s[j] === closer) end = j + 1
    else return lineEndOf(s, i)
  } else if (q === '[') {
    const close = matchBracket(s, i)
    if (close >= 0) end = close + 1
    else return lineEndOf(s, i)
  } else {
    let j = i
    while (j < s.length) {
      const ch = s[j]
      if (ch === '\r' || ch === '\n') break
      if (ch === ' ' || ch === '\t') {
        let k = j
        while (k < s.length && (s[k] === ' ' || s[k] === '\t')) k += 1
        // 空白后只接 ASCII 可打印头值字符（`Cookie: a b=c; d`）；空白后中文人话（`… 手机 …`）到此为止。
        if (k < s.length && /[!-~]/.test(s[k])) { j = k; continue }
        break
      }
      if (ch === '"' || ch === "'" || ch === '“' || ch === '‘') {
        const closer = ch === '"' ? '"' : ch === "'" ? "'" : ch === '“' ? '”' : '’'
        const lineLimit = lineEndOf(s, j + 1)
        const closeAt = s.indexOf(closer, j + 1)
        if (closeAt < 0 || closeAt > lineLimit) break
        j = closeAt + 1
        continue
      }
      if (isHeaderValueChar(ch)) { j += 1; continue }
      break
    }
    end = j
  }
  // 缩进续行仍属同一头部；非缩进下一行不并入。
  // fix11 N5 收窄：续行按 RFC 折叠必须是 ASCII 头值字符开头（`  folded=…`），
  // 缩进的中文正文/作者行（`   作者：…`）不算续行，否则列表/正文格式会被整段吞掉。
  while (end < s.length) {
    let k = end
    while (k < s.length && (s[k] === ' ' || s[k] === '\t' || s[k] === '\r')) k += 1
    if (k >= s.length || s[k] !== '\n') break
    const next = k + 1
    if (s[next] === ' ' || s[next] === '\t') {
      let f = next
      while (f < s.length && (s[f] === ' ' || s[f] === '\t')) f += 1
      if (f >= s.length || !/[!-~]/.test(s[f])) break
      end = lineEndOf(s, next)
      continue
    }
    break
  }
  return end
}
function maskAuthHeaders(s) {
  if (!/(?:cookie|authori[sz]ation)/i.test(s)) return s
  let out = ''
  let last = 0
  AUTH_HEADER_NAME.lastIndex = 0
  let m
  while ((m = AUTH_HEADER_NAME.exec(s)) !== null) {
    const start = m.index
    const key = m[1]
    const valStart = AUTH_HEADER_NAME.lastIndex
    const end = headerValueEnd(s, valStart)
    if (end <= valStart) continue
    const first = s[valStart]
    let masked
    if (first === '"' || first === "'" || first === '“' || first === '‘') {
      const quoteCloser = first === '"' ? '"' : first === "'" ? "'" : first === '“' ? '”' : '’'
      masked = s[end - 1] === quoteCloser ? `${first}${MASK}${quoteCloser}` : MASK
    } else if (first === '[') {
      const close = matchBracket(s, valStart)
      masked = close >= 0 && close + 1 <= end ? `[${maskArrayBody(s.slice(valStart + 1, close))}]` : `[${MASK}`
    } else {
      masked = MASK
    }
    out += s.slice(last, start) + `${key}: ${masked}`
    last = end
    AUTH_HEADER_NAME.lastIndex = last
  }
  return last === 0 ? s : out + s.slice(last)
}

// 键 + 裸值：SESSDATA=… / sid: … / 全角冒号等号（只有 strong 键在裸值形态下掩，避免 sign=ok 这类表单文字误伤）。
// B2：逐对扫描而不是一条整段正则 —— 普通键只跳过键和分隔符，不能把后面的敏感键（note: sid: …）一起消费掉；
// 值长度不设 200 上限，避免只剩前 200 位明文尾巴。
const KEY_PAIR = new RegExp(String.raw`([A-Za-z0-9_%\[\]\-\*` + '`' + String.raw`]{1,80}(?:\[[0-9]*\])?)(${SEP_SRC})`, 'g')
// N-5 N27：值外层括弧/方括号/中文括号一并吞下，token=(…) / token=[…] / token=（…）整段掩。
// fix10：值在 , ; & 空白 处终止（token=xxx,uid=10001 → token=***,uid=10001），不再吞后继字段。
const BARE_VALUE = /[A-Za-z0-9._~+/=%:\-`{}“”‘’()（）\[\]【】*]+/y

/** 已掩值判定：`***` / `"***"`，或已掩数组残留的 `[***` / `[***, ***]` 片段。 */
function isMaskedBare(value) {
  return /^["'“‘]?\*{3,}["'”’]?$/.test(value) || /^\[\s*\*{3,}/.test(value)
}

/**
 * N-5 N24/N25：YAML 多行块标量（token: | / token: > / token: 后换行缩进值）。
 * 按行缩进判定块范围（严格深于键行缩进），敏感强键的整个续块收口为 ***，不吞同缩进的兄弟键。
 */
function maskYamlBlocks(s) {
  if (s.indexOf('\n') < 0) return s
  const lines = s.split('\n')
  let changed = false
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)([A-Za-z0-9_%\[\]-]{1,80})([ \t]*:[ \t]*)(?:[|>][-+]?[ \t]*(?:#.*)?)?[ \t]*$/.exec(lines[i])
    if (!m || keyStrength(m[2]) !== 'strong') continue
    const indent = m[1].length
    const blockIdx = []
    let j = i + 1
    while (j < lines.length) {
      const line = lines[j]
      if (!line.trim()) break
      const ind = (/^[ \t]*/.exec(line))[0].length
      if (ind <= indent) break
      blockIdx.push(j)
      j += 1
    }
    if (!blockIdx.length) continue
    lines[i] = `${m[1]}${m[2]}${m[3]}${MASK}`
    for (const idx of blockIdx) lines[idx] = ''
    changed = true
    i = j - 1
  }
  return changed ? lines.join('\n') : s
}

// N-5 N15：redirect/url/next/to/u 等参数里全 URL 编码的内层 URL，先解一层再扫，含凭据就掩整个参数值。
const ENCODED_QUERY_REDIRECT = /([?&](?:redirect|redir|url|link|next|to|u|target|continue|return|returnurl)=)([^&#\s"'<>]+)/gi
let redirectDepth = 0

function maskKeyPairs(s) {
  let out = ''
  let last = 0
  KEY_PAIR.lastIndex = 0
  let m
  while ((m = KEY_PAIR.exec(s)) !== null) {
    const start = m.index
    // 与旧口径一致：键必须是独立标识符；顺带跳过 URL 里 `//` 后紧跟的「词:值」（如 https://session:443）。
    if (start > 0 && /[A-Za-z0-9_-]/.test(s[start - 1])) continue
    if (start > 1 && s[start - 1] === '/' && s[start - 2] === '/') continue
    if (keyStrength(m[1]) !== 'strong') continue
    BARE_VALUE.lastIndex = KEY_PAIR.lastIndex
    const value = BARE_VALUE.exec(s)
    if (!value) continue
    // 数组值（含已掩的 ["***", "***"] / [*** / 未闭合兜底）已由 JSON/流式数组规则处理；
    // BARE_VALUE 遇到 ASCII 引号会只吃到 `[`，这里直接跳过，避免把数组首项改写成 `token=***"…`。
    if (value.index === KEY_PAIR.lastIndex && s[value.index] === '[') continue
    // 前面规则已把值掩成 ***（如 token: [***, ***] / token：“***”）时，BARE_VALUE 可能只吃到开括号/引号，
    // 这里按匹配片段判定并跳开，避免二次改写成畸形输出（N1：不再用后一字符 `*` 误伤真值）。
    if (isMaskedBare(s.slice(value.index, BARE_VALUE.lastIndex))) continue
    out += s.slice(last, start) + `${m[1]}=${MASK}`
    last = BARE_VALUE.lastIndex
    KEY_PAIR.lastIndex = last
  }
  return last === 0 ? s : out + s.slice(last)
}

// URL 编码的键值：SESSDATA%3D… / sessdata%253D…（最多 3 层编码；键名同样用 isSensitiveKey 判定，保留编码分隔符）。
const URL_ENCODED = /(^|[^A-Za-z0-9_])([A-Za-z0-9_-]{1,80})(%3[dDaA]|%25(?:25)?3[dDaA])([A-Za-z0-9._~+/=%\-]+)/gi

// URL 查询参数：只在 ? 或 & 之后生效；键名交给 isSensitiveKey，w_rid / wts 是 B 站风控参数额外保留。
const URL_QUERY = /([?&]([A-Za-z0-9_%\[\]\-]{1,100})=)([^&#\s"'<>]+)/gi
const URL_EXTRA_KEYS = /^(?:w_rid|wts)$/i

// 字符串里再嵌一层 JSON：{\"token\":\"…\"}（值本身像 JSON 时整段被转义，键值都要按转义引号识别）。
const JSON_ESC = /(\\"([A-Za-z0-9_%\[\]-]{1,80})\\"\s*:\s*)\\"((?:[^"\\]|\\.)*?)\\"/g

// 敏感键名后的长串凭据（≥24 位，覆盖长 hex / base64 / 裸长随机）才掩；普通 vd_source=32hex 等公开参数保持原样。
const CONTEXT_VALUE = new RegExp(
  `(\\b[A-Za-z0-9_-]{1,80}\\s*(?:[:=：＝]{1,2}|\\t|%3[dDaA])\\s*["']?)([A-Za-z0-9._~+/=%\\-]{24,}={0,2})`,
  'gi',
)

// N-5 N40：强键后接空白 + 长混合值（≥16、含字母与数字），如 token <长串>。N40 误伤评估见 docs/worklog/fix8-privacy.md。
const SPACE_VALUE = /(\b[A-Za-z0-9_-]{1,80})([ \t]+)([A-Za-z0-9._~+/=%\-]{16,}={0,2})(?![A-Za-z0-9._~+/=%\-])/g

// 绝对路径：Windows 盘符、UNC、POSIX 常见根；左界排除域名/标识符里的字母数字，避免误伤普通 URL。
const WIN_PATH = /(?<![A-Za-z0-9._~-])[A-Za-z]:[\\/][^\s"'<>|`)\]}，。；;、）】,]+/g
const UNC_PATH = /(?<![A-Za-z0-9._~-])\\\\[^\s"'<>|`)\]}，。；;、）】,]+/g
const POSIX_PATH = /(?<![A-Za-z0-9._~-])\/(?:home|users|root|tmp|var|mnt|opt|etc|srv|data)\/[^\s"'<>`)\]}，。；;、）】,]*/gi

/**
 * V8-2 误掩收窄（lead 口径 4）：普通路径（C:\Users\Alice\x.json、/home/user/video/123）不整串掩；
 * 只有某个路径段本身是敏感键名、key=value 凭据、sk-/JWT/长随机串时才掩整串。
 */
function pathNeedsMask(path) {
  let decoded = path
  try { decoded = decodeURIComponent(decoded) } catch { /* 保留原样 */ }
  for (const part of decoded.split(/[\\/]+/)) {
    const seg = part.trim()
    if (!seg) continue
    if (keyStrength(seg) !== '') return true
    const at = seg.search(/[=:：]/)
    if (at > 0 && isSensitiveKey(seg.slice(0, at))) return true
    if (/^(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}$/.test(seg)) return true
    if (/^eyJ[A-Za-z0-9_-]{5,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}$/.test(seg)) return true
    if (/^[A-Za-z0-9_-]{24,}$/.test(seg) && /[A-Za-z]/.test(seg) && /[0-9]/.test(seg)) return true
  }
  return false
}

// QQ/扣扣上下文里的 5-11 位 QQ 号，只掩数字本身（fix10：整体左右要求字母数字边界，避免截断哈希/键串）。
const QQ_NO = /(?<![0-9A-Za-z])((?:QQ|扣扣|企鹅)[\s:：=＝号群]*?)(?<!\d)(\d{5,11})(?![0-9A-Za-z])/gi

// fix10 PII 数字规则：手机号（+86/括号/点号/空格/横杠）、18 位身份证、16-19 位银行卡（Luhn 通过才掩）。
// 三条都要求字母数字边界，避免在 64-hex / base64 / 幂等键中间命中（V9-1/V9-2 根因的一半）。
const PHONE = /(?<![0-9A-Za-z])(?:\+?86[ \t.\-]*)?[（(]?1[3-9]\d[）)]?(?:[ \t.\-]*\d{4}){2}(?![0-9A-Za-z])/g
const ID_CARD = /(?<![0-9A-Za-z])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g
const BANK_CARD = /(?<![0-9A-Za-z])\d(?:[ -]?\d){15,18}(?![0-9A-Za-z])(?![ -][0-9])/g

function luhnOk(digits) {
  if (digits.length < 16 || digits.length > 19) return false
  let sum = 0
  let alt = false
  for (let i = digits.length - 1; i >= 0; i -= 1) {
    let n = digits.charCodeAt(i) - 48
    if (n < 0 || n > 9) return false
    if (alt) {
      n *= 2
      if (n > 9) n -= 9
    }
    sum += n
    alt = !alt
  }
  return sum % 10 === 0
}

// fix10：NFKC 口径收窄——只折叠全角 ASCII（含全角字母/数字/冒号等号）并去零宽字符。
// 不做整串 NFKC：那会把中文聊天里的「，！？～」改写成 ASCII，输出形态和回归期望都会变。
const ZERO_WIDTH = /[\u200B-\u200D\u2060\uFEFF]/g
const ZERO_WIDTH_ANY = /[\u200B-\u200D\u2060\uFEFF]/
const FULLWIDTH_ALNUM = /[\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19]/
// 只折叠全角 ASCII 的字母/数字/冒号/等号，不碰中文标点（，！？～），避免把正常聊天输出改成 ASCII。
const FULLWIDTH_FOLD = /[\uFF21-\uFF3A\uFF41-\uFF5A\uFF10-\uFF19\uFF1A\uFF1D]/g
function normalizeInput(s) {
  let out = ZERO_WIDTH_ANY.test(s) ? s.replace(ZERO_WIDTH, '') : s
  if (FULLWIDTH_ALNUM.test(out)) {
    out = out
      .replace(FULLWIDTH_FOLD, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0))
      .replace(/\u3000/g, ' ')
  }
  return out
}

function knownIdsOf(opts) {
  if (opts === null || opts === undefined) return []
  const source = typeof opts === 'string'
    ? [opts]
    : typeof opts === 'object' && !Array.isArray(opts) ? [opts.known, opts.ownerId, opts.owner, opts.selfId] : []
  const out = []
  for (const item of source) {
    for (const v of Array.isArray(item) ? item : [item]) {
      if (typeof v !== 'string') continue
      const text = v.trim()
      // 纯数字 ID 至少 5 位才参与按字面替换，避免把长度上限之类的短数字误当 ID。
      if (text && !(/^\d+$/.test(text) && text.length < 5) && !out.includes(text)) out.push(text)
      const digits = /(?<!\d)\d{5,11}(?!\d)/g
      let m
      while ((m = digits.exec(text)) !== null) if (!out.includes(m[0])) out.push(m[0])
    }
  }
  return out
}

/** 只脱敏字符串；不改对象。输出对所有输入幂等。 */
export function redactText(input, opts = null) {
  return redactCore(input, opts, false)
}

// fix10：只有「确实像单个 ID」的值才跳过手机号/QQ 数字规则；含空白/中文的自由文本仍走完整规则，
// 避免 `id: '笔记 138…'` 这类字段把自由文本里的手机号放行。
const SINGLE_ID_VALUE = /^[A-Za-z0-9_:@.\-]{1,128}$/

/** V8-3：ID 类字段用——像单个 ID 时跳过手机号/QQ 号上下文数字规则，其余凭据规则照跑。 */
function looksPiiValue(text) {
  if (/^(?:\+?86[ \t.\-]*)?[（(]?1[3-9]\d[）)]?(?:[ \t.\-]*\d{4}){2}$/.test(text)) return true
  if (/^[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx]$/.test(text)) return true
  const digits = text.replace(/[ -]/g, '')
  if (/^\d{16,19}$/.test(digits)) {
    if (/^\d{4}(?:[ -]\d{4}){3}$/.test(text)) return luhnOk(digits)
    return /^\d+$/.test(text) && luhnOk(digits)
  }
  return false
}

/** 字母数字紧排串里内嵌的手机/身份证形态（边界只按数字判，防 a+手机号+b 被 ID 字段豁免放行）。 */
function maskInlinePii(text) {
  return text
    .replace(/(?<![0-9])[（(]?1[3-9]\d[）)]?(?:[ \t.\-]?\d{4}){2}(?![0-9])/g, MASK)
    .replace(/(?<![0-9])[1-9]\d{5}(?:18|19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9])/g, MASK)
}

export function redactIdText(input, opts = null, stright = false) {
  if (typeof input !== 'string' || !input) return ''
  if (SINGLE_ID_VALUE.test(input)) {
    if (stright) {
      // fix11 N12：仅字段名恰为 id 时，手机/身份证/银行卡形态仍掩；QQ 号/hex/uid 类仍豁免。
      if (looksPiiValue(input)) return MASK
      // hex 类（[0-9a-f]，常见 16-64 的 8 倍数长）整值豁免，避免随机 hex 被内嵌数字规则误伤；
      // 其余字母数字混排的单 ID（如 a+手机号+b×116）内嵌的手机/身份证形态仍掩，避免 128/129 字长度截断不一致。
      // newId() 的 `job_<32hex>` 这类前缀式内部编号也按 hex 豁免，否则约 0.15% 的随机编号会被当成内嵌手机号改坏，单子查不到。
      const hexBody = input.replace(/^[A-Za-z]{1,16}_(?=[0-9a-fA-F]{16,64}$)/, '')
      const hexLike = /^[0-9A-Za-z_]+$/.test(hexBody) && /[a-fA-F]/.test(hexBody) && !/[g-zG-Z]/.test(hexBody)
      if (hexLike && hexBody.length >= 16 && hexBody.length <= 64 && hexBody.length % 8 === 0) return redactCore(input, opts, true)
      return redactCore(maskInlinePii(input), opts, true)
    }
    // 其余 ID 字段维持 V8-3：QQ/uid 等单个 ID 形态不被手机号规则改写（actor.userId / accountUid 等）。
    return redactCore(input, opts, true)
  }
  // 超过 128 字（或紧排长串）的 id 字段仍做内嵌 PII 扫描，避免靠长度截断绕过。
  const compact = stright && /^[A-Za-z0-9_:@.\-]{129,}$/.test(input)
  return redactCore(compact ? maskInlinePii(input) : input, opts, false)
}

function redactCore(input, opts, skipIdNumbers) {
  if (typeof input !== 'string' || !input) return ''
  // fix10：先折叠全角 ASCII / 去零宽字符（输出本就被掩码改写，形态变化可控且幂等）。
  let s = normalizeInput(input)
  // fix11 A 层：已知凭据在正则规则之前先精确替换（整串 cookie 含 `= ;` 等不会先被键值规则拆改），
  // 末尾再兜一次（覆盖各规则解码/重写后才显形的值；无登记值时两次都是 O(1)）。
  s = maskKnownSecrets(s)
  // N-5 N24/N25：先收口 YAML 多行块标量，避免组合键值规则只掩 `|` 而把续块原文留下。
  s = maskYamlBlocks(s)
  // Cookie / Set-Cookie 头（冒号式，支持 RFC 折叠的跨行续行与引号值）与内联 cookie=…：
  // B2：带引号的值（a="x"; b=y）、多段 cookie、空白变体一律整段掩。
  // 数组值（Cookie: [a, b] 等）留给后面的流式数组规则逐项掩，避免头规则只吃开括号。
  s = maskAuthHeaders(s)
  s = s.replace(new RegExp(`\\b((?:set-)?cookie)\\s*=\\s*${HEADER_SET_VALUE}`, 'gi'), `$1=${MASK}`)
  // Authorization / Proxy-Authorization 头（冒号式与等号式），Bearer "引号凭据" 同样整段掩。
  // 等号式单独处理：`authorization=Bearer <凭据>` 保留两段掩码（authorization=*** ***），其余 `authorization=值` 只掩一段。
  s = s.replace(
    new RegExp(`\\b((?:proxy-)?authori[sz]ation)\\s*=\\s*(?:(Bearer|Basic|Digest|Token)\\s+)?${HEADER_SET_VALUE}`, 'gi'),
    (_, key, scheme) => (scheme ? `${key}=${MASK} ${MASK}` : `${key}=${MASK}`),
  )
  // 其他 Bearer 片段（放在 Authorization 头之后，避免把已经变成「Bearer ***」的头再拆出两个 ***）。
  s = s.replace(/\bBearer\s+(?:"(?:[^"\\\r\n]|\\.)*"|'(?:[^'\\\r\n]|\\.)*'|[^\s;,&\r\n"']+)/gi, `Bearer ${MASK}`)
  // fix10：curl -H/-b/--cookie/--token 参数。
  s = maskCurlArgs(s)
  // V8-2：HTML input/textarea 按 name/id 键名掩 value/正文。
  s = maskHtmlInputs(s)
  s = maskHtmlTextareas(s)
  // fix10：XML/HTML 元素 <token>…</token>。
  s = maskXmlElements(s)
  // JSON / JS 对象（引号键名，以及引号键后的裸值），键名统一交给 isSensitiveKey。
  s = s.replace(JSON_DQ, (whole, lead, key) => (isSensitiveKey(key) ? `${lead}"${MASK}"` : whole))
  s = s.replace(JSON_SQ, (whole, lead, key) => (isSensitiveKey(key) ? `${lead}'${MASK}'` : whole))
  s = maskJsonArrays(s)
  s = s.replace(JSON_BARE, (whole, lead, key) => (isSensitiveKey(key) ? `${lead}${MASK}` : whole))
  s = s.replace(JSON_ESC, (whole, lead, key) => (isSensitiveKey(key) ? `${lead}\\"${MASK}\\"` : whole))
  // URL 编码的键值（保留编码分隔符，值整体换 ***）。
  s = s.replace(URL_ENCODED, (whole, pre, key, sep) => (isSensitiveKey(key) ? `${pre}${key}${sep}${MASK}` : whole))
  // V8-2：引号键/引号裸值/空格引号值/流式数组。
  s = s.replace(KEY_WRAP_QV, (whole, pre, openQ, key, closeQ, sep, val) => (
    isSensitiveKey(key) ? `${pre}${openQ}${key}${closeQ}${sep}${maskQuoted(val)}` : whole
  ))
  s = s.replace(KEY_WRAP_SPACE_QV, (whole, pre, openQ, key, closeQ, gap, val) => (
    isSensitiveKey(key) ? `${pre}${openQ}${key}${closeQ}${gap}${maskQuoted(val)}` : whole
  ))
  s = s.replace(KEY_ADJ_QV, (whole, pre, key, val) => (isSensitiveKey(key) ? `${pre}${key}${maskQuoted(val)}` : whole))
  s = s.replace(KEY_SPACE_QV, (whole, pre, key, gap, val) => (isSensitiveKey(key) ? `${pre}${key}${gap}${maskQuoted(val)}` : whole))
  s = maskFlowArrays(s)
  // 未加引号的键 + 引号值（{token:"…"} 等，不限值长）与普通的 key=value / key: value / 全角冒号等号。
  s = s.replace(KEY_DQ, (whole, pre, key, sep) => (isSensitiveKey(key) ? `${pre}${key}${sep}"${MASK}"` : whole))
  s = s.replace(KEY_SQ, (whole, pre, key, sep) => (isSensitiveKey(key) ? `${pre}${key}${sep}'${MASK}'` : whole))
  s = s.replace(KEY_CQ, (whole, pre, key, sep, val) => (isSensitiveKey(key) ? `${pre}${key}${sep}${maskQuoted(val)}` : whole))
  s = maskKeyPairs(s)
  s = maskChineseKeyPairs(s)
  // URL 查询参数里的签名/风控参数与敏感键（?sign=… / &w_rid=… / ?sid=…）。
  s = s.replace(URL_QUERY, (whole, lead, key) => (isSensitiveKey(key) || URL_EXTRA_KEYS.test(key) ? `${lead}${MASK}` : whole))
  // N-5 N15：redirect/url/next/to/u 等参数里的全编码内层 URL：解层后含凭据即掩整个参数值。
  if (redirectDepth < 2) {
    redirectDepth += 1
    try {
      s = s.replace(ENCODED_QUERY_REDIRECT, (whole, lead, value) => {
        let decoded = value
        for (let i = 0; i < 2; i += 1) {
          let next
          try { next = decodeURIComponent(decoded) } catch { break }
          if (next === decoded) break
          decoded = next
        }
        if (decoded === value) return whole
        return redactCore(decoded, opts, skipIdNumbers) !== decoded ? `${lead}${MASK}` : whole
      })
    } finally {
      redirectDepth -= 1
    }
  }
  // sk- / ak- / pk- 形式的 API 密钥。
  s = s.replace(/\b(?:sk|ak|pk)-[A-Za-z0-9_-]{8,}/g, MASK)
  // V8-2 JWT 三段式：三段各 ≥8（首段含 eyJ 前缀）即掩；用边界环视避开版本号/域名。
  s = s.replace(/(?<![A-Za-z0-9_-])eyJ[A-Za-z0-9_-]{5,}={0,2}\.[A-Za-z0-9_-]{8,}={0,2}\.[A-Za-z0-9_-]{8,}={0,2}(?![A-Za-z0-9_-])/g, MASK)
  // URL 里的 userinfo：https://user:pass@host → https://***@host。
  s = s.replace(/(https?:\/\/)[^/@\s]+@/gi, `$1${MASK}@`)
  // 长串凭据只在敏感键名上下文才掩（hex / base64 / 裸长随机同口径），避免误伤 vd_source=32hex。
  s = s.replace(CONTEXT_VALUE, (whole, lead) => {
    const key = (/^\s*([A-Za-z0-9_-]+)/.exec(lead) || [])[1] || ''
    return isSensitiveKey(key) ? `${lead}${MASK}` : whole
  })
  // N-5 N40：强键 + 空白 + 长混合值；值太短/纯数字/纯字母/中文都不碰，避免误伤「token 说明」类正文。
  s = s.replace(SPACE_VALUE, (whole, key, gap, value) => (
    keyStrength(key) === 'strong' && /[0-9]/.test(value) && /[A-Za-z]/.test(value) ? `${key}${gap}${MASK}` : whole
  ))
  // 绝对路径（Windows 盘符 / UNC / POSIX）：只有路径段含敏感键名或凭据形态才掩整串。
  s = s.replace(WIN_PATH, (m) => (pathNeedsMask(m) ? MASK : m))
  s = s.replace(UNC_PATH, (m) => (pathNeedsMask(m) ? MASK : m))
  s = s.replace(POSIX_PATH, (m) => (pathNeedsMask(m) ? MASK : m))
  // V8-3：ID 类字段值跳过 QQ 号与手机号规则（凭据规则照跑）。
  if (!skipIdNumbers) s = s.replace(QQ_NO, (_, lead) => `${lead}${MASK}`)
  // fix10 PII：身份证 / 银行卡（Luhn）先于手机号，避免同一数字串被截成 11 位误掩。
  // fix11 N13：Luhn 裸 16-19 位串不再一律当卡号 —— 只有 4-4-4-4 分组或邻近卡/账号词时才掩，防订单号误掩。
  if (!skipIdNumbers) {
    s = s.replace(ID_CARD, MASK)
    s = s.replace(BANK_CARD, (whole, offset, wholeText) => {
      if (!luhnOk(whole.replace(/[ -]/g, ''))) return whole
      if (/^\d{4}(?:[ -]\d{4}){3}$/.test(whole)) return MASK
      const from = offset > 12 ? offset - 12 : 0
      const to = offset + whole.length + 12
      const near = wholeText.slice(from, to < wholeText.length ? to : wholeText.length)
      return /(?:银行卡|储蓄卡|信用卡|借记卡|卡号|卡\s*号|账号|帐户|账户|尾号|card|bank|account)/i.test(near) ? MASK : whole
    })
  }
  // fix10 性能：邮箱左界锚定 + 长度上限（原来无左界无上限，长字母数字串 O(n²)，100K 要 15s）。
  if (s.indexOf('@') >= 0) {
    s = s.replace(/(?<![A-Za-z0-9._%+-])[A-Za-z0-9._%+-]{1,254}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,63}/g, MASK)
  }
  // N-5 N19：大陆手机号连带 `-`/空格/点号分组、+86 与括号（138-0013-8000 / （138）0013 8000）整段掩。
  if (!skipIdNumbers) s = s.replace(PHONE, MASK)
  // 参数传入的已知 owner/selfId 原样出现时一律掩掉（纯数字 ID 要求数字边界，避免误伤更长的编号）。
  for (const id of knownIdsOf(opts)) {
    if (/^\d+$/.test(id)) s = s.replace(new RegExp(`(?<!\\d)${id}(?!\\d)`, 'g'), MASK)
    else s = s.split(id).join(MASK)
  }
  return maskKnownSecrets(s)
}

const ID_LIST_KEYS = new Set([
  'ids', 'uids', 'mids', 'owners', 'atusers', 'at_users',
  'mediaids', 'media_ids', 'userids', 'user_ids', 'chatids', 'chat_ids',
  'groupids', 'group_ids', 'memberids', 'member_ids', 'senderids', 'sender_ids',
  'peerids', 'peer_ids', 'accountids', 'account_ids', 'targetids', 'target_ids',
])
function isBaseIdKey(k) {
  return /^id$/i.test(k) || /^uid$/i.test(k) || /^mid$/i.test(k) || /^uin$/i.test(k) || /^qq$/i.test(k)
    || /Uid$/.test(k) || /UID$/.test(k)
    || /Id$/.test(k) || /_[iI][dD]$/.test(k) || /ID$/.test(k)
}

/**
 * V8-3：ID/键类字段（userId/chatId/uid/mid/id… 及以 Id/_id/ID 结尾的键、复数 ID 列表、*Hash/*Key）值不做手机号/QQ 号掩码。
 * fix10：补去复数判定（ids/mediaIds）与常见的 owners/atUsers 数组键；force 语义见 *Hash/*Key 与 keys[]。
 */
export function isIdFieldKey(key) {
  const k = String(key ?? '').trim()
  if (!k) return false
  if (isBaseIdKey(k)) return true
  // 哈希/键类字段：codeHash / idempotencyKey / convKey / scopeKey / keys。
  if (/(?:Hash|Key)$/.test(k) || /^(?:hash|keys)$/.test(k)) return true
  const lower = k.toLowerCase()
  if (ID_LIST_KEYS.has(lower)) return true
  // 去复数：mediaIds → mediaId、chat_ids → chat_id、uids → uid、ids → id（owners/atUsers 在显式表里）。
  if (/s$/.test(lower) && !/ss$/.test(lower) && isBaseIdKey(k.slice(0, -1))) return true
  return false
}

/**
 * fix11 N12：只有字段名恰为 `id`（大小写不敏感）时，单 ID 豁免也要对手机/身份证/银行卡形态掩码。
 * 平台回执信封（receipt/receipt）里的 id 是回执号（gateway 返回与 job.done 事件直接比对），不受此收紧。
 */
export function isStrictIdFieldKey(key, parentKey = '') {
  if (!/^id$/i.test(String(key ?? '').trim())) return false
  return !/^receipts?$/i.test(String(parentKey ?? '').trim())
}

/**
 * 通用深度脱敏（分享中心/入站等共用）：任意深度、任意字段名，字符串叶子一律过 redactText；
 * 敏感键名（cookie/token/sessdata/authorization…）整值掩成 ***。url/link 保留原值（由 redactText 处理内嵌凭据），
 * 裸 key 字段（如分享的 video.key = "bili:BV…"）是标识符也保留。
 */
export function deepRedact(value, opts = null) {
  const walk = (v, idField = false, stright = false, parentKey = '') => {
    if (typeof v === 'string') return idField ? redactIdText(v, opts, stright) : redactText(v, opts)
    if (Array.isArray(v)) return v.map((item) => walk(item, idField, stright, parentKey))
    if (v === null || typeof v !== 'object') return v
    const out = {}
    for (const [key, item] of Object.entries(v)) {
      // 裸 key 字段（如分享的 video.key = "bili:bv…"）是标识符不是凭据，保留；其余敏感键整值掩码。
      out[key] = keyStrength(key) !== '' && !/^key$/i.test(String(key).trim()) && item !== undefined && item !== null && item !== ''
        ? MASK
        : walk(item, isIdFieldKey(key), isStrictIdFieldKey(key, parentKey), key)
    }
    return out
  }
  return walk(value)
}
