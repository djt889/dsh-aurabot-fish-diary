import { createHash, randomUUID } from 'node:crypto'

/**
 * 稳定键：同样的入参永远得到同样的 64 位十六进制串（用于作用域键、幂等键）。
 * @param {...unknown} parts
 * @returns {string}
 */
export function stableKey(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex')
}

/**
 * 短键：取稳定键前 24 位十六进制（与 v0.1 请求编号长度一致）。
 * @param {...unknown} parts
 */
export function shortKey(...parts) {
  return stableKey(...parts).slice(0, 24)
}

/**
 * 随机操作编号；prefix 便于在审计里定位来源。
 * @param {string} [prefix]
 */
export function newId(prefix = 'req') {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`
}

/** @param {string} text */
export function hashText(text) {
  return createHash('sha256').update(String(text)).digest('hex')
}

/** fix8：对外/落盘展示用的短打码（12 位十六进制，与私信 peerTag 同口径）。 */
export function hash12(value) {
  return hashText(String(value ?? '')).slice(0, 12)
}

/** 平台私信来源（B 站/抖音）：对方 uid/会话 id 在这些来源只留 hash12。 */
export function isPlatformChannel(source) {
  if (!source || typeof source !== 'object') return false
  const platform = String(source.platform ?? source.site ?? '').trim().toLowerCase()
  return platform === 'bili' || platform === 'bilibili' || platform === 'douyin' || platform === '抖音'
}
