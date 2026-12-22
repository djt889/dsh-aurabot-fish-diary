import { dispatcher } from './dispatcher.mjs'
import { accountService } from './account-service.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, readdirSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '../lib/client.js'
import { Library } from '../lib/video.js'
import { Journal } from '../lib/journal.js'
import { sharing } from '../lib/share.js'
import { pickSite, subscriptions, readDetail } from '../lib/sources.js'
import { browse } from '../lib/browse.js'
import { frames } from '../lib/frames.js'
import { h } from 'aurabot'
import { apply } from '../lib/index.js'

const bvid = 'BV1234567890'
const detail = {
  bvid,
  aid: 123,
  cid: 5,
  title: '三月',
  owner: { name: '山' },
  pages: [
    { page: 1, cid: 5, part: '上', duration: 100 },
    { page: 2, cid: 8, part: '下', duration: 25 },
  ],
}
const journal = () => new Journal(join(mkdtempSync(join(tmpdir(), 'bili-spec-')), 'journal.json'))

test('机器人尚未注册时定时浏览等待，不消耗每日额度和本次间隔', async () => {
  const state = journal()
  const before = structuredClone(state.data)
  const ctx = {
    bots: [],
    config: { autoBrowse: true },
    background: { think: assert.fail, cooldown: assert.fail },
  }
  const task = browse(ctx, null, state, null, null, () => true)
  assert.deepEqual(await task.run(), { count: 0 })
  assert.deepEqual(state.data, before)
})

test('后台选词和观后感解开消息气泡，保留裸文本和原标题', async () => {
  for (const wrapped of [true, false]) {
    const state = journal(),
      queries = [],
      shared = []
    const title = '原作 <message>标题</message>'
    const video = { bvid, title, author: '山', desc: '', comments: [], at: Date.now(), part: 1 }
    const answers = wrapped
      ? [
          '<message>江南<br/>湖泊</message><message>摄影</message>',
          '<message>水面<b>很静</b></message><message>光 &amp; 影<br/>山色</message>',
        ]
      : ['江南\n湖泊\n摄影', '水面很静\n光 & 影\n山色']
    const ctx = {
      h,
      bots: [{}],
      config: { maxRunsPerDay: 1, perRun: 1 },
      background: { think: async () => answers.shift() },
      text: { isSilence: (s) => !s, clean: (s) => s },
      get() {},
    }
    const videos = {
      list: async (query) => {
        queries.push(query)
        return [video]
      },
      watch: async () => video,
    }
    const task = browse(
      ctx,
      videos,
      state,
      { capture: async () => [], describe: async () => '' },
      { offer: async (entry) => shared.push(entry) },
      () => true,
    )
    assert.equal((await task.run(true)).count, 1)
    assert.deepEqual(queries, ['江南', '湖泊', '摄影'])
    assert.equal(shared[0].thought, '水面很静\n光 & 影\n山色')
    assert.equal(shared[0].title, title)
  }
})

test('原片不能直接读取时按分 P 进度条时间裁切公开预览，同一分镜图只下载一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-previews-')),
    downloads = [],
    crops = []
  const video = { bvid, cid: 23, part: 2, duration: 36, title: '预览', at: 12 }
  const sheets = ['//bimp.hdslb.com/first.jpg', '//bimp.hdslb.com/second.jpg']
  const bytes = Buffer.from([0xff, 0xd8, 0xff, 0xd9])
  const ctx = {
    config: { vision: true, shotLibrary: 10, visionFrames: 3 },
    scope: { isActive: true },
    dataDir: (x) => join(dir, x),
    logger: { debug() {} },
    media: {
      download: async (url, limit) => {
        downloads.push([url, limit])
        if (url.endsWith('video.mp4')) throw Error('HTTP 403')
        return bytes
      },
    },
    ffmpeg: {
      path: () => 'ffmpeg',
      run: async (args) => {
        const crop = args[args.indexOf('-vf') + 1]
        crops.push(crop)
        return { stdout: Buffer.concat([bytes, Buffer.from(crop)]) }
      },
    },
  }
  const client = {
    get: async (path, params) => {
      assert.equal(params.cid, 23)
      if (path.endsWith('/playurl'))
        return { durl: [{ url: 'https://cdn.bilivideo.com/video.mp4' }] }
      assert.equal(path, '/x/player/videoshot')
      assert.equal(params.index, 1)
      return {
        img_x_len: 2,
        img_y_len: 2,
        img_x_size: 8,
        img_y_size: 4,
        image: sheets,
        index: [0, 0, 5, 10, 15, 20, 25, 30],
      }
    },
  }
  const capture = frames(ctx, client, 'a')
  const shots = await capture.capture(video, true)
  assert.deepEqual(
    shots.map((s) => [s.preview, s.second, s.part]),
    [
      [true, 5, 2],
      [true, 15, 2],
      [true, 30, 2],
    ],
  )
  assert.deepEqual(crops, ['crop=8:4:8:0', 'crop=8:4:8:4', 'crop=8:4:0:4'])
  assert.deepEqual(
    downloads.slice(1),
    sheets.map((url) => ['https:' + url, 8 * 1024 * 1024]),
  )
  const state = journal(),
    target = { platform: 'sandbox', botId: 'sandbox-bot', type: 'private', id: 'admin' }
  state.recordDelivery(target, 'bot', 'frame', shots[0], Boolean)
  assert.match(state.quoteSource(target, 'bot', 'frame').text, /进度条预览帧：5 秒/)
  sheets.fill('https://other.invalid/picture')
  downloads.length = 0
  assert.deepEqual(await capture.capture(video, true), [])
  assert.equal(downloads.length, 1)
})

test('同号跨平台投递与审批重放', async () => {
  const target = { platform: 'discord', botId: 'same', type: 'group', id: '42' }
  const owner = { platform: 'telegram', botId: 'same', type: 'private', id: '42' }
  const facts = [],
    lines = []
  const log = [],
    state = journal()
  const ctx = {
    logger: { warn: assert.fail },
    get: (service) =>
      ({
        persona: { current: (target) => ({ id: 'card-' + target.platform, name: 'test' }) },
        'room-timeline': {
          enabled: () => true,
          read: (target) => ({ room: target.platform + ':' + target.id }),
          record: (...args) => lines.push(args),
        },
        'room-memory': { remember: (...args) => facts.push(args) },
      })[service],
    config: { pushTo: ['主人私聊', '白名单群'], shareLimit: 4 },
    root: {
      config: {
        owners: [{ platform: 'telegram', botId: 'same', userId: '42' }],
        inboundAccess: { groups: [target] },
      },
    },
    accessOf: () => 'whitelisted',
    bots: {
      list: () =>
        [target, owner].map((t) => ({
          id: t.botId,
          platform: t.platform,
          selfId: 'bot-user',
          status: 'online',
          sendPrivateMessage: async (id, message) => {
            log.push([{ ...t, id }, message])
            return { id: 'out-1' }
          },
          sendMessage: async (id, message) => {
            log.push([{ ...t, id }, message])
            return [{ message_id: 'out-2' }, { id: 'cover' }]
          },
        })),
      get(id, platform) {
        return this.list().find((bot) => bot.id === id && bot.platform === platform)
      },
    },
    text: { sent: Boolean },
    services: { get: () => ({ level: ({ platform }) => (platform === owner.platform ? 5 : 1) }) },
    h: (type, attrs) => ({ type, attrs }),
  }
  ctx.subscriptions = dispatcher(ctx)
  let selected = ctx.bots.list()[1]
  const share = sharing(
    ctx,
    state,
    () => true,
    selected,
    () => selected,
  )
  const item = {
    thought: '喜欢',
    bvid,
    title: '春',
    author: '春山',
    part: 2,
    desc: '山里的春天',
    comments: ['很好看'],
    cover: '',
    at: Date.now(),
  }
  await share.offer(item)
  assert.equal(facts.length, 1)
  assert.deepEqual(facts[0][0], { room: 'telegram:42', persona: 'card-telegram', user: '42' })
  assert(facts[0][1].includes(bvid))
  assert(lines[0][3].text.includes(bvid))
  assert(log.every(([to]) => to.platform === 'telegram'))
  assert.equal(state.pending().length, 0)
  const id = 'abcd1234'
  state.data.pending.push({ id, target, item, selfId: 'bot-user', expires: Date.now() + 30000 })
  await assert.rejects(() => share.decide(id, true), /变更/)
  assert.equal(log.length, 1)
  selected = ctx.bots.list()[0]
  state.data.destinations = { same: [{ ...target, binding: 'g', mode: 'all' }] }
  const groupShare = sharing(
    ctx,
    state,
    () => true,
    selected,
    () => selected,
  )
  await groupShare.decide(id, true)
  assert.deepEqual(log.at(-1)[0], target)
  await assert.rejects(() => share.decide(id, true), /过期/)
  assert.equal(log.filter(([to]) => to.platform === 'discord').length, 1)
  assert.match(state.quoteSource(owner, 'bot-user', 'out-1').text, /山里的春天/)
  for (const mid of ['out-2', 'cover']) {
    const source = state.quoteSource(target, 'bot-user', mid)
    assert.ok(source.at > 0)
    assert.match(source.text, /BV1234567890&p=2/)
    assert.match(source.text, /很好看/)
    assert.match(source.text, /UP 主：春山/)
    assert.match(source.text, /BV 号：BV1234567890/)
    assert.equal(state.quoteSource(owner, 'bot-user', mid), undefined)
    assert.equal(state.quoteSource(target, 'another-bot', mid), undefined)
    assert.equal(state.quoteSource({ ...target, type: 'private' }, 'bot-user', mid), undefined)
  }
})

test('仅发送视频帧时按真实消息回执登记，旧帧兼容，重新启动后保留', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-sources-'))
  const target = { platform: 'sandbox', botId: 'sandbox-bot', type: 'private', id: 'admin' }
  let tools, lookup, receipt
  let images = true
  const delivered = []
  const ctx = {
    config: { vision: true, shareHistory: true },
    root: { config: { enabled: true } },
    scope: { isActive: true },
    dataDir: (...names) => join(dir, ...names),
    logger: { warn: assert.fail },
    bots: {
      get: () => ({
        selfId: 'sandbox-self',
        status: 'online',
        supports: (kind) => images && kind === 'image',
        sendPrivateMessage: async (_, media) => {
          delivered.push(media)
          return receipt
        },
      }),
    },
    text: { sent: (value) => Boolean(value) && !value.skipped },
    h: { image: (url) => ({ type: 'image', attrs: { url } }) },
    get() {},
    inject() {},
    prompt() {},
    middleware() {},
    provide() {},
    setInterval() {},
    server: { get() {}, post() {} },
    tool: (factory) => {
      tools = factory
    },
    on: (name, fn) => {
      if (name === 'chat/quote-source') lookup = fn
    },
  }
  ctx.subscriptions = dispatcher(ctx)
  apply(ctx)
  tools({ target })
  const key = readdirSync(dir)
    .find((name) => name.startsWith('frames-'))
    .slice(7)
  const path = join(dir, 'frames-' + key, 'a'.repeat(32) + '.jpg')
  writeFileSync(path, 'image')
  writeFileSync(
    path + '.json',
    JSON.stringify({ bvid, title: '春', second: 7, at: 12, public: true }),
  )
  writeFileSync(
    join(dir, 'account-' + key + '.json'),
    JSON.stringify({
      history: [
        {
          bvid,
          title: '春',
          author: '花山',
          part: 2,
          at: 12,
          desc: '山与花',
          comments: ['云开了'],
        },
      ],
    }),
  )
  apply(ctx)
  const shot = tools({ target }).find((tool) => tool.name === 'bili_send_shot')
  images = false
  assert.deepEqual(
    tools({ target }).map((tool) => tool.name),
    ['bili_watch', 'bili_search', 'bili_recent_shares'],
  )
  assert.equal((await shot.execute({ query: bvid })).ok, false)
  assert.equal(delivered.length, 0)
  images = true
  const query = (messageId) => lookup({ target, selfId: 'sandbox-self', messageId })
  receipt = { skipped: true, id: 'ignored' }
  assert.deepEqual(await shot.execute({ query: bvid }), { ok: false })
  assert.equal(query('ignored'), undefined)
  receipt = true
  await shot.execute({ query: bvid })
  assert.equal(query('true'), undefined)
  receipt = [{ skipped: true, id: 'miss' }, { id: 'frame-id' }]
  await shot.execute({ query: bvid })
  assert.equal(delivered.at(-1).type, 'image')
  assert.equal(query('miss'), undefined)
  apply(ctx)
  const source = query('frame-id')
  assert.match(source.text, /山与花/)
  assert.match(source.text, /UP 主：花山/)
  assert.match(source.text, /云开了/)
  assert.match(source.text, /7 秒/)
  assert.ok(source.at >= 12)
  assert.equal(
    lookup({
      target: { ...target, botId: 'other' },
      selfId: 'sandbox-self',
      messageId: 'frame-id',
    }),
    undefined,
  )
})

test('每轮只开一个订阅，四个浏览器站点按来源保留链接，未订阅不消耗额度', async () => {
  for (const [site, href] of [
    ['小黑盒', 'https://www.xiaoheihe.cn/app/bbs/link/abcd'],
    ['抖音', 'https://www.douyin.com/video/123456'],
    ['小红书', 'https://www.xiaohongshu.com/explore/abcdabcdabcdabcdabcdabcd'],
    ['红果短剧', 'https://hongguoduanju.com/player/1234'],
  ]) {
    const state = journal()
    let launches = 0,
      closed = 0,
      offered = 0
    const ctx = {
      scope: { isActive: true },
      config: { subscriptions: [], perRun: 3, maxRunsPerDay: 3 },
      bots: [{}],
      text: { isSilence: (s) => s === '[SILENT]', clean: (s) => s },
      dataDir: (...p) => p.join('/'),
      puppeteer: {
        launch: async () => {
          launches++
          return {
            newPage: async () => ({
              goto: async (url) => assert.equal(new URL(url).origin, new URL(href).origin),
              waitForSelector: async () => {},
              evaluate: async (script) =>
                script.includes('video.play')
                  ? { desc: '正文', comments: ['评论'], played: true, images: [] }
                  : [
                      { title: '假地址', href: 'https://malformed.test/app/bbs/link/1234' },
                      {
                        title: '新游戏',
                        desc: '今日发布',
                        href:
                          site === '红果短剧'
                            ? 'https://hongguoduanju.com/detail?series_id=1234'
                            : href,
                      },
                      {
                        title: '另一张卡片',
                        href:
                          site === '红果短剧'
                            ? 'https://hongguoduanju.com/detail?series_id=1234'
                            : href,
                      },
                    ],
            }),
            close: async () => {
              closed++
            },
          }
        },
      },
    }
    ctx.platformAccounts = accountService(ctx)
    const account = {
      profile: 'abc',
      interests: () => [],
      think: async () => (site === '小黑盒' ? '[SILENT]' : '好看'),
    }
    const task = browse(
      ctx,
      null,
      state,
      null,
      {
        offer: async () => {
          offered++
        },
      },
      () => true,
      account,
    )
    assert.equal((await task.run(true)).count, 0)
    assert.equal(state.data.counts.browse, undefined)
    ctx.config.subscriptions = [site]
    const result = await task.run(true)
    assert.equal(result.count, 1)
    assert.equal(result.items[0].url, href)
    assert.deepEqual(result.items[0].comments, ['评论'])
    assert.equal(launches, 1)
    assert.equal(closed, 1)
    assert.equal(offered, site === '小黑盒' ? 0 : 1)
  }
})

test('旧版白名单群开关不再授权群发，分享默认只送主人，停用订阅后不恢复', async () => {
  const bot = { platform: 'qq', id: 'b', selfId: '10', sendPrivateMessage: () => ['p'] }
  const journalData = journal()
  const ctx = {
    config: { pushTo: ['白名单群'] },
    root: { config: { owners: [{ platform: 'qq', botId: 'b', userId: '91' }] } },
    services: { get: () => ({ level: () => 5 }) },
    accessOf: () => 'whitelisted',
    get() {},
    bots: { get: () => bot },
  }
  ctx.subscriptions = dispatcher(ctx)
  const share = sharing(
    ctx,
    journalData,
    () => true,
    bot,
    () => bot,
  )
  const item = { title: '游戏', thought: '好', part: 1, at: Date.now(), bvid: 'BV1' }
  assert.ok(await share.offer(item))
  assert.equal(journalData.data.deliveries[0].target.id, '91')
  journalData.data.destinations = { b: [] }
  assert.equal(await share.offer({ ...item, bvid: 'BV2' }), false)
})

test('默认只开启 B 站，每轮在去重的有效订阅中取一个', (t) => {
  assert.deepEqual(subscriptions, ['B站', '抖音', '小红书', '小黑盒', '红果短剧'])
  assert.equal(pickSite(), 'B站')
  assert.equal(pickSite(['无效']), undefined)
  const roll = t.mock.method(Math, 'random', () => 0)
  assert.equal(pickSite(['小黑盒', '小黑盒', '红果短剧']), '小黑盒')
  roll.mock.mockImplementation(() => 0.55)
  assert.equal(pickSite(['小黑盒', '小黑盒', '红果短剧']), '红果短剧')
  for (let i = 0; i < subscriptions.length; i++) {
    roll.mock.mockImplementation(() => (i + 0.5) / subscriptions.length)
    assert.equal(pickSite(subscriptions), subscriptions[i])
  }
})

test('抖音详情仅重试一次瞬时导航故障，保留评论文字兜底，不重试登录和限流', async () => {
  const item = { site: '抖音', url: 'https://www.douyin.com/video/123456' }
  let attempts = 0
  const page = {
    async goto(url) {
      assert.equal(url, item.url)
      if (++attempts === 1) throw Error('net::ERR_CONNECTION_RESET')
    },
    async waitForSelector() {},
    async evaluate(script) {
      assert.match(script, /aria-label/)
      assert.match(script, /评论/)
      return { comments: ['已展开'], played: true }
    },
  }
  await readDetail(page, item, 0)
  assert.equal(attempts, 2)
  assert.deepEqual(item.comments, ['已展开'])
  for (const message of ['请登录', 'HTTP 429', '人工验证', 'HTTP 503']) {
    attempts = 0
    page.goto = async () => { attempts++; throw Error(message) }
    await assert.rejects(readDetail(page, item, 0), { message })
    assert.equal(attempts, message === 'HTTP 503' ? 2 : 1)
  }
})
