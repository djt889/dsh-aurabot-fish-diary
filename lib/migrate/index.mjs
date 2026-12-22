/**
 * 迁移与兼容（归属：migrate，W15；E10）。
 * - v0.1 fish.json → v2：先完整备份原字节，再经 W2 store.migrateV1 生成 v2 并校验，
 *   写临时文件复核后原子替换；失败保留原件。幂等（version=2 时 no-op）。支持 dryRun 与回滚。
 * - 网上冲浪数据迁移：默认只做 dry-run（只读清点旧 journal / frames / 浏览器资料 / 设置，不写）；
 *   真正迁移前必须 confirm:true；先完整备份旧目录并逐文件留哈希，再按明确映射拷贝：
 *     浏览器资料  surfDir/profiles/<站点>（默认只搬「抖音」） → <profileRoot>/<站点>（原样目录复制）
 *     旧帧图片    surfDir/frames-<key>/、surfDir/legacy/    → <dataDir>/frames/surf-legacy/
 *     旧浏览历史  旧 journal.history                         → 经 W10 journal.record 写入（legacy 作用域）
 *   不复制 cookie 内容到 fish.json、不打印文件内容、不删除旧目录；写 migrations.surf 报告。
 * - rollback(target)：fish=恢复迁移前 fish.json；surf=撤销本次迁移创建的目标并恢复被覆盖项；
 *   auto=有已应用的 surf 迁移先撤 surf，否则撤 fish。
 *
 * 上游参考：vendor/bilibili-browse-64e30a7/src/migration.ts（先备份再接管 / 幂等标记）、
 *           src/journal.ts（account-<key>.json 形状）、src/frames.ts（frames-<key>/ 形状）、
 *           src/settings.ts（旧设置键）、src/sites.ts（浏览器资料站点命名）。
 * 许可：CC BY-NC-SA 4.0（见 THIRD_PARTY 与 NOTICE）。
 * 改动：不直接搬上游复制函数，改为 Node 内置模块实现并按 v2 存储/命名空间重写；
 *       旧设置只报告不自动启用（自动浏览/分享类开关绝不因迁移被打开）；
 *       帧文件放 frames/surf-legacy/ 供 W7 索引接入，旧分享回执只报告并归档。
 */
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { basename, dirname, join, relative, resolve, sep } from 'node:path'
import { ERROR_CODES, FishError } from '../core/errors.mjs'
import { createJournal } from '../journal/index.mjs'
import { migrateV1 as storeMigrateV1, redactDb } from '../store/index.mjs'
import { hash12 } from '../core/ids.mjs'

const LEGACY_KEYS = Object.freeze(['history', 'jobs', 'inbox', 'diary', 'scores', 'seen'])
const SURF_SUBSCRIPTIONS = Object.freeze(['B站', '抖音', '小红书', '小黑盒', '红果短剧'])
const SURF_SETTING_KEYS = Object.freeze([
  'robot', 'accountUid', 'douyinUid', 'subscriptions', 'keywords', 'perRun', 'minViews', 'minDuration', 'maxAgeDays',
  'vision', 'visionFrames', 'shotLibrary', 'shareLimit', 'autoContext', 'shareHistory', 'autoShare', 'autoBrowse',
])
const DEFAULT_PROFILE_SITES = Object.freeze(['抖音'])
const SAFE_NAME = /^[A-Za-z0-9._-]+$/
const BV_RE = /^BV[0-9A-Za-z]{10}$/

function isPlain(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function sameJson(a, b) {
  return JSON.stringify(a) === JSON.stringify(b)
}

function corruptFish(detail) {
  return new FishError(ERROR_CODES.INTERNAL, 'fish.json 内容损坏，已保留原文件', { reason: detail })
}

function internal(message, detail) {
  return new FishError(ERROR_CODES.INTERNAL, message, detail ? { reason: detail } : {})
}

/** 把 cause 挂到错误链的尾巴上：不覆盖已有 cause，也不丢弃任何一个原因。 */
function attachCause(error, cause) {
  if (!error || typeof error !== 'object' || cause === undefined || cause === null) return error
  const seen = new Set()
  let tail = error
  while (tail && typeof tail === 'object' && !seen.has(tail)) {
    seen.add(tail)
    if (tail.cause === undefined || tail.cause === null) {
      try { tail.cause = cause } catch { /* 错误对象被冻结时只能放弃挂链 */ }
      return error
    }
    tail = tail.cause
  }
  return error
}

function str(value, max) {
  if (typeof value !== 'string') return ''
  // eslint-disable-next-line no-control-regex
  return value.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max)
}

/** 只读列出目录下所有普通文件（跳过符号链接/设备），rel 用 / 分隔。 */
function walkFiles(root, base = root, out = []) {
  let names = []
  try {
    names = readdirSync(root).sort()
  } catch {
    return out
  }
  for (const name of names) {
    const full = join(root, name)
    let st
    try {
      st = lstatSync(full)
    } catch {
      continue
    }
    if (st.isSymbolicLink()) continue
    if (st.isDirectory()) walkFiles(full, base, out)
    else if (st.isFile()) out.push({ rel: relative(base, full).split(sep).join('/'), bytes: st.size, full })
  }
  return out
}

function manifestOf(root) {
  const files = walkFiles(root).map(({ rel, bytes, full }) => ({
    path: rel,
    bytes,
    sha256: sha256(readFileSync(full)),
  }))
  files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))
  return { count: files.length, bytes: files.reduce((n, f) => n + f.bytes, 0), files }
}

/** 校验 W2 migrateV1 的输出：version=2、命名空间类型正确、旧键不丢（非法类型的旧值在 meta.legacy）。 */
function validV2Shape(out) {
  return isPlain(out) && out.version === 2 && Array.isArray(out.diary) && isPlain(out.history) && isPlain(out.jobs) &&
    isPlain(out.inbox) && isPlain(out.scores) && isPlain(out.seen)
}

function validateV2(raw, out) {
  if (!isPlain(out) || out.version !== 2) return 'not-v2'
  if (!Array.isArray(out.diary) || !isPlain(out.history) || !isPlain(out.jobs) || !isPlain(out.inbox) ||
    !isPlain(out.scores) || !isPlain(out.seen)) return 'bad-namespace'
  for (const key of LEGACY_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(raw, key) || raw[key] === undefined) continue
    const wellTyped = key === 'diary' ? Array.isArray(raw[key]) : isPlain(raw[key])
    if (!wellTyped) {
      if (!isPlain(out.meta?.legacy) || !sameJson(out.meta.legacy[key], raw[key])) return `lost-${key}`
      continue
    }
    if (key === 'jobs') {
      for (const id of Object.keys(raw[key])) {
        if (isPlain(raw[key][id]) && !isPlain(out.jobs[id])) return `lost-jobs`
      }
      continue
    }
    if (!sameJson(out[key], raw[key])) return `changed-${key}`
  }
  return ''
}

function summarizeFish(raw) {
  const list = (v) => (Array.isArray(v) ? v.length : 0)
  const obj = (v) => (isPlain(v) ? Object.keys(v).length : 0)
  return {
    historyBuckets: obj(raw.history),
    diary: list(raw.diary),
    jobs: obj(raw.jobs),
    inbox: obj(raw.inbox),
    scores: obj(raw.scores),
    seen: obj(raw.seen),
  }
}

/**
 * @param {{ store?: any, clock?: any, dataDir?: string, surfDir?: string, now?: () => number, migrateV1?: Function, journal?: any }} [deps]
 */
export function createMigrate(deps = {}) {
  const store = deps.store
  const clock = deps.clock || { now: () => Number(deps.now?.() ?? 0) }
  const nowMs = () => Math.trunc(Number(clock?.now?.() ?? 0))
  const dataDir = deps.dataDir || (store?.file ? dirname(store.file) : null)
  const fishFile = store?.file || (dataDir ? join(dataDir, 'fish.json') : null)
  const backupsDir = dataDir ? join(dataDir, 'backups') : fishFile ? join(dirname(fishFile), 'backups') : null
  const config = deps.config && typeof deps.config === 'object' ? deps.config : {}
  const explicitSurfDir = (typeof deps.surfDir === 'string' && deps.surfDir.trim())
    ? deps.surfDir
    : (typeof config.surfDir === 'string' && config.surfDir.trim() ? config.surfDir : null)
  let surfDir = explicitSurfDir || null
  let surfSource = explicitSurfDir ? 'config' : 'none'
  let surfResolved = false
  const migrateV1 = typeof deps.migrateV1 === 'function' ? deps.migrateV1 : storeMigrateV1
  let lastFishBackup = null

  // ---------- 小工具 ----------

  function collisionName(dir, stem, ext) {
    let name = `${stem}${ext}`
    for (let n = 2; existsSync(join(dir, name)); n += 1) name = `${stem}-${n}${ext}`
    return name
  }

  function writeBackupBytes(dir, name, bytes) {
    mkdirSync(dir, { recursive: true })
    const path = join(dir, name)
    writeFileSync(path, bytes, { flag: 'wx', mode: 0o600, flush: true })
    const back = readFileSync(path)
    if (Buffer.compare(back, bytes) !== 0) throw internal('备份文件回读与原文件不一致，已停止迁移', 'backup-mismatch')
    return path
  }

  function writeFileAtomic(file, bytes) {
    mkdirSync(dirname(file), { recursive: true })
    const tmp = `${file}.${randomUUID()}.tmp`
    try {
      writeFileSync(tmp, bytes, { flag: 'wx', mode: 0o600, flush: true })
      const check = readFileSync(tmp)
      if (Buffer.compare(check, bytes) !== 0) throw internal('迁移临时文件复核失败，原文件未改动', 'tmp-mismatch')
      renameSync(tmp, file)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* 清理失败不掩盖原始错误 */ }
      throw error
    }
  }

  function safeBackupName(name) {
    return typeof name === 'string' && SAFE_NAME.test(name) && !name.includes('..') ? name : null
  }

  /** 读当前 fish 状态：优先 store（会触发 W2 的加载期 v1 自动迁移），否则读文件。 */
  async function readDb() {
    if (store && typeof store.load === 'function') return store.load()
    if (fishFile && existsSync(fishFile)) {
      const text = readFileSync(fishFile, 'utf8')
      if (text.trim() === '') return null
      try { return JSON.parse(text) } catch { throw corruptFish('corrupt-json') }
    }
    return null
  }

  /** 写自己的 migrations 命名空间：有 store 走 store.transact；否则原子改文件里的 migrations 键。 */
  async function withDb(mutator) {
    if (store && typeof store.transact === 'function') return store.transact(mutator)
    if (!fishFile || !existsSync(fishFile)) throw internal('缺少 fish.json，无法写入迁移报告', 'no-store')
    let db
    try { db = JSON.parse(readFileSync(fishFile, 'utf8')) } catch { throw corruptFish('corrupt-json') }
    if (!isPlain(db)) throw corruptFish('corrupt-json')
    const result = await mutator(db)
    // fix10 §5.3：无 store 的文件回退写也走同一脱敏出口，不给迁移报告留明文通道。
    writeFileAtomic(fishFile, Buffer.from(JSON.stringify(redactDb(db))))
    return result
  }

  /** 合法的旧版（v1 / 无 version）fish.json 备份形状；v2、数组、随机 JSON、命名空间类型不对都不算。 */
  function isFishV1Shape(value) {
    if (!isPlain(value)) return false
    if (!(value.version === undefined || value.version === null || value.version === 1)) return false
    if (Object.prototype.hasOwnProperty.call(value, 'diary') && value.diary !== undefined && !Array.isArray(value.diary)) return false
    for (const key of ['history', 'jobs', 'inbox', 'scores', 'seen']) {
      if (!Object.prototype.hasOwnProperty.call(value, key)) continue
      if (value[key] === undefined) continue
      if (!isPlain(value[key])) return false
    }
    return true
  }

  function latestFishBackup() {
    if (!backupsDir || !existsSync(backupsDir)) return null
    const rows = []
    for (const name of readdirSync(backupsDir)) {
      const m = /^fish-v1-(\d+)(?:-(\d+))?\.json$/.exec(name)
      if (m) rows.push({ name, at: Number(m[1]), n: Number(m[2] || 1) })
    }
    rows.sort((a, b) => a.at - b.at || a.n - b.n)
    // 从新到旧挑第一份真正能当 v1 fish.json 回滚的备份；损坏/形状不对的候选跳过。
    for (let i = rows.length - 1; i >= 0; i -= 1) {
      try {
        const parsed = JSON.parse(readFileSync(join(backupsDir, rows[i].name), 'utf8'))
        if (isFishV1Shape(parsed)) return rows[i].name
      } catch { /* 损坏的候选不算数，继续找更早的 */ }
    }
    return null
  }

  // ---------- v0.1 fish.json → v2 ----------

  /**
   * @param {{ dryRun?: boolean }} [opts]
   * @returns {Promise<{migrated:boolean, dryRun?:boolean, wouldMigrate?:boolean, reason?:string, fromVersion?:number, toVersion?:number, backup?:string, counts?:any, at?:number}>}
   */
  async function migrateFishV1(opts = {}) {
    const dryRun = opts?.dryRun === true
    if (!fishFile) return { migrated: false, reason: 'no-file' }
    if (!existsSync(fishFile)) return { migrated: false, reason: 'no-file' }
    const original = readFileSync(fishFile)
    const text = original.toString('utf8')
    if (text.trim() === '') return { migrated: false, reason: 'empty' }
    let raw
    try { raw = JSON.parse(text) } catch { throw corruptFish('corrupt-json') }
    if (!isPlain(raw)) throw corruptFish('corrupt-json')
    if (raw.version === 2) return { migrated: false, reason: 'already-v2', version: 2 }
    if (raw.version !== undefined && raw.version !== null && raw.version !== 1) {
      throw new FishError(ERROR_CODES.INTERNAL, 'fish.json 版本较新，当前版本无法迁移，已保留原文件', {
        reason: 'unsupported-version', version: typeof raw.version === 'number' ? raw.version : String(raw.version).slice(0, 20),
      })
    }
    const at = nowMs()
    const counts = summarizeFish(raw)
    let v2
    try {
      v2 = migrateV1(raw, clock)
    } catch (error) {
      if (error instanceof FishError && error.code === ERROR_CODES.INVALID_INPUT) throw error
      throw new FishError(ERROR_CODES.INTERNAL, '旧版 fish.json 迁移失败，已保留原文件', {
        reason: error instanceof FishError ? error.code : 'migrate-failed',
      })
    }
    const bad = validateV2(raw, v2)
    if (bad) throw internal('迁移结果校验未通过，已保留原文件，未写入', bad)
    if (dryRun) {
      return { migrated: false, dryRun: true, wouldMigrate: true, fromVersion: raw.version ?? 1, toVersion: 2, at, counts }
    }
    if (!backupsDir) throw internal('缺少备份目录，未执行迁移', 'no-backup-dir')
    mkdirSync(backupsDir, { recursive: true })
    const backupName = collisionName(backupsDir, `fish-v1-${at}`, '.json')
    const backupPath = writeBackupBytes(backupsDir, backupName, original)
    lastFishBackup = backupPath
    const out = JSON.parse(JSON.stringify(v2))
    out.version = 2
    out.migrations = { ...(isPlain(out.migrations) ? out.migrations : {}), v1: { at, backup: backupName, fromVersion: raw.version ?? 1 } }
    if (isPlain(out.meta)) out.meta.updatedAt = at
    // V8-1：迁移写盘前同走 redactDb（与 store 同一出口），备份保留原样；写后复核磁盘等于脱敏版。
    const safe = redactDb(out)
    writeFileAtomic(fishFile, Buffer.from(JSON.stringify(safe)))
    // 写后复核：落盘内容必须是合法 v2，且与本次要写的脱敏版一致。
    try {
      const check = JSON.parse(readFileSync(fishFile, 'utf8'))
      if (!validV2Shape(check)) throw new Error('bad version')
      if (!sameJson(check, safe)) throw new Error('verify-mismatch')
    } catch (error) {
      writeFileAtomic(fishFile, original)
      throw internal('迁移写后复核失败，已恢复原文件', error?.message ? String(error.message).slice(0, 40) : 'verify-failed')
    }
    return { migrated: true, fromVersion: raw.version ?? 1, toVersion: 2, at, backup: backupName, backupPath, counts }
  }

  async function rollbackFish() {
    if (!fishFile || !backupsDir) return { restored: false, target: 'fish', reason: 'no-backup-dir' }
    let current = null
    let currentBuf = null
    if (existsSync(fishFile)) {
      try {
        currentBuf = readFileSync(fishFile)
        current = JSON.parse(currentBuf.toString('utf8'))
      } catch { current = null }
    }
    let name = safeBackupName(current?.migrations?.v1?.backup)
    if (!name || !existsSync(join(backupsDir, name))) {
      // 当前已经是旧版（v1/无 version）说明已回滚过，再回滚就是 no-op，不再套用最新备份。
      const looksV1 = current && (current.version === undefined || current.version === null || current.version === 1)
      if (looksV1) return { restored: false, target: 'fish', reason: 'no-backup' }
      name = latestFishBackup()
    }
    if (!name) return { restored: false, target: 'fish', reason: 'no-backup' }
    const backupPath = join(backupsDir, name)
    const bytes = readFileSync(backupPath)
    let parsedBackup
    try { parsedBackup = JSON.parse(bytes.toString('utf8')) } catch { throw internal('备份文件已损坏，未执行回滚，fish.json 保持不变', 'backup-corrupt') }
    if (!isFishV1Shape(parsedBackup)) throw internal('备份文件不是旧版 fish.json 的形状，未执行回滚，fish.json 保持不变', 'backup-not-v1')
    let safety = null
    if (currentBuf && currentBuf.length) {
      const stem = `fish-v2-before-rollback-${nowMs()}`
      safety = collisionName(backupsDir, stem, '.json')
      writeBackupBytes(backupsDir, safety, currentBuf)
    }
    writeFileAtomic(fishFile, bytes)
    lastFishBackup = null
    return { restored: true, target: 'fish', backup: name, safety }
  }

  // ---------- 网上冲浪旧数据：只读扫描 ----------

  // 旧版「网上冲浪」可能所在的位置（相对 AuraBot 数据根）：老版模块目录 + 整理后的插件数据目录。
  const SURF_LAYOUTS = Object.freeze([
    ['data', 'modules', 'shangxueink', 'bilibili-browse'],
    ['data', 'modules', 'bilibili-browse'],
    ['data', 'plugins', '@aurabot-plugin', 'bilibili-browse'],
    ['data', 'plugins', '@shangxueink', 'bilibili-browse'],
    ['data', 'plugins', 'shangxueink', 'bilibili-browse'],
    ['data', 'plugins', 'bilibili-browse'],
    ['modules', 'shangxueink', 'bilibili-browse'],
    ['modules', 'bilibili-browse'],
    ['plugins', '@aurabot-plugin', 'bilibili-browse'],
    ['plugins', '@shangxueink', 'bilibili-browse'],
    ['plugins', 'shangxueink', 'bilibili-browse'],
    ['plugins', 'bilibili-browse'],
  ])

  function isDir(path) {
    try { return statSync(path).isDirectory() } catch { return false }
  }

  /**
   * 只用 SDK 公开 API（ctx.baseDir / ctx.dataDir()，以及 app 已经拿到的 dataDir）得到 AuraBot 数据根：
   * 从这些路径向上找同时含 data/modules 或 data/plugins（或扁平 modules/plugins）的祖先目录。
   */
  function sdkSurfRoots() {
    const starts = []
    const ctx = deps.ctx
    try { if (ctx && typeof ctx.baseDir === 'string' && ctx.baseDir) starts.push(ctx.baseDir) } catch { /* 忽略 */ }
    try {
      if (ctx && typeof ctx.dataDir === 'function') {
        const value = ctx.dataDir()
        if (typeof value === 'string' && value) starts.push(value)
      }
    } catch { /* 忽略 */ }
    if (dataDir) starts.push(dataDir)
    const roots = []
    const seen = new Set()
    for (const start of starts) {
      let cur = resolve(start)
      for (let depth = 0; depth < 8; depth += 1) {
        if (!seen.has(cur)) {
          const looksOrganized = isDir(join(cur, 'data')) &&
            (isDir(join(cur, 'data', 'modules')) || isDir(join(cur, 'data', 'plugins')) || isDir(join(cur, 'data', 'homes')))
          const looksFlat = isDir(join(cur, 'modules')) || isDir(join(cur, 'plugins'))
          if (looksOrganized || looksFlat) { seen.add(cur); roots.push(cur); break }
        }
        const parent = dirname(cur)
        if (parent === cur) break
        cur = parent
      }
    }
    return roots
  }

  /** 取旧版数据目录：显式配置（deps.surfDir / config.surfDir）优先；否则从 SDK 路径自动定位。惰性执行，构造期不碰磁盘。 */
  function resolveSurfDir() {
    if (surfResolved) return surfDir
    surfResolved = true
    if (explicitSurfDir) {
      surfDir = resolve(explicitSurfDir)
      surfSource = 'config'
      return surfDir
    }
    for (const root of sdkSurfRoots()) {
      for (const parts of SURF_LAYOUTS) {
        const candidate = join(root, ...parts)
        if (isDir(candidate)) {
          surfDir = candidate
          surfSource = 'sdk'
          return surfDir
        }
      }
    }
    surfDir = null
    surfSource = 'none'
    return null
  }

  function scanProfiles() {
    const root = surfDir ? join(surfDir, 'profiles') : null
    if (!root || !existsSync(root)) return []
    const out = []
    let names = []
    try { names = readdirSync(root).sort() } catch { return out }
    for (const site of names) {
      let st
      try { st = lstatSync(join(root, site)) } catch { continue }
      if (!st.isDirectory() || st.isSymbolicLink()) continue
      const files = walkFiles(join(root, site))
      out.push({
        site,
        files: files.length,
        bytes: files.reduce((n, f) => n + f.bytes, 0),
        defaultCopy: DEFAULT_PROFILE_SITES.includes(site),
      })
    }
    return out
  }

  function scanSurfRoot() {
    resolveSurfDir()
    const notes = []
    const result = {
      surfDir: surfDir || null,
      surfDirSource: surfSource,
      exists: false,
      accounts: [],
      journal: { present: false, accounts: 0, history: 0, deliveries: 0, pending: 0, legacy: false },
      frames: 0,
      frameDirs: [],
      profiles: [],
      settings: { present: false, keys: [], subscriptions: [], defaultSubscriptions: ['B站'] },
      migration: null,
      notes,
    }
    if (!surfDir || !existsSync(surfDir)) {
      if (surfSource === 'config') {
        result.hint = '已配置 surfDir，但该目录不存在；请检查配置的路径是否指向旧版网上冲浪数据目录'
        notes.push(result.hint)
      } else {
        result.hint = '未在 AuraBot 数据目录找到旧版网上冲浪数据；如需迁移，请在配置里显式指定 surfDir（旧版网上冲浪数据目录）'
        notes.push('未找到旧版网上冲浪数据目录，无需迁移；如实际位置不同，请配置 surfDir 显式指定')
      }
      return result
    }
    let rootStat
    try { rootStat = statSync(surfDir) } catch { rootStat = null }
    if (!rootStat || !rootStat.isDirectory()) {
      notes.push('旧版数据路径不是目录，已跳过')
      return result
    }
    result.exists = true
    let names = []
    try { names = readdirSync(surfDir).sort() } catch {
      notes.push('旧版数据目录不可读，已跳过')
      return result
    }
    // 旧 journal：account-<sha256>.json（每个机器人账号一份）
    for (const name of names) {
      const m = /^account-([a-f0-9]{64})\.json$/.exec(name)
      if (!m) continue
      const file = join(surfDir, name)
      let size = 0
      try { size = statSync(file).size } catch { /* 忽略 */ }
      let raw = null
      try { raw = JSON.parse(readFileSync(file, 'utf8')) } catch { raw = null }
      if (!isPlain(raw)) {
        result.accounts.push({ key: m[1], bytes: size, corrupt: true, platform: '', selfId: '', history: 0, deliveries: 0, pending: 0 })
        notes.push(`旧账号日记 account-${m[1].slice(0, 8)}… 无法解析，仅原样备份`)
        continue
      }
      const account = isPlain(raw.account) ? raw.account : {}
      result.accounts.push({
        key: m[1],
        file: name,
        bytes: size,
        platform: str(account.platform, 40),
        // fix8 N-1：旧账号标识只留 hash12，报告不搬旧值。
        selfIdHash: account.selfId ? hash12(str(account.selfId, 80)) : '',
        history: Array.isArray(raw.history) ? raw.history.length : 0,
        deliveries: Array.isArray(raw.deliveries) ? raw.deliveries.length : 0,
        pending: Array.isArray(raw.pending) ? raw.pending.length : 0,
        migrated: raw.migrated === true,
        day: typeof raw.day === 'string' ? raw.day.slice(0, 10) : '',
        lastRun: Number.isFinite(Number(raw.lastRun)) ? Number(raw.lastRun) : 0,
      })
    }
    result.journal.present = result.accounts.length > 0
    result.journal.accounts = result.accounts.length
    result.journal.history = result.accounts.reduce((n, a) => n + a.history, 0)
    result.journal.deliveries = result.accounts.reduce((n, a) => n + a.deliveries, 0)
    result.journal.pending = result.accounts.reduce((n, a) => n + a.pending, 0)

    // 旧 legacy 归档：legacy/journal.json + <md5>.jpg(.json)
    const legacyDir = join(surfDir, 'legacy')
    if (existsSync(legacyDir)) {
      result.journal.legacy = true
      let legacyJournal = null
      try { legacyJournal = JSON.parse(readFileSync(join(legacyDir, 'journal.json'), 'utf8')) } catch { legacyJournal = null }
      if (isPlain(legacyJournal)) {
        result.legacy = {
          history: Array.isArray(legacyJournal.history) ? legacyJournal.history.length : 0,
          deliveries: Array.isArray(legacyJournal.deliveries) ? legacyJournal.deliveries.length : 0,
        }
        notes.push(`发现旧版归档 legacy/journal.json（历史 ${result.legacy.history} 条、分享 ${result.legacy.deliveries} 条）`)
      }
    }

    // 旧帧：frames-<key>/ 目录 + legacy 平铺图片；只数 .jpg 与 .json，不读内容
    let legacyImages = 0
    for (const name of names) {
      const m = /^frames-([A-Za-z0-9_-]+)$/.exec(name)
      if (m) {
        const files = walkFiles(join(surfDir, name))
        const images = files.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f.rel)).length
        const meta = files.filter((f) => /\.json$/i.test(f.rel)).length
        result.frameDirs.push({ key: m[1], images, meta, bytes: files.reduce((n, f) => n + f.bytes, 0) })
        result.frames += images
      }
    }
    if (existsSync(legacyDir)) {
      try {
        legacyImages = readdirSync(legacyDir).filter((f) => /^[a-f0-9]{32}\.jpg$/i.test(f)).length
      } catch { legacyImages = 0 }
    }
    if (legacyImages) result.frameDirs.push({ key: 'legacy', images: legacyImages, meta: 0, bytes: 0 })
    result.frames += legacyImages
    if (result.frames) notes.push(`旧帧库图片 ${result.frames} 张（目录 ${result.frameDirs.length} 个）`)

    // 浏览器资料目录：只看文件名与大小，不读内容
    result.profiles = scanProfiles()
    for (const p of result.profiles) {
      notes.push(`发现旧浏览器资料「${p.site}」：${p.files} 个文件 / ${p.bytes} 字节（含登录态，仅按需原样复制，不读取内容）`)
    }

    // 旧设置：可选 settings.json / config.json（不是上游 1.4.0 的必有文件，存在才清点）
    let settingsRaw = null
    for (const name of ['settings.json', 'config.json']) {
      const file = join(surfDir, name)
      if (!existsSync(file)) continue
      try {
        const parsed = JSON.parse(readFileSync(file, 'utf8'))
        if (isPlain(parsed)) { settingsRaw = parsed; break }
      } catch { notes.push(`旧设置文件 ${name} 无法解析，已跳过`) }
    }
    if (settingsRaw) {
      // fix8 N-1：旧设置只清点键名/类型/长度/哈希摘要，绝不把旧值（账号 uid、关键词、开关）
      // 搬进报告/落盘；accountUid/douyinUid/robot.selfId 只留 hash12 供「是否换过号」判断。
      const fields = {}
      const hashes = {}
      for (const key of SURF_SETTING_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(settingsRaw, key)) continue
        const value = settingsRaw[key]
        if (typeof value === 'string') {
          fields[key] = { kind: 'string', size: [...value].length, hash: hash12(value) }
          if (key === 'accountUid' || key === 'douyinUid' || key === 'robotKey') hashes[key] = hash12(value)
        } else if (typeof value === 'number') {
          fields[key] = { kind: 'number' }
        } else if (typeof value === 'boolean') {
          fields[key] = { kind: 'boolean' }
        } else if (Array.isArray(value)) {
          const strings = value.filter((v) => typeof v === 'string')
          fields[key] = { kind: 'array', size: value.length, strings: strings.length, hashes: strings.slice(0, 20).map((v) => hash12(str(v, 40))) }
        } else if (isPlain(value) && key === 'robot') {
          const plat = String(value.platform ?? '').toLowerCase()
          fields[key] = {
            kind: 'object',
            keys: Object.keys(value).slice(0, 20),
            platform: plat === 'qq' || plat === 'bili' || plat === 'douyin' ? plat : '',
            hash: hash12(JSON.stringify(value)),
          }
          if (typeof value.selfId === 'string' && value.selfId) hashes.robotSelfId = hash12(value.selfId)
        }
      }
      const rawSubs = Array.isArray(settingsRaw.subscriptions) ? settingsRaw.subscriptions : null
      const subscriptions = rawSubs ? SURF_SUBSCRIPTIONS.filter((s) => rawSubs.includes(s)) : ['B站']
      result.settings = {
        present: true,
        keys: Object.keys(fields),
        fields,
        hashes,
        subscriptions,
        defaultSubscriptions: ['B站'],
        note: '旧设置只做清点与报告（只留键名/类型/长度/哈希摘要），不会自动写入/打开任何鱼游记开关',
      }
      notes.push(`旧设置：订阅平台 [${subscriptions.join('、')}]（只报告，不自动启用）`)
      notes.push(result.settings.note)
    }

    // 上游 migration.json：{migrated, lastRun, day, counts, interests?}
    const migFile = join(surfDir, 'migration.json')
    if (existsSync(migFile)) {
      try {
        const parsed = JSON.parse(readFileSync(migFile, 'utf8'))
        if (isPlain(parsed)) {
          // fix8 N-1：旧兴趣只留条数与 hash12，不把旧关键词/裸凭据文本搬进报告。
          const keywords = Array.isArray(parsed.interests) ? parsed.interests.filter((v) => typeof v === 'string').slice(0, 30) : []
          result.migration = {
            migrated: parsed.migrated === true,
            hasInterests: keywords.length > 0 || Array.isArray(parsed.keywords),
            keywordCount: keywords.length,
            keywordHashes: keywords.map((v) => hash12(str(v, 40))),
          }
        }
      } catch { notes.push('旧 migration.json 无法解析，已跳过') }
    }
    return result
  }

  /** 只读 dry-run：不创建目录、不写文件、不改旧目录。 */
  async function dryRunSurf() {
    resolveSurfDir()
    const report = scanSurfRoot()
    return { ...report, readOnly: true }
  }

  // ---------- applySurf ----------

  function backupSurfDir(backupDir) {
    mkdirSync(backupsDir, { recursive: true })
    mkdirSync(backupDir)
    const payload = join(backupDir, 'payload')
    cpSync(surfDir, payload, { recursive: true, force: false, errorOnExist: false })
    const srcManifest = manifestOf(surfDir)
    const dstManifest = manifestOf(payload)
    if (srcManifest.count !== dstManifest.count || !sameJson(srcManifest.files, dstManifest.files)) {
      throw internal('旧数据完整备份校验不一致，已中止迁移', 'surf-backup-mismatch')
    }
    writeFileSync(join(backupDir, 'manifest.json'), JSON.stringify(srcManifest), { flag: 'wx', mode: 0o600, flush: true })
    return { manifest: srcManifest }
  }

  function snapshotTargets(backupDir, ops) {
    for (const op of ops) {
      if (!existsSync(op.dst)) { op.existed = false; continue }
      op.existed = true
      const rel = op.snapshotRel
      const dst = join(backupDir, 'target-before', rel)
      mkdirSync(dirname(dst), { recursive: true })
      cpSync(op.dst, dst, { recursive: true, force: false })
    }
  }

  function restoreTargetsFromBackup(backupDir, ops) {
    let failure = null
    for (const op of ops) {
      try {
        if (op.existed) {
          const src = join(backupDir, 'target-before', op.snapshotRel)
          if (!existsSync(src)) {
            // 迁移前目标存在，但它的快照不在了：此时删目标会丢数据，必须报错且不动这个目标。
            throw internal('迁移前快照缺失，未删除或覆盖该目标，备份仍在 backups/ 供人工恢复', `snapshot-missing:${op.type || 'target'}`)
          }
          rmSync(op.dst, { recursive: true, force: true })
          mkdirSync(dirname(op.dst), { recursive: true })
          cpSync(src, op.dst, { recursive: true, force: true })
          continue
        }
        rmSync(op.dst, { recursive: true, force: true })
      } catch (error) {
        // 单个目标恢复失败不阻止其余目标继续恢复；全部尝试后抛出第一个失败。
        if (!failure) failure = error
      }
    }
    if (failure) throw failure
  }

  /**
   * @param {{ confirm?: boolean, profileRoot?: string, sites?: string[] }} [opts]
   */
  async function applySurf(opts = {}) {
    if (opts?.confirm !== true) return { applied: false, reason: 'confirm-required' }
    resolveSurfDir()
    if (!surfDir || !existsSync(surfDir)) return { applied: false, reason: 'no-surf-dir' }
    if (!dataDir) return { applied: false, reason: 'no-data-dir' }
    const current = await readDb()
    const prev = isPlain(current?.migrations?.surf) ? current.migrations.surf : null
    if (prev && prev.status === 'applied') {
      return { applied: false, reason: 'already-applied', report: prev.counts || null, backup: prev.backup }
    }
    const scan = scanSurfRoot()
    if (!scan.exists) return { applied: false, reason: 'no-surf-dir' }
    const hasAnything = scan.accounts.length > 0 || scan.frames > 0 || scan.profiles.length > 0 || scan.settings.present || scan.migration
    if (!hasAnything) return { applied: false, reason: 'nothing-to-migrate', report: scan }

    const at = nowMs()
    const backupDirName = collisionName(backupsDir, `surf-${at}`, '')
    const backupDir = join(backupsDir, backupDirName)

    const desiredSites = Array.isArray(opts.sites) && opts.sites.length ? opts.sites.map((s) => str(s, 20)).filter(Boolean) : [...DEFAULT_PROFILE_SITES]
    const profileRoot = resolve(String(opts.profileRoot || join(dataDir, 'browser')))
    const framesDest = join(dataDir, 'frames', 'surf-legacy')
    const ops = []
    for (const site of desiredSites) {
      if (!scan.profiles.some((p) => p.site === site)) continue
      ops.push({ type: 'profile', site, src: join(surfDir, 'profiles', site), dst: join(profileRoot, site), snapshotRel: `profile-${Buffer.from(site).toString('hex')}` })
    }
    if (scan.frames > 0 || scan.frameDirs.length > 0) ops.push({ type: 'frames', src: null, dst: framesDest, snapshotRel: 'frames-surf-legacy' })

    // 安全保护：目标目录不能落在旧数据目录之内（否则备份/回滚会互相覆盖）。
    for (const op of ops) {
      const rel = relative(resolve(surfDir), resolve(op.dst))
      if (rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))) {
        return { applied: false, reason: 'target-inside-surf-dir' }
      }
    }

    // 1) 完整备份旧目录（含内容哈希）；失败则中止，未改任何目标。
    try {
      mkdirSync(backupsDir, { recursive: true })
      backupSurfDir(backupDir)
      snapshotTargets(backupDir, ops)
    } catch (error) {
      try { rmSync(backupDir, { recursive: true, force: true }) } catch { /* 忽略 */ }
      if (error instanceof FishError) throw error
      throw internal('旧版网上冲浪数据备份失败，已中止迁移，未改动任何目标', 'surf-backup-failed')
    }

    // 2) 文件拷贝（资料目录原样复制、帧图片按目录归类）。
    const copiedProfiles = []
    // fix8：持久化走 store deepRedact，绝对路径写盘会变 ***；另存相对 dataDir 的路径供回滚重算。
    const frameReport = { images: 0, meta: 0, dst: framesDest, dstRel: relative(dataDir, framesDest), copied: false }
    let journalCreated = []
    try {
      for (const op of ops) {
        if (op.type === 'profile') {
          rmSync(op.dst, { recursive: true, force: true })
          mkdirSync(dirname(op.dst), { recursive: true })
          cpSync(op.src, op.dst, { recursive: true, force: true })
          const before = scan.profiles.find((p) => p.site === op.site)
          copiedProfiles.push({ site: op.site, files: before?.files ?? 0, bytes: before?.bytes ?? 0, copied: true, dst: op.dst, replaced: op.existed === true })
        } else if (op.type === 'frames') {
          rmSync(op.dst, { recursive: true, force: true })
          mkdirSync(op.dst, { recursive: true })
          for (const fd of scan.frameDirs) {
            if (fd.key === 'legacy') {
              const legacyDir = join(surfDir, 'legacy')
              const dstDir = join(op.dst, 'legacy')
              mkdirSync(dstDir, { recursive: true })
              for (const name of readdirSync(legacyDir)) {
                if (/^[a-f0-9]{32}\.jpg(?:\.json)?$/i.test(name)) cpSync(join(legacyDir, name), join(dstDir, name), { force: true })
              }
            } else {
              cpSync(join(surfDir, `frames-${fd.key}`), join(op.dst, fd.key), { recursive: true, force: true })
            }
          }
          const files = walkFiles(op.dst)
          frameReport.images = files.filter((f) => /\.(jpg|jpeg|png|webp)$/i.test(f.rel)).length
          frameReport.meta = files.filter((f) => /\.json$/i.test(f.rel)).length
          frameReport.copied = true
        }
      }

      // 3) 旧历史经 W10 journal.record 导入（legacy 作用域；失败逐条跳过，不中断）。
      const history = { found: scan.journal.history, imported: 0, skipped: 0, failed: 0, scopes: [] }
      if (scan.journal.history > 0 && store && typeof store.transact === 'function') {
        const journal = deps.journal || createJournal({ store, clock })
        for (const acc of scan.accounts) {
          if (!acc.file || acc.corrupt || !acc.history) continue
          let raw
          try { raw = JSON.parse(readFileSync(join(surfDir, acc.file), 'utf8')) } catch { continue }
          const entries = Array.isArray(raw.history) ? raw.history.slice() : []
          // 旧→新：按时间升序导入，让最新一条落在日记末尾；list() 自己按 at 倒序。
          entries.sort((a, b) => (Number(a?.at) || 0) - (Number(b?.at) || 0))
          const robotKey = `legacy-surf:${acc.key}`
          const accountId = `legacy-surf:${acc.key}`
          let imp = 0
          let skip = 0
          let fail = 0
          for (const item of entries) {
            if (!isPlain(item)) { skip += 1; continue }
            const bvid = typeof item.bvid === 'string' && BV_RE.test(item.bvid) ? item.bvid
              : (/BV[0-9A-Za-z]{10}/.exec(String(item.url || '')) || [])[0]
            if (!bvid) { skip += 1; continue }
            const partRaw = Number(item.part)
            const part = Number.isSafeInteger(partRaw) && partRaw > 0 ? partRaw : 1
            const entryAt = Number(item.at)
            const input = {
              robotKey,
              accountId,
              site: 'bili',
              videoId: bvid,
              part,
              url: `https://www.bilibili.com/video/${bvid}${part > 1 ? `?p=${part}` : ''}`,
              title: str(item.title, 200),
              author: str(item.author, 100),
              summary: str(item.thought ?? item.visual ?? item.desc ?? '', 1000),
              topics: [],
              trigger: 'auto',
              at: Number.isFinite(entryAt) && entryAt > 0 ? Math.floor(entryAt) : at,
              // 旧冲浪未留「严格正向公开」证据，按保守口径不显式标 publicOnly。
              publicOnly: false,
            }
            try {
              const row = await journal.record(input)
              if (row?.id) journalCreated.push(row.id)
              imp += 1
            } catch (error) {
              if (error?.code === ERROR_CODES.NOT_IMPLEMENTED) { fail = entries.length - imp; break }
              fail += 1
            }
          }
          history.imported += imp
          history.skipped += skip
          history.failed += fail
          if (imp > 0) history.scopes.push({ robotKey, accountId, imported: imp, legacyKeyPrefix: acc.key.slice(0, 12) })
        }
      }
      if (scan.journal.history > 0 && !(store && typeof store.transact === 'function')) {
        scan.notes.push('未配置存储，旧历史仅完整归档，未导入日记')
      }

      // 4) 写 migrations.surf 报告（本模块命名空间）。
      const report = {
        status: 'applied',
        at,
        backup: backupDirName,
        surfDir,
        profileRoot,
        profileRootRel: relative(dataDir, profileRoot),
        sites: desiredSites,
        counts: {
          accounts: scan.accounts.length,
          historyFound: scan.journal.history,
          historyImported: history.imported,
          historySkipped: history.skipped,
          historyFailed: history.failed,
          deliveries: scan.journal.deliveries,
          pending: scan.journal.pending,
          framesFound: scan.frames,
          framesCopied: frameReport.images,
          profilesFound: scan.profiles.length,
          profilesCopied: copiedProfiles.length,
          profileFiles: copiedProfiles.reduce((n, p) => n + p.files, 0),
        },
        accounts: scan.accounts.map((a) => ({
          key: a.key.slice(0, 12), platform: a.platform, selfIdHash: a.selfIdHash, history: a.history,
          deliveries: a.deliveries, pending: a.pending, corrupt: a.corrupt === true,
        })),
        profiles: copiedProfiles,
        frames: frameReport,
        history,
        deliveries: { found: scan.journal.deliveries, imported: 0, note: '旧分享回执只做完整备份与计数，不写入分享账本' },
        settings: {
          present: scan.settings.present,
          keys: scan.settings.keys,
          fields: scan.settings.fields || {},
          hashes: scan.settings.hashes || {},
          subscriptions: scan.settings.subscriptions,
        },
        migration: scan.migration,
        createdDiaryIds: journalCreated,
        notes: scan.notes,
      }
      await withDb((db) => {
        if (!isPlain(db.migrations)) db.migrations = {}
        db.migrations.surf = report
      })
      return { applied: true, at, backup: backupDirName, report }
    } catch (error) {
      // 失败自动撤销：删已导入日记行、恢复文件目标。
      // 撤销失败不覆盖原始错误：两个撤销错误都挂在 cause 链上（原错是 FishError 时原样抛出它）。
      let undoError = null
      try {
        if (journalCreated.length && store && typeof store.transact === 'function') {
          const ids = new Set(journalCreated)
          await store.transact((db) => {
            if (Array.isArray(db.diary)) db.diary = db.diary.filter((r) => !(r && ids.has(r.id)))
            if (isPlain(db.history)) {
              for (const key of Object.keys(db.history)) {
                if (!Array.isArray(db.history[key])) continue
                db.history[key] = db.history[key].filter((r) => !(r && ids.has(r.id)))
                if (db.history[key].length === 0) delete db.history[key]
              }
            }
          })
        }
      } catch (failure) {
        undoError = failure
      }
      try {
        // 无论失败发生在哪一步，都按备份把文件目标还原（新建的删除，被覆盖的从 target-before 拷回）。
        restoreTargetsFromBackup(backupDir, ops)
      } catch (failure) {
        if (!undoError) undoError = failure
      }
      const wrapped = error instanceof FishError
        ? error
        : internal('迁移失败，已尝试撤销本次改动（备份保留在 backups/）', 'apply-failed')
      if (!(error instanceof FishError)) attachCause(wrapped, error)
      if (undoError) attachCause(wrapped, undoError)
      throw wrapped
    }
  }

  // ---------- rollback ----------

  async function rollbackSurf() {
    const db = await readDb()
    const state = isPlain(db?.migrations?.surf) ? db.migrations.surf : null
    if (!state || state.status !== 'applied') return { restored: false, target: 'surf', reason: 'no-applied-migration' }
    const backupName = safeBackupName(state.backup)
    if (!backupName) return { restored: false, target: 'surf', reason: 'bad-backup-name' }
    const backupDir = join(backupsDir || '', backupName)
    // fix8：store 写盘时 deepRedact 会把绝对路径掩成 ***，回滚按相对 dataDir 的路径重算（老形状回退原字段）。
    const relRoot = typeof state.profileRootRel === 'string' ? state.profileRootRel : ''
    const rawRoot = String(state.profileRoot || '')
    const profileRoot = relRoot
      ? resolve(join(dataDir, relRoot))
      : (rawRoot && rawRoot !== '***' && !rawRoot.includes('*') ? resolve(rawRoot) : resolve(join(dataDir, 'browser')))
    const relFrames = state.frames && typeof state.frames.dstRel === 'string' ? state.frames.dstRel : ''
    const rawFrames = state.frames && typeof state.frames.dst === 'string' ? state.frames.dst : ''
    const framesDest = relFrames
      ? resolve(join(dataDir, relFrames))
      : (rawFrames && rawFrames !== '***' && !rawFrames.includes('*') ? rawFrames : join(dataDir, 'frames', 'surf-legacy'))
    const ops = []
    if (Array.isArray(state.profiles)) {
      for (const p of state.profiles) {
        if (!p || p.copied !== true || !p.site) continue
        ops.push({ dst: join(profileRoot, p.site), snapshotRel: `profile-${Buffer.from(String(p.site)).toString('hex')}`, existed: p.replaced === true })
      }
    }
    if (state.frames?.copied) ops.push({ dst: framesDest, snapshotRel: 'frames-surf-legacy', existed: existsSync(join(backupDir, 'target-before', 'frames-surf-legacy')) })
    // 若 target-before 快照存在则视为曾被覆盖，否则删除新建目标。
    for (const op of ops) {
      if (existsSync(join(backupDir, 'target-before', op.snapshotRel))) op.existed = true
    }
    restoreTargetsFromBackup(backupDir, ops)
    const ids = new Set(Array.isArray(state.createdDiaryIds) ? state.createdDiaryIds : [])
    const at = nowMs()
    await withDb((d) => {
      if (ids.size && Array.isArray(d.diary)) d.diary = d.diary.filter((r) => !(r && ids.has(r.id)))
      if (ids.size && isPlain(d.history)) {
        for (const key of Object.keys(d.history)) {
          if (!Array.isArray(d.history[key])) continue
          d.history[key] = d.history[key].filter((r) => !(r && ids.has(r.id)))
          if (d.history[key].length === 0) delete d.history[key]
        }
      }
      if (!isPlain(d.migrations)) d.migrations = {}
      d.migrations.surf = {
        status: 'rolled-back',
        at: state.at,
        rolledBackAt: at,
        backup: backupName,
        counts: state.counts || null,
        removedDiaryRows: ids.size,
        note: '已恢复到迁移前：新建目标删除、被覆盖目从 target-before 还原、导入的旧日记行删除；旧数据目录与备份保留',
      }
    })
    return { restored: true, target: 'surf', backup: backupName, removedDiaryRows: ids.size, at }
  }

  /**
   * @param {'auto'|'fish'|'surf'|{target?: 'auto'|'fish'|'surf'}} [arg]
   */
  async function rollback(arg = 'auto') {
    const target = typeof arg === 'string' ? arg : (arg?.target || 'auto')
    if (!['auto', 'fish', 'surf'].includes(target)) {
      throw new FishError(ERROR_CODES.INVALID_INPUT, '回滚目标只能是 auto / fish / surf')
    }
    if (target === 'fish') return rollbackFish()
    if (target === 'surf') return rollbackSurf()
    const db = await readDb()
    if (db?.migrations?.surf?.status === 'applied') return rollbackSurf()
    if (db && db.version === 2 && (db.migrations?.v1?.backup || latestFishBackup())) return rollbackFish()
    return { restored: false, target: 'auto', reason: 'nothing-to-rollback' }
  }

  // ── 运行时入口（H5）：启动时自动 dryRun 一次把只读清点结果放进状态；apply/rollback 由主人工具或面板显式触发。
  const state = {
    checked: false,
    checkedAt: 0,
    trigger: '',
    running: false,
    report: null,
    error: null,
    lastAction: '',
  }

  /** 只读清点并把结果记入状态（不改任何文件）。trigger 仅作记录：'startup' | 'manual' 等。 */
  async function dryRun(opts = {}) {
    const trigger = typeof opts?.trigger === 'string' && opts.trigger ? opts.trigger.slice(0, 40) : 'manual'
    state.running = true
    try {
      const report = await dryRunSurf()
      state.checked = true
      state.checkedAt = nowMs()
      state.trigger = trigger
      state.report = report
      state.error = null
      return report
    } catch (error) {
      state.checked = true
      state.checkedAt = nowMs()
      state.trigger = trigger
      state.error = { code: error?.code || '', message: error?.message ? String(error.message).slice(0, 200) : 'dry-run-failed' }
      throw error
    } finally {
      state.running = false
    }
  }

  /** 显式迁移（必须 confirm:true，内部走 applySurf 的同一套安全门/备份/幂等）。成功后刷新状态。 */
  async function apply(opts = {}) {
    const result = await applySurf(opts)
    if (result && result.applied === true) {
      state.lastAction = 'apply'
      if (result.report) state.report = result.report
      state.error = null
    }
    return result
  }

  /** 当前迁移状态快照：只读清点结果 + 是否已被应用。未跑过 dryRun 时 checked=false。 */
  function status() {
    const report = state.report
    return {
      checked: state.checked === true,
      checkedAt: state.checkedAt || 0,
      trigger: state.trigger || '',
      running: state.running === true,
      error: state.error ? { ...state.error } : null,
      lastAction: state.lastAction || '',
      applied: state.lastAction === 'apply',
      found: !!(report && report.exists === true),
      surfDir: report ? report.surfDir || null : null,
      surfDirSource: report ? report.surfDirSource || 'none' : 'none',
      hint: report && report.hint ? report.hint : '',
      report: report || null,
    }
  }

  return { migrateFishV1, dryRunSurf, applySurf, rollback, dryRun, apply, status }
}
