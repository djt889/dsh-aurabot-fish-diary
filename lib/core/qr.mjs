/**
 * 小二维码生成器：字节模式、纠错等级 L、版本 1～10（最多 271 字节），输出 PNG data:URL。
 * 只给面板扫码用（B 站 App 绑定链接约 100 字节）；不加依赖，按 ISO/IEC 18004 自己写。
 */
import { deflateSync, crc32 } from 'node:zlib'

// 每个版本（L 级）：[每块纠错码字数, [块数, 每块数据码字数]...]
const BLOCKS_L = [null,
  [7, [1, 19]], [10, [1, 34]], [15, [1, 55]], [20, [1, 80]], [26, [1, 108]],
  [18, [2, 68]], [20, [2, 78]], [24, [2, 97]], [30, [2, 116]], [18, [2, 68], [2, 69]]]
const ALIGN = [null, [], [6, 18], [6, 22], [6, 26], [6, 30], [6, 34], [6, 22, 38], [6, 24, 42], [6, 26, 46], [6, 28, 50]]

const EXP = new Uint8Array(512)
const LOG = new Uint8Array(256)
for (let i = 0, x = 1; i < 255; i++) { EXP[i] = x; LOG[x] = i; x <<= 1; if (x & 0x100) x ^= 0x11d }
for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255]
const mul = (a, b) => (a && b ? EXP[LOG[a] + LOG[b]] : 0)

function rsRemainder(data, n) {
  let gen = [1]
  for (let i = 0; i < n; i++) {
    const next = new Array(gen.length + 1).fill(0)
    for (let j = 0; j < gen.length; j++) { next[j] ^= gen[j]; next[j + 1] ^= mul(gen[j], EXP[i]) }
    gen = next
  }
  const rem = new Array(n).fill(0)
  for (const b of data) {
    const f = b ^ rem[0]
    rem.shift(); rem.push(0)
    for (let j = 0; j < n; j++) rem[j] ^= mul(gen[j + 1], f)
  }
  return rem
}

function codewords(bytes, ver) {
  const [ecLen, ...groups] = BLOCKS_L[ver]
  const total = groups.reduce((s, [n, d]) => s + n * d, 0)
  const bits = []
  const put = (v, len) => { for (let i = len - 1; i >= 0; i--) bits.push((v >>> i) & 1) }
  put(4, 4); put(bytes.length, ver < 10 ? 8 : 16)
  for (const b of bytes) put(b, 8)
  put(0, Math.min(4, total * 8 - bits.length))
  while (bits.length % 8) bits.push(0)
  const data = []
  for (let i = 0; i < bits.length; i += 8) data.push(bits.slice(i, i + 8).reduce((a, b) => (a << 1) | b, 0))
  for (let pad = 0xec; data.length < total; pad ^= 0xec ^ 0x11) data.push(pad)
  const blocks = []
  let at = 0
  for (const [n, d] of groups) for (let i = 0; i < n; i++) { const blk = data.slice(at, at + d); at += d; blocks.push([blk, rsRemainder(blk, ecLen)]) }
  const out = []
  const maxD = Math.max(...blocks.map(([d]) => d.length))
  for (let i = 0; i < maxD; i++) for (const [d] of blocks) if (i < d.length) out.push(d[i])
  for (let i = 0; i < ecLen; i++) for (const [, e] of blocks) out.push(e[i])
  return out
}

const MASKS = [
  (x, y) => (x + y) % 2 === 0, (x, y) => y % 2 === 0, (x) => x % 3 === 0, (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0, (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0, (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
]

/** 生成模块矩阵（true = 黑）；mask 不给就按扣分规则挑最好的。 */
export function qrMatrix(text, mask) {
  const bytes = [...Buffer.from(String(text), 'utf8')]
  let ver = 1
  while (ver <= 10) {
    const [, ...g] = BLOCKS_L[ver]
    if (4 + (ver < 10 ? 8 : 16) + bytes.length * 8 <= g.reduce((s, [n, d]) => s + n * d, 0) * 8) break
    ver++
  }
  if (ver > 10) throw new Error('二维码内容太长')
  const size = ver * 4 + 17
  const m = Array.from({ length: size }, () => new Array(size).fill(false))
  const fn = Array.from({ length: size }, () => new Array(size).fill(false))
  const set = (x, y, dark) => { m[y][x] = dark; fn[y][x] = true }
  for (let i = 0; i < size; i++) { set(6, i, i % 2 === 0); set(i, 6, i % 2 === 0) }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]]) {
    for (let dy = -4; dy <= 4; dy++) for (let dx = -4; dx <= 4; dx++) {
      const x = cx + dx, y = cy + dy
      if (x < 0 || y < 0 || x >= size || y >= size) continue
      const d = Math.max(Math.abs(dx), Math.abs(dy))
      set(x, y, d !== 2 && d !== 4)
    }
  }
  const al = ALIGN[ver]
  for (const ax of al) for (const ay of al) {
    if ((ax === 6 && ay === 6) || (ax === 6 && ay === al.at(-1)) || (ax === al.at(-1) && ay === 6)) continue
    for (let dy = -2; dy <= 2; dy++) for (let dx = -2; dx <= 2; dx++) set(ax + dx, ay + dy, Math.max(Math.abs(dx), Math.abs(dy)) !== 1)
  }
  const drawFormat = (mk) => {
    const data = (1 << 3) | mk // L 级的格式位是 01
    let rem = data
    for (let i = 0; i < 10; i++) rem = (rem << 1) ^ ((rem >>> 9) * 0x537)
    const bits = ((data << 10) | rem) ^ 0x5412
    const bit = (i) => ((bits >>> i) & 1) === 1
    for (let i = 0; i <= 5; i++) set(8, i, bit(i))
    set(8, 7, bit(6)); set(8, 8, bit(7)); set(7, 8, bit(8))
    for (let i = 9; i < 15; i++) set(14 - i, 8, bit(i))
    for (let i = 0; i < 8; i++) set(size - 1 - i, 8, bit(i))
    for (let i = 8; i < 15; i++) set(8, size - 15 + i, bit(i))
    set(8, size - 8, true)
  }
  drawFormat(0)
  if (ver >= 7) {
    let rem = ver
    for (let i = 0; i < 12; i++) rem = (rem << 1) ^ ((rem >>> 11) * 0x1f25)
    const bits = (ver << 12) | rem
    for (let i = 0; i < 18; i++) {
      const dark = ((bits >>> i) & 1) === 1
      const a = size - 11 + (i % 3), b = Math.floor(i / 3)
      set(a, b, dark); set(b, a, dark)
    }
  }
  const cw = codewords(bytes, ver)
  let i = 0
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5
    for (let vert = 0; vert < size; vert++) {
      for (let j = 0; j < 2; j++) {
        const x = right - j
        const y = ((right + 1) & 2) === 0 ? size - 1 - vert : vert
        if (fn[y][x]) continue
        m[y][x] = i < cw.length * 8 && ((cw[i >>> 3] >>> (7 - (i & 7))) & 1) === 1
        i++
      }
    }
  }
  const apply = (mk) => { for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) if (!fn[y][x] && MASKS[mk](x, y)) m[y][x] = !m[y][x] }
  let pick = Number.isInteger(mask) && mask >= 0 && mask < 8 ? mask : -1
  if (pick < 0) {
    let best = Infinity
    for (let mk = 0; mk < 8; mk++) {
      apply(mk); drawFormat(mk)
      const p = penalty(m)
      if (p < best) { best = p; pick = mk }
      apply(mk)
    }
  }
  apply(pick); drawFormat(pick)
  return m
}

function penalty(m) {
  const n = m.length
  let p = 0
  const lines = []
  for (let y = 0; y < n; y++) lines.push(m[y])
  for (let x = 0; x < n; x++) lines.push(m.map((row) => row[x]))
  for (const line of lines) {
    for (let i = 0; i < n;) { let j = i; while (j < n && line[j] === line[i]) j++; if (j - i >= 5) p += 3 + (j - i - 5); i = j }
    const s = line.map((d) => (d ? 1 : 0)).join('')
    for (const pat of ['10111010000', '00001011101']) for (let k = s.indexOf(pat); k >= 0; k = s.indexOf(pat, k + 1)) p += 40
  }
  let dark = 0
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (m[y][x]) dark++
    if (x < n - 1 && y < n - 1 && m[y][x] === m[y][x + 1] && m[y][x] === m[y + 1][x] && m[y][x] === m[y + 1][x + 1]) p += 3
  }
  p += Math.floor(Math.abs(dark * 20 - n * n * 10) / (n * n)) * 10
  return p
}

/** 二维码 PNG（灰度，四格白边），返回 data:image/png;base64,...，面板 <img> 直接用。 */
export function qrPngDataUrl(text, scale = 6) {
  const m = qrMatrix(text)
  const quiet = 4
  const px = (m.length + quiet * 2) * scale
  const raw = Buffer.alloc((px + 1) * px, 255)
  for (let y = 0; y < px; y++) {
    raw[y * (px + 1)] = 0
    const my = Math.floor(y / scale) - quiet
    for (let x = 0; x < px; x++) {
      const mx = Math.floor(x / scale) - quiet
      if (my >= 0 && mx >= 0 && my < m.length && mx < m.length && m[my][mx]) raw[y * (px + 1) + 1 + x] = 0
    }
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length)
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data])
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(body) >>> 0)
    return Buffer.concat([len, body, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(px, 0); ihdr.writeUInt32BE(px, 4); ihdr[8] = 8; ihdr[9] = 0
  const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))])
  return 'data:image/png;base64,' + png.toString('base64')
}
