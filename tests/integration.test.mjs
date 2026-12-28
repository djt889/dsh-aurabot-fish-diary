/**
 * fish-integrate 端到端冒烟（离线、确定性）：
 *  - createApp + 真实 register / 工具面 / 默认写开关全关
 *  - 主人私聊申请 → 批准 → 网关 → 真 biliWrite → 假 biliRequest → 回执 → social 入账
 *  - 抖音评论写失败（验证码）→ gateway 降级 → QQ 原会话话术 + 主人私聊通知各一次
 *  - gateway invalid 目标判定（不降级、不调用执行器）
 *  - 新注册的 share / dmReply / dmSendVideo 执行器（B 站私信成功/未知/拒绝；抖音 probe 不支持）
 *  - B 站私信入站注入 biliMessages（不经过 ctx 代理）与默认关时不轮询
 * 不联网、不发真实请求、不读写真实用户数据目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeAppRuntime, callTool, defsFor, ownerWhere, groupWhere, DEFAULTS } from './helpers/app-fixtures.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { approveAndExecute } from '../lib/jobs/approve.mjs'

const BILI_URL = 'https://www.bilibili.com/video/BV1xx411c7mD'
const DOUYIN_URL = 'https://www.douyin.com/video/7300000000000000001'

test('接线冒烟：15 个主人工具 / 5 个群工具；点赞投币等默认开，总闸关时 gateway 拒绝且不触达平台', async () => {
  const { runtime, host, config } = await makeAppRuntime({ bili: '12345', accountUid: '12345', write: false })
  for (const key of ['like', 'favorite', 'follow', 'comment', 'replyComment', 'coin', 'autoAct']) assert.equal(DEFAULTS[key], true, `${key} 默认开`)
  assert.equal(DEFAULTS.write, true)
  for (const key of ['write', 'unfollow', 'danmaku', 'autoShare', 'dmAutoReply', 'dmAutoSendVideo', 'douyinWriteExperimentalFollow', 'douyinWriteExperimentalUnfollow', 'douyinWriteExperimentalReply']) {
    assert.equal(config[key], false, `${key} 这里必须关闭`)
  }
  const ownerNames = defsFor(host, ownerWhere()).map((d) => d.name)
  const groupNames = defsFor(host, groupWhere()).map((d) => d.name)
  assert.equal(ownerNames.length, 8)
  assert.deepEqual(groupNames.sort(), ['fish_read_diary', 'fish_request_action', 'fish_requests', 'fish_search_video', 'fish_view_video'])

  // 真实创建：账号注册已成功把 bilibili 服务 provide 出来（tools.step 3b 已执行）
  assert.ok(host.provided.has('bilibili'), 'accounts.register 应 provide bilibili')
  assert.ok(runtime.accountRegistration)
  assert.equal(runtime.accountRegistration.provided, true)
  const caps = runtime.gateway.capabilities()
  for (const action of Object.keys(caps)) assert.equal(caps[action], false, `${action} 默认不能是可用`)
  const bySite = runtime.gateway.capabilitiesBySite()
  for (const site of ['bili', 'douyin']) for (const action of Object.keys(bySite[site])) assert.equal(bySite[site][action].supported, false)

  // 平台请求探针：默认关时任何写动作都不会触达平台
  let biliCalls = 0
  let dyCalls = 0
  runtime.accounts.biliRequest = async () => { biliCalls += 1; return { code: 0, data: {} } }
  const platformAccounts = host.get('platform-accounts')
  platformAccounts.withPage = async () => { dyCalls += 1; throw new Error('must not open page') }
  const r = await runtime.gateway.execute({
    action: 'like', target: { site: 'bili', bvid: 'BV1xx411c7mD', url: BILI_URL }, payload: {},
    actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' }, idempotencyKey: 'default-off-1',
  })
  assert.equal(r.status, 'blocked')
  assert.equal(r.reason.code, 'WRITE_DISABLED')
  assert.equal(biliCalls, 0)
  assert.equal(dyCalls, 0)
})

test('B 站点赞端到端：群友申请 → 主人批准 → 网关 → 真 biliWrite → 假 biliRequest → 回执 → social 入账', async () => {
  const { runtime, host, clock } = await makeAppRuntime({ write: true, like: true, accountUid: '12345', bili: '12345' })
  const calls = []
  let liked = false
  runtime.accounts.biliRequest = async (path, query = {}, opts = {}) => {
    calls.push({ path, query, opts })
    if (path.includes('/archive/has/like')) return { code: 0, message: '0', data: { like: liked ? 1 : 0 } }
    if (path === '/x/web-interface/view') return { code: 0, message: '0', data: { aid: 170001 } }
    if (path.includes('/view/like')) { liked = true; return { code: 0, message: '0', data: {} } }
    return { code: 0, message: '0', data: {} }
  }

  // 1) 群友提申请（主人自己提会直接执行，见下一条测试）
  const req = await callTool(host, groupWhere(), 'fish_request_action', { action: 'like', url: BILI_URL })
  assert.equal(req.ok, true, JSON.stringify(req))
  assert.match(req.message, /已登记申请：job_/)
  const jobId = /已登记申请：(job_[A-Za-z0-9_-]+)/.exec(req.message)[1]
  let job = runtime.jobs.get(jobId)
  if (job && typeof job.then === 'function') job = await job
  assert.equal(job.state, 'pending')
  assert.equal(job.action, 'like')
  assert.equal(job.target.bvid, 'BV1xx411c7mD')
  assert.equal(calls.length, 0, '登记申请阶段不应触达平台')

  // 2) 待审列表能看到它
  const pending = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(pending.ok, true)
  assert.ok(pending.message.includes(jobId))

  // 3) 批准并执行（真实 tools.fish_requests op=approve → jobs.approve → gateway.execute → biliWrite）
  const appr = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(appr.ok, true, JSON.stringify(appr))
  assert.match(appr.message, /已批准并完成：点赞。回执号：bili:like:/, appr.message)

  job = await runtime.jobs.get(jobId)
  assert.equal(job.state, 'done')
  assert.equal(job.receipt.id, `bili:like:BV1xx411c7mD:ok`)
  assert.equal(job.receipt.at, clock.now())

  // 只写一次：读回前状态 1 次、写 1 次（无重试）、读回后确认 1 次
  const writes = calls.filter((c) => c.path.includes('/view/like'))
  assert.equal(writes.length, 1, JSON.stringify(calls.map((c) => [c.path, c.opts?.method])))
  const w = writes[0]
  assert.equal(w.opts.method, 'POST')
  assert.equal(String(w.opts.form?.aid), '170001')
  assert.equal(Number(w.opts.form?.like), 0)
  assert.ok(calls.filter((c) => c.path.includes('has/like')).length >= 2)

  // 4) job.done → social 入账（真实接线，事件回调是异步记账，等一下）
  let ledger = []
  for (let i = 0; i < 40; i++) {
    ledger = await runtime.social.query({ ownerId: '10001', site: 'bili', kind: 'like' })
    if (ledger.length) break
    await new Promise((r) => setImmediate(r))
  }
  assert.equal(ledger.length, 1, `social 应恰好入账 1 条 like，实际 ${ledger.length}`)
  assert.equal(ledger[0].targetId, 'BV1xx411c7mD')
  assert.equal(ledger[0].receiptId, 'bili:like:BV1xx411c7mD:ok')
})

test('主人自己让它点赞：只看开关，直接执行，不用再批', async () => {
  const { runtime, host } = await makeAppRuntime({ accountUid: '12345', bili: '12345' })
  let liked = false
  runtime.accounts.biliRequest = async (path) => {
    if (path.includes('/archive/has/like')) return { code: 0, message: '0', data: { like: liked ? 1 : 0 } }
    if (path === '/x/web-interface/view') return { code: 0, message: '0', data: { aid: 170001 } }
    if (path.includes('/view/like')) { liked = true; return { code: 0, message: '0', data: {} } }
    return { code: 0, message: '0', data: {} }
  }
  const req = await callTool(host, ownerWhere(), 'fish_request_action', { action: 'like', url: BILI_URL })
  assert.equal(req.ok, true, JSON.stringify(req))
  assert.match(req.message, /^已完成：点赞。回执号：bili:like:BV1xx411c7mD:ok/, req.message)
  const jobId = /job_[A-Za-z0-9]+/.exec(req.message)[0]
  assert.equal((await runtime.jobs.get(jobId)).state, 'done')
  // 开关关掉就不做，也不会变成待审
  const off = await makeAppRuntime({ accountUid: '12345', bili: '12345', favorite: false })
  const r2 = await callTool(off.host, ownerWhere(), 'fish_request_action', { action: 'favorite', url: BILI_URL })
  assert.doesNotMatch(r2.message, /已完成|已登记申请/, r2.message)
})

test('gateway #16：probe 判定目标非法（invalid / INVALID_INPUT）按本地 INVALID_INPUT 失败，不调用执行器也不触发降级话术', async () => {
  // 用开关即授权的 dmReply（经真实 tools.register 注册的 *:dmReply）做被覆盖对象；这里再按站点精确覆盖 bili:dmReply
  const { runtime, host, clock } = await makeAppRuntime({ write: true, dmAutoReply: true, accountUid: '12345' })
  let execCalls = 0
  let fallbackCalls = 0
  const origHandle = runtime.fallback.handleFailure.bind(runtime.fallback)
  runtime.fallback.handleFailure = async (...args) => { fallbackCalls += 1; return await origHandle(...args) }
  const probeReasons = []
  // 覆盖真实注册的 bili:dmReply 执行器（只替换测试目标，不走网络）
  runtime.gateway.registerExecutor('bili:dmReply', {
    probe: (target) => {
      probeReasons.push(target?.bvid || target?.url || '')
      return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '这个视频现在点不了赞。' }
    },
    execute: async () => { execCalls += 1; return { ok: true, receipt: { id: 'must-not-happen' } } },
  }, { replace: true })

  const inbound = { platform: 'bili', kind: 'dm', chatId: '2002', senderId: '2002', messageId: 'msg-inv-1', at: clock.now() }
  const r = await runtime.gateway.execute({
    action: 'dmReply', origin: inbound, target: { site: 'bili', kind: 'dm', chatId: '2002' }, payload: { text: '你好呀' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'invalid-1',
  })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason.code, 'INVALID_INPUT')
  assert.equal(execCalls, 0, 'invalid 目标不能被当成可执行目标去调用执行器')
  assert.equal(probeReasons.length, 1)
  // 网关会把每个终态交给降级钩子评估；INVALID_INPUT 属本地拒绝，降级模块必须判定 not-eligible、不发任何话术
  assert.equal(host.sent.length, 0, '不应发出任何 QQ 话术或通知')
  assert.ok(r.fallback === undefined || r.fallback.degraded === false, JSON.stringify(r.fallback))

  // 用 code 字段（而非 kind）报告的 INVALID_INPUT 同样按非法目标处理
  runtime.gateway.registerExecutor('bili:dmReply', {
    probe: () => ({ supported: false, code: 'INVALID_INPUT', reason: '这个视频找不到了。' }),
    execute: async () => { execCalls += 1; return { ok: true, receipt: { id: 'must-not-happen' } } },
  }, { replace: true })
  const r2 = await runtime.gateway.execute({
    action: 'dmReply', origin: { ...inbound, messageId: 'msg-inv-2' }, target: { site: 'bili', kind: 'dm', chatId: '2002' }, payload: { text: '你好呀' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'invalid-2',
  })
  assert.equal(r2.status, 'failed')
  assert.equal(r2.reason.code, 'INVALID_INPUT')
  assert.equal(execCalls, 0)
  assert.equal(host.sent.length, 0)
  assert.ok(r2.fallback === undefined || r2.fallback.degraded === false, JSON.stringify(r2.fallback))
})

test('新增执行器 share（QQ）：确认单已确认 → 网关 → 宿主直发 → QQ 消息号回执；只发一次', async () => {
  const { runtime, host, clock } = await makeAppRuntime({ write: true, autoShare: true })
  await runtime.store.transact((db) => {
    if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
    if (!db.shares.items) db.shares.items = {}
    db.shares.items['share-ok-1'] = {
      id: 'share-ok-1', state: 'approved', confirmed: true, ownerId: '10001',
      targets: [{ platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1' }],
    }
    return true
  })
  const r = await runtime.gateway.execute({
    action: 'share', approvalId: 'share-ok-1',
    target: { platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1' },
    payload: { text: '来看看这个视频呀～' },
    actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', botId: 'bot1', selfId: '555000' },
    idempotencyKey: 'share-ok-1',
  })
  assert.equal(r.status, 'done', JSON.stringify(r))
  assert.equal(r.receipt.id, 'qq-msg-1')
  assert.equal(r.receipt.at, clock.now())
  assert.equal(host.sent.length, 1, '只应发送一次')
  assert.equal(host.sent[0].channelId, 'g1')
  assert.equal(host.sent[0].element, '来看看这个视频呀～')
  assert.equal(host.sent[0].options?.proactive, true)
  const job = await runtime.jobs.get(r.jobId)
  assert.equal(job.state, 'done')
  assert.equal(job.receipt.id, 'qq-msg-1')

  // 同一请求再来一次：网关按幂等键返回原结果，不重复发
  const again = await runtime.gateway.execute({
    action: 'share', approvalId: 'share-ok-1',
    target: { platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1' },
    payload: { text: '来看看这个视频呀～' },
    actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', botId: 'bot1', selfId: '555000' },
    idempotencyKey: 'share-ok-1',
  })
  assert.equal(again.status, 'done')
  assert.equal(again.receipt.id, 'qq-msg-1')
  assert.equal(host.sent.length, 1, '重放同一请求不应再发一条')

  // 未经确认的分享不发送
  const unconfirmed = await runtime.gateway.execute({
    action: 'share', approvalId: 'no-such-share',
    target: { platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1' },
    payload: { text: '不该发出去' },
    actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' },
    idempotencyKey: 'share-unconfirmed-1',
  })
  assert.notEqual(unconfirmed.status, 'done')
  assert.equal(host.sent.length, 1)
})

test('分享卡片：QQ 上 B 站视频发小程序卡片、抖音视频发封面加文字；B 站私信只发标题加链接；抖音私信先走分享面板，点之前失败才改发文字', async () => {
  const sent = []
  let arkFails = false
  const bot = {
    id: 'bot1', platform: 'qq',
    async internal(action, params) {
      sent.push(['internal', action, params])
      if (arkFails) throw Object.assign(new Error('ark 失败'), { code: 'AURABOT_DELIVERY', outcome: 'rejected' })
      return { appid: 'ark-1', meta: { detail_1: { qqdocurl: params.jump_url } } }
    },
    async sendPrivateMessage(id, content, options) {
      sent.push(['private', id, content, options?.proactive])
      return { id: `qq-msg-${sent.length}` }
    },
  }
  const { runtime, clock } = await makeAppRuntime({ write: true, autoShare: true, accountUid: '12345' }, { bots: [bot] })
  const COVER = 'http://i1.hdslb.com/bfs/archive/abc.jpg'
  const share = async (target, payload, key) => {
    await runtime.store.transact((db) => {
      if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
      if (!db.shares.items) db.shares.items = {}
      db.shares.items[key] = { id: key, state: 'approved', confirmed: true, ownerId: '10001', targets: [target] }
      return true
    })
    return await runtime.gateway.execute({
      action: 'share', approvalId: key, target, payload: { shareId: key, ...payload },
      actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' }, idempotencyKey: key,
    })
  }
  const qq = { platform: 'qq', kind: 'private', botId: 'bot1', chatId: '10001' }
  const biliVideo = { site: 'bili', videoId: 'BV1xx411c7mD', url: BILI_URL, title: '小猫打哈欠', author: '铲屎官', cover: COVER, text: '《小猫打哈欠》\n' + BILI_URL }

  // 1) QQ + B 站视频：ark 卡片一条就够，不再发文字
  const r1 = await share(qq, biliVideo, 'card-qq-bili')
  assert.equal(r1.status, 'done', JSON.stringify(r1))
  assert.deepEqual(sent[0].slice(0, 2), ['internal', 'get_mini_app_ark'])
  assert.equal(sent[0][2].type, 'bili')
  assert.equal(sent[0][2].pic_url, 'https://i1.hdslb.com/bfs/archive/abc.jpg', '封面强制 https')
  assert.equal(sent[0][2].jump_url, BILI_URL)
  assert.equal(sent.length, 2)
  assert.equal(sent[1][2][0].type, 'json')
  assert.equal(JSON.parse(sent[1][2][0].data.data).appid, 'ark-1')

  // 2) QQ + B 站视频，生成卡片失败：封面图 + 文字
  sent.length = 0
  arkFails = true
  const r2 = await share(qq, biliVideo, 'card-qq-bili-fallback')
  assert.equal(r2.status, 'done', JSON.stringify(r2))
  assert.deepEqual(sent.map((s) => s[0]), ['internal', 'private', 'private'])
  assert.deepEqual(sent[1][2], [{ type: 'image', data: { file: 'https://i1.hdslb.com/bfs/archive/abc.jpg' } }])
  assert.equal(sent[2][2], biliVideo.text)

  // 3) QQ + 抖音视频：不碰 ark，封面加文字
  sent.length = 0
  const r3 = await share(qq, { site: 'douyin', videoId: '7300000000000000001', url: DOUYIN_URL, title: '深夜食堂', cover: 'https://p3.douyinpic.com/x.jpeg', text: '《深夜食堂》\n' + DOUYIN_URL }, 'card-qq-dy')
  assert.equal(r3.status, 'done', JSON.stringify(r3))
  assert.deepEqual(sent.map((s) => s[0]), ['private', 'private'])

  // 4) B 站私信（走 App）：拿不到视频详情发不了卡片时，只发一条「《标题》+ 链接」文字（msg_type 1）
  const calls = []
  runtime.accounts.biliApp.sendMsg = async (m) => { calls.push(m); return { ok: true, receipt: { id: `mk_${calls.length}`, at: clock.now() } } }
  const r4 = await share({ platform: 'bili', kind: 'dm', chatId: '90001' }, biliVideo, 'card-bili-dm')
  assert.equal(r4.status, 'done', JSON.stringify(r4))
  assert.deepEqual(calls.map((m) => m.msgType), [1])
  assert.deepEqual(calls[0].content, { content: '《小猫打哈欠》\n' + BILI_URL })
  assert.equal(r4.receipt.id, 'mk_1')
  // 拿得到视频详情就发 App 真视频卡片（msg_type 7）
  calls.length = 0
  runtime.accounts.biliRequest = async () => ({ code: 0, data: { aid: 170001, title: '小猫打哈欠', pic: 'https://i1.hdslb.com/x.jpg', owner: { name: '铲屎官' } } })
  const r4b = await share({ platform: 'bili', kind: 'dm', chatId: '90001' }, biliVideo, 'card-bili-dm-app')
  assert.equal(r4b.status, 'done', JSON.stringify(r4b))
  assert.deepEqual(calls.map((m) => m.msgType), [7])
  assert.equal(calls[0].content.id, 170001)
  assert.equal(calls[0].content.bvid, 'BV1xx411c7mD')

  // 5) 抖音私信：抖音视频先走分享面板；面板没打开（确定没发）才改发文字；点了但不确定就不补发
  const SEC = 'MS4wLjABAAAAownerSecUid'
  const dy = { platform: 'douyin', kind: 'dm', chatId: SEC }
  const dyVideo = { site: 'douyin', videoId: '7300000000000000001', url: DOUYIN_URL, title: '深夜食堂', text: '《深夜食堂》\n' + DOUYIN_URL }
  const used = []
  let shareResult = { ok: true, receipt: { id: 'share:1', at: clock.now() } }
  runtime.douyinWrite.shareVideo = async (intent) => { used.push(['card', intent.payload.videoId]); return shareResult }
  runtime.douyinWrite.sendDm = async () => { used.push(['dm']); return { ok: true, receipt: { id: 'dy-sid-1', at: clock.now() } } }
  assert.equal((await share(dy, dyVideo, 'card-dy-1')).status, 'done')
  assert.deepEqual(used, [['card', '7300000000000000001']])
  used.length = 0
  shareResult = { ok: false, definitelyNotSent: true, code: 'PLATFORM_UNSUPPORTED', message: '面板没开' }
  assert.equal((await share(dy, dyVideo, 'card-dy-2')).status, 'done')
  assert.deepEqual(used, [['card', '7300000000000000001'], ['dm']])
  used.length = 0
  shareResult = { ok: false, uncertain: true, definitelyNotSent: false, code: 'UNKNOWN_SENT', message: '不确定' }
  assert.equal((await share(dy, dyVideo, 'card-dy-3')).status, 'unknown')
  assert.deepEqual(used, [['card', '7300000000000000001']], '点了不确定就不补发文字')
  // B 站视频发到抖音私信（订阅目标等）不走分享面板
  used.length = 0
  await share(dy, biliVideo, 'card-dy-bili')
  assert.deepEqual(used, [['dm']])
})

test('分享观后感：三个渠道卡片发出后补一条评语；评语失败不影响结果；主消息没回执不补；占位理由不发', async () => {
  const sent = []
  let failText = false
  const bot = {
    id: 'bot1', platform: 'qq',
    async internal(action, params) { sent.push(['internal', action]); return { appid: 'ark-1' } },
    async sendPrivateMessage(id, content) {
      sent.push(['private', content])
      if (failText && typeof content === 'string') throw Object.assign(new Error('拒'), { code: 'AURABOT_DELIVERY', outcome: 'rejected' })
      return { id: `qq-${sent.length}` }
    },
  }
  const { runtime, clock } = await makeAppRuntime({ write: true, autoShare: true, accountUid: '12345' }, { bots: [bot] })
  const share = async (target, payload, key) => {
    await runtime.store.transact((db) => {
      if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
      if (!db.shares.items) db.shares.items = {}
      db.shares.items[key] = { id: key, state: 'approved', confirmed: true, ownerId: '10001', targets: [target] }
      return true
    })
    return await runtime.gateway.execute({
      action: 'share', approvalId: key, target, payload: { shareId: key, ...payload },
      actor: { owner: true, role: 'owner', userId: '10001', platform: 'qq' }, idempotencyKey: key,
    })
  }
  const NOTE = '这只猫打哈欠的样子太像你周一早上了'
  const biliVideo = { site: 'bili', videoId: 'BV1xx411c7mD', url: BILI_URL, title: '小猫打哈欠', author: '铲屎官', cover: 'https://i1.hdslb.com/bfs/archive/abc.jpg', text: '《小猫打哈欠》\n' + BILI_URL, reason: NOTE }

  // QQ：小程序卡片之后补一条纯文字评语
  const qq = { platform: 'qq', kind: 'private', botId: 'bot1', chatId: '10001' }
  const r1 = await share(qq, biliVideo, 'note-qq')
  assert.equal(r1.status, 'done', JSON.stringify(r1))
  assert.deepEqual(sent.map((s) => s[0]), ['internal', 'private', 'private'])
  assert.equal(sent[2][1], NOTE)
  // 评语发不出去，卡片照样算成功
  sent.length = 0
  failText = true
  const r1b = await share(qq, biliVideo, 'note-qq-fail')
  assert.equal(r1b.status, 'done', JSON.stringify(r1b))
  assert.equal(sent.length, 3)
  // 没写评语（browse 的占位理由）就不补
  sent.length = 0
  failText = false
  await share(qq, { ...biliVideo, reason: '浏览时觉得不错：小猫打哈欠' }, 'note-qq-none')
  assert.deepEqual(sent.map((s) => s[0]), ['internal', 'private'])

  // B 站私信（走 App）：链接一条 + 评语一条，回执认链接那条；评语失败不改结果
  const calls = []
  let noteRefused = false
  const okMsg = () => ({ ok: true, receipt: { id: `mk_${calls.length}`, at: clock.now() } })
  runtime.accounts.biliApp.sendMsg = async (m) => {
    calls.push(m)
    return calls.length === 2 && noteRefused ? { ok: false, definitelyNotSent: true, code: 'PLATFORM_REFUSED', message: '拒' } : okMsg()
  }
  const bili = { platform: 'bili', kind: 'dm', chatId: '90001' }
  const r2 = await share(bili, biliVideo, 'note-bili')
  assert.equal(r2.status, 'done', JSON.stringify(r2))
  assert.deepEqual(calls.map((m) => m.content.content), ['《小猫打哈欠》\n' + BILI_URL, NOTE])
  assert.equal(r2.receipt.id, 'mk_1')
  calls.length = 0
  noteRefused = true
  const r2b = await share(bili, biliVideo, 'note-bili-fail')
  assert.equal(r2b.status, 'done', JSON.stringify(r2b))
  assert.equal(r2b.receipt.id, 'mk_1')
  // 链接那条结果不明就不补评语
  calls.length = 0
  runtime.accounts.biliApp.sendMsg = async (m) => { calls.push(m); return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: '不确定' } }
  assert.equal((await share(bili, biliVideo, 'note-bili-unknown')).status, 'unknown')
  assert.equal(calls.length, 1)

  // 抖音私信：分享面板卡片成功后用 sendDm 补评语（换了幂等键）；卡片不确定不补
  const SEC = 'MS4wLjABAAAAownerSecUid'
  const dy = { platform: 'douyin', kind: 'dm', chatId: SEC }
  const dyVideo = { site: 'douyin', videoId: '7300000000000000001', url: DOUYIN_URL, title: '深夜食堂', text: '《深夜食堂》\n' + DOUYIN_URL, reason: NOTE }
  const used = []
  let shareResult = { ok: true, receipt: { id: 'share:1', at: clock.now() } }
  let dmResult = { ok: true, receipt: { id: 'dy-1', at: clock.now() } }
  runtime.douyinWrite.shareVideo = async (intent) => { used.push(['card', intent.idempotencyKey]); return shareResult }
  runtime.douyinWrite.sendDm = async (intent) => { used.push(['dm', intent.payload.text, intent.idempotencyKey]); return dmResult }
  assert.equal((await share(dy, dyVideo, 'note-dy')).status, 'done')
  assert.equal(used.length, 2)
  assert.equal(used[1][1], NOTE)
  assert.notEqual(used[1][2], used[0][1], '评语要用自己的幂等键')
  used.length = 0
  dmResult = { ok: false, definitelyNotSent: true, code: 'PLATFORM_REFUSED', message: '拒' }
  assert.equal((await share(dy, dyVideo, 'note-dy-fail')).status, 'done', '评语失败不影响卡片')
  used.length = 0
  shareResult = { ok: false, uncertain: true, definitelyNotSent: false, code: 'UNKNOWN_SENT', message: '不确定' }
  assert.equal((await share(dy, dyVideo, 'note-dy-unknown')).status, 'unknown')
  assert.deepEqual(used.map((u) => u[0]), ['card'])

  // 2026-12-24 抖音评论卡片里带着视频：转评论就只发评论卡片，不再发视频卡片；
  // 评论卡片确定没发出去才发视频卡片再引用原文；评论卡片不确定就当主消息不确定，不补发
  const dyComment = { ...dyVideo, comment: true, cid: '7450000000000000001', commentText: '这刀工是在超度', commentAuthor: '网友甲' }
  shareResult = { ok: true, receipt: { id: 'share:2', at: clock.now() } }
  let cardResult = { ok: true, receipt: { id: 'cshare:1', at: clock.now() } }
  dmResult = { ok: true, receipt: { id: 'dy-2', at: clock.now() } }
  runtime.douyinWrite.shareComment = async (intent) => { used.push(['ccard', intent.payload.cid, intent.payload.commentText]); return cardResult }
  used.length = 0
  const r0 = await share(dy, dyComment, 'cmt-ok')
  assert.equal(r0.status, 'done')
  assert.deepEqual(used.map((u) => u[0]), ['ccard', 'dm'], '评论卡片带着视频，不再发视频卡片')
  assert.equal(r0.receipt.id, 'cshare:1')
  assert.equal(used[1][1], NOTE)
  assert.deepEqual(used[0].slice(1), ['7450000000000000001', '这刀工是在超度'], 'cid 和原文过了审批单字段白名单')
  used.length = 0
  cardResult = { ok: false, definitelyNotSent: true, code: 'PLATFORM_NO_UI', message: '没找到' }
  assert.equal((await share(dy, dyComment, 'cmt-fallback')).status, 'done')
  assert.deepEqual(used.map((u) => [u[0], u[0] === 'dm' ? u[1] : '']), [['ccard', ''], ['card', ''], ['dm', NOTE]], '评论卡片发不了就不贴原文')
  used.length = 0
  cardResult = { ok: false, uncertain: true, definitelyNotSent: false, code: 'UNKNOWN_SENT', message: '不确定' }
  assert.equal((await share(dy, dyComment, 'cmt-unknown')).status, 'unknown', '评论卡片就是主消息')
  assert.deepEqual(used.map((u) => u[0]), ['ccard'], '不确定就不再发视频、不补话')

  // 先后由大肥鱼自己排（order）：先说话再甩评论卡片；评论卡片发不了、视频卡片又不确定：排在后面的不发，前面已发的不撤
  cardResult = { ok: true, receipt: { id: 'cshare:2', at: clock.now() } }
  used.length = 0
  assert.equal((await share(dy, { ...dyComment, order: ['why', 'comment'] }, 'cmt-order')).status, 'done')
  assert.deepEqual(used.map((u) => u[0]), ['dm', 'ccard'])
  used.length = 0
  cardResult = { ok: false, definitelyNotSent: true, code: 'PLATFORM_NO_UI', message: '没找到' }
  shareResult = { ok: false, uncertain: true, definitelyNotSent: false, code: 'UNKNOWN_SENT', message: '不确定' }
  assert.equal((await share(dy, { ...dyComment, order: ['why', 'comment', 'video'] }, 'cmt-order-unknown')).status, 'unknown')
  assert.deepEqual(used.map((u) => u[0]), ['dm', 'ccard', 'card'])
  shareResult = { ok: true, receipt: { id: 'share:3', at: clock.now() } }

  // 2026-12-28 那句话复述了评论（连着 4 字一样）：就算排在前面也先发卡片，卡片转成就不发这句；卡片没转成改发视频时照说
  const ECHO = '是在超度 这评论绝了||你也来一刀'
  cardResult = { ok: true, receipt: { id: 'cshare:3', at: clock.now() } }
  used.length = 0
  assert.equal((await share(dy, { ...dyComment, reason: ECHO, order: ['why', 'comment'] }, 'cmt-echo')).status, 'done')
  assert.deepEqual(used.map((u) => [u[0], u[0] === 'dm' ? u[1] : '']), [['ccard', ''], ['dm', '你也来一刀']], '复述那条不发，另一条照发')
  cardResult = { ok: false, definitelyNotSent: true, code: 'PLATFORM_NO_UI', message: '没找到' }
  used.length = 0
  assert.equal((await share(dy, { ...dyComment, reason: ECHO }, 'cmt-echo-fail')).status, 'done')
  assert.deepEqual(used.map((u) => [u[0], u[0] === 'dm' ? u[1] : '']), [['ccard', ''], ['card', ''], ['dm', '是在超度 这评论绝了'], ['dm', '你也来一刀']])

  // B 站私信带评论：B 站没有评论卡片，只发理由和链接，不贴评论原文（主人 2026-12-25），回执认链接那条
  calls.length = 0
  runtime.accounts.biliApp.sendMsg = async (m) => { calls.push(m); return okMsg() }
  const r3 = await share(bili, { ...biliVideo, comment: true, commentText: '这刀工是在超度', order: ['why', 'video'] }, 'cmt-bili')
  assert.equal(r3.receipt.id, 'mk_2', '回执认视频那条')
  assert.deepEqual(calls.map((m) => m.content.content), [NOTE, '《小猫打哈欠》\n' + BILI_URL], '评论不贴原文')
})

test('新增执行器 dmReply / dmSendVideo：经真实 router → gateway → B 站 App 私信；未知/拒绝不重试', async () => {
  const { runtime, host, clock } = await makeAppRuntime({ write: true, dmAutoReply: true, dmAutoSendVideo: true, accountUid: '12345' })
  const calls = []
  const inbound = { platform: 'bili', kind: 'dm', chatId: '2002', senderId: '2002', messageId: 'msg-in-1', at: clock.now() }
  const ok = (id) => ({ ok: true, receipt: { id, at: clock.now() } })
  let next = ok('mk_1')
  runtime.accounts.biliApp.sendMsg = async (m) => {
    calls.push(m)
    if (next instanceof Error) throw next
    return next
  }
  // 入站时间戳由 inbound 带来（缺 at 时 router 会回退为「现在」并标 atKnown:false → 不自动放行，转审批）
  const env = { platform: 'bili', kind: 'dm', chatId: '2002', senderId: '2002', senderRole: 'stranger', botId: 'bot1', selfId: '12345', messageId: 'msg-in-1', at: clock.now(), text: '你好呀' }

  // 1) 私信回复（真实 router.replyText → dmReply）
  const r1 = await runtime.router.replyText(env, '你好呀，谢谢你的消息～')
  assert.equal(r1.ok, true, JSON.stringify(r1))
  assert.equal(r1.action, 'dmReply')
  assert.equal(r1.receipt, 'mk_1')
  assert.equal(calls.length, 1)
  // App 私信（2026-12-25 实号验证）：文字是 msg_type 1，正文 {"content":...}
  assert.deepEqual(calls[0], { receiver: '2002', msgType: 1, content: { content: '你好呀，谢谢你的消息～' } })
  assert.equal(host.sent.length, 0, 'B 站私信不该掉头走 QQ 宿主发送')

  // 2) 私信发视频（真实 router.replyVideo → dmSendVideo；拿不到视频详情时退成文字）
  next = ok('mk_2')
  const r2 = await runtime.router.replyVideo(env, { title: '小猫打哈欠', author: '铲屎官', url: BILI_URL, bvid: 'BV1xx411c7mD', site: 'bili', duration: 12 })
  assert.equal(r2.ok, true, JSON.stringify(r2))
  assert.equal(r2.action, 'dmSendVideo')
  assert.equal(r2.receipt, 'mk_2')
  assert.equal(r2.via, 'text')
  assert.equal(calls.length, 2)
  assert.equal(calls[1].receiver, '2002')
  const sent2 = calls[1].content.content
  assert.ok(sent2.includes('小猫打哈欠'))
  assert.ok(sent2.includes('BV1xx411c7mD') || sent2.includes(BILI_URL))

  // 3) App 说结果不明 → unknown，不宣称已发，也不重试
  const before = calls.length
  next = { ok: false, sent: true, code: 'UNKNOWN_SENT', message: '不确定' }
  const u1 = await runtime.gateway.execute({
    action: 'dmReply', origin: inbound, target: { site: 'bili', kind: 'dm', chatId: '2002' }, payload: { text: '在吗' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'dm-unknown-key-1',
  })
  assert.equal(u1.status, 'unknown')
  assert.equal(u1.reason.code, 'UNKNOWN_SENT')
  assert.equal(calls.length - before, 1, '缺回执只发一次，不重试')

  // 4) 平台明确拒绝 → failed PLATFORM_REFUSED，只发一次
  next = { ok: false, definitelyNotSent: true, code: 'PLATFORM_REFUSED', message: '对方设置了不接收私信' }
  const f1 = await runtime.gateway.execute({
    action: 'dmReply', origin: inbound, target: { site: 'bili', kind: 'dm', chatId: '2002' }, payload: { text: '再试一次？' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'dm-rejected-1',
  })
  assert.equal(f1.status, 'failed')
  assert.equal(f1.reason.code, 'PLATFORM_REFUSED')
  assert.equal(calls.length - before, 2, '平台拒绝后也只发一次')

  // 5) 发送时连接断了（结果不明）→ unknown，只发一次
  next = Object.assign(new Error('socket hang up'), { code: 'NETWORK' })
  const u2 = await runtime.gateway.execute({
    action: 'dmReply', origin: inbound, target: { site: 'bili', kind: 'dm', chatId: '2002' }, payload: { text: '还在吗' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'dm-network-1',
  })
  assert.equal(u2.status, 'unknown')
  assert.equal(u2.reason.code, 'UNKNOWN_SENT')
  assert.equal(calls.length - before, 3, '断线结果不明，不能自动重试')
  next = ok('mk_ok_again')

  // 6) 缺收件人 → 语义校验直接拒绝（INVALID_INPUT），不调用 biliRequest，不触发降级
  const before2 = calls.length
  const inv = await runtime.gateway.execute({
    action: 'dmReply', target: { site: 'bili', kind: 'dm' }, payload: { text: '发给谁呢' },
    actor: { role: 'stranger', userId: '2002', platform: 'bili' }, idempotencyKey: 'dm-no-receiver-1',
  })
  assert.equal(inv.status, 'rejected')
  assert.equal(inv.reason.code, 'INVALID_INPUT')
  assert.equal(calls.length, before2)
})

test('抖音私信回复走 douyinWrite.sendDm（2026-12-22 实号验证后开放），不碰 B 站接口', async () => {
  const { runtime, host, clock } = await makeAppRuntime({ write: true, dmAutoReply: true, dmAutoSendVideo: true })
  let biliCalls = 0
  runtime.accounts.biliRequest = async () => { biliCalls += 1; return { code: 0, data: { msg_key: 'no' } } }
  const sent = []
  runtime.douyinWrite.sendDm = async (intent) => { sent.push(intent); return { ok: true, receipt: { id: 'dy-sid-1', at: clock.now() } } }
  const p = await runtime.gateway.probe('dmReply', { site: 'douyin', kind: 'dm', chatId: 'dy2002' })
  assert.equal(p.supported, true)
  const r = await runtime.gateway.execute({
    action: 'dmReply', origin: { platform: 'douyin', kind: 'dm', chatId: 'dy2002', senderId: 'dy2002', messageId: 'dy-in-1', at: clock.now() },
    target: { site: 'douyin', kind: 'dm', chatId: 'dy2002' }, payload: { text: '你好' },
    actor: { role: 'owner', userId: 'dy2002', platform: 'douyin' }, idempotencyKey: 'dy-dm-1',
  })
  assert.equal(r.status, 'done', JSON.stringify(r))
  assert.equal(sent.length, 1)
  assert.equal(sent[0].target.chatId, 'dy2002')
  assert.equal(biliCalls, 0)
  assert.equal(host.sent.length, 0, '成功不打扰主人')
})

test('抖音评论遇验证码（PLATFORM_VERIFY）→ 原 QQ 群会话发降级话术 + 私聊通知主人各一次；不重试、不入账', async () => {
  const { runtime, host, clock } = await makeAppRuntime({ write: true, comment: true })
  // 真实抖音写适配器需要受管网页；抖音验证码判定本身在 W12 的分类器测试里已覆盖。
  // 这里用站点精确覆盖的执行器模拟「抖音评论遇到滑块验证」的真实返回形状（definitelyNotSent + PLATFORM_VERIFY）。
  let writeCalls = 0
  runtime.gateway.registerExecutor('douyin:comment', {
    probe: () => ({ supported: true }),
    execute: async () => {
      writeCalls += 1
      return { ok: false, definitelyNotSent: true, code: 'PLATFORM_VERIFY', message: '抖音弹出了滑块验证，这次没有发送。' }
    },
  }, { replace: true })

  // 1) 群友在群里提申请（原会话是 QQ 群）
  const req = await callTool(host, groupWhere(), 'fish_request_action', { action: 'comment', url: DOUYIN_URL, text: '这个小猫太可爱啦，收藏！' })
  assert.equal(req.ok, true, JSON.stringify(req))
  const jobId = /已登记申请：(job_[A-Za-z0-9_-]+)/.exec(req.message)[1]
  const job0 = await runtime.jobs.get(jobId)
  assert.equal(job0.state, 'pending')
  assert.equal(job0.origin?.platform, 'qq')
  assert.equal(job0.origin?.kind, 'group')
  assert.equal(job0.origin?.chatId, 'g1')
  assert.equal(writeCalls, 0)
  assert.equal(host.sent.length, 0)

  // 2) 主人在私聊里批准 → 网关执行 → 抖音验证码失败 → 降级：群里话术 + 主人私聊通知
  const appr = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(appr.ok, true, JSON.stringify(appr))
  assert.match(appr.message, /验证|没有发出去|没发出去|失败|没能/, appr.message)
  assert.equal(writeCalls, 1, '验证码失败后不得自动重试')
  const job = await runtime.jobs.get(jobId)
  assert.equal(job.state, 'failed')
  assert.equal(job.reason.code, 'PLATFORM_VERIFY')
  assert.ok(!job.receipt, '失败不应有成功回执')

  assert.equal(host.sent.length, 2, `应恰好两条：原群话术 + 主人通知，实际 ${JSON.stringify(host.sent)}`)
  const toGroup = host.sent.filter((m) => m.channelId === 'g1')
  const toOwner = host.sent.filter((m) => m.channelId === '10001')
  assert.equal(toGroup.length, 1, '原 QQ 群会话只发一条降级话术')
  assert.equal(toOwner.length, 1, '主人私聊只通知一次')
  // 话术含原链接与本来想写的内容（降级说明），语气可爱；不含任何凭据
  assert.match(String(toGroup[0].element), /抖音/);
  assert.ok(String(toGroup[0].element).includes(DOUYIN_URL) || String(toGroup[0].element).includes('douyin.com/video/7300000000000000001'), String(toGroup[0].element))
  assert.ok(String(toGroup[0].element).includes('这个小猫太可爱啦'), String(toGroup[0].element))
  assert.doesNotMatch(String(toGroup[0].element) + String(toOwner[0].element), /cookie|SESSDATA|token/i)
  assert.match(String(toOwner[0].element), /抖|验证|没/);

  // 3) 降级记录只留一条（幂等键 = 工单 requestId）
  const rows = await runtime.fallback.list()
  assert.equal(rows.length, 1, JSON.stringify(rows))
  assert.equal(rows[0].site, 'douyin')
  assert.equal(rows[0].action, 'comment')
  assert.equal(rows[0].code, 'PLATFORM_VERIFY')
  assert.ok(rows[0].originSent === true || rows[0].state === 'delivered' || rows[0].state === 'partial', JSON.stringify(rows[0]))
  assert.equal(rows[0].at, clock.now())

  // 4) 再次批准同一工单：已不是 approved，不会再执行、不会再发话术
  const again = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.notEqual(again.ok, true)
  assert.equal(writeCalls, 1)
  assert.equal(host.sent.length, 2)
  assert.equal((await runtime.fallback.list()).length, 1)
  // 失败工单不入 social 账本
  await new Promise((r) => setImmediate(r))
  const ledger = await runtime.social.query({ ownerId: '10001', site: 'douyin' })
  assert.equal(ledger.length, 0)
})

test('免打扰排队：app 真实 notify + router → 23:30 不发送不丢，07:59 仍排队，08:05 flush 补发一次', async () => {
  const start = Date.UTC(2026, 11, 19, 15, 30, 0) // 北京 2026-12-19 23:30
  const { runtime, host, clock } = await makeAppRuntime({ quietStart: '23:00', quietEnd: '08:00', notifyOwnerOnBlock: true }, { clock: fakeClock(start) })
  clock.set(start)
  const r = await runtime.notify.block({ site: 'bili', state: 'login', detail: 'cookie=abc SESSDATA=leak' })
  assert.equal(r.notified, false)
  assert.equal(r.pending, true)
  assert.equal(host.sent.length, 0, '免打扰时段不能发任何 QQ 消息')
  assert.equal((await runtime.notify.pending()).length, 1, '提醒应进入待发队列')

  clock.set(Date.UTC(2026, 11, 19, 23, 59, 0)) // 北京 07:59
  let f = await runtime.notify.flush(clock.now())
  assert.equal(f.sent, 0)
  assert.equal(host.sent.length, 0)
  assert.equal((await runtime.notify.pending()).length, 1)

  clock.set(Date.UTC(2026, 11, 20, 0, 5, 0)) // 北京 08:05
  f = await runtime.notify.flush(clock.now())
  assert.equal(f.sent, 1)
  assert.equal(f.pending, 0)
  assert.equal(host.sent.length, 1, '过点只补发一次')
  assert.equal(host.sent[0].channelId, '10001', '只私聊主人，不进群')
  assert.match(String(host.sent[0].element), /登录|扫码/)
  assert.doesNotMatch(String(host.sent[0].element), /SESSDATA|leak|cookie/i)
  // 再 flush 不重复
  f = await runtime.notify.flush(clock.now())
  assert.equal(f.sent, 0)
  assert.equal(host.sent.length, 1)
})

test('B 站私信入站：app 注入 biliMessages（经 biliRequest，不读 ctx 代理）；默认开关关时不轮询，开启后补轮询一次', async () => {
  const { runtime, host, clock, config } = await makeAppRuntime({ douyin: false, bili: '12345', owner: '10001' })
  const calls = []
  runtime.accounts.biliRequest = async (path, query = {}, opts = {}) => {
    calls.push({ path, query, opts })
    const p = String(path)
    if (p.endsWith('/new_sessions')) {
      return { code: 0, data: { session_list: [{ talker_id: 2002, session_type: 1, max_seqno: 1 }] } }
    }
    if (p.endsWith('/fetch_session_msgs')) {
      return {
        code: 0,
        data: {
          messages: [
            { msg_key: 'mk-in-1', msg_seqno: 1, sender_uid: 2002, receiver_id: 12345, msg_type: 1, msg_status: 0, timestamp: clock.now(), content: '{"content":"你好呀，看了你的视频"}' },
            { msg_key: 'mk-out-2', msg_seqno: 2, sender_uid: 12345, receiver_id: 2002, msg_type: 1, msg_status: 0, timestamp: clock.now(), content: '{"content":"我发给自己的话术"}' },
          ],
        },
      }
    }
    return { code: 0, data: {} }
  }

  // 1) 注入 reader 读到了用户单聊来信（排除自己发的回声）
  const s1 = await runtime.inbound.pollOnce(clock.now())
  assert.equal(s1.sites.bili.available, true, JSON.stringify(s1))
  assert.equal(s1.sites.bili.fetched, 1, '只收对方发来的一条，排除自己的回声')
  assert.equal(s1.sites.bili.ingested, 1)
  assert.ok(calls.some((c) => c.path.endsWith('/new_sessions')), JSON.stringify(calls.map((c) => c.path)))
  const hist = calls.find((c) => c.path.endsWith('/fetch_session_msgs'))
  assert.ok(hist, '应调用 fetch_session_msgs')
  // v14 实测：消息记录在 svr_sync 下，session_svr 下同名路径 404
  assert.equal(hist.path, 'https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs')
  assert.equal(calls.find((c) => c.path.endsWith('/new_sessions')).path, 'https://api.vc.bilibili.com/session_svr/v1/session_svr/new_sessions')
  assert.equal(String(hist.query.talker_id), '2002')
  assert.equal(Number(hist.query.session_type), 1)
  // 不带 size 时 B 站固定回 0 条（2026-12-22 实号核实）
  assert.equal(Number(hist.query.size), 20)
  assert.equal(Number(hist.query.build), 0)
  assert.equal(hist.query.mobi_app, 'web')
  // 默认 dmAutoReply / dmAutoSendVideo 关闭：入站只记账，不触发任何 send_msg
  assert.equal(calls.filter((c) => String(c.path).includes('/web_im/v1/web_im/send_msg')).length, 0)
  assert.equal(host.sent.length, 0)

  // 2) 再 poll 一次：会话最新序号没变，不再拉历史，也不重复处理
  const histCalls = calls.filter((c) => c.path.endsWith('/fetch_session_msgs')).length
  const s2 = await runtime.inbound.pollOnce(clock.now())
  assert.equal(s2.sites.bili.ingested, 0)
  assert.equal(s2.sites.bili.fetched, 0)
  assert.equal(calls.filter((c) => c.path.endsWith('/fetch_session_msgs')).length, histCalls)

  // 3) start() 注册单一时钟/单次监听；默认开关关：时钟触发不会打平台接口
  const beforeIntervals = host.intervals.length
  const beforeOn = host.offs.length
  const started = await runtime.inbound.start()
  assert.equal(started.started, true)
  assert.equal(started.hooks.poll, true)
  assert.equal(host.intervals.length, beforeIntervals + 2, '60s 轮询 + 3s 抖音盯未读')
  assert.equal(host.offs.length, beforeOn + 1, '只挂一个 message 监听，不和别人叠加')
  const pollRow = host.intervals[host.intervals.length - 2]
  assert.equal(pollRow.ms, 60000)
  const callsBefore = calls.length
  pollRow.fn()
  await new Promise((r) => setTimeout(r, 30))
  assert.equal(calls.length, callsBefore, '默认全关时轮询回调必须直接返回，不打 new_sessions/fetch_session_msgs')

  // 4) 开启 dmAutoReply 后同一个时钟触发：会走同一条 biliRequest 读取（消息已处理 → 仍记重复，不触发回应）
  config.dmAutoReply = true
  pollRow.fn()
  for (let i = 0; i < 60 && calls.length === callsBefore; i++) await new Promise((r) => setTimeout(r, 10))
  assert.ok(calls.length > callsBefore, '开启私信开关后轮询才会读平台私信')
  assert.ok(calls.slice(callsBefore).some((c) => c.path.endsWith('/new_sessions')))
  await runtime.inbound.flush()
  await runtime.inbound.stop()
  assert.equal(pollRow.cancelled, true)
  assert.equal(calls.filter((c) => String(c.path).includes('/web_im/v1/web_im/send_msg')).length, 0, '已处理过的消息不会重复回应')
})

test('未注入 biliMessages 时回退旧路径：ctx.bilibili.account(uid).messages 没有读取器 → 如实 unavailable，不伪造成功', async () => {
  const { createInbound } = await import('../lib/inbound/index.mjs')
  const { createFakeStore, createFakeBus } = await import('./fixtures/inbound/fakes.mjs')
  const inbound = createInbound({
    config: { douyin: false, bili: '12345', dmAutoReply: false, dmAutoSendVideo: false },
    store: createFakeStore(), clock: { now: () => 5000 }, bus: createFakeBus(),
    responder: { handle: async () => ({ handled: false }) },
    ctx: { bilibili: { accounts: () => ['12345'], account: () => ({}) } },
  })
  const s = await inbound.pollOnce(5000)
  assert.equal(s.sites.bili.available, false)
  assert.equal(s.sites.bili.reason, 'bili_messages_inbox_unavailable')
})

test('R2 端到端：exec 原文丢失 → 拒绝执行、原会话零发言、只私聊主人一次、执行器零调用', async () => {
  const { runtime, host } = await makeAppRuntime({ write: true, comment: true })
  const calls = []
  runtime.accounts.biliRequest = async (path) => { calls.push({ path }); return { code: 0, data: { rpid: 'rpid-x' } } }
  const member = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }
  const owner = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
  const job = await runtime.jobs.create({
    actor: member,
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'comment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
    payload: { text: '评论 13800138000 和 {{SECRET_wfaq7bcm}}' },
    idempotencyKey: 'r2-e2e-1',
  })
  // 原文在批准前就被清理/迁移掉了（exec 丢失）：对外只剩掩码，网关拿不到原文。
  await runtime.store.transact((db) => { delete db.jobs[job.id].exec })
  const before = host.sent.length
  const r = await approveAndExecute(runtime, owner, job.id)
  assert.equal(r.status, 'failed', JSON.stringify(r))
  assert.equal(r.reasonCode, 'ORIGINAL_MISSING')
  assert.equal(r.executed, false)
  assert.equal(r.result.fallbackOwnerOnly, true)
  assert.equal(calls.length, 0, '执行器零调用，连探测都不做')
  assert.equal(runtime.jobs.get(job.id).state, 'failed')
  const sent = host.sent.slice(before)
  assert.equal(sent.filter((m) => m.kind === 'group' || String(m.channelId) === 'g1').length, 0, '原会话零发言')
  const privates = sent.filter((m) => m.kind === 'private')
  assert.equal(privates.length, 1, '只私聊主人一次')
  assert.equal(String(privates[0].channelId), '10001')
  assert.match(JSON.stringify(privates[0].element), /原文找不到了/)
  assert.equal(JSON.stringify(sent).includes('13800138000'), false, '降级话术不得带原文')
  assert.equal((await runtime.fallback.list()).length, 1, '降级记录只一条')
})
