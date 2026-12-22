import { dispatcher } from './dispatcher.mjs'
import { accountService } from './account-service.mjs'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { apply } from '../lib/index.js'
import { Journal } from '../lib/journal.js'
import { accountKey, archiveLegacy, adoptLegacy } from '../lib/migration.js'

const actor = { platform: 'sandbox', selfId: 'account-a', id: 'first', status: 'online' }
const other = { ...actor, selfId: 'account-b', id: 'second' }
const room = { platform: actor.platform, botId: actor.id, type: 'private', id: 'owner' }
const group = { ...room, type: 'group' }
const video = (i) => ({
  bvid: `BV${String(i).padStart(10, '0')}`,
  title: '片名 ' + i,
  desc: '简介 ' + i,
  visual: '在第 5 秒出现了游戏名「花山」',
  subtitle: '解锁春日图鉴',
  frames: [{ second: 5, preview: true }],
  comments: ['评论 ' + i],
  part: 2,
  at: i,
  public: true,
})
const sent = (value) =>
  value === true ||
  !!(value?.id && !value.skipped) ||
  (typeof value === 'string' && !value.startsWith('sim-'))
function start(directory, actors, config = {}) {
  const callbacks = {},
    routes = {},
    services = {}
  const ctx = {
    config,
    scope: { isActive: true },
    root: { config: { enabled: true } },
    dataDir: (...parts) => join(directory, ...parts),
    bots: {
      list: () => actors,
      get: (id, p) => actors.find((b) => b.id === id && b.platform === p),
    },
    server: {
      get: (key, f) => {
        routes[key] = f
      },
      post: (key, f) => {
        routes[key] = f
      },
      body: (body) => body,
    },
    get: (name) => services[name],
    provide: (name, value) => {
      services[name] = value
    },
    services: { get: () => ({ level: () => 4 }) },
    middleware() {},
    setInterval() {},
    inject() {},
    on: (key, f) => {
      callbacks[key] = f
    },
    tool: (f) => {
      callbacks.tool = f
    },
    prompt: (f) => {
      callbacks.prompt = f
    },
    text: { sent },
  }
  ctx.subscriptions = dispatcher(ctx)
  apply(ctx)
  return { callbacks, routes, services, ctx }
}

test('最近五条、主动上下文与引用按平台、账号、实例、私群及目标隔离；重启后可查', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-history-'))
  const journal = new Journal(join(dir, 'account-' + accountKey(actor) + '.json'))
  for (let i = 1; i <= 6; i++)
    journal.recordDelivery(room, actor.selfId, { id: 'dm' + i }, video(i), sent)
  journal.recordDelivery(group, actor.selfId, { id: 'dm6' }, video(7), sent)
  for (const receipt of [null, undefined, { skipped: true, id: 'sim' }, { ok: false }, 'sim-1'])
    journal.recordDelivery(room, actor.selfId, receipt, video(8), sent)
  journal.remember(video(9))
  const config = { shareHistory: true, autoContext: true }
  const actors = [
    { ...actor },
    { ...other },
    { ...actor, id: 'alias' },
    { ...actor, platform: 'telegram' },
  ]
  const { callbacks, routes, services } = start(dir, actors, config)
  const lookup = (t) =>
    callbacks
      .tool({ target: t })
      .find((tool) => tool.name === 'bili_recent_shares')
      .execute()
  const shares = lookup(room).shares
  assert.deepEqual(
    shares.map((v) => v.bvid),
    [6, 5, 4, 3, 2].map((i) => video(i).bvid),
  )
  assert.match(shares[0].url, /&p=2&autoplay=true$/)
  assert.deepEqual(shares[0].comments, ['评论 6'])
  assert.match(callbacks.prompt({ target: room }), /已向当前会话分享视频.*片名 6.*简介 6/)
  assert.match(callbacks.prompt({ target: room }), /尚无分享回执.*片名 9/)
  assert.doesNotMatch(callbacks.prompt({ target: group }), /片名 6|片名 9/)
  config.autoContext = false
  assert.equal(callbacks.prompt({ target: room }), undefined)
  assert.equal(lookup(room).shares.length, 5)
  assert.match(
    callbacks['chat/quote-source']({ target: room, selfId: actor.selfId, messageId: 'dm6' }).text,
    /片名 6/,
  )
  assert.match(
    callbacks['chat/quote-source']({ target: group, selfId: actor.selfId, messageId: 'dm6' }).text,
    /片名 7/,
  )
  const quoted = callbacks['chat/quote-source']({
    target: room,
    selfId: actor.selfId,
    messageId: 'dm6',
  }).text
  for (const line of ['花山', '5 秒（进度条预览）', '解锁春日图鉴', '证据不足'])
    assert(quoted.includes(line))
  assert.equal(shares[0].visual, video(6).visual)
  for (const target of [
    { ...room, botId: 'second' },
    { ...room, id: 'another' },
    { ...room, botId: 'alias' },
    { ...room, platform: 'telegram' },
  ])
    assert.deepEqual(lookup(target).shares, [])
  assert.equal((await routes['/state'](actor)).shares.length, 7)
  assert.equal((await routes['/state'](other)).shares.length, 0)
  const bound = callbacks.tool({ target: room }).find(tool=>tool.name === 'bili_recent_shares')
  actors[0].selfId = 'replacement'
  assert.equal(bound.execute().ok, false)
  actors[0].selfId = actor.selfId
  const legacy = new Journal(join(dir, 'account-' + accountKey(actor) + '.json'))
  legacy.data.interests = ['天文']
  legacy.save()
  const reboot = start(dir, actors, config)
  assert.deepEqual((await reboot.routes['/state'](actor)).interests, ['天文'])
  assert.deepEqual((await reboot.routes['/state'](other)).interests, [])
  assert.equal(reboot.callbacks.tool({ target: room }).find(tool=>tool.name === 'bili_recent_shares').execute().shares.length, 5)
  assert.equal(services['bilibili-browse'].state(other).history.length, 0)
})

test('旧分享按真实账号迁移，缺少归属的旧浏览仅用于去重；重复迁移不重放', () => {
  const dir = mkdtempSync(join(tmpdir(), 'bili-migrate-')),
    archive = join(dir, 'archive'),
    frames = join(dir, 'frames')
  mkdirSync(frames)
  const old = new Journal(join(dir, 'old.json'))
  old.remember(video(1))
  old.remember(video(2))
  old.recordDelivery(room, actor.selfId, { id: 'old' }, video(1), sent)

  delete old.data.deliveries[0].video
  old.data.deliveries[0].source += '\n精选评论：另一个视频 ' + video(2).bvid
  old.data.pending.push({
    id: 'unowned',
    target: room,
    expires: Date.now() + 3600000,
    entry: video(2),
  })
  old.save()
  const jpg = 'a'.repeat(32) + '.jpg'
  const snapshot = {
    *files() {
      yield { name: 'journal.json', bytes: readFileSync(join(dir, 'old.json')) }
      yield { name: jpg, bytes: Buffer.from('jpeg') }
      yield { name: jpg + '.json', bytes: Buffer.from(JSON.stringify(video(1))) }
      yield { name: '../ignored', bytes: Buffer.from('no') }
    },
  }
  archiveLegacy(snapshot, archive)
  assert.equal(existsSync(join(dir, 'ignored')), false)
  const journal = new Journal(join(dir, 'new.json'))
  for (let i = 0; i < 2; i++)
    adoptLegacy(
      journal,
      new Journal(join(archive, 'journal.json')),
      actor,
      ['摄影'],
      archive,
      frames,
    )
  assert.deepEqual(journal.pending(), [])
  assert.equal(journal.data.history.length, 1)
  assert.equal(journal.data.deliveries.length, 1)
  assert(journal.hasShared(room, actor.selfId, video(1)))
  assert(!journal.hasShared(group, actor.selfId, video(1)))
  assert(journal.data.legacySeen.includes(video(2).bvid))
  assert.equal(existsSync(join(frames, jpg)), true)
  const accountB = new Journal(join(dir, 'other.json'))
  adoptLegacy(accountB, old, other, [], archive, frames)
  assert.equal(accountB.data.history.length, 0)
  assert.deepEqual(accountB.recent(room, other.selfId), [])
})

test('新版 B 站账号服务不阻断网上冲浪，旧浏览服务仍防止重复调度', () => {
  const dir = mkdtempSync(join(tmpdir(), 'browse-active-'))
  const { routes, services } = start(dir, [actor])
  services.bilibili = { accounts: () => [] }
  assert.equal(routes['/accounts']().legacyActive, false)
  services.bilibili = {}
  assert.equal(routes['/accounts']().legacyActive, true)
})

test('可见登录和只读预览使用同一资料；群推送限同一主人、白名单和时效', async (t) => {
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const sent = [],
    launches = []
  const bot = {
    ...actor,
    sendMessage(id, msg) {
      sent.push([id, msg])
      return { id: 'ok' }
    },
  }
  const { ctx, services, callbacks } = start(mkdtempSync(join(tmpdir(), 'surf-probe-')), [bot], {
    pushTo: ['白名单群'],
    shareLimit: 10,
  })
  ctx.h = (type, attrs) => ({ type, attrs })
  ctx.root.config.inboundAccess = {
    groups: [{ platform: actor.platform, botId: actor.id, id: '12345' }],
  }
  ctx.accessOf = () => 'whitelisted'
  ctx.setTimeout = () => {}
  const subscribe = callbacks
    .tool({
      selfId: bot.selfId,
      target: { ...group, id: '12345' },
      session: { bot, authority: 5, platformTurn: true },
      sourceMessage: () => ({ authority: 5, userId: 'owner', text: '订阅网上冲浪到本群' }),
    })
    .find((t) => t.name === 'surf_subscription')
  assert.ok((await subscribe.execute({ action: 'subscribe', messageId: 'm' })).ok)
  ctx.puppeteer = {
    launch: async (opts) => {
      launches.push(opts)
      return {
        close: async () => {},
        newPage: async () => ({
          goto: async () => {},
          waitForSelector: async () => {},
          evaluate: async () => [
            { href: 'https://www.xiaoheihe.cn/app/bbs/link/11111', title: '小猫', desc: '猫' },
          ],
        }),
      }
    },
  }
  ctx.platformAccounts = accountService(ctx)
  const service = services['bilibili-browse']
  const s = {
    target: room,
    platform: actor.platform,
    bot,
    selfId: actor.selfId,
    type: 'private',
    userId: 'owner',
    authority: 5,
  }
  await service.check(s, 'login', '小黑盒')
  assert.match(await service.check(s, 'feed', '小黑盒'), /小猫/)
  assert.deepEqual(
    launches.map((l) => l.headless),
    [true, true],
  )
  assert.equal(launches[0].userDataDir, launches[1].userDataDir)
  assert.match(await service.check({ ...s, userId: 'other' }, 'share', '12345'), /先读取/)
  assert.match(await service.check(s, 'share', '67890'), /白名单/)
  await service.check(s, 'feed', '小黑盒')
  now += 301000
  assert.match(await service.check(s, 'share', '12345'), /先读取/)
  assert.equal(sent.length, 0)
  await service.check(s, 'feed', '小黑盒')
  assert.match(await service.check(s, 'share', '12345'), /已向群/)
  assert.equal(sent.length, 1)
  assert.equal(sent[0][0], '12345')
})
