/**
 * 最小 ZIP 读写（归属：scripts，W15 发布打包）。
 * 零依赖：只用 Node 内置 zlib / Buffer。只支持单卷、无加密、无 zip64 的普通文件条目，
 * 写：deflate（不可压缩时 store），读：method 0/8，校验 CRC32 与长度。
 * 文件名按 UTF-8（通用标志位 bit 11），固定默认时间戳便于复现构建。
 * 上限：单文件/整包 < 4 GiB、条目数 < 65535；超出时报错而不是静默写坏包。
 */
import { deflateRawSync, inflateRawSync } from 'node:zlib'

const LOCAL_SIG = 0x04034b50
const CENTRAL_SIG = 0x02014b50
const EOCD_SIG = 0x06054b50
const FLAG_UTF8 = 0x0800
const MAX_U32 = 0xffffffff

/** 固定默认时间：2026-12-19 12:00:00（北京时间）→ UTC DOS 时间。 */
const DEFAULT_MTIME = Date.UTC(2026, 11, 19, 4, 0, 0)

const CRC_TABLE = (() => {
  const table = new Uint32Array(256)
  for (let n = 0; n < 256; n += 1) {
    let c = n
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1
    table[n] = c >>> 0
  }
  return table
})()

/** @param {Buffer} buf @returns {number} */
export function crc32(buf) {
  let c = 0xffffffff
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8)
  return (c ^ 0xffffffff) >>> 0
}

function dosStamp(ms) {
  const d = new Date(Number.isFinite(ms) ? ms : DEFAULT_MTIME)
  const year = Math.max(1980, d.getUTCFullYear())
  const date = ((year - 1980) << 9) | ((d.getUTCMonth() + 1) << 5) | d.getUTCDate()
  const time = (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | Math.floor(d.getUTCSeconds() / 2)
  return { date: date & 0xffff, time: time & 0xffff }
}

function normalizeName(name) {
  const clean = String(name).replace(/\\/g, '/').replace(/\/+/g, '/')
  if (!clean || clean.startsWith('/') || /^[A-Za-z]:/.test(clean)) throw new Error(`zip 条目名非法：${name}`)
  for (const seg of clean.split('/')) {
    if (seg === '' || seg === '.' || seg === '..') throw new Error(`zip 条目名非法：${name}`)
  }
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f]/.test(clean)) throw new Error('zip 条目名含控制字符')
  return clean
}

/**
 * @param {{ name: string, data: Buffer | string, mtime?: number }[]} entries
 * @param {{ mtime?: number, level?: number }} [opts]
 * @returns {Buffer}
 */
export function createZip(entries, opts = {}) {
  if (!Array.isArray(entries)) throw new Error('entries 必须是数组')
  if (entries.length > 0xffff) throw new Error('zip 条目数超过 65535（未实现 zip64）')
  const { date, time } = dosStamp(opts.mtime ?? DEFAULT_MTIME)
  const level = opts.level ?? 9
  const locals = []
  const centrals = []
  let offset = 0
  for (const entry of entries) {
    const name = normalizeName(entry.name)
    const raw = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data), 'utf8')
    if (raw.length > MAX_U32) throw new Error(`zip 条目过大（未实现 zip64）：${name}`)
    const crc = crc32(raw)
    const deflated = deflateRawSync(raw, { level })
    const useDeflate = deflated.length < raw.length
    const body = useDeflate ? deflated : raw
    const method = useDeflate ? 8 : 0
    const nameBuf = Buffer.from(name, 'utf8')
    const local = Buffer.alloc(30)
    local.writeUInt32LE(LOCAL_SIG, 0)
    local.writeUInt16LE(20, 4)
    local.writeUInt16LE(FLAG_UTF8, 6)
    local.writeUInt16LE(method, 8)
    local.writeUInt16LE(time, 10)
    local.writeUInt16LE(date, 12)
    local.writeUInt32LE(crc, 14)
    local.writeUInt32LE(body.length, 18)
    local.writeUInt32LE(raw.length, 22)
    local.writeUInt16LE(nameBuf.length, 26)
    local.writeUInt16LE(0, 28)
    if (offset > MAX_U32) throw new Error('zip 超过 4 GiB（未实现 zip64）')
    locals.push(local, nameBuf, body)
    const central = Buffer.alloc(46)
    central.writeUInt32LE(CENTRAL_SIG, 0)
    central.writeUInt16LE((3 << 8) | 20, 4) // made by: unix, 3.0
    central.writeUInt16LE(20, 6)
    central.writeUInt16LE(FLAG_UTF8, 8)
    central.writeUInt16LE(method, 10)
    central.writeUInt16LE(time, 12)
    central.writeUInt16LE(date, 14)
    central.writeUInt32LE(crc, 16)
    central.writeUInt32LE(body.length, 20)
    central.writeUInt32LE(raw.length, 24)
    central.writeUInt16LE(nameBuf.length, 28)
    central.writeUInt16LE(0, 30) // extra
    central.writeUInt16LE(0, 32) // comment
    central.writeUInt16LE(0, 34) // disk start
    central.writeUInt16LE(0, 36) // internal attr
    central.writeUInt32LE((0o100644 << 16) >>> 0, 38) // external attr: -rw-r--r--
    central.writeUInt32LE(offset, 42)
    centrals.push(central, nameBuf)
    offset += local.length + nameBuf.length + body.length
  }
  const cd = Buffer.concat(centrals)
  if (offset > MAX_U32) throw new Error('zip 超过 4 GiB（未实现 zip64）')
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(EOCD_SIG, 0)
  eocd.writeUInt16LE(0, 4)
  eocd.writeUInt16LE(0, 6)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cd.length, 12)
  eocd.writeUInt32LE(offset, 16)
  eocd.writeUInt16LE(0, 20)
  return Buffer.concat([...locals, cd, eocd])
}

/**
 * @param {Buffer} buf
 * @returns {{ name: string, data: Buffer, method: number, crc: number, size: number }[]}
 */
export function readZip(buf) {
  if (!Buffer.isBuffer(buf)) throw new Error('readZip 需要 Buffer')
  let eocd = -1
  const stop = Math.max(0, buf.length - 22 - 0xffff)
  for (let i = buf.length - 22; i >= stop; i -= 1) {
    if (buf.readUInt32LE(i) === EOCD_SIG) { eocd = i; break }
  }
  if (eocd < 0) throw new Error('不是有效的 zip：找不到 EOCD')
  const total = buf.readUInt16LE(eocd + 10)
  const cdSize = buf.readUInt32LE(eocd + 12)
  let p = buf.readUInt32LE(eocd + 16)
  if (total === 0xffff || cdSize === MAX_U32 || p === MAX_U32) throw new Error('不支持 zip64')
  if (p + cdSize > eocd) throw new Error('zip 中央目录越界')
  const out = []
  for (let i = 0; i < total; i += 1) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== CENTRAL_SIG) throw new Error('zip 中央目录损坏')
    const flags = buf.readUInt16LE(p + 8)
    const method = buf.readUInt16LE(p + 10)
    const crc = buf.readUInt32LE(p + 16)
    const csize = buf.readUInt32LE(p + 20)
    const usize = buf.readUInt32LE(p + 24)
    const nameLen = buf.readUInt16LE(p + 28)
    const extraLen = buf.readUInt16LE(p + 30)
    const commentLen = buf.readUInt16LE(p + 32)
    const localOff = buf.readUInt32LE(p + 42)
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString('utf8')
    p += 46 + nameLen + extraLen + commentLen
    if (flags & 0x0001) throw new Error('不支持加密 zip 条目')
    if (usize === MAX_U32 || csize === MAX_U32 || localOff === MAX_U32) throw new Error('不支持 zip64')
    if (localOff + 30 > buf.length || buf.readUInt32LE(localOff) !== LOCAL_SIG) throw new Error(`zip 条目头损坏：${name}`)
    const lNameLen = buf.readUInt16LE(localOff + 26)
    const lExtraLen = buf.readUInt16LE(localOff + 28)
    const dataStart = localOff + 30 + lNameLen + lExtraLen
    const body = buf.subarray(dataStart, dataStart + csize)
    if (body.length !== csize) throw new Error(`zip 条目数据截断：${name}`)
    let data
    if (method === 0) data = Buffer.from(body)
    else if (method === 8) data = inflateRawSync(body)
    else throw new Error(`不支持的 zip 压缩方法 ${method}：${name}`)
    if (data.length !== usize) throw new Error(`zip 条目长度不符：${name}`)
    if (crc32(data) !== crc) throw new Error(`zip 条目 CRC 不符：${name}`)
    out.push({ name: normalizeName(name), data, method, crc, size: usize })
  }
  return out
}
