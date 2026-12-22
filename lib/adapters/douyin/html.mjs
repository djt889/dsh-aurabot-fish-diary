/**
 * 极简 HTML 树解析 + CSS 子集选择器（归属：adapters/douyin-read，W6；零依赖）。
 *
 * 只服务于抖音只读解析：把平台返回的静态 HTML 变成可查询的树，让「DOM 兜底」解析函数
 * 在 Node 里对固定 HTML 夹具可测，不需要启动浏览器。
 * 支持：tag、#id、.class、[attr]、[attr="v"]、[attr*="v"]、[attr^="v"]、[attr$="v"]、[attr~="v"]，
 *       复合选择器、后代选择器（空格）、逗号列表。不支持伪类/子代组合器。
 */

const VOID_TAGS = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'param', 'source', 'track', 'wbr',
])
const RAW_TAGS = new Set(['script', 'style'])
const BLOCK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt', 'fieldset', 'figcaption', 'figure',
  'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre',
  'section', 'table', 'tbody', 'thead', 'tr', 'td', 'th', 'ul', 'title', 'br',
])
const MAX_HTML_BYTES = 12 * 1024 * 1024
const MAX_TEXT_NODE = 4 * 1024 * 1024

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ensp: ' ', emsp: ' ', middot: '·',
  hellip: '…', mdash: '—', ndash: '–', laquo: '«', raquo: '»', ldquo: '“', rdquo: '”', lsquo: '‘', rsquo: '’',
}

/** 解码常见 HTML 实体（数值实体任意，命名实体只收常见项）。 */
export function decodeEntities(text) {
  return String(text ?? '').replace(/&(#x[0-9a-fA-F]+|#\d+|[a-zA-Z][a-zA-Z0-9]+);/g, (m, e) => {
    if (e[0] === '#') {
      const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10)
      if (!Number.isFinite(code) || code <= 0 || code > 0x10ffff) return m
      try { return String.fromCodePoint(code) } catch { return m }
    }
    return Object.prototype.hasOwnProperty.call(NAMED_ENTITIES, e) ? NAMED_ENTITIES[e] : m
  })
}

function parseAttrs(text) {
  const attrs = Object.create(null)
  const re = /([^\s=/>"']+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g
  let m
  while ((m = re.exec(text))) {
    const name = m[1].toLowerCase()
    const value = m[2] ?? m[3] ?? m[4] ?? ''
    if (!(name in attrs)) attrs[name] = decodeEntities(value)
  }
  return attrs
}

/** 找到标签结束的 `>`（跳过引号里的内容）。 */
function findTagEnd(html, from) {
  let quote = 0
  const limit = Math.min(html.length, from + 16000)
  for (let i = from; i < limit; i++) {
    const c = html.charCodeAt(i)
    if (quote) {
      if (c === quote) quote = 0
      continue
    }
    if (c === 34 || c === 39) { quote = c; continue }
    if (c === 62) return i
  }
  return -1
}

function makeTextNode(parent, raw, decode) {
  return { tag: '#text', text: decode ? decodeEntities(raw) : raw, children: [], attrs: null, parent }
}

/**
 * 解析 HTML 字符串为树。容错：未闭合标签在遇到匹配的祖先时关闭；孤立 `<` 当文本。
 * @param {string} input
 * @returns {{tag:'#root', attrs:null, children:any[], parent:null}}
 */
export function parseHtml(input) {
  let html = String(input ?? '')
  if (html.length > MAX_HTML_BYTES) html = html.slice(0, MAX_HTML_BYTES)
  const root = { tag: '#root', attrs: null, children: [], parent: null }
  const stack = [root]
  const top = () => stack[stack.length - 1]
  let i = 0
  const n = html.length
  while (i < n) {
    const lt = html.indexOf('<', i)
    if (lt < 0) {
      const text = html.slice(i)
      if (text) top().children.push(makeTextNode(top(), text, !RAW_TAGS.has(top().tag)))
      break
    }
    if (lt > i) {
      const text = html.slice(i, lt)
      top().children.push(makeTextNode(top(), text, !RAW_TAGS.has(top().tag)))
    }
    if (html.startsWith('<!--', lt)) {
      const end = html.indexOf('-->', lt + 4)
      i = end < 0 ? n : end + 3
      continue
    }
    if (html[lt + 1] === '!' || html[lt + 1] === '?') {
      const end = html.indexOf('>', lt + 2)
      i = end < 0 ? n : end + 1
      continue
    }
    const head = html.slice(lt, Math.min(n, lt + 80))
    const m = /^<(\/?)([a-zA-Z][\w:-]*)/.exec(head)
    if (!m) {
      top().children.push(makeTextNode(top(), '<', true))
      i = lt + 1
      continue
    }
    const closing = m[1] === '/'
    const tag = m[2].toLowerCase()
    const gt = findTagEnd(html, lt + 1 + m[1].length + m[2].length)
    if (gt < 0) {
      // 标签一直没闭合：剩余内容当纯文本，避免死循环。
      top().children.push(makeTextNode(top(), html.slice(lt), true))
      break
    }
    const attrText = html.slice(lt + 1 + m[1].length + m[2].length, gt)
    if (closing) {
      for (let k = stack.length - 1; k >= 1; k--) {
        if (stack[k].tag === tag) { stack.length = k; break }
      }
      i = gt + 1
      continue
    }
    const node = { tag, attrs: parseAttrs(attrText), children: [], parent: top() }
    top().children.push(node)
    i = gt + 1
    const selfClosing = /\/\s*$/.test(attrText) || VOID_TAGS.has(tag)
    if (selfClosing) continue
    if (RAW_TAGS.has(tag)) {
      const re = new RegExp(`</${tag}\\s*>`, 'ig')
      re.lastIndex = i
      const endMatch = re.exec(html)
      const end = endMatch ? endMatch.index : n
      if (end > i) {
        const raw = html.slice(i, Math.min(end, i + MAX_TEXT_NODE))
        node.children.push({ tag: '#text', text: raw, children: [], attrs: null, parent: node })
      }
      i = endMatch ? endMatch.index + endMatch[0].length : n
      continue
    }
    // script/style/title 之外的普通元素入栈；但遇到明显不配对的区块标签由上面的 closing 逻辑兜底。
    stack.push(node)
  }
  return root
}

/** 元素/文本节点的纯文本内容（script/style 返回源码原文，不用于对外输出）。 */
export function textOf(node) {
  if (!node) return ''
  if (node.tag === '#text') return node.text
  let out = ''
  for (const child of node.children || []) out += textOf(child)
  return out
}

/** 折叠空白后的文本（近似 innerText 的单行形式）。 */
export function collapsedText(node) {
  return textOf(node).replace(/\u00a0/g, ' ').replace(/\s+/g, ' ').trim()
}

/**
 * 按元素边界切行（近似 innerText 的多行形式，但对每个元素都断行）：
 * 既兼容「块级元素一行」，也兼容「一排 inline span 各是一个字段」的卡片/计数布局。
 */
export function linesOf(node) {
  const parts = []
  const walk = (n) => {
    if (!n) return
    if (n.tag === '#text') { parts.push(n.text); return }
    if (n.tag === 'script' || n.tag === 'style') return
    const breakable = n.tag !== '#root'
    if (breakable) parts.push('\n')
    for (const child of n.children || []) walk(child)
    if (breakable) parts.push('\n')
  }
  walk(node)
  return parts.join('')
    .replace(/\u00a0/g, ' ')
    .split(/\r?\n/)
    .map((line) => line.replace(/[ \t\f\v]+/g, ' ').trim())
    .filter(Boolean)
}

// ---------- CSS 子集 ----------

const compoundCache = new Map()
const COMPOUND_PART_RE = /([a-zA-Z][\w-]*|\*)|#([\w-]+)|\.([\w-]+)|\[([\w-]+)(?:(\*?=|\^=|\$=|~=|\|=)(?:"([^"]*)"|'([^']*)'|([^\]\s]+)))?\]/y

function parseCompound(text) {
  if (compoundCache.has(text)) return compoundCache.get(text)
  const parts = []
  COMPOUND_PART_RE.lastIndex = 0
  let idx = 0
  while (idx < text.length) {
    COMPOUND_PART_RE.lastIndex = idx
    const m = COMPOUND_PART_RE.exec(text)
    if (!m || m.index !== idx) { parts.length = 0; break }
    if (m[1]) parts.push({ type: 'tag', value: m[1].toLowerCase() })
    else if (m[2]) parts.push({ type: 'id', value: m[2] })
    else if (m[3]) parts.push({ type: 'class', value: m[3] })
    else if (m[4]) parts.push({ type: 'attr', name: m[4].toLowerCase(), op: m[5] || null, value: m[6] ?? m[7] ?? m[8] ?? null })
    idx = COMPOUND_PART_RE.lastIndex
  }
  compoundCache.set(text, parts)
  return parts
}

const selectorCache = new Map()

function parseSelector(selector) {
  if (selectorCache.has(selector)) return selectorCache.get(selector)
  const groups = []
  for (const rawGroup of String(selector).split(',')) {
    const group = rawGroup.trim()
    if (!group) continue
    const compounds = group.split(/\s+/).map(parseCompound).filter((c) => c.length > 0)
    if (compounds.length) groups.push(compounds)
  }
  selectorCache.set(selector, groups)
  return groups
}

function matchCompound(node, parts) {
  if (!node || node.tag === '#text' || node.tag === '#root') return false
  for (const part of parts) {
    if (part.type === 'tag') {
      if (part.value !== '*' && node.tag !== part.value) return false
    } else if (part.type === 'id') {
      if (node.attrs.id !== part.value) return false
    } else if (part.type === 'class') {
      const cls = node.attrs.class
      if (!cls || !cls.split(/\s+/).includes(part.value)) return false
    } else if (part.type === 'attr') {
      const has = Object.prototype.hasOwnProperty.call(node.attrs, part.name)
      if (!has) return false
      if (part.op !== null) {
        const v = node.attrs[part.name] ?? ''
        if (v === '') return false
        const want = part.value ?? ''
        if (part.op === '=' && v !== want) return false
        if (part.op === '*=' && !v.includes(want)) return false
        if (part.op === '^=' && !v.startsWith(want)) return false
        if (part.op === '$=' && !v.endsWith(want)) return false
        if (part.op === '~=' && !v.split(/\s+/).includes(want)) return false
        if (part.op === '|=' && v !== want && !v.startsWith(want + '-')) return false
      }
    }
  }
  return true
}

function matchesChain(node, compounds, idx) {
  if (!matchCompound(node, compounds[idx])) return false
  if (idx === 0) return true
  for (let p = node.parent; p && p.tag !== '#root'; p = p.parent) {
    if (matchesChain(p, compounds, idx - 1)) return true
  }
  return false
}

function matchesAny(node, groups) {
  for (const compounds of groups) {
    if (matchesChain(node, compounds, compounds.length - 1)) return true
  }
  return false
}

/** 按文档顺序返回所有匹配元素。 */
export function queryAll(root, selector) {
  const groups = parseSelector(selector)
  const out = []
  if (!root || !groups.length) return out
  const walk = (node) => {
    for (const child of node.children || []) {
      if (child.tag === '#text') continue
      if (matchesAny(child, groups)) out.push(child)
      walk(child)
    }
  }
  walk(root)
  return out
}

/** 第一个匹配元素；找不到返回 null。 */
export function query(root, selector) {
  const groups = parseSelector(selector)
  if (!root || !groups.length) return null
  let found = null
  const walk = (node) => {
    if (found) return
    for (const child of node.children || []) {
      if (found) return
      if (child.tag === '#text') continue
      if (matchesAny(child, groups)) { found = child; return }
      walk(child)
    }
  }
  walk(root)
  return found
}

/** 元素/文本属性读取（大小写不敏感）。 */
export function attrOf(node, name) {
  if (!node || !node.attrs) return null
  const key = String(name).toLowerCase()
  return Object.prototype.hasOwnProperty.call(node.attrs, key) ? node.attrs[key] : null
}

/** 合并多段选择器的文本（用于「先试主选择器、没有再试备选」）。 */
export function firstText(root, selectors, { max = 600 } = {}) {
  for (const sel of [].concat(selectors)) {
    const node = query(root, sel)
    if (node) {
      const t = collapsedText(node)
      if (t) return t.slice(0, max)
    }
  }
  return null
}

/** 合并多段选择器的属性（如 meta content）。 */
export function firstAttr(root, selectors, attr, { max = 1000 } = {}) {
  for (const sel of [].concat(selectors)) {
    const node = query(root, sel)
    if (node) {
      const v = attrOf(node, attr)
      if (v !== null && String(v).trim()) return String(v).trim().slice(0, max)
    }
  }
  return null
}
