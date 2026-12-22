/**
 * fish.json v2 存储（归属：store，W2）。
 *
 * 结构由 emptyFishV2() 固定；一个顶层命名空间只有一个写者模块：
 *   meta/migrations → W15；accounts → W1；identities/memory/usage → W3；
 *   jobs → W4（经 gateway 间接写）；schedule/interests → W8；
 *   diary/history/shares/seen → W10；frames → W7；social → W11；notices/fallbacks → W13。
 * 任何写者只能通过 store.transact(db => ...) 修改自己的命名空间；不得整文件覆盖，
 * 不得把 cookie、token、私信原文、媒体二进制写进 fish.json。
 * 迁移：v0.1 文件没有 version 字段（视为 1），迁移只补齐默认命名空间并保留旧键值。
 *
 * 实现自写（W2），不改写上游代码；参考 vendor/bilibili-browse-64e30a7/src/journal.ts
 * 的「单文件 JSON + 控制文件」与 src/migration.ts 的「先备份再接管」思路，按架构 §7 重写为：
 * 串行事务队列、深拷贝副本提交、tmp+rename、旧版首次读取自动备份后回写 v2。
 */
import { constants, copyFileSync, chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { ERROR_CODES, FishError } from '../core/errors.mjs'
import { writeJsonAtomic } from '../core/jsonfile.mjs'
import { deepRedact } from '../notify/redact.mjs'

export const FISH_STORE_VERSION = 2
export const UPSTREAM_COMMIT = '64e30a7f01c837be8959f5a122e0c0543796ec05'

const OLD_KEYS = Object.freeze(['history', 'jobs', 'inbox', 'diary', 'scores', 'seen'])
const JOB_STATES = new Set(['pending', 'approved', 'running', 'done', 'unknown', 'failed', 'rejected', 'expired'])

/**
 * 返回 fresh 的 fish.json v2 空结构（深拷贝安全，每次新建）。
 * @param {{ now: () => number }} clock
 * @param {{ appVersion?: string }} [meta]
 */
export function emptyFishV2(clock, meta = {}) {
  const at = clock?.now?.() ?? 0
  return {
    version: FISH_STORE_VERSION,
    meta: {
      createdAt: at,
      updatedAt: at,
      appVersion: meta.appVersion || '0.1.0',
      license: 'CC-BY-NC-SA-4.0',
      upstream: 'shangxueink/dsh-aurabot-qq-market-dev-plugins@' + UPSTREAM_COMMIT,
    },
    history: {},
    jobs: {},
    inbox: {},
    diary: [],
    frames: { items: {} },
    scores: {},
    seen: {},
    usage: {},
    identities: { owners: [], bindings: [] },
    memory: { recent: {}, summaries: [], experiences: [] },
    social: { follows: {}, likes: {}, favorites: {}, relations: {} },
    shares: { items: {}, destinations: [], daily: {} },
    schedule: { slots: {}, claims: {} },
    interests: { seeds: [], learned: [] },
    accounts: { bili: [], douyin: [] },
    notices: {},
    fallbacks: { items: {} },
    migrations: {},
  }
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** 仅 JSON 语义的深拷贝：调用方拿到/交出的值都不会与内部状态共享引用。 */
function cloneJson(value) {
  if (value === undefined) return undefined
  return JSON.parse(JSON.stringify(value))
}

function readNow(clock) {
  return Number(clock?.now?.() ?? 0)
}

function corruptError(reason) {
  return new FishError(ERROR_CODES.INTERNAL, 'fish.json 内容损坏，已保留原文件', { reason })
}

/**
 * fix8：持久化出口统一兜底——写盘前对整棵 db 做 deepRedact。
 * 唯一豁免是 jobs[*].exec：执行器所需的原文白名单（审批后执行要用，不在此重复筛选）。
 * backups/ 下的旧数据原样副本不经过本函数（用户原始数据备份，口径见 docs/worklog/fix8-privacy.md）。
 */
export function redactDb(db) {
  const clean = deepRedact(db)
  if (isPlainObject(db.jobs) && isPlainObject(clean.jobs)) {
    for (const id of Object.keys(db.jobs)) {
      const raw = db.jobs[id]
      if (isPlainObject(raw) && raw.exec !== undefined && isPlainObject(clean.jobs[id])) {
        clean.jobs[id].exec = cloneJson(raw.exec)
      }
    }
  }
  return clean
}

/**
 * 把旧文件按原字节复制到同目录 backups/<label>-<ts>.json（同毫秒冲突追加 -2、-3…）。
 * 已存在的备份绝不覆盖、绝不删除。
 * @returns {{ name: string, path: string, at: number, bytes: number }}
 */
function backupFile(file, label, at) {
  const dir = join(dirname(file), 'backups')
  mkdirSync(dir, { recursive: true })
  const stamp = String(Math.max(0, Math.trunc(Number(at) || 0)))
  let path = join(dir, `${label}-${stamp}.json`)
  for (let n = 2; existsSync(path); n += 1) path = join(dir, `${label}-${stamp}-${n}.json`)
  copyFileSync(file, path, constants.COPYFILE_EXCL)
  try { chmodSync(path, 0o600) } catch { /* Windows 无 POSIX 权限位，忽略 */ }
  return { name: basename(path), path, at, bytes: statSync(path).size }
}

// fix10 V8-1：回写失败后重试时，同字节的备份已经存在就复用，不再每次启动堆一份新备份。
function backupReusable(file, label, at) {
  const dir = join(dirname(file), 'backups')
  if (existsSync(dir)) {
    const size = statSync(file).size
    const bytes = readFileSync(file)
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${label}-`) || !name.endsWith('.json')) continue
      const path = join(dir, name)
      try {
        if (statSync(path).size !== size || !readFileSync(path).equals(bytes)) continue
        return { name, path, at, bytes: size }
      } catch { /* 单个备份读失败继续找 */ }
    }
  }
  return backupFile(file, label, at)
}

/**
 * v1 → v2 纯函数迁移：输入 v0.1 对象（无 version 或 version:1），
 * 输出 version:2 结构；保留 history/jobs/inbox/diary/scores/seen 原值，不写盘、不改入参。
 * - 旧 jobs 每行补齐合法 state（缺失/非法 → 'pending'），其余字段原样。
 * - 类型不符或无法识别的字段原值放进 meta.legacy，不静默丢。
 * - version=2 输入直接深拷贝返回（幂等 no-op）。
 * @param {any} raw
 * @param {{ now: () => number }} clock
 */
export function migrateV1(raw, clock) {
  if (!isPlainObject(raw)) throw new FishError(ERROR_CODES.INVALID_INPUT, '旧版 fish.json 不是对象，无法迁移')
  if (raw.version === FISH_STORE_VERSION) return cloneJson(raw)
  if (raw.version !== undefined && raw.version !== null && raw.version !== 1) {
    throw new FishError(ERROR_CODES.INVALID_INPUT, '不支持的 fish.json 版本，无法迁移', {
      version: typeof raw.version === 'number' ? raw.version : String(raw.version).slice(0, 20),
    })
  }
  const out = emptyFishV2(clock)
  const legacy = {}
  for (const key of OLD_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined) continue
    const value = raw[key]
    const expectedArray = key === 'diary'
    if (expectedArray ? Array.isArray(value) : isPlainObject(value)) out[key] = cloneJson(value)
    else legacy[key] = cloneJson(value)
  }
  // 旧 jobs 形状升级：合法 state 原样保留，缺失/非法补 'pending'；非对象行进 legacy 备份。
  for (const id of Object.keys(out.jobs)) {
    const row = out.jobs[id]
    if (!isPlainObject(row)) {
      if (!isPlainObject(legacy.jobs)) legacy.jobs = {}
      legacy.jobs[id] = cloneJson(row)
      delete out.jobs[id]
      continue
    }
    if (!JOB_STATES.has(row.state)) row.state = 'pending'
  }
  for (const key of Object.keys(raw)) {
    if (key === 'version' || OLD_KEYS.includes(key)) continue
    if (raw[key] === undefined) continue
    legacy[key] = cloneJson(raw[key])
  }
  if (Object.keys(legacy).length > 0) out.meta.legacy = legacy
  return out
}

/** v2 文件读入时补齐缺省顶层命名空间/字段（只在内存，不主动写盘）。 */
function withDefaults(raw, clock, appVersion) {
  const base = emptyFishV2(clock, { appVersion })
  const out = { ...base, version: FISH_STORE_VERSION }
  if (isPlainObject(raw.meta)) out.meta = { ...base.meta, ...cloneJson(raw.meta) }
  const legacy = isPlainObject(out.meta.legacy) ? { ...out.meta.legacy } : {}
  let legacyChanged = false
  for (const key of Object.keys(raw)) {
    if (key === 'version' || key === 'meta' || raw[key] === undefined) continue
    const value = raw[key]
    if (!Object.hasOwn(base, key)) {
      legacy[key] = cloneJson(value) // 未来版本/别处的未知顶层键：不静默丢
      legacyChanged = true
      continue
    }
    if (Array.isArray(base[key]) ? Array.isArray(value) : isPlainObject(value) && isPlainObject(base[key])) {
      out[key] = cloneJson(value)
    } else {
      legacy[key] = cloneJson(value) // 类型不符的已知键：进 legacy 留证，用空默认值继续
      legacyChanged = true
    }
  }
  if (legacyChanged) out.meta.legacy = legacy
  return out
}

/**
 * 打开 fish.json v2（构造期不读盘、不写盘；load/snapshot/transact 才访问文件）。
 * @param {{ file?: string | null, clock?: { now: () => number }, appVersion?: string }} [deps]
 * @returns {{
 *   file: string | null,
 *   load: () => Promise<any>,
 *   snapshot: () => any,
 *   transact: <T>(mutator: (db: any) => T | Promise<T>) => Promise<T>,
 *   close: () => Promise<void>,
 *   backup: (label?: string) => { name: string, path: string, at: number, bytes: number } | null,
 * }}
 */
export function openStore(deps = {}) {
  const file = deps.file ?? null
  const clock = deps.clock
  const appVersion = deps.appVersion
  const now = () => readNow(clock)

  let state = null
  let loading = null
  let queue = Promise.resolve()
  let closed = false

  function readDisk() {
    if (!file || !existsSync(file)) return emptyFishV2(clock, { appVersion })
    let text
    try {
      text = readFileSync(file, 'utf8')
    } catch {
      throw new FishError(ERROR_CODES.INTERNAL, '读取 fish.json 失败，原文件未改动', { reason: 'read-failed' })
    }
    if (text.trim() === '') return emptyFishV2(clock, { appVersion })
    let raw
    try {
      raw = JSON.parse(text)
    } catch {
      throw corruptError('corrupt-json')
    }
    if (!isPlainObject(raw)) throw corruptError('corrupt-json')
    if (raw.version === FISH_STORE_VERSION) {
      const withD = withDefaults(raw, clock, appVersion)
      // V8-1：旧 v2 库启动即脱敏；有敏感差异时先原样备份（backups/fish-v2-*.json）再原子回写。
      const safe = redactDb(withD)
      if (JSON.stringify(safe) !== JSON.stringify(withD)) {
        backupReusable(file, 'fish-v2', now())
        writeJsonAtomic(file, safe)
      }
      return safe
    }
    if (raw.version === undefined || raw.version === null || raw.version === 1) {
      let migrated
      try {
        migrated = migrateV1(raw, clock)
      } catch (error) {
        if (error instanceof FishError) throw corruptError('corrupt-v1')
        throw error
      }
      // 先完整备份原字节，再原子回写 v2；任何一步失败都保留原文件。
      const at = now()
      const backup = backupFile(file, 'fish-v1', at)
      migrated.migrations = {
        ...(isPlainObject(migrated.migrations) ? migrated.migrations : {}),
        v1: { at, backup: backup.name },
      }
      migrated.meta.updatedAt = at
      const safe = redactDb(migrated)
      writeJsonAtomic(file, safe)
      return safe
    }
    throw new FishError(ERROR_CODES.INTERNAL, 'fish.json 版本较新，当前版本无法读取，已保留原文件', {
      reason: 'unsupported-version',
      version: typeof raw.version === 'number' ? raw.version : String(raw.version).slice(0, 20),
    })
  }

  function ensureLoadedSync() {
    if (state) return state
    state = readDisk()
    return state
  }

  async function ensureLoaded() {
    if (state) return state
    if (!loading) {
      loading = Promise.resolve()
        .then(() => ensureLoadedSync())
        .finally(() => { loading = null })
    }
    return loading
  }

  return {
    file,
    async load() {
      return cloneJson(await ensureLoaded())
    },
    snapshot() {
      return cloneJson(ensureLoadedSync())
    },
    transact(mutator) {
      if (typeof mutator !== 'function') {
        return Promise.reject(new FishError(ERROR_CODES.INVALID_INPUT, '存储事务需要一个修改函数'))
      }
      // close 之后不再接收新事务：进程收尾后迟到的写入不能落在已关闭的存储上。
      if (closed) {
        return Promise.reject(new FishError(ERROR_CODES.CONFLICT, '存储已关闭，本次改动未生效。', { reason: 'closed' }))
      }
      const run = queue.then(async () => {
        const current = await ensureLoaded()
        const draft = cloneJson(current)
        // mutator 只拿到深拷贝；抛错则 draft 丢弃，内存与磁盘都不变。
        const result = await mutator(draft)
        if (!isPlainObject(draft)) {
          throw new FishError(ERROR_CODES.INTERNAL, '存储事务破坏了数据结构，本次改动未生效', { reason: 'invalid-draft' })
        }
        draft.version = FISH_STORE_VERSION
        if (isPlainObject(draft.meta)) draft.meta.updatedAt = now()
        // fix8：持久化出口兜底：整棵 db 深脱敏，唯一豁免 jobs[*].exec。
        let safeDraft
        try {
          // 先确认事务副本可序列化（循环引用等深脱敏无法遍历的输入与旧行为一致报 write-failed）。
          JSON.stringify(draft)
          safeDraft = redactDb(draft)
          if (file) writeJsonAtomic(file, safeDraft)
        } catch {
          throw new FishError(ERROR_CODES.INTERNAL, '保存 fish.json 失败，本次改动未生效', { reason: 'write-failed' })
        }
        state = safeDraft
        // 返回值若引用事务副本中的对象，复制后再交出，避免调用方改到已提交的内存状态。
        // V8-7：事务返回对象与持久化同一出口脱敏（jobs[*].exec 豁免仅对 db 形状生效）。
        if (result !== null && typeof result === 'object') {
          try { return redactDb(cloneJson(result)) } catch { return result }
        }
        return result
      })
      // 队列吞掉本次失败，后续事务不受影响；调用方仍收到原始结果/错误。
      queue = run.then(() => undefined, () => undefined)
      return run
    },
    async close() {
      closed = true
      await queue
      if (loading) {
        try { await loading } catch { /* 加载失败已由 load/transact 的调用方感知 */ }
      }
    },
    /** 重新开始接收事务（生命周期 stop 后再次 start 时由 app.mjs 调用）。 */
    reopens() {
      closed = false
      return true
    },
    /** W15 显式迁移用：把当前 fish.json 原字节备份到 backups/<label>-<ts>.json；无文件返回 null。 */
    backup(label = 'fish') {
      if (!file || !existsSync(file)) return null
      const safe = String(label || 'fish').replace(/[^A-Za-z0-9_-]+/g, '-').slice(0, 40) || 'fish'
      return backupFile(file, safe, now())
    },
  }
}
