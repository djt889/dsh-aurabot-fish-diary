/**
 * F10 / N5 执行字段漂移守卫（静态扫描，不联网）：
 * 所有「真实执行器读取点」——平台写入适配器、网关执行组装/校验、工具内联执行器（share/dm）、
 * 分享投递辅助与审批执行入口——读取的 payload.X / target.X 必须都落在 jobs 的
 * EXEC_PAYLOAD_FIELDS / EXEC_TARGET_FIELDS 白名单里。白名单外的字段在网关投影给执行器时会被丢掉，
 * 表现为「审批时看着有、执行时取不到」。
 *
 * 扫描器识别：直接点读（payload.text / payload?.text）、方括号字面量（payload['text']）、
 * 解构（const { text, element: el } = payload）、局部别名（const p = isPlainObject(payload) ? payload : {}）、
 * 以及动态下标（payload[k]）——动态下标必须能回溯到同文件里的字面量数组
 * （const arr = [...] / for (const k of [...]) / arr.some((k) => ... payload[k])），
 * 回溯不到一律报问题，宁可让守卫报错也不放过漂移。
 *
 * 非执行读点（审计/展示摘要/分享目标键等不消费执行入参的函数、平台接口响应体）按函数/文件列白名单并注明理由。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { EXEC_PAYLOAD_FIELDS, EXEC_TARGET_FIELDS } from '../lib/jobs/index.mjs'

const ROOT = fileURLToPath(new URL('..', import.meta.url))

/** 这些文件里的 payload 是平台接口响应体、target 是读侧响应对象，不进执行视图。 */
const NONE_EXEC_FILES = new Map([
  ['lib/adapters/douyin/parse.mjs', '抖音接口响应体（aweme_list / aweme_detail / comments 等）'],
  ['lib/adapters/douyin-write/notices.mjs', '通知接口响应体（notice_list / unread 等）'],
  ['lib/adapters/bili-write/at.mjs', 'normalizeNotificationPage 解析通知接口响应体（data/items/cursor），不是执行入参'],
])

/** 这些函数读的 payload/target 不是执行入参（审计事件、展示摘要、分享目标键），不进执行视图。 */
const NONE_EXEC_FUNCTIONS = new Map([
  ['lib/gateway/index.mjs', new Map([
    ['briefTarget', '审计摘要（只挑展示用字段，含 groupId/messageId/scopeKey，不是执行入参）'],
    ['shareTargetKey', '分享目标键归一化（platform/kind/botId/selfId/chatId），给分享中心算键，不是执行器入参'],
  ])],
  ['lib/adapters/bili-write/at.mjs', new Map([
    ['normalizeNotificationPage', '通知接口响应体解析（payload.data/items/cursor），不是执行入参'],
  ])],
  ['lib/sharecenter/index.mjs', new Map([
    ['emit', '审计/事件发出的 payload（ownerId/reason/state/target/requestId），不是执行入参'],
    ['targetAuthorized', '分享目标授权检查（群号/私聊对象），不是执行器入参'],
    ['targetKeyOf', '分享目标键（含 selfId），不是执行器入参'],
  ])],
])

function walk(dir) {
  const out = []
  for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
    const rel = `${dir}/${entry.name}`
    if (entry.isDirectory()) out.push(...walk(rel))
    else if (entry.name.endsWith('.mjs')) out.push(rel)
  }
  return out
}

const FILES = [
  ...walk('lib/adapters'),
  ...walk('lib/gateway'),
  ...walk('lib/tools'),
  ...walk('lib/sharecenter'),
  'lib/jobs/approve.mjs',
]

/** 去掉一个函数声明（含 async/export 前缀都含 "function name("）：从头到匹配的右花括号。 */
function stripFunction(source, name) {
  let out = source
  const needle = `function ${name}(`
  let guard = 0
  while (guard++ < 40) {
    const at = out.indexOf(needle)
    if (at < 0) break
    const open = out.indexOf('{', at)
    if (open < 0) break
    const end = braceEnd(out, open)
    out = out.slice(0, at) + ' '.repeat(end - at) + out.slice(end)
  }
  return out
}

function braceEnd(src, open) {
  let depth = 0
  let i = open
  let quote = ''
  while (i < src.length) {
    const ch = src[i]
    const next = src[i + 1]
    if (quote) {
      if (ch === '\\') { i += 2; continue }
      if (ch === quote) quote = ''
      i++
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; i++; continue }
    if (ch === '/' && next === '/') { while (i < src.length && src[i] !== '\n') i++; continue }
    if (ch === '/' && next === '*') { i += 2; while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) i++; i += 2; continue }
    if (ch === '{') depth++
    else if (ch === '}') {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return src.length
}

function keptSource(file, source) {
  let out = source
  const excluded = NONE_EXEC_FUNCTIONS.get(file)
  if (excluded) for (const [name] of excluded) out = stripFunction(out, name)
  return out
}

function parseQuoted(text) {
  const items = []
  for (const m of text.matchAll(new RegExp(`['"]([^'"]+)['"]`, 'g'))) items.push(m[1])
  return items
}

/** 把 `const/let/var name = ...` 的右值认成 payload 或 target 的别名；只认「值就是对象本身」，函数参数不混进来。 */
function kindOfRhs(rhs, aliases) {
  let s = cutExpr(rhs)
  // fix10 N1：整对象展开 `const all = { ...payload }` → 别名（后续 all.note 能扫到）。
  if (s.startsWith('{')) {
    for (const [name, kind] of aliases) {
      if (new RegExp(String.raw`\.\.\.\s*${name}\b`).test(s)) return kind
    }
    return ''
  }
  // fix10 N1：Object.assign({}, payload) / Object.assign(box, payload) 的返回值整体等于别名。
  const assign = s.match(new RegExp(String.raw`^Object\.assign\(\s*[^,]+?\s*,\s*(.+)$`, ''))
  if (assign) {
    const src = assign[1].trim()
    for (const [name, kind] of aliases) if (new RegExp(String.raw`^${name}\b`).test(src)) return kind
  }
  // fix10 N1：isPlainObject(intent.payload) ? intent.payload : {}（快照/网关常见根写法）。
  const rootCond = s.match(new RegExp(String.raw`^(?:isPlainObject|isObj|toPlainObject|asObject)\s*\(\s*intent\??\.(payload|target)\s*\)\s*\?`, ''))
  if (rootCond) return rootCond[1]
  const fromInt = s.match(new RegExp(`^intent\\??\\.(payload|target)\\b`, ''))
  if (fromInt) {
    const rest = s.slice(fromInt[0].length)
    if (rest[0] !== '.' && rest[0] !== '[') return fromInt[1]
  }
  for (const [name, kind] of aliases) {
    if (s.startsWith(name)) {
      const tail = s.slice(name.length)
      const next = tail[0]
      const fieldChain = next === '.' || tail.startsWith('?.') || next === '[' || (next !== undefined && /[A-Za-z0-9_$]/.test(next))
      if (!fieldChain) {
        const rest = tail.trim()
        if (!rest || rest.startsWith('||') || rest.startsWith('??')) return kind
        if (rest.startsWith('?') && rest.match(new RegExp(`^\\?\\s*${name}\\b`, ''))) return kind
        if (rest.startsWith('&&') && s.match(new RegExp(`(?:^|[^?])\\?\\s*${name}\\s*:`, ''))) return kind
      }
    }
    if (s.match(new RegExp(`^(?:isPlainObject|isObj|toPlainObject|asObject)\\s*\\(\\s*${name}\\s*\\)\\s*\\?`, ''))) return kind
  }
  return ''
}

function arrayItemsOf(source, name) {
  const items = []
  for (const m of source.matchAll(new RegExp(`(?:const|let|var)\\s+${name}\\s*=\\s*\\[([^\\]]*)\\]`, 'g'))) {
    items.push(...parseQuoted(m[1]))
  }
  return items
}

/** 在每个动态下标出现处往前找最近的字面量数组来源（回调数组 / for-of 数组 / const idx = [...]）。 */
function dynamicItemsAt(source, idx, at) {
  const start = at > 1500 ? at - 1500 : 0
  const prefix = source.slice(start, at + 1)
  const cands = []
  for (const m of prefix.matchAll(new RegExp(`for\\s*\\(\\s*(?:const|let|var)\\s+${idx}\\s+of\\s*\\[([^\\]]*)\\]`, 'g'))) {
    cands.push({ pos: m.index, items: parseQuoted(m[1]) })
  }
  for (const m of prefix.matchAll(new RegExp(`for\\s*\\(\\s*(?:const|let|var)\\s+${idx}\\s+of\\s+([A-Za-z_$][\\w$]*)\\s*\\)`, 'g'))) {
    cands.push({ pos: m.index, items: arrayItemsOf(source, m[1]) })
  }
  for (const m of prefix.matchAll(new RegExp(`([A-Za-z_$][\\w$]*)\\s*\\.\\s*(?:some|map|forEach|every|filter)\\s*\\(\\s*\\(?\\s*${idx}\\s*\\)?\\s*=>`, 'g'))) {
    cands.push({ pos: m.index, items: arrayItemsOf(source, m[1]) })
  }
  for (const m of prefix.matchAll(new RegExp(`(?:const|let|var)\\s+${idx}\\s*=\\s*\\[([^\\]]*)\\]`, 'g'))) {
    cands.push({ pos: m.index, items: parseQuoted(m[1]) })
  }
  if (!cands.length) return []
  let best = cands[0]
  for (const cand of cands) if (cand.pos > best.pos) best = cand
  return best.items
}

/** fix10 N1：括号/引号感知的配对查找（open 指向 `{` 或 `(`），找不到返回 -1。 */
function pairEnd(src, open) {
  const o = src[open]
  const c = o === '{' ? '}' : o === '(' ? ')' : ''
  if (!c) return -1
  let depth = 0
  let quote = ''
  for (let i = open; i < src.length; i += 1) {
    const ch = src[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === o) depth++
    else if (ch === c) { depth--; if (depth === 0) return i }
  }
  return -1
}

/** fix10 N1：按顶层逗号切分（尊重花/方/圆括号与引号）。 */
function splitTop(text) {
  const parts = []
  let depth = 0
  let quote = ''
  let start = 0
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--
    else if (ch === ',' && depth === 0) { parts.push(text.slice(start, i)); start = i + 1 }
  }
  parts.push(text.slice(start))
  return parts
}

/**
 * fix10 N1：解析解构模式（花括号内文本）。
 * 返回 { fields, names }：fields 是读取的字段名（嵌套 a: { b } 记 a 与 a.b）；names 是承接整对象的别名
 * （`...rest` 或 `a: alias`）。默认值 `text = ''` 只取 `=` 前的名，不再把默认值算进字段名。
 */
function bindingFields(pattern) {
  const fields = []
  const names = []
  for (const raw of splitTop(pattern)) {
    const part = raw.trim()
    if (!part) continue
    if (part.startsWith('...')) {
      const rest = part.slice(3).split('=')[0].trim()
      if (rest) names.push(rest)
      continue
    }
    let colon = -1
    let depth = 0
    let quote = ''
    for (let i = 0; i < part.length; i += 1) {
      const ch = part[i]
      if (quote) {
        if (ch === '\\') { i += 1; continue }
        if (ch === quote) quote = ''
        continue
      }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '{' || ch === '[' || ch === '(') depth++
      else if (ch === '}' || ch === ']' || ch === ')') depth--
      else if (ch === ':' && depth === 0) { colon = i; break }
    }
    if (colon >= 0) {
      const key = part.slice(0, colon).trim().replace(/^['"]|['"]$/g, '')
      if (key) fields.push(key)
      const target = part.slice(colon + 1).trim()
      if (target.startsWith('{')) {
        const close = pairEnd(target, 0)
        if (close > 0) {
          for (const inner of bindingFields(target.slice(1, close)).fields) fields.push(`${key}.${inner}`)
        }
      } else {
        const alias = target.split('=')[0].trim()
        if (/^[A-Za-z_$][\w$]*$/.test(alias)) names.push(alias)
      }
    } else {
      const name = part.split('=')[0].trim()
      if (/^[A-Za-z_$][\w$]*$/.test(name)) fields.push(name)
    }
  }
  return { fields, names }
}

/** fix10 N1：只取表达式第一条语句（单行内 `= payload; 其它`、`= payload, q = …` 截断）；收口行尾多余 `}`。 */
function cutExpr(expr) {
  let depth = 0
  let quote = ''
  for (let i = 0; i < expr.length; i += 1) {
    const ch = expr[i]
    if (quote) {
      if (ch === '\\') { i += 1; continue }
      if (ch === quote) quote = ''
      continue
    }
    if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
    if (ch === '{' || ch === '[' || ch === '(') depth++
    else if (ch === '}' || ch === ']' || ch === ')') depth--
    else if (depth === 0 && (ch === ';' || ch === ',')) return expr.slice(0, i)
  }
  let tail = expr.trim()
  while (tail.endsWith('}') && (tail.match(/\{/g) || []).length < (tail.match(/\}/g) || []).length) tail = tail.slice(0, -1).trim()
  return tail
}

/** 扫描一段源码，返回 {reads, problems}；reads 的元素是 {kind, field}。 */
function scanReads(source) {
  const aliases = new Map([['payload', 'payload'], ['target', 'target']])
  const reads = []
  const problems = []
  const lines = source.split('\n')

  // 1) 别名与解构（定点迭代，支持别名链）。
  for (let pass = 0; pass < 8; pass++) {
    let changed = false
    for (const line of lines) {
      const m = line.match(new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*=\\s*(.+)$`, ''))
      if (m && !aliases.has(m[1])) {
        // 对象展开 / Object.assign 的返回值只在声明所在块内生效（见 2a），不进全局别名（out 等名字太常见）。
        const scoped = /^\s*(?:\{|Object\.assign\()/.test(m[2])
        if (!scoped) {
          const kind = kindOfRhs(m[2], aliases)
          if (kind) { aliases.set(m[1], kind); changed = true }
        }
      }
      // fix10 N1：平衡花括号解析解构——嵌套模式、默认值、单行后续语句、多声明一行都能认。
      for (const dm of line.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s*\{`, 'g'))) {
        const open = dm.index + dm[0].length - 1
        const close = pairEnd(line, open)
        if (close < 0) continue
        const eq = line.slice(close + 1).match(new RegExp(String.raw`^\s*=\s*(.+)$`, ''))
        if (!eq) continue
        const kind = kindOfRhs(eq[1], aliases)
        if (!kind) continue
        const bound = bindingFields(line.slice(open + 1, close))
        for (const field of bound.fields) reads.push({ kind, field, where: `解构 ${field}` })
        for (const alias of bound.names) {
          if (alias && !aliases.has(alias)) { aliases.set(alias, kind); changed = true }
        }
      }
    }
    if (!changed) break
  }

  // 2a) fix10 N1：对象展开 / Object.assign 得到的别名按「所在块」限定作用域，避免 out 之类常见名跨函数误报。
  const braceRanges = []
  {
    const stack = []
    let quote = ''
    for (let i = 0; i < source.length; i += 1) {
      const ch = source[i]
      if (quote) { if (ch === '\\') i += 1; else if (ch === quote) quote = ''; continue }
      if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
      if (ch === '/' && source[i + 1] === '/') { while (i < source.length && source[i] !== '\n') i += 1; continue }
      if (ch === '/' && source[i + 1] === '*') { i += 2; while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1; i += 1; continue }
      if (ch === '{') stack.push(i)
      else if (ch === '}') { const open = stack.pop(); if (open !== undefined) braceRanges.push([open, i]) }
    }
  }
  const enclosingRange = (pos) => {
    let best = [0, source.length - 1]
    for (const r of braceRanges) {
      if (r[0] < pos && pos < r[1] && (r[1] - r[0]) < (best[1] - best[0])) best = r
    }
    return best
  }
  const scopedAliases = []
  for (const m of source.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*`, 'g'))) {
    const rhsAt = m.index + m[0].length
    const rest = source.slice(rhsAt)
    let kind = ''
    if (rest.startsWith('{')) {
      const close = pairEnd(source, rhsAt)
      if (close < 0) continue
      const obj = source.slice(rhsAt, close + 1)
      for (const [name, k] of aliases) if (new RegExp(String.raw`\.\.\.\s*${name}\b`).test(obj)) { kind = k; break }
    } else if (/^Object\.assign\(/.test(rest)) {
      const open = rhsAt + rest.indexOf('(')
      const close = pairEnd(source, open)
      if (close < 0) continue
      const args = splitTop(source.slice(open + 1, close))
      const srcArg = (args[1] || '').trim()
      if (aliases.has(srcArg)) kind = aliases.get(srcArg)
    }
    if (!kind) continue
    const r = enclosingRange(m.index)
    scopedAliases.push({ name: m[1], kind, text: source.slice(r[0] + 1, r[1]) })
  }

  // 2) 读取形式：点读、方括号字面量、动态下标。
  const scanTargets = []
  for (const [name, kind] of aliases) scanTargets.push({ name, kind, text: source })
  for (const a of scopedAliases) if (!aliases.has(a.name)) scanTargets.push(a)
  for (const { name, kind, text } of scanTargets) {
    // 点读：前一个字符不能是 . 或标识符（排除 job.payload.coins 这类属性链，只扫独立根）。
    for (const m of text.matchAll(new RegExp(`(^|[^.\\w$])${name}\\s*\\??\\.([A-Za-z_$][\\w$]*)`, 'g'))) {
      // 跳过写入赋值（target.part = ...）：那是构造/改写对象字段，不是执行读入参。
      const after = text.slice(m.index + m[0].length).replace(/^\s+/, '')
      if (after.startsWith('=') && after[1] !== '=' && after[1] !== '>') continue
      reads.push({ kind, field: m[2], where: `${name}.${m[2]}` })
    }
    for (const quote of ["'", '"']) {
      for (const m of text.matchAll(new RegExp(`(^|[^.\\w$])${name}\\s*(?:\\?\\.)?\\s*\\[\\s*${quote}([A-Za-z_$][\\w$]*)${quote}\\s*\\]`, 'g'))) {
        reads.push({ kind, field: m[2], where: `${name}['${m[2]}']` })
      }
    }
    for (const m of text.matchAll(new RegExp(`(^|[^.\\w$])${name}\\s*(?:\\?\\.)?\\s*\\[\\s*([A-Za-z_$][\\w$]*)\\s*\\]`, 'g'))) {
      const idx = m[2]
      const items = dynamicItemsAt(text, idx, m.index)
      if (!items.length) problems.push(`动态下标 ${name}[${idx}] 回溯不到字面量数组`);
      else for (const field of items) reads.push({ kind, field, where: `${name}[${idx}] → ${field}` })
    }
    // fix10 N1：Object.entries/values(别名) 展开全部字段 → problem；Object.assign(目标, 别名) 整拷 → problem。
    for (const m of text.matchAll(new RegExp(String.raw`\bObject\.(entries|values)\(\s*${name}\s*\)`, 'g'))) {
      problems.push(`${name} 整体逃逸：Object.${m[1]}(${name}) 展开全部字段，静态无法逐字段核对`)
    }
    for (const m of text.matchAll(new RegExp(String.raw`\bObject\.assign\(\s*[A-Za-z_$][\w$]*\s*,\s*${name}\b`, 'g'))) {
      problems.push(`${name} 整体逃逸：Object.assign(目标, ${name}) 整对象拷贝，静态无法逐字段核对`)
    }
    // fix10 N1：Reflect.get(别名, '字面量字段') 记字段读；属性名非字面量 → problem。
    for (const m of text.matchAll(new RegExp(String.raw`\bReflect\.get\(\s*${name}\s*,\s*(['"])([A-Za-z_$][\w$]*)\1\s*\)`, 'g'))) {
      reads.push({ kind, field: m[2], where: `Reflect.get(${name}, '${m[2]}')` })
    }
    for (const m of text.matchAll(new RegExp(String.raw`\bReflect\.get\(\s*${name}\s*,\s*([^\s'"])`, 'g'))) {
      problems.push(`Reflect.get(${name}, …) 属性名非字面量，静态无法核对`)
    }
  }

  // 2b) fix10 N1：解构参数函数被以别名调用时，参数里的字段就是入参字段读。
  const paramFns = new Map() // name -> [{ fields }]
  const addFn = (name, pattern) => {
    const list = paramFns.get(name) || []
    list.push(bindingFields(pattern))
    paramFns.set(name, list)
  }
  for (const m of source.matchAll(new RegExp(String.raw`\bfunction\s+([A-Za-z_$][\w$]*)\s*\(\s*\{`, 'g'))) {
    const open = m.index + m[0].length - 1
    const close = pairEnd(source, open)
    if (close > 0) addFn(m[1], source.slice(open + 1, close))
  }
  for (const m of source.matchAll(new RegExp(String.raw`\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?\(\s*\{`, 'g'))) {
    const open = m.index + m[0].length - 1
    const close = pairEnd(source, open)
    if (close > 0 && /^\s*\)\s*=>/.test(source.slice(close + 1))) addFn(m[1], source.slice(open + 1, close))
  }
  for (const [fnName, list] of paramFns) {
    for (const m of source.matchAll(new RegExp(String.raw`\b${fnName}\s*\(([^()]*)\)`, 'g'))) {
      const first = splitTop(m[1])[0].trim()
      if (!aliases.has(first)) continue
      const kind = aliases.get(first)
      for (const bound of list) {
        for (const field of bound.fields) reads.push({ kind, field, where: `参数解构 ${fnName}({ ${field} })` })
      }
    }
  }
  // 匿名箭头 IIFE 形参解构：(({ text }) => …)(payload)。
  for (const m of source.matchAll(new RegExp(String.raw`\(\s*\(\s*\{`, 'g'))) {
    const open = m.index + m[0].length - 1
    const close = pairEnd(source, open)
    if (close < 0 || !/^\s*\)\s*=>/.test(source.slice(close + 1))) continue
    const outerClose = pairEnd(source, m.index)
    if (outerClose < 0) continue
    const call = source.slice(outerClose + 1).match(new RegExp(String.raw`^\s*\(\s*([A-Za-z_$][\w$]*)\s*\)`, ''))
    if (!call || !aliases.has(call[1])) continue
    const kind = aliases.get(call[1])
    for (const field of bindingFields(source.slice(open + 1, close)).fields) {
      reads.push({ kind, field, where: `箭头参数解构 ((${call[1]}) => ${field})` })
    }
  }
  return { reads, problems }
}

function scanFile(file) {
  const raw = readFileSync(join(ROOT, file), 'utf8')
  return scanReads(keptSource(file, raw))
}

test('F10/N5 扫描面：适配器、网关、工具内联执行器、分享投递、审批入口全在范围', () => {
  assert.ok(FILES.includes('lib/gateway/index.mjs'))
  assert.ok(FILES.includes('lib/adapters/bili-write/executors.mjs'))
  assert.ok(FILES.includes('lib/adapters/douyin-write.mjs'))
  assert.ok(FILES.includes('lib/tools/index.mjs'))
  assert.ok(FILES.includes('lib/sharecenter/index.mjs'))
  assert.ok(FILES.includes('lib/jobs/approve.mjs'))
  assert.ok(FILES.length >= 15, `扫描文件太少：${FILES.length}`)

  // 防扫描规则本身坏掉：已知读取点必须能命中。
  const executors = scanFile('lib/adapters/bili-write/executors.mjs')
  assert.ok(executors.reads.filter((r) => r.kind === 'payload').length >= 5, 'payload 扫描规则没命中执行器')
  assert.ok(executors.reads.filter((r) => r.kind === 'target').length >= 3, 'target 扫描规则没命中执行器')
  const douyin = scanFile('lib/adapters/douyin-write.mjs')
  assert.ok(douyin.reads.some((r) => r.kind === 'payload' && r.field === 'mentionUsers'), '抖音动态下标 payload[k] 没回溯到 mentionUsers')
  assert.ok(douyin.reads.some((r) => r.kind === 'payload' && r.field === 'atUsers'), '抖音动态下标 payload[k] 没回溯到 atUsers')
  const gateway = scanFile('lib/gateway/index.mjs')
  assert.ok(gateway.reads.filter((r) => r.kind === 'payload').length >= 5, '网关 payload 别名扫描没命中')
  assert.ok(gateway.reads.some((r) => r.kind === 'target' && r.field === 'talkerId'), '网关 locatorOf 的 t 别名没命中')
  const tools = scanFile('lib/tools/index.mjs')
  assert.ok(tools.reads.some((r) => r.kind === 'payload' && r.field === 'element'), '工具内联 share/dm 执行器 payload.element 没命中')
  assert.ok(tools.reads.some((r) => r.kind === 'target' && r.field === 'chatId'), '工具内联执行器 target.chatId 没命中')
})

test('F10/N5 扫描器自检：直接点读/方括号/解构/别名/动态字面量都识别；未知动态下标必须报问题', () => {
  const sample = [
    'const a = payload.text',
    'const b = payload?.title',
    'const c = payload[\'element\']',
    'const { content, message: msg } = payload',
    'const p = isPlainObject(payload) ? payload : {}',
    'const d = p.coins',
    'const e = payload.count',
    'const f = target.bvid',
    'const t = target && typeof target === \'object\' ? target : {}',
    'const g = t.chatId',
    'const job = { payload: { hidden: 1 } }',
    'const h = job.payload.hidden',
    'for (const key of [\'text\', \'message\']) { const v = payload[key] }',
    'const list = [\'at\', \'mentionUsers\']',
    'list.some((k) => payload[k] !== undefined)',
  ].join('\n')
  const res = scanReads(sample)
  const fields = new Set(res.reads.map((r) => `${r.kind}.${r.field}`))
  assert.equal(res.problems.length, 0, JSON.stringify(res.problems))
  for (const want of ['payload.text', 'payload.title', 'payload.element', 'payload.content', 'payload.message', 'payload.coins', 'payload.count', 'target.bvid', 'target.chatId', 'payload.at', 'payload.mentionUsers']) {
    assert.ok(fields.has(want), `扫描器漏了 ${want}；实际：${[...fields].join('、')}`)
  }
  assert.equal(fields.has('payload.hidden'), false, 'job.payload.hidden 是属性链，不是执行器入参')
  const bad = scanReads('const k = unknownArray.map((x) => x.some((y) => y))\nconst v = payload[k]')
  assert.ok(bad.problems.length > 0, '回溯不到字面量数组的动态下标必须报问题')
})

test('F10/N5 执行器读取的 payload 字段都在 EXEC_PAYLOAD_FIELDS 里（含工具内联执行器与网关组装）', () => {
  const allowed = new Set(EXEC_PAYLOAD_FIELDS)
  const problems = []
  const dynamicProblems = []
  for (const file of FILES) {
    if (NONE_EXEC_FILES.has(file)) continue
    const res = scanFile(file)
    for (const p of res.problems) dynamicProblems.push(`${file}: ${p}`)
    for (const r of res.reads) {
      if (r.kind !== 'payload') continue
      if (!allowed.has(r.field)) problems.push(`${file}: payload.${r.field}（${r.where}）`)
    }
  }
  assert.deepEqual(dynamicProblems, [], `存在回溯不到字面量数组的动态读取：${dynamicProblems.join('、')}`)
  assert.deepEqual(problems, [], `执行器读取了 exec 视图不会保留的 payload 字段：${problems.join('、')}`)
})

test('F10/N5 执行器读取的 target 字段都在 EXEC_TARGET_FIELDS 里（含工具内联执行器与网关组装）', () => {
  const allowed = new Set(EXEC_TARGET_FIELDS)
  const problems = []
  for (const file of FILES) {
    if (NONE_EXEC_FILES.has(file)) continue
    const res = scanFile(file)
    for (const r of res.reads) {
      if (r.kind !== 'target') continue
      if (!allowed.has(r.field)) problems.push(`${file}: target.${r.field}（${r.where}）`)
    }
  }
  assert.deepEqual(problems, [], `执行器读取了 exec 视图不会保留的 target 字段：${problems.join('、')}`)
})

test('fix10 F10/N1 扫描器对抗：verify8 §5 N1 的 11 种漏报写法（嵌套解构/整对象展开/entries/assign/参数解构/Reflect.get/isPlainObject 根/单行/默认值）不再漏', () => {
  const has = (res, kind, field) => res.reads.some((r) => r.kind === kind && (r.field === field || r.field.startsWith(field + '.')))
  const cases = [
    // 1. 嵌套解构
    ['嵌套解构', 'function run(payload) {\n  const { a: { b } } = payload\n  return b\n}', (r) => has(r, 'payload', 'a') && r.reads.some((x) => x.field === 'a.b')],
    // 2. 整对象展开
    ['整对象展开别名', 'function run(payload) {\n  const all = { ...payload }\n  return all.note\n}', (r) => has(r, 'payload', 'note')],
    // 3. Object.entries / Object.values
    ['Object.entries/values 整体逃逸', 'const a = Object.entries(payload)\nconst b = Object.values(payload)', (r) => r.problems.some((p) => p.includes('Object.entries')) && r.problems.some((p) => p.includes('Object.values'))],
    // 4. Object.assign（语句整体逃逸 + 返回值别名）
    ['Object.assign 语句逃逸', 'function run(payload, box) {\n  Object.assign(box, payload)\n  return box.note\n}', (r) => r.problems.some((p) => p.includes('Object.assign'))],
    ['Object.assign 返回值别名', 'function run(payload) {\n  const box = Object.assign({}, payload)\n  return box.note\n}', (r) => has(r, 'payload', 'note')],
    // 5. 函数参数解构
    ['函数参数解构调用', 'function take({ text }) {\n  return text\n}\nconst x = take(payload)', (r) => has(r, 'payload', 'text')],
    // 6. 箭头参数解构（具名 + 立即调用）
    ['箭头参数解构调用', 'const f = ({ element }) => element\nconst out = f(payload)', (r) => has(r, 'payload', 'element')],
    ['箭头参数解构立即调用', 'const out = (({ title }) => title)(payload)', (r) => has(r, 'payload', 'title')],
    // 7. Reflect.get
    ['Reflect.get 字面量属性', 'const t = Reflect.get(payload, "text")\nconst k = Reflect.get(payload, keyName)', (r) => has(r, 'payload', 'text') && r.problems.some((p) => p.includes('Reflect.get'))],
    // 8. isPlainObject(intent.payload) 根别名
    ['isPlainObject(intent.payload) 根别名', 'function run(intent) {\n  const p = isPlainObject(intent.payload) ? intent.payload : {}\n  return p.note\n}', (r) => has(r, 'payload', 'note')],
    ['isPlainObject(intent.target) 根别名', 'function run(intent) {\n  const p = isPlainObject(intent.target) ? intent.target : {}\n  return p.chatId\n}', (r) => has(r, 'target', 'chatId')],
    // 9. 单行内解构后跟其它语句
    ['单行解构后跟语句', 'function run(payload, x) {\n  if (x) { const { note } = payload; use(note) }\n}', (r) => has(r, 'payload', 'note')],
    // 10. 解构默认值
    ['解构默认值', "function run(payload) {\n  const { text = '' } = payload\n  return text\n}", (r) => has(r, 'payload', 'text') && !r.reads.some((x) => x.field.includes('='))],
    ['嵌套解构默认值', "function run(payload) {\n  const { a: { b = 1 } = {} } = payload\n  return b\n}", (r) => has(r, 'payload', 'a')],
    // 11. 多声明一行时解构右值截断
    ['多声明一行', 'function run(payload) {\n  const { text } = payload, other = 1\n  return text\n}', (r) => has(r, 'payload', 'text')],
  ]
  for (const [label, source, check] of cases) {
    const res = scanReads(source)
    assert.ok(check(res), `${label} 应被扫描器识别；reads=${JSON.stringify(res.reads.map((r) => `${r.kind}.${r.field}`))} problems=${JSON.stringify(res.problems)}`)
  }
  // 作用域：对象展开别名只在其所在块内生效，别的函数里同名变量不误报。
  const scoped = scanReads('function a(target) {\n  const out = { ...target }\n  return out.url\n}\nfunction b() {\n  const out = { role: 1 }\n  return out.role\n}')
  assert.ok(scoped.reads.some((r) => r.kind === 'target' && r.field === 'url'))
  assert.equal(scoped.reads.some((r) => r.field === 'role'), false, '同名 out 在别的函数里不应误报')
})
