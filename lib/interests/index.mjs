/**
 * 兴趣与话题成长（归属：interests，W8；B05）。
 * 13 个公开基础兴趣 + 四类来源（主人自述、人格专属/学习、临时、探索），
 * 维护曝光/点击/完成/跳过账本、时间衰减与「最近看到/最近喜欢」；
 * 不把隐私聊天写进兴趣；不因一次点击就永久改标签。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/schedule.ts 的 topics()（人格专属优先、
 * 合并去重、单条 80 字、最多 50 条）与 src/browse.ts 的 interests()/近期标题用法，
 * CC BY-NC-SA 4.0（见 THIRD_PARTY 与 NOTICE）。
 * 改动：改为纯 ESM 零依赖；兴趣种子持久化到 fish.json 的 interests 命名空间；
 * 新增四类来源合并、学习分数（interests/scores）与 7 天半衰期、临时话题 TTL、
 * 曝光/完成/跳过反馈账本与「最近看到/最近喜欢」；13 个基础兴趣为 v1 自拟公开分区词
 * （上游只有可配置 topics，没有固化 13 个常量）。
 */
import { FishError, ERROR_CODES } from '../core/errors.mjs'

/** 13 个公开基础兴趣（来源：v1 规划 B05「保留 13 个原兴趣」；上游无固化清单，此处按 B 站/抖音公开分区自拟）。 */
export const BASE_INTERESTS = Object.freeze([
  '游戏',
  '知识科普',
  '科技数码',
  '美食',
  '影视',
  '音乐',
  '动漫',
  '动物萌宠',
  '旅行',
  '生活手工',
  '运动健身',
  '搞笑',
  '时尚美妆',
])

export const INTEREST_SIGNALS = Object.freeze(['click', 'finish', 'skip', 'comment', 'like', 'dislike'])
export const TEMPORARY_TTL_MS = 24 * 60 * 60 * 1000
export const SCORE_HALF_LIFE_MS = 7 * 24 * 60 * 60 * 1000
export const LEARN_THRESHOLD = 1
/** 不感兴趣阈值：真实反馈 dislike(-2) 或多次 skip 后，低于该分数的主题优先跳过。 */
export const DISLIKE_THRESHOLD = -2

const MAX_WORDS = 50
const MAX_WORD_LENGTH = 80
const MAX_RECENT = 20
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u202a-\u202e\u2066-\u2069]/g

/** 反馈权重：曝光只给极小正向（看见不等于喜欢），点击不足以永久改标签（< LEARN_THRESHOLD）。 */
const WEIGHTS = Object.freeze({
  exposure: 0.02,
  click: 0.3,
  finish: 1,
  skip: -0.5,
  comment: 0.5,
  like: 2,
  dislike: -2,
})

const LEDGER_FIELD = Object.freeze({
  exposure: 'exposures',
  click: 'clicks',
  finish: 'finishes',
  skip: 'skips',
  comment: 'comments',
  like: 'likes',
  dislike: 'dislikes',
})

/** @param {string} message */
function invalid(message) {
  return new FishError(ERROR_CODES.INVALID_INPUT, message)
}

function cleanText(value, max) {
  if (value === undefined || value === null) return ''
  return String(value).replace(CONTROL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, max)
}

function cleanWord(value) {
  return cleanText(value, MAX_WORD_LENGTH)
}

function cleanWords(list, max = MAX_WORDS) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const item of list) {
    const word = cleanWord(item)
    if (word && !out.includes(word)) out.push(word)
    if (out.length >= max) break
  }
  return out
}

function finiteTime(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback
}

function round4(value) {
  return Math.round((Number(value) || 0) * 10000) / 10000
}

/** 指数衰减：半衰期 7 天；elapsed<=0 不衰减。 */
export function decayScore(score, elapsedMs) {
  const n = Number(score) || 0
  const elapsed = Number(elapsedMs) || 0
  if (elapsed <= 0) return n
  return n * Math.pow(0.5, elapsed / SCORE_HALF_LIFE_MS)
}

function ensureState(db) {
  if (!db.interests || typeof db.interests !== 'object' || Array.isArray(db.interests)) {
    db.interests = { seeds: [], learned: [] }
  }
  const s = db.interests
  if (!Array.isArray(s.seeds)) s.seeds = []
  if (!Array.isArray(s.learned)) s.learned = []
  if (!Array.isArray(s.temporary)) s.temporary = []
  if (!Array.isArray(s.recentSeen)) s.recentSeen = []
  if (!Array.isArray(s.recentLiked)) s.recentLiked = []
  if (!s.ledger || typeof s.ledger !== 'object' || Array.isArray(s.ledger)) s.ledger = {}
  if (!s.meta || typeof s.meta !== 'object' || Array.isArray(s.meta)) s.meta = {}
  if (!db.scores || typeof db.scores !== 'object' || Array.isArray(db.scores)) db.scores = {}
  return s
}

function scoreAt(db, topic, now) {
  const raw = Number(db.scores[topic])
  if (!Number.isFinite(raw)) return 0
  const at = Number(db.interests.meta?.[topic]?.updatedAt)
  if (!Number.isFinite(at) || at <= 0) return 0
  return decayScore(raw, now - at)
}

function applyScore(db, s, topic, weight, at) {
  const prevAt = Number(s.meta[topic]?.updatedAt)
  const baseAt = Number.isFinite(prevAt) && prevAt > 0 ? Math.max(at, prevAt) : at
  const prev = Number.isFinite(prevAt) && prevAt > 0 ? decayScore(Number(db.scores[topic]) || 0, baseAt - prevAt) : 0
  db.scores[topic] = prev + weight
  s.meta[topic] = { ...(s.meta[topic] || {}), updatedAt: baseAt }
}

function bumpLedger(s, topic, field, at) {
  const row = s.ledger[topic] && typeof s.ledger[topic] === 'object' ? s.ledger[topic] : {}
  row[field] = (Number(row[field]) || 0) + 1
  row.updatedAt = at
  s.ledger[topic] = row
}

function pushRecent(list, item) {
  list.push(item)
  if (list.length > MAX_RECENT) list.splice(0, list.length - MAX_RECENT)
}

/**
 * @param {{ config?: any, store?: any, clock?: any }} [deps]
 * @returns {{
 *   seed: () => Promise<string[]>,
 *   current: (input?: { personaId?: string, now?: number }) => Promise<{ topics: string[], temporary: string[], explore: number }>,
 *   recordExposure: (entry: { topic: string, site?: string, url?: string, at?: number }) => Promise<any>,
 *   recordFeedback: (entry: { topic: string, signal: string, weight?: number, at?: number }) => Promise<any>,
 *   setTemporary: (words: string[], opts?: { ttlMs?: number, at?: number }) => Promise<string[]>,
 *   scores: () => Promise<Record<string, number>>,
 * }}
 */
export function createInterests(deps = {}) {
  const config = deps.config || {}
  const clock = deps.clock || { now: () => Date.now() }
  const store = deps.store

  function requireStore(where) {
    if (!store || typeof store.transact !== 'function') {
      throw new FishError(ERROR_CODES.NOT_CONFIGURED, `兴趣存储不可用：${where}`)
    }
  }

  return {
    /** 首次播种 13 个公开基础兴趣（幂等，不覆盖已有种子）。 */
    async seed() {
      requireStore('interests.seed')
      return store.transact((db) => {
        const s = ensureState(db)
        if (!cleanWords(s.seeds).length) s.seeds = [...BASE_INTERESTS]
        return [...s.seeds]
      })
    },

    /**
     * 当前话题：临时（未过期）→ 人格专属 → 主人自述 → 13 基础（或已播种种子）→ 学得话题（分数衰减后 ≥1）。
     * explore 为探索新话题的候选占比（0–100）；explorePool 为未被当前关注覆盖的基础话题。
     */
    async current(input = {}) {
      requireStore('interests.current')
      const now = finiteTime(input.now, clock.now())
      const personaId = cleanText(input.personaId, 80)
      return store.transact((db) => {
        const s = ensureState(db)
        const before = s.temporary.length
        s.temporary = s.temporary.filter((t) => t && cleanWord(t.word) && Number(t.expiresAt) > now)
        if (s.temporary.length !== before) {
          // 过期清理后只保留 word/at/expiresAt 字段的形状
          s.temporary = s.temporary.map((t) => ({ word: cleanWord(t.word), at: Number(t.at) || 0, expiresAt: Number(t.expiresAt) || 0 }))
        }
        const owner = cleanWords(config.interests)
        const persona = cleanWords(config.personaInterests && typeof config.personaInterests === 'object' ? config.personaInterests[personaId] : [])
        const seeded = cleanWords(s.seeds)
        const base = seeded.length ? seeded : [...BASE_INTERESTS]
        const learned = Object.keys(db.scores)
          .map((topic) => ({ topic, score: scoreAt(db, topic, now) }))
          .filter((row) => row.topic && row.score >= LEARN_THRESHOLD)
          .sort((a, b) => b.score - a.score || (a.topic < b.topic ? -1 : a.topic > b.topic ? 1 : 0))
          .map((row) => row.topic)
          .slice(0, 5)
        s.learned = learned
        const temporary = s.temporary.map((t) => t.word)
        const topics = cleanWords([...temporary, ...persona, ...owner, ...base, ...learned], MAX_WORDS)
        const focus = new Set([...persona, ...owner, ...temporary, ...learned])
        const explorePool = cleanWords(BASE_INTERESTS.filter((topic) => !focus.has(topic)))
        const percent = Number(config.explorePercent)
        const explore = Math.min(100, Math.max(0, Math.round(Number.isFinite(percent) ? percent : 20)))
        return {
          topics,
          temporary,
          explore,
          explorePool,
          sources: { temporary, self: persona, owner, base, learned },
          recentSeen: Array.isArray(s.recentSeen) ? s.recentSeen.slice(-MAX_RECENT) : [],
          recentLiked: Array.isArray(s.recentLiked) ? s.recentLiked.slice(-MAX_RECENT) : [],
        }
      })
    },

    /** 曝光账本：记一次「看到」并写入最近看到（分数只加 0.02，避免把曝光当喜欢）。 */
    async recordExposure(entry = {}) {
      requireStore('interests.recordExposure')
      const topic = cleanWord(entry.topic)
      if (!topic) throw invalid('曝光记录缺少话题')
      const at = finiteTime(entry.at, clock.now())
      return store.transact((db) => {
        const s = ensureState(db)
        bumpLedger(s, topic, LEDGER_FIELD.exposure, at)
        pushRecent(s.recentSeen, {
          topic,
          site: cleanText(entry.site, 20),
          url: cleanText(entry.url, 400),
          at,
        })
        applyScore(db, s, topic, WEIGHTS.exposure, at)
        return { topic, score: round4(scoreAt(db, topic, at)) }
      })
    },

    /** 反馈账本：click/finish/skip/comment/like/dislike；先按半衰期衰减旧分再加权重。 */
    async recordFeedback(entry = {}) {
      requireStore('interests.recordFeedback')
      const topic = cleanWord(entry.topic)
      if (!topic) throw invalid('反馈记录缺少话题')
      const signal = cleanText(entry.signal, 20).toLowerCase()
      if (!INTEREST_SIGNALS.includes(signal)) throw invalid('兴趣反馈类型只能是 click/finish/skip/comment/like/dislike')
      const custom = Number(entry.weight)
      const weight = Number.isFinite(custom) ? custom : WEIGHTS[signal]
      const at = finiteTime(entry.at, clock.now())
      return store.transact((db) => {
        const s = ensureState(db)
        bumpLedger(s, topic, LEDGER_FIELD[signal], at)
        if (signal === 'like') pushRecent(s.recentLiked, { topic, at })
        applyScore(db, s, topic, weight, at)
        return { topic, signal, score: round4(scoreAt(db, topic, at)) }
      })
    },

    /** 设置临时话题（整体替换）；默认 24 小时过期，[] 清空。 */
    async setTemporary(words, opts = {}) {
      requireStore('interests.setTemporary')
      const list = cleanWords(words)
      const at = finiteTime(opts.at, clock.now())
      const ttl = Number(opts.ttlMs)
      const ttlMs = Number.isFinite(ttl) && ttl > 0 ? ttl : TEMPORARY_TTL_MS
      return store.transact((db) => {
        const s = ensureState(db)
        s.temporary = list.map((word) => ({ word, at, expiresAt: at + ttlMs }))
        return list
      })
    },

    /** 当前（按 now 衰减后的）兴趣分数；只读，不落盘。 */
    async scores() {
      requireStore('interests.scores')
      const snap = typeof store.load === 'function' ? await store.load() : store.snapshot()
      const db = snap && typeof snap === 'object' ? snap : {}
      const s = ensureState(db)
      const now = clock.now()
      const out = {}
      for (const topic of Object.keys(db.scores || {})) {
        out[topic] = round4(scoreAt({ ...db, interests: s }, topic, now))
      }
      return out
    },
  }
}
