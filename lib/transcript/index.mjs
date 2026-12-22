/**
 * 字幕与音频转写（归属：transcript，W7；B14/B16/E04）。
 *
 * 改编自 vendor/bilibili-browse-64e30a7/src/public-video.ts（字幕读取与合并，网上冲浪 1.4.0，
 * CC BY-NC-SA-4.0，commit 64e30a7f01c837be8959f5a122e0c0543796ec05）。改动：TS→ESM；只保留
 * 「平台字幕优先、失败再转写」的取用顺序，不再直接发 HTTP；字幕由 W5/W6 的 biliRead.subtitles /
 * douyinRead.subtitle 提供；音频由适配器可选 audio(ref) 提供（{url,headers?,buffer?,container?}），
 * 经宿主 ctx.media.download/ctx.fetch 下载后交宿主 ASR 服务 ctx.get('asr') 转写。
 *
 * ASR 对齐 video.md §2/§6.1：不拿 asr.active() 当可用性判断；优先走不归档音频的
 * asr.cloud(wav, voice)（需 ctx.root.config.voice 已配置云端识别），用 ctx.ffmpeg.run
 * 把音轨切成 ≤asrChunkSeconds（默认 50s）的 16k 单声道 WAV 分片并控制并发；
 * 若没有云端通道/ffmpeg 切不了片，回退 asr.recognize({read}, false)（该路径宿主会
 * 归档音频，且整段不切片），返回空文本一律按失败降级。某片失败时保留已成功片段，
 * 返回 partial + note + failedChunks，不编造没读到的内容。
 *
 * 硬边界：ASR 未就绪或拿不到音频时返回 source:'none' + reason，绝不伪造文本；导出内容做脱敏，
 * 不含 cookie/token 与本地绝对路径；空文本拒绝导出。
 */
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { FishError } from '../core/errors.mjs'
import { createBudget, isTimeout, withDeadline } from '../core/deadline.mjs'
import { redactText } from '../notify/redact.mjs'

const MAX_MEDIA_BYTES = 64 * 1024 * 1024
const SITE_ALIASES = {
  bili: 'bili',
  bilibili: 'bili',
  'B站': 'bili',
  '哔哩哔哩': 'bili',
  douyin: 'douyin',
  '抖音': 'douyin',
}
const SITE_LABEL = { bili: '哔哩哔哩（B 站）', douyin: '抖音' }

function invalidInput(message, reason) {
  return new FishError('INVALID_INPUT', message, { reason })
}

function normalizeSite(site) {
  if (typeof site !== 'string') return null
  return SITE_ALIASES[site.trim()] || SITE_ALIASES[site.trim().toLowerCase()] || null
}

function inferSite(url) {
  const s = String(url || '')
  if (/bilibili\.com|b23\.tv/i.test(s)) return 'bili'
  if (/douyin\.com|iesdouyin\.com/i.test(s)) return 'douyin'
  return null
}

function normalizeRef(ref) {
  if (!ref || typeof ref !== 'object') throw invalidInput('缺少视频引用', 'invalid-ref')
  const site = normalizeSite(ref.site) || inferSite(ref.url)
  if (!site) throw invalidInput('只支持 B 站和抖音的视频', 'unsupported-site')
  if (!ref.url && !ref.bvid && !ref.videoId && !ref.id) throw invalidInput('缺少视频链接', 'missing-url')
  return { ...ref, site }
}

function reasonOf(error, fallback) {
  if (!error) return fallback
  if (typeof error.kind === 'string' && error.kind) return String(error.kind).slice(0, 40)
  if (typeof error.reason === 'string' && error.reason) return String(error.reason).slice(0, 40)
  if (typeof error.code === 'string' && error.code) return String(error.code).toLowerCase().slice(0, 40)
  return fallback
}

function shortReason(value, fallback) {
  const s = typeof value === 'string' ? value.trim() : ''
  return (s || fallback).replace(/[\r\n]+/g, ' ').slice(0, 80)
}

/** 导出失败文案：按原因区分「要登录 / 被平台拦 / 超时 / 确实没字幕」，站点名按 site 取（默认 B 站）。 */
function exportFailureMessage(why, site) {
  const s = String(why || '').toLowerCase()
  const label = site === 'douyin' ? '抖音' : ' B 站'
  if (/login|auth|cookie|expired|sessdata|credential|未登录|登录/.test(s)) return `需要登录${label}才能拿字幕`
  if (/verify|captcha|rate_limit|rate-limit|ratelimit|risk|blocked|forbidden|风控|限流|拦截|412|429/.test(s)) return `${label.trim()}那边暂时拦了，拿不到字幕`
  if (/timeout|deadline|超时/.test(s)) return '拿字幕超时了，这次没拿到'
  return '这个视频没有字幕'
}

function toBuffer(value) {
  if (value === null || value === undefined) return null
  if (Buffer.isBuffer(value)) return value
  if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength)
  if (value instanceof ArrayBuffer) return Buffer.from(value)
  if (typeof value === 'string') {
    const m = value.match(/^data:[a-z0-9.+/-]+;base64,(.*)$/is)
    return Buffer.from(m ? m[1] : value, 'base64')
  }
  if (typeof value === 'object' && value.data !== undefined) return toBuffer(value.data)
  return null
}

/** 平台字幕归一化：接受 string / {text,segments:[{from,to,content|text}],language?,automatic?} / {body:[...]}。 */
function interpretSubtitle(raw) {
  if (raw === null || raw === undefined) return null
  if (typeof raw === 'string') {
    const text = raw.trim()
    return text ? { text, segments: [], language: '', automatic: false } : null
  }
  if (Array.isArray(raw)) {
    const segments = normSegments(raw)
    const text = segments.map((s) => s.text).join('\n').trim()
    return text ? { text, segments, language: '', automatic: false } : null
  }
  if (typeof raw !== 'object') return null
  if (raw.available === false) return null
  const segments = normSegments(raw.segments ?? raw.body ?? raw.lines ?? raw.items ?? [])
  let text = typeof raw.text === 'string' ? raw.text.trim() : typeof raw.content === 'string' ? raw.content.trim() : ''
  if (!text && segments.length) text = segments.map((s) => s.text).join('\n').trim()
  if (!text) return null
  const language = String(raw.language ?? raw.lang ?? raw.lan ?? '').slice(0, 24)
  let automatic = false
  if (typeof raw.automatic === 'boolean') automatic = raw.automatic
  else if (typeof raw.auto === 'boolean') automatic = raw.auto
  else if (raw.ai_type === 1 || raw.aiType === 1) automatic = true
  else if (/^ai-/i.test(language)) automatic = true
  return { text, segments, language, automatic }
}

function normSegments(raw) {
  const out = []
  for (const item of Array.isArray(raw) ? raw : []) {
    if (typeof item === 'string') {
      const text = item.trim()
      if (text) out.push({ from: null, to: null, text })
      continue
    }
    if (!item || typeof item !== 'object') continue
    const text = String(item.content ?? item.text ?? item.message ?? '').trim()
    if (!text) continue
    const fromRaw = Number(item.from ?? item.start ?? item.begin)
    const toRaw = Number(item.to ?? item.end)
    out.push({
      from: Number.isFinite(fromRaw) && fromRaw >= 0 ? fromRaw : null,
      to: Number.isFinite(toRaw) && toRaw >= 0 ? toRaw : null,
      text,
    })
  }
  return out
}

/** 导出用脱敏：去掉控制字符、\r 归一，其余统一复用 lib/notify/redact.mjs（掩码 ***）。 */
export function sanitizeSubtitleText(input) {
  let s = String(input ?? '').replace(/\r\n?/g, '\n')
  s = s.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
  return redactText(s)
}

function videoKey(ref) {
  const direct = ref.bvid || ref.videoId || ref.id
  if (direct) {
    const id = String(direct).replace(/[^0-9A-Za-z_-]/g, '').slice(0, 40)
    if (id) return id
  }
  const url = String(ref.url || '')
  if (ref.site === 'bili') {
    const m = url.match(/BV[0-9A-Za-z]{10}/)
    if (m) return m[0]
  } else {
    const m = url.match(/\/(?:video|note)\/(\d{6,})/) || url.match(/[?&](?:modal_id|vid)=(\d{6,})/)
    if (m) return (m[1] || m[2]).slice(0, 40)
  }
  return 'v' + createHash('sha256').update(url).digest('hex').slice(0, 10)
}

function formatTime(seconds) {
  const n = Number(seconds)
  if (!Number.isFinite(n) || n < 0) return ''
  const total = Math.floor(n)
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const sec = total % 60
  const mm = String(m).padStart(2, '0')
  const ss = String(sec).padStart(2, '0')
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`
}

/**
 * @param {{ config?: any, ctx?: any, clock?: any, biliRead?: any, douyinRead?: any, asr?: any,
 *           recognize?: Function, fetch?: Function, download?: Function, ffmpeg?: any, voice?: any }} [deps]
 * @returns {{
 *   available: (ref: any) => Promise<{ subtitles: boolean, asr: boolean, reason?: string }>,
 *   subtitles: (ref: any, opts?: any) => Promise<{ text: string, segments: any[], source: 'platform' | 'asr' | 'none', reason?: string, language?: string, automatic?: boolean, partial?: boolean, note?: string }>,
 *   transcribe: (ref: any, opts?: any) => Promise<{ text: string, segments: any[], source: 'asr' | 'none', reason?: string, partial?: boolean, note?: string }>,
 *   exportSubtitles: (ref: any, format?: 'md' | 'txt') => Promise<{ text: string, filename: string }>,
 * }}
 *
 * opts: { asr?: false（fast 档不转写）, maxSeconds?: number（默认 config.transcriptMaxSeconds ?? 300）,
 *         concurrency?: number（默认 config.asrConcurrency ?? 2）, deadlineAt?: epoch ms（到点不再开新片） }
 */
export function createTranscript(deps = {}) {
  const ctx = deps.ctx || null
  const config = deps.config || {}
  const biliRead = deps.biliRead || null
  const douyinRead = deps.douyinRead || null
  const clock = deps.clock || { now: () => Date.now() }

  function adapterOf(ref) {
    return ref.site === 'bili' ? biliRead : douyinRead
  }

  function platformFn(ref) {
    const adapter = adapterOf(ref)
    if (!adapter) return null
    const fn = ref.site === 'bili' ? adapter.subtitles : adapter.subtitle
    return typeof fn === 'function' ? { adapter, fn } : null
  }

  function asrService() {
    if (deps.asr) return deps.asr
    if (ctx) {
      try {
        if (typeof ctx.get === 'function') {
          const svc = ctx.get('asr')
          if (svc) return svc
        }
      } catch {
        // 宿主服务不可用时按未配置处理
      }
      if (ctx.asr) return ctx.asr
    }
    return null
  }

  function intOr(value, fallback) {
    const n = Number(value)
    return Number.isFinite(n) ? Math.floor(n) : fallback
  }
  function asrChunkSeconds() {
    return Math.min(60, Math.max(10, intOr(config.asrChunkSeconds, 50)))
  }
  function asrConcurrency(opts) {
    return Math.min(4, Math.max(1, intOr(opts && opts.concurrency, intOr(config.asrConcurrency, 2))))
  }
  function asrMaxSeconds(opts) {
    return Math.max(0, intOr(opts && opts.maxSeconds, intOr(config.transcriptMaxSeconds, 300)))
  }
  function ffmpegTool() {
    let ff = deps.ffmpeg
    if (!ff && ctx) {
      try { ff = ctx.ffmpeg || null } catch { ff = null }
    }
    return ff && typeof ff.run === 'function' ? ff : null
  }
  function voiceConfig() {
    if (deps.voice !== undefined) return deps.voice
    try { return ctx && ctx.root && ctx.root.config ? ctx.root.config.voice ?? null : null } catch { return null }
  }
  function textOf(raw) {
    return String(
      typeof raw === 'string'
        ? raw
        : raw && typeof raw.text === 'string'
          ? raw.text
          : raw && typeof raw.transcript === 'string'
            ? raw.transcript
            : raw && typeof raw.content === 'string'
              ? raw.content
              : '',
    ).trim()
  }
  const DEFAULT_DEADLINE_MS = 180000
  function nowMs() {
    return typeof clock.now === 'function' ? clock.now() : Date.now()
  }
  /** 整档硬时限：opts.deadlineMs（相对剩余）> opts.deadlineAt（绝对）> config.deadlineMs / asrDeadlineMs。 */
  function deadlineAtOf(opts) {
    const o = opts && typeof opts === 'object' ? opts : {}
    const relMs = Number(o.deadlineMs)
    if (o.deadlineMs !== undefined && o.deadlineMs !== null && Number.isFinite(relMs)) return nowMs() + Math.max(0, relMs)
    if (o.deadlineAt !== undefined && o.deadlineAt !== null && Number.isFinite(Number(o.deadlineAt))) return Number(o.deadlineAt)
    const raw =
      config.deadlineMs !== undefined && config.deadlineMs !== null ? config.deadlineMs : config.asrDeadlineMs
    const ms = Number(raw)
    if (Number.isFinite(ms)) return nowMs() + Math.max(0, ms)
    return nowMs() + DEFAULT_DEADLINE_MS
  }
  function timeoutResult(reason, note) {
    return {
      text: '',
      segments: [],
      source: 'none',
      reason: reason || 'asr-timeout',
      timedOut: true,
      note: note || '这一步超时没做：转写超时了，没拿到文本。',
    }
  }
  function isTimeoutReason(reason) {
    return /timeout|deadline|超时/i.test(String(reason || ''))
  }

  /**
   * 宿主云端 ASR 是否已配置：configured(voice) 为实参函数（asrConfigured(voice)），不是无参的 active()。
   * 没配云端时不能据此判断整体不可用（还可能走 recognize 的本地/平台通道），由调用方继续尝试 recognize。
   */
  function cloudReady(svc) {
    if (!svc || typeof svc.cloud !== 'function') return false
    const voice = voiceConfig()
    if (!voice) return false
    if (typeof svc.configured === 'function') {
      try {
        if (svc.configured(voice) === false) return false
      } catch {
        return false
      }
    }
    return true
  }

  /**
   * ASR 可用性：有宿主 asr 服务（recognize 或已配好的 cloud）或注入 recognize 即可尝试。
   * 明确不把 asr.active() 当可用性（video.md §2.2：active 反映语音消息开关，不代表识别通道可用）。
   */
  function asrState() {
    const svc = asrService()
    if (svc) {
      const hasRecognize = typeof svc.recognize === 'function'
      const hasCloud = cloudReady(svc)
      if (!hasRecognize && !hasCloud) return { ok: false, reason: 'asr-not-configured', svc, hasRecognize, hasCloud }
      return { ok: true, svc, hasRecognize, hasCloud }
    }
    if (typeof deps.recognize === 'function') return { ok: true, recognize: deps.recognize, hasRecognize: true, hasCloud: false }
    return { ok: false, reason: 'asr-not-configured', hasRecognize: false, hasCloud: false }
  }

  async function download(url, headers, budget) {
    if (!/^https?:\/\//i.test(String(url || ''))) {
      const err = new Error('音频地址必须是 http(s)')
      err.reason = 'bad-url'
      throw err
    }
    const injected = typeof deps.fetch === 'function' ? deps.fetch : typeof deps.download === 'function' ? deps.download : null
    // 没有自定义请求头且宿主提供 media.download 时优先走宿主（宿主签名只有两参，signal 下不去，靠预算硬切）
    if (!injected && !headers && ctx && ctx.media && typeof ctx.media.download === 'function') {
      return toBuffer(await budget.run(() => ctx.media.download(url, MAX_MEDIA_BYTES), 'audio-download'))
    }
    const custom =
      injected || (ctx && typeof ctx.fetch === 'function' ? ctx.fetch.bind(ctx) : typeof globalThis.fetch === 'function' ? globalThis.fetch : null)
    if (custom) {
      const res = await budget.run(
        (signal) => custom(url, { ...(headers && typeof headers === 'object' ? { headers } : {}), signal }),
        'audio-download',
      )
      if (res && res.ok === false) {
        const err = new Error('下载失败')
        err.reason = 'http-' + String(res.status || 'error')
        throw err
      }
      const pcm = toBuffer(res)
      if (pcm) return pcm
      if (res && typeof res.arrayBuffer === 'function') return Buffer.from(await budget.run(() => res.arrayBuffer(), 'audio-download'))
      return null
    }
    const err = new Error('没有可用的下载通道')
    err.reason = 'no-downloader'
    throw err
  }

  /** 取音频字节：ref.audio/ref.audioBuffer/ref.audioUrl → 适配器可选 audio(ref, {signal})。 */
  async function getAudio(ref, budget) {
    let bytes = toBuffer(ref.audioBuffer)
    if (!bytes && ref.audio !== undefined) bytes = toBuffer(ref.audio)
    if (!bytes && typeof ref.audioUrl === 'string' && /^https?:\/\//i.test(ref.audioUrl)) {
      try {
        bytes = await download(ref.audioUrl, null, budget)
      } catch (error) {
        return {
          ok: false,
          reason: 'audio-download-' + reasonOf(error, 'failed'),
          ...(isTimeout(error) ? { timedOut: true, note: '取音频超时了：音频还没下载完，后面没转写。' } : {}),
        }
      }
    }
    if (bytes) {
      if (!bytes.length) return { ok: false, reason: 'audio-empty' }
      if (bytes.length > MAX_MEDIA_BYTES) return { ok: false, reason: 'audio-too-large' }
      return { ok: true, bytes }
    }
    const adapter = adapterOf(ref)
    if (!adapter || typeof adapter.audio !== 'function') return { ok: false, reason: 'audio-unavailable' }
    let got
    try {
      got = await budget.run(
        (signal) => adapter.audio(ref, { signal, ...(Number.isFinite(budget.deadlineAt) ? { deadlineAt: budget.deadlineAt } : {}), deadlineMs: budget.remaining() }),
        'audio',
      )
    } catch (error) {
      return {
        ok: false,
        reason: 'audio-' + reasonOf(error, 'failed'),
        ...(isTimeout(error) ? { timedOut: true, note: '取音频超时了：适配器没在时限内返回音频，后面没转写。' } : {}),
      }
    }
    if (!got || typeof got !== 'object') return { ok: false, reason: 'audio-unavailable' }
    if (got.supported === false) return { ok: false, reason: shortReason(got.reason, 'audio-unavailable') }
    bytes = toBuffer(got.buffer) || toBuffer(got.bytes) || toBuffer(got.data)
    if (!bytes && typeof got.url === 'string' && /^https?:\/\//i.test(got.url)) {
      try {
        bytes = await download(got.url, got.headers, budget)
      } catch (error) {
        return {
          ok: false,
          reason: 'audio-download-' + reasonOf(error, 'failed'),
          ...(isTimeout(error) ? { timedOut: true, note: '取音频超时了：音频还没下载完，后面没转写。' } : {}),
        }
      }
    }
    if (!bytes || !bytes.length) return { ok: false, reason: shortReason(got.reason, 'audio-unavailable') }
    if (bytes.length > MAX_MEDIA_BYTES) return { ok: false, reason: 'audio-too-large' }
    return { ok: true, bytes }
  }

  function bytesText(value) {
    if (value === null || value === undefined) return ''
    try {
      if (Buffer.isBuffer(value)) return value.toString('utf8')
      if (value instanceof Uint8Array) return Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('utf8')
      if (typeof value === 'string') return value
    } catch { /* ignore */ }
    return ''
  }
  function parseDuration(text) {
    const m = String(text || '').match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/)
    if (!m) return null
    const sec = Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3])
    return Number.isFinite(sec) && sec > 0 ? sec : null
  }
  /** 读时长：ffmpeg -i <file> -t 0 -f null -（正常退出 0，stderr 带 Duration）。 */
  async function probeDuration(ff, inputPath, budget) {
    const timeout = Math.min(20000, Math.max(1000, intOr(config.asrProbeTimeoutMs, 10000)))
    const left = budget.remaining()
    if (left <= 0) return null
    const ms = Math.min(timeout, left)
    try {
      const res = await withDeadline(
        (signal) => ff.run(['-nostdin', '-hide_banner', '-i', inputPath, '-t', '0', '-f', 'null', '-'], { timeoutMs: ms, signal }),
        ms,
        'asr-probe',
      ).catch((error) => {
        if (error && error.kind === 'timeout' && error.deadline === true && left <= timeout) budget.exhaust()
        throw error
      })
      return parseDuration(bytesText(res && res.stderr))
    } catch (error) {
      return parseDuration(bytesText(error && (error.stderr || error.message)))
    }
  }
  /** 切一片 ≤50s 的 16k 单声道 WAV（经 ffmpeg stdout 管道返回字节，不落盘分片）。 */
  async function wavChunk(ff, inputPath, start, dur, budget) {
    const timeout = Math.min(90000, Math.max(1000, intOr(config.asrChunkExtractTimeoutMs, 20000)))
    const left = budget.remaining()
    if (left <= 0) return null
    const ms = Math.min(timeout, left)
    try {
      const res = await withDeadline(
        (signal) => ff.run(
          [
            '-nostdin', '-hide_banner', '-loglevel', 'error',
            '-ss', String(start), '-t', String(dur), '-i', inputPath,
            '-vn', '-ac', '1', '-ar', '16000', '-acodec', 'pcm_s16le', '-f', 'wav', 'pipe:1',
          ],
          { timeoutMs: ms, signal },
        ),
        ms,
        'asr-chunk',
      ).catch((error) => {
        if (error && error.kind === 'timeout' && error.deadline === true && left <= timeout) budget.exhaust()
        throw error
      })
      const out = res && res.stdout
      const buf = out ? (Buffer.isBuffer(out) ? out : Buffer.from(out)) : null
      return buf && buf.length > 44 ? buf : null
    } catch {
      return null
    }
  }

  /**
   * 首选路径：不归档音频。把整段音轨写到系统临时目录，ffmpeg 按 ≤50s 分片输出 WAV，
   * 逐片交 asr.cloud(wav, voice)（宿主只走云端、不 archiveAudio），并发受控、按分片顺序拼接。
   * 返回 { handled:false } 表示「没有切出任何片」（没 ffmpeg 能力/读不了时长/ffmpeg 全失败），
   * 交给较旧的 recognize 整段路径兜底；handled:true 时 result 可能是 success/partial/none。
   */
  async function transcribeViaCloud(state, bytes, ref, opts, ff, budget) {
    const maxSeconds = asrMaxSeconds(opts)
    if (!(maxSeconds > 0)) return { handled: true, result: { text: '', segments: [], source: 'none', reason: 'asr-budget-zero' } }
    if (budget.remaining() <= 0) return { handled: true, result: timeoutResult('asr-timeout', '语音转写超时：整档时间已经用完，转写这一步没做。') }
    const dir = mkdtempSync(join(tmpdir(), 'fish-w7-asr-'))
    const inputPath = join(dir, 'audio.bin')
    try {
      writeFileSync(inputPath, bytes)
      let duration = Number(ref.duration)
      if (!(duration > 0) || !Number.isFinite(duration)) duration = await probeDuration(ff, inputPath, budget)
      if (!(duration > 0) || !Number.isFinite(duration)) {
        if (budget.remaining() <= 0) return { handled: true, result: timeoutResult('asr-timeout', '语音转写超时：还没读到音频时长，时间就用完了，这一步没做完。') }
        return { handled: false }
      }
      const limit = Math.max(0, Math.min(duration, maxSeconds))
      if (!(limit > 0.05)) return { handled: true, result: { text: '', segments: [], source: 'none', reason: 'asr-empty-audio' } }
      const chunk = asrChunkSeconds()
      const starts = []
      for (let s = 0; s < limit - 0.05; s += chunk) starts.push({ start: s, dur: Math.min(chunk, limit - s) })
      if (!starts.length) starts.push({ start: 0, dur: limit })
      const results = new Array(starts.length).fill(null)
      let cursor = 0
      let extracted = 0
      const voice = voiceConfig()
      const cloudTimeout = Math.min(120000, Math.max(1000, intOr(config.asrChunkTimeoutMs, 65000)))
      const worker = async () => {
        for (;;) {
          const i = cursor++
          if (i >= starts.length) return
          if (budget.remaining() <= 0) {
            results[i] = { ok: false, reason: 'deadline' }
            continue
          }
          const wav = await wavChunk(ff, inputPath, starts[i].start, starts[i].dur, budget)
          if (!wav) {
            results[i] = { ok: false, reason: budget.remaining() <= 0 ? 'deadline' : 'asr-chunk-extract-failed' }
            continue
          }
          extracted++
          const left = budget.remaining()
          if (left <= 0) {
            results[i] = { ok: false, reason: 'deadline' }
            continue
          }
          const ms = Math.min(cloudTimeout, left)
          try {
            const raw = await withDeadline(() => state.svc.cloud(wav, voice), ms, 'asr-timeout').catch((error) => {
              if (error && error.kind === 'timeout' && error.deadline === true && left <= cloudTimeout) budget.exhaust()
              throw error
            })
            const text = textOf(raw)
            results[i] = text ? { ok: true, text } : { ok: false, reason: 'asr-empty' }
          } catch (error) {
            results[i] = { ok: false, reason: 'asr-error-' + reasonOf(error, 'failed') }
          }
        }
      }
      const workers = Math.max(1, Math.min(asrConcurrency(opts), starts.length))
      await Promise.all(Array.from({ length: workers }, () => worker()))
      if (extracted === 0) {
        if (budget.remaining() <= 0) {
          return { handled: true, result: timeoutResult('asr-timeout', '语音转写超时：整段音频没能在时限内切出分片，转写这一步没做完。') }
        }
        return { handled: false }
      }
      const failed = []
      const texts = []
      for (let i = 0; i < results.length; i++) {
        const r = results[i] || { ok: false, reason: 'asr-empty' }
        if (r.ok && r.text) texts.push(r.text)
        else failed.push({ index: i + 1, reason: r.reason || 'asr-empty' })
      }
      const text = texts.join('\n').trim()
      if (!text) {
        const timedOut = failed.some((f) => isTimeoutReason(f.reason)) || budget.remaining() <= 0
        const result = {
          text: '',
          segments: [],
          source: 'none',
          reason: (failed[0] && failed[0].reason) || 'asr-empty',
          failedChunks: failed.map((f) => f.index),
        }
        if (timedOut) {
          result.timedOut = true
          result.note = `语音转写超时：整档时间用完了，这次没拿到文本（共 ${starts.length} 片，${failed.length} 片没转成）。`
        }
        return {
          handled: true,
          result,
        }
      }
      let covered = 0
      for (let i = 0; i < results.length; i++) {
        if (results[i] && results[i].ok) covered = Math.min(limit, Math.round((starts[i].start + starts[i].dur) * 10) / 10)
      }
      const partial = failed.length > 0
      const result = {
        text,
        segments: [],
        source: 'asr',
        language: '',
        automatic: false,
        partial,
        chunks: { total: starts.length, ok: texts.length, failed: failed.length },
        transcribedSeconds: covered,
        limitSeconds: Math.round(limit * 10) / 10,
      }
      if (partial) {
        result.failedChunks = failed.map((f) => f.index)
        result.note = `只转写了约 ${Math.round(covered)} 秒（共 ${starts.length} 片，${failed.length} 片失败：第 ${failed.map((f) => f.index).join('、')} 片），其余部分没读到。`
        const timeoutChunks = failed.filter((f) => isTimeoutReason(f.reason))
        if (timeoutChunks.length) {
          result.timedOut = true
          result.note += `其中第 ${timeoutChunks.map((f) => f.index).join('、')} 片是超时没做完的。`
        }
      }
      return { handled: true, result }
    } finally {
      try { rmSync(dir, { recursive: true, force: true }) } catch { /* 临时目录清理失败不影响结果 */ }
    }
  }

  /** 兜底路径：asr.recognize({read}, false)。宿主会归档音频（dataDir/media/voice），且整段不切片。 */
  async function recognizeWhole(state, bytes, ref, budget) {
    if (budget.remaining() <= 0) return timeoutResult('asr-timeout', '语音转写超时：整档时间已经用完，整段识别这一步没做。')
    let raw
    try {
      if (state.svc) {
        if (typeof state.svc.recognize !== 'function') return { text: '', segments: [], source: 'none', reason: 'asr-unavailable' }
        raw = await budget.run((signal) => state.svc.recognize({ read: async () => Buffer.from(bytes), signal }, false), 'asr-recognize')
      } else {
        raw = await budget.run((signal) => state.recognize(Buffer.from(bytes), { site: ref.site, url: ref.url, signal }), 'asr-recognize')
      }
    } catch (error) {
      if (isTimeout(error)) return timeoutResult('asr-timeout', '语音转写超时：整段音频没在时限内识别完，没拿到文本。')
      return { text: '', segments: [], source: 'none', reason: 'asr-error-' + reasonOf(error, 'failed') }
    }
    const text = textOf(raw)
    if (!text) return { text: '', segments: [], source: 'none', reason: 'asr-empty' }
    return { text, segments: [], source: 'asr', language: '', automatic: false }
  }

  async function tryTranscribe(ref, opts = {}, budget) {
    const state = asrState()
    if (!state.ok) return { text: '', segments: [], source: 'none', reason: state.reason }
    if (budget.remaining() <= 0) return timeoutResult('asr-timeout', '语音转写超时：整档时间已经用完，这一步没做。')
    const audio = await getAudio(ref, budget)
    if (!audio.ok) {
      if (audio.timedOut || isTimeoutReason(audio.reason)) return timeoutResult(audio.reason || 'asr-timeout', audio.note)
      return { text: '', segments: [], source: 'none', reason: audio.reason }
    }
    const ff = ffmpegTool()
    if (state.svc && state.hasCloud && ff && typeof deps.recognize !== 'function') {
      if (budget.remaining() <= 0) return timeoutResult('asr-timeout', '语音转写超时：整档时间已经用完，转写这一步没做。')
      try {
        const viaCloud = await transcribeViaCloud(state, audio.bytes, ref, opts, ff, budget)
        if (viaCloud.handled) return viaCloud.result
      } catch (error) {
        if (isTimeout(error)) return timeoutResult('asr-timeout', '语音转写超时：整档时间已经用完，转写这一步没做完。')
        return { text: '', segments: [], source: 'none', reason: 'asr-error-' + reasonOf(error, 'failed') }
      }
    }
    return recognizeWhole(state, audio.bytes, ref, budget)
  }

  async function platformAttempt(ref, budget) {
    const found = platformFn(ref)
    if (!found) return { result: null, reason: 'no-adapter' }
    if (budget.remaining() <= 0) return { result: null, reason: 'deadline', timedOut: true }
    let raw
    try {
      raw = await budget.run(
        (signal) =>
          found.fn.call(found.adapter, ref, {
            signal,
            ...(Number.isFinite(budget.deadlineAt) ? { deadlineAt: budget.deadlineAt } : {}),
            deadlineMs: budget.remaining(),
          }),
        'subtitles',
      )
    } catch (error) {
      const timedOut = isTimeout(error) || error?.kind === 'deadline' || isTimeoutReason(error?.kind)
      return { result: null, reason: 'error:' + reasonOf(error, 'platform-error'), ...(timedOut ? { timedOut: true } : {}) }
    }
    const parsed = interpretSubtitle(raw)
    if (parsed) return { result: { ...parsed, source: 'platform' }, reason: '' }
    const reason = raw && typeof raw === 'object' && typeof raw.reason === 'string' && raw.reason ? shortReason(raw.reason, 'no-subtitles') : 'no-subtitles'
    return { result: null, reason, ...(isTimeoutReason(reason) ? { timedOut: true } : {}) }
  }

  async function available(ref) {
    const r = normalizeRef(ref)
    const subtitles = Boolean(platformFn(r))
    const state = asrState()
    const reasons = []
    if (!subtitles) reasons.push('no-subtitle-channel')
    if (!state.ok) reasons.push(state.reason)
    const out = { subtitles, asr: state.ok }
    if (reasons.length) out.reason = reasons.join('; ')
    return out
  }

  async function subtitles(ref, opts = {}) {
    const r = normalizeRef(ref)
    const budget = createBudget(deadlineAtOf(opts), nowMs)
    const platform = await platformAttempt(r, budget)
    if (platform.result) return platform.result
    if (opts && opts.asr === false) {
      const out = { text: '', segments: [], source: 'none', reason: 'platform:' + (platform.reason || 'no-subtitles') + '; asr:skipped' }
      if (platform.timedOut) {
        out.timedOut = true
        out.note = '读字幕超时了：平台字幕这一步超时没拿到，语音转写按 fast 档跳过，这次没读到字幕。'
      }
      return out
    }
    const asr = await tryTranscribe(r, opts || {}, budget)
    if (asr.text) return asr
    const out = {
      text: '',
      segments: [],
      source: 'none',
      reason: 'platform:' + (platform.reason || 'no-subtitles') + '; asr:' + (asr.reason || 'unavailable'),
      ...(Array.isArray(asr.failedChunks) ? { failedChunks: asr.failedChunks } : {}),
    }
    if (asr.timedOut || platform.timedOut) {
      const bits = []
      if (platform.timedOut) bits.push('平台字幕这一步超时没拿到')
      if (asr.timedOut) bits.push(asr.note || '语音转写这一步超时没拿到文本')
      out.timedOut = true
      out.note = '这一步超时没做：' + bits.join('；') + '。没读完的部分没有写进结果，不当作已经看过。'
    }
    return out
  }

  async function transcribe(ref, opts = {}) {
    const budget = createBudget(deadlineAtOf(opts), nowMs)
    return tryTranscribe(normalizeRef(ref), opts || {}, budget)
  }

  async function exportSubtitles(ref, format = 'md') {
    if (format !== 'md' && format !== 'txt') throw invalidInput('导出格式只支持 md 或 txt', 'unsupported-format')
    const r = normalizeRef(ref)
    const res = await subtitles(r)
    if (!res.text || !res.text.trim()) {
      const why = String(res.reason || 'no-subtitles')
      const message = exportFailureMessage(why, r.site)
      throw new FishError('NOT_FOUND', message, { reason: why })
    }
    const lines = []
    for (const seg of res.segments) {
      const t = sanitizeSubtitleText(seg.text).trim()
      if (!t) continue
      const stamp = formatTime(seg.from)
      lines.push(stamp ? `[${stamp}] ${t}` : t)
    }
    if (!lines.length) {
      for (const line of sanitizeSubtitleText(res.text).split('\n')) {
        if (line.trim()) lines.push(line.trim())
      }
    }
    if (!lines.length) throw new FishError('NOT_FOUND', '这个视频没有字幕', { reason: 'empty-after-sanitize' })

    const siteLabel = SITE_LABEL[r.site]
    const isAsr = res.source === 'asr'
    const kind = isAsr ? '语音转写' : res.automatic ? '自动字幕（未经人工校对）' : '平台字幕（人工或平台提供）'
    const how = isAsr ? '音频转写（宿主 ASR）' : '平台公开字幕'
    const language = res.language ? sanitizeSubtitleText(res.language).trim() : ''
    const url = typeof r.url === 'string' && /^https?:\/\//i.test(r.url) ? sanitizeSubtitleText(r.url).trim() : ''
    const title = typeof r.title === 'string' && r.title.trim() ? sanitizeSubtitleText(r.title).trim().slice(0, 120) : ''
    const chars = res.text.replace(/\s+/g, '').length
    const when = new Date(typeof clock.now === 'function' ? clock.now() : Date.now()).toISOString()
    const partialNote = isAsr && res.partial && res.note ? `本次${res.note}` : ''
    const limitNote = isAsr
      ? '字幕由音频经语音识别转写，未逐句人工校对，可能存在同音错字、漏句与断句错误，只作资料参考，不作为事实保证。' + partialNote
      : res.automatic
        ? '字幕为平台自动字幕，未经人工校对，可能存在错别字、漏句与断句错误，只作资料参考，不作为事实保证。'
        : '字幕为平台提供的公开字幕，可能有缺漏或断句差异，只作资料参考，不作为事实保证。'
    const text = format === 'md'
      ? [
          '# 视频字幕',
          '',
          `- 来源：${siteLabel}`,
          ...(url ? [`- 链接：${url}`] : []),
          ...(title ? [`- 标题：${title}`] : []),
          `- 语言：${language || '未标注'}`,
          `- 字幕类型：${kind}`,
          `- 获取方式：${how}`,
          `- 字数：${chars}`,
          `- 整理时间：${when}`,
          '',
          `> 限制说明：${limitNote}`,
          '',
          '## 字幕正文',
          '',
          ...lines,
          '',
        ].join('\n')
      : [
          '视频字幕',
          `来源：${siteLabel}`,
          ...(url ? [`链接：${url}`] : []),
          ...(title ? [`标题：${title}`] : []),
          `语言：${language || '未标注'}`,
          `字幕类型：${kind}`,
          `获取方式：${how}`,
          `字数：${chars}`,
          `整理时间：${when}`,
          `限制说明：${limitNote}`,
          '',
          '正文：',
          ...lines,
          '',
        ].join('\n')
    const filename = `subtitles-${r.site}-${videoKey(r)}.${format}`
    return { text, filename }
  }

  return { available, subtitles, transcribe, exportSubtitles }
}
