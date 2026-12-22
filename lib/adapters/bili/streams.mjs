/**
 * B 站播放流/截帧/音频（W5，供 W7 视频理解与转写）。
 * 移植自 vendor/bilibili-browse-64e30a7/src/frames.ts（CC BY-NC-SA 4.0，上游「网上冲浪」1.4.0，
 * 提交 64e30a7）。改动：拆成独立模块；不读 cookie、不保存帧库；带凭据的 playurl 走
 * deps.biliRequest 钩子（缺省时回退匿名公开请求）；ffmpeg 命令经注入 ctx.ffmpeg；
 * 全部失败返回 reason 不抛；视频流/雪碧图均校验 B 站 CDN 白名单。
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlatformError } from '../../core/errors.mjs'
import { BILI_UA, normalizeThrown } from './http.mjs'
import { mediaUrl } from './parse.mjs'

export const DEFALT_FFMPEG_TIMEOUT_MS = 20000
export const MAX_FRAME_COUNT = 72 // 一次下载后逐个时间点抽，长视频细看最多 72 张
export const MAX_MEDIA_BYTES = 48 * 1024 * 1024
const MAX_PREVIEW_BYTES = 8 * 1024 * 1024
const MAX_PREVIEW_PIXELS = 36000000

function toFiniteInt(value, fallback) {
  const n = Number(value)
  return Number.isFinite(n) ? Math.trunc(n) : fallback
}

function pickSeconds(spec, count, duration) {
  if (Array.isArray(spec)) {
    const out = []
    for (const item of spec) {
      const n = Number(item)
      if (!Number.isFinite(n) || n < 0) continue
      const sec = Math.max(0, Math.floor(n))
      if (!out.includes(sec)) out.push(sec)
      if (out.length >= count) break
    }
    if (out.length) return out
  }
  const n = Math.max(1, Math.min(MAX_FRAME_COUNT, count))
  const dur = Number(duration) > 0 && Number.isFinite(Number(duration)) ? Math.floor(Number(duration)) : 0
  const out = []
  for (let i = 0; i < n; i++) {
    const sec = dur > 0 ? Math.min(Math.max(dur - 1, 0), Math.floor(((i + 0.5) * dur) / n)) : 0
    if (!out.includes(sec)) out.push(sec)
  }
  return out.length ? out : [0]
}

export function reasonFromError(error, fallback = 'no-stream') {
  const pe = normalizeThrown(error)
  if (!pe || typeof pe !== 'object') return fallback
  const kind = typeof pe.kind === 'string' ? pe.kind : ''
  if (kind === 'auth' || kind === 'login') return 'login'
  if (kind === 'verify') return 'verify'
  if (kind === 'rate_limit') return 'rate-limit'
  if (kind === 'restricted') return 'restricted'
  if (kind === 'timeout') return 'timeout'
  if (kind === 'unsupported') return 'unsupported'
  return kind === 'unavailable' ? fallback : 'no-stream'
}

function streamUrlOf(item) {
  if (!item || typeof item !== 'object') return ''
  const candidates = [
    item.baseUrl,
    item.base_url,
    item.backupUrl,
    ...(Array.isArray(item.backup_url) ? item.backup_url : [item.backup_url]),
  ]
  for (const raw of candidates) {
    if (typeof raw !== 'string' || !raw) continue
    const url = mediaUrl(raw, { allowAkamai: true })
    if (url) return url
  }
  return ''
}

/** 从 playurl 数据里挑视频流（码率最低）与音频流（码率最低）。 */
export function pickStreams(data) {
  const dash = data && typeof data.dash === 'object' && data.dash ? data.dash : {}
  const byBandwidth = (a, b) => (Number(a?.bandwidth) || 0) - (Number(b?.bandwidth) || 0)
  const videos = (Array.isArray(dash.video) ? dash.video : []).filter((v) => v && typeof v === 'object').sort(byBandwidth)
  const audios = (Array.isArray(dash.audio) ? dash.audio : []).filter((v) => v && typeof v === 'object').sort(byBandwidth)
  let videoUrl = ''
  for (const v of videos) {
    videoUrl = streamUrlOf(v)
    if (videoUrl) break
  }
  if (!videoUrl && Array.isArray(data?.durl)) {
    for (const d of data.durl) {
      videoUrl = streamUrlOf(d)
      if (videoUrl) break
    }
  }
  let audioUrl = ''
  for (const a of audios) {
    audioUrl = streamUrlOf(a)
    if (audioUrl) break
  }
  if (!audioUrl) {
    for (const holder of [dash.dolby?.audio, dash.flac?.audio, dash.audio]) {
      if (Array.isArray(holder)) {
        for (const a of holder) {
          audioUrl = streamUrlOf(a)
          if (audioUrl) break
        }
      } else if (holder && typeof holder === 'object') {
        audioUrl = streamUrlOf(holder)
      }
      if (audioUrl) break
    }
  }
  return { videoUrl, audioUrl }
}

/**
 * @param {{ http: any, ffmpeg?: any, detailOf: (ref: any) => Promise<any>, timeoutMs?: number, ffmpegTimeoutMs?: number, maxBytes?: number }} deps
 */
export function createBiliStreams(deps) {
  const http = deps.http
  const ffmpeg = deps.ffmpeg || null
  const detailOf = deps.detailOf
  const timeoutMs = Number.isFinite(deps.timeoutMs) && deps.timeoutMs > 0 ? deps.timeoutMs : 30000
  const ffmpegTimeoutMs =
    Number.isFinite(deps.ffmpegTimeoutMs) && deps.ffmpegTimeoutMs > 0 ? deps.ffmpegTimeoutMs : DEFALT_FFMPEG_TIMEOUT_MS
  const maxBytes = Number.isFinite(deps.maxBytes) && deps.maxBytes > 0 ? deps.maxBytes : MAX_MEDIA_BYTES

  function ffmpegTool() {
    return ffmpeg && typeof ffmpeg.run === 'function' ? ffmpeg : null
  }

  async function fetchPlayurl(detail) {
    const params = {
      bvid: detail.bvid,
      cid: detail.cid,
      qn: 32,
      fnval: 16,
      fnver: 0,
      fourk: 1,
    }
    let lastError = null
    if (http.biliRequest) {
      try {
        const result = await http.authorized('/x/player/wbi/playurl', params, { signed: true })
        return { ok: true, data: result.data, via: 'credentialed' }
      } catch (error) {
        const pe = normalizeThrown(error)
        lastError = pe
        // 对风控/限流/超时不再换匿名重试；账号/权限/不可用类再回退匿名。
        const kind = pe && typeof pe === 'object' ? pe.kind : ''
        if (kind === 'verify' || kind === 'rate_limit' || kind === 'timeout') {
          return { ok: false, reason: reasonFromError(pe) }
        }
      }
    }
    try {
      const data = await http.get('/x/player/wbi/playurl', params, { signed: true })
      return { ok: true, data, via: 'public' }
    } catch (error) {
      const pe = normalizeThrown(error)
      const chosen = lastError && lastError.kind === 'auth' && pe?.kind !== 'verify' && pe?.kind !== 'rate_limit' ? lastError : pe
      return { ok: false, reason: reasonFromError(chosen || error) }
    }
  }

  async function extractJpeg(ff, args, signal) {
    // 整档预算（调用方 signal）已到点：不再起子进程
    if (signal && signal.aborted) return null
    let res
    try {
      // 把预算的 signal 交给 fmmpeg：整档超时 abort 时由它杀掉 ffmpeg 子进程（不再只靠 timeoutMs）
      res = await ff.run(args, { timeoutMs: ffmpegTimeoutMs, ...(signal ? { signal } : {}) })
    } catch {
      return null
    }
    const raw = res ? res.stdout : null
    if (!raw) return null
    let buf
    try {
      buf = Buffer.isBuffer(raw) ? Buffer.from(raw) : Buffer.from(raw)
    } catch {
      return null
    }
    if (!buf || buf.length < 4) return null
    if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null
    if (buf.length > 4 * 1024 * 1024) return null
    return buf
  }

  async function captureFromStream(ff, videoUrl, seconds, signal) {
    let dl
    try {
      dl = await http.fetchBinary(videoUrl, {
        allowAkamai: true,
        maxBytes,
        headers: { Range: `bytes=0-${maxBytes - 1}` },
        timeoutMs,
      })
    } catch (error) {
      return { shots: [], reason: reasonFromError(error, 'no-stream') }
    }
    const temp = mkdtempSync(join(tmpdir(), 'fish-bili-video-'))
    const shots = []
    try {
      const path = join(temp, 'video.mp4')
      writeFileSync(path, dl.buffer)
      for (const second of seconds) {
        if (signal && signal.aborted) break
        const tail = ['-frames:v', '1', '-vf', 'scale=512:-2', '-c:v', 'mjpeg', '-f', 'image2pipe', 'pipe:1']
        let buf = await extractJpeg(ff, [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-ss',
          String(second),
          '-i',
          path,
          ...tail,
        ], signal)
        // 本地只下了视频开头一段；时间点落在后面时让 ffmpeg 按时间直接去 CDN 取（地址已过白名单，只许 https）
        if (!buf && !(signal && signal.aborted)) {
          buf = await extractJpeg(ff, [
            '-nostdin', '-hide_banner', '-loglevel', 'error',
            '-protocol_whitelist', 'https,tls,tcp',
            '-user_agent', BILI_UA,
            '-headers', 'Referer: https://www.bilibili.com/\r\n',
            '-ss', String(second),
            '-i', videoUrl,
            ...tail,
          ], signal)
        }
        if (buf) shots.push({ data: buf, second, mime: 'image/jpeg' })
      }
    } finally {
      try { rmSync(temp, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    return { shots, reason: shots.length ? undefined : 'no-frame' }
  }

  async function captureFromPreviews(ff, data, seconds, signal) {
    if (!data || typeof data !== 'object') return { shots: [], reason: 'no-stream' }
    const columns = Number(data.img_x_len)
    const rows = Number(data.img_y_len)
    const width = Number(data.img_x_size)
    const height = Number(data.img_y_size)
    if (![columns, rows, width, height].every((v) => Number.isSafeInteger(v) && v > 0)) {
      return { shots: [], reason: 'no-stream' }
    }
    if (columns * rows * width * height > MAX_PREVIEW_PIXELS) return { shots: [], reason: 'no-stream' }
    if (!Array.isArray(data.image) || !Array.isArray(data.index)) return { shots: [], reason: 'no-stream' }
    const times = data.index.slice(1).map((t) => Number(t))
    if (!times.length || times.some((t, i) => !Number.isFinite(t) || t < 0 || (i > 0 && t < times[i - 1]))) {
      return { shots: [], reason: 'no-stream' }
    }
    const cells = new Set()
    for (const second of seconds) {
      let cell = -1
      for (let i = 0; i < times.length; i++) {
        if (times[i] <= second) cell = i
        else break
      }
      if (cell < 0) cell = 0
      cells.add(cell)
    }
    const temp = mkdtempSync(join(tmpdir(), 'fish-bili-sheets-'))
    const sheets = new Map()
    const shots = []
    try {
      for (const cell of [...cells].sort((a, b) => a - b)) {
        if (signal && signal.aborted) break
        const sheet = Math.floor(cell / (columns * rows))
        const url = mediaUrl(data.image[sheet])
        if (!url) continue
        let path = sheets.get(sheet)
        if (!path) {
          try {
            const dl = await http.fetchBinary(url, { maxBytes: MAX_PREVIEW_BYTES, timeoutMs })
            if (dl.buffer[0] !== 0xff || dl.buffer[1] !== 0xd8 || dl.buffer[2] !== 0xff) continue
            path = join(temp, 'preview-' + sheet + '.jpg')
            writeFileSync(path, dl.buffer)
            sheets.set(sheet, path)
          } catch {
            continue
          }
        }
        const x = (cell % columns) * width
        const y = (Math.floor(cell / columns) % rows) * height
        const buf = await extractJpeg(ff, [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-max_pixels',
          '36000000',
          '-f',
          'mjpeg',
          '-i',
          path,
          '-vf',
          `crop=${width}:${height}:${x}:${y}`,
          '-frames:v',
          '1',
          '-c:v',
          'mjpeg',
          '-f',
          'image2pipe',
          'pipe:1',
        ], signal)
        if (buf) shots.push({ data: buf, second: times[cell], mime: 'image/jpeg' })
      }
    } finally {
      try { rmSync(temp, { recursive: true, force: true }) } catch { /* ignore */ }
    }
    return { shots, reason: shots.length ? undefined : 'no-frame' }
  }

  /** 截帧：playurl 视频流优先，失败回退 videoshot 雪碧图切片；永不抛，失败给 reason。 */
  async function captureFrames(ref, opts = {}) {
    try {
      const source = ref
      const count = Math.max(1, Math.min(MAX_FRAME_COUNT, toFiniteInt(opts.count, 2)))
      const ff = ffmpegTool()
      if (!ff) return { shots: [], reason: 'no-ffmpeg' }
      // 预算的 signal（来自 frames 的硬时限）：一路传给抽帧子进程，超时 abort 时杀掉 ffmpeg
      const signal = opts && typeof opts === 'object' && opts.signal ? opts.signal : null
      let detail
      try {
        detail = await detailOf(source)
      } catch (error) {
        return { shots: [], reason: reasonFromError(error, 'no-stream') }
      }
      const bvid = String(detail.bvid || source.bvid || '')
      const cid = Number.isSafeInteger(Number(detail.cid)) && Number(detail.cid) > 0 ? Number(detail.cid) : 0
      if (!bvid || !cid) return { shots: [], reason: 'no-stream' }
      const seconds = pickSeconds(opts.seconds, count, detail.duration)
      const play = await fetchPlayurl({ ...detail, bvid, cid })
      let streamReason = play.ok ? 'no-stream' : play.reason
      if (play.ok) {
        const { videoUrl } = pickStreams(play.data)
        if (videoUrl) {
          const got = await captureFromStream(ff, videoUrl, seconds, signal)
          if (got.shots.length) return { shots: got.shots, source: 'playurl' }
          streamReason = got.reason || streamReason
        }
      }
      // 回退：进度条预览雪碧图
      try {
        const data = await http.get('/x/player/videoshot', { bvid, cid, index: 1 }, {})
        const prev = await captureFromPreviews(ff, data, seconds, signal)
        if (prev.shots.length) return { shots: prev.shots, source: 'videoshot' }
      } catch (error) {
        if (!streamReason || streamReason === 'no-stream') streamReason = reasonFromError(error, 'no-stream')
      }
      return { shots: [], reason: streamReason || 'no-stream' }
    } catch (error) {
      return { shots: [], reason: reasonFromError(error, 'no-stream') }
    }
  }

  /** 取 dash 音频流（附所需 referer）；默认顺带下载好的 buffer；永不抛，失败给 reason。 */
  async function audio(ref, opts = {}) {
    try {
      const source = ref
      let detail
      try {
        detail = await detailOf(source)
      } catch (error) {
        return { reason: reasonFromError(error, 'no-stream') }
      }
      const bvid = String(detail.bvid || source.bvid || '')
      const cid = Number.isSafeInteger(Number(detail.cid)) && Number(detail.cid) > 0 ? Number(detail.cid) : 0
      if (!bvid || !cid) return { reason: 'no-stream' }
      const play = await fetchPlayurl({ ...detail, bvid, cid })
      if (!play.ok) return { reason: play.reason || 'no-stream' }
      const { audioUrl } = pickStreams(play.data)
      if (!audioUrl) return { reason: 'no-stream' }
      const headers = { Referer: 'https://www.bilibili.com/', 'User-Agent': BILI_UA }
      if (opts.download === false) return { url: audioUrl, headers, container: 'mp4' }
      const budget = Number.isFinite(Number(opts.maxBytes)) && Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : maxBytes
      try {
        const dl = await http.fetchBinary(audioUrl, {
          allowAkamai: true,
          maxBytes: budget,
          headers: { Range: `bytes=0-${budget - 1}` },
          timeoutMs,
        })
        return { url: audioUrl, headers, buffer: dl.buffer, container: 'mp4' }
      } catch (error) {
        return { url: audioUrl, headers, reason: reasonFromError(error, 'no-stream') }
      }
    } catch (error) {
      return { reason: reasonFromError(error, 'no-stream') }
    }
  }

  return { captureFrames, audio, pickStreams }
}
