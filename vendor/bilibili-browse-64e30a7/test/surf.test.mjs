import { dispatcher } from './dispatcher.mjs'
import { accountService } from './account-service.mjs'
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { schemaDefaults, schemaToSettings } from 'aurabot'
import { apply, config, filter, botScoped } from '../lib/index.js'
import { Journal } from '../lib/journal.js'
import { sharing, recipients, registerShares } from '../lib/share.js'
import { Client } from '../lib/client.js'
import { Library, link, watchLink } from '../lib/video.js'
import { address, feed } from '../lib/sources.js'
import { schedule, robotKey } from '../lib/schedule.js'

const at = (time) => Date.parse('2026-12-13T' + time + ':00+08:00')
const base = { platform: 'qq', id: 'one', selfId: '111', status: 'online', supports: () => true }
function fixture() {
  const dir = mkdtempSync(join(tmpdir(), 'surf-'))
  const routes = {},
    services = {},
    sent = [],
    words = [],
    prompts = []
  const bot = {
    ...base,
    async sendPrivateMessage(id, body) {
      sent.push([id, body])
      return { id: 'receipt' + sent.length }
    },
  }
  const bots = [bot]
  const ctx = {
    id: 'browse',
    config: {
      autoBrowse: true,
      pushTo: ['主人私聊'],
      subscriptions: ['小黑盒'],
      perRun: 9,
      interests: ['美食'],
      personaInterests: { fish: ['游戏'] },
    },
    root: {
      config: {
        enabled: true,
        owners: [{ platform: 'qq', botId: 'one', userId: '99' }],
        inboundAccess: { groups: [], privateUsers: [] },
      },
    },
    dataDir: (...p) => join(dir, ...p),
    bots: { list: () => bots, get: (id, p) => bots.find((b) => b.id === id && b.platform === p) },
    server: { get: (k, f) => (routes[k] = f), post: (k, f) => (routes[k] = f), body: (v) => v },
    get: (n) => services[n],
    provide: (k, v) => (services[k] = v),
    services: { get: () => ({ level: () => 5 }) },
    scope: { isActive: true },
    middleware() {},
    inject() {},
    on() {},
    tool() {},
    prompt() {},
    setInterval(fn) {
      routes.timer = fn
    },
    text: { isSilence: (s) => s === '[SILENT]', clean: (s) => s, sent: Boolean },
    h: (type, attrs) => ({ type, attrs }),
    logger: { warn: assert.fail },
    accessOf: () => 'whitelisted',
    thinkCooldown: () => null,
    think: async (b, target, prompt) => {
      assert.equal(b, bot)
      prompts.push(prompt)
      return prompt.includes('搜索词') ? '[SILENT]' : '好有趣'
    },
    puppeteer: {
      launch: async () => ({
        close: async () => {},
        newPage: async () => ({
          goto: async (url) => {
            if (url.includes('?q=')) words.push(new URL(url).searchParams.get('q'))
          },
          waitForSelector: async () => {},
          evaluate: async (script) =>
            script.includes('video.play')
              ? { comments: ['很棒'] }
              : Array.from({ length: 5 }, (_, n) => ({
                  title: '测试卡片' + n,
                  desc: '公开帖子',
                  href: 'https://www.xiaoheihe.cn/app/bbs/link/' + words.length + n,
                })),
        }),
      }),
    },
  }
  ctx.subscriptions = dispatcher(ctx)
  ctx.platformAccounts = accountService(ctx)
  services.persona = { current: (t) => ({ id: 'fish', name: '小鱼' }) }
  return { ctx, bot, bots, services, routes, words, sent, prompts }
}

test('面板只保存一个机器人与内置 UID，禁用过滤器和实例覆盖，移除旧输入项', () => {
  assert.deepEqual(schemaDefaults(config).subscriptions, ['B站'])
  assert.equal(filter, false)
  assert.equal(botScoped, false)
  const fields = schemaToSettings(config)
  const keys = fields.map((f) => f.key)
  for (const key of [
    'cookie',
    'shareToGroups',
    'groupWhitelist',
    'destinations',
    'pendingHours',
    'queueLimit',
    'intervalHours',
    'offpeak',
    'maxRunsPerDay',
  ])
    assert.ok(!keys.includes(key))
  assert.deepEqual(keys.slice(0, 4), ['robot', 'accountUid', 'subscriptions', 'interests'])
  assert.ok(!keys.includes('pushTo'))
  assert.equal(fields.find((f) => f.key === 'perRun').max, 3)
  assert.equal(config({ perRun: 10 }).perRun, 3)
  assert.equal(config({ perRun: 0 }).perRun, 1)
})
test('单个在线默认选择，多台未选暂停，明确绑定后不跟随换号，跨重启和切号不重复领取', () => {
  const { ctx, bots, bot } = fixture()
  const s = schedule(ctx)
  assert.equal(s.selected(), bot)
  const other = { ...base, id: 'two', selfId: '222' }
  bots.push(other)
  assert.equal(s.selected(), undefined)
  ctx.config.robot = robotKey(bot)
  assert.equal(s.selected(), bot)
  for (const time of ['10:59', '11:14', '12:00', '16:44', '18:00'])
    assert.equal(s.due(at(time)), false)
  assert.ok(s.claim(at('11:15'), bot))
  ctx.config.robot = robotKey(other)
  assert.equal(schedule(ctx).claim(at('11:59'), other), false)
  assert.ok(schedule(ctx).claim(at('17:59'), other))
  assert.ok(schedule(ctx).due(at('11:15') + 86400000))
  other.selfId = 'changed'
  assert.equal(s.selected(), undefined)
})
test('真实调度回调每天两轮，每轮最多三条，只推一处，切换人格更换搜索词和历史，试读不发送', async (t) => {
  const { ctx, bot, services, routes, words, sent, prompts } = fixture()
  let now = at('11:15')
  t.mock.method(Date, 'now', () => now)
  apply(ctx)
  const key = robotKey(bot)
  assert.equal(routes['/accounts']().selected, key)
  await routes.timer()
  await routes.timer()
  assert.deepEqual(words, ['游戏'])
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], '99')
  assert.equal((await routes['/state'](bot)).history.length, 3)
  now = at('16:45')
  services.persona.current = () => ({ id: 'cat', name: '小猫' })
  apply(ctx)
  await routes.timer()
  assert.equal(sent.length, 2)
  assert.deepEqual(words, ['游戏', '美食'])
  assert.doesNotMatch(prompts[4], /测试卡片/)
  const rows = (await routes['/state'](bot)).history
  assert.deepEqual(
    rows.map((v) => v.personaName),
    ['小猫', '小猫', '小猫', '小鱼', '小鱼', '小鱼'],
  )
  await routes['/browse']({ robot: key })
  assert.equal((await routes['/preview']({ robot: key, site: '小黑盒' })).items.length, 3)
  assert.equal(sent.length, 2)
  await assert.rejects(routes['/browse']({ robot: 'wrong' }), /选择在线/)
})
test('浏览中途换号或切换人格，不写入另一身份、不发送', async () => {
  for (const change of ['bot', 'persona']) {
    const { ctx, bot, services, routes, sent } = fixture()
    apply(ctx)
    ctx.think = async () => {
      if (change === 'bot') bot.status = 'offline'
      else services.persona.current = () => ({ id: 'cat' })
      return '猫'
    }
    const r = await routes['/browse']({ robot: robotKey(bot) })
    assert.equal(r.count, 0)
    assert.equal(sent.length, 0)
  }
})
test('账号服务接管登录态，选中的 UID 真正用于检索与详情；账号失效不串号、不回传凭据', async () => {
  const { ctx, services, routes } = fixture()
  const calls = []
  const bvid = 'BV1234567890'
  services.bilibili = {
    accounts: () => ['1', '2'],
    account: (uid) => ({
      internal: async (action, p) => {
        calls.push([uid, action, p.keyword || p.bvid])
        const row = { bvid, title: '热带鱼', pages: [{ page: 1, cid: 20 }] }
        return action === 'searchVideos' ? [row] : row
      },
    }),
  }
  apply(ctx)
  const api = new Client(ctx)
  const videos = new Library(api)
  assert.deepEqual(routes['/accounts']().uids, ['1', '2'])
  await assert.rejects(videos.list('猫'), /选择/)
  ctx.config.accountUid = '2'
  assert.equal((await videos.list('猫'))[0].title, '热带鱼')
  assert.equal((await videos.detail(bvid)).cid, 20)
  assert.deepEqual(calls, [
    ['2', 'searchVideos', '猫'],
    ['2', 'getVideoInfo', bvid],
  ])
  services.bilibili.accounts = () => ['1']
  await assert.rejects(videos.list('猫'), /离线/)
  await assert.rejects(videos.list(), /离线/)
  assert.equal(calls.length, 2)
})
test('网上冲浪只用主人指定的订阅，追加先询问，换群清理旧目标，重载后不能恢复白名单群', async () => {
  const { ctx, bot, sent } = fixture()
  bot.sendMessage = bot.sendPrivateMessage
  let tools
  ctx.tool = (factory) => {
    tools = factory
  }
  ctx.config.pushTo = ['其他白名单人的私聊', '白名单群']
  ctx.root.config.inboundAccess.groups = ['1', '2', '3'].map((id) => ({ id, platform: 'qq' }))
  ctx.accessOf = ({ channelId }) => (channelId === '3' ? 'blacklisted' : 'whitelisted')
  const invoke = (id, authority = 5, mid = 'm', text = '订阅网上冲浪到本群') =>
    tools({
      target: { id, platform: bot.platform, botId: bot.id, type: 'group' },
      selfId: bot.selfId,
      session: { bot, authority, platformTurn: true },
      sourceMessage: (key) => (key === mid ? { text, authority, userId: '99' } : undefined),
    }).find((tool) => tool.name === 'surf_subscription')
  const add = (id, strategy) =>
    invoke(id).execute({ action: 'subscribe', messageId: 'm', strategy })
  const rows = () => ctx.subscriptions.source.origins()
  apply(ctx)
  assert.equal(invoke('1', 4), undefined)
  assert.deepEqual(
    rows().map((t) => t.id),
    ['99'],
  )
  assert.equal((await add('3')).ok, false)
  assert.ok((await add('1')).ok)
  const ask = await add('2')
  assert.ok(ask.needsStrategy)
  assert.deepEqual(
    rows().map((t) => t.id),
    ['1'],
  )
  const args = {
    action: 'subscribe',
    messageId: 'answer',
    strategy: 'one',
    confirmation: ask.confirmation,
  }
  assert.equal((await invoke('1', 5, 'answer', '随机').execute(args)).ok, false)
  assert.ok((await invoke('2', 5, 'answer', '随机').execute(args)).ok)
  assert.deepEqual(
    rows().map((t) => t.mode),
    ['one', 'one'],
  )
  assert.equal((await invoke('2', 5, 'answer', '随机').execute(args)).ok, false)
  apply(ctx)
  assert.deepEqual(
    rows().map((t) => t.id),
    ['1', '2'],
  )
  assert.ok((await add('2', 'all')).ok)
  assert.deepEqual(
    rows().map((t) => t.mode),
    ['all', 'all'],
  )
  assert.ok((await add('2', 'replace')).ok)
  assert.deepEqual(
    rows().map((t) => t.id),
    ['2'],
  )
  assert.equal(sent.length, 0)
  ctx.accessOf = () => 'blacklisted'
  assert.deepEqual(rows(), [])
})
test('旧订阅只保留可用平台，全部失效后暂停，拒绝已下线平台的试读和登录', async () => {
  assert.deepEqual(config({}).subscriptions, ['B站'])
  assert.deepEqual(config({ subscriptions: ['已下线', '红果短剧', '红果短剧'] }).subscriptions, [
    '红果短剧',
  ])
  assert.deepEqual(config({ subscriptions: ['已下线'] }).subscriptions, [])
  assert.deepEqual(config({ subscriptions: [] }).subscriptions, [])
  const { ctx, bot, routes, words } = fixture()
  apply(ctx)
  for (const login of [false, true]) {
    await assert.rejects(
      routes['/preview']({ robot: robotKey(bot), site: '已下线', login }),
      /不支持/,
    )
  }
  assert.deepEqual(words, [])
})
test('站点检索会编码关键词，跳转后可恢复，安全限制与验证码不能充当内容', async () => {
  const { ctx } = fixture()
  for (const site of ['红果短剧', '小黑盒']) {
    assert.ok(address(site, '猫&狗').includes(encodeURIComponent('猫&狗')))
  }
  let tries = 0,
    closed = 0
  const page = {
    goto: async () => {},
    waitForSelector: async () => {},
    evaluate: async () => {
      if (!tries++)
        throw Error('Execution context was destroyed, most likely because of a navigation.')
      return [
        {
          title: '猫',
          href: 'https://www.xiaoheihe.cn/app/bbs/link/1234?tracking=remove',
        },
      ]
    },
  }
  ctx.puppeteer.launch = async () => ({
    newPage: async () => page,
    close: async () => {
      closed++
    },
  })
  const [card] = await feed(ctx, '小黑盒', '猫')
  assert.equal(card.url, 'https://www.xiaoheihe.cn/app/bbs/link/1234')
  page.goto = async () => {
    throw Error('需要在浏览器完成验证')
  }
  await assert.rejects(feed(ctx, '红果短剧'), /完成验证/)
  assert.equal(closed, 2)
})

test('遇到验证只私聊绑定主人，轮询跳过等待的平台，重复失败与试读不重复通知', async (t) => {
  const { ctx, routes, sent, bot, prompts } = fixture()
  let now = at('11:15')
  t.mock.method(Date, 'now', () => now)
  ctx.accessOf = () => 'owner'
  ctx.config.subscriptions = ['抖音']
  let attempts = 0
  let blocked = false
  ctx.platformAccounts.status = () => ({
    state: blocked ? 'verify' : 'public',
    retryAt: blocked ? now + 60000 : 0,
  })
  ctx.platformAccounts.withPage = async () => {
    attempts++
    blocked = true
    throw Error('需要人工验证')
  }
  apply(ctx)
  await routes.timer()
  assert.equal(attempts, 1)
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], '99')
  assert.match(prompts.at(-1), /抖音.*人工|抖音.*亲自完成验证/)
  now = at('16:45')
  const count = prompts.length
  await routes.timer()
  assert.equal(prompts.length, count)
  assert.equal(attempts, 1)
  blocked = false
  await routes.timer()
  assert.equal(attempts, 2)
  assert.equal(sent.length, 1)
  await assert.rejects(routes['/browse']({ robot: robotKey(bot) }), /需要人工验证/)
  assert.equal(sent.length, 1)
})
test('管理员、黑名单、关闭提醒和提醒时离线均不接收登录消息', async (t) => {
  t.mock.method(Date, 'now', () => at('11:15'))
  for (const condition of ['admin', 'deny', 'off', 'offline']) {
    const { ctx, routes, sent, bot } = fixture()
    ctx.accessOf = () => (condition === 'deny' ? 'blacklisted' : 'owner')
    if (condition === 'admin') ctx.root.config.owners[0].role = 4
    ctx.config.notifyOwner = condition !== 'off'
    ctx.platformAccounts.status = () => ({ state: 'login', retryAt: 0 })
    ctx.platformAccounts.withPage = async () => {
      throw Error('需要登录')
    }
    const original = ctx.think
    ctx.think = async (...args) => {
      if (condition === 'offline' && args[3]?.key === 'surf-account-help') bot.status = 'offline'
      return original(...args)
    }
    apply(ctx)
    await routes.timer()
    assert.equal(sent.length, 0, condition)
  }
})

test('求助在原任务等待时发出，验证已结束则放弃过时提醒', async (t) => {
  t.mock.method(Date, 'now', () => at('11:15'))
  for (const delayed of [false, true]) {
    const { ctx, routes, sent, bot } = fixture()
    ctx.accessOf = () => 'owner'
    ctx.config.shareLimit = 0
    const release = Promise.withResolvers()
    const blocked = Promise.withResolvers()
    let id
    let runs = 0
    const orig = ctx.platformAccounts.withPage
    ctx.platformAccounts.status = () => ({
      state: id ? 'verify' : 'public',
      updated: id ? 1 : 0,
      pending: id ? 'desktop' : null,
      retryAt: 0,
    })
    ctx.platformAccounts.withPage = async (site, read, signal, notify) => {
      runs++
      id = 'original'
      notify('verify')
      blocked.resolve()
      await release.promise
      id = undefined
      return orig(site, read, signal)
    }
    const think = ctx.think
    ctx.think = async (...args) => {
      if (args[3]?.key === 'surf-account-help' && delayed) await release.promise
      return think(...args)
    }
    apply(ctx)
    const job = routes.timer()
    await blocked.promise
    await new Promise(setImmediate)
    assert.equal(sent.length, delayed ? 0 : 1)
    release.resolve()
    await job
    assert.equal(runs, 1)
    assert.equal((await routes['/state'](bot)).history.length, 3)
    assert.equal(sent.length, delayed ? 0 : 1)
  }
})

test('冲浪分享清理旧绑定时校验会话、策略和快照，不会改变其他目标', async () => {
  const { ctx, bot } = fixture()
  const rows = ['A', 'B', 'C'].map(binding => ({
    type: 'group', id: binding === 'C' ? '2' : '1', mode: 'one', binding,
  }))
  const journal = { data: { destinations: { [bot.id]: rows } }, save() {} }
  registerShares(ctx, () => bot, () => journal, () => true)
  const source = ctx.subscriptions.source
  const request = {
    feature: 'highlights', target: source.origins()[0], valid: () => true, bindings: ['A', 'B'],
  }
  assert.equal((await source.deduplicate({ ...request, bindings: ['A', 'C'] })).ok, false)
  rows[1].mode = 'all'
  assert.equal((await source.deduplicate(request)).ok, false)
  rows[1].mode = 'one'
  assert.equal((await source.deduplicate(request)).removed, 1)
  assert.deepEqual(source.origins().map(r => r.binding), ['A', 'C'])
})

test('B 站分享用手机播放器，浏览仍用详情页，其它站点原样保留', () => {
  const v = { bvid: 'BV1YmPjzFETR' }
  assert.equal(link(v), 'https://www.bilibili.com/blackboard/webplayer/mbplayer.html?bvid=BV1YmPjzFETR&p=1&autoplay=true')
  assert.match(link({ ...v, part: 3 }), /&p=3&autoplay=true$/)
  assert.match(watchLink(v), /\/video\//)
  assert.equal(link({ ...v, site: '抖音', url: 'original' }), 'original')
})
