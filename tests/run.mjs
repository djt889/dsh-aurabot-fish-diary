/**
 * 一键离线测试：v0.1 基线 check*.mjs + v1 tests/*.test.mjs。
 * 用法：node tests/run.mjs
 */
import { readdirSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const checks = readdirSync(root).filter((f) => /^check.*\.mjs$/.test(f)).sort()
const unitDir = join(root, 'tests')
const units = readdirSync(unitDir).filter((f) => /\.test\.mjs$/.test(f)).sort().map((f) => join('tests', f))
const files = [...checks, ...units]
const result = spawnSync(process.execPath, ['--test', ...files], { cwd: root, stdio: 'inherit' })
process.exit(result.status ?? 1)
