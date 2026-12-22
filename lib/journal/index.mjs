/**
 * 冲浪日记与浏览历史（归属：journal，W10；D01/E08）。
 * 只有真实 view 才 record；preview（试读）绝不写历史、不占额度、不通知。
 * 记录按 robotKey + accountId 隔离存 fish.json history/diary；换号后旧记录不可见。
 * 日记输出给主人或授权群友的内容按 policy 过滤（群内只含可核实公开的视频）；
 * 本模块只负责保存 `publicOnly`（严格正向公开证据）与输出数据，不做角色过滤。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/journal.ts（Entry/审查记录/去重/200 条上限）
 * 许可：CC BY-NC-SA 4.0（见 THIRD_PARTY 与 NOTICE）。改动：改为经 W2 store 写
 * `history` / `diary` 命名空间；按 robotKey + accountId 分桶隔离；新增 invalid 标记与
 * publicOnly 字段；不直接读写文件。
 */
import { FishError, ERROR_CODES } from '../core/errors.mjs'
import { stableKey, newId } from '../core/ids.mjs'
import { redactText } from '../notify/redact.mjs'

const SITES = new Set(['bili', 'douyin'])
const TRIGGERS = new Set(['auto', 'manual', 'dm'])
const HISTORY_PER_SCOPE = 200
const DIARY_MAX = 500
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

const invalid = (message) => new FishError(ERROR_CODES.INVALID_INPUT, message)

function clean(value, max) {
  if (value === undefined || value === null) return ''
  return String(value)
    .replace(CONTROL_RE, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
    .slice(0, max)
}

function cleanList(value, maxItems, maxLen) {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    const text = redactText(clean(item, maxLen))
    if (text && !out.includes(text)) out.push(text)
    if (out.length >= maxItems) break
  }
  return out
}

function scopeKeyOf(robotKey, accountId) {
  return stableKey('journal', robotKey, accountId)
}

function clone(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** 校验并规范视频链接；返回 { site, videoId, part, url, key }。 */
export function normalizeVideoRef(site, rawUrl, opts = {}) {
  if (!SITES.has(site)) throw invalid('站点只能是 bili 或 douyin')
  let url
  try {
    url = new URL(String(rawUrl || ''))
  } catch {
    throw invalid('视频链接无效')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw invalid('视频链接必须是 http(s)')
  const host = url.hostname.toLowerCase().replace(/\.$/, '')
  const hint = clean(opts.videoId, 64)

  if (site === 'bili') {
    if (!/(^|\.)bilibili\.com$/.test(host) && !/(^|\.)b23\.tv$/.test(host)) {
      throw invalid('链接不是 B 站视频地址')
    }
    let bvid = ''
    let aid = ''
    if (/^BV[0-9A-Za-z]{10}$/.test(hint)) bvid = hint
    else if (/^av\d+$/i.test(hint)) aid = hint.toLowerCase()
    if (!bvid && !aid) {
      const m = /(BV[0-9A-Za-z]{10})/.exec(url.pathname + url.search)
      if (m) bvid = m[1]
      const av = /\/video\/av(\d+)/i.exec(url.pathname)
      if (!bvid && av) aid = 'av' + av[1]
    }
    const partRaw = Number(opts.part ?? url.searchParams.get('p') ?? 1)
    const part = Number.isSafeInteger(partRaw) && partRaw > 0 ? partRaw : 1
    if (bvid) {
      return {
        site, videoId: bvid, part,
        url: `https://www.bilibili.com/video/${bvid}${part > 1 ? `?p=${part}` : ''}`,
        key: `bili:${bvid}${part > 1 ? `#p${part}` : ''}`,
      }
    }
    if (aid) {
      return {
        site, videoId: aid, part,
        url: `https://www.bilibili.com/video/${aid}${part > 1 ? `?p=${part}` : ''}`,
        key: `bili:${aid}${part > 1 ? `#p${part}` : ''}`,
      }
    }
    // 短链（b23.tv）离线无法解析出 BV，按规范化链接去重
    const norm = `${host}${url.pathname}${url.search}`.replace(/[?#&]spm[_a-z]*=[^&]*/gi, '')
    return { site, videoId: '', part, url: url.toString(), key: `bili-url:${stableKey(norm).slice(0, 24)}` }
  }

  if (!/(^|\.)douyin\.com$/.test(host) && !/(^|\.)iesdouyin\.com$/.test(host)) {
    throw invalid('链接不是抖音视频地址')
  }
  let id = /^\d{5,}$/.test(hint) ? hint : ''
  if (!id) {
    const m = /(?:video|note)\/(\d{5,})/.exec(url.pathname)
    if (m) id = m[1]
    else {
      const modal = url.searchParams.get('modal_id') || url.searchParams.get('vid')
      if (modal && /^\d{5,}$/.test(modal)) id = modal
    }
  }
  if (id) {
    return { site, videoId: id, part: 1, url: `https://www.douyin.com/video/${id}`, key: `douyin:${id}` }
  }
  const norm = `${host}${url.pathname}${url.search}`
  return { site, videoId: '', part: 1, url: url.toString(), key: `douyin-url:${stableKey(norm).slice(0, 24)}` }
}

function normalizeEntry(entry, now) {
  if (!entry || typeof entry !== 'object') throw invalid('日记条目无效')
  // 试读（preview）不是真实观看：防御性拒绝，绝不写历史。
  if (entry.preview === true || entry.trigger === 'preview' || entry.previewOnly === true) {
    throw invalid('试读不计入冲浪日记与历史')
  }
  const robotKey = clean(entry.robotKey, 200)
  const accountId = clean(entry.accountId, 200)
  if (!robotKey) throw invalid('缺少 robotKey')
  if (!accountId) throw invalid('缺少 accountId')
  const site = String(entry.site || '')
  if (!SITES.has(site)) throw invalid('站点只能是 bili 或 douyin')
  const ref = normalizeVideoRef(site, entry.url, { videoId: entry.videoId, part: entry.part })
  const trigger = entry.trigger === undefined ? 'manual' : String(entry.trigger)
  if (!TRIGGERS.has(trigger)) throw invalid('触发方式只能是 auto / manual / dm')
  let at = now
  if (entry.at !== undefined && entry.at !== null) {
    const n = Number(entry.at)
    if (!Number.isFinite(n) || n <= 0) throw invalid('时间戳无效')
    at = Math.floor(n)
  }
  return {
    id: '',
    scopeKey: scopeKeyOf(robotKey, accountId),
    robotKey,
    accountId,
    site,
    videoId: ref.videoId,
    part: ref.part,
    url: redactText(ref.url),
    key: ref.key,
    title: redactText(clean(entry.title, 200)),
    author: redactText(clean(entry.author, 100)),
    summary: redactText(clean(stripPromo(entry.summary), 1000)),
    topics: cleanList(entry.topics, 12, 40),
    trigger,
    at,
    publicOnly: entry.publicOnly === true,
    invalid: false,
    invalidAt: 0,
    invalidReason: '',
  }
}

/** 模型偶尔在摘要尾巴塞推广（站外链接、加微信、公众号…）：整行丢掉，B 站/抖音链接保留。 */
const PROMO_RE = /加微信|加\s*[vV][xX]?[:：]|关注公众号|免费领|点击链接|立即注册|扫码领/
const LINK_RE = /(?:https?:\/\/|www\.)\S+|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:com|cn|me|net|top|xyz|io|cc|vip|ai)\b/gi
export function stripPromo(text) {
  // 按句（。！？换行）切开，只丢带推广的那几句
  return String(text || '')
    .split(/(?<=[。！？!?\n])/)
    .filter((line) => !PROMO_RE.test(line) && !(line.match(LINK_RE) || []).some((u) => !/bilibili\.com|b23\.tv|douyin\.com|iesdouyin\.com/i.test(u)))
    .join('')
    .trim()
}

function isCurrentShape(row) {
  return Boolean(row && typeof row === 'object' && typeof row.id === 'string' && row.id && typeof row.scopeKey === 'string')
}

/**
 * @param {{ store?: any, clock?: any }} [deps]
 */
export function createJournal(deps = {}) {
  const store = deps.store
  const clock = deps.clock || { now: () => Date.now() }
  const nowMs = () => Number(clock.now())

  function ensure(db) {
    if (!Array.isArray(db.diary)) db.diary = []
    if (!db.history || typeof db.history !== 'object') db.history = {}
  }

  function bucketOf(db, scopeKey) {
    const rows = db.history[scopeKey]
    return Array.isArray(rows) ? rows : null
  }

  function mirror(entry, list) {
    if (!list) return
    const idx = list.findIndex((row) => row && row.id === entry.id)
    if (idx >= 0) list.splice(idx, 1)
    list.unshift(clone(entry))
    if (list.length > HISTORY_PER_SCOPE) list.length = HISTORY_PER_SCOPE
  }

  function prune(db) {
    const live = db.diary.filter(isCurrentShape)
    if (live.length <= DIARY_MAX) return
    const drop = live.sort((a, b) => (Number(a.at) || 0) - (Number(b.at) || 0)).slice(0, live.length - DIARY_MAX)
    const dropIds = new Set(drop.map((row) => row.id))
    // 只清理新形状条目；v0.1 旧行留给 W15 迁移处理。
    for (let i = db.diary.length - 1; i >= 0; i--) {
      if (isCurrentShape(db.diary[i]) && dropIds.has(db.diary[i].id)) db.diary.splice(i, 1)
    }
    for (const key of Object.keys(db.history)) {
      const rows = db.history[key]
      if (!Array.isArray(rows)) continue
      db.history[key] = rows.filter((row) => !row || !dropIds.has(row.id))
    }
  }

  // 纯读走 snapshot（不触发 W2 store 的磁盘回写）；没有 snapshot 的桩退回 transact。
  async function read(fn) {
    if (typeof store.snapshot === 'function') return fn(store.snapshot())
    return store.transact(fn)
  }

  return {
    async record(entry) {
      const now = nowMs()
      const fresh = normalizeEntry(entry, now)
      return store.transact((db) => {
        ensure(db)
        const rows = db.diary
        const existing = rows.find((row) => isCurrentShape(row) && row.scopeKey === fresh.scopeKey && row.key === fresh.key)
        if (existing) {
          // 同一账号同一视频再次真实观看：原位更新，保留 id 与 invalid 之后的重置。
          Object.assign(existing, fresh, { id: existing.id })
          const idx = rows.indexOf(existing)
          if (idx >= 0) { rows.splice(idx, 1); rows.push(existing) }
          mirror(existing, bucketOf(db, fresh.scopeKey) || (db.history[fresh.scopeKey] = []))
          return clone(existing)
        }
        const created = { ...fresh, id: newId('jd') }
        rows.push(created)
        const list = bucketOf(db, fresh.scopeKey) || (db.history[fresh.scopeKey] = [])
        mirror(created, list)
        prune(db)
        return clone(created)
      })
    },

    async list(filter = {}) {
      const f = filter && typeof filter === 'object' ? filter : {}
      const accountId = clean(f.accountId, 200)
      if (!accountId) throw invalid('缺少 accountId')
      const robotKey = typeof f.robotKey === 'string' ? clean(f.robotKey, 200) : ''
      const site = f.site === undefined || f.site === null || f.site === '' ? '' : String(f.site)
      if (site && !SITES.has(site)) throw invalid('站点只能是 bili 或 douyin')
      let limit = 20
      if (f.limit !== undefined && f.limit !== null) {
        const n = Number(f.limit)
        if (!Number.isFinite(n)) throw invalid('limit 无效')
        limit = Math.max(0, Math.min(200, Math.floor(n)))
      }
      let since = null
      if (f.since !== undefined && f.since !== null) {
        const n = Number(f.since)
        if (!Number.isFinite(n)) throw invalid('since 无效')
        since = n
      }
      const rows = await read((db) => {
        ensure(db)
        return db.diary.filter((row) => {
          if (!isCurrentShape(row)) return false
          if (row.accountId !== accountId) return false
          if (robotKey && row.robotKey !== robotKey) return false
          if (site && row.site !== site) return false
          if (since !== null && Number(row.at) < since) return false
          return true
        }).map(clone)
      })
      rows.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0))
      return rows.slice(0, limit)
    },

    async get(id) {
      const key = typeof id === 'string' ? id.trim() : ''
      if (!key) return null
      return read((db) => {
        ensure(db)
        const row = db.diary.find((item) => isCurrentShape(item) && item.id === key)
        return row ? clone(row) : null
      })
    },

    async markInvalid(id, reason) {
      const key = typeof id === 'string' ? id.trim() : ''
      if (!key) throw invalid('缺少日记编号')
      const now = nowMs()
      const text = redactText(clean(reason, 200)) || '内容已失效'
      return store.transact((db) => {
        ensure(db)
        const row = db.diary.find((item) => isCurrentShape(item) && item.id === key)
        if (!row) throw new FishError(ERROR_CODES.NOT_FOUND, '日记条目不存在')
        row.invalid = true
        row.invalidAt = now
        row.invalidReason = text
        const list = bucketOf(db, row.scopeKey)
        if (list) {
          const mirrorRow = list.find((item) => item && item.id === key)
          if (mirrorRow) {
            mirrorRow.invalid = true
            mirrorRow.invalidAt = now
            mirrorRow.invalidReason = text
          }
        }
      })
    },
  }
}
