/**
 * B0 合规自检：许可元数据、上游冲突留痕、vendor 清单逐文件 SHA-256。
 * 运行：node check-license.mjs（也可被 node --test 收集）。
 */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { dirname, join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(root, p), 'utf8')
const sha = (p) => createHash('sha256').update(readFileSync(p)).digest('hex')
const LICENSE_SHA = 'e66c269d4819aaab34b49ef5220c4ddab6756f21bb5180761a4eb8561f2b7bbd'
const COMMIT = '64e30a7f01c837be8959f5a122e0c0543796ec05'

const pkg = JSON.parse(read('package.json'))
assert.equal(pkg.license, 'CC-BY-NC-SA-4.0', 'package.json license 必须是 CC-BY-NC-SA-4.0')
assert.ok(pkg.author && pkg.author.length > 0, 'package.json 需要 author')
assert.equal(pkg.name, '@dafeiyu/fish-diary', '包名暂留 @dafeiyu/fish-diary')
assert.ok(String(pkg.author).includes('djt889'), 'author 应为发布者 djt889')

for (const p of ['LICENSE', 'THIRD_PARTY/bilibili-browse/LICENSE', 'vendor/bilibili-browse-64e30a7/LICENSE']) {
  assert.equal(sha(join(root, p)), LICENSE_SHA, `${p} 必须与上游 LICENSE 逐字节相同`)
}
const licenseText = read('LICENSE')
assert.match(licenseText, /Attribution-NonCommercial-ShareAlike 4\.0 International/)
assert.ok(licenseText.length > 20000, 'LICENSE 应为完整 CC BY-NC-SA 4.0 正文')
assert.match(licenseText, /Section 4\s+--\s+Sui Generis Database Rights/i, '许可正文应包含完整条款')

const notice = read('NOTICE')
for (const token of [
  'shangxueink',
  'https://github.com/shangxueink/dsh-aurabot-qq-market-dev-plugins',
  'data/modules/bilibili-browse',
  '1.4.0',
  COMMIT,
  '2026-12-17',
  '2026-12-19',
  'CC BY-NC-SA 4.0',
  'MIT',
  '冲突',
  '非官方改编',
  'djt889',
]) {
  assert.ok(notice.includes(token), `NOTICE 缺少：${token}`)
}

const meta = read('THIRD_PARTY/bilibili-browse/UPSTREAM-METADATA.txt')
assert.ok(meta.includes('"license": "MIT"'), '上游元数据须保留 MIT 字段摘录')
assert.ok(meta.includes('Attribution-NonCommercial-ShareAlike 4.0 International'))
assert.ok(meta.includes(LICENSE_SHA), '上游元数据须记录 LICENSE SHA-256')

const readme = read('README.md')
assert.ok(readme.includes('## 来源与致谢'), 'README 需要「来源与致谢」')
for (const token of ['shangxueink', COMMIT, 'CC BY-NC-SA 4.0', 'djt889', '非官方改编']) {
  assert.ok(readme.includes(token), `README 缺少：${token}`)
}

const changes = read('CHANGES.md')
for (const token of ['CC-BY-NC-SA-4.0', COMMIT, '修改说明']) {
  assert.ok(changes.includes(token), `CHANGES.md 缺少：${token}`)
}

// vendor 清单：清单里每个文件哈希一致；目录里除 MANIFEST 外没有漏列的文件
const vendor = join(root, 'vendor', 'bilibili-browse-64e30a7')
const manifestPath = join(vendor, 'MANIFEST.sha256')
assert.ok(existsSync(manifestPath), '缺少 vendor MANIFEST.sha256')
const listed = new Map()
for (const line of readFileSync(manifestPath, 'utf8').split(/\r?\n/).filter(Boolean)) {
  const m = /^([a-f0-9]{64}) {2}(.+)$/.exec(line)
  assert.ok(m, `MANIFEST 行格式错误：${line}`)
  assert.ok(!listed.has(m[2]), `MANIFEST 重复：${m[2]}`)
  listed.set(m[2], m[1])
}
function walk(dir, out = []) {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else out.push(relative(vendor, full).split(sep).join('/'))
  }
  return out
}
const actual = walk(vendor).filter((p) => p !== 'MANIFEST.sha256').sort()
assert.deepEqual([...listed.keys()].sort(), actual, 'MANIFEST 必须覆盖 vendor 目录每个文件（自身除外）')
for (const [rel, want] of listed) {
  assert.equal(sha(join(vendor, rel)), want, `vendor 文件哈希不符：${rel}`)
}
const vendorPkg = JSON.parse(readFileSync(join(vendor, 'package.json'), 'utf8'))
assert.equal(vendorPkg.version, '1.4.0')
assert.equal(vendorPkg.license, 'MIT', 'vendor package.json 应保留上游原始 MIT 字段以供冲突留痕')
assert.equal(listed.size, 40, '上游子树应有 40 个文件')

console.log(`许可与来源自检通过：LICENSE 全文、NOTICE 冲突留痕、vendor ${listed.size} 个文件 SHA-256 一致`)
