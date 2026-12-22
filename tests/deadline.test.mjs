/**
 * H4 硬时限回归：withDeadline / createBudget、transcript / understand / frames 的外部 await 超时收口。
 * 全部离线假实现；用真实的 100–200ms 时限验证「及时返回 + 说清没看完什么 + 下游收到 abort」。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { withDeadline, createBudget, DEADLINE_HARD_MAX_MS } from '../lib/core/deadline.mjs'
import { createTranscript } from '../lib/transcript/index.mjs'
import { createUnderstand } from '../lib/understand/index.mjs'
import { createFrames } from '../lib/frames/index.mjs'
import { createBiliRead } from '../lib/adapters/bili-read.mjs'
import { createFakeBiliFetch } from './fixtures/bili/fake-api.mjs'

const media = fileURLToPath(new URL('./fixtures/media/', import.meta.url))
const biliVideo = () => JSON.parse(readFileSync(join(media, 'video-bili.json'), 'utf8'))
const frameJpg = readFileSync(join(media, 'frame-a.jpg'))
const audioBytes = readFileSync(join(media, 'audio-sample.bin'))
const biliRef = { site: 'bili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', bvid: 'BV1xx411c7mD', accountId: 'acc-1' }
const VISION_CTX = { root: { config: { model: { visionRoute: { chat: { provider: 'fake', model: 'fake-vision' } } } } } }
const hang = () => new Promise(() => {})
/** 只统计经全局 setTimeout/clearTimeout 创建的定时器，验证 withDeadline 不遗留自己的 timer。 */
function trackTimers() {
  const active = new Set()
  const delrays = []
  const origSet = globalThis.setTimeout
  const origClear = globalThis.clearTimeout
  globalThis.setTimeout = function (...args) {
    const t = origSet.apply(this, args)
    active.add(t)
    delrays.push(Number(args[1]))
    return t
  }
  globalThis.clearTimeout = function (t) {
    active.delete(t)
    return origClear.call(this, t)
  }
  return { active, delrays, restore() { globalThis.setTimeout = origSet; globalThis.clearTimeout = origClear } }
}

test('withDeadline：正常返回/可 abort 的 signal；超时 kind=timeout、abort 通知、清理定时器、ms<=0 不启动', async () => {
  const timer = trackTimers()
  try {
    let seen = null
    assert.equal(await withDeadline((signal) => { seen = signal; return 'ok' }, 1000, 'ok-label'), 'ok')
    assert.ok(seen && seen.aborted === false)
    assert.equal(timer.active.size, 0, '正常完成后不遗留定时器')

    let hangSignal = null
    let aborted = false
    const started = Date.now()
    await assert.rejects(
      () => withDeadline((signal) => { hangSignal = signal; signal.addEventListener('abort', () => { aborted = true }); return hang() }, 45, 'hang'),
      (e) => e && e.kind === 'timeout' && e.label === 'hang' && e.deadline === true && String(e.message).includes('超时'),
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed >= 35 && elapsed < 45 + 1000, '按 ms 触发而不是永远等：' + elapsed)
    assert.equal(hangSignal.aborted, true)
    assert.equal(aborted, true)
    assert.equal(timer.active.size, 0, '超时后定时器已清理')

    let called = false
    await assert.rejects(() => withDeadline(() => { called = true; return 1 }, 0, 'zero'), (e) => e.kind === 'timeout')
    assert.equal(called, false, 'ms<=0 不启动 work')
    await assert.rejects(() => withDeadline(() => { called = true; return 1 }, -5, 'neg'), (e) => e.kind === 'timeout')
    assert.equal(called, false, '负数 ms 同样不启动 work')
    assert.equal(await withDeadline(() => 'inf', Infinity), 'inf')
    assert.equal(timer.active.size, 0, 'Infinity 也有兜底定时器且完成后被清掉')
    // ms 非有限（Infinity/NaN）：按第 5 个参数 fallback 兜底，不再无限等
    const startedInf = Date.now()
    await assert.rejects(
      () => withDeadline(hang, Infinity, 'inf-fallback', null, 40),
      (e) => e && e.kind === 'timeout' && e.label === 'inf-fallback',
    )
    const elapsedInf = Date.now() - startedInf
    assert.ok(elapsedInf >= 30 && elapsedInf < 40 + 1000, 'Infinity 应按 fallback 触发：' + elapsedInf)
    await assert.rejects(
      () => withDeadline(hang, NaN, 'nan-fallback', null, 40),
      (e) => e && e.kind === 'timeout' && e.label === 'nan-fallback',
    )
    assert.equal(timer.active.size, 0, 'fallback 超时后也不遗留定时器')
    // 有限但过大的 ms 也钳到硬上限（600000），不会给 setTimeout 传天文数字
    const before = timer.delrays.length
    assert.equal(await withDeadline(() => 'huge', 999_999_999, 'huge'), 'huge')
    const hugeDelays = timer.delrays.slice(before)
    assert.ok(hugeDelays.length >= 1 && hugeDelays.every((d) => d > 0 && d <= DEADLINE_HARD_MAX_MS), JSON.stringify(hugeDelays))
    // N17：null/undefined/字符串不再被 Number() 变成 0 而立刻超时；按 fallback 上限处理，work 正常执行。
    for (const bad of [null, undefined, '1000', true, []]) {
      assert.equal(await withDeadline(() => 'ok', bad, 'non-number'), 'ok', String(bad))
    }
  } finally {
    timer.restore()
  }
  assert.equal(DEADLINE_HARD_MAX_MS, 600000)
})

test('createBudget：剩余时间按 clock 扣减；到点后直接拒绝且不再启动 work；真实超时也会耗尽预算', async () => {
  let now = 1000
  const budget = createBudget(1100, () => now)
  assert.equal(budget.remaining(), 100)
  assert.equal(await budget.run(() => 'a', 'probe'), 'a')
  now = 1100
  assert.equal(budget.remaining(), 0)
  let started = false
  await assert.rejects(() => budget.run(() => { started = true; return 1 }, 'after'), (e) => e.kind === 'timeout' && e.label === 'after')
  assert.equal(started, false)

  const real = createBudget(Date.now() + 40, () => Date.now())
  await assert.rejects(() => real.run(() => hang(), 'real'), (e) => e.kind === 'timeout')
  assert.equal(real.remaining(), 0)
  await assert.rejects(() => real.run(() => 'never', 'again'), (e) => e.kind === 'timeout')
  // 非有限/过大的 deadlineAt 一律兜底钳到 now()+600000，deadlineAt 永远是有限数
  assert.equal(createBudget(Infinity, () => 5000).deadlineAt, 5000 + DEADLINE_HARD_MAX_MS)
  assert.equal(createBudget(NaN, () => 5000).deadlineAt, 5000 + DEADLINE_HARD_MAX_MS)
  assert.equal(createBudget(Infinity, () => 5000).remaining(), DEADLINE_HARD_MAX_MS)
  const huge = createBudget(99_999_999_999, () => 5000)
  assert.equal(huge.deadlineAt, 5000 + DEADLINE_HARD_MAX_MS)
  assert.equal(huge.remaining(), DEADLINE_HARD_MAX_MS)
  const giga = createBudget(Infinity)
  assert.equal(typeof giga.deadlineAt, 'number')
  assert.ok(Number.isFinite(giga.deadlineAt))
  assert.ok(giga.remaining() > 0 && giga.remaining() <= DEADLINE_HARD_MAX_MS)
  // N17：时钟返回非有限数时 remaining 视为 0（已超时），不能传出 NaN
  const badClock = createBudget(10000, () => NaN)
  assert.equal(badClock.remaining(), 0)
  let badStarted = false
  await assert.rejects(() => badClock.run(() => { badStarted = true; return 1 }, 'bad-clock'), (e) => e.kind === 'timeout')
  assert.equal(badStarted, false)
})

test('transcript：平台字幕适配器挂起 → 按 deadlineMs 返回 timeout 说明，adapter 收到 signal 且被 abort', async () => {
  let seenOpts = null
  const t = createTranscript({
    biliRead: {
      async subtitles(ref, opts) {
        seenOpts = opts
        return hang()
      },
    },
  })
  const started = Date.now()
  const r = await t.subtitles(biliRef, { deadlineMs: 120 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '平台字幕挂起也要及时返回：' + elapsed)
  assert.equal(r.source, 'none')
  assert.equal(r.timedOut, true)
  assert.ok(String(r.reason).includes('timeout'), r.reason)
  assert.ok(String(r.note).includes('超时'), r.note)
  assert.ok(seenOpts && seenOpts.signal instanceof AbortSignal)
  assert.equal(seenOpts.signal.aborted, true)
})

test('transcript：fetch 音频下载挂起 → opts.signal 被 abort，结果标明下载超时', async () => {
  let fetchOpts = null
  const t = createTranscript({
    biliRead: {
      async subtitles() { return null },
      async audio() { return { url: 'https://cdn.example/audio.mp3', headers: { Referer: 'https://www.bilibili.com/' } } },
    },
    asr: { active: () => true, configured: () => true, async recognize() { return 'x' } },
    fetch: async (url, opts) => {
      fetchOpts = opts
      return hang()
    },
  })
  const started = Date.now()
  const r = await t.subtitles(biliRef, { deadlineMs: 120 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '下载挂起也要及时返回：' + elapsed)
  assert.equal(r.source, 'none')
  assert.equal(r.timedOut, true)
  assert.ok(String(r.reason).includes('audio-download-timeout'), r.reason)
  assert.ok(String(r.note).includes('超时'), r.note)
  assert.ok(fetchOpts && fetchOpts.signal instanceof AbortSignal)
  assert.equal(fetchOpts.signal.aborted, true)
  assert.equal(fetchOpts.headers.Referer, 'https://www.bilibili.com/')
})

test('transcript：整段识别挂起 → budget 切断并传入 input.signal', async () => {
  let inputSignal = null
  const asr = {
    active: () => true,
    configured: () => true,
    async recognize(input) {
      inputSignal = input.signal
      return hang()
    },
  }
  const t = createTranscript({ biliRead: { async subtitles() { return null } }, asr })
  const started = Date.now()
  const r = await t.subtitles({ ...biliRef, audio: audioBytes }, { deadlineMs: 120 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '识别挂起也要及时返回：' + elapsed)
  assert.equal(r.source, 'none')
  assert.equal(r.timedOut, true)
  assert.ok(String(r.reason).includes('asr-timeout'), r.reason)
  assert.ok(String(r.note).includes('超时'), r.note)
  assert.ok(inputSignal instanceof AbortSignal)
  assert.equal(inputSignal.aborted, true)

  const direct = await t.transcribe({ ...biliRef, audio: audioBytes }, { deadlineMs: 80 })
  assert.equal(direct.source, 'none')
  assert.equal(direct.timedOut, true)
  assert.ok(String(direct.note).includes('超时'))
})

test('transcript：ffmpeg.run 收到 signal；切分片挂起时 abort 并返回超时说明', async () => {
  let ffOpts = null
  const ff = {
    async run(args, opts) {
      ffOpts = opts
      return hang()
    },
  }
  const svc = {
    active: () => false,
    configured: () => true,
    async cloud() { return 'x' },
    async recognize() { return 'x' },
  }
  const ctx = { get: (id) => (id === 'asr' ? svc : null), root: { config: { voice: { v: 1 } } }, ffmpeg: ff }
  const t = createTranscript({ ctx, biliRead: { async subtitles() { return null } } })
  const started = Date.now()
  // 加大到 500ms：给「ctx.get + 探测片头 → 调 ff.run」留足余量，避免慢机在进 ff.run 前就耗尽预算而抖
  const r = await t.subtitles({ ...biliRef, audio: audioBytes, duration: 130 }, { deadlineMs: 500, maxSeconds: 300 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 500 + 1000, 'ffmpeg 挂起也要及时返回：' + elapsed)
  assert.equal(r.source, 'none')
  assert.equal(r.timedOut, true)
  assert.ok(String(r.reason).includes('timeout'), r.reason)
  assert.ok(String(r.note).includes('超时'), r.note)
  assert.ok(ffOpts && ffOpts.signal instanceof AbortSignal)
  assert.equal(ffOpts.signal.aborted, true)
})

test('transcript：云端分片只有部分完成时先交付部分文本，并标明剩余分片超时没做完', async () => {
  const chunkStart = (wav) => Number(/wav\|(\d+)\|/.exec(wav.subarray(44).toString('utf8'))[1])
  const ff = {
    async run(args) {
      if (args.includes('null')) return { stdout: Buffer.alloc(0), stderr: Buffer.from('Duration: 00:02:10.00, start: 0.0') }
      const ss = Number(args[args.indexOf('-ss') + 1])
      const header = Buffer.alloc(44)
      header.write('RIFF', 0, 'ascii')
      header.write('WAVE', 8, 'ascii')
      return { stdout: Buffer.concat([header, Buffer.from(`wav|${ss}|50|`)]), stderr: Buffer.alloc(0) }
    },
  }
  const svc = {
    active: () => false,
    configured: () => true,
    async cloud(wav) {
      if (chunkStart(wav) === 0) return '第一段'
      return hang()
    },
  }
  const ctx = { get: (id) => (id === 'asr' ? svc : null), root: { config: { voice: { v: 1 } } }, ffmpeg: ff }
  const t = createTranscript({ ctx, biliRead: { async subtitles() { return null } } })
  const started = Date.now()
  const r = await t.subtitles({ ...biliRef, audio: audioBytes, duration: 130 }, { deadlineMs: 140, maxSeconds: 300, concurrency: 2 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '部分分片挂起也要及时交付：' + elapsed)
  assert.equal(r.source, 'asr')
  assert.equal(r.partial, true)
  assert.equal(r.timedOut, true)
  assert.ok(r.text.includes('第一段'))
  assert.ok(String(r.note).includes('超时'), r.note)
  assert.ok(Array.isArray(r.failedChunks) && r.failedChunks.length >= 1)
})

test('transcript.exportSubtitles：按原因给出登录 / 平台拦截 / 确实没字幕三类文案', async () => {
  const mk = (raw) => createTranscript({ biliRead: { async subtitles() { return raw } } })
  await assert.rejects(() => mk({ reason: 'login-required' }).exportSubtitles(biliRef), (e) => e.code === 'NOT_FOUND' && e.message === '需要登录 B 站才能拿字幕')
  await assert.rejects(() => mk({ reason: 'verify' }).exportSubtitles(biliRef), (e) => e.code === 'NOT_FOUND' && e.message === 'B 站那边暂时拦了，拿不到字幕')
  await assert.rejects(() => mk(null).exportSubtitles(biliRef), (e) => e.code === 'NOT_FOUND' && e.message === '这个视频没有字幕')
})

function makeFrames(extra = {}) {
  const dir = extra.dir || mkdtempSync(join(tmpdir(), 'fish-deadline-frames-'))
  const frames = createFrames({
    config: { vision: true, visionFrames: 2, shotLibrary: 120, ...(extra.config || {}) },
    dir,
    clock: { now: () => Date.now() },
    biliRead: extra.biliRead || { async captureFrames() { return { shots: [{ data: frameJpg, second: 1, mime: 'image/jpeg' }] } } },
    douyinRead: null,
    store: null,
    ask: extra.ask,
    ctx: extra.ctx === undefined ? VISION_CTX : extra.ctx,
  })
  return { dir, frames, ownsDir: !extra.dir }
}

test('frames.capture：适配器挂起时在 deadlineMs 内返回 timeout 说明并 abort 传下去的 signal', async () => {
  let captureOpts = null
  let aborted = false
  const s = makeFrames({
    biliRead: {
      async captureFrames(ref, opts) {
        captureOpts = opts
        opts.signal.addEventListener('abort', () => { aborted = true })
        return hang()
      },
    },
  })
  try {
    const started = Date.now()
    const cap = await s.frames.capture({ ...biliRef, public: true }, { count: 2, deadlineMs: 120 })
    const elapsed = Date.now() - started
    assert.ok(elapsed < 120 + 1000, '抽帧挂起也要及时返回：' + elapsed)
    assert.deepEqual(cap.shots, [])
    assert.equal(cap.reason, 'timeout')
    assert.equal(cap.timedOut, true)
    assert.ok(String(cap.note).includes('超时'), cap.note)
    assert.ok(captureOpts.signal instanceof AbortSignal)
    assert.equal(captureOpts.signal.aborted, true)
    assert.equal(aborted, true)
  } finally {
    if (s.ownsDir) rmSync(s.dir, { recursive: true, force: true })
  }
})

test('frames.capture：bili 抽帧的 ffmpeg 子进程收到预算 signal，超时 abort 后被杀（真实 biliRead/streams）', async () => {
  let ffOpts = null
  let killed = false
  let started = 0
  const fake = createFakeBiliFetch({})
  const biliRead = createBiliRead({
    fetch: fake.fetch,
    clock: fake.clock,
    ffmpeg: {
      async run(args, opts) {
        ffOpts = opts
        started = Date.now()
        if (opts.signal && typeof opts.signal.addEventListener === 'function') {
          opts.signal.addEventListener('abort', () => { killed = true })
        }
        return hang()
      },
    },
  })
  const s = makeFrames({ biliRead })
  try {
    const cap = await s.frames.capture({ ...biliRef, public: true }, { count: 2, deadlineMs: 300 })
    assert.ok(ffOpts && ffOpts.signal instanceof AbortSignal, 'ffmpeg.run 必须收到预算的 signal（不能只传 timeoutMs）')
    assert.equal(ffOpts.signal.aborted, true, '整档到点后交给 ffmpeg 的 signal 必须已 abort')
    assert.equal(killed, true, 'ffmpeg 侧收到的 signal 应触发 abort（宿主据此杀子进程）')
    assert.ok(ffOpts.timeoutMs > 0 && ffOpts.timeoutMs <= 600000)
    assert.equal(cap.reason, 'timeout')
    assert.equal(cap.timedOut, true)
    assert.deepEqual(cap.shots, [])
    assert.ok(Date.now() - started < 300 + 1000, '到点后及时返回')
  } finally {
    if (s.ownsDir) rmSync(s.dir, { recursive: true, force: true })
  }
})

test('frames.capture/describe：deadline 缺省、非有限、配置过大或 opds 写入伪键，都兜底钳到 now+600000 且 signal 照传', async () => {
  const seen = []
  const s = makeFrames({
    config: { deadlineMs: 999_999_999, captureTimeoutMs: 9_999_999 },
    biliRead: { async captureFrames(ref, opts) { seen.push(opts); return { shots: [{ data: frameJpg, second: 1, mime: 'image/jpeg' }] } } },
  })
  try {
    const t0 = Date.now()
    const checkBounded = (opts, label) => {
      assert.ok(Number.isFinite(opts.deadlineAt), `${label}: deadlineAt 必须有限，实际 ${opts.deadlineAt}`)
      assert.ok(opts.deadlineAt <= Date.now() + 600000 + 50, `${label}: deadlineAt 应在 now+600000 内，实际差 ${opts.deadlineAt - Date.now()}`)
      assert.ok(Number.isFinite(opts.deadlineMs) && opts.deadlineMs > 0 && opts.deadlineMs <= 600000, `${label}: deadlineMs 应有限且 ≤600000，实际 ${opts.deadlineMs}`)
      assert.ok(opts.signal instanceof AbortSignal, `${label}: signal 不能丢`)
    }
    await s.frames.capture({ ...biliRef, public: true }, { count: 1 })
    checkBounded(seen.at(-1), '配置过大')
    await s.frames.capture({ ...biliRef, public: true }, { count: 1, deadlineMs: Infinity })
    checkBounded(seen.at(-1), 'opts.deadlineMs=Infinity')
    await s.frames.capture({ ...biliRef, public: true }, { count: 1, deadlineMs: NaN })
    checkBounded(seen.at(-1), 'opts.deadlineMs=NaN')
    await s.frames.capture({ ...biliRef, public: true }, { count: 1, deadlineMs: 999_999_999 })
    checkBounded(seen.at(-1), 'opts.deadlineMs 过大')
    assert.ok(seen.at(-1).deadlineAt >= t0 + 590000, '过大的相对时限应钳到约 600000 而不是变成短时限')
    await s.frames.capture({ ...biliRef, public: true }, { count: 1, deadlineAt: Date.now() + 9_999_999_999, deadlineMs: undefined })
    checkBounded(seen.at(-1), 'opts.deadlineAt 过大')
    // 未知伪键不影响时限：仍走 config → 钳到硬上限
    await s.frames.capture({ ...biliRef, public: true }, { count: 1, deadlineAt: 'x', deadlineMs: 'x', max_deadlineMs: 99_999_999 })
    checkBounded(seen.at(-1), '写错的时限回退配置')
    // describe：opts.deadlineMs=Infinity / 过大都兜底钳住，ask 仍收到 signal
    const cap = await s.frames.capture({ ...biliRef, public: true }, { count: 1 })
    assert.equal(cap.shots.length, 1)
    let askOpts = null
    const s2 = makeFrames({ dir: s.dir, config: { visionTimeoutMs: 9_999_999 }, ask: async (opts) => { askOpts = opts; return '画面摘要' } })
    assert.equal(await s2.frames.describe(cap.shots, { deadlineMs: Infinity }), '画面摘要')
    assert.ok(askOpts && askOpts.signal instanceof AbortSignal)
    assert.equal(await s2.frames.describe(cap.shots, { deadlineMs: 999_999_999 }), '画面摘要')
  } finally {
    if (s.ownsDir) rmSync(s.dir, { recursive: true, force: true })
  }
})

test('understand：tierParams/opts 的时限过大或非有限都兜底钳到硬上限；未知伪键被忽略', async () => {
  const seen = []
  const transcript = {
    async subtitles(ref, opts) {
      seen.push(opts)
      return { text: '字幕内容', source: 'platform', automatic: false, language: 'zh-CN' }
    },
  }
  const make = (config) => createUnderstand({ config: { vision: false, ...config }, transcript })
  const t0 = Date.now()
  // 1) tierParams.normal.deadlineMs 过大 → 钳到 600000；同档注入的未知伪键（deadLineAt/max_deadlineMs）一律忽略
  await make({ tierParams: { normal: { deadlineMs: 999_999_999, deadLineAt: -1, max_deadlineMs: 99_999_999, frames: { bili: 999 }, transcriptSeconds: 999_999, asrConcurrency: 99 } } })
    .understand(biliVideo(), { depth: 'normal' })
  const o1 = seen.at(-1)
  assert.ok(o1.deadlineAt <= Date.now() + 600000 + 50, `应 ≤ now+600000：差 ${o1.deadlineAt - Date.now()}`)
  assert.ok(o1.deadlineAt >= t0 + 599000, '过大的档位时限应被钳到 600000 而不是回退默认')
  assert.ok(o1.deadlineMs > 0 && o1.deadlineMs <= 600000)
  assert.equal(o1.maxSeconds, 7200, 'transcriptSeconds 白名单钳制上限 7200')
  assert.equal(o1.concurrency, 8, 'asrConcurrency 白名单钳制上限 8')
  // 2) 档位 deadlineMs 非有限 → 回退档位默认（normal 180000）
  await make({ tierParams: { normal: { deadlineMs: Infinity } } }).understand(biliVideo(), { depth: 'normal' })
  const o2 = seen.at(-1)
  const d2 = o2.deadlineAt - Date.now()
  assert.ok(d2 >= 179000 && d2 <= 180500, `Infinity 回退 normal 默认 180000，实际差 ${d2}`)
  // 3) opds.deadlineMs 非有限 → 同样回退档位默认（不是立即超时也不是无限等）
  await make({}).understand(biliVideo(), { depth: 'normal', deadlineMs: NaN })
  const d3 = seen.at(-1).deadlineAt - Date.now()
  assert.ok(d3 >= 179000 && d3 <= 180500, `NaN 回退 normal 默认 180000，实际差 ${d3}`)
  // 4) opds.deadlineMs 过大 → 钳到 600000
  await make({}).understand(biliVideo(), { depth: 'fast', deadlineMs: 999_999_999 })
  const o4 = seen.at(-1)
  assert.ok(o4.deadlineAt <= Date.now() + 600000 + 50 && o4.deadlineAt >= t0 + 599000)
  // 5) opds.deadlineAt 过大 → 钳到 now+600000
  await make({}).understand(biliVideo(), { depth: 'fast', deadlineAt: Date.now() + 9_999_999_999 })
  const o5 = seen.at(-1)
  assert.ok(o5.deadlineAt <= Date.now() + 600000 + 50)
  assert.ok(o5.deadlineAt >= t0 + 599000)
})

test('frames.describe：ask 挂起时按 deadlineMs 抛 timeout（保留 visionTimeoutMs→vision-timeout），并 abort ask 的 signal', async () => {
  let askOpts = null
  const s = makeFrames({
    ask: async (opts) => { askOpts = opts; return hang() },
  })
  try {
    const cap = await s.frames.capture({ ...biliRef, public: true }, { count: 1 })
    assert.equal(cap.shots.length, 1)
    const started = Date.now()
    await assert.rejects(
      () => s.frames.describe(cap.shots, { deadlineMs: 120 }),
      (e) => e && e.kind === 'timeout' && String(e.message).includes('超时'),
    )
    const elapsed = Date.now() - started
    assert.ok(elapsed < 120 + 1000, '视觉调用挂起也要及时拒绝：' + elapsed)
    assert.ok(askOpts && askOpts.signal instanceof AbortSignal)
    assert.equal(askOpts.signal.aborted, true)

    // 旧的 visionTimeoutMs 语义保留
    let visionSignal = null
    const s2 = makeFrames({ dir: s.dir, ask: async (opts) => { visionSignal = opts.signal; return hang() }, config: { visionTimeoutMs: 40 } })
    await assert.rejects(() => s2.frames.describe(cap.shots), (e) => e && e.kind === 'vision-timeout')
    assert.equal(visionSignal.aborted, true)
  } finally {
    if (s.ownsDir) rmSync(s.dir, { recursive: true, force: true })
  }
})

test('frames.describe：config.vision 未开启时抛 no-vision-model，不回退', async () => {
  const s = makeFrames()
  try {
    const cap = await s.frames.capture({ ...biliRef, public: true }, { count: 1 })
    assert.equal(cap.shots.length, 1)
    const off = makeFrames({ dir: s.dir, config: { vision: false }, ask: async () => '不应被调用' })
    await assert.rejects(() => off.frames.describe(cap.shots), (e) => e && e.kind === 'no-vision-model')
    // 无显式视觉模型也不回退
    const noModel = makeFrames({ dir: s.dir, ctx: {}, ask: async () => '不应被调用' })
    await assert.rejects(() => noModel.frames.describe(cap.shots), (e) => e && e.kind === 'no-vision-model')
  } finally {
    if (s.ownsDir) rmSync(s.dir, { recursive: true, force: true })
  }
})

test('understand：字幕步骤挂起 → 在整档 deadline 内返回，missing/summary 说明字幕超时没做', async () => {
  const u = createUnderstand({
    config: { vision: false, tierParams: { normal: { deadlineMs: 120 } } },
    transcript: { async subtitles() { return hang() } },
  })
  const started = Date.now()
  const r = await u.understand(biliVideo(), { depth: 'normal' })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '整档时限应切断挂起的字幕：' + elapsed)
  assert.ok(r.missing.includes('subtitles:error:timeout'), JSON.stringify(r.missing))
  assert.ok(!r.sources.includes('subtitles'))
  assert.ok(r.summary.includes('超时'), r.summary)
  assert.ok(r.summary.includes('字幕'), r.summary)
  assert.deepEqual(Object.keys(r).sort(), ['confidence', 'depth', 'missing', 'points', 'sources', 'summary'])
})

test('understand：fast 档也有整档硬时限，挂起的平台字幕不再无限等', async () => {
  const u = createUnderstand({
    config: { vision: false },
    transcript: { async subtitles() { return hang() } },
  })
  const started = Date.now()
  const r = await u.understand(biliVideo(), { depth: 'fast', deadlineMs: 120 })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, 'fast 也要及时返回：' + elapsed)
  assert.ok(r.missing.includes('subtitles:error:timeout'), JSON.stringify(r.missing))
  assert.ok(r.summary.includes('超时'), r.summary)
  assert.equal(r.confidence, 'low')
})

test('understand：抽帧挂起 → 整档 cutoff 后跳过后续步骤，summary 说明画面没看完、模型没做', async () => {
  let capSignal = null
  const frames = {
    async capture(ref, opts) { capSignal = opts.signal; return hang() },
    async describe() { return '' },
  }
  const u = createUnderstand({
    config: { vision: true, tierParams: { normal: { deadlineMs: 120 } } },
    transcript: { async subtitles() { return { text: '字幕内容', source: 'platform', automatic: false, language: '' } } },
    frames,
    ask: async () => hang(),
  })
  const started = Date.now()
  const r = await u.understand(biliVideo(), { depth: 'normal' })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '抽帧挂起也要及时返回：' + elapsed)
  assert.ok(r.missing.includes('frames:timeout'), JSON.stringify(r.missing))
  assert.ok(r.missing.includes('model:deadline'), JSON.stringify(r.missing))
  assert.ok(r.summary.includes('超时'), r.summary)
  assert.ok(r.summary.includes('画面描述'), r.summary)
  assert.ok(capSignal instanceof AbortSignal)
  assert.equal(capSignal.aborted, true)
})

test('understand：模型调用挂起 → 整档 deadline 返回抽取式摘要 + 超时提醒，ask 收到并 abort signal', async () => {
  let askOpts = null
  const u = createUnderstand({
    config: { vision: false, tierParams: { normal: { deadlineMs: 120 } } },
    transcript: { async subtitles() { return { text: '字幕里讲的是冒泡排序。', source: 'platform', automatic: false, language: 'zh-CN' } } },
    ask: async (opts) => { askOpts = opts; return hang() },
  })
  const started = Date.now()
  const r = await u.understand(biliVideo(), { depth: 'normal' })
  const elapsed = Date.now() - started
  assert.ok(elapsed < 120 + 1000, '模型挂起也要及时返回：' + elapsed)
  assert.ok(r.missing.includes('model:failed:timeout'), JSON.stringify(r.missing))
  assert.ok(r.summary.includes('超时'), r.summary)
  assert.ok(r.summary.includes('模型总结'), r.summary)
  assert.ok(r.points.some((p) => String(p).includes('字幕摘录')), '已有字幕仍交付为要点')
  assert.ok(askOpts && askOpts.signal instanceof AbortSignal)
  assert.equal(askOpts.signal.aborted, true)
})
