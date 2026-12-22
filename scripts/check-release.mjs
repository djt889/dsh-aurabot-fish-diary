/**
 * 发布整合检查（归属：scripts，W15）。离线、只读，不写任何文件。
 * 用法：node scripts/check-release.mjs [--root <dir>] [--strict]
 * 错误（errors）会导致退出码 1；提醒（warnings）不阻断，--strict 时也阻断。
 * 检查项：
 *  - 版本三处一致：package.json.version === index.mjs 的 version === CHANGES.md 提到的版本
 *  - 包元数据：type=module、license=CC-BY-NC-SA-4.0、files 白名单含必需项且不含运行数据、作者已填、非官方改编声明
 *  - 许可文件：LICENSE/NOTICE/README/CHANGES/THIRD_PARTY 存在且 UTF-8；LICENSE 哈希与上游/THIRD_PARTY 一致
 *  - vendor MANIFEST 逐文件哈希（40 个文件）
 *  - 工作树根不残留用户运行数据（fish.json / audit.ndjson / backups/ / browser/）
 *  - 提醒：docs/worklog/W*.md 是否都已写进 CHANGES.md；lib 里的 NOT_IMPLEMENTED 桩数量；package.json.files 里尚不存在的目录
 */
import { createHash } from 'node:crypto'
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isUtf8 } from 'node:buffer'
import { LICENSE_SHA256, ROOT, VENDOR_PREFIX, THIRD_PARTY_PREFIX, forbiddenReason } from './package.mjs'

function sha256(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function walkFiles(root, base = root, out = []) {
  for (const name of readdirSync(root).sort()) {
    const full = join(root, name)
    const st = statSync(full)
    if (st.isDirectory()) walkFiles(full, base, out)
    else if (st.isFile()) out.push({ full, rel: full.slice(base.length + 1).replace(/\\/g, '/') })
  }
  return out
}

/**
 * @param {{ root?: string }} [opts]
 * @returns {{ ok: boolean, version: string | null, errors: string[], warnings: string[], checklist: Record<string, boolean> }}
 */
export function checkRelease(opts = {}) {
  const root = resolve(opts.root || ROOT)
  const errors = []
  const warnings = []
  const checklist = {}
  const read = (rel) => readFileSync(join(root, rel))
  const text = (rel) => read(rel).toString('utf8')
  const need = (rel) => {
    const ok = existsSync(join(root, rel))
    if (!ok) errors.push(`缺少必需文件/目录：${rel}`)
    return ok
  }

  // 1) 版本三处一致
  let pkg = null
  if (need('package.json')) {
    try { pkg = JSON.parse(text('package.json')) } catch { errors.push('package.json 不是合法 JSON') }
  }
  let version = pkg?.version || null
  let indexOk = false
  if (need('index.mjs')) {
    const m = /export\s+const\s+version\s*=\s*['"]([^'"]+)['"]/.exec(text('index.mjs'))
    if (!m) errors.push('index.mjs 未找到 export const version')
    else if (version && m[1] !== version) errors.push(`版本不一致：package.json=${version}，index.mjs=${m[1]}`)
    else indexOk = true
  }
  let changes = ''
  if (need('CHANGES.md')) {
    changes = text('CHANGES.md')
    if (version && !changes.includes(version)) errors.push(`CHANGES.md 没有提到当前版本 ${version}`)
  }
  checklist.versionConsistent = indexOk && !!version

  // 2) 包元数据
  if (pkg) {
    if (pkg.type !== 'module') errors.push('package.json type 应为 module')
    if (pkg.license !== 'CC-BY-NC-SA-4.0') errors.push('package.json license 应为 CC-BY-NC-SA-4.0')
    if (!String(pkg.author || '').trim() || /待定/.test(String(pkg.author))) errors.push('package.json author 应填写真实发布者')
    if (!Array.isArray(pkg.contributors) || !pkg.contributors.some((c) => /非官方改编/.test(String(c)))) {
      errors.push('package.json contributors 应写明原作者与非官方改编')
    }
    if (pkg.private !== true && version && !/^\d+\.\d+\.\d+/.test(version)) errors.push('package.json version 不是 semver')
    const files = Array.isArray(pkg.files) ? pkg.files : []
    for (const must of ['index.mjs', 'lib/', 'vendor/', 'THIRD_PARTY/', 'LICENSE', 'NOTICE', 'CHANGES.md', 'README.md']) {
      if (!files.includes(must)) errors.push(`package.json files 白名单缺少 ${must}`)
    }
    if (!files.some((f) => f.startsWith('docs/'))) errors.push('package.json files 白名单缺少 docs/ 下的用户文档')
    for (const entry of files) {
      const why = forbiddenReason(entry.replace(/\/$/, ''))
      if (why) errors.push(`package.json files 白名单含敏感/运行数据项 ${entry}（${why}）`)
      if (!existsSync(join(root, entry.replace(/\/$/, '')))) warnings.push(`package.json files 列出的 ${entry} 目前不存在（打包会跳过）`)
    }
  }
  let readme = ''
  if (need('README.md')) {
    readme = text('README.md')
    if (!/非官方/.test(readme)) errors.push('README.md 缺少「非官方改编」声明')
    if (!/CC BY-NC-SA 4\.0/.test(readme)) errors.push('README.md 未写明 CC BY-NC-SA 4.0 许可')
  }
  let notice = ''
  if (need('NOTICE')) {
    notice = text('NOTICE')
    if (!/MIT/.test(notice) || !/CC BY-NC-SA 4\.0/.test(notice)) errors.push('NOTICE 未保留 MIT 与 CC BY-NC-SA 4.0 的许可冲突记录')
    if (!/64e30a7f01c837be8959f5a122e0c0543796ec05/.test(notice)) errors.push('NOTICE 未固定上游提交 64e30a7…')
    if (pkg && !notice.includes(String(pkg.author || '').split(' ')[0])) warnings.push('NOTICE 未写明发布者（与 package.json author 不一致）')
  }
  if (changes && !/B0|许可|来源/.test(changes)) warnings.push('CHANGES.md 未见许可/来源修改说明段')
  checklist.metadata = errors.length === 0

  // 3) 许可文件 UTF-8 + 哈希
  for (const rel of ['LICENSE', 'NOTICE', 'CHANGES.md', 'README.md']) {
    if (!existsSync(join(root, rel))) continue
    const buf = read(rel)
    if (buf.length === 0) errors.push(`${rel} 为空`)
    else if (!isUtf8(buf)) errors.push(`${rel} 不是合法 UTF-8`)
  }
  if (need('LICENSE')) {
    const got = sha256(read('LICENSE'))
    if (got !== LICENSE_SHA256) errors.push(`LICENSE 哈希不符（应为上游 CC BY-NC-SA 4.0 原文）：${got}`)
    if (got === LICENSE_SHA256) checklist.licenseHash = true
  }
  for (const copy of [`${VENDOR_PREFIX}LICENSE`, `${THIRD_PARTY_PREFIX}LICENSE`]) {
    if (existsSync(join(root, copy)) && existsSync(join(root, 'LICENSE'))) {
      if (sha256(read(copy)) !== sha256(read('LICENSE'))) errors.push(`${copy} 与根 LICENSE 不一致`)
    } else errors.push(`缺少 ${copy}`)
  }
  if (need(`${THIRD_PARTY_PREFIX}UPSTREAM-METADATA.txt`)) {
    const metaBuf = read(`${THIRD_PARTY_PREFIX}UPSTREAM-METADATA.txt`)
    if (!isUtf8(metaBuf)) errors.push('THIRD_PARTY UPSTREAM-METADATA.txt 不是合法 UTF-8')
    if (!/64e30a7f01c837be8959f5a122e0c0543796ec05/.test(metaBuf.toString('utf8'))) errors.push('THIRD_PARTY UPSTREAM-METADATA.txt 未固定上游提交')
  }

  // 4) vendor MANIFEST 逐文件
  const vendorDir = join(root, 'vendor', 'bilibili-browse-64e30a7')
  let vendorOk = false
  if (existsSync(join(vendorDir, 'MANIFEST.sha256'))) {
    const rows = text(`${VENDOR_PREFIX}MANIFEST.sha256`).split(/\r?\n/).filter(Boolean)
    const listed = new Map()
    for (const line of rows) {
      const m = /^([a-f0-9]{64})  (.+)$/.exec(line)
      if (!m) { errors.push(`vendor MANIFEST 行格式非法：${line.slice(0, 80)}`); continue }
      listed.set(m[2], m[1])
      const f = join(vendorDir, ...m[2].split('/'))
      if (!existsSync(f)) { errors.push(`vendor 文件缺失：${m[2]}`); continue }
      if (sha256(readFileSync(f)) !== m[1]) errors.push(`vendor 文件哈希不符：${m[2]}`)
    }
    const actual = walkFiles(vendorDir).map((x) => x.rel).filter((r) => r !== 'MANIFEST.sha256')
    for (const rel of actual) if (!listed.has(rel)) errors.push(`vendor 目录多出 MANIFEST 未列文件：${rel}`)
    if (listed.size !== 40) errors.push(`vendor MANIFEST 应列 40 个文件，实际 ${listed.size}`)
    vendorOk = listed.size === 40
  } else errors.push('缺少 vendor MANIFEST.sha256')
  if (vendorOk) checklist.vendorManifest = true

  // 5) 工作树根不残留用户运行数据
  for (const banned of ['fish.json', 'audit.ndjson', 'backups', 'browser', '.env']) {
    if (existsSync(join(root, banned))) errors.push(`工作树根出现运行数据/凭据：${banned}（不应进入发布树）`)
  }
  if (existsSync(vendorDir)) {
    for (const banned of ['backups', 'browser', 'profiles']) {
      if (existsSync(join(vendorDir, banned))) errors.push(`vendor 内出现运行数据目录：${banned}`)
    }
  }

  // 6) 提醒：worklog 汇总、未实现桩、残留 NOT_IMPLEMENTED
  const worklogDir = join(root, 'docs', 'worklog')
  if (existsSync(worklogDir)) {
    const logs = readdirSync(worklogDir).filter((f) => /^W\d+.*\.md$/i.test(f)).sort()
    const missingLogs = logs.filter((f) => !changes.includes(f.replace(/\.md$/i, '')))
    if (missingLogs.length) warnings.push(`CHANGES.md 尚未提及这些 worklog：${missingLogs.join('、')}（发布整合时需合并修改说明）`)
    if (!logs.length) warnings.push('docs/worklog/ 尚无工作包记录')
  } else warnings.push('尚无 docs/worklog/ 目录')
  let stubCount = 0
  const libDir = join(root, 'lib')
  if (existsSync(libDir)) {
    for (const { full, rel } of walkFiles(libDir)) {
      if (!rel.endsWith('.mjs')) continue
      const src = readFileSync(full, 'utf8')
      if (/throw\s+notImplemented\(|\bnotImplemented\(['"]/.test(src)) stubCount += 1
    }
    if (stubCount) warnings.push(`lib/ 仍有 ${stubCount} 个文件含 notImplemented(...) 桩（发布前应由各工作包清零，或确认是兼容占位）`)
  }
  const entryFile = join(root, 'lib', 'entry.mjs')
  if (existsSync(entryFile) && !existsSync(join(root, 'lib', 'config', 'index.mjs'))) warnings.push('lib/config/index.mjs 缺失')
  // 测试与脚本不进包
  if (pkg && Array.isArray(pkg.files)) {
    for (const bad of ['tests/', 'scripts/']) if (pkg.files.includes(bad)) errors.push(`package.json files 不应包含 ${bad}`)
  }

  return { ok: errors.length === 0, version, errors, warnings, checklist, stubCount, root }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const i = args.indexOf('--root')
  const root = i >= 0 ? resolve(args[i + 1]) : ROOT
  const res = checkRelease({ root })
  const strict = args.includes('--strict')
  console.log(JSON.stringify(res, null, 2))
  if (!res.ok || (strict && res.warnings.length > 0)) process.exit(1)
}
