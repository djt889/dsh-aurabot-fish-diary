import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { randomUUID } from 'node:crypto'

/**
 * 读 JSON；文件不存在或解析失败返回 fallback，不覆盖坏文件（由调用方决定是否备份）。
 * @param {string} file
 * @param {unknown} [fallback]
 */
export function readJson(file, fallback = undefined) {
  if (!file || !existsSync(file)) return fallback
  return JSON.parse(readFileSync(file, 'utf8'))
}

/**
 * 原子写 JSON：同目录临时文件 + rename；0600 权限；不留半截文件。
 * @param {string} file
 * @param {unknown} value
 */
export function writeJsonAtomic(file, value) {
  if (!file) throw new Error('缺少写入路径')
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600, flush: true })
    renameSync(tmp, file)
  } catch (error) {
    try {
      rmSync(tmp, { force: true })
    } catch {
      // 清理失败不掩盖原始错误
    }
    throw error
  }
}
