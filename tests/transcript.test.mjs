/**
 * transcipt（W7 / B14/B16/E04）：字幕与音频转写离线验收。
 * 全部用假适配器/假 ASR/假下载，不联网、不读真实数据、不打印密钥。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createTranscript, sanitizeSubtitleText } from '../lib/transcript/index.mjs'
import { FishError } from '../lib/core/errors.mjs'
import { fakeClock } from './helpers/fakes.mjs'

const media = fileURLToPath(new URL('./fixtures/media/', import.meta.url))
const read = (name) => readFileSync(join(media, name))
const fixture = (name) => JSON.parse(readFileSync(join(media, name), 'utf8'))
const audioBytes = read('audio-sample.bin')
const biliRef = { site: 'bili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', bvid: 'BV1xx411c7mD', accountId: 'acc-1' }
const dyRef = { site: 'douyin', url: 'https://www.douyin.com/video/7123456789012345678', accountId: 'acc-1' }

function asrOf(handler, extra = {}) {
  return {
    active: () => true,
    configured: () => true,
    async recognize(input, localOnly) {
      const bytes = await input.read()
      return handler(bytes, localOnly)
    },
    ...extra,
  }
}

test('transcript.available：字幕通道与 ASR 可用性如实报告', async () => {
  const none = createTranscript({})
  const a = await none.available(biliRef)
  assert.deepEqual(a, { subtitles: false, asr: false, reason: 'no-subtitle-channel; asr-not-configured' })

  const bili = { async subtitles() { return null } }
  const dy = { async subtitle() { return null } }
  const ctx = { get: (id) => (id === 'asr' ? asrOf(() => 'x') : null) }
  const t = createTranscript({ ctx, biliRead: bili, douyinRead: dy })
  assert.deepEqual(await t.available(biliRef), { subtitles: true, asr: true })
  assert.deepEqual(await t.available(dyRef), { subtitles: true, asr: true })

  // active()=false 只反映「语音消息开关」，不能当可用性判断：仍报告可尝试
  const inactive = createTranscript({ ctx: { get: () => asrOf(() => 'x', { active: () => false }) }, biliRead: bili })
  assert.deepEqual(await inactive.available(biliRef), { subtitles: true, asr: true })
  // 只有壳子（没有 recognize/cloud）或云端未配好且没有 recognize → 不可尝试
  const broken = createTranscript({ ctx: { get: () => ({ active: () => true }) } })
  assert.deepEqual(await broken.available(biliRef), { subtitles: false, asr: false, reason: 'no-subtitle-channel; asr-not-configured' })
  const cloudNoVoice = createTranscript({ ctx: { get: () => ({ active: () => true, cloud: async () => 'x', configured: () => true }) } })
  assert.deepEqual(await cloudNoVoice.available(biliRef), { subtitles: false, asr: false, reason: 'no-subtitle-channel; asr-not-configured' }, '没有 voice 配置时不把 cloud 当可用')
  // 云端已配置（configured(voice)=true）且没有 recognize：可尝试 cloud 路径
  const cloudOnly = createTranscript({ ctx: { get: () => ({ cloud: async () => 'x', configured: (v) => Boolean(v) }), root: { config: { voice: { asrProvider: 'x' } } } } })
  assert.deepEqual(await cloudOnly.available(biliRef), { subtitles: false, asr: true, reason: 'no-subtitle-channel' })

  await assert.rejects(() => t.available({ site: 'xhs', url: 'https://x.com/1' }), (e) => e instanceof FishError && e.code === 'INVALID_INPUT')
  await assert.rejects(() => t.available({ site: 'bili' }), (e) => e instanceof FishError && e.code === 'INVALID_INPUT')
})

test('B 站平台字幕优先：人工/自动/字符串/body 形状都归一化，且不调用 ASR', async () => {
  let calls = []
  let asrCalls = 0
  const biliRead = {
    async subtitles(ref) {
      calls.push(ref)
      return fixture('subtitle-bili-manual.json')
    },
  }
  const t = createTranscript({
    biliRead,
    asr: asrOf(() => { asrCalls++; return '不应该被用到' }),
  })
  const got = await t.subtitles(biliRef)
  assert.equal(got.source, 'platform')
  assert.equal(got.text, '今天我们来看看这道题。先读题，再画图。')
  assert.equal(got.language, 'zh-CN')
  assert.equal(got.automatic, false)
  assert.deepEqual(got.segments, [
    { from: 0.5, to: 3.2, text: '今天我们来看看这道题。' },
    { from: 3.2, to: 7.0, text: '先读题，再画图。' },
  ])
  assert.equal(calls.length, 1)
  assert.equal(calls[0].bvid, 'BV1xx411c7mD')
  assert.equal(calls[0].site, 'bili')
  assert.equal(asrCalls, 0, '平台字幕成功不调用 ASR')

  const auto = await createTranscript({ biliRead: { async subtitles() { return fixture('subtitle-bili-auto.json') } } }).subtitles(biliRef)
  assert.equal(auto.source, 'platform')
  assert.equal(auto.automatic, true, 'ai_type=1 / ai-zh 识别为自动字幕')

  const asString = await createTranscript({ biliRead: { async subtitles() { return '  纯字符串字幕  ' } } }).subtitles(biliRef)
  assert.deepEqual({ source: asString.source, text: asString.text, segments: asString.segments, automatic: asString.automatic }, { source: 'platform', text: '纯字符串字幕', segments: [], automatic: false })

  const bodyShape = await createTranscript({
    biliRead: { async subtitles() { return { body: [{ from: 1, to: 2, content: '甲' }, { from: 2, to: 3, content: '乙' }], lan: 'zh-CN' } } },
  }).subtitles(biliRef)
  assert.equal(bodyShape.source, 'platform')
  assert.equal(bodyShape.text, '甲\n乙')
  assert.equal(bodyShape.segments[0].text, '甲')
  assert.equal(bodyShape.language, 'zh-CN')
})

test('平台字幕为空/失败后按可用性走音频转写；不可用如实返回 source:none + 原因', async () => {
  const biliEmpty = { async subtitles() { return fixture('subtitle-bili-empty.json') } }
  let seen = null
  const asrOk = asrOf((bytes, localOnly) => { seen = { bytes, localOnly }; return { text: ' 这是语音转写文本 ' } })
  const t = createTranscript({ biliRead: biliEmpty, asr: asrOk, ctx: { get: () => null } })
  const r = await t.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(r.source, 'asr')
  assert.equal(r.text, '这是语音转写文本')
  assert.deepEqual(r.segments, [])
  assert.equal(seen.bytes.equals(audioBytes), true, 'ASR 收到 ref.audio 的字节')
  assert.equal(seen.localOnly, false)

  // 无 ASR 配置
  const noAsr = createTranscript({ biliRead: { async subtitles() { return null } } })
  const n1 = await noAsr.subtitles(biliRef)
  assert.deepEqual(n1, { text: '', segments: [], source: 'none', reason: 'platform:no-subtitles; asr:asr-not-configured' })

  // active()=false 不再当成不可用：照常尝试 recognize；返回空文本按失败降级
  let inactiveCalls = 0
  const off = createTranscript({ biliRead: biliEmpty, asr: asrOf(() => { inactiveCalls++; return '   ' }, { active: () => false }) })
  assert.deepEqual(await off.subtitles({ ...biliRef, audio: audioBytes }), { text: '', segments: [], source: 'none', reason: 'platform:no-subtitles; asr:asr-empty' })
  assert.equal(inactiveCalls, 1, 'active=false 也真的尝试了 recognize（由空文本得出失败结论）')

  // 平台抛错且 ASR 服务没有可调用的函数 → asr-not-configured
  const noFn = createTranscript({ biliRead: biliEmpty, asr: { active: () => true } })
  assert.equal((await noFn.subtitles({ ...biliRef, audio: audioBytes })).reason, 'platform:no-subtitles; asr:asr-not-configured')

  // ASR 返回空文本
  const empty = createTranscript({ biliRead: biliEmpty, asr: asrOf(() => ({ text: '   ' })), })
  const e1 = await empty.subtitles({ ...biliRef, audio: audioBytes })
  assert.deepEqual(e1, { text: '', segments: [], source: 'none', reason: 'platform:no-subtitles; asr:asr-empty' })

  // ASR 抛错
  const bad = createTranscript({ biliRead: biliEmpty, asr: asrOf(() => { const e = new Error('模型挂了'); e.kind = 'verify'; throw e }) })
  const b1 = await bad.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(b1.source, 'none')
  assert.equal(b1.reason, 'platform:no-subtitles; asr:asr-error-verify')

  // 平台抛错归一化（验证码等），不泄漏原文消息
  const blocked = createTranscript({ biliRead: { async subtitles() { const e = new Error('出现滑块，请到网页处理'); e.kind = 'captcha'; throw e } } })
  const p1 = await blocked.subtitles(biliRef)
  assert.equal(p1.source, 'none')
  assert.ok(p1.reason.startsWith('platform:error:captcha; asr:'), p1.reason)
  assert.ok(!p1.reason.includes('滑块'), '不透传平台异常原文')

  // 适配器返回 available:false + reason
  const unavail = createTranscript({ biliRead: { async subtitles() { return { available: false, reason: 'login' } } } })
  const u1 = await unavail.subtitles(biliRef)
  assert.equal(u1.reason, 'platform:login; asr:asr-not-configured')

  // W5 匿名：{reason:'login-required'} 不是「视频没有字幕」；保留原因，不当成 no-subtitles
  let recogCalls = 0
  const anon = createTranscript({ biliRead: { async subtitles() { return { reason: 'login-required' } } }, asr: asrOf(() => { recogCalls++; return '' }) })
  assert.deepEqual(await anon.subtitles(biliRef, { asr: false }), { text: '', segments: [], source: 'none', reason: 'platform:login-required; asr:skipped' })
  assert.equal(recogCalls, 0, 'asr:false（fast 档）不转写')
  const anonAudio = await anon.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(anonAudio.source, 'none')
  assert.equal(anonAudio.reason, 'platform:login-required; asr:asr-empty', '登录态缺失如实保留 login-required')
  assert.equal(recogCalls, 1)
  // 只有 login-required 没有 ASR 时导出：报错说明需要登录 B 站才能拿字幕
  const anonOnly = createTranscript({ biliRead: { async subtitles() { return { reason: 'login-required' } } } })
  await assert.rejects(() => anonOnly.exportSubtitles(biliRef, 'md'), (e) => e instanceof FishError && e.code === 'NOT_FOUND' && e.message === '需要登录 B 站才能拿字幕' && e.details.reason.includes('login-required'))

  // L4 文案按站点：抖音登录/拦截时不说 B 站；B 站原本文案保持不变
  const dyLogin = createTranscript({ douyinRead: { async subtitle() { return { reason: 'login-required' } } } })
  await assert.rejects(() => dyLogin.exportSubtitles(dyRef, 'md'), (e) => e.code === 'NOT_FOUND' && e.message === '需要登录抖音才能拿字幕')
  const dyBlocked = createTranscript({ douyinRead: { async subtitle() { return { reason: 'captcha' } } } })
  await assert.rejects(() => dyBlocked.exportSubtitles(dyRef, 'md'), (e) => e.code === 'NOT_FOUND' && e.message === '抖音那边暂时拦了，拿不到字幕')
  const biliBlocked = createTranscript({ biliRead: { async subtitles() { return { reason: 'verify' } } } })
  await assert.rejects(() => biliBlocked.exportSubtitles(biliRef, 'md'), (e) => e.code === 'NOT_FOUND' && e.message === 'B 站那边暂时拦了，拿不到字幕')
})

test('音频来源：适配器 audio(ref) 的 buffer / url+headers；ref.audioUrl 走 ctx.media.download；抖音 container=video 直链', async () => {
  const calls = []
  const asr = asrOf((bytes) => { calls.push(bytes); return '好' })

  // biliRead.audio 返回 buffer
  const t1 = createTranscript({
    biliRead: { async subtitles() { return null }, async audio(ref) { calls.push(['audio-called', ref.bvid]); return { buffer: audioBytes, reason: '' } } },
    asr,
  })
  assert.equal((await t1.subtitles(biliRef)).source, 'asr')
  assert.equal(calls[0][0], 'audio-called')
  assert.equal(calls[1].equals(audioBytes), true)

  // 适配器返回 url+headers → 用注入 fetch 带 headers 下载
  const fetchCalls = []
  const t2 = createTranscript({
    douyinRead: { async subtitle() { return null }, async audio() { return { url: 'https://cdn.example/a.mp4', headers: { Referer: 'https://www.douyin.com/' }, container: 'video' } } },
    fetch: async (url, opts) => {
      fetchCalls.push({ url, opts })
      return { ok: true, arrayBuffer: async () => Uint8Array.from(audioBytes) }
    },
    asr,
  })
  const r2 = await t2.subtitles(dyRef)
  assert.equal(r2.source, 'asr')
  assert.equal(fetchCalls[0].url, 'https://cdn.example/a.mp4')
  assert.equal(fetchCalls[0].opts.headers.Referer, 'https://www.douyin.com/')

  // 抖音适配器 audio 拿不到 → supported:false
  const t3 = createTranscript({
    douyinRead: { async subtitle() { return null }, async audio() { return { reason: 'douyin-audio-unavailable', supported: false } } },
    asr,
  })
  const r3 = await t3.subtitles(dyRef)
  assert.deepEqual(r3, { text: '', segments: [], source: 'none', reason: 'platform:no-subtitles; asr:douyin-audio-unavailable' })

  // 抖音适配器 audio 抛验证错误
  const t4 = createTranscript({
    douyinRead: { async subtitle() { return null }, async audio() { const e = new Error('x'); e.kind = 'verify'; throw e } },
    asr,
  })
  assert.equal((await t4.subtitles(dyRef)).reason, 'platform:no-subtitles; asr:audio-verify')

  // 没有 audio 通道且 ref 里没有音频 → audio-unavailable
  const t5 = createTranscript({ biliRead: { async subtitles() { return null } }, asr })
  assert.equal((await t5.subtitles(biliRef)).reason, 'platform:no-subtitles; asr:audio-unavailable')

  // ref.audioUrl → ctx.media.download（宿主通道）
  const dl = []
  const t6 = createTranscript({
    ctx: { get: () => null, media: { download: async (url, max) => { dl.push({ url, max }); return audioBytes } } },
    biliRead: { async subtitles() { return null }, async audio() { return { url: 'https://upos.example/audio.m4s' } } },
    asr,
  })
  assert.equal((await t6.subtitles(biliRef)).source, 'asr')
  assert.equal(dl[0].url, 'https://upos.example/audio.m4s')
  assert.equal(dl[0].max > 0, true)

  // 下载 HTTP 失败 → 原因归一化
  const t7 = createTranscript({
    biliRead: { async subtitles() { return null }, async audio() { return { url: 'https://cdn.example/x.mp4' } } },
    fetch: async () => ({ ok: false, status: 403 }),
    asr,
  })
  assert.equal((await t7.subtitles(biliRef)).reason, 'platform:no-subtitles; asr:audio-download-http-403')
})

test('transcribe(ref)：直接音频转写（不查平台字幕）；可用性缺失返回原因', async () => {
  let subCalls = 0
  let gotBytes = null
  const t = createTranscript({
    biliRead: { async subtitles() { subCalls++; return '平台字幕' } },
    asr: asrOf((bytes) => { gotBytes = bytes; return '转写好了' }),
  })
  const r = await t.transcribe({ ...biliRef, audioBuffer: audioBytes })
  assert.equal(r.source, 'asr')
  assert.equal(r.text, '转写好了')
  assert.equal(subCalls, 0, 'transcribe 不查平台字幕')
  assert.equal(gotBytes.equals(audioBytes), true)

  const t2 = createTranscript({})
  assert.deepEqual(await t2.transcribe(biliRef), { text: '', segments: [], source: 'none', reason: 'asr-not-configured' })

  // 注入式的 recognize 函数也可用（非宿主服务）
  const t3 = createTranscript({ recognize: async (bytes) => '注入函数转写' })
  const r3 = await t3.transcribe({ ...biliRef, audio: audioBytes })
  assert.equal(r3.source, 'asr')
  assert.equal(r3.text, '注入函数转写')
})

test('exportSubtitles：md/txt 含来源、字幕类型、限制说明与正文；自动字幕与语音转写分别标明', async () => {
  const manual = createTranscript({ biliRead: { async subtitles() { return fixture('subtitle-bili-manual.json') } } })
  const md = await manual.exportSubtitles({ ...biliRef, title: '十分钟看懂冒泡排序' }, 'md')
  assert.equal(md.filename, 'subtitles-bili-BV1xx411c7mD.md')
  assert.ok(md.text.startsWith('# 视频字幕'))
  assert.ok(md.text.includes('来源：哔哩哔哩（B 站）'))
  assert.ok(md.text.includes('链接：https://www.bilibili.com/video/BV1xx411c7mD'))
  assert.ok(md.text.includes('标题：十分钟看懂冒泡排序'))
  assert.ok(md.text.includes('语言：zh-CN'))
  assert.ok(md.text.includes('字幕类型：平台字幕（人工或平台提供）'))
  assert.ok(md.text.includes('限制说明：'))
  assert.ok(md.text.includes('[00:00] 今天我们来看看这道题。'))
  assert.ok(md.text.includes('[00:03] 先读题，再画图。'))
  assert.ok(!md.text.includes('自动字幕'), '人工字幕不写成自动字幕')

  const txt = await manual.exportSubtitles(biliRef, 'txt')
  assert.equal(txt.filename, 'subtitles-bili-BV1xx411c7mD.txt')
  assert.ok(txt.text.startsWith('视频字幕\n'))
  assert.ok(txt.text.includes('正文：'))
  assert.ok(txt.text.includes('今天我们来看看这道题。'))
  assert.ok(!txt.text.includes('\n# '))

  const auto = createTranscript({ biliRead: { async subtitles() { return fixture('subtitle-bili-auto.json') } } })
  const am = await auto.exportSubtitles(biliRef, 'md')
  assert.ok(am.text.includes('字幕类型：自动字幕（未经人工校对）'))
  assert.ok(am.text.includes('自动字幕，未经人工校对'))

  const asr = createTranscript({
    biliRead: { async subtitles() { return null } },
    douyinRead: { async subtitle() { return null } },
    asr: asrOf(() => '语音说了一句：今天吃煎饼。'),
  })
  const sm = await asr.exportSubtitles({ ...dyRef, audio: audioBytes }, 'md')
  assert.equal(sm.filename, 'subtitles-douyin-7123456789012345678.md')
  assert.ok(sm.text.includes('来源：抖音'))
  assert.ok(sm.text.includes('字幕类型：语音转写'))
  assert.ok(sm.text.includes('获取方式：音频转写（宿主 ASR）'))
  assert.ok(sm.text.includes('语音说了一句：今天吃煎饼。'))
  assert.ok(sm.text.includes('限制说明：字幕由音频经语音识别转写'))
})

test('exportSubtitles：空字幕/非法格式/非法引用都拒绝（FishError），不产出空文件', async () => {
  const empty = createTranscript({ biliRead: { async subtitles() { return fixture('subtitle-bili-empty.json') } } })
  await assert.rejects(() => empty.exportSubtitles(biliRef), (e) => e instanceof FishError && e.code === 'NOT_FOUND' && e.message === '这个视频没有字幕')
  const blanks = createTranscript({ biliRead: { async subtitles() { return { text: '   \n  ', segments: [] } } } })
  await assert.rejects(() => blanks.exportSubtitles(biliRef, 'txt'), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(() => empty.exportSubtitles(biliRef, 'pdf'), (e) => e instanceof FishError && e.code === 'INVALID_INPUT')
  await assert.rejects(() => empty.exportSubtitles({ site: 'xhs', url: 'https://x.com/1' }), (e) => e.code === 'INVALID_INPUT')
})

test('exportSubtitles：脱敏（cookie/token/密码类字段与 POSIX 绝对路径/链接内密钥）且正常 URL 保留', async () => {
  const dirty = [
    '看这里 SESSDATA=abc123 和 DedeUserID__ckMd5=zzz999。',
    'cookie: xyz; Authorization: Bearer tok123',
    '密码 passwd=mysecret，token: tok999',
    'JWT ' + 'eyJhbGciOiJIUzI1NiJ9' + '.' + 'eyJzdWIiOiIxMjM0NTY3ODkwIn0' + '.' + 'signaturePart12345',
    '本地 C:\\Users\\Alise\\secret\\note.txt 和 \\\\wsl$\\Debian\\root\\token\\x',
    '路径 /home/alise/secret/.config 与 /tmp/token/a.txt',
    '联系 13800138000 或 alice@example.com，QQ 10001，文件 C:\\Users\\Alice\\secret\\x.json。',
    '视频 https://www.bilibili.com/video/BV1xx411c7mD?token=zzz999 保留域名',
  ].join('\n')
  const t = createTranscript({ biliRead: { async subtitles() { return { text: dirty, language: 'zh-CN' } } } })
  const out = await t.exportSubtitles({ ...biliRef, title: '标题 C:\\Users\\Alise\\secret\\x' }, 'txt')
  for (const secret of ['abc123', 'zzz999', 'tok123', 'mysecret', 'tok999', 'eyJhbGci', 'Users\\Alise', 'wsl$', '/home/alise', '/tmp/a.txt', '13800138000', 'alice@example.com', 'QQ 10001', 'Alice', 'x.json']) {
    assert.ok(!out.text.includes(secret), '导出不应含：' + secret)
  }
  assert.ok(out.text.includes('https://www.bilibili.com/video/BV1xx411c7mD'), '正常视频链接保留')
  assert.ok(out.text.includes('***'))
  assert.ok(!out.text.includes('[已脱敏]') && !out.text.includes('[路径已省略]'), '掩码统一为 ***')
  assert.ok(!out.text.includes('Alise'), '标题里的本地路径也被脱敏')
  assert.ok(out.text.includes('QQ ***'), 'QQ 号只掩数字保留前缀')

  // 导出不出现调用方的临时目录/绝对路径
  const pure = createTranscript({ biliRead: { async subtitles() { return '干干净净的字幕' } } })
  const p = await pure.exportSubtitles(biliRef, 'md')
  assert.ok(!/[A-Z]:\\/.test(p.text.split('\n').filter((l) => !l.includes('链接：')).join('\n')), '正文/头部不含盘符绝对路径')
  assert.ok(!p.text.includes(media), '不泄漏夹具目录')

  // sanitizeSubtitleText 单独验证：控制字符剔除
  const s = sanitizeSubtitleText('甲\u0000乙\u0007丙\n丁')
  assert.equal(s, '甲乙丙\n丁')
  assert.equal(sanitizeSubtitleText('普通网页 https://www.bilibili.com/video/BV1xx411c7mD 不变'), '普通网页 https://www.bilibili.com/video/BV1xx411c7mD 不变')
})

/* ------------------------------------------------------------------ *
 * ASR 对齐 video.md §2/§6.1：不归档的 cloud 路径 + ffmpeg 50s 分片 + 并发/预算/降级
 * ------------------------------------------------------------------ */

/** 假 ffmpeg：-i <file> -t 0 -f null - 返回 Duration；-ss/-t ... -f wav pipe:1 返回带标签的 WAV 字节。 */
function fakeFfmpeg({ duration, log = [], state = { active: 0, maxActive: 0 }, chunkDelayMs = 5, failChunks = false } = {}) {
  return {
    async run(args, opts) {
      log.push({ args: [...args], timeoutMs: opts && opts.timeoutMs })
      if (args.includes('null')) {
        const d = Math.max(0, Number(duration) || 0)
        const hh = String(Math.floor(d / 3600)).padStart(2, '0')
        const mm = String(Math.floor((d % 3600) / 60)).padStart(2, '0')
        const ss = (d % 60).toFixed(2).padStart(5, '0')
        return { stdout: Buffer.alloc(0), stderr: Buffer.from(`Input #0, mov,mp4,m4a\n  Duration: ${hh}:${mm}:${ss}, start: 0.000000, bitrate: 800 kb/s\n`) }
      }
      const ss = Number(args[args.indexOf('-ss') + 1])
      const t = Number(args[args.indexOf('-t') + 1])
      state.active++
      state.maxActive = Math.max(state.maxActive, state.active)
      await new Promise((r) => setTimeout(r, chunkDelayMs))
      state.active--
      if (failChunks) return { stdout: Buffer.alloc(0), stderr: Buffer.from('failed') }
      const header = Buffer.alloc(44)
      header.write('RIFF', 0, 'ascii')
      header.write('WAVE', 8, 'ascii')
      header.write('fmt ', 12, 'ascii')
      return { stdout: Buffer.concat([header, Buffer.from(`wav|${ss}|${t}|`)]), stderr: Buffer.alloc(0) }
    },
  }
}

function cloudService({ configured = () => true, onCloud, onRecognize } = {}) {
  const calls = { cloud: [], recognize: 0 }
  return {
    calls,
    svc: {
      active: () => false,
      configured: (voice) => (typeof configured === 'function' ? configured(voice) : configured),
      async cloud(wav, voice) {
        calls.cloud.push({ wav: Buffer.from(wav), voice })
        return onCloud ? onCloud(wav, voice) : '云转写'
      },
      async recognize(input, localOnly) {
        calls.recognize++
        return onRecognize ? onRecognize(input, localOnly) : { text: '兜底整段' }
      },
    },
  }
}

const chunkStartOf = (wav) => Number(/wav\|(\d+)\|/.exec(wav.subarray(44).toString('utf8'))[1])

test('ASR 首选不归档路径：ffmpeg 切 50s WAV 分片交 asr.cloud（不调 recognize；active=false 无关）；按分片顺序拼接', async () => {
  const log = []
  const conv = { active: 0, maxActive: 0 }
  const ff = fakeFfmpeg({ duration: 130, log, state: conv, chunkDelayMs: 8 })
  const { svc, calls } = cloudService({
    configured: (voice) => voice && voice.asrProvider === 'siliconflow',
    onCloud: () => null,
  })
  svc.cloud = async (wav, voice) => {
    calls.cloud.push({ wav: Buffer.from(wav), voice })
    return { text: ` 转写@${chunkStartOf(wav)}秒 ` }
  }
  svc.recognize = async () => { calls.recognize++; return { text: '不应走归档路径' } }
  const voice = { asrProvider: 'siliconflow', asrKey: 'fake-key-for-test' }
  const ctx = { get: (id) => (id === 'asr' ? svc : null), root: { config: { voice } }, ffmpeg: ff }
  const t = createTranscript({ ctx, config: { asrConcurrency: 2, asrChunkSeconds: 50 } })
  // 不给 ref.duration：从 ffmpeg probe 的 Duration 得到 130s
  const r = await t.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(r.source, 'asr')
  assert.equal(r.partial, false)
  assert.deepEqual(r.chunks, { total: 3, ok: 3, failed: 0 })
  assert.equal(r.transcribedSeconds, 130)
  assert.equal(r.limitSeconds, 130)
  assert.equal(r.text, '转写@0秒\n转写@50秒\n转写@100秒', '按分片时间顺序拼接')
  assert.equal(calls.recognize, 0, '首选路径不调用会归档音频的 recognize')
  assert.equal(calls.cloud.length, 3)
  assert.deepEqual(calls.cloud.map((c) => chunkStartOf(c.wav)).sort((a, b) => a - b), [0, 50, 100])
  assert.ok(calls.cloud.every((c) => c.wav.length > 44 && c.voice.asrProvider === 'siliconflow'))
  const probes = log.filter((l) => l.args.includes('null'))
  assert.equal(probes.length, 1, '先探测时长')
  const chunkArgs = log.filter((l) => !l.args.includes('null'))
  assert.equal(chunkArgs.length, 3)
  for (const { args } of chunkArgs) {
    assert.ok(args.includes('-ss') && args.includes('-t'))
    assert.equal(args[args.indexOf('-ac') + 1], '1')
    assert.equal(args[args.indexOf('-ar') + 1], '16000')
    assert.equal(args[args.indexOf('-f') + 1], 'wav')
    assert.equal(args.at(-1), 'pipe:1')
    assert.ok(!args.some((a) => /\.wav$/i.test(a)), '分片不落盘文件名，走管道')
  }
  assert.ok(conv.maxActive <= 2, '并发不超过 2：' + conv.maxActive)
  // 已配置云端(configured(voice)=true)时 available 报 asr:true（不看 active）
  assert.deepEqual(await t.available(biliRef), { subtitles: false, asr: true, reason: 'no-subtitle-channel' })
})

test('ASR 分档预算可配：normal 前 5 分钟/串行；deep 30 分钟/并发≤2；asrChunkSeconds/chunk 长度生效', async () => {
  const run = async ({ duration, opts, config = {} }) => {
    const conv = { active: 0, maxActive: 0 }
    const log = []
    const ff = fakeFfmpeg({ duration, log, state: conv, chunkDelayMs: 4 })
    const { svc, calls } = cloudService({ onCloud: (wav) => `转写@${chunkStartOf(wav)}` })
    const t = createTranscript({ ctx: { get: () => svc, root: { config: { voice: { v: 1 } } }, ffmpeg: ff }, config })
    const r = await t.transcribe({ ...biliRef, audio: audioBytes }, opts)
    return { r, calls, log, conv }
  }
  // normal：750s 视频只读前 300s，50s 一片共 6 片，串行
  const n = await run({ duration: 750, opts: { maxSeconds: 300, concurrency: 1 } })
  assert.equal(n.r.source, 'asr')
  assert.equal(n.r.partial, false)
  assert.deepEqual(n.r.chunks, { total: 6, ok: 6, failed: 0 })
  assert.equal(n.r.limitSeconds, 300)
  assert.equal(n.r.transcribedSeconds, 300)
  assert.deepEqual(n.calls.cloud.map((c) => chunkStartOf(c.wav)), [0, 50, 100, 150, 200, 250])
  assert.equal(n.log.filter((l) => !l.args.includes('null')).length, 6)
  assert.equal(n.conv.maxActive, 1, 'normal 串行')

  // deep：2400s 视频最多读前 1800s，36 片，并发 2
  const d = await run({ duration: 2400, opts: { maxSeconds: 1800, concurrency: 2 } })
  assert.equal(d.r.source, 'asr')
  assert.deepEqual(d.r.chunks, { total: 36, ok: 36, failed: 0 })
  assert.equal(d.r.limitSeconds, 1800)
  assert.equal(d.r.transcribedSeconds, 1800)
  assert.equal(d.calls.cloud.length, 36)
  assert.equal(chunkStartOf(d.calls.cloud.at(-1).wav) + 50 <= 1800, true)
  assert.ok(d.conv.maxActive <= 2 && d.conv.maxActive >= 2, '并发≤2 且实际并发：' + d.conv.maxActive)

  // 全部可配：asrChunkSeconds=25、maxSeconds=60、视频 100s → 3 片（25/25/10）
  const c = await run({ duration: 100, opts: { maxSeconds: 60, concurrency: 1 }, config: { asrChunkSeconds: 25 } })
  assert.deepEqual(c.r.chunks, { total: 3, ok: 3, failed: 0 })
  assert.equal(c.r.limitSeconds, 60)
  assert.equal(c.r.transcribedSeconds, 60)
  const durs = c.calls.cloud.map((x) => /wav\|\d+\|(\d+)\|/.exec(x.wav.subarray(44).toString())[1]).sort((a, b) => a - b)
  assert.deepEqual(durs, ['10', '25', '25'])

  // 短视频：不足一片就只读实际时长
  const s = await run({ duration: 12, opts: { maxSeconds: 300, concurrency: 1 } })
  assert.deepEqual(s.r.chunks, { total: 1, ok: 1, failed: 0 })
  assert.equal(s.r.limitSeconds, 12)
})

test('ASR 分片部分失败：保留已读到的文本 + partial/note/failedChunks；全失败→source none；不编造/不重复兜底', async () => {
  const ff = fakeFfmpeg({ duration: 130, chunkDelayMs: 2 })
  const { svc, calls } = cloudService({
    onCloud: (wav) => {
      const ss = chunkStartOf(wav)
      if (ss === 0) return '第一片内容'
      if (ss === 50) { const e = new Error('限流'); e.kind = 'rate_limit'; throw e }
      return '   ' // 第 3 片空文本 = 失败
    },
  })
  const t = createTranscript({ ctx: { get: () => svc, root: { config: { voice: { v: 1 } } }, ffmpeg: ff }, config: { asrChunkSeconds: 50 } })
  const r = await t.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(r.source, 'asr')
  assert.equal(r.text, '第一片内容', '只含真实读到的第一片，不补全其余')
  assert.equal(r.partial, true)
  assert.deepEqual(r.failedChunks, [2, 3])
  assert.deepEqual(r.chunks, { total: 3, ok: 1, failed: 2 })
  assert.equal(r.transcribedSeconds, 50)
  assert.ok(r.note.includes('只转写了约 50 秒') && r.note.includes('2 片失败') && r.note.includes('其余部分没读到'), r.note)
  assert.equal(calls.recognize, 0, '分片路径已拿到内容时不再走整段兜底')
  const ex = await t.exportSubtitles({ ...biliRef, audio: audioBytes }, 'txt')
  assert.ok(ex.text.includes('第一片内容'))
  assert.ok(ex.text.includes('只转写了约 30') === false)
  assert.ok(ex.text.includes('只转写了约 50 秒'), '导出附上部分转写说明')

  // 全部失败（云抛错）→ source none + 原因；不调 recognize
  const ff2 = fakeFfmpeg({ duration: 130, chunkDelayMs: 1 })
  const b = cloudService({ onCloud: () => { const e = new Error('坏'); e.kind = 'rate_limit'; throw e } })
  const tb = createTranscript({ ctx: { get: () => b.svc, root: { config: { voice: { v: 1 } } }, ffmpeg: ff2 } })
  const rb = await tb.subtitles({ ...biliRef, audio: audioBytes })
  assert.deepEqual(rb, { text: '', segments: [], source: 'none', reason: 'platform:no-adapter; asr:asr-error-rate_limit', failedChunks: [1, 2, 3] })
  assert.equal(b.calls.recognize, 0)

  // 全部为空文本 → asr-empty
  const e2 = cloudService({ onCloud: () => ({ text: '  ' }) })
  const te = createTranscript({ ctx: { get: () => e2.svc, root: { config: { voice: { v: 1 } } }, ffmpeg: fakeFfmpeg({ duration: 60, chunkDelayMs: 1 }) } })
  const re = await te.transcribe({ ...biliRef, audio: audioBytes })
  assert.equal(re.source, 'none')
  assert.equal(re.reason, 'asr-empty')
})

test('ASR 兜底 recognize（会归档、整段不切片）：无 ffmpeg / 云端未配置 / ffmpeg 切不出片时；预算 0 不转写', async () => {
  // 1) 没有 ffmpeg：即使云端配好，也只能走 recognize 整段
  const a = cloudService({ onRecognize: async (input, localOnly) => {
    const bytesRead = await input.read()
    assert.equal(bytesRead.equals(audioBytes), true)
    assert.equal(localOnly, false)
    return { text: ' 整段兜底识别 ' }
  } })
  const t1 = createTranscript({ ctx: { get: () => a.svc, root: { config: { voice: { v: 1 } } } } })
  const r1 = await t1.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(r1.source, 'asr')
  assert.equal(r1.text, '整段兜底识别')
  assert.equal(a.calls.cloud.length, 0)
  assert.equal(a.calls.recognize, 1)

  // 2) 云端未配置 configured(voice)===false：不切云片，直接 recognize
  const b = cloudService({ configured: () => false })
  const log = []
  const t2 = createTranscript({ ctx: { get: () => b.svc, root: { config: { voice: { v: 1 } } }, ffmpeg: fakeFfmpeg({ duration: 30, log }) } })
  const r2 = await t2.subtitles({ ...biliRef, audio: audioBytes })
  assert.equal(r2.source, 'asr')
  assert.equal(b.calls.cloud.length, 0)
  assert.equal(b.calls.recognize, 1)
  assert.equal(log.length, 0, '未配云端不浪费 ffmpeg 调用')

  // 3) ffmpeg 切不出任何片 → 回退 recognize
  const c = cloudService({ onRecognize: () => '切不出片时的整段兜底' })
  const t3 = createTranscript({ ctx: { get: () => c.svc, root: { config: { voice: { v: 1 } } }, ffmpeg: fakeFfmpeg({ duration: 30, failChunks: true }) } })
  const r3 = await t3.transcribe({ ...biliRef, audio: audioBytes })
  assert.equal(r3.source, 'asr')
  assert.equal(r3.text, '切不出片时的整段兜底')
  assert.equal(c.calls.cloud.length, 0)
  assert.equal(c.calls.recognize, 1)

  // 4) 预算为 0（fast 档/显式）→ 不调 ffmpeg/cloud/recognize
  const d = cloudService({})
  const log4 = []
  const t4 = createTranscript({ ctx: { get: () => d.svc, root: { config: { voice: { v: 1 } } }, ffmpeg: fakeFfmpeg({ duration: 30, log: log4 }) } })
  const r4 = await t4.subtitles({ ...biliRef, audio: audioBytes }, { maxSeconds: 0 })
  assert.equal(r4.source, 'none')
  assert.equal(r4.reason, 'platform:no-adapter; asr:asr-budget-zero')
  assert.equal(d.calls.cloud.length + d.calls.recognize + log4.length, 0)
  // fast 档 opts.asr:false 完全不碰 ASR
  const r5 = await t4.subtitles({ ...biliRef, audio: audioBytes }, { asr: false })
  assert.equal(r5.source, 'none')
  assert.equal(r5.reason, 'platform:no-adapter; asr:skipped')
  assert.equal(d.calls.cloud.length + d.calls.recognize + log4.length, 0)
})
