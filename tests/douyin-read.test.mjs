/**
 * W6 抖音只读适配离线测试（归属：tests/douyin-read.test.mjs）。
 * 不联网、不读真实 cookie、不登录：平台响应全部来自 tests/fixtures/douyin/** 的固定夹具
 * （按调研文档字段构造，见该目录 README.md），浏览器由本文件内的假 PlatformPage 驱动。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createDouyinRead, classifyApiRaw, API_FETCH_TIMEOUT_MS } from '../lib/adapters/douyin-read.mjs'
import { FishError, PlatformError, ERROR_CODES } from '../lib/core/errors.mjs'
import { API, frameSeekScript } from '../lib/adapters/douyin/selectors.mjs'
import {
  canonicalVideoUrl, isSecUidLike, normalizeVideoId, parseDouyinUrl, playableMediaUrl,
  resolveInput, resolveUserTarget, resolveVideoTarget,
} from '../lib/adapters/douyin/url.mjs'
import { collapsedText, decodeEntities, linesOf, parseHtml, query, queryAll } from '../lib/adapters/douyin/html.mjs'
import { normalizeAweme, parseDetailHtml, parseSearchHtml, parseShareMedia } from '../lib/adapters/douyin/parse.mjs'
import { fakeClock, fakePlatformAccounts } from './helpers/fakes.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const FIX = join(HERE, 'fixtures', 'douyin')
const fixture = (name) => readFileSync(join(FIX, name), 'utf8')
const fixtureJson = (name) => JSON.parse(fixture(name))

const VIDEO_ID = '7300000000000000001'
const OTHER_ID = '7300000000000000002'
const EMBED_ID = '7300000000000000099'
const SEC_UID = 'MS4wLjABAAAAfixtureAuthorSecUid0001'
const VIDEO_URL = `https://www.douyin.com/video/${VIDEO_ID}`
const USER_URL = `https://www.douyin.com/user/${SEC_UID}`
const JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0xff, 0xd9]).toString('base64')

const jsonResponse = (obj) => ({ status: 200, ok: true, text: JSON.stringify(obj) })
const rawResponse = (text, status = 200) => ({ status, ok: status === 200, text })

/** 假受管页面 + 假 platformAccounts：evaluate 按脚本 marker 分派到测试可控的处理器。 */
function createHarness(options = {}) {
  const calls = { withPage: [], goto: [], waitForSelector: [], evaluate: [], api: [], videoFrame: 0, blocked: [] }
  const ctl = {
    state: options.state ?? 'public',
    landing: options.landing ?? null,
    html: options.html ?? '',
    api: options.api ?? (() => ({ status: 0, ok: false, text: '', error: 'fetch-failed' })),
    videoFrame: options.videoFrame,
    gotoError: options.gotoError ?? null,
    frameInfo: options.frameInfo ?? { ok: false, reason: 'no-video' },
    videoSrc: options.videoSrc ?? { ok: false, reason: 'no-video' },
    pageUrl: '',
    signal: undefined,
  }
  const page = {
    async goto(url) {
      calls.goto.push(url)
      if (ctl.gotoError) { const e = ctl.gotoError; ctl.gotoError = null; throw e }
      ctl.pageUrl = typeof ctl.landing === 'function' ? ctl.landing(url) : (ctl.landing ?? url)
    },
    async waitForSelector(sel, opts) { calls.waitForSelector.push([sel, opts]); return true },
    url() { return ctl.pageUrl },
    async evaluate(script) {
      assert.equal(typeof script, 'string')
      calls.evaluate.push(script.slice(0, 40))
      if (script.startsWith('/*douyin:api*/')) calls.apiScripts = [...(calls.apiScripts || []), script]
      if (script.startsWith('/*douyin:state*/')) return typeof ctl.state === 'function' ? ctl.state() : ctl.state
      if (script.startsWith('/*douyin:html*/')) return typeof ctl.html === 'function' ? ctl.html(ctl.pageUrl) : ctl.html
      if (script.startsWith('/*douyin:frame-info*/')) return ctl.frameInfo
      if (script.startsWith('/*douyin:frame-seek*/')) {
        const m = /const target = ([^;]+);/.exec(script)
        assert.ok(m, 'seek script should embed target second')
        return { ok: true, currentTime: Number(m[1]), duration: ctl.frameInfo && ctl.frameInfo.duration }
      }
      if (script.startsWith('/*douyin:video-src*/')) return ctl.videoSrc
      if (script.startsWith('/*douyin:api*/')) {
        const m = /fetch\(("(?:[^"\\]|\\.)*")/.exec(script)
        assert.ok(m, 'api script should fetch a json-encoded url')
        const u = new URL(JSON.parse(m[1]), 'https://www.douyin.com')
        const params = Object.fromEntries(u.searchParams.entries())
        calls.api.push({ path: u.pathname, params, url: u })
        return ctl.api(u.pathname, params)
      }
      throw new Error('unexpected evaluate script: ' + script.slice(0, 60))
    },
  }
  if (!options.noVideoFrame) {
    page.videoFrame = async () => {
      calls.videoFrame++
      return typeof ctl.videoFrame === 'function' ? ctl.videoFrame() : ctl.videoFrame
    }
  }
  const withPage = async (site, read, signal, onBlocked) => {
    calls.withPage.push(site)
    ctl.signal = signal
    if (options.withPageBlock) {
      onBlocked?.(options.withPageBlock)
      throw new Error('需要登录或验证：' + site)
    }
    return read(page)
  }
  const platformAccounts = {
    withPage,
    openLogin: async () => { throw new Error('should not open login in read adapter') },
    check: async () => ({ site: '抖音', state: ctl.state }),
  }
  const config = { douyin: true, browserEnabled: true, ...(options.config ?? {}) }
  const read = createDouyinRead({
    platformAccounts,
    config,
    clock: options.clock,
    signal: options.signal,
    onBlocked: (state) => calls.blocked.push(state),
  })
  return { read, calls, ctl, page, platformAccounts, config }
}

/** 断言被 PlatformError 以指定 kind 拒绝，返回错误对象方便继续查 details。 */
async function rejectsPlatform(promise, kind, cause) {
  let caught = null
  await assert.rejects(promise, (error) => {
    caught = error
    return error instanceof PlatformError && error.kind === kind
  })
  if (cause !== undefined) assert.equal(caught.details.cause, cause)
  return caught
}

async function rejectsCode(promise, code) {
  let caught = null
  await assert.rejects(promise, (error) => {
    caught = error
    return error instanceof FishError && error.code === code
  })
  return caught
}

function assertNoLeak(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value)
  for (const banned of ['cookie', 'sessionid', 'sessionid_ss', 'passport_csrf', '<script', '</script', 'RENDER_DATA', '_ROUTER_DATA', 'douyin:api', 'fetch(', 'file://', 'C:\\', 'E:\\', 'C:/', 'E:/', 'blob:']) {
    assert.equal(text.includes(banned), false, `output must not contain ${banned}`)
  }
}

// ================= 1. 接口外形与配置门控 =================

test('接口外形：保留骨架全部方法并补齐 W7/W5 约定的只读别名', () => {
  const read = createDouyinRead({})
  for (const name of ['search', 'videoDetail', 'userProfile', 'userVideos', 'followings', 'comments', 'subtitle', 'captureFrames']) {
    assert.equal(typeof read[name], 'function', `skeleton method ${name}`)
  }
  for (const name of ['resolveInput', 'audio', 'subtitles', 'replies', 'followingFeed']) {
    assert.equal(typeof read[name], 'function', `extra read method ${name}`)
  }
  assert.equal(typeof read.subtitles, 'function')
  // 只读适配：不暴露任何写入/交互方法
  for (const name of ['publish', 'publishVideo', 'postComment', 'replyComment', 'like', 'follow', 'sendMessage', 'openLogin', 'login']) {
    assert.equal(read[name], undefined, `read adapter must not expose ${name}`)
  }
})

test('门控：config 缺失或 douyin/browserEnabled 未开时一律 NOT_CONFIGURED，且不调用 withPage', async () => {
  const cases = [
    { label: 'config 缺失', make: (pa) => createDouyinRead({ platformAccounts: pa }) },
    { label: 'douyin=false', make: (pa) => createDouyinRead({ platformAccounts: pa, config: { douyin: false, browserEnabled: true } }) },
    { label: 'douyin="true" 非布尔', make: (pa) => createDouyinRead({ platformAccounts: pa, config: { douyin: 'true', browserEnabled: true } }) },
    { label: 'browserEnabled=false', make: (pa) => createDouyinRead({ platformAccounts: pa, config: { douyin: true, browserEnabled: false } }) },
    { label: 'browserEnabled 缺失', make: (pa) => createDouyinRead({ platformAccounts: pa, config: { douyin: true } }) },
  ]
  for (const c of cases) {
    const h = createHarness()
    const read = c.make(h.platformAccounts)
    for (const call of [
      () => read.search('北京'),
      () => read.videoDetail(VIDEO_URL),
      () => read.userProfile(SEC_UID),
      () => read.userVideos(SEC_UID),
      () => read.followings(),
      () => read.followingFeed(),
      () => read.comments(VIDEO_URL),
      () => read.replies(VIDEO_URL, '7400000000000000101'),
      () => read.audio(VIDEO_URL),
      () => read.captureFrames(VIDEO_URL),
    ]) {
      const error = await rejectsCode(call(), ERROR_CODES.NOT_CONFIGURED)
      assert.match(error.message, /抖音|浏览器/, c.label)
    }
    assert.equal(h.calls.withPage.length, 0, `${c.label}: 不应发 withPage`)
    assert.equal(h.calls.goto.length, 0)
  }
})

test('门控：没有 platformAccounts.withPage 时 NOT_CONFIGURED', async () => {
  const read = createDouyinRead({ config: { douyin: true, browserEnabled: true } })
  await rejectsCode(read.search('北京'), ERROR_CODES.NOT_CONFIGURED)
})

test('门控：从 ctx.platformAccounts / ctx.signal 取依赖（app.mjs 的构造方式）', async () => {
  const h = createHarness({ api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')) })
  const controller = new AbortController()
  const read = createDouyinRead({ ctx: { platformAccounts: h.platformAccounts, signal: controller.signal }, config: h.config })
  const detail = await read.videoDetail(VIDEO_URL)
  assert.equal(detail.id, VIDEO_ID)
  assert.equal(h.calls.withPage[0], '抖音')
  assert.equal(h.ctl.signal, controller.signal)
})

test('门控：config 开启时 withPage 站点名是「抖音」，signal 原样传入', async () => {
  const h = createHarness({ api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')) })
  const controller = new AbortController()
  const read = createDouyinRead({ platformAccounts: h.platformAccounts, config: h.config, signal: controller.signal })
  await read.videoDetail(VIDEO_URL)
  assert.deepEqual(h.calls.withPage, ['抖音'])
  assert.equal(h.ctl.signal, controller.signal)
})

// ================= 2. URL 与输入识别 =================

test('URL 解析：视频/用户/短链/图文/站外/脏输入', () => {
  const share = '7.94 复制打开抖音，看看【海边的小鱼的作品】周末去海边看日落 https://www.douyin.com/video/7300000000000000001?previous_page=app_code_link 复制此链接'
  assert.deepEqual(parseDouyinUrl(share), { kind: 'video', id: VIDEO_ID, url: VIDEO_URL })
  assert.equal(parseDouyinUrl('https://www.douyin.com/user/' + SEC_UID + '?from=search').kind, 'user')
  assert.equal(parseDouyinUrl('https://www.douyin.com/user/' + SEC_UID + '?modal_id=' + VIDEO_ID).kind, 'video')
  assert.equal(parseDouyinUrl('https://www.douyin.com/?modal_id=' + VIDEO_ID).id, VIDEO_ID)
  assert.equal(parseDouyinUrl('https://www.iesdouyin.com/share/video/' + VIDEO_ID + '/?region=CN').id, VIDEO_ID)
  assert.equal(parseDouyinUrl('https://v.douyin.com/iAbCdEf/').kind, 'short')
  assert.equal(parseDouyinUrl('https://www.douyin.com/note/7300000000000000029').kind, 'unsupported')
  assert.equal(parseDouyinUrl('https://www.bilibili.com/video/BV1xx411c7mD').kind, 'unsupported')
  assert.equal(parseDouyinUrl('https://www.douyin.com.evil.example/video/' + VIDEO_ID).kind, 'unsupported')
  assert.equal(parseDouyinUrl('https://user:secret@www.douyin.com/video/' + VIDEO_ID).kind, 'unsupported')
  assert.equal(parseDouyinUrl('javascript:alert(1)').kind, 'unsupported')
  assert.equal(parseDouyinUrl('http://www.douyin.com/video/' + VIDEO_ID).url, VIDEO_URL, 'http 升为 https 规范链')
  assert.equal(parseDouyinUrl('https://www.douyin.com/video/12345').kind, 'unsupported')
  assert.equal(parseDouyinUrl('随便一段没有链接的话').kind, 'unsupported')
})

test('resolveInput：responder 约定的返回形状', async () => {
  assert.deepEqual(await resolveInput('看看这个 https://www.douyin.com/video/' + VIDEO_ID), {
    site: 'douyin', kind: 'video', id: VIDEO_ID, awemeId: VIDEO_ID, url: VIDEO_URL,
  })
  assert.equal((await resolveInput(VIDEO_ID)).kind, 'video')
  const short = await resolveInput('长按复制 https://v.douyin.com/iAbCdEf/ 打开抖音')
  assert.equal(short.site, 'douyin')
  assert.equal(short.kind, 'video')
  assert.equal(short.short, true)
  const user = await resolveInput('https://www.douyin.com/user/' + SEC_UID)
  assert.equal(user.kind, 'user')
  assert.equal(user.secUid, SEC_UID)
  const off = await resolveInput('https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(off.site, 'douyin')
  assert.equal(off.kind, 'unsupported')
  const note = await resolveInput('https://www.douyin.com/note/7300000000000000029')
  assert.equal(note.kind, 'unsupported')
  await rejectsCode(resolveInput('   '), ERROR_CODES.INVALID_INPUT)
})

test('URL 工具：id 校验、规范链接、媒体直链净化、目标归一', () => {
  assert.equal(normalizeVideoId('7300000000000000001'), VIDEO_ID)
  assert.equal(normalizeVideoId('12345'), null)
  assert.equal(normalizeVideoId('7300000000000000001;drop'), null)
  assert.equal(isSecUidLike(SEC_UID), true)
  assert.equal(isSecUidLike('12345678'), false)
  assert.equal(canonicalVideoUrl(VIDEO_ID), VIDEO_URL)
  assert.throws(() => canonicalVideoUrl('abc'), (e) => e.code === ERROR_CODES.INVALID_INPUT)
  assert.equal(playableMediaUrl('https://aweme.snssdk.com/aweme/v1/playwm/?video_id=v0300fixture&ratio=720p'), 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fixture&ratio=720p')
  assert.equal(playableMediaUrl('blob:https://www.douyin.com/abc'), null)
  assert.equal(playableMediaUrl('http://aweme.snssdk.com/play/'), null)
  assert.equal(playableMediaUrl('https://u:p@aweme.snssdk.com/play/'), null)
  assert.equal(playableMediaUrl(undefined), null)
  assert.deepEqual(resolveVideoTarget({ id: VIDEO_ID }), { id: VIDEO_ID, url: VIDEO_URL, short: false })
  assert.deepEqual(resolveVideoTarget(VIDEO_URL + '?x=1'), { id: VIDEO_ID, url: VIDEO_URL, short: false })
  assert.equal(resolveVideoTarget('https://v.douyin.com/iAbCdEf/').short, true)
  assert.throws(() => resolveVideoTarget('https://example.com/video/' + VIDEO_ID), (e) => e.code === ERROR_CODES.INVALID_INPUT)
  assert.throws(() => resolveVideoTarget({}), (e) => e.code === ERROR_CODES.INVALID_INPUT)
  assert.deepEqual(resolveUserTarget(SEC_UID), { secUid: SEC_UID, url: USER_URL })
  assert.deepEqual(resolveUserTarget(USER_URL + '?from=x'), { secUid: SEC_UID, url: USER_URL })
  assert.throws(() => resolveUserTarget('https://example.com/user/abc'), (e) => e.code === ERROR_CODES.INVALID_INPUT)
  assert.throws(() => resolveUserTarget(''), (e) => e.code === ERROR_CODES.INVALID_INPUT)
})

// ================= 3. HTML 解析器（纯函数） =================

test('html.mjs：树解析、实体、原始脚本、选择器子集', () => {
  const doc = parseHtml('<!doctype html><!-- c --><div id="a" class="x y" data-k="v1 v2"><p>a &amp; b&#x4e2d;</p><img src="s"><script>if (1 < 2) { x = "</div>" }</script><span data-e2e="t-1">hi</span></div>')
  assert.equal(collapsedText(query(doc, '#a p')), 'a & b中')
  assert.equal(decodeEntities('&lt;&gt;&nbsp;&#65;&unknown;'), '<> A&unknown;')
  assert.equal(query(doc, 'div.x.y[data-k*="v1"]') !== null, true)
  assert.equal(query(doc, 'div[data-k$="v2"]') !== null, true)
  assert.equal(query(doc, 'div[data-k^="v"]') !== null, true)
  assert.equal(query(doc, '[data-e2e="t-1"]') !== null, true)
  assert.equal(query(doc, '[data-e2e="t-2"]'), null)
  assert.equal(query(doc, 'img').attrs.src, 's')
  assert.equal(query(doc, 'span').tag, 'span')
  // 原始文本里的 "</div>" 不能把脚本截断
  assert.equal(collapsedText(query(doc, 'script')), 'if (1 < 2) { x = "</div>" }')
  assert.equal(queryAll(doc, 'div p, div span').length, 2)
  // 未闭合标签容错
  const loose = parseHtml('<ul><li>one<li>two</ul><p>tail')
  assert.equal(queryAll(loose, 'li').length, 2)
  assert.deepEqual(linesOf(parseHtml('<div><span>甲</span><span>乙</span></div>')), ['甲', '乙'])
})

// ================= 4. 搜索（B04） =================

test('search：接口成功 → 过滤广告/直播/重复，最多 3 条规范长链候选，缺失字段为 null', async () => {
  const searchJson = fixtureJson('search-api.json')
  const h = createHarness({ api: (p) => (p === API.search ? jsonResponse(searchJson) : rawResponse('')) })
  const list = await h.read.search('北京 秋天')
  assert.equal(Array.isArray(list), true)
  assert.deepEqual(list.map((x) => x.id), ['7300000000000000011', '7300000000000000012', '7300000000000000015'])
  for (const item of list) {
    assert.equal(item.site, 'douyin')
    assert.equal(item.route, 'api')
    assert.match(item.url, /^https:\/\/www\.douyin\.com\/video\/\d{15,}$/)
  }
  const [a, b, c] = list
  assert.equal(a.title, '北京秋天最适合散步的胡同')
  assert.equal(a.author, '胡同漫游者')
  assert.equal(a.authorSecUid, 'MS4wLjABAAAAfixtureSearchAuthor01')
  assert.equal(a.duration, 92)
  assert.equal(a.likes, 5200)
  assert.equal(a.comments, 88)
  assert.equal(a.shares, 12)
  assert.equal(a.collects, 301)
  assert.equal(a.cover, 'https://p3.douyinpic.com/aweme/search-cover-1.jpeg')
  assert.equal(b.title, '秋天的第一杯桂花拿铁，巷子口的小店')
  assert.equal(b.shares, null)
  assert.equal(b.collects, null)
  assert.equal(c.title, '银杏大道已经黄透了')
  // 请求参数
  const call = h.calls.api[0]
  assert.equal(call.params.keyword, '北京 秋天')
  assert.equal(call.params.offset, '0')
  assert.ok(Number(call.params.count) >= 10)
  assert.equal(call.params.device_platform, 'webapp')
  assert.equal(call.params.aid, '6383')
  assert.equal(h.calls.goto[0], 'https://www.douyin.com/search/' + encodeURIComponent('北京 秋天') + '?type=video')
  assertNoLeak(list)
})

test('search：关键词特殊字符走 URL 编码，limit 被夹在 1..3', async () => {
  const h = createHarness({ api: (p) => (p === API.search ? jsonResponse(fixtureJson('search-api.json')) : rawResponse('')) })
  const list = await h.read.search('猫 & 狗 #1', { limit: 99 })
  assert.equal(list.length, 3)
  const target = 'https://www.douyin.com/search/' + encodeURIComponent('猫 & 狗 #1') + '?type=video'
  assert.equal(h.calls.goto[0], target)
  assert.equal(h.calls.api[0].params.keyword, '猫 & 狗 #1')
  const h2 = createHarness({ api: (p) => (p === API.search ? jsonResponse(fixtureJson('search-api.json')) : rawResponse('')) })
  const one = await h2.read.search('北京', { limit: 1 })
  assert.equal(one.length, 1)
  const h3 = createHarness({ api: (p) => (p === API.search ? jsonResponse(fixtureJson('search-api.json')) : rawResponse('')) })
  const zero = await h3.read.search('北京', { limit: 0 })
  assert.equal(zero.length, 1)
})

test('search：关键词为空/超长/非字符串 → INVALID_INPUT，不碰页面', async () => {
  const h = createHarness()
  await rejectsCode(h.read.search(''), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.search('   '), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.search(undefined), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.search('长'.repeat(81)), ERROR_CODES.INVALID_INPUT)
  assert.equal(h.calls.withPage.length, 0)
  // 恰好 80 字可以
  const h2 = createHarness({ api: () => jsonResponse({ status_code: 0, data: [] }), html: '<html><body></body></html>' })
  assert.deepEqual(await h2.read.search('长'.repeat(80)), [])
})

test('search：接口失败（空 body）→ 搜索页 DOM 兜底，标题/作者/时长/封面来自可见节点', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: fixture('search.html') })
  const list = await h.read.search('北京秋天')
  assert.deepEqual(list.map((x) => x.id), ['7300000000000000021', '7300000000000000022', '7300000000000000023'])
  const [a, b, c] = list
  assert.equal(a.title, '北京秋天散步路线推荐')
  assert.equal(a.author, '京味小鹿')
  assert.equal(a.authorSecUid, 'MS4wLjABAAAAfixtureDomAuthor01')
  assert.equal(a.duration, 92)
  assert.equal(a.cover, 'https://p3.douyinpic.com/aweme/search-dom-1.jpeg')
  assert.equal(a.url, 'https://www.douyin.com/video/7300000000000000021')
  assert.equal(a.route, 'dom')
  assert.equal(a.fallbackReason, 'empty-body')
  assert.equal(a.likes, null)
  assert.equal(a.desc, null)
  assert.equal(b.title, '胡同里的糖葫芦摊')
  assert.equal(b.author, '胡同串子')
  assert.equal(b.duration, 47)
  assert.equal(c.title, '香山红叶实拍，周末人好多')
  assert.equal(c.author, '香山脚下一棵树')
  assert.equal(c.duration, 125)
  assertNoLeak(list)
})

test('search：接口返回成功但无数据时先试 DOM；DOM 也为空则如实返回空数组', async () => {
  const h = createHarness({ api: () => jsonResponse({ status_code: 0, data: [] }), html: fixture('search.html') })
  const dom = await h.read.search('北京秋天')
  assert.equal(dom.length, 3)
  assert.equal(dom[0].fallbackReason, 'api-empty')
  const h2 = createHarness({ api: () => jsonResponse({ status_code: 0, data: [] }), html: '<html><body><div id="root"></div></body></html>' })
  assert.deepEqual(await h2.read.search('北京秋天'), [])
})

test('search：接口与 DOM 都失败 → PlatformError(unavailable)，details 带细因', async () => {
  const h = createHarness({ api: () => rawResponse('not json at all'), html: '<html><body></body></html>' })
  const err = await rejectsPlatform(h.read.search('北京'), 'unavailable', 'non-json')
  assert.equal(err.code, ERROR_CODES.BLOCKED)
  assert.equal(err.sent, false)
  const h2 = createHarness({ api: () => rawResponse('', 200), html: '<html><body></body></html>' })
  await rejectsPlatform(h2.read.search('北京'), 'unavailable', 'empty-body')
  const h3 = createHarness({ api: () => ({ status: 0, ok: false, text: '', error: 'fetch-failed' }), html: '' })
  await rejectsPlatform(h3.read.search('北京'), 'unavailable', 'network')
})

test('search：接口业务码 8 / 2190008 或 HTTP 401 视为未登录 → PlatformError(login)，onBlocked 只回调一次', async () => {
  for (const code of [8, 2190008]) {
    const h = createHarness({ api: () => jsonResponse({ status_code: code, status_msg: '请先登录' }), html: fixture('search.html') })
    const err = await rejectsPlatform(h.read.search('北京'), 'login')
    assert.equal(err.details.state, 'login')
    assert.equal(err.sent, false)
    assert.equal(h.calls.evaluate.some((s) => s.startsWith('/*douyin:html*/')), false, '被挡后不读页面内容')
    assert.equal(JSON.stringify(err.details).includes('请先登录'), false)
  }
  const h2 = createHarness({ api: () => rawResponse('unauthorized', 401) })
  const err401 = await rejectsPlatform(h2.read.search('北京'), 'login')
  assert.equal(err401.details.state, 'login')
  assert.deepEqual(h2.calls.blocked, ['login'])
})

test('search：页面状态是验证码/登录/受限/限流时先挡住，不调用接口也不读 HTML', async () => {
  const states = [
    ['verify', 'verify'],
    ['login', 'login'],
    ['restricted', 'restricted'],
  ]
  for (const [state, kind] of states) {
    const h = createHarness({ state, api: () => jsonResponse(fixtureJson('search-api.json')), html: fixture('search.html') })
    await rejectsPlatform(h.read.search('北京'), kind)
    assert.deepEqual(h.calls.blocked, [state])
    assert.equal(h.calls.api.length, 0)
    assert.equal(h.calls.evaluate.some((s) => s.startsWith('/*douyin:html*/')), false)
  }
  const h4 = createHarness({ state: 'rate_limit' })
  await rejectsPlatform(h4.read.search('北京'), 'rate_limit')
  assert.deepEqual(h4.calls.blocked, [])
  assert.equal(h4.calls.api.length, 0)
})

test('search：落地页被改写到别的关键词或非搜索页 → unavailable，不把别的内容当结果', async () => {
  const h = createHarness({ landing: () => 'https://www.douyin.com/search/' + encodeURIComponent('别的词'), api: () => jsonResponse(fixtureJson('search-api.json')), html: fixture('search.html') })
  await rejectsPlatform(h.read.search('北京'), 'unavailable', 'keyword-mismatch')
  assert.equal(h.calls.api.length, 0)
  const h2 = createHarness({ landing: () => 'https://www.douyin.com/', api: () => jsonResponse(fixtureJson('search-api.json')), html: fixture('search.html') })
  await rejectsPlatform(h2.read.search('北京'), 'unavailable', 'search-redirected')
  assert.equal(h2.calls.api.length, 0)
})

test('search：页面打开超时 → PlatformError(timeout)；HTTP 403/429 → rate_limit', async () => {
  const timeout = Object.assign(new Error('page.goto: Timeout 15000ms exceeded'), { name: 'TimeoutError' })
  const h = createHarness({ gotoError: timeout })
  const err = await rejectsPlatform(h.read.search('北京'), 'timeout')
  assert.equal(JSON.stringify(err.details).includes('Timeout'), false)
  const h2 = createHarness({ api: () => rawResponse('forbidden', 403), html: '<html><body></body></html>' })
  await rejectsPlatform(h2.read.search('北京'), 'rate_limit', 'http-403')
  const h3 = createHarness({ api: () => rawResponse('too many', 429), html: '<html><body></body></html>' })
  await rejectsPlatform(h3.read.search('北京'), 'rate_limit', 'http-429')
})

test('search：withPage 自身报需要登录/验证（公共夹具）→ 归一成对应 PlatformError，外部 onBlocked 一次', async () => {
  const pa = fakePlatformAccounts({ state: 'verify' })
  const read = createDouyinRead({ platformAccounts: pa, config: { douyin: true, browserEnabled: true } })
  const err = await rejectsPlatform(read.search('北京'), 'verify')
  assert.equal(err.code, ERROR_CODES.BLOCKED)
  assert.deepEqual(pa.calls, [['withPage', '抖音']])
  const pa2 = fakePlatformAccounts({ state: 'login' })
  const blocked = []
  const read2 = createDouyinRead({ platformAccounts: pa2, config: { douyin: true, browserEnabled: true }, onBlocked: (s) => blocked.push(s) })
  await rejectsPlatform(read2.videoDetail(VIDEO_URL), 'login')
  assert.deepEqual(blocked, ['login'])
  // 每次调用各通知一次，不会累计
  await rejectsPlatform(read2.videoDetail(VIDEO_URL), 'login')
  assert.deepEqual(blocked, ['login', 'login'])
})

test('search：per-call onBlocked 与 deps.onBlocked 都收到通知；回调抛错不影响主流程', async () => {
  const h = createHarness({ state: 'verify' })
  const perCall = []
  const depsCalls = []
  const read = createDouyinRead({
    platformAccounts: h.platformAccounts,
    config: h.config,
    onBlocked: (s) => { depsCalls.push(s); throw new Error('listener boom') },
  })
  await rejectsPlatform(read.search('北京', { onBlocked: (s) => perCall.push(s) }), 'verify')
  assert.deepEqual(depsCalls, ['verify'])
  assert.deepEqual(perCall, ['verify'])
  // 再调用一次：每次只通知一次，不会因为上次回调抛错而失效
  await rejectsPlatform(read.search('北京'), 'verify')
  assert.deepEqual(depsCalls, ['verify', 'verify'])
})

test('取消：signal 已中止则直接抛 AbortError 且不发 withPage；读取途中被取消透传 AbortError', async () => {
  const h = createHarness()
  const aborted = AbortSignal.abort()
  await assert.rejects(h.read.search('北京', { signal: aborted }), (e) => e && e.name === 'AbortError')
  assert.equal(h.calls.withPage.length, 0)
  const controller = new AbortController()
  const h2 = createHarness({ gotoError: Object.assign(new Error('aborted'), { name: 'AbortError' }) })
  const p = h2.read.videoDetail(VIDEO_URL, { signal: controller.signal })
  controller.abort()
  await assert.rejects(p, (e) => e && e.name === 'AbortError')
})

// ================= 5. 视频详情（B11） =================

test('videoDetail：接口成功 → 标题/作者/简介/统计/时长/标签/封面/创建时间，字幕恒 null', async () => {
  const h = createHarness({ api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')) })
  const d = await h.read.videoDetail(VIDEO_URL)
  assert.equal(d.site, 'douyin')
  assert.equal(d.id, VIDEO_ID)
  assert.equal(d.awemeId, VIDEO_ID)
  assert.equal(d.url, VIDEO_URL)
  assert.equal(d.title, '周末去海边看日落，风好大')
  assert.equal(d.desc, '周末去海边看日落，风好大 #旅行 #日落')
  assert.equal(d.author, '海边的小鱼')
  assert.equal(d.authorUid, '10001')
  assert.equal(d.authorSecUid, SEC_UID)
  assert.equal(d.authorAvatar, 'https://p3.douyinpic.com/aweme/fixture-avatar.jpeg')
  assert.equal(d.likes, 1234)
  assert.equal(d.comments, 56)
  assert.equal(d.shares, 7)
  assert.equal(d.collects, 89)
  assert.equal(d.duration, 15)
  assert.deepEqual(d.tags, ['旅行', '日落'])
  assert.deepEqual(d.category, ['风景'])
  assert.equal(d.summary, '海边日落记录')
  assert.deepEqual(d.chapters, ['出发：00:00 出发'])
  assert.equal(d.music, '原声 - 海边的小鱼')
  assert.equal(d.isImages, false)
  assert.equal(d.createdAt, 1760000000 * 1000)
  assert.equal(d.cover, 'https://p3.douyinpic.com/aweme/fixture-cover.jpeg')
  assert.equal(d.videoUrl, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fixture&ratio=720p&line=0')
  assert.equal(d.subtitle, null)
  assert.equal(d.route, 'api')
  assert.equal(h.calls.goto[0], VIDEO_URL)
  assert.equal(h.calls.api[0].params.aweme_id, VIDEO_ID)
  assert.equal(h.calls.api[0].params.device_platform, 'webapp')
  assertNoLeak(d)
})

test('videoDetail：入参可为分享文案/纯 id/{awemeId}/带 modal_id 的链接，统一落到规范视频页', async () => {
  for (const ref of [`复制打开抖音 ${VIDEO_URL} 看看`, VIDEO_ID, { awemeId: VIDEO_ID }, `https://www.douyin.com/user/${SEC_UID}?modal_id=${VIDEO_ID}`]) {
    const h = createHarness({ api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')) })
    const d = await h.read.videoDetail(ref)
    assert.equal(d.id, VIDEO_ID)
    assert.equal(h.calls.goto[0], VIDEO_URL)
  }
})

test('videoDetail：接口返回的是别的视频 id → 不采用；DOM 也只有别的视频 → unavailable(detail-missing)', async () => {
  const h = createHarness({
    api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')),
    html: fixture('detail-other-id.html'),
  })
  await rejectsPlatform(h.read.videoDetail(`https://www.douyin.com/video/${OTHER_ID}`), 'unavailable', 'detail-missing')
  assert.equal(h.calls.api[0].params.aweme_id, OTHER_ID)
  const h2 = createHarness({ api: () => jsonResponse({ status_code: 0, aweme_detail: null }), html: fixture('detail-other-id.html') })
  await rejectsPlatform(h2.read.videoDetail(VIDEO_URL), 'unavailable', 'detail-missing')
})

test('videoDetail：接口失败（空 body）→ 页面内嵌 RENDER_DATA 兜底，字段完整且标明 route=dom', async () => {
  const h = createHarness({
    api: () => rawResponse(''),
    html: (url) => (url.includes(EMBED_ID) ? fixture('detail-render-data.html') : ''),
  })
  const d = await h.read.videoDetail(`https://www.douyin.com/video/${EMBED_ID}`)
  assert.equal(d.id, EMBED_ID)
  assert.equal(d.route, 'dom')
  assert.equal(d.embedded, true)
  assert.equal(d.fallbackReason, 'empty-body')
  assert.equal(d.title, '巷子口的桂花糕，排队也值得')
  assert.equal(d.author, '桂花糕阿姨')
  assert.equal(d.authorSecUid, 'MS4wLjABAAAAfixtureEmbedAuthor099')
  assert.equal(d.likes, 21000)
  assert.equal(d.comments, 330)
  assert.equal(d.shares, 90)
  assert.equal(d.collects, 1400)
  assert.equal(d.duration, 61)
  assert.deepEqual(d.tags, ['美食', '杭州'])
  assert.equal(d.music, '桂花香 - 巷口乐队')
  assert.equal(d.createdAt, 1759500000 * 1000)
  assert.equal(d.cover, 'https://p3.douyinpic.com/aweme/fixture-embed-cover.jpeg')
  assert.equal(d.videoUrl, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300embed&ratio=720p')
  assert.equal(d.subtitle, null)
  assertNoLeak(d)
})

test('videoDetail：接口失败（非 JSON）→ 纯 DOM 兜底，只给页面真实可见字段，统计/时长为 null', async () => {
  const h = createHarness({ api: () => rawResponse('<html>bad gateway</html>', 502), html: fixture('detail-dom.html') })
  const d = await h.read.videoDetail(VIDEO_URL)
  assert.equal(d.id, VIDEO_ID)
  assert.equal(d.route, 'dom')
  assert.equal(d.embedded, false)
  assert.equal(d.fallbackReason, 'http-502')
  assert.equal(d.title, '清晨的渔港')
  assert.equal(d.desc, '清晨五点的渔港，船刚靠岸，空气里都是海的味道')
  assert.equal(d.author, '海边的小鱼')
  assert.equal(d.authorSecUid, SEC_UID)
  assert.equal(d.cover, 'https://p3.douyinpic.com/aweme/fixture-dom-cover.jpeg')
  assert.equal(d.likes, null)
  assert.equal(d.comments, null)
  assert.equal(d.shares, null)
  assert.equal(d.duration, null)
  assert.deepEqual(d.tags, [])
  assert.equal(d.videoUrl, null)
  assert.equal(d.createdAt, null)
  assert.equal(d.subtitle, null)
  assertNoLeak(d)
})

test('videoDetail：接口失败且页面无可用信息 → PlatformError(unavailable)', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: '<html><head><title>抖音</title></head><body><div id="root"></div></body></html>' })
  await rejectsPlatform(h.read.videoDetail(VIDEO_URL), 'unavailable', 'empty-body')
})

test('videoDetail：短链在受管页面跳转后从落地地址取 id，再走详情接口', async () => {
  const h = createHarness({
    landing: () => `https://www.douyin.com/video/${VIDEO_ID}?previous_page=app_code_link&enter_from=short_link`,
    api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')),
  })
  const d = await h.read.videoDetail('https://v.douyin.com/iAbCdEf/')
  assert.equal(d.id, VIDEO_ID)
  assert.equal(h.calls.goto[0], 'https://v.douyin.com/iAbCdEf/')
  assert.equal(h.calls.api[0].params.aweme_id, VIDEO_ID)
})

test('videoDetail：短链落地后不是视频页 → unavailable(short-link-unresolved)，不读内容', async () => {
  const h = createHarness({ landing: () => 'https://www.douyin.com/' })
  await rejectsPlatform(h.read.videoDetail('https://v.douyin.com/iAbCdEf/'), 'unavailable', 'short-link-unresolved')
  assert.equal(h.calls.api.length, 0)
})

test('videoDetail：接口 HTTP 403 → 先尝试 DOM，仍无 → rate_limit', async () => {
  const h = createHarness({ api: () => rawResponse('', 403), html: '<html><body></body></html>' })
  await rejectsPlatform(h.read.videoDetail(VIDEO_URL), 'rate_limit', 'http-403')
})

test('videoDetail：验证码页面（探针返回 verify）→ PlatformError(verify)，不读接口/HTML', async () => {
  const h = createHarness({ state: 'verify', api: () => jsonResponse(fixtureJson('detail-api.json')) })
  const err = await rejectsPlatform(h.read.videoDetail(VIDEO_URL), 'verify')
  assert.equal(err.code, ERROR_CODES.BLOCKED)
  assert.match(err.message, /验证/)
  assert.deepEqual(h.calls.blocked, ['verify'])
  assert.equal(h.calls.api.length, 0)
})

test('videoDetail：非法链接 → INVALID_INPUT，不碰页面', async () => {
  const h = createHarness()
  await rejectsCode(h.read.videoDetail('https://www.bilibili.com/video/BV1xx411c7mD'), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.videoDetail('随便'), ERROR_CODES.INVALID_INPUT)
  assert.equal(h.calls.withPage.length, 0)
})

test('normalizeAweme：广告/直播返回 null；缺失字段 null；0 是有效统计值保留', () => {
  assert.equal(normalizeAweme({ aweme_id: VIDEO_ID, desc: 'x', is_ads: 1 }), null)
  assert.equal(normalizeAweme({ aweme_id: VIDEO_ID, desc: 'x', is_live: true }), null)
  assert.equal(normalizeAweme({ aweme_id: VIDEO_ID, desc: 'x', cell_room: { room_id: 'r' } }), null)
  assert.equal(normalizeAweme({ aweme_id: '123', desc: 'x' }), null)
  assert.equal(normalizeAweme(null), null)
  const min = normalizeAweme({ aweme_id: VIDEO_ID, desc: '只有一句话 #话题' })
  assert.equal(min.title, '只有一句话')
  assert.equal(min.author, null)
  assert.equal(min.authorUid, null)
  assert.equal(min.likes, null)
  assert.equal(min.comments, null)
  assert.equal(min.duration, null)
  assert.equal(min.cover, null)
  assert.equal(min.videoUrl, null)
  assert.equal(min.createdAt, null)
  assert.equal(min.isImages, false)
  assert.equal(min.subtitle, null)
  const zero = normalizeAweme({ aweme_id: VIDEO_ID, desc: '零赞', statistics: { digg_count: 0, comment_count: 0 }, create_time: 1760000000, video: { duration: 0, play_addr: { url_list: ['blob:https://x/y'] } }, images: [{ url_list: ['https://p3.douyinpic.com/a.jpeg'] }] })
  assert.equal(zero.likes, 0)
  assert.equal(zero.comments, 0)
  assert.equal(zero.duration, null)
  assert.equal(zero.videoUrl, null)
  assert.equal(zero.isImages, true)
  assert.equal(zero.createdAt, 1760000000 * 1000)
  const explicit = normalizeAweme({ aweme_id: VIDEO_ID, desc: '正文', item_title: '固定标题' })
  assert.equal(explicit.title, '固定标题')
})

test('parseDetailHtml：没有内嵌状态、页面又只有标题时，不把推荐内容当目标视频（无 id 证据 → null）', () => {
  assert.equal(parseDetailHtml('<html><head><title>抖音</title></head><body></body></html>', { id: VIDEO_ID }), null)
  assert.equal(parseDetailHtml(fixture('detail-dom.html'), { id: null }), null)
  assert.equal(parseDetailHtml(fixture('detail-other-id.html'), { id: VIDEO_ID }), null)
})

// ================= 6. 评论 / 热评 / 楼中楼（B18） =================

function commentsHarness(extra = {}) {
  const comments = fixtureJson('comments-api.json')
  const replies = fixtureJson('replies-api.json')
  return createHarness({
    api: (path) => {
      if (path === API.comments) return jsonResponse(comments)
      if (path === API.commentReplies) return jsonResponse(replies)
      return rawResponse('')
    },
    ...extra,
  })
}

test('comments：一级评论归一 + 热评按点赞降序 + 楼中楼参数正确（item_id 是视频 id）', async () => {
  const h = commentsHarness()
  const res = await h.read.comments(VIDEO_URL)
  assert.equal(res.site, 'douyin')
  assert.equal(res.awemeId, VIDEO_ID)
  assert.equal(res.url, VIDEO_URL)
  assert.equal(res.route, 'api')
  assert.equal(res.total, 4)
  assert.equal(res.cursor, '20')
  assert.equal(res.hasMore, true)
  assert.equal(res.comments.length, 3, '空白评论被过滤')
  const [c1, c2, c3] = res.comments
  assert.equal(c1.cid, '7400000000000000101')
  assert.equal(c1.id, c1.cid)
  assert.equal(c1.text, '这个日落也太美了吧')
  assert.equal(c1.author, '柠檬汽水')
  assert.equal(c1.authorUid, '20001')
  assert.equal(c1.authorSecUid, 'MS4wLjABAAAAfixtureCommenter0001')
  assert.equal(c1.likes, 12)
  assert.equal(c1.replyCount, 2)
  assert.equal(c1.createdAt, 1760000100 * 1000)
  assert.equal(c1.ipLabel, '山东')
  assert.equal(c1.replies.length, 2)
  // 楼中楼按时间从旧到新
  assert.deepEqual(c1.replies.map((r) => r.cid), ['7400000000000000202', '7400000000000000201'])
  assert.equal(c1.replies[0].text, '哈哈我也在')
  assert.equal(c1.replies[0].replyId, '7400000000000000101')
  assert.equal(c1.replies[0].replyToReplyId, '7400000000000000201')
  assert.equal(c1.replies[0].author, '路过的风')
  assert.equal(c2.replyCount, 1)
  assert.equal(c3.replyCount, 0)
  assert.deepEqual(c3.replies, [], '回复数为 0 不请求楼中楼')
  // 热评
  assert.deepEqual(res.hot.map((c) => c.cid), ['7400000000000000102', '7400000000000000101', '7400000000000000103'])
  assert.equal(res.hot[0].likes, 99)
  // 请求参数
  const listCall = h.calls.api[0]
  assert.equal(listCall.path, API.comments)
  assert.equal(listCall.params.aweme_id, VIDEO_ID)
  assert.equal(listCall.params.cursor, '0')
  assert.equal(listCall.params.count, '20')
  assert.equal(listCall.params.item_type, '0')
  const replyCalls = h.calls.api.filter((c) => c.path === API.commentReplies)
  assert.equal(replyCalls.length, 2)
  assert.equal(replyCalls[0].params.item_id, VIDEO_ID)
  assert.equal(replyCalls[0].params.comment_id, '7400000000000000101')
  assert.equal(replyCalls[0].params.cursor, '0')
  assert.equal(replyCalls[0].params.count, '10')
  assert.equal(replyCalls[0].params.item_type, '0')
  assert.equal(replyCalls[1].params.comment_id, '7400000000000000102')
  assertNoLeak(res)
})

test('comments：limit/cursor/hotLimit/replyLimit/maxReplyThreads/includeReplies 选项生效', async () => {
  const h = commentsHarness()
  const res = await h.read.comments({ url: VIDEO_URL }, { limit: 5, cursor: 20, hotLimit: 1, replyLimit: 1, maxReplyThreads: 1 })
  assert.equal(h.calls.api[0].params.count, '5')
  assert.equal(h.calls.api[0].params.cursor, '20')
  assert.equal(res.hot.length, 1)
  assert.equal(res.comments[0].replies.length, 1)
  const replyCalls = h.calls.api.filter((c) => c.path === API.commentReplies)
  assert.equal(replyCalls.length, 1)
  assert.equal(replyCalls[0].params.count, '1')
  const h2 = commentsHarness()
  const res2 = await h2.read.comments(VIDEO_URL, { includeReplies: false, hotLimit: 0 })
  assert.equal(h2.calls.api.filter((c) => c.path === API.commentReplies).length, 0)
  assert.deepEqual(res2.hot, [])
  assert.deepEqual(res2.comments[0].replies, [])
})

test('comments：某条楼中楼失败不拖垮整体，该楼带 repliesReason，其余照常', async () => {
  const comments = fixtureJson('comments-api.json')
  const replies = fixtureJson('replies-api.json')
  const h = createHarness({
    api: (path, params) => {
      if (path === API.comments) return jsonResponse(comments)
      if (path === API.commentReplies) return params.comment_id === '7400000000000000101' ? rawResponse('oops') : jsonResponse(replies)
      return rawResponse('')
    },
  })
  const res = await h.read.comments(VIDEO_URL)
  assert.equal(res.route, 'api')
  assert.equal(res.comments[0].replies.length, 0)
  assert.equal(res.comments[0].repliesReason, 'non-json')
  assert.equal(res.comments[1].replies.length, 2)
})

test('comments：楼中楼一旦 fetch-timeout，后面的楼不再请求、直接标 fetch-timeout（不每楼白等 15s）', async () => {
  const comments = fixtureJson('comments-api.json')
  const h = createHarness({
    api: (path) => {
      if (path === API.comments) return jsonResponse(comments)
      if (path === API.commentReplies) return { status: 0, ok: false, text: '', error: 'fetch-timeout' }
      return rawResponse('')
    },
  })
  const res = await h.read.comments(VIDEO_URL, { maxReplyThreads: 3 })
  assert.equal(res.route, 'api')
  assert.equal(h.calls.api.filter((c) => c.path === API.commentReplies).length, 1)
  const reasons = res.comments.filter((c) => c.repliesReason).map((c) => c.repliesReason)
  assert.ok(reasons.length >= 2, '至少两楼有楼中楼（夹具）')
  assert.ok(reasons.every((r) => r === 'fetch-timeout'))
})

test('comments：接口成功但 comments 为空数组 → 正常返回空评论（不抛、不触发 DOM）', async () => {
  const h = createHarness({ api: (p) => (p === API.comments ? jsonResponse({ status_code: 0, comments: [], total: 0, cursor: 0, has_more: 0 }) : rawResponse('')), html: fixture('comments.html') })
  const res = await h.read.comments(VIDEO_URL)
  assert.equal(res.route, 'api')
  assert.deepEqual(res.comments, [])
  assert.deepEqual(res.hot, [])
  assert.equal(res.hasMore, false)
  assert.equal(res.total, 0)
  assert.equal(h.calls.evaluate.some((s) => s.startsWith('/*douyin:html*/')), false)
})

test('comments：接口失败（空 body）→ 评论 DOM 兜底，只取 data-e2e 节点，统计为 null', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: fixture('comments.html') })
  const res = await h.read.comments(VIDEO_URL)
  assert.equal(res.route, 'dom')
  assert.equal(res.fallbackReason, 'empty-body')
  assert.equal(res.comments.length, 2)
  assert.deepEqual(res.hot, [])
  assert.equal(res.total, null)
  assert.equal(res.hasMore, false)
  const [a, b] = res.comments
  assert.equal(a.cid, '7400000000000000901')
  assert.equal(a.text, '这海水也太蓝了吧，是哪里呀')
  assert.equal(a.author, '海盐芝士')
  assert.equal(a.authorSecUid, 'MS4wLjABAAAAfixtureDomCommenter01')
  assert.equal(a.likes, null)
  assert.equal(a.replyCount, null)
  assert.equal(a.createdAt, null)
  assert.deepEqual(a.replies, [])
  assert.equal(b.text, '已收藏，下个月就去')
  assert.equal(b.author, '晚风收集者')
  assertNoLeak(res)
})

test('comments：接口失败且 DOM 也没有评论 → PlatformError(unavailable)', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: '<html><body><div id="root"></div></body></html>' })
  await rejectsPlatform(h.read.comments(VIDEO_URL), 'unavailable', 'empty-body')
})

test('comments：接口业务码 8 → PlatformError(login) + onBlocked 一次；评论非法 ref → INVALID_INPUT', async () => {
  const h = createHarness({ api: () => jsonResponse({ status_code: 8 }) })
  await rejectsPlatform(h.read.comments(VIDEO_URL), 'login')
  assert.deepEqual(h.calls.blocked, ['login'])
  const h2 = commentsHarness()
  await rejectsCode(h2.read.comments('https://example.com/x'), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h2.read.comments({}), ERROR_CODES.INVALID_INPUT)
  assert.equal(h2.calls.withPage.length, 0)
})

test('replies：单独读某楼楼中楼；非法评论编号 → INVALID_INPUT', async () => {
  const h = commentsHarness()
  const res = await h.read.replies(VIDEO_URL, '7400000000000000101')
  assert.equal(res.route, 'api')
  assert.equal(res.commentId, '7400000000000000101')
  assert.equal(res.awemeId, VIDEO_ID)
  assert.equal(res.replies.length, 2)
  assert.equal(res.replies[0].cid, '7400000000000000202')
  assert.equal(h.calls.api[0].params.item_id, VIDEO_ID)
  assert.equal(h.calls.api[0].params.comment_id, '7400000000000000101')
  await rejectsCode(h.read.replies(VIDEO_URL, 'abc'), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.replies(VIDEO_URL, ''), ERROR_CODES.INVALID_INPUT)
  const h2 = createHarness({ api: () => rawResponse('') })
  await rejectsPlatform(h2.read.replies(VIDEO_URL, '7400000000000000101'), 'unavailable', 'empty-body')
})

// ================= 7. 用户主页 / 作品（B09） =================

test('userProfile：接口成功 → 资料字段归一，url 规范，请求带 sec_user_id', async () => {
  const h = createHarness({ api: (p) => (p === API.profileOther ? jsonResponse(fixtureJson('profile-api.json')) : rawResponse('')) })
  const u = await h.read.userProfile(SEC_UID)
  assert.equal(u.site, 'douyin')
  assert.equal(u.secUid, SEC_UID)
  assert.equal(u.uid, '10001')
  assert.equal(u.nickname, '海边的小鱼')
  assert.equal(u.uniqueId, 'xiaoyu_sea')
  assert.equal(u.signature, '记录每一次出发')
  assert.equal(u.avatar, 'https://p3.douyinpic.com/aweme/fixture-avatar-large.jpeg')
  assert.equal(u.followers, 23000)
  assert.equal(u.following, 128)
  assert.equal(u.videos, 42)
  assert.equal(u.likes, 56000)
  assert.equal(u.url, USER_URL)
  assert.equal(u.route, 'api')
  assert.equal(h.calls.goto[0], USER_URL)
  assert.equal(h.calls.api[0].params.sec_user_id, SEC_UID)
  assert.equal(h.calls.api[0].params.source, 'channel_pc_web')
  assertNoLeak(u)
  // 也可以传主页链接
  const h2 = createHarness({ api: (p) => (p === API.profileOther ? jsonResponse(fixtureJson('profile-api.json')) : rawResponse('')) })
  const u2 = await h2.read.userProfile(USER_URL + '?from=search')
  assert.equal(u2.secUid, SEC_UID)
  assert.equal(h2.calls.goto[0], USER_URL)
})

test('userProfile：接口返回的主页不是这一位 → unavailable(id-mismatch)', async () => {
  const json = fixtureJson('profile-api.json')
  json.user.sec_uid = 'MS4wLjABAAAAsomeoneElseEntirely'
  const h = createHarness({ api: () => jsonResponse(json), html: fixture('profile.html') })
  await rejectsPlatform(h.read.userProfile(SEC_UID), 'unavailable', 'id-mismatch')
})

test('userProfile：接口失败 → 主页 HTML 兜底，计数从可见文本换算，字段齐全', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: fixture('profile.html') })
  const u = await h.read.userProfile(SEC_UID)
  assert.equal(u.route, 'dom')
  assert.equal(u.fallbackReason, 'empty-body')
  assert.equal(u.secUid, SEC_UID)
  assert.equal(u.nickname, '海边的小鱼')
  assert.equal(u.uniqueId, 'xiaoyu_sea')
  assert.equal(u.signature, '记录每一次出发')
  assert.equal(u.avatar, 'https://p3.douyinpic.com/aweme/fixture-dom-avatar.jpeg')
  assert.equal(u.followers, 23000)
  assert.equal(u.following, 128)
  assert.equal(u.likes, 56000)
  assert.equal(u.videos, 42)
  assert.equal(u.url, USER_URL)
  assertNoLeak(u)
})

test('userProfile：接口失败且 HTML 无资料 → unavailable；非法输入 → INVALID_INPUT', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: '<html><head><title>抖音</title></head><body></body></html>' })
  await rejectsPlatform(h.read.userProfile(SEC_UID), 'unavailable', 'empty-body')
  const h2 = createHarness()
  await rejectsCode(h2.read.userProfile('not a sec uid'), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h2.read.userProfile('https://www.bilibili.com/space/1'), ERROR_CODES.INVALID_INPUT)
  assert.equal(h2.calls.withPage.length, 0)
})

test('userVideos：接口成功 → 候选数组（过滤直播），参数与 limit/cursor 生效', async () => {
  const h = createHarness({ api: (p) => (p === API.userPosts ? jsonResponse(fixtureJson('user-posts-api.json')) : rawResponse('')) })
  const list = await h.read.userVideos(SEC_UID)
  assert.deepEqual(list.map((x) => x.id), ['7300000000000000041', '7300000000000000042'])
  assert.equal(list[0].title, '海边日落延时摄影')
  assert.equal(list[0].author, '海边的小鱼')
  assert.equal(list[0].cover, 'https://p3.douyinpic.com/aweme/post-cover-1.jpeg')
  assert.equal(list[0].duration, 15)
  assert.equal(list[0].likes, 1234)
  assert.equal(list[0].route, 'api')
  assert.equal(list[1].duration, 28)
  const call = h.calls.api[0]
  assert.equal(call.path, API.userPosts)
  assert.equal(call.params.sec_user_id, SEC_UID)
  assert.equal(call.params.count, '12')
  assert.equal(call.params.max_cursor, '0')
  assert.equal(call.params.publish_video_strategy_type, '2')
  const h2 = createHarness({ api: (p) => (p === API.userPosts ? jsonResponse(fixtureJson('user-posts-api.json')) : rawResponse('')) })
  const one = await h2.read.userVideos(USER_URL, { limit: 1, cursor: 1759700000000 })
  assert.equal(one.length, 1)
  assert.equal(h2.calls.api[0].params.count, '1')
  assert.equal(h2.calls.api[0].params.max_cursor, '1759700000000')
  assertNoLeak(list)
})

test('userVideos：接口成功但列表为空 → 如实返回 []（不再猜 DOM）', async () => {
  const h = createHarness({ api: () => jsonResponse({ status_code: 0, aweme_list: [] }), html: fixture('user-videos.html') })
  assert.deepEqual(await h.read.userVideos(SEC_UID), [])
  assert.equal(h.calls.evaluate.some((s) => s.startsWith('/*douyin:html*/')), false)
})

test('userVideos：接口失败 → 主页视频锚点 DOM 兜底，作者/统计为 null', async () => {
  const h = createHarness({ api: () => rawResponse('not json'), html: fixture('user-videos.html') })
  const list = await h.read.userVideos(SEC_UID)
  assert.deepEqual(list.map((x) => x.id), ['7300000000000000041', '7300000000000000042'])
  assert.equal(list[0].route, 'dom')
  assert.equal(list[0].fallbackReason, 'non-json')
  assert.equal(list[0].title, '海边日落延时摄影')
  assert.equal(list[0].cover, 'https://p3.douyinpic.com/aweme/post-dom-1.jpeg')
  assert.equal(list[0].author, null)
  assert.equal(list[0].likes, null)
  assert.equal(list[0].duration, null)
  assert.equal(list[1].title, '清晨的渔港')
  assertNoLeak(list)
})

test('userVideos：接口与 DOM 都失败 → unavailable；非法用户输入 → INVALID_INPUT', async () => {
  const h = createHarness({ api: () => rawResponse(''), html: '<html><body></body></html>' })
  await rejectsPlatform(h.read.userVideos(SEC_UID), 'unavailable', 'empty-body')
  const h2 = createHarness()
  await rejectsCode(h2.read.userVideos('??'), ERROR_CODES.INVALID_INPUT)
  assert.equal(h2.calls.withPage.length, 0)
})

// ================= 8. 关注列表与关注更新（B07） =================

test('followings：先取当前账号，再用第三方验证过的参数读关注列表；max_time 来自注入时钟', async () => {
  const clock = fakeClock()
  const expected = Math.floor(clock.now() / 1000)
  const h = createHarness({
    clock,
    api: (path) => {
      if (path === API.profileSelf) return jsonResponse(fixtureJson('following-self-api.json'))
      if (path === API.followingList) return jsonResponse(fixtureJson('following-api.json'))
      return rawResponse('')
    },
  })
  const res = await h.read.followings()
  assert.equal(res.route, 'api')
  assert.equal(res.hasMore, true)
  assert.equal(res.total, 58)
  assert.equal(res.nextMaxTime, '1760000000')
  assert.equal(res.users.length, 2)
  assert.equal(res.users[0].site, 'douyin')
  assert.equal(res.users[0].secUid, SEC_UID)
  assert.equal(res.users[0].uid, '10001')
  assert.equal(res.users[0].nickname, '海边的小鱼')
  assert.equal(res.users[0].uniqueId, 'xiaoyu_sea')
  assert.equal(res.users[0].followers, 23000)
  assert.equal(res.users[0].following, 128)
  assert.equal(res.users[0].videos, 42)
  assert.equal(res.users[0].likes, 56000)
  assert.equal(res.users[0].avatar, 'https://p3.douyinpic.com/aweme/fixture-avatar.jpeg')
  assert.equal(res.users[0].url, USER_URL)
  assert.equal(res.users[1].nickname, '胡同漫游者')
  assert.equal(res.users[1].uniqueId, null, '空串归一为 null')
  assert.equal(res.users[1].signature, null)
  assert.equal(h.calls.goto[0], 'https://www.douyin.com/')
  assert.equal(h.calls.api.length, 2)
  const self = h.calls.api[0]
  assert.equal(self.path, API.profileSelf)
  assert.equal(self.params.publish_video_strategy_type, '2')
  assert.equal(self.params.source, 'channel_pc_web')
  assert.equal(self.params.personal_center_strategy, '1')
  const list = h.calls.api[1]
  assert.equal(list.path, API.followingList)
  assert.equal(list.params.user_id, '90001')
  assert.equal(list.params.sec_user_id, 'MS4wLjABAAAAfixtureSelfSecUid0001')
  assert.equal(list.params.offset, '0')
  assert.equal(list.params.min_time, '0')
  assert.equal(list.params.max_time, String(expected))
  assert.equal(list.params.count, '20')
  assert.equal(list.params.source_type, '1')
  assert.equal(list.params.is_top, '1')
  assert.equal(list.params.gps_access, '0')
  assert.equal(list.params.address_book_access, '0')
  assert.equal(list.params.version_code, '170400')
  assert.equal(list.params.version_name, '17.4.0')
  assert.equal(list.params.device_platform, 'webapp')
  assert.equal(list.params.aid, '6383')
  assertNoLeak(res)
})

test('followings：count/limit 与显式 maxTime 透传，时钟推进后默认 max_time 跟着变', async () => {
  const clock = fakeClock(1760000000000)
  const h = createHarness({
    clock,
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : jsonResponse(fixtureJson('following-api.json'))),
  })
  await h.read.followings({ count: 5, maxTime: 1759999999 })
  assert.equal(h.calls.api[1].params.count, '5')
  assert.equal(h.calls.api[1].params.max_time, '1759999999')
  clock.advance(3600 * 1000)
  const h2 = createHarness({
    clock,
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : jsonResponse(fixtureJson('following-api.json'))),
  })
  await h2.read.followings({ limit: 99 })
  assert.equal(h2.calls.api[1].params.count, '50')
  assert.equal(h2.calls.api[1].params.max_time, String(Math.floor(clock.now() / 1000)))
})

test('followings：隐私限制 status_code=2096 → 空列表 + reason=privacy-restricted（不伪造）', async () => {
  const h = createHarness({
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : jsonResponse({ status_code: 2096, status_msg: '由于对方隐私设置，无法查看', followings: [] })),
  })
  const res = await h.read.followings()
  assert.deepEqual(res, { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'privacy-restricted' })
  assert.equal(JSON.stringify(res).includes('隐私'), false)
})

test('followings：接口业务码 8（未登录）→ 空列表 + reason=login-required，onBlocked 一次', async () => {
  const h = createHarness({
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : jsonResponse({ status_code: 8, status_msg: '请先登录' })),
  })
  const res = await h.read.followings()
  assert.deepEqual(res, { users: [], hasMore: false, total: null, nextMaxTime: null, reason: 'login-required' })
  assert.deepEqual(h.calls.blocked, ['login'])
})

test('followings：页面被验证码/登录/受限/限流挡住 → 空列表 + 对应 reason，不抛；onBlocked 按状态通知', async () => {
  const expect = [
    ['verify', 'verify-required', ['verify']],
    ['login', 'login-required', ['login']],
    ['restricted', 'restricted', ['restricted']],
    ['rate_limit', 'rate-limit', []],
  ]
  for (const [state, reason, notified] of expect) {
    const h = createHarness({ state })
    const res = await h.read.followings()
    assert.deepEqual(res, { users: [], hasMore: false, total: null, nextMaxTime: null, reason }, state)
    assert.deepEqual(h.calls.blocked, notified, state)
    assert.equal(h.calls.api.length, 0, state)
  }
})

test('followings：withPage 自己报登录（公共夹具）→ reason=login-required 且外部 onBlocked 一次', async () => {
  const pa = fakePlatformAccounts({ state: 'login' })
  const blocked = []
  const read = createDouyinRead({ platformAccounts: pa, config: { douyin: true, browserEnabled: true }, clock: fakeClock(), onBlocked: (s) => blocked.push(s) })
  const res = await read.followings()
  assert.equal(res.reason, 'login-required')
  assert.deepEqual(res.users, [])
  assert.deepEqual(blocked, ['login'])
})

test('followings：当前账号资料拿不到或列表字段缺失 → 空列表 + 具体 reason；配置关闭仍抛 NOT_CONFIGURED', async () => {
  const h = createHarness({ api: (path) => (path === API.profileSelf ? jsonResponse({ status_code: 0, user: {} }) : rawResponse('')) })
  const r1 = await h.read.followings()
  assert.equal(r1.reason, 'self-missing')
  const h2 = createHarness({
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : jsonResponse({ status_code: 0 })),
  })
  const r2 = await h2.read.followings()
  assert.equal(r2.reason, 'following-list-missing')
  assert.deepEqual(r2.users, [])
  const h3 = createHarness({
    api: (path) => (path === API.profileSelf ? jsonResponse(fixtureJson('following-self-api.json')) : rawResponse('')),
  })
  const r3 = await h3.read.followings()
  assert.equal(r3.reason, 'empty-body')
  const off = createDouyinRead({ platformAccounts: h3.platformAccounts, config: { douyin: false } })
  await rejectsCode(off.followings(), ERROR_CODES.NOT_CONFIGURED)
})

test('followingFeed：接口成功 → 关注更新候选；参数 count/cursor；失败/未登录按 PlatformError', async () => {
  const h = createHarness({ api: (p) => (p === API.followingFeed ? jsonResponse(fixtureJson('following-feed-api.json')) : rawResponse('')) })
  const list = await h.read.followingFeed()
  assert.deepEqual(list.map((x) => x.id), ['7300000000000000061', '7300000000000000062'])
  assert.equal(list[0].title, '关注的人刚发的：雪后的故宫角楼')
  assert.equal(list[0].author, '胡同漫游者')
  assert.equal(list[0].route, 'api')
  assert.equal(h.calls.api[0].params.count, '10')
  assert.equal(h.calls.api[0].params.cursor, '0')
  assert.equal(h.calls.goto[0], 'https://www.douyin.com/')
  const h2 = createHarness({ api: (p) => (p === API.followingFeed ? jsonResponse({ status_code: 8 }) : rawResponse('')) })
  await rejectsPlatform(h2.read.followingFeed({ limit: 5 }), 'login')
  assert.deepEqual(h2.calls.blocked, ['login'])
  assert.equal(h2.calls.api[0].params.count, '5')
  const h3 = createHarness({ api: () => rawResponse('') })
  await rejectsPlatform(h3.read.followingFeed(), 'unavailable', 'empty-body')
})

// ================= 9. 字幕（B15） =================

test('字幕：subtitle/subtitles 恒返回 null，不触页面；非法 ref 仍 INVALID_INPUT', async () => {
  const h = createHarness()
  assert.equal(await h.read.subtitle(VIDEO_URL), null)
  assert.equal(await h.read.subtitles(VIDEO_URL), null)
  assert.equal(await h.read.subtitle({ id: VIDEO_ID }), null)
  assert.equal(await h.read.subtitles({ url: VIDEO_URL }), null)
  assert.equal(h.calls.withPage.length, 0)
  assert.equal(h.calls.evaluate.length, 0)
  await rejectsCode(h.read.subtitle('https://example.com/x'), ERROR_CODES.INVALID_INPUT)
  await rejectsCode(h.read.subtitles({}), ERROR_CODES.INVALID_INPUT)
  // 配置没开时字幕接口也不抛（它只是如实说没有字幕）
  const off = createDouyinRead({ config: {} })
  assert.equal(await off.subtitle(VIDEO_URL), null)
})

// ================= 10. 视频直链 / 音频输入（W7 audio） =================

test('audio：iesdouyin 分享页 _ROUTER_DATA → play_addr，playwm 换 play，带 Referer/UA', async () => {
  const h = createHarness({
    html: (url) => (url.startsWith('https://www.iesdouyin.com/share/video/') ? fixture('share-video.html') : ''),
  })
  const res = await h.read.audio(VIDEO_URL)
  assert.equal(res.url, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fixture&ratio=720p&line=0')
  assert.equal(res.container, 'video')
  assert.equal(res.route, 'share')
  assert.equal(res.headers.Referer, 'https://www.douyin.com/')
  assert.match(res.headers['User-Agent'], /Mozilla\/5\.0/)
  assert.equal(h.calls.goto[0], `https://www.iesdouyin.com/share/video/${VIDEO_ID}/`)
  assert.equal(h.calls.api.length, 0)
  assertNoLeak(res)
})

test('audio：分享页没有直链（blob）→ 回退详情接口 play_addr', async () => {
  const h = createHarness({
    html: (url) => (url.startsWith('https://www.iesdouyin.com/') ? fixture('share-video-blob.html') : ''),
    api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')),
  })
  const res = await h.read.audio(VIDEO_URL)
  assert.equal(res.route, 'api')
  assert.equal(res.url, 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fixture&ratio=720p&line=0')
  assert.equal(res.headers.Referer, 'https://www.douyin.com/')
  assert.equal(res.container, 'video')
  assert.equal(h.calls.goto[0], `https://www.iesdouyin.com/share/video/${VIDEO_ID}/`)
  assert.equal(h.calls.goto[1], VIDEO_URL)
  assert.equal(h.calls.api[0].params.aweme_id, VIDEO_ID)
})

test('audio：分享页与详情接口都不行时，再看页面 <video> 的非 blob 直链', async () => {
  const h = createHarness({
    html: (url) => (url.startsWith('https://www.iesdouyin.com/') ? fixture('share-video-blob.html') : ''),
    api: () => rawResponse(''),
    videoSrc: { ok: true, src: 'https://v3-web.douyinvod.com/fixture/video.mp4?token=abc' },
  })
  const res = await h.read.audio(VIDEO_URL)
  assert.equal(res.route, 'dom')
  assert.equal(res.url, 'https://v3-web.douyinvod.com/fixture/video.mp4?token=abc')
  assert.equal(res.headers.Referer, 'https://www.douyin.com/')
})

test('audio：都拿不到 → {reason:"douyin-audio-unavailable", supported:false}，不伪造链接', async () => {
  const h = createHarness({
    html: (url) => (url.startsWith('https://www.iesdouyin.com/') ? fixture('share-video-blob.html') : ''),
    api: () => rawResponse(''),
    videoSrc: { ok: false, reason: 'no-video' },
  })
  const res = await h.read.audio(VIDEO_URL)
  assert.equal(res.reason, 'douyin-audio-unavailable')
  assert.equal(res.supported, false)
  assert.equal(res.url, undefined)
  assert.equal(res.cause, 'share-no-media')
})

test('audio：分享页被验证码/登录挡住 → 照常抛 PlatformError 并通知 onBlocked；配置关闭 → NOT_CONFIGURED', async () => {
  const h = createHarness({ state: 'verify' })
  await rejectsPlatform(h.read.audio(VIDEO_URL), 'verify')
  assert.deepEqual(h.calls.blocked, ['verify'])
  const off = createDouyinRead({ platformAccounts: h.platformAccounts, config: { douyin: true, browserEnabled: false } })
  await rejectsCode(off.audio(VIDEO_URL), ERROR_CODES.NOT_CONFIGURED)
  const h2 = createHarness()
  await rejectsCode(h2.read.audio('https://example.com/x'), ERROR_CODES.INVALID_INPUT)
})

test('parseShareMedia：_ROUTER_DATA 解析与 blob 拒绝（纯函数）', () => {
  assert.equal(parseShareMedia(fixture('share-video.html')), 'https://aweme.snssdk.com/aweme/v1/play/?video_id=v0300fixture&ratio=720p&line=0')
  assert.equal(parseShareMedia(fixture('share-video-blob.html')), null)
  assert.equal(parseShareMedia('<html><body></body></html>'), null)
})

// ================= 11. 抽帧（W7 captureFrames） =================

test('captureFrames：页面没有 videoFrame 能力 → {shots:[], reason}，不抛', async () => {
  const h = createHarness({ noVideoFrame: true })
  const res = await h.read.captureFrames(VIDEO_URL)
  assert.deepEqual(res, { shots: [], reason: 'no-video-frame-capability' })
  assert.equal(h.calls.goto[0], VIDEO_URL)
  assert.equal(h.calls.waitForSelector[0][0], 'video')
})

test('captureFrames：在前 80% 时长里均匀取帧（避开结尾自动播放提示），data 为 JPEG Buffer，second 保留一位小数', async () => {
  const h = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: true, duration: 10, ready: true, currentTime: 0 } })
  const res = await h.read.captureFrames(VIDEO_URL, { count: 3 })
  assert.equal(res.shots.length, 3)
  assert.deepEqual(res.shots.map((s) => s.second), [1.3, 4, 6.7])
  for (const shot of res.shots) {
    assert.equal(Buffer.isBuffer(shot.data), true)
    assert.equal(shot.data[0], 0xff)
    assert.equal(shot.data[1], 0xd8)
    assert.equal(shot.mime, 'image/jpeg')
  }
  assert.equal(h.calls.videoFrame, 3)
  assert.equal(h.calls.evaluate.filter((s) => s.startsWith('/*douyin:frame-seek*/')).length, 3)
  assert.equal(res.reason, undefined)
  assertNoLeak(res.shots.map((s) => ({ ...s, data: undefined })))
})

test('captureFrames：data URL 前缀可解；seconds 指定秒数去重排序并截到 6 个；count 夹在 1..6', async () => {
  const h = createHarness({ videoFrame: 'data:image/jpeg;base64,' + JPEG_B64, frameInfo: { ok: true, duration: 30, ready: true } })
  const res = await h.read.captureFrames(VIDEO_URL, { seconds: [5, 1, 5, 3], count: 99 })
  assert.deepEqual(res.shots.map((s) => s.second), [1, 3, 5])
  const h2 = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: true, duration: 12, ready: true } })
  const res2 = await h2.read.captureFrames(VIDEO_URL, { count: 99 })
  assert.equal(res2.shots.length, 6)
  assert.deepEqual(res2.shots.map((s) => s.second), [0.8, 2.4, 4, 5.6, 7.2, 8.8])
  const h3 = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: true, duration: 30, ready: true } })
  const res3 = await h3.read.captureFrames(VIDEO_URL, { seconds: [1, 2, 3, 4, 5, 6, 7, 8], count: 0 })
  assert.equal(res3.shots.length, 6)
  assert.deepEqual(res3.shots.map((s) => s.second), [1, 2, 3, 4, 5, 6])
})

test('captureFrames：读不到视频时长时只取第 0 秒一帧；视频不存在/数据非法/取帧失败如实给 reason', async () => {
  const h = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: true, duration: null, ready: true } })
  const res = await h.read.captureFrames(VIDEO_URL, { count: 3 })
  assert.equal(res.shots.length, 1)
  assert.equal(res.shots[0].second, 0)
  const hNo = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: false, reason: 'no-video' } })
  assert.deepEqual(await hNo.read.captureFrames(VIDEO_URL), { shots: [], reason: 'no-video' })
  const hBad = createHarness({ videoFrame: 'not-a-jpeg', frameInfo: { ok: true, duration: 5, ready: true } })
  const bad = await hBad.read.captureFrames(VIDEO_URL, { count: 1 })
  assert.deepEqual(bad, { shots: [], reason: 'invalid-frame-data' })
  const hThrow = createHarness({ videoFrame: () => { throw new Error('capture failed') }, frameInfo: { ok: true, duration: 5, ready: true } })
  const failed = await hThrow.read.captureFrames(VIDEO_URL, { count: 1 })
  assert.deepEqual(failed, { shots: [], reason: 'video-frame-failed' })
})

// v14 实测：seek 时暂停视频，抖音在画面正中盖播放图标 → videoFrame 遮挡检查返回 undefined → 曾被误报 invalid-frame-data。

// v14 实测：抖音页面的 window.fetch 是签名包装，偶发永不 resolve，评论读取卡到 puppeteer protocolTimeout（184s）。
test('页内接口脚本自带时限：fetch 永不返回且不理会 signal 时，按时返回 fetch-timeout', async (t) => {
  const h = createHarness({ api: () => rawResponse('{"status_code":0,"comments":[]}') })
  await h.read.comments(VIDEO_URL, { limit: 1, includeReplies: false })
  const script = h.calls.apiScripts[0]
  assert.ok(script.includes('Promise.race') && script.includes('fetch-timeout'))

  const savedFetch = globalThis.fetch
  let seenSignal = null
  globalThis.fetch = (url, init) => { seenSignal = init && init.signal; return new Promise(() => {}) }
  t.mock.timers.enable({ apis: ['setTimeout'] })
  try {
    const p = (0, eval)(script)
    await Promise.resolve()
    t.mock.timers.tick(API_FETCH_TIMEOUT_MS - 1)
    let settled = false
    p.then(() => { settled = true })
    await Promise.resolve()
    assert.equal(settled, false, '时限前不应返回')
    t.mock.timers.tick(1)
    assert.deepEqual(await p, { status: 0, ok: false, text: '', error: 'fetch-timeout' })
    assert.equal(seenSignal && seenSignal.aborted, true, '到点同时 abort 真实请求')
  } finally {
    globalThis.fetch = savedFetch
  }
})

test('classifyApiRaw：fetch-timeout 单独分类，不和网络失败混在一起', () => {
  assert.deepEqual(classifyApiRaw({ status: 0, ok: false, text: '', error: 'fetch-timeout' }), { ok: false, cause: 'fetch-timeout' })
  assert.deepEqual(classifyApiRaw({ status: 0, ok: false, text: '', error: 'fetch-failed' }), { ok: false, cause: 'network' })
})
// v14 实测：seek 时暂停视频，抖音在画面正中盖播放图标 → videoFrame 遮挡检查返回 undefined → 曾被误报 invalid-frame-data。
test('captureFrames：videoFrame 返回空（遮挡/不可见）报 video-frame-hidden，不冒充数据非法', async () => {
  for (const empty of [undefined, null, '']) {
    const h = createHarness({ videoFrame: () => empty, frameInfo: { ok: true, duration: 5, ready: true } })
    assert.deepEqual(await h.read.captureFrames(VIDEO_URL, { count: 2 }), { shots: [], reason: 'video-frame-hidden' })
  }
})

test('frameSeekScript：seek 完恢复播放再截图（暂停图标会挡住画面）', async () => {
  const listeners = {}
  const video = {
    readyState: 4, duration: 12, currentTime: 1, paused: false, played: 0,
    getBoundingClientRect: () => ({ width: 800, height: 450 }),
    pause() { this.paused = true },
    play() { this.paused = false; this.played++; return Promise.resolve() },
    addEventListener(name, fn) { listeners[name] = fn },
    removeEventListener() {},
  }
  Object.defineProperty(video, 'currentTime', { get() { return this._t ?? 1 }, set(t) { this._t = t; queueMicrotask(() => listeners.seeked && listeners.seeked()) }, configurable: true })
  const saved = globalThis.document
  globalThis.document = { querySelectorAll: () => [video] }
  try {
    const res = await (0, eval)(frameSeekScript(9))
    assert.equal(res.ok, true)
    assert.equal(res.currentTime, 9)
    assert.equal(video.paused, false, '截图前视频应在播放')
    assert.equal(video.played, 1)
  } finally {
    if (saved === undefined) delete globalThis.document
    else globalThis.document = saved
  }
})

test('captureFrames：配置关闭 → NOT_CONFIGURED；验证码 → PlatformError(verify)；非法 ref → INVALID_INPUT', async () => {
  const h = createHarness()
  const off = createDouyinRead({ platformAccounts: h.platformAccounts, config: { douyin: true } })
  await rejectsCode(off.captureFrames(VIDEO_URL), ERROR_CODES.NOT_CONFIGURED)
  const h2 = createHarness({ state: 'verify' })
  await rejectsPlatform(h2.read.captureFrames(VIDEO_URL), 'verify')
  assert.deepEqual(h2.calls.blocked, ['verify'])
  const h3 = createHarness()
  await rejectsCode(h3.read.captureFrames('https://example.com/x'), ERROR_CODES.INVALID_INPUT)
  assert.equal(h3.calls.withPage.length, 0)
})

test('captureFrames：与 W7 frames 的约定形状一致（shots[].data 可直接被 Buffer 消费）', async () => {
  const h = createHarness({ videoFrame: JPEG_B64, frameInfo: { ok: true, duration: 4, ready: true } })
  const res = await h.read.captureFrames({ url: VIDEO_URL, accountId: 'dy-1', public: true }, { count: 2 })
  assert.equal(res.shots.length, 2)
  for (const shot of res.shots) {
    assert.equal(Number.isFinite(shot.second), true)
    assert.equal(shot.mime, 'image/jpeg')
    assert.equal(Buffer.isBuffer(shot.data), true)
    assert.equal(shot.data.subarray(0, 3).toString('hex'), 'ffd8ff')
  }
})

// ================= 12. 输出卫生：无脚本/凭据/本地路径泄漏 =================

test('所有对外结果都不含 cookie/脚本源码/本地路径/原始 blob 链接', async () => {
  const outputs = []
  const h = createHarness({ api: (p) => (p === API.detail ? jsonResponse(fixtureJson('detail-api.json')) : rawResponse('')) })
  outputs.push(await h.read.videoDetail(VIDEO_URL))
  const h2 = commentsHarness()
  outputs.push(await h2.read.comments(VIDEO_URL))
  const h3 = createHarness({ api: (p) => (p === API.profileOther ? jsonResponse(fixtureJson('profile-api.json')) : rawResponse('')) })
  outputs.push(await h3.read.userProfile(SEC_UID))
  const h4 = createHarness({ api: (p) => (p === API.search ? jsonResponse(fixtureJson('search-api.json')) : rawResponse('')) })
  outputs.push(await h4.read.search('北京'))
  for (const out of outputs) assertNoLeak(out)
})

test('页面脚本只读：不包含点击/输入/发布/写接口', () => {
  const source = readFileSync(join(HERE, '..', 'lib', 'adapters', 'douyin-read.mjs'), 'utf8')
    + readFileSync(join(HERE, '..', 'lib', 'adapters', 'douyin', 'selectors.mjs'), 'utf8')
  for (const banned of ['.click(', '.type(', '.fill(', '.press(', 'dispatchEvent', 'requestSubmit', 'XMLHttpRequest', "method: 'POST'", 'method: "POST"']) {
    assert.equal(source.includes(banned), false, `read-only adapter must not contain ${banned}`)
  }
  // 接口白名单只有 /aweme/v1/web/ 下的只读 GET 路径
  for (const path of Object.values(API)) {
    assert.match(path, /^\/aweme\/v1\/web\/[a-z0-9_/]+\/$/)
    assert.equal(/publish|create|send|delete|update|follow\/action/.test(path), false)
  }
  assert.equal(API.followingList, '/aweme/v1/web/user/following/list/')
})

test('comments：pages 在同一页面里按 cursor 翻页并去重，hasMore=false 就停；最多 5 页', async () => {
  const first = fixtureJson('comments-api.json')
  const second = { ...fixtureJson('comments-api.json'), cursor: 40, has_more: 0 }
  second.comments = [{ ...first.comments[0] }, { ...first.comments[0], cid: '7400000000000000199', text: '第二页的新评论', reply_comment_total: 0 }]
  const h = createHarness({
    api: (path, params) => {
      if (path === API.comments) return jsonResponse(params.cursor === '0' ? first : second)
      return rawResponse('')
    },
  })
  const res = await h.read.comments(VIDEO_URL, { pages: 3, includeReplies: false })
  const listCalls = h.calls.api.filter((c) => c.path === API.comments)
  assert.deepEqual(listCalls.map((c) => c.params.cursor), ['0', '20'], '第二页 has_more=0 后不再翻')
  assert.equal(h.calls.goto.length, 1, '翻页不重复跳转')
  assert.equal(res.comments.length, 4, '重复评论去掉，新评论追加')
  assert.equal(res.comments.at(-1).text, '第二页的新评论')
  assert.equal(res.hasMore, false)
  assert.equal(res.cursor, '40')
  // 默认 1 页
  const h1 = commentsHarness()
  await h1.read.comments(VIDEO_URL, { includeReplies: false })
  assert.equal(h1.calls.api.filter((c) => c.path === API.comments).length, 1)
  // 上限 5 页
  let n = 0
  const h5 = createHarness({ api: (path) => (path === API.comments ? jsonResponse({ ...first, cursor: 20 + 20 * n++ }) : rawResponse('')) })
  await h5.read.comments(VIDEO_URL, { pages: 99, includeReplies: false })
  assert.equal(h5.calls.api.filter((c) => c.path === API.comments).length, 5)
})

test('comments：短链先跳转再从落地地址取 id；落地不是视频页 → unavailable(short-link-unresolved)', async () => {
  const comments = fixtureJson('comments-api.json')
  const h = createHarness({
    landing: () => `https://www.douyin.com/video/${VIDEO_ID}?previous_page=app_code_link`,
    api: (path) => (path === API.comments ? jsonResponse(comments) : rawResponse('')),
  })
  const res = await h.read.comments({ url: 'https://v.douyin.com/iAbCdEf/' }, { includeReplies: false })
  assert.equal(h.calls.goto[0], 'https://v.douyin.com/iAbCdEf/')
  assert.equal(h.calls.api[0].params.aweme_id, VIDEO_ID)
  assert.equal(res.awemeId, VIDEO_ID)
  const bad = createHarness({ landing: () => 'https://www.douyin.com/' })
  await rejectsPlatform(bad.read.comments('https://v.douyin.com/iAbCdEf/'), 'unavailable', 'short-link-unresolved')
  assert.equal(bad.calls.api.length, 0)
})
test('comments 顺带读弹幕：按时长均匀分段（最多 4 段，每段 32 秒），丢广告，offset 换成秒；没给 danmaku 不读；读失败只带原因', async () => {
  const comments = fixtureJson('comments-api.json')
  const dm = (start) => jsonResponse({ status_code: 0, total: 57, danmaku_list: [
    { text: ` 哈哈哈 ${start}`, offset_time: start + 1500, digg_count: 3 },
    { text: '广告', offset_time: start + 2000, is_ad: true },
    { text: '   ', offset_time: start },
  ] })
  const h = createHarness({ api: (path, params) => (path === API.comments ? jsonResponse(comments) : path === API.danmaku ? dm(Number(params.start_time)) : rawResponse('')) })
  const res = await h.read.comments({ url: VIDEO_URL }, { includeReplies: false, danmaku: { durationMs: 200000 } })
  const segs = h.calls.api.filter((c) => c.path === API.danmaku).map((c) => [c.params.start_time, c.params.end_time, c.params.item_id])
  assert.deepEqual(segs, [['0', '32000', VIDEO_ID], ['56000', '88000', VIDEO_ID], ['112000', '144000', VIDEO_ID], ['168000', '200000', VIDEO_ID]])
  assert.equal(h.calls.goto.length, 1, '同一个页面里读，不多开页')
  assert.equal(res.danmaku.total, 57)
  assert.deepEqual(res.danmaku.items.map((d) => [d.at, d.text]), [[1, '哈哈哈 0'], [57, '哈哈哈 56000'], [113, '哈哈哈 112000'], [169, '哈哈哈 168000']])
  // 短视频 / 时长未知：只读一段
  const h1 = createHarness({ api: (path) => (path === API.comments ? jsonResponse(comments) : dm(0)) })
  await h1.read.comments({ url: VIDEO_URL }, { includeReplies: false, danmaku: { durationMs: 0 } })
  assert.equal(h1.calls.api.filter((c) => c.path === API.danmaku).length, 1)
  // 没要弹幕：不读
  const h0 = createHarness({ api: (path) => (path === API.comments ? jsonResponse(comments) : dm(0)) })
  assert.equal((await h0.read.comments({ url: VIDEO_URL }, { includeReplies: false })).danmaku, undefined)
  assert.equal(h0.calls.api.filter((c) => c.path === API.danmaku).length, 0)
  // 弹幕接口失败：评论照常，弹幕带原因
  const hf = createHarness({ api: (path) => (path === API.comments ? jsonResponse(comments) : rawResponse('', 403)) })
  const rf = await hf.read.comments({ url: VIDEO_URL }, { includeReplies: false, danmaku: { durationMs: 90000 } })
  assert.ok(rf.comments.length > 0)
  assert.deepEqual(rf.danmaku, { total: 0, items: [], reason: 'http-403' })
})