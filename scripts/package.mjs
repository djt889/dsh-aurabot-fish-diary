/**
 * 发布打包与包体校验（归属：scripts，W15 发布收尾）。
 * 用法：
 *   node scripts/package.mjs                 # 按 package.json 的 files 打包到 dist/fish-diary-v<version>.zip
 *   node scripts/package.mjs --out <zip>     # 指定输出
 *   node scripts/package.mjs --verify <zip>  # 只校验已有 zip
 * 打包白名单 = package.json + package.json.files 列出的文件/目录；黑名单兜底拒绝运行数据
 *（fish.json、audit.ndjson、backups/、browser/、tests/、scripts/、隐藏文件等）。
 * 包内根 MANIFEST.sha256 逐文件列 SHA-256（不含自身）；重复构建同一输入得到相同字节。
 */
import { createHash } from 'node:crypto'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUtf8 } from 'node:buffer'
import { createZip, readZip } from './zip.mjs'

export const ROOT = dirname(dirname(fileURLToPath(import.meta.url)))
export const LICENSE_SHA256 = 'e66c269d4819aaab34b49ef5220c4ddab6756f21bb5180761a4eb8561f2b7bbd'
export const MANIFEST_NAME = 'MANIFEST.sha256'
export const VENDOR_PREFIX = 'vendor/bilibili-browse-64e30a7/'
export const THIRD_PARTY_PREFIX = 'THIRD_PARTY/bilibili-browse/'
const FORBIDDEN_SEGMENTS = new Set(['tests', 'scripts', 'backups', 'browser', 'node_modules', '.git', 'dist', 'profiles', 'coverage'])
const REQUIRED_ENTRIES = [
  'package.json', 'index.mjs', 'lib', 'docs', 'vendor', 'THIRD_PARTY', 'LICENSE', 'NOTICE', 'CHANGES.md', 'README.md',
  MANIFEST_NAME, `${VENDOR_PREFIX}LICENSE`, `${VENDOR_PREFIX}MANIFEST.sha256`,
  `${THIRD_PARTY_PREFIX}LICENSE`, `${THIRD_PARTY_PREFIX}UPSTREAM-METADATA.txt`, `${THIRD_PARTY_PREFIX}MANIFEST.sha256`,
]
const TEXT_TO_CHECK = ['LICENSE', 'NOTICE', 'CHANGES.md', 'README.md']

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

/** 返回禁止原因；空串表示允许。 */
export function forbiddenReason(name) {
  const clean = String(name).replace(/\\/g, '/')
  const parts = clean.split('/')
  const base = parts[parts.length - 1]
  const badSeg = parts.find((p) => FORBIDDEN_SEGMENTS.has(p))
  if (badSeg) return `禁止目录 ${badSeg}/`
  if (/^fish\.json$/i.test(base)) return '运行数据 fish.json'
  if (/^fish-v\d+.*\.json$/i.test(base)) return `迁移备份/运行数据 ${base}`
  if (/\.ndjson$/i.test(base)) return `运行日志/审计 ${base}`
  if (/\.(tmp|log|sqlite|db)$/i.test(base)) return `运行产物 ${base}`
  if (/^\.env/i.test(base)) return `环境变量文件 ${base}`
  if (/^(cookies?|login data|local state|web data|history)$/i.test(base)) return `疑似浏览器凭据/资料 ${base}`
  if (parts.some((p) => p.startsWith('.') && p.length > 1)) return `隐藏文件/目录 ${clean}`
  return ''
}

function readPkg(root) {
  return JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'))
}

/** 按 package.json 白名单递归收集待打包文件（相对 root，用 / 分隔）。 */
export function collectPackageFiles(root = ROOT) {
  const pkg = readPkg(root)
  const wanted = ['package.json', ...(Array.isArray(pkg.files) ? pkg.files : [])]
  const files = []
  const missing = []
  const skipped = []
  const seen = new Set()
  const addFile = (full, rel) => {
    if (seen.has(rel)) return
    const why = forbiddenReason(rel)
    if (why) { skipped.push({ path: rel, reason: why }); return }
    seen.add(rel)
    files.push(rel)
  }
  const walk = (dir, base) => {
    for (const name of readdirSync(dir).sort()) {
      if (name.startsWith('.')) { skipped.push({ path: relative(root, join(dir, name)).split(sep).join('/'), reason: '隐藏文件' }); continue }
      const full = join(dir, name)
      const st = lstatSync(full)
      if (st.isSymbolicLink()) { skipped.push({ path: relative(root, full).split(sep).join('/'), reason: '符号链接' }); continue }
      const rel = relative(base, full).split(sep).join('/')
      if (st.isDirectory()) walk(full, base)
      else if (st.isFile()) addFile(full, rel)
    }
  }
  for (const entry of wanted) {
    if (typeof entry !== 'string' || !entry || entry.includes('..')) continue
    const relEntry = entry.replace(/\\/g, '/').replace(/\/+$/, '')
    const full = join(root, relEntry)
    if (!existsSync(full)) { missing.push(relEntry); continue }
    const st = lstatSync(full)
    if (st.isSymbolicLink()) { skipped.push({ path: relEntry, reason: '符号链接' }); continue }
    if (st.isDirectory()) walk(full, root)
    else if (st.isFile()) addFile(full, relEntry)
  }
  files.sort()
  return { pkg, files, missing, skipped }
}

function manifestText(files, dataOf) {
  const lines = files.map((f) => `${sha256(dataOf(f))}  ${f}`)
  return `${lines.join('\n')}\n`
}

/**
 * 打包：写 `<out>.tmp` 再原子改名。返回构建摘要（不含时间戳，便于复现）。
 * @param {{ root?: string, out?: string, mtime?: number }} [opts]
 */
export function buildPackage(opts = {}) {
  const root = resolve(opts.root || ROOT)
  const { pkg, files, missing, skipped } = collectPackageFiles(root)
  if (!opts.out) throw new Error('缺少输出路径 out')
  const out = resolve(opts.out)
  const entries = files.map((name) => ({ name, data: readFileSync(join(root, ...name.split('/'))) }))
  const has = (name) => {
    const hit = entries.find((e) => e.name === name)
    return hit && hit.data
  }
  const manifest = manifestText(files, (f) => {
    const hit = entries.find((e) => e.name === f)
    return hit.data
  })
  entries.push({ name: MANIFEST_NAME, data: Buffer.from(manifest, 'utf8') })
  const zip = createZip(entries, { mtime: opts.mtime })
  mkdirSync(dirname(out), { recursive: true })
  const tmp = `${out}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, zip)
    if (!readFileSync(tmp).equals(zip)) throw new Error('zip 回读不一致')
    renameSync(tmp, out)
  } catch (error) {
    try { rmSync(tmp, { force: true }) } catch { /* 忽略 */ }
    throw error
  }
  return { out, bytes: zip.length, sha256: sha256(zip), fileCount: files.length, version: pkg.version, missing, skipped }
}

function parseManifest(text) {
  const rows = []
  const lines = String(text).split(/\r?\n/).filter((l) => l.length > 0)
  for (const line of lines) {
    const m = /^([a-f0-9]{64})  (.+)$/.exec(line)
    if (!m) return { error: `清单行格式非法：${line.slice(0, 80)}`, rows: [] }
    rows.push({ sha: m[1], path: m[2] })
  }
  return { rows }
}

/**
 * 在 zip 的 entries Map 上校验某个目录前缀的 MANIFEST。
 * vendor 的 MANIFEST.sha256 是 `<sha>  <path>` 逐文件哈希；THIRD_PARTY 的是纯文件名清单。
 */
function verifySubManifest(map, prefix, errors, label, { hashed = true } = {}) {
  const manifestName = `${prefix}MANIFEST.sha256`
  if (!map.has(manifestName)) { errors.push(`缺少 ${manifestName}`); return 0 }
  const text = map.get(manifestName).toString('utf8')
  let rows
  if (hashed) {
    const parsed = parseManifest(text)
    if (parsed.error) { errors.push(`${manifestName}：${parsed.error}`); return 0 }
    rows = parsed.rows
  } else {
    rows = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).map((path) => ({ path, sha: null }))
  }
  const listed = new Set()
  for (const row of rows) {
    if (row.path.startsWith('/') || row.path.split('/').includes('..')) { errors.push(`${manifestName} 含越界路径 ${row.path}`); continue }
    listed.add(row.path)
    const name = `${prefix}${row.path}`
    if (!map.has(name)) { errors.push(`${label} 清单列出的文件不在包内：${name}`); continue }
    if (row.sha && sha256(map.get(name)) !== row.sha) errors.push(`${label} 文件哈希不符：${name}`)
  }
  const actual = [...map.keys()].filter((n) => n.startsWith(prefix) && n !== manifestName)
  for (const name of actual) {
    if (!listed.has(name.slice(prefix.length))) errors.push(`${label} 多出清单未列文件：${name}`)
  }
  if (rows.length === 0) errors.push(`${label} 清单为空`)
  return rows.length
}

/**
 * 校验一个 zip 包。只读 zip（与可选的本仓库 root 对比版本/LICENSE）。
 * @param {string} zipPath
 * @param {{ root?: string }} [opts]
 */
export function verifyPackage(zipPath, opts = {}) {
  const root = opts.root ? resolve(opts.root) : null
  const errors = []
  const warnings = []
  let entries
  try {
    entries = readZip(readFileSync(zipPath))
  } catch (error) {
    return { ok: false, errors: [`无法读取 zip：${error?.message || error}`], warnings, files: 0 }
  }
  const map = new Map()
  for (const e of entries) {
    if (map.has(e.name)) errors.push(`zip 条目重复：${e.name}`)
    map.set(e.name, e.data)
    const why = forbiddenReason(e.name)
    if (why) errors.push(`包内含禁止条目 ${e.name}（${why}）`)
  }
  // 必需文件存在
  for (const req of REQUIRED_ENTRIES) {
    if (map.has(req)) continue
    if (req === 'lib' || req === 'docs' || req === 'vendor' || req === 'THIRD_PARTY') {
      if (![...map.keys()].some((n) => n.startsWith(`${req}/`))) errors.push(`包内缺少 ${req}/ 内容`)
    } else errors.push(`包内缺少必需文件 ${req}`)
  }
  // 文本文件必须是合法 UTF-8 且非空
  for (const name of TEXT_TO_CHECK) {
    if (!map.has(name)) continue
    const buf = map.get(name)
    if (buf.length === 0) { errors.push(`${name} 为空`); continue }
    if (!isUtf8(buf)) errors.push(`${name} 不是合法 UTF-8`)
  }
  // LICENSE：根 / 上游副本 / THIRD_PARTY 副本必须同哈希，且等于已知 CC BY-NC-SA 4.0 原文哈希
  const license = map.get('LICENSE')
  if (license) {
    const got = sha256(license)
    if (got !== LICENSE_SHA256) errors.push(`LICENSE 哈希不符：${got}`)
    for (const copy of [`${VENDOR_PREFIX}LICENSE`, `${THIRD_PARTY_PREFIX}LICENSE`]) {
      if (map.has(copy) && sha256(map.get(copy)) !== got) errors.push(`${copy} 与根 LICENSE 不一致`)
    }
    if (!license.toString('utf8').includes('Attribution-NonCommercial-ShareAlike 4.0 International')) {
      errors.push('LICENSE 不是 CC BY-NC-SA 4.0 原文')
    }
  }
  // 根 MANIFEST：列出除自身外的每个文件且哈希一致
  if (map.has(MANIFEST_NAME)) {
    const parsed = parseManifest(map.get(MANIFEST_NAME).toString('utf8'))
    if (parsed.error) errors.push(`${MANIFEST_NAME}：${parsed.error}`)
    else {
      const listed = new Set()
      for (const row of parsed.rows) {
        if (row.path === MANIFEST_NAME) { errors.push('MANIFEST 不应列出自身'); continue }
        if (row.path.startsWith('/') || row.path.split('/').includes('..')) { errors.push(`MANIFEST 含越界路径 ${row.path}`); continue }
        if (listed.has(row.path)) { errors.push(`MANIFEST 重复列出 ${row.path}`); continue }
        listed.add(row.path)
        if (!map.has(row.path)) { errors.push(`MANIFEST 列出的文件不在包内：${row.path}`); continue }
        if (sha256(map.get(row.path)) !== row.sha) errors.push(`文件哈希与 MANIFEST 不符：${row.path}`)
      }
      for (const name of map.keys()) {
        if (name !== MANIFEST_NAME && !listed.has(name)) errors.push(`包内文件未列入 MANIFEST：${name}`)
      }
    }
  }
  // vendor / THIRD_PARTY 清单
  const vendorCount = verifySubManifest(map, VENDOR_PREFIX, errors, 'vendor')
  if (vendorCount !== 40) errors.push(`vendor 清单应有 40 个文件，实际清单 ${vendorCount} 条`)
  // 整合阶段补：THIRD_PARTY 的 MANIFEST.sha256 是纯文件名清单（LICENSE + UPSTREAM-METADATA.txt）。
  const thirdCount = verifySubManifest(map, THIRD_PARTY_PREFIX, errors, 'THIRD_PARTY', { hashed: false })
  if (thirdCount !== 2) errors.push(`THIRD_PARTY 清单应有 2 个文件，实际清单 ${thirdCount} 条`)
  const meta = map.get(`${THIRD_PARTY_PREFIX}UPSTREAM-METADATA.txt`)
  if (meta && (!isUtf8(meta) || !/64e30a7f01c837be8959f5a122e0c0543796ec05/.test(meta.toString('utf8')))) {
    errors.push('THIRD_PARTY 上游元数据不是合法 UTF-8 或未固定上游提交')
  }
  for (const name of map.keys()) {
    if (name.startsWith(THIRD_PARTY_PREFIX) && ![`${THIRD_PARTY_PREFIX}LICENSE`, `${THIRD_PARTY_PREFIX}UPSTREAM-METADATA.txt`, `${THIRD_PARTY_PREFIX}MANIFEST.sha256`].includes(name)) {
      errors.push(`THIRD_PARTY 出现预期之外的文件：${name}`)
    }
  }
  // NOTICE / README / CHANGES 关键声明
  const notice = map.get('NOTICE')?.toString('utf8') || ''
  if (!/MIT/.test(notice) || !/CC BY-NC-SA 4\.0/.test(notice)) errors.push('NOTICE 未保留许可冲突记录（MIT vs CC BY-NC-SA 4.0）')
  if (!/64e30a7f01c837be8959f5a122e0c0543796ec05/.test(notice)) errors.push('NOTICE 未固定上游提交')
  const readme = map.get('README.md')?.toString('utf8') || ''
  if (!/非官方/.test(readme)) errors.push('README.md 缺少「非官方改编」声明')
  // 与工作树对照：包不能是旧版本 / 旧 LICENSE
  let pkg = null
  try { pkg = JSON.parse(map.get('package.json')?.toString('utf8') || 'null') } catch { errors.push('package.json 不是合法 JSON') }
  if (pkg) {
    if (pkg.license !== 'CC-BY-NC-SA-4.0') errors.push(`package.json license 应为 CC-BY-NC-SA-4.0，实际 ${pkg.license}`)
    if (pkg.type !== 'module') errors.push('package.json type 应为 module')
    if (typeof pkg.version !== 'string' || !/^\d+\.\d+\.\d+/.test(pkg.version)) errors.push('package.json version 非法')
    if (!Array.isArray(pkg.files) || pkg.files.length === 0) errors.push('package.json files 白名单缺失')
    if (!String(pkg.author || '').trim()) errors.push('package.json author 缺失')
    if (root && existsSync(join(root, 'package.json'))) {
      try {
        const cur = readPkg(root)
        if (cur.version !== pkg.version) errors.push(`包版本 ${pkg.version} 与工作树 ${cur.version} 不一致（包已过期）`)
      } catch { warnings.push('无法读取工作树 package.json 做版本对比') }
    }
  }
  if (root && existsSync(join(root, 'LICENSE'))) {
    if (license && sha256(readFileSync(join(root, 'LICENSE'))) !== sha256(license)) errors.push('包内 LICENSE 与工作树根 LICENSE 不一致')
  }
  return { ok: errors.length === 0, errors, warnings, files: entries.length, version: pkg?.version || null, entryNames: [...map.keys()] }
}

function argValue(args, flag) {
  const i = args.indexOf(flag)
  return i >= 0 ? args[i + 1] : null
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const root = resolve(argValue(args, '--root') || ROOT)
  const verify = argValue(args, '--verify')
  if (verify) {
    const res = verifyPackage(resolve(verify), { root })
    console.log(JSON.stringify(res, null, 2))
    process.exit(res.ok ? 0 : 1)
  }
  let out = argValue(args, '--out')
  if (!out) {
    const pkg = readPkg(root)
    out = join(root, 'dist', `fish-diary-v${pkg.version}.zip`)
  }
  const built = buildPackage({ root, out })
  const res = verifyPackage(built.out, { root })
  console.log(JSON.stringify({ built, verify: { ok: res.ok, errors: res.errors, warnings: res.warnings, files: res.files } }, null, 2))
  if (!res.ok) process.exit(1)
}
