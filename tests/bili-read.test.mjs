/**
 * W5 · B 站只读适配离线测试（不联网；全部走 tests/fixtures/bili 的假 fetch / 假 ffmpeg / 假 SDK provider）。
 * 覆盖 workplan W5 离线验收 1–9 以及 lead 追加的 W7 协作接口（subtitles/captureFrames/audio）与通知只读。
 * 位置：tests/bili-read.test.mjs；运行：node --test tests/bili-read.test.mjs
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createBiliRead } from '../lib/adapters/bili-read.mjs'
import { FishError, PlatformError } from '../lib/core/errors.mjs'
import { wbiKeyFromNavi, wbiSign } from '../lib/adapters/bili/http.mjs'
import { BILI_READ_KINDS, isPublic, mediaUrl, parseCount, parseDuration, publicOfCandidate } from '../lib/adapters/bili/parse.mjs'
import { fakeBili } from './helpers/fakes.mjs'
import {
  callsTo,
  createFakeBiliFetch,
  fixture,
  jpegBytes,
  mp4Bytes,
} from './fixtures/bili/fake-api.mjs'

// ---------- 测试辅助 ----------

function reader(overrides = {}, deps = {}) {
  const fake = createFakeBiliFetch(overrides)
  const biliRead = createBiliRead({ fetch: fake.fetch, clock: fake.clock, ...deps })
  return { fake, biliRead }
}

function recordingRequest(handler) {
  const calls = []
  const fn = async (path, params, opts) => {
    calls.push({ path, params: { ...params }, opts: { ...opts } })
    return handler(path, params, opts)
  }
  return { fn, calls }
}

function fakeFfmpeg({ failOn = '', stdout = null, calls = [] } = {}) {
  return {
    calls,
    async run(args, opts) {
      calls.push({ args: [...args], opts: opts ? { ...opts } : opts })
      if (failOn && args.join(' ').includes(failOn)) throw new Error('ffmpeg failed')
      return { stdout: stdout === null ? jpegBytes('frame') : stdout, stderr: '' }
    },
  }
}

function expectChineseShort(message) {
  assert.equal(typeof message, 'string')
  assert.ok(message.length > 0 && message.length <= 60, `应为中文短文案，实际：${message}`)
  assert.ok(/[\u4e00-\u9fff]/.test(message), `应含中文：${message}`)
  assert.ok(!/cookie|sesdata|https?:\/\/|api\.bilibili|平台 API|secret|离线假/i.test(message), `不应泄露原始信息：${message}`)
}

async function expectFish(promise, code = 'INVALID_INPUT') {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof FishError, `应抛 FishError，实际 ${error?.name}: ${error?.message}`)
    assert.equal(error instanceof PlatformError, false, 'INVALID_INPUT 不应是 PlatformError')
    assert.equal(error.code, code)
    expectChineseShort(error.message)
    const details = JSON.stringify(error.details ?? {})
    assert.ok(!/cookie|sesdata|https?:\/\/|secret|token/i.test(details), `details 不应含敏感信息：${details}`)
    return true
  })
}

async function expectPlatform(promise, kind) {
  await assert.rejects(promise, (error) => {
    assert.ok(error instanceof PlatformError, `应抛 PlatformError，实际 ${error?.name}: ${error?.message}`)
    assert.equal(error.kind, kind)
    expectChineseShort(error.message)
    const details = JSON.stringify(error.details ?? {})
    assert.ok(!/cookie|sesdata|https?:\/\/|secret|token|keyword/i.test(details), `details 不应含敏感信息：${details}`)
    return true
  })
}

function assertCandidateShape(c) {
  for (const key of ['site', 'kind', 'bvid', 'aid', 'title', 'author', 'cover', 'duration', 'views', 'published', 'url', 'public']) {
    assert.ok(Object.prototype.hasOwnProperty.call(c, key), `候选缺字段 ${key}`)
  }
  assert.equal(c.site, 'bili')
  assert.equal(c.kind, 'video')
  assert.equal(typeof c.title, 'string')
  assert.equal(typeof c.duration, 'number')
  assert.equal(typeof c.views, 'number')
  assert.equal(typeof c.published, 'number')
  assert.ok(c.public === null || typeof c.public === 'boolean', `public 应为 boolean 或 null（未知），实际 ${String(c.public)}`)
  assert.ok(/^https:\/\/www\.bilibili\.com\/video\//.test(c.url))
}

// ---------- 1. resolveInput ----------

test('resolveInput：BV / 大小写 / 尾部参数 / 分 P / av / 分享文案 的规范输出', async () => {
  const fake = createFakeBiliFetch()
  const br = createBiliRead({ fetch: fake.fetch, clock: fake.clock })
  const cases = [
    ['BV1xx411c7mD', { kind: 'video', bvid: 'BV1xx411c7mD', part: 1, url: 'https://www.bilibili.com/video/BV1xx411c7mD' }],
    ['bv1xx411c7mD', { kind: 'video', bvid: 'BV1xx411c7mD', part: 1, url: 'https://www.bilibili.com/video/BV1xx411c7mD' }],
    ['BV1xx411c7mD?p=2', { kind: 'video', bvid: 'BV1xx411c7mD', part: 2, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' }],
    ['https://www.bilibili.com/video/BV1xx411c7mD/?p=3&spm_id_from=333.999', { kind: 'video', bvid: 'BV1xx411c7mD', part: 3, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3' }],
    ['https://m.bilibili.com/video/BV1xx411c7mD?p=1', { kind: 'video', bvid: 'BV1xx411c7mD', part: 1, url: 'https://www.bilibili.com/video/BV1xx411c7mD' }],
    ['https://m.bilibili.com/video/av170001?p=2', { kind: 'video', aid: '170001', part: 2, url: 'https://www.bilibili.com/video/av170001?p=2' }],
    ['av170001', { kind: 'video', aid: '170001', part: 1, url: 'https://www.bilibili.com/video/av170001' }],
    ['【多 P 视频】 https://www.bilibili.com/video/BV1xx411c7mD?p=2&share_source=copy_web 快来看', { kind: 'video', bvid: 'BV1xx411c7mD', part: 2, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' }],
    ['鱼游记分享：BV1xx411c7mD?p=2 好看', { kind: 'video', bvid: 'BV1xx411c7mD', part: 2, url: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2' }],
    ['https://space.bilibili.com/20001/video', { kind: 'user', mid: '20001', url: 'https://space.bilibili.com/20001' }],
    ['https://m.bilibili.com/space/20001', { kind: 'user', mid: '20001', url: 'https://space.bilibili.com/20001' }],
    ['https://t.bilibili.com/900001?type=forward', { kind: 'dynamic', dynamicId: '900001', url: 'https://t.bilibili.com/900001' }],
    ['https://www.bilibili.com/opus/900002', { kind: 'dynamic', dynamicId: '900002', url: 'https://t.bilibili.com/900002' }],
    ['https://www.bilibili.com/dynamic/900003', { kind: 'dynamic', dynamicId: '900003', url: 'https://t.bilibili.com/900003' }],
    ['https://www.bilibili.com/read/cv123456', { kind: 'unsupported', url: 'https://www.bilibili.com/read/cv123456' }],
    ['https://www.bilibili.com/', { kind: 'unsupported', url: 'https://www.bilibili.com/' }],
    ['https://space.bilibili.com/', { kind: 'unsupported', url: 'https://space.bilibili.com/' }],
  ]
  for (const [input, want] of cases) {
    const got = await br.resolveInput(input)
    assert.equal(got.site, 'bili', input)
    assert.equal(got.kind, want.kind, input)
    assert.equal(got.url, want.url, input)
    if (want.bvid) assert.equal(got.bvid, want.bvid, input)
    if (want.aid) assert.equal(got.aid, want.aid, input)
    if (want.part) assert.equal(got.part, want.part, input)
    if (want.mid) assert.equal(got.mid, want.mid, input)
    if (want.dynamicId) assert.equal(got.dynamicId, want.dynamicId, input)
  }
  assert.equal(fake.requests.length, 0, '纯本地解析不应发请求')
})

test('resolveInput：非 B 站 / 伪链接 / 凭据端口 / 空值 一律 INVALID_INPUT，且不联网', async () => {
  const { fake, biliRead } = reader()
  const bad = [
    'https://www.bilibili.com.evil.com/video/BV1xx411c7mD',
    'https://evil.com/video/BV1xx411c7mD',
    'https://b23.tv.evil.com/abc123',
    'http://www.bilibili.com@evil.com/video/BV1xx411c7mD',
    'https://user:pass@www.bilibili.com/video/BV1xx411c7mD',
    'https://www.bilibili.com:8443/video/BV1xx411c7mD',
    'javascript:alert(1)',
    '随便一段没有编号的话',
    '',
    '   ',
    null,
    undefined,
    'BV123',
    'BV1xx411c7mDextra',
  ]
  for (const input of bad) {
    await expectFish(biliRead.resolveInput(input), 'INVALID_INPUT')
  }
  assert.equal(fake.requests.length, 0)
})

test('resolveInput：b23 短链 302 → 真链，manual 跟随且只请求短链域', async () => {
  const { fake, biliRead } = reader({
    'https://b23.tv/abc123': () => ({ __status: 302, __location: 'https://www.bilibili.com/video/BV1xx411c7mD?p=2&share_source=copy_web' }),
  })
  const got = await biliRead.resolveInput('【标题】 https://b23.tv/abc123 点击观看')
  assert.equal(got.kind, 'video')
  assert.equal(got.bvid, 'BV1xx411c7mD')
  assert.equal(got.part, 2)
  assert.equal(got.url, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2')
  assert.equal(fake.requests.length, 1)
  const req = fake.requests[0]
  assert.equal(req.origin, 'https://b23.tv')
  assert.equal(req.redirect, 'manual')
  assert.equal(req.headers.cookie, undefined)
  assert.equal(req.headers.referer, 'https://www.bilibili.com/')
})

test('resolveInput：短链可多跳（bili2233.cn → b23.tv → 真链）', async () => {
  const { fake, biliRead } = reader({
    'https://bili2233.cn/xyz': () => ({ __status: 301, __location: 'https://b23.tv/abc123' }),
    'https://b23.tv/abc123': () => ({ __status: 302, __location: 'https://www.bilibili.com/video/BV1xx411c7mD?p=3' }),
  })
  const got = await biliRead.resolveInput('https://bili2233.cn/xyz')
  assert.equal(got.part, 3)
  assert.equal(fake.requests.length, 2)
  assert.deepEqual(fake.requests.map((r) => r.origin), ['https://bili2233.cn', 'https://b23.tv'])
})

test('resolveInput：短链循环跳转被拒绝', async () => {
  const { fake, biliRead } = reader({
    'https://b23.tv/loop1': () => ({ __status: 302, __location: 'https://b23.tv/loop2' }),
    'https://b23.tv/loop2': () => ({ __status: 302, __location: 'https://b23.tv/loop1' }),
  })
  await expectFish(biliRead.resolveInput('https://b23.tv/loop1'), 'INVALID_INPUT')
  assert.equal(fake.requests.length, 2)
})

test('resolveInput：短链超过最大跳数被拒绝（5 跳出 6 跳）', async () => {
  const overrides = {}
  for (let i = 1; i <= 5; i++) {
    overrides[`https://b23.tv/hop${i}`] = () => ({ __status: 302, __location: `https://b23.tv/hop${i + 1}` })
  }
  overrides['https://b23.tv/hop6'] = () => ({ __status: 302, __location: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  const { fake, biliRead } = reader(overrides)
  await expectFish(biliRead.resolveInput('https://b23.tv/hop1'), 'INVALID_INPUT')
  assert.equal(fake.requests.length, 5, '最多跟随 5 次')
})

test('resolveInput：短链落到非 B 站地址被拒绝', async () => {
  const { biliRead } = reader({
    'https://b23.tv/evil': () => ({ __status: 302, __location: 'https://evil.com/video/BV1xx411c7mD' }),
  })
  await expectFish(biliRead.resolveInput('https://b23.tv/evil'), 'INVALID_INPUT')
})

test('resolveInput：短链无跳转 / 无 Location 被拒绝；网络失败归 unavailable；超时归 timeout', async () => {
  const noLoc = reader({ 'https://b23.tv/noloc': () => ({ __status: 200, __text: '<html>no location</html>' }) })
  await expectFish(noLoc.biliRead.resolveInput('https://b23.tv/noloc'), 'INVALID_INPUT')
  const noHeader = reader({ 'https://b23.tv/nohdr': () => ({ __status: 302 }) })
  await expectFish(noHeader.biliRead.resolveInput('https://b23.tv/nohdr'), 'INVALID_INPUT')
  const broken = reader({ 'https://b23.tv/broken': () => new Error('network down https://b23.tv/secret-token') })
  await expectPlatform(broken.biliRead.resolveInput('https://b23.tv/broken'), 'unavailable')
  const slow = reader({ 'https://b23.tv/slow': () => ({ __hang: true }) }, { timeoutMs: 25 })
  await expectPlatform(slow.biliRead.resolveInput('https://b23.tv/slow'), 'timeout')
})

// ---------- 2. hot / search ----------

test('hot：解析热门夹具，候选字段完整可被 W8 过滤，数值/实体/URL 归一', async () => {
  const { fake, biliRead } = reader()
  const list = await biliRead.hot({ limit: 3 })
  assert.equal(list.length, 3)
  for (const c of list) assertCandidateShape(c)
  const first = list[0]
  assert.equal(first.bvid, 'BV1xx411c7mD')
  assert.equal(first.aid, '100001')
  assert.equal(first.title, '多 P 视频标题：第一集')
  assert.equal(first.author, '测试UP主')
  assert.equal(first.ownerMid, '20001')
  assert.equal(first.cover, 'https://i0.hdslb.com/bfs/archive/cover1.jpg')
  assert.equal(first.duration, 754)
  assert.equal(first.views, 123456)
  assert.equal(first.likes, 9000)
  assert.equal(first.coins, 55)
  assert.equal(first.favorites, 100)
  assert.equal(first.danmaku, 789)
  assert.equal(first.replies, 42)
  assert.equal(first.shares, 12)
  assert.equal(first.published, 1700000000000)
  assert.equal(first.pubdate, 1700000000)
  assert.equal(first.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(first.public, true, 'popular 列表项 state===0 → 公开')
  assert.equal(first.state, 0)
  assert.equal(list[1].public, true)
  assert.equal(list[2].public, true)
  assert.equal(first.desc, '测试描述 & 更多')
  assert.equal(list[1].title, '热门第二集 <测试>', 'HTML 实体应解码')
  assert.equal(list[2].views, 0, '缺 stat 时计数为 0，不编造')
  const req = callsTo(fake, '/x/web-interface/popular')
  assert.equal(req.length, 1)
  assert.equal(req[0].params.ps, '3')
  assert.equal(req[0].params.pn, '1')
  assert.equal(req[0].method, 'GET')
  assert.equal(req[0].redirect, 'error')
  assert.equal(req[0].headers.cookie, undefined)
})

test('hot：空结果 → []；limit 边界收敛', async () => {
  const empty = reader({ '/x/web-interface/popular': () => fixture('popular-empty.json') })
  assert.deepEqual(await empty.biliRead.hot(), [])
  const { fake, biliRead } = reader()
  await biliRead.hot({ limit: 999 })
  await biliRead.hot({ limit: 0, page: 2 })
  const reqs = callsTo(fake, '/x/web-interface/popular')
  assert.equal(reqs[0].params.ps, '50')
  assert.equal(reqs[1].params.ps, '1')
  assert.equal(reqs[1].params.pn, '2')
})

test('hot：限流(-799) / 未登录(-101) / 风控(-352) 归 PlatformError 对应 kind', async () => {
  for (const [file, kind] of [['error-ratelimit.json', 'rate_limit'], ['error-auth.json', 'auth'], ['error-verify.json', 'verify']]) {
    const { biliRead } = reader({ '/x/web-interface/popular': () => fixture(file) })
    await expectPlatform(biliRead.hot(), kind)
  }
})

test('search：解析固定夹具，签名正确（WBI key 已知向量 + md5 复算），候选可过滤', async () => {
  const { fake, biliRead } = reader()
  assert.equal(wbiKeyFromNavi(fixture('nav.json').data), 'ea1db124af3c7062474693fa704f4ff8', '已知 WBI key 向量')
  const list = await biliRead.search('鱼 游记', { limit: 2 })
  assert.equal(list.length, 2)
  for (const c of list) assertCandidateShape(c)
  const first = list[0]
  assert.equal(first.title, '鱼 游记视频一', '搜索高亮标签应去掉')
  assert.equal(first.bvid, 'BV1xx411c7mD')
  assert.equal(first.aid, '100001')
  assert.equal(first.author, '搜索UP')
  assert.equal(first.ownerMid, '20002')
  assert.equal(first.views, 12000, '"1.2万" 应解析为 12000')
  assert.equal(first.duration, 754, '"12:34" → 754 秒')
  assert.equal(first.likes, 78)
  assert.equal(first.favorites, 56)
  assert.equal(first.danmaku, 34)
  assert.equal(first.published, 1700000100000)
  assert.equal(first.cover, 'https://i1.hdslb.com/bfs/archive/s1.jpg', '// 协议相对地址补 https')
  assert.equal(first.source, 'bilibili-search')
  assert.equal(first.tag, '鱼,测试')
  assert.equal(first.public, null, '搜索结果项没有 state → public 为 null（未知），由 W8 按详情判定')
  assert.equal(list[1].public, null)
  assert.equal(first.state, undefined)
  assert.equal(list[1].duration, 3723)

  const searchReqs = callsTo(fake, '/x/web-interface/wbi/search/type')
  assert.equal(searchReqs.length, 1)
  const q = searchReqs[0]
  assert.equal(q.headers.cookie, undefined)
  assert.equal(q.params.search_type, 'video')
  assert.equal(q.params.keyword, '鱼 游记')
  assert.equal(q.params.page, '1')
  assert.equal(q.params.page_size, '2')
  assert.ok(q.params.wts && q.params.w_rid)
  // 独立复算 w_rid：去掉 w_rid 后按键排序、编码、拼 key 做 md5
  const key = 'ea1db124af3c7062474693fa704f4ff8'
  const rest = { ...q.params }
  delete rest.w_rid
  const encoded = Object.keys(rest).sort().map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(rest[k])).join('&')
  const expected = createHash('md5').update(encoded + key).digest('hex')
  assert.equal(q.params.w_rid, expected)
  assert.equal(q.params.wts, '1700000000', 'wts 取自注入 clock')
  assert.equal(wbiSign({ keyword: '鱼', page: 1, search_type: 'video' }, key, 1700000000).split('w_rid=')[1], '194e119def6a96b923d9d6b2c33aeb5a')
  assert.equal(callsTo(fake, '/x/web-interface/nav').length, 1, 'nav 只取一次并缓存')
})

test('search：空结果 → []；空白关键词 INVALID_INPUT；limit 收敛；WBI key 过期后重新取 nav', async () => {
  const empty = reader({ '/x/web-interface/wbi/search/type': () => fixture('search-empty.json') })
  assert.deepEqual(await empty.biliRead.search('没有结果'), [])
  const { fake, biliRead } = reader()
  for (const keyword of ['', '   ', null, 123]) {
    await expectFish(biliRead.search(keyword), 'INVALID_INPUT')
  }
  assert.equal(fake.requests.length, 0, '非法关键词不应发请求')
  await biliRead.search('鱼', { limit: 999 })
  assert.equal(callsTo(fake, '/x/web-interface/wbi/search/type')[0].params.page_size, '50')
  await biliRead.search('鱼')
  assert.equal(callsTo(fake, '/x/web-interface/nav').length, 1)
  fake.clock.advance(6 * 3600 * 1000 + 1001)
  await biliRead.search('鱼')
  assert.equal(callsTo(fake, '/x/web-interface/nav').length, 2, 'key 过期（6 小时）后重新取 nav')
})

test('search：限流 / 未登录 → PlatformError', async () => {
  const rl = reader({ '/x/web-interface/wbi/search/type': () => fixture('error-ratelimit.json') })
  await expectPlatform(rl.biliRead.search('鱼'), 'rate_limit')
  const au = reader({ '/x/web-interface/wbi/search/type': () => fixture('error-auth.json') })
  await expectPlatform(au.biliRead.search('鱼'), 'auth')
})

// ---------- 3. videoDetail / partDetail ----------

test('videoDetail/partDetail：多 P 夹具每个 P 的 cid/标题/时长/URL 各自正确，不混用第一 P', async () => {
  const { fake, biliRead } = reader()
  const d1 = await biliRead.videoDetail('BV1xx411c7mD')
  assert.equal(d1.bvid, 'BV1xx411c7mD')
  assert.equal(d1.aid, '100001')
  assert.equal(d1.part, 1)
  assert.equal(d1.cid, 111)
  assert.equal(d1.partTitle, '第一集：开场')
  assert.equal(d1.duration, 754)
  assert.equal(d1.totalDuration, 2854)
  assert.equal(d1.parts.length, 3)
  assert.deepEqual(d1.parts.map((p) => [p.page, p.cid, p.title, p.duration]), [
    [1, 111, '第一集：开场', 754],
    [2, 222, '第二集：出发', 900],
    [3, 333, '第三集：收官', 1200],
  ])
  assert.equal(d1.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(d1.public, true, 'view 夹具 state===0 → 公开')
  assert.equal(d1.state, 0)
  assert.equal(d1.owner.mid, '20001')
  assert.equal(d1.author, '测试UP主')
  assert.equal(d1.views, 123456)
  assert.equal(d1.likes, 9000)

  const d2 = await biliRead.videoDetail({ bvid: 'BV1xx411c7mD', part: 2 })
  assert.equal(d2.part, 2)
  assert.equal(d2.cid, 222)
  assert.equal(d2.partTitle, '第二集：出发')
  assert.equal(d2.duration, 900)
  assert.equal(d2.url, 'https://www.bilibili.com/video/BV1xx411c7mD?p=2')
  assert.equal(d2.parts.find((p) => p.page === 2).current, true)
  assert.equal(d2.parts.find((p) => p.page === 1).current, false)

  const d3 = await biliRead.partDetail({ bvid: 'BV1xx411c7mD', part: 3 })
  assert.equal(d3.part, 3)
  assert.equal(d3.cid, 333)
  assert.equal(d3.partTitle, '第三集：收官')
  assert.equal(d3.duration, 1200)
  assert.equal(d3.url, 'https://www.bilibili.com/video/BV1xx411c7mD?p=3')

  const fromUrl = await biliRead.videoDetail('https://www.bilibili.com/video/BV1xx411c7mD?p=2')
  assert.equal(fromUrl.cid, 222)
  assert.equal(fromUrl.part, 2)
  const fromToken = await biliRead.videoDetail('BV1xx411c7mD?p=3')
  assert.equal(fromToken.cid, 333)

  // 只请求 view 接口，不多发无关请求（5 次有效分 P 解析）
  assert.equal(fake.requests.length, 5)
  assert.ok(fake.requests.every((r) => r.pathname === '/x/web-interface/view'))
  assert.equal(fake.requests[0].params.bvid, 'BV1xx411c7mD')
  assert.equal(fake.requests[0].headers.cookie, undefined)
})

test('videoDetail/partDetail：不存在的 P / 非法分 P 报 INVALID_INPUT；单 P 视频正常', async () => {
  const { fake, biliRead } = reader()
  await expectFish(biliRead.partDetail({ bvid: 'BV1xx411c7mD', part: 4 }), 'INVALID_INPUT')
  await assert.rejects(biliRead.partDetail({ bvid: 'BV1xx411c7mD', part: 4 }), (e) => /第 4 P/.test(e.message))
  await expectFish(biliRead.videoDetail({ bvid: 'BV1xx411c7mD', part: 0 }), 'INVALID_INPUT')
  await expectFish(biliRead.videoDetail({ bvid: 'BV1xx411c7mD', part: 1.5 }), 'INVALID_INPUT')
  await expectFish(biliRead.partDetail({ bvid: 'BV1xx411c7mD' }), 'INVALID_INPUT')
  await expectFish(biliRead.videoDetail('BV123'), 'INVALID_INPUT')
  await expectFish(biliRead.videoDetail({}), 'INVALID_INPUT')
  const single = await biliRead.videoDetail('BV1Ab411c7mE')
  assert.equal(single.parts.length, 1)
  assert.equal(single.cid, 444)
  assert.equal(single.duration, 128)
  assert.equal(single.part, 1)
  const viewReqs = callsTo(fake, '/x/web-interface/view')
  assert.equal(viewReqs.length, 3, '两次不存在的 P 已取到详情后才拒绝 + 单 P 一次')
  assert.ok(viewReqs.slice(0, 2).every((r) => r.params.bvid === 'BV1xx411c7mD'))
  assert.equal(viewReqs[2].params.bvid, 'BV1Ab411c7mE')
})

test('videoDetail：av 号经 view 得到真实 BV 后输出规范 BV 链接；未知/不可见/限流错误映射', async () => {
  const { fake, biliRead } = reader()
  const av = await biliRead.videoDetail({ aid: '170001' })
  assert.equal(av.bvid, 'BV1Av411c7mG')
  assert.equal(av.aid, '170001')
  assert.equal(av.cid, 170002)
  assert.equal(av.url, 'https://www.bilibili.com/video/BV1Av411c7mG')
  assert.equal(fake.requests[0].params.aid, '170001')
  const unknown = await reader().biliRead.videoDetail('BV1zz411c7mZ').then(() => null, (e) => e)
  assert.ok(unknown instanceof PlatformError)
  assert.equal(unknown.kind, 'unavailable')
  const priv = reader({ '/x/web-interface/view': () => fixture('view-private.json') })
  await expectPlatform(priv.biliRead.videoDetail('BV1xx411c7mD'), 'restricted')
})

// ---------- 4. userProfile / userVideos / followings ----------

test('userProfile：card 夹具解析 + UID 校验', async () => {
  const { fake, biliRead } = reader()
  const u = await biliRead.userProfile(20001)
  assert.equal(u.site, 'bili')
  assert.equal(u.kind, 'user')
  assert.equal(u.mid, '20001')
  assert.equal(u.name, '测试UP主')
  assert.equal(u.face, 'https://i0.hdslb.com/bfs/face/up.jpg')
  assert.equal(u.sign, '这是一段个人简介')
  assert.equal(u.level, 5)
  assert.equal(u.fans, 10000)
  assert.equal(u.following, 120)
  assert.equal(u.archiveCount, 36)
  assert.equal(u.likes, 5000)
  assert.equal(u.url, 'https://space.bilibili.com/20001')
  assert.equal(callsTo(fake, '/x/web-interface/card')[0].params.mid, '20001')
  const viaUrl = await biliRead.userProfile('https://space.bilibili.com/20001')
  assert.equal(viaUrl.mid, '20001')
  for (const bad of ['0', 'abc', '', '-1', null, '12 34']) {
    await expectFish(biliRead.userProfile(bad), 'INVALID_INPUT')
  }
})

test('userVideos：空间投稿夹具解析、WBI 签名、分页参数与边界', async () => {
  const { fake, biliRead } = reader()
  const list = await biliRead.userVideos(20001)
  assert.equal(list.length, 2)
  for (const c of list) assertCandidateShape(c)
  assert.equal(list[0].bvid, 'BV1xx411c7mD')
  assert.equal(list[0].title, '投稿一：第一集')
  assert.equal(list[0].author, '测试UP主')
  assert.equal(list[0].views, 123456)
  assert.equal(list[0].duration, 754)
  assert.equal(list[0].source, 'bilibili-space')
  assert.equal(list[1].bvid, 'BV1Ab411c7mH')
  assert.equal(list[0].public, null, '空间列表夹具无 state → public 未知（null）')
  assert.equal(list[1].public, null)
  const reqs = callsTo(fake, '/x/space/wbi/arc/search')
  assert.equal(reqs.length, 1)
  assert.equal(reqs[0].params.mid, '20001')
  assert.equal(reqs[0].params.ps, '20')
  assert.equal(reqs[0].params.pn, '1')
  assert.equal(reqs[0].params.order, 'pubdate')
  assert.ok(reqs[0].params.w_rid, 'space 接口需要 WBI 签名')
  const key = 'ea1db124af3c7062474693fa704f4ff8'
  const rest = { ...reqs[0].params }
  delete rest.w_rid
  const encoded = Object.keys(rest).sort().map((k) => encodeURIComponent(k) + '=' + encodeURIComponent(rest[k])).join('&')
  assert.equal(reqs[0].params.w_rid, createHash('md5').update(encoded + key).digest('hex'))

  await biliRead.userVideos(20001, { limit: 1, page: 2, order: 'click' })
  const reqs2 = callsTo(fake, '/x/space/wbi/arc/search')
  assert.equal(reqs2[1].params.ps, '1')
  assert.equal(reqs2[1].params.pn, '2')
  assert.equal(reqs2[1].params.order, 'click')

  const clamped = await biliRead.userVideos(20001, { limit: 999 })
  assert.equal(clamped.length, 2)
  assert.equal(callsTo(fake, '/x/space/wbi/arc/search')[2].params.ps, '50')
  await biliRead.userVideos(20001, { limit: -5 })
  assert.equal(callsTo(fake, '/x/space/wbi/arc/search')[3].params.ps, '1')
})

test('userVideos：空投稿列表 → []；错误映射', async () => {
  const empty = reader({ '/x/space/wbi/arc/search': () => fixture('space-videos-empty.json') })
  assert.deepEqual(await empty.biliRead.userVideos(20001), [])
  const rl = reader({ '/x/space/wbi/arc/search': () => fixture('error-ratelimit.json') })
  await expectPlatform(rl.biliRead.userVideos(20001), 'rate_limit')
})

test('followings：SDK getFollowedUsers 夹具解析、关注时间/属性可做更新对比、只调用只读 internal', async () => {
  const bili = fakeBili({
    accounts: ['1001', '1002'],
    handlers: { internal: (action) => (action === 'getFollowedUsers' ? fixture('followings.json') : undefined) },
  })
  const { biliRead } = reader({}, { bili, config: { accountUid: '1002' } })
  const list = await biliRead.followings()
  assert.equal(list.length, 3)
  const a = list[0]
  assert.equal(a.site, 'bili')
  assert.equal(a.kind, 'following')
  assert.equal(a.uid, '30001')
  assert.equal(a.mid, '30001')
  assert.equal(a.name, '关注A')
  assert.equal(a.face, 'https://i0.hdslb.com/bfs/face/a.jpg')
  assert.equal(a.mtime, 1700001000)
  assert.equal(a.followedAt, 1700001000000)
  assert.equal(a.attribute, 2)
  assert.equal(a.tag, null)
  assert.equal(a.url, 'https://space.bilibili.com/30001')
  assert.equal(list[1].attribute, 6)
  assert.equal(list[1].tag, '好友')
  assert.deepEqual(bili.calls, [['internal', '1002', 'getFollowedUsers', { maxPages: 10 }]])
  // 未调用任何写方法
  for (const call of bili.calls) {
    assert.equal(call[0], 'internal')
    assert.ok(['getFollowedUsers', 'getAllFollowedDynamics', 'getPersonalDynamics', 'getDynamicDetail'].includes(call[2]))
  }

  biliRead.followings({ maxPages: 3 })
  const sliced = await biliRead.followings({ limit: 2, page: 2 })
  assert.deepEqual(sliced.map((x) => x.uid), ['30003'])
  assert.deepEqual(bili.calls.at(-2)[3], { maxPages: 3 })
})

test('followings：空列表 → []；SDK 吞错/抛错/未登录/账号离线 的映射与不泄露', async () => {
  const empty = fakeBili({ accounts: ['1001'], handlers: { internal: () => [] } })
  const r1 = reader({}, { bili: empty })
  assert.deepEqual(await r1.biliRead.followings(), [])

  const auth = fakeBili({ accounts: ['1001'], handlers: { internal: () => { throw new Error('平台 API -101 账号未登录') } } })
  await expectPlatform(reader({}, { bili: auth }).biliRead.followings(), 'auth')

  const verify = fakeBili({ accounts: ['1001'], handlers: { internal: () => { throw new Error('平台 HTTP 412') } } })
  await expectPlatform(reader({}, { bili: verify }).biliRead.followings(), 'verify')

  const leak = fakeBili({ accounts: ['1001'], handlers: { internal: () => { throw new Error('平台 API -799 SESSDATA=supersecret; https://api.bilibili.com/x/relation?cookie=supersecret') } } })
  await assert.rejects(reader({}, { bili: leak }).biliRead.followings(), (e) => {
    assert.ok(e instanceof PlatformError)
    assert.equal(e.kind, 'rate_limit')
    expectChineseShort(e.message)
    assert.ok(!/supersecret|SESSDATA|cookie|api\.bilibili/i.test(JSON.stringify([e.message, e.details])))
    return true
  })

  const plain = fakeBili({ accounts: ['1001'] })
  await expectPlatform(reader({}, { bili: plain }).biliRead.followings(), 'unavailable')
  await expectPlatform(reader({}, {}).biliRead.followings(), 'auth')
})

test('多账号选择：config.accountUid / 唯一账号 / 多账号未选 / 配置账号离线', async () => {
  const mk = (accounts, config) => {
    const bili = fakeBili({ accounts, handlers: { internal: () => fixture('followings.json') } })
    const { biliRead } = reader({}, { bili, config })
    return { bili, biliRead }
  }
  const picked = mk(['1001', '1002'], { accountUid: '1001' })
  await picked.biliRead.followings()
  assert.equal(picked.bili.calls[0][1], '1001')

  const only = mk(['1007'], {})
  await only.biliRead.followings()
  assert.equal(only.bili.calls[0][1], '1007')

  const many = mk(['1001', '1002'], {})
  await assert.rejects(many.biliRead.followings(), (e) => e instanceof PlatformError && e.kind === 'auth' && /选择一个 B 站账号/.test(e.message))
  assert.equal(many.bili.calls.length, 0)

  const none = mk([], {})
  await assert.rejects(none.biliRead.followings(), (e) => e instanceof PlatformError && e.kind === 'auth' && /先登录 B 站账号/.test(e.message))

  const offline = mk(['1001'], { accountUid: '9999' })
  await assert.rejects(offline.biliRead.followings(), (e) => e instanceof PlatformError && e.kind === 'auth' && /已离线/.test(e.message))
  assert.equal(offline.bili.calls.length, 0)

  const byUid = mk(['1001', '1002'], {})
  await byUid.biliRead.followings({ uid: '1002' })
  assert.equal(byUid.bili.calls[0][1], '1002')
})

// ---------- 5. comments / thread ----------

test('comments：热评 + 楼中楼预览 + 被删评论，结构稳定', async () => {
  const { fake, biliRead } = reader()
  const got = await biliRead.comments('BV1xx411c7mD', { limit: 2 })
  assert.equal(got.site, 'bili')
  assert.equal(got.kind, 'comments')
  assert.equal(got.aid, '100001')
  assert.equal(got.bvid, 'BV1xx411c7mD')
  assert.equal(got.part, 1)
  assert.equal(got.cid, 111)
  assert.equal(got.sort, 'likes')
  assert.equal(got.total, 5)
  assert.equal(got.hasMore, true)
  assert.deepEqual(got.page, { num: 1, size: 2, count: 5, total: 5, hasMore: true })

  assert.equal(got.hots.length, 1)
  const hot = got.hots[0]
  assert.equal(hot.rpid, '9001')
  assert.equal(hot.content, '热评 <第三条>', '实体解码')
  assert.equal(hot.author.name, '热评用户')
  assert.equal(hot.author.mid, '50001')
  assert.equal(hot.likes, 99)
  assert.equal(hot.createdAt, 1700004000000)
  assert.equal(hot.replyCount, 1)
  assert.equal(hot.deleted, false)
  assert.equal(hot.replies.length, 1)
  assert.equal(hot.replies[0].rpid, '9002')
  assert.equal(hot.replies[0].rootRpid, '9001')
  assert.equal(hot.replies[0].content, '楼中楼预览 A')

  assert.equal(got.items.length, 2)
  const floor = got.items[0]
  assert.equal(floor.rpid, '9101')
  assert.equal(floor.content, '多回复的楼层')
  assert.equal(floor.replyCount, 3)
  assert.equal(floor.replies.length, 1, '顶层内嵌楼中楼预览应保留')
  assert.equal(floor.replies[0].rpid, '9102')
  const gone = got.items[1]
  assert.equal(gone.rpid, '9201')
  assert.equal(gone.deleted, true)
  assert.equal(gone.content, '')
  assert.equal(gone.replies.length, 0)
  const req = callsTo(fake, '/x/v2/reply')[0]
  assert.deepEqual(
    { type: req.params.type, oid: req.params.oid, sort: req.params.sort, nohot: req.params.nohot, ps: req.params.ps, pn: req.params.pn },
    { type: '1', oid: '100001', sort: '1', nohot: '0', ps: '2', pn: '1' },
  )
  assert.equal(req.headers.cookie, undefined)
})

test('comments：多页、末页 hasMore=false、超界空页、空评论区', async () => {
  const { biliRead } = reader()
  const p2 = await biliRead.comments('BV1xx411c7mD', { limit: 2, page: 2 })
  assert.deepEqual(p2.items.map((x) => x.rpid), ['9301', '9302'])
  assert.equal(p2.page.num, 2)
  assert.equal(p2.hasMore, true)
  assert.deepEqual(p2.hots, [])
  const p3 = await biliRead.comments('BV1xx411c7mD', { limit: 2, page: 3 })
  assert.deepEqual(p3.items.map((x) => x.rpid), ['9401'])
  assert.equal(p3.hasMore, false, '3*2=6 >= 5')
  assert.equal(p3.page.hasMore, false)
  const p9 = await biliRead.comments('BV1xx411c7mD', { limit: 2, page: 9 })
  assert.deepEqual(p9.items, [])
  assert.deepEqual(p9.hots, [])
  assert.equal(p9.hasMore, false)

  const empty = reader({ '/x/v2/reply': () => fixture('comments-empty.json') })
  const got = await empty.biliRead.comments('BV1xx411c7mD')
  assert.deepEqual(got.items, [])
  assert.deepEqual(got.hots, [])
  assert.equal(got.total, 0)
  assert.equal(got.hasMore, false)
})

test('comments：limit 收敛 20；sort 映射；按 P 2 取时带 part/cid 且仍用同一 aid', async () => {
  const { fake, biliRead } = reader()
  const got = await biliRead.comments({ bvid: 'BV1xx411c7mD', part: 2 }, { limit: 100, sort: 'time' })
  assert.equal(got.part, 2)
  assert.equal(got.cid, 222)
  assert.equal(got.sort, 'time')
  const req = callsTo(fake, '/x/v2/reply')[0]
  assert.equal(req.params.ps, '20')
  assert.equal(req.params.sort, '0')
  assert.equal(req.params.oid, '100001')
  await biliRead.comments('BV1xx411c7mD', { sort: 'replies', limit: 5 })
  await biliRead.comments('BV1xx411c7mD', { sort: 'new', limit: 5 })
  await biliRead.comments('BV1xx411c7mD', { sort: 2, limit: 5 })
  const reqs = callsTo(fake, '/x/v2/reply')
  assert.equal(reqs[1].params.sort, '2')
  assert.equal(reqs[2].params.sort, '0')
  assert.equal(reqs[3].params.sort, '2')
  assert.equal(reqs[1].params.ps, '5')
})

test('thread：楼中楼多页（page1 → page2）、hasMore、无回复空线程、被删楼中楼', async () => {
  const { fake, biliRead } = reader()
  const t1 = await biliRead.thread('BV1xx411c7mD', '9101', { limit: 2, page: 1 })
  assert.equal(t1.kind, 'thread')
  assert.equal(t1.rootRpid, '9101')
  assert.equal(t1.aid, '100001')
  assert.deepEqual(t1.items.map((x) => x.rpid), ['9102', '9103'])
  assert.deepEqual(t1.page, { num: 1, size: 2, count: 3, total: 3, hasMore: true })
  assert.equal(t1.hasMore, true)
  assert.equal(t1.items[0].content, '楼中楼回复 1')
  assert.equal(t1.items[0].rootRpid, '9101')
  assert.equal(t1.items[0].parentRpid, '9101')
  const req = callsTo(fake, '/x/v2/reply/reply')[0]
  assert.deepEqual(
    { type: req.params.type, oid: req.params.oid, root: req.params.root, pn: req.params.pn, ps: req.params.ps },
    { type: '1', oid: '100001', root: '9101', pn: '1', ps: '2' },
  )
  const t2 = await biliRead.thread('BV1xx411c7mD', '9101', { limit: 2, page: 2 })
  assert.deepEqual(t2.items.map((x) => x.rpid), ['9104'])
  assert.equal(t2.hasMore, false)

  const empty = await biliRead.thread('BV1xx411c7mD', '9001')
  assert.deepEqual(empty.items, [])
  assert.equal(empty.hasMore, false)
  assert.equal(empty.page.count, 0)

  const deleted = await biliRead.thread('BV1xx411c7mD', '9500')
  assert.equal(deleted.items.length, 2)
  assert.equal(deleted.items[0].deleted, true)
  assert.equal(deleted.items[0].content, '')
  assert.equal(deleted.items[1].content, '仍然存在的楼中楼')

  assert.equal(typeof biliRead.commentReplies, 'function')
  const alias = await biliRead.commentReplies('BV1xx411c7mD', '9001')
  assert.deepEqual(alias.items, [])
  await expectFish(biliRead.thread('BV1xx411c7mD', 'abc'), 'INVALID_INPUT')
  await expectFish(biliRead.thread('BV1xx411c7mD', '0'), 'INVALID_INPUT')
})

test('comments：带凭据优先（biliRequest），无凭据时走公开匿名；-101 归 auth', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const req = recordingRequest((path) => {
    if (path === '/x/v2/reply') return { code: 0, data: fixture('comments-page1.json').data }
    return { code: -404, message: '啥都木有' }
  })
  const { fake, biliRead } = reader({}, { bili, config: { accountUid: '1001' }, biliRequest: req.fn })
  const got = await biliRead.comments('BV1xx411c7mD', { limit: 2 })
  assert.equal(got.items.length, 2)
  assert.equal(req.calls.length, 1)
  assert.equal(req.calls[0].path, '/x/v2/reply')
  assert.deepEqual(req.calls[0].opts, { signed: false, method: 'GET' })
  assert.equal(callsTo(fake, '/x/v2/reply').length, 0, '带凭据成功时不再匿名重试')
  assert.equal(fake.requests.every((r) => r.pathname === '/x/web-interface/view'), true)

  const authReq = recordingRequest(() => ({ code: -101, message: '账号未登录' }))
  const anonFails = reader({ '/x/v2/reply': () => fixture('error-auth.json') }, { bili, config: { accountUid: '1001' }, biliRequest: authReq.fn })
  await expectPlatform(anonFails.biliRead.comments('BV1xx411c7mD'), 'auth')

  const rlReq = recordingRequest(() => ({ code: -799, message: '请求过于频繁' }))
  const rl = reader({}, { bili, config: { accountUid: '1001' }, biliRequest: rlReq.fn })
  await expectPlatform(rl.biliRead.comments('BV1xx411c7mD'), 'rate_limit')
  assert.equal(callsTo(rl.fake, '/x/v2/reply').length, 0, '风控/限流后不再匿名重试')
})

// ---------- 6. subtitles ----------

test('subtitles：已登录优先人工中文，返回 {text,segments,language,automatic}（秒）；走 biliRequest signed + CDN Referer', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const req = recordingRequest((path) => {
    if (path === '/x/player/wbi/v2') return { code: 0, data: fixture('player-subtitles.json').data }
    return { code: -404, message: '啥都木有' }
  })
  const { fake, biliRead } = reader({}, { bili, config: { accountUid: '1001' }, biliRequest: req.fn })
  const got = await biliRead.subtitles('BV1xx411c7mD')
  assert.equal(got.language, 'zh-CN')
  assert.equal(got.languageName, '中文（简体）')
  assert.equal(got.automatic, false)
  assert.equal(got.source, 'platform')
  assert.equal(got.text, '大家好\n欢迎来到鱼游记')
  assert.deepEqual(got.segments, [
    { from: 0.5, to: 2.25, content: '大家好' },
    { from: 2.5, to: 5.0, content: '欢迎来到鱼游记' },
  ])
  assert.equal(req.calls.length, 1)
  assert.equal(req.calls[0].path, '/x/player/wbi/v2')
  assert.deepEqual(req.calls[0].params, { bvid: 'BV1xx411c7mD', cid: 111 })
  assert.deepEqual(req.calls[0].opts, { signed: true, method: 'GET' })
  const cdn = fake.requests.filter((r) => r.origin === 'https://aisubtitle.hdslb.com')
  assert.equal(cdn.length, 1)
  assert.ok(cdn[0].pathname.endsWith('human-zh.json'), '优先人工 zh 字幕，不拉 ai')
  assert.equal(cdn[0].headers.referer, 'https://www.bilibili.com/')
  assert.equal(cdn[0].redirect, 'manual')
})

test('subtitles：分 P 对应（part 2 → cid 222），不混用第一 P', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const req = recordingRequest((path, params) => ({ code: 0, data: { ...fixture('player-only-ai.json').data, cid: params.cid } }))
  const { biliRead } = reader({}, { bili, biliRequest: req.fn })
  const got = await biliRead.subtitles({ bvid: 'BV1xx411c7mD', part: 2 })
  assert.equal(got.automatic, true)
  assert.equal(req.calls[0].params.cid, 222)
  assert.equal(got.text, '自动字幕第一句\n自动字幕第二句')
  assert.equal(got.language, 'ai-zh')
})

test('subtitles：只有自动字幕 → automatic=true；已登录无字幕 → null；已登录仅锁定字幕 → null', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const mk = (dataFile) => {
    const req = recordingRequest(() => ({ code: 0, data: fixture(dataFile).data }))
    return reader({}, { bili, biliRequest: req.fn })
  }
  const ai = await mk('player-only-ai.json').biliRead.subtitles('BV1xx411c7mD')
  assert.equal(ai.automatic, true)
  assert.equal(ai.language, 'ai-zh')
  assert.equal(ai.segments.length, 2)
  assert.deepEqual(ai.segments[0], { from: 0, to: 1.8, content: '自动字幕第一句' })

  const none = await mk('player-no-subtitle.json').biliRead.subtitles('BV1xx411c7mD')
  assert.equal(none, null)

  const rLocked = mk('player-locked.json')
  const locked = await rLocked.biliRead.subtitles('BV1xx411c7mD')
  assert.equal(locked, null)
  assert.equal(rLocked.fake.requests.some((r) => r.origin === 'https://aisubtitle.hdslb.com'), false)
})

test('subtitles：未登录空列表 / 被锁 / -101 → {reason:"login-required"}；限流仍抛 PlatformError', async () => {
  for (const file of ['player-no-subtitle.json', 'player-locked.json', 'player-auth.json']) {
    const { biliRead, fake } = reader({ '/x/player/wbi/v2': () => fixture(file) })
    const got = await biliRead.subtitles('BV1xx411c7mD')
    assert.deepEqual(got, { reason: 'login-required' }, file)
    assert.equal(fake.requests.some((r) => r.origin === 'https://aisubtitle.hdslb.com'), false)
  }
  const rl = reader({ '/x/player/wbi/v2': () => fixture('error-ratelimit.json') })
  await expectPlatform(rl.biliRead.subtitles('BV1xx411c7mD'), 'rate_limit')
})

test('subtitles：字幕 JSON 拉取失败/损坏 → PlatformError；非白名单字幕地址不拉取不编造', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const req = recordingRequest(() => ({ code: 0, data: fixture('player-subtitles.json').data }))
  const http500 = reader({
    'https://aisubtitle.hdslb.com/bfs/subtitle/human-zh.json': () => ({ __status: 500 }),
  }, { bili, biliRequest: req.fn })
  await expectPlatform(http500.biliRead.subtitles('BV1xx411c7mD'), 'unavailable')

  const badJson = reader({
    'https://aisubtitle.hdslb.com/bfs/subtitle/human-zh.json': () => ({ __status: 200, __text: 'not-json' }),
  }, { bili, biliRequest: req.fn })
  await expectPlatform(badJson.biliRead.subtitles('BV1xx411c7mD'), 'unavailable')

  const evilData = fixture('player-subtitles.json').data
  evilData.subtitle.subtitles = [{ lan: 'zh-CN', lan_doc: '中文（简体）', is_lock: 0, subtitle_url: 'https://evil.com/steal.json', ai_type: 0 }]
  const evilReq = recordingRequest(() => ({ code: 0, data: evilData }))
  const evil = reader({}, { bili, biliRequest: evilReq.fn })
  const got = await evil.biliRead.subtitles('BV1xx411c7mD')
  assert.equal(got, null)
  assert.equal(evil.fake.requests.some((r) => r.origin === 'https://evil.com'), false)
})

// ---------- 7. captureFrames / audio（W7） ----------

test('captureFrames：无 ffmpeg → {shots:[],reason:"no-ffmpeg"}，不发请求', async () => {
  const { fake, biliRead } = reader()
  const got = await biliRead.captureFrames('BV1xx411c7mD', { count: 2 })
  assert.deepEqual(got, { shots: [], reason: 'no-ffmpeg' })
  assert.equal(fake.requests.length, 0)
})

test('captureFrames：playurl 最低带宽视频流（DASH fnval=16）+ Range/Referer 下载 + ffmpeg 抽帧，返回 JPEG Buffer', async () => {
  const ff = fakeFfmpeg()
  const { fake, biliRead } = reader({}, { ffmpeg: ff })
  const got = await biliRead.captureFrames('BV1xx411c7mD', { count: 2 })
  assert.equal(got.reason, undefined)
  assert.equal(got.source, 'playurl')
  assert.equal(got.shots.length, 2)
  assert.deepEqual(got.shots.map((s) => s.second), [188, 565])
  for (const shot of got.shots) {
    assert.equal(shot.mime, 'image/jpeg')
    assert.ok(Buffer.isBuffer(shot.data))
    assert.deepEqual([...shot.data.subarray(0, 3)], [0xff, 0xd8, 0xff])
  }
  const play = callsTo(fake, '/x/player/wbi/playurl')
  assert.equal(play.length, 1)
  assert.equal(play[0].params.bvid, 'BV1xx411c7mD')
  assert.equal(play[0].params.cid, '111')
  assert.equal(play[0].params.fnval, '16')
  assert.equal(play[0].params.qn, '32')
  assert.ok(play[0].params.w_rid)
  const videoReqs = fake.requests.filter((r) => r.origin === 'https://upos-sz-mirrorcos.bilivideo.com')
  assert.equal(videoReqs.length, 1)
  assert.equal(videoReqs[0].pathname, '/upgcxcode/16/video-30080-1-16.m4s', '应选最低带宽 16 流，不拉 32')
  assert.equal(videoReqs[0].headers.referer, 'https://www.bilibili.com/')
  assert.ok(/^bytes=0-\d+$/.test(videoReqs[0].headers.range))
  assert.equal(fake.requests.some((r) => r.pathname.includes('video-30080-1-32')), false)
  assert.equal(ff.calls.length, 2)
  for (const [i, call] of ff.calls.entries()) {
    const args = call.args
    assert.equal(args[args.indexOf('-ss') + 1], String([188, 565][i]))
    assert.ok(args[args.indexOf('-i') + 1].endsWith('video.mp4'))
    assert.equal(args[args.indexOf('-frames:v') + 1], '1')
    assert.equal(args[args.indexOf('-f') + 1], 'image2pipe')
    assert.equal(args.at(-1), 'pipe:1')
    assert.ok(call.opts && Number.isFinite(call.opts.timeoutMs) && call.opts.timeoutMs > 0)
  }
})

test('captureFrames：本地只下了开头一段，后面的时间点抽不出时改让 ffmpeg 直接按时间去 CDN 取（只许 https、带 Referer）', async () => {
  const calls = []
  const ff = {
    calls,
    async run(args) {
      calls.push([...args])
      const input = args[args.indexOf('-i') + 1]
      // 本地文件只够前 100 秒
      if (input.endsWith('video.mp4') && Number(args[args.indexOf('-ss') + 1]) > 100) return { stdout: Buffer.alloc(0) }
      return { stdout: jpegBytes('f' + args[args.indexOf('-ss') + 1]) }
    },
  }
  const { biliRead } = reader({}, { ffmpeg: ff })
  const got = await biliRead.captureFrames('BV1xx411c7mD', { count: 2, seconds: [30, 600] })
  assert.deepEqual(got.shots.map((s) => s.second), [30, 600])
  const remote = calls.filter((a) => /^https:\/\//.test(a[a.indexOf('-i') + 1]))
  assert.equal(remote.length, 1, '只有抽不出的那一帧才远程取')
  assert.equal(remote[0][remote[0].indexOf('-ss') + 1], '600')
  assert.equal(remote[0][remote[0].indexOf('-protocol_whitelist') + 1], 'https,tls,tcp')
  assert.ok(remote[0][remote[0].indexOf('-headers') + 1].includes('Referer: https://www.bilibili.com/'))
})

test('captureFrames：经 biliRequest 带登录取 playurl（signed:true），seconds 选项去重/取整/截断', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const ff = fakeFfmpeg()
  const req = recordingRequest((path) => {
    if (path === '/x/player/wbi/playurl') return { code: 0, data: fixture('playurl.json').data }
    return { code: -404, message: '啥都木有' }
  })
  const { fake, biliRead } = reader({}, { bili, config: { accountUid: '1001' }, biliRequest: req.fn, ffmpeg: ff })
  const got = await biliRead.captureFrames({ bvid: 'BV1xx411c7mD', part: 2 }, { count: 3, seconds: [12, 34.9, 12, 500, 600] })
  assert.deepEqual(got.shots.map((s) => s.second), [12, 34, 500])
  assert.equal(req.calls.length, 1)
  assert.equal(req.calls[0].path, '/x/player/wbi/playurl')
  assert.equal(req.calls[0].params.cid, 222)
  assert.deepEqual(req.calls[0].opts, { signed: true, method: 'GET' })
  assert.equal(callsTo(fake, '/x/player/wbi/playurl').length, 0, '带凭据成功后不再匿名请求公开 playurl')
})

test('captureFrames：playurl 失败 → 回退 videoshot 雪碧图按 cell 裁切（sheet/x/y/实际秒）', async () => {
  const ff = fakeFfmpeg()
  const { fake, biliRead } = reader({
    '/x/player/wbi/playurl': () => fixture('error-ratelimit.json'),
  }, { ffmpeg: ff })
  const got = await biliRead.captureFrames('BV1xx411c7mD', { count: 3, seconds: [15, 60, 135] })
  assert.equal(got.source, 'videoshot')
  assert.equal(got.reason, undefined)
  assert.deepEqual(got.shots.map((s) => s.second), [10, 60, 130], 'second 为雪碧图实际预览时间 times[cell]')
  assert.equal(got.shots.length, 3)
  for (const shot of got.shots) assert.deepEqual([...shot.data.subarray(0, 3)], [0xff, 0xd8, 0xff])
  const sheetReqs = fake.requests.filter((r) => r.origin === 'https://i0.hdslb.com')
  assert.deepEqual(sheetReqs.map((r) => r.pathname), ['/bfs/videoshot/sheet-0.jpg', '/bfs/videoshot/sheet-1.jpg'])
  for (const r of sheetReqs) assert.equal(r.headers.referer, 'https://www.bilibili.com/')
  assert.equal(ff.calls.length, 3)
  const crops = ff.calls.map((c) => c.args[c.args.indexOf('-vf') + 1])
  assert.deepEqual(crops, ['crop=160:90:0:0', 'crop=160:90:160:90', 'crop=160:90:0:0'])
  assert.ok(ff.calls[0].args.includes('mjpeg'))
  assert.equal(ff.calls[0].args[ff.calls[0].args.indexOf('-i') + 1].endsWith('preview-0.jpg'), true)
  assert.equal(ff.calls[2].args[ff.calls[2].args.indexOf('-i') + 1].endsWith('preview-1.jpg'), true)
})

test('captureFrames：登录/风控/详情失败 → 返回 {shots:[],reason}，绝不抛', async () => {
  const ff = fakeFfmpeg()
  const bili = fakeBili({ accounts: ['1001'] })
  const loginReq = recordingRequest(() => ({ code: -101, message: '账号未登录' }))
  const { biliRead, fake } = reader({
    '/x/player/wbi/playurl': () => fixture('error-auth.json'),
    '/x/player/videoshot': () => fixture('error-auth.json'),
  }, { bili, biliRequest: loginReq.fn, ffmpeg: ff })
  const got = await biliRead.captureFrames('BV1xx411c7mD', { count: 1 })
  assert.deepEqual(got.shots, [])
  assert.equal(got.reason, 'login')
  assert.equal(callsTo(fake, '/x/player/wbi/v2').length, 0)

  const broken = reader({ '/x/web-interface/view': () => new Error('boom') }, { ffmpeg: ff })
  const got2 = await broken.biliRead.captureFrames('BV1xx411c7mD', { count: 1 })
  assert.deepEqual(got2.shots, [])
  assert.equal(got2.reason, 'no-stream')

  const badInput = reader({}, { ffmpeg: ff })
  const got3 = await badInput.biliRead.captureFrames({ bvid: 'BV123' }, { count: 1 })
  assert.deepEqual(got3.shots, [])
  assert.equal(got3.reason, 'no-stream')

  const rl = reader({ '/x/player/wbi/playurl': () => fixture('error-ratelimit.json'), '/x/player/videoshot': () => fixture('error-ratelimit.json') }, { ffmpeg: ff })
  const got4 = await rl.biliRead.captureFrames('BV1xx411c7mD', { count: 1 })
  assert.equal(got4.reason, 'rate-limit')
})

test('captureFrames：视频流下载失败/无帧/ffmpeg 失败才回退；ffmpeg 失败且无预览 → no-frame（不抛）', async () => {
  const ff = fakeFfmpeg()
  const dlFail = reader({
    'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/16/video-30080-1-16.m4s': () => ({ __status: 503 }),
  }, { ffmpeg: ff })
  const got = await dlFail.biliRead.captureFrames('BV1xx411c7mD', { count: 1, seconds: [15] })
  assert.equal(got.source, 'videoshot')
  assert.equal(got.shots.length, 1)
  assert.equal(dlFail.fake.requests.some((r) => r.pathname === '/x/player/videoshot'), true, '流失败后应请求 videoshot')

  const badStdout = fakeFfmpeg({ stdout: Buffer.from('not-a-jpeg') })
  const noFrame = reader({
    '/x/player/wbi/playurl': () => fixture('error-auth.json'),
    '/x/player/videoshot': () => ({ code: 0, data: {} }),
  }, { ffmpeg: badStdout })
  const got2 = await noFrame.biliRead.captureFrames('BV1xx411c7mD', { count: 1, seconds: [15] })
  assert.deepEqual(got2.shots, [])
  assert.equal(got2.reason, 'login', '保留 playurl 的失败原因')

  const throwing = fakeFfmpeg({ failOn: '-ss' })
  const bothFail = reader({
    '/x/player/videoshot': () => ({ code: 0, data: { img_x_len: 0, img_y_len: 0, img_x_size: 0, img_y_size: 0, index: [], image: [] } }),
  }, { ffmpeg: throwing })
  const got3 = await bothFail.biliRead.captureFrames('BV1xx411c7mD', { count: 1, seconds: [15] })
  assert.deepEqual(got3.shots, [])
  assert.equal(got3.reason, 'no-frame')

  // count 边界：0 → 1 次；100 → 最多 72 张
  const few = reader({}, { ffmpeg: fakeFfmpeg() })
  await few.biliRead.captureFrames('BV1xx411c7mD', { count: 0 })
  assert.equal(callsTo(few.fake, '/x/player/wbi/playurl').length, 1)
  const ff6 = fakeFfmpeg()
  const many = reader({}, { ffmpeg: ff6 })
  const got6 = await many.biliRead.captureFrames('BV1xx411c7mD', { count: 100 })
  assert.ok(got6.shots.length <= 72)
  assert.ok(ff6.calls.length <= 72)
})

test('audio：最低带宽 DASH 音频流 + Referer/Range 下载 buffer；download:false 只返回 url+headers', async () => {
  const { fake, biliRead } = reader()
  const got = await biliRead.audio('BV1xx411c7mD')
  assert.equal(got.url, 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/audio-30216.m4s')
  assert.equal(got.headers.Referer, 'https://www.bilibili.com/')
  assert.ok(/Mozilla/.test(got.headers['User-Agent']))
  assert.ok(Buffer.isBuffer(got.buffer))
  assert.equal(got.buffer.toString(), mp4Bytes('audio-30216').toString())
  assert.equal(got.container, 'mp4')
  assert.equal(got.reason, undefined)
  const audioReqs = fake.requests.filter((r) => r.pathname.includes('audio-'))
  assert.equal(audioReqs.length, 1)
  assert.equal(audioReqs[0].pathname, '/upgcxcode/audio-30216.m4s', '选最低带宽 64000，不拉 128000')
  assert.equal(audioReqs[0].headers.referer, 'https://www.bilibili.com/')
  assert.ok(/^bytes=0-\d+$/.test(audioReqs[0].headers.range))
  assert.equal(fake.requests.some((r) => r.pathname.includes('audio-30232')), false)
  const play = callsTo(fake, '/x/player/wbi/playurl')[0]
  assert.equal(play.params.fnval, '16')
  assert.ok(play.params.w_rid)
})

test('audio：download:false；下载失败保留 url+headers+reason；playurl 失败 → reason 登录；不抛', async () => {
  const noDl = reader()
  const got0 = await noDl.biliRead.audio('BV1xx411c7mD', { download: false })
  assert.equal(got0.url.includes('audio-30216'), true)
  assert.equal(got0.buffer, undefined)
  assert.equal(noDl.fake.requests.some((r) => r.pathname.includes('audio-')), false)

  const dlFail = reader({
    'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/audio-30216.m4s': () => ({ __status: 503 }),
  })
  const got1 = await dlFail.biliRead.audio('BV1xx411c7mD')
  assert.equal(got1.url.includes('audio-30216'), true)
  assert.equal(got1.headers.Referer, 'https://www.bilibili.com/')
  assert.equal(got1.buffer, undefined)
  assert.equal(typeof got1.reason, 'string')

  const login = reader({ '/x/player/wbi/playurl': () => fixture('error-auth.json') })
  const got2 = await login.biliRead.audio('BV1xx411c7mD')
  assert.equal(got2.reason, 'login')
  assert.equal(got2.url, undefined)

  const noAudio = reader({ '/x/player/wbi/playurl': () => ({ code: 0, data: { dash: { video: [{ baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/v.m4s', bandwidth: 1000 }] } } }) })
  const got3 = await noAudio.biliRead.audio('BV1xx411c7mD')
  assert.equal(got3.reason, 'no-stream')

  const badInput = await reader().biliRead.audio({ bvid: 'BV123' })
  assert.equal(typeof badInput.reason, 'string')
  assert.equal(badInput.url, undefined)
})

// ---------- 关注动态 / 动态详情 / 通知（只读） ----------

test('followedDynamics / userDynamics / dynamicDetail：SDK 只读 internal 动作与归一化', async () => {
  const bili = fakeBili({
    accounts: ['1001'],
    handlers: {
      internal: (action, params) => {
        if (action === 'getAllFollowedDynamics') return fixture('dynamics-followed.json')
        if (action === 'getPersonalDynamics') return fixture('user-dynamics.json')
        if (action === 'getDynamicDetail') return fixture('dynamic-detail.json')
        return undefined
      },
    },
  })
  const { biliRead } = reader({}, { bili })
  const feed = await biliRead.followedDynamics()
  assert.equal(feed.length, 2)
  assert.equal(feed[0].id, '900001')
  assert.equal(feed[0].authorName, '测试UP主')
  assert.equal(feed[0].text, '关注动态一')
  assert.equal(feed[0].video.bvid, 'BV1xx411c7mD')
  assert.equal(feed[0].video.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(feed[0].publishedAt, 1700002000000)
  assert.equal(feed[0].url, 'https://t.bilibili.com/900001')
  assert.deepEqual(feed[1].images, ['https://i0.hdslb.com/bfs/archive/d1.jpg', 'https://i0.hdslb.com/bfs/archive/d2.jpg'])
  const one = await biliRead.followedDynamics({ limit: 1 })
  assert.equal(one.length, 1)
  assert.deepEqual(bili.calls[0], ['internal', '1001', 'getAllFollowedDynamics', { offset: '', updateBaseline: false }])

  const space = await biliRead.userDynamics(20001)
  assert.equal(space.length, 1)
  assert.equal(space[0].id, '900003')
  assert.equal(space[0].text, 'opus 摘要文本')
  assert.deepEqual(space[0].images, ['https://i0.hdslb.com/bfs/archive/opus1.jpg'])
  const call = bili.calls.find((c) => c[2] === 'getPersonalDynamics')
  assert.deepEqual(call, ['internal', '1001', 'getPersonalDynamics', { uid: '20001', offset: '' }])

  const detail = await biliRead.dynamicDetail('900001')
  assert.equal(detail.id, '900001')
  assert.equal(detail.video.bvid, 'BV1xx411c7mD')
  const call2 = bili.calls.find((c) => c[2] === 'getDynamicDetail')
  assert.deepEqual(call2, ['internal', '1001', 'getDynamicDetail', { dynamicId: '900001' }])
  await expectFish(biliRead.dynamicDetail('bad'), 'INVALID_INPUT')
  for (const c of bili.calls) assert.ok(c[0] === 'internal' && ['getAllFollowedDynamics', 'getPersonalDynamics', 'getDynamicDetail'].includes(c[2]))
})

test('userDynamics：SDK 吞错返回 [] 时用带凭据公开动态接口兜底（区分真无动态）', async () => {
  const bili = fakeBili({ accounts: ['1001'], handlers: { internal: () => [] } })
  const req = recordingRequest((path) => {
    if (path === '/x/polymer/web-dynamic/v1/feed/space') return { code: 0, data: { items: fixture('dynamics-followed.json') } }
    return { code: -404, message: '啥都木有' }
  })
  const { biliRead } = reader({}, { bili, config: { accountUid: '1001' }, biliRequest: req.fn })
  const list = await biliRead.userDynamics(20001)
  assert.equal(list.length, 2)
  assert.equal(req.calls[0].path, '/x/polymer/web-dynamic/v1/feed/space')
  assert.equal(req.calls[0].params.host_mid, '20001')
})

test('notifications：at 流摊平行内 items、游标/更多；reply 流游标参数与 bvid 兜底', async () => {
  const bili = fakeBili({ accounts: ['1001', '1002'] })
  const req = recordingRequest((path) => {
    if (path === '/x/msgfeed/at') return { code: 0, data: fixture('msgfeed-at.json').data }
    if (path === '/x/msgfeed/reply') return { code: 0, data: fixture('msgfeed-reply.json').data }
    if (path === '/x/msgfeed/unread') return { code: 0, data: fixture('unread.json').data }
    return { code: -404, message: '啥都木有' }
  })
  const { biliRead } = reader({}, { bili, config: { accountUid: '1002' }, biliRequest: req.fn })
  const at = await biliRead.notifications('at')
  assert.equal(at.kind, 'notifications')
  assert.equal(at.feed, 'at')
  assert.equal(at.items.length, 2)
  assert.equal(at.hasMore, true)
  assert.deepEqual(at.cursor, { isEnd: false, id: '123456', time: 1700005000 })
  const first = at.items[0]
  assert.equal(first.type, 'reply')
  assert.equal(first.businessId, 1)
  assert.equal(first.subjectId, '100001')
  assert.equal(first.sourceId, '9102')
  assert.equal(first.rootId, '9101')
  assert.equal(first.bvid, 'BV1xx411c7mD')
  assert.equal(first.url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(first.sourceContent, '有人@了你')
  assert.deepEqual(first.atUsers, [{ mid: '50002', name: '小明' }])
  assert.equal(first.atTime, 1700005000000)
  assert.equal(first.replyTime, 1700005000000)
  assert.equal(at.items[1].bvid, '', 'opus 通知不伪造 BV')
  assert.equal(at.items[1].url, '')
  assert.equal(req.calls[0].path, '/x/msgfeed/at')
  assert.deepEqual(req.calls[0].params, { platform: 'web', mobi_app: 'web', build: 0 })
  assert.deepEqual(req.calls[0].opts, { signed: false, method: 'GET' })

  const reply = await biliRead.notifications('reply', { cursor: { id: '654321', time: 1700004000 } })
  assert.equal(reply.items.length, 2)
  assert.equal(reply.hasMore, false)
  assert.deepEqual(reply.cursor, { isEnd: true, id: '654321', time: 1700004000 })
  assert.equal(reply.items[0].bvid, 'BV1xx411c7mD')
  assert.equal(reply.items[0].title, '视频标题')
  assert.equal(reply.items[0].targetReplyContent, '原评论')
  assert.equal(reply.items[1].bvid, 'BV1Ab411c7mE', 'uri 无 BV 时用 item.bvid')
  assert.equal(reply.items[1].url, 'https://www.bilibili.com/video/BV1Ab411c7mE')
  assert.equal(reply.items[1].replyTime, 1700003900000)
  const reqReply = req.calls.find((c) => c.path === '/x/msgfeed/reply')
  assert.equal(reqReply.params.id, '654321')
  assert.equal(reqReply.params.reply_time, 1700004000)
  assert.equal(reqReply.params.at_time, undefined)

  const unread = await biliRead.unreadNotifications()
  assert.deepEqual({ at: unread.at, reply: unread.reply, like: unread.like, chat: unread.chat, system: unread.system }, { at: 2, reply: 3, like: 5, chat: 1, system: 0 })
  assert.equal(req.calls.find((c) => c.path === '/x/msgfeed/unread').opts.signed, false)
})

test('notifications：未登录/无钩子 → auth；非法 feed → INVALID_INPUT；空流与 -101', async () => {
  const bili = fakeBili({ accounts: ['1001'] })
  const noHook = reader({}, { bili })
  await expectPlatform(noHook.biliRead.notifications('at'), 'auth')
  await expectPlatform(noHook.biliRead.unreadNotifications(), 'auth')
  await expectFish(noHook.biliRead.notifications('like'), 'INVALID_INPUT')

  const req = recordingRequest(() => ({ code: 0, data: fixture('msgfeed-empty.json').data }))
  const empty = reader({}, { bili, biliRequest: req.fn })
  const got = await empty.biliRead.notifications('at')
  assert.deepEqual(got.items, [])
  assert.equal(got.hasMore, false)
  assert.deepEqual(got.cursor, { isEnd: true, id: '0', time: 0 })

  const authReq = recordingRequest(() => ({ code: -101, message: '账号未登录' }))
  const au = reader({}, { bili, biliRequest: authReq.fn })
  await expectPlatform(au.biliRead.notifications('at'), 'auth')

  const noAccount = reader({}, { bili: fakeBili({ accounts: [] }), biliRequest: req.fn })
  await expectPlatform(noAccount.biliRead.notifications('at'), 'auth')
})

// ---------- 8. isPublic / 错误归一 / 安全 ----------

test('isPublic：真实 B 站 state 口径（0 开放；-4/-40/其他非 0 → false）与付费/充电专属', () => {
  const br = createBiliRead({})
  // 真实字段正向：state === 0（view / popular 同规则；来源 bili.md 与 bilibili-API-collect video/info）
  assert.equal(br.isPublic({ state: 0 }), true)
  assert.equal(br.isPublic({ state: 0, title: '标题', owner: { name: 'UP' } }), true)
  assert.equal(br.isPublic({ state: '0' }), true, '数字串 0 也接受')
  // state 负数（-4 待审/锁定、-40 定时发布、删除等）或其他非 0 → false
  for (const state of [-4, -40, -1, -2, -404, 1, 2]) {
    assert.equal(br.isPublic({ state, title: '标题', owner: { name: 'UP' } }), false, `state=${state}`)
  }
  // 付费/充电专属：即便 state===0 也 false
  assert.equal(br.isPublic({ state: 0, is_upower_exclusive: true }), false)
  assert.equal(br.isPublic({ state: 0, rights: { pay: 1 } }), false)
  assert.equal(br.isPublic({ state: 0, rights: { pay: '1' } }), false)
  assert.equal(br.isPublic({ state: 0, rights: { ugc_pay: 1 } }), false)
  assert.equal(br.isPublic({ state: 0, is_chargeable_season: true }), false)
  assert.equal(br.isPublic({ state: 0, is_upower_exclusive: false, rights: { pay: 0, ugc_pay: 0 } }), true, '非付费标记不影响 state 0')
  // 显式否定 / state 非 0 优先于兼容正向
  assert.equal(br.isPublic({ state: 0, public: false }), false)
  assert.equal(br.isPublic({ state: 0, isPublic: false }), false)
  assert.equal(br.isPublic({ state: 0, visibility: 'private' }), false)
  assert.equal(br.isPublic({ state: 0, rights: { isPublic: false } }), false)
  assert.equal(br.isPublic({ state: -40, public: true }), false)
  assert.equal(br.isPublic({ state: -4, visibility: 'public' }), false)
  // getter 抛错 → false
  assert.equal(br.isPublic({ get state() { throw new Error('boom') } }), false)
  assert.equal(br.isPublic({ get rights() { throw new Error('boom') } }), false)
  // 真实 view 夹具带 state:0 → true；删掉 state 且无显式字段 → false（不编造）
  assert.equal(isPublic(fixture('view-multi.json').data), true)
  assert.equal(isPublic({ ...fixture('view-multi.json').data, state: undefined }), false)
  assert.deepEqual(new Set(BILI_READ_KINDS), new Set(['auth', 'verify', 'restricted', 'rate_limit', 'unavailable', 'unsupported', 'timeout', 'unknown']))
})

test('isPublic：兼容显式字段（public/isPublic/visibility/rights.isPublic）保留；缺失/否定/异常 → false', () => {
  const br = createBiliRead({})
  assert.equal(br.isPublic({ title: '标题', owner: { name: 'UP' } }), false)
  assert.equal(br.isPublic({ bvid: 'BV1xx411c7mD', aid: 100001, pages: [{ cid: 1 }] }), false)
  for (const bad of [null, undefined, {}, [], 'public', 1, true, { public: false }, { public: 'true' }, { public: 1 }, { isPublic: 'yes' }, { isPublic: 1 }, { visibility: 'private' }, { visibility: 'friends' }, { rights: { isPublic: false } }, { rights: {} }, { state: 'abc' }, { state: null }, { state: '' }, { state: true }]) {
    assert.equal(br.isPublic(bad), false, JSON.stringify(bad))
  }
  // 兼容旧假设字段（显式正向）
  assert.equal(br.isPublic({ public: true }), true)
  assert.equal(br.isPublic({ isPublic: true }), true)
  assert.equal(br.isPublic({ visibility: 'public' }), true)
  assert.equal(br.isPublic({ rights: { isPublic: true } }), true)
  // 矛盾/显式否定优先
  assert.equal(br.isPublic({ public: true, visibility: 'private' }), false)
  assert.equal(br.isPublic({ public: true, rights: { isPublic: false } }), false)
  assert.equal(br.isPublic({ isPublic: true, visibility: 'friends' }), false)
  assert.equal(br.isPublic({ get public() { throw new Error('boom') } }), false)
  // 无 state 时兼容字段仍生效（旧夹具/旧响应）
  assert.equal(isPublic({ ...fixture('view-multi.json').data, state: undefined, public: true }), true)
})

test('publicOfCandidate：无 state/无显式字段 → null（未知）；有 state 或显式字段 → boolean', () => {
  assert.equal(publicOfCandidate({ aid: 1, title: 't', owner: { name: 'u' } }), null)
  assert.equal(publicOfCandidate({ aid: 1, state: 0 }), true)
  assert.equal(publicOfCandidate({ aid: 1, state: -4 }), false)
  assert.equal(publicOfCandidate({ aid: 1, state: -40 }), false)
  assert.equal(publicOfCandidate({ aid: 1, state: 0, is_upower_exclusive: true }), false)
  assert.equal(publicOfCandidate({ aid: 1, state: 0, rights: { pay: 1 } }), false)
  assert.equal(publicOfCandidate({ aid: 1, state: 0, rights: { ugc_pay: 1 } }), false)
  assert.equal(publicOfCandidate({ aid: 1, state: 0, is_chargeable_season: true }), false)
  assert.equal(publicOfCandidate({ aid: 1, public: false }), false)
  assert.equal(publicOfCandidate({ aid: 1, public: true }), true)
  assert.equal(publicOfCandidate({ aid: 1, is_chargeable_season: false }), null, 'false 的付费标记不是公开性证据')
  assert.equal(publicOfCandidate({ aid: 1, rights: { pay: 0 } }), null)
  assert.equal(publicOfCandidate(null), null)
  assert.equal(publicOfCandidate([]), null)
  assert.equal(publicOfCandidate('x'), null)
})

test('videoDetail：真实 state / 付费专属 夹具逐项判定（state 0 / -4 / -40 / 充电专属 / 付费 / UGC 付费 / 充电合集）', async () => {
  const cases = [
    ['view-multi.json', true, 0],
    ['view-single.json', true, 0],
    ['view-av.json', true, 0],
    ['view-state-negative.json', false, -4],
    ['view-state-scheduled.json', false, -40],
    ['view-upower.json', false, 0],
    ['view-pay.json', false, 0],
    ['view-ugc-pay.json', false, 0],
    ['view-season.json', false, 0],
  ]
  for (const [file, expected, state] of cases) {
    const { biliRead, fake } = reader({ '/x/web-interface/view': () => fixture(file) })
    const d = await biliRead.videoDetail('BV1xx411c7mD')
    assert.equal(d.public, expected, file)
    assert.equal(d.state, state, file)
    assert.equal(fake.requests.length, 1)
    assert.equal(fake.requests[0].pathname, '/x/web-interface/view')
  }
  // state -4 但带兼容 public:true → 仍 false（state 非 0 优先）
  const neg = fixture('view-state-negative.json').data
  const forced = reader({ '/x/web-interface/view': () => ({ code: 0, message: '0', data: { ...neg, public: true } }) })
  assert.equal((await forced.biliRead.videoDetail('BV1xx411c7mD')).public, false)
  // state 0 但显式否定 → false
  const base = fixture('view-multi.json').data
  const denied = reader({ '/x/web-interface/view': () => ({ code: 0, message: '0', data: { ...base, rights: { isPublic: false } } }) })
  assert.equal((await denied.biliRead.videoDetail('BV1xx411c7mD')).public, false)
})

test('popular：热门列表项按 state 同规则；缺 state 的热门项 public=null（未知）', async () => {
  const { biliRead } = reader({ '/x/web-interface/popular': () => fixture('popular-mixed.json') })
  const list = await biliRead.hot({ limit: 10 })
  assert.equal(list.length, 5)
  assert.deepEqual(list.map((c) => c.public), [true, false, false, false, null])
  assert.deepEqual(list.map((c) => c.state), [0, -4, -40, 0, undefined])
  for (const c of list) assertCandidateShape(c)
})

test('search：搜索结果项没有 state → 候选 public 为 null（未知，交给 W8 按详情判定），不设 false', async () => {
  assert.ok(fixture('search.json').data.result.every((it) => !Object.prototype.hasOwnProperty.call(it, 'state')))
  const { biliRead } = reader()
  const list = await biliRead.search('鱼 游记', { limit: 2 })
  assert.equal(list.length, 2)
  for (const c of list) {
    assert.equal(c.public, null)
    assert.equal(c.state, undefined)
  }
})

test('userVideos：无 state 的空间列表项 public=null（未知）；若带 state 则按 isPublic', async () => {
  const { biliRead } = reader()
  const list = await biliRead.userVideos(20001)
  for (const c of list) assert.equal(c.public, null)
  const withState = fixture('space-videos.json')
  withState.data.list.vlist[0].state = 0
  withState.data.list.vlist[1].state = -4
  const r2 = reader({ '/x/space/wbi/arc/search': () => withState })
  const l2 = await r2.biliRead.userVideos(20001)
  assert.deepEqual(l2.map((c) => c.public), [true, false])
})

test('CDN 白名单：akamaized.net（海外 CDN）纳入；相似伪域/端口/凭据拒绝；字幕/截帧/音频可走 akamaized 主机', async () => {
  assert.equal(mediaUrl('https://upos-hz-mirrorakam.akamaized.net/upgcxcode/16/video-1.m4s'), 'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/16/video-1.m4s')
  assert.equal(mediaUrl('http://upos-hz-mirrorakam.akamaized.net/a.m4s'), 'https://upos-hz-mirrorakam.akamaized.net/a.m4s')
  assert.equal(mediaUrl('https://upos-hz-mirrorakam.akamaized.net:8443/a.m4s'), '')
  assert.equal(mediaUrl('https://evilakamaized.net/a.m4s'), '')
  assert.equal(mediaUrl('https://akamaized.net.evil.com/a.m4s'), '')
  assert.equal(mediaUrl('https://user:pass@upos-hz-mirrorakam.akamaized.net/a.m4s'), '')

  const AKAM = 'https://upos-hz-mirrorakam.akamaized.net'
  const AK_VIDEO = AKAM + '/upgcxcode/16/video-30080-1-16.m4s'
  const AK_AUDIO = AKAM + '/upgcxcode/audio-30216.m4s'
  const AK_SUB = AKAM + '/bfs/subtitle/human-zh.json'
  // 字幕 JSON 在 akamaized 主机
  const bili = fakeBili({ accounts: ['1001'] })
  const subData = fixture('player-subtitles.json').data
  subData.subtitle.subtitles = [{ lan: 'zh-CN', lan_doc: '中文（简体）', is_lock: 0, subtitle_url: AK_SUB, ai_type: 0 }]
  const req = recordingRequest(() => ({ code: 0, data: subData }))
  const sub = reader({ [AK_SUB]: () => fixture('subtitle-human.json') }, { bili, biliRequest: req.fn })
  const gotSub = await sub.biliRead.subtitles('BV1xx411c7mD')
  assert.equal(gotSub.text, '大家好\n欢迎来到鱼游记')
  assert.equal(sub.fake.requests.some((r) => r.origin === AKAM), true)
  // playurl 的最低带宽视频/音频流在 akamaized 主机
  const play = structuredClone(fixture('playurl.json').data)
  play.dash.video[1].baseUrl = AK_VIDEO
  play.dash.audio[1].baseUrl = AK_AUDIO
  const ff = fakeFfmpeg()
  const ak = reader({
    '/x/player/wbi/playurl': () => ({ code: 0, data: play }),
    [AK_VIDEO]: () => ({ __binary: mp4Bytes('ak-video') }),
    [AK_AUDIO]: () => ({ __binary: mp4Bytes('ak-audio') }),
  }, { ffmpeg: ff })
  const frames = await ak.biliRead.captureFrames('BV1xx411c7mD', { count: 1, seconds: [10] })
  assert.equal(frames.source, 'playurl')
  assert.equal(frames.shots.length, 1)
  const a = await ak.biliRead.audio('BV1xx411c7mD')
  assert.equal(a.url, AK_AUDIO)
  assert.equal(a.buffer.toString(), mp4Bytes('ak-audio').toString())
  const akReqs = ak.fake.requests.filter((r) => r.origin === AKAM)
  assert.deepEqual(akReqs.map((r) => r.pathname), ['/upgcxcode/16/video-30080-1-16.m4s', '/upgcxcode/audio-30216.m4s'])
  for (const r of akReqs) assert.equal(r.headers.referer, 'https://www.bilibili.com/')
})

test('错误归一：HTTP 状态 / 业务码 / 网络异常 / 超时 / 非法 JSON / 未知信封 全部 PlatformError', async () => {
  const cases = [
    [{ '/x/web-interface/view': () => ({ __status: 412 }) }, 'verify'],
    [{ '/x/web-interface/view': () => ({ __status: 429 }) }, 'rate_limit'],
    [{ '/x/web-interface/view': () => ({ __status: 403 }) }, 'restricted'],
    [{ '/x/web-interface/view': () => ({ __status: 500 }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => ({ __status: 404 }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => ({ __status: 200, __text: '<html>not json</html>' }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => ({ result: 'no code' }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => ({ code: -799, message: '请求过于频繁' }) }, 'rate_limit'],
    [{ '/x/web-interface/view': () => ({ code: -352, message: '风控校验失败' }) }, 'verify'],
    [{ '/x/web-interface/view': () => ({ code: -101, message: '账号未登录' }) }, 'auth'],
    [{ '/x/web-interface/view': () => ({ code: -404, message: '啥都木有' }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => ({ code: 62012, message: '仅UP主自己可见' }) }, 'restricted'],
    [{ '/x/web-interface/view': () => ({ code: -403, message: '访问权限不足' }) }, 'restricted'],
    [{ '/x/web-interface/view': () => ({ code: -400, message: '请求错误' }) }, 'unavailable'],
    [{ '/x/web-interface/view': () => new Error('connect ECONNREFUSED https://api.bilibili.com/x/web-interface/view?cookie=SESSDATA%3Dsecret') }, 'unavailable'],
  ]
  for (const [overrides, kind] of cases) {
    const { biliRead } = reader(overrides)
    await expectPlatform(biliRead.videoDetail('BV1xx411c7mD'), kind)
  }
  const slow = reader({ '/x/web-interface/view': () => ({ __hang: true }) }, { timeoutMs: 25 })
  await expectPlatform(slow.biliRead.videoDetail('BV1xx411c7mD'), 'timeout')
})

test('安全：所有公开请求不带 cookie/Authorization，referer 为 B 站，redirect=error；错误不泄露参数', async () => {
  const { fake, biliRead } = reader()
  await biliRead.hot()
  await biliRead.search('敏感关键词 abc')
  await biliRead.videoDetail('BV1xx411c7mD')
  await biliRead.userProfile(20001)
  await biliRead.userVideos(20001)
  await biliRead.comments('BV1xx411c7mD', { limit: 2 })
  await biliRead.thread('BV1xx411c7mD', '9101', { limit: 2 })
  assert.ok(fake.requests.length >= 9)
  for (const r of fake.requests) {
    assert.equal(r.headers.cookie, undefined, r.url)
    assert.equal(r.headers.authorization, undefined, r.url)
    assert.equal(r.headers.referer, 'https://www.bilibili.com/', r.url)
    assert.ok(/Mozilla/.test(r.headers['user-agent'] || ''), r.url)
    if (r.origin === 'https://api.bilibili.com') assert.equal(r.redirect, 'error', r.pathname)
    assert.equal(r.method, 'GET')
    assert.equal(r.url.includes('secret'), false)
  }
  // 错误信息不包含请求 URL、参数或 cookie
  const err = await reader({ '/x/web-interface/wbi/search/type': () => ({ code: -799, message: 'SESSDATA=cookie-secret https://api.bilibili.com/x?keyword=secret' }) })
    .biliRead.search('query-secret-token').then(() => null, (e) => e)
  assert.ok(err instanceof PlatformError)
  expectChineseShort(err.message)
  const dump = JSON.stringify([err.message, err.details, err.stack?.split('\n')[0]])
  assert.equal(/query-secret-token|cookie-secret|SESSDATA|api\.bilibili\.com/i.test(dump), false)
})

test('adapter 暴露骨架方法 + 追加只读方法；构造期不读网络/磁盘，默认 fetch 惰性调用', () => {
  const br = createBiliRead({})
  for (const name of ['resolveInput', 'hot', 'search', 'videoDetail', 'partDetail', 'userProfile', 'userVideos', 'followings', 'subtitles', 'comments', 'isPublic', 'captureFrames', 'audio', 'thread', 'commentReplies', 'followedDynamics', 'userDynamics', 'dynamicDetail', 'notifications', 'unreadNotifications']) {
    assert.equal(typeof br[name], 'function', name)
  }
  // 注入的 fetch 只在调用时使用；构造 createBiliRead({fetch}) 不会立即请求
  let calls = 0
  createBiliRead({ fetch: async () => { calls += 1; throw new Error('not expected') } })
  assert.equal(calls, 0)
  assert.equal(parseCount('3.4亿'), 340000000)
  assert.equal(parseCount('--'), 0)
  assert.equal(parseDuration('1:02:03'), 3723)
  assert.equal(parseDuration('02:05'), 125)
  assert.equal(parseDuration(90), 90)
  assert.equal(mediaUrl('javascript:alert(1)'), '')
  assert.equal(mediaUrl('https://evil.com/a.jpg'), '')
  assert.equal(mediaUrl('//i0.hdslb.com/a.jpg'), 'https://i0.hdslb.com/a.jpg')
})
