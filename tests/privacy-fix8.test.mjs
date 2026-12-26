/**
 * fix8 隐私加固离线测试（全部假样本，不联网、不碰真实数据目录）。
 * 覆盖面：N-1 store/bus/memory 出口兜底、N-2 平台私信对方 id 全链路 hash12、N-3 工具输出、
 * 直发（router/presenter）脱敏与执行器原话不受影响。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createApp } from '../lib/app.mjs'
import { createBus, EVENTS } from '../lib/core/bus.mjs'
import { hash12, stableKey } from '../lib/core/ids.mjs'
import { redactText } from '../lib/notify/redact.mjs'
import { openStore } from '../lib/store/index.mjs'
import { createMemory } from '../lib/memory/index.mjs'
import { DEFAULTS, makeAppHost, makeAppRuntime, fakeBiliApp } from './helpers/app-fixtures.mjs'
import { makeRuntime, callTool, ownerWhere } from './fixtures/tools/harness.mjs'
import { fakeClock, tempDir } from './helpers/fakes.mjs'
import { openTempStore, tempStoreFile } from './fixtures/policy/store.mjs'
import { OWNER } from './fixtures/gateway/harness.mjs'

const CK = 'cookieF8Leak_10aa'
const AUTH = 'authF8Leak_11bbSol'
const PHONE = '13900139001'
const TOKEN = 'tokenF8Leak_12cc'

function safeJson(value) {
  try { return JSON.stringify(value) } catch { return String(value) }
}

test('fix8 N-1 store 写盘出口 deepRedact：任意新键无原文，jobs[*].exec 是唯一豁免', async () => {
  const dir = tempDir('fish-fix8-store-')
  const file = join(dir, 'fish.json')
  const clock = fakeClock()
  const store = openStore({ file, clock })
  await store.load()
  await store.transact((db) => {
    db.zzNewArea = {
      标题: `Cookie: ${CK}\n手机 ${PHONE}`,
      nested: [`token=${TOKEN}`, `https://x.example/p?sessionid=${TOKEN}`],
      safe: '正常中文视频 BV1xx411c7mD',
    }
    db.jobs = {
      j1: {
        id: 'j1',
        payload: { text: `Cookie: ${CK}` },
        exec: { payload: { text: `Cookie: ${CK} 手机 ${PHONE}` }, need: { payload: true }, masked: true },
      },
    }
  })
  const raw = readFileSync(file, 'utf8')
  const db = JSON.parse(raw)
  assert.equal(db.zzNewArea.safe, '正常中文视频 BV1xx411c7mD')
  assert.equal(db.zzNewArea.标题.includes(CK), false, '任意新键字符串须脱敏')
  const noExec = JSON.parse(JSON.stringify({ ...db, jobs: { j1: { ...db.jobs.j1, exec: undefined } } }))
  const noExecText = JSON.stringify(noExec)
  for (const sample of [CK, PHONE, TOKEN, `token=${TOKEN}`]) {
    assert.equal(noExecText.includes(sample), false, '去 exec 后 fish.json 不得含原文样本 ' + sample)
  }
  const execText = JSON.stringify(db.jobs.j1.exec)
  assert.equal(execText.includes(CK), true, 'exec 白名单原文保留')
  assert.equal(execText.includes(PHONE), true, 'exec 白名单原文保留（手机）')
  assert.equal(db.jobs.j1.payload.text.includes(CK), false, '展示 payload 仍脱敏')
  assert.equal(db.zzNewArea.nested[0].includes(TOKEN), false)
  // 读回内存态同样已脱敏，exec 仍原文
  const snap = store.snapshot()
  assert.equal(snap.zzNewArea.标题.includes(CK), false)
  assert.equal(JSON.stringify(snap.jobs.j1.exec).includes(`Cookie: ${CK}`), true)
  assert.equal(JSON.stringify(snap.jobs.j1.exec).includes(PHONE), true)
})

test('fix8 N-1 总线 emit 出口 deepRedact：任意事件新键均不泄，监听器计数与返回值不变', () => {
  const bus = createBus()
  const got = []
  bus.on('new.event', (payload) => got.push(payload))
  const count = bus.emit('new.event', {
    note: `Cookie: ${CK}`,
    nested: [{ token: TOKEN, phone: PHONE, keep: 'ok' }],
    keep: 3,
  })
  assert.equal(count, 1)
  assert.equal(got.length, 1)
  const text = safeJson(got[0])
  for (const sample of [CK, PHONE, TOKEN]) assert.equal(text.includes(sample), false, '事件负载不得含原文 ' + sample)
  assert.equal(got[0].note.includes('***'), true)
  assert.equal(got[0].nested[0].keep, 'ok')
  assert.equal(got[0].keep, 3)
})

test('fix8 N-4 memory.appendRecent：先脱敏再按 200 码点截断，长串与 Cookie 跨界不残留', async () => {
  const clock = fakeClock()
  const store = openTempStore({ clock, file: tempStoreFile('fish-fix8-memory-') })
  await store.load()
  const memory = createMemory({ store, clock })
  const owner1 = 'owner-qq-10001'
  const scope1 = stableKey('qq-private', 'bot', owner1)
  await memory.appendRecent(scope1, { text: 'QQ 满长串 ' + 'token=1 '.repeat(40), ownerId: owner1 })
  const row1 = (await memory.recent(scope1))[0]
  assert.equal(row1 && typeof row1.text === 'string', true)
  assert.equal(Array.from(row1.text).length <= 200, true, 'recent 文本不得超过 200 码点')
  assert.equal(Array.from(row1.text).length, 200)
  assert.equal(row1.text.includes('token=1'), false)
  assert.equal(row1.text.includes('***'), true)
  assert.equal(row1.text.endsWith('…'), true)

  const owner2 = 'owner-qq-10002'
  const scope2 = stableKey('qq-private', 'bot', owner2)
  await memory.appendRecent(scope2, { text: '字'.repeat(180) + ' Cookie: ' + CK + ' tail', ownerId: owner2 })
  const row2 = (await memory.recent(scope2))[0]
  assert.equal(Array.from(row2.text).length <= 200, true)
  assert.equal(row2.text.includes(CK), false, 'Cookie 值不得跨截断边界残留')
  assert.equal(row2.text.includes('cookieF8Leak'), false)
  assert.equal(row2.text.includes('***'), true)

  const scope3 = stableKey('qq-private', 'bot', 'owner-qq-10003')
  await memory.appendRecent(scope3, { text: '手机号 ' + PHONE + ' 结束' })
  const row3 = (await memory.recent(scope3))[0]
  assert.equal(row3.text.includes(PHONE), false)
  assert.equal(row3.text.includes('13900139001'), false)

  const scope4 = stableKey('qq-private', 'bot', 'owner-qq-10004')
  await memory.appendRecent(scope4, { text: '😀'.repeat(250) })
  const row4 = (await memory.recent(scope4))[0]
  assert.equal(Array.from(row4.text).length, 200, '按码点截断，不切坏代理对')
  assert.equal(row4.text.endsWith('…'), true)
  assert.equal(row4.text.includes('\ufffd'), false)
})

test('fix8 N-2 jobs：平台私信 actor/origin/target 落盘 hash12，exec 还原原文，listForActor 按 hash 匹配，QQ 群不变', async () => {
  const { runtime, clock } = await makeRuntime({ douyin: true })
  const PEER = 'dy-peer-f8-9'
  const actor = { role: 'member', owner: false, userId: PEER, platform: 'douyin' }
  const origin = {
    platform: 'douyin', kind: 'dm', botId: 'bot1', selfId: 'dy-self-8', chatId: PEER, senderId: PEER,
    messageId: 'dy-msg-f8-1', userId: PEER, talkerId: PEER, at: clock.now(),
  }
  const target = {
    site: 'douyin', platform: 'douyin', kind: 'dm', chatId: PEER, userId: PEER,
    url: 'https://www.iesdouyin.com/share/video/7123456789012345678',
  }
  const job = await runtime.jobs.create({
    actor, origin, action: 'dmReply', target,
    payload: { text: `Cookie: ${CK} 手机 ${PHONE} 原话` },
    idempotencyKey: 'f8-peer-job-1',
  })
  assert.ok(job && job.id, '平台私信工单应创建成功')
  for (const [label, value] of [['job 返回', job], ['store 落盘', runtime.store.snapshot().jobs[job.id]]]) {
    const j = JSON.parse(JSON.stringify(value))
    delete j.exec
    const text = JSON.stringify(j)
    for (const sample of [PEER, 'dy-msg-f8-1', CK, PHONE]) {
      assert.equal(text.includes(sample), false, `${label} 不得带原文 ${sample}`)
    }
  }
  const stored = runtime.store.snapshot().jobs[job.id]
  assert.equal(stored.peerHashed, true)
  assert.equal(stored.actor.userId, hash12(PEER))
  assert.equal(stored.origin.chatId, hash12(PEER))
  assert.equal(stored.origin.senderId, hash12(PEER))
  assert.equal(stored.origin.userId, hash12(PEER))
  assert.equal(stored.origin.talkerId, hash12(PEER))
  assert.equal(stored.origin.messageId, hash12('dy-msg-f8-1'))
  assert.equal(stored.target.chatId, hash12(PEER))
  assert.equal(stored.target.userId, hash12(PEER))
  assert.equal(stored.target.url, 'https://www.iesdouyin.com/share/video/7123456789012345678')
  assert.equal(stored.payload.text.includes(PHONE), false)
  // exec 是唯一原文白名单；need 显式声明 actor/origin/target
  const exec = stored.exec
  assert.ok(exec && typeof exec === 'object', '应有 exec 原文')
  assert.equal(exec.actor.userId, PEER)
  assert.equal(exec.origin.chatId, PEER)
  assert.equal(exec.origin.messageId, 'dy-msg-f8-1')
  assert.equal(exec.target.chatId, PEER)
  assert.equal(exec.target.userId, PEER)
  assert.equal(exec.payload.text.includes(PHONE), true, 'exec.payload 保留 bot 原话（手机号不被掩）')
  assert.equal(exec.payload.text.includes(CK), true)
  assert.equal(exec.need.actor, true)
  assert.equal(exec.need.origin, true)
  assert.equal(exec.need.target, true)
  assert.equal(exec.masked, true)
  // 公开视图 vs 执行视图
  const pub = runtime.jobs.get(job.id)
  assert.equal(pub.actor.userId, hash12(PEER))
  assert.equal(pub.origin.chatId, hash12(PEER))
  assert.equal(pub.target.chatId, hash12(PEER))
  assert.equal(pub.exec, undefined)
  assert.equal(pub.peerHashed, undefined)
  const execView = runtime.jobs.getForExecution(job.id)
  assert.equal(execView.actor.userId, PEER)
  assert.equal(execView.origin.chatId, PEER)
  assert.equal(execView.origin.senderId, PEER)
  assert.equal(execView.origin.messageId, 'dy-msg-f8-1')
  assert.equal(execView.target.chatId, PEER)
  assert.equal(execView.target.userId, PEER)
  assert.equal(execView.legacy, false)
  // listForActor：平台渠道按 hash12(uid) 比
  const listed = runtime.jobs.listForActor({ platform: 'douyin', userId: PEER })
  assert.equal(listed.length, 1)
  assert.equal(listed[0].id, job.id)
  assert.equal(listed[0].actor.userId, hash12(PEER), '列表返回的是脱敏视图')
  assert.equal(runtime.jobs.listForActor({ platform: 'douyin', userId: 'dy-other-f8' }).length, 0)
  // QQ 群单：不 hash，与旧数据/执行语义一致
  const qqJob = await runtime.jobs.create({
    actor: { role: 'member', owner: false, userId: '20002', platform: 'qq', groupId: 'g1' },
    origin: { platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1', senderId: '20002' },
    action: 'comment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1aa411c7mA' },
    payload: { text: '普通评论' },
    idempotencyKey: 'f8-peer-job-2',
  })
  const qqStored = runtime.store.snapshot().jobs[qqJob.id]
  assert.equal(qqStored.actor.userId, '20002')
  assert.equal(qqStored.origin.chatId, 'g1')
  assert.equal(qqStored.peerHashed, undefined)
  assert.equal(runtime.jobs.listForActor({ platform: 'qq', userId: '20002' }).some((j) => j.id === qqJob.id), true)
  assert.equal(runtime.jobs.getForExecution(qqJob.id).origin.chatId, 'g1')
})

test('fix8 A2 直发脱敏：router.replyText/replyVideo 与 presenter 输出掩凭据/手机号；gateway 执行器收到 bot 原话不变', async () => {
  // ── 直发（QQ 主人私聊）：router + presenter ────────────────────────────────
  const { runtime, host, clock } = await makeAppRuntime({}, {})
  assert.equal(typeof runtime.router.replyText, 'function')
  const env = {
    platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: '10001',
    senderRole: 'owner', at: clock.now(), messageId: 'm-f8-direct-1',
  }
  const directText = `直发样本 保留普通中文 BV1aa411c7mA 手机 ${PHONE} token=${TOKEN}\nCookie: ${CK}\n结束`
  const r1 = await runtime.router.replyText(env, directText, { direct: true })
  assert.equal(r1.ok, true, `直发应成功：${safeJson(r1)}`)
  assert.ok(host.sent.length >= 1, '宿主应收到直发消息')
  const sent1 = host.sent[host.sent.length - 1]
  const sent1Text = safeJson(sent1)
  for (const sample of [CK, PHONE, TOKEN]) assert.equal(sent1Text.includes(sample), false, '直发文本不得含原文 ' + sample)
  assert.equal(sent1Text.includes('***'), true)
  assert.equal(sent1Text.includes('保留普通中文'), true, '普通内容不被误伤')
  assert.equal(sent1Text.includes('BV1aa411c7mA'), true)

  const ptext = runtime.presenter.text(`展现 Cookie: ${CK}\n手机 ${PHONE} 结束`)
  assert.equal(ptext.includes(CK), false)
  assert.equal(ptext.includes(PHONE), false)
  assert.equal(ptext.includes('***'), true)

  const video = {
    site: 'bili', bvid: 'BV1aa411c7mA', url: `https://www.bilibili.com/video/BV1aa411c7mA?token[]=${TOKEN}`,
    title: `视频标题 手机 ${PHONE}`, author: `UP Cookie: ${CK}`,
    summary: `简介 Authorization: Bearer ${AUTH} token=${TOKEN}`, duration: 120,
  }
  const pv = runtime.presenter.video(video, { card: false })
  const pvText = safeJson(pv)
  for (const sample of [TOKEN, PHONE, CK, AUTH]) assert.equal(pvText.includes(sample), false, 'presenter.video 不得含原文 ' + sample)
  assert.equal(pvText.includes('***'), true)
  assert.equal(pv.title.includes('视频标题'), true)

  const r2 = await runtime.router.replyVideo(env, video, { direct: true })
  assert.equal(r2.ok, true, `直发视频应成功：${safeJson(r2)}`)
  const sent2Text = safeJson(host.sent[host.sent.length - 1])
  for (const sample of [TOKEN, PHONE, CK, AUTH]) assert.equal(sent2Text.includes(sample), false, '直发视频不得含原文 ' + sample)

  // ── 执行器：网关/job.exec 的原话走执行器，不应被直发/输出脱敏污染 ─────────────────────
  const rawW = await makeRuntime({ write: true, comment: true, reply: true })
  const rawText = `评论原话 手机 ${PHONE} Cookie: ${CK} 正常结尾`
  let got = null
  // B 站 provider 常驻后工具层会注册精确的 bili:comment，这里按同一个键覆盖
  rawW.runtime.gateway.registerExecutor('bili:comment', {
    async execute(intent) {
      got = intent
      return { ok: true, receipt: { id: 'rcpt-f8-raw-1', at: 1700000000000 } }
    },
  }, { replace: true })
  const origin = { platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: '10001' }
  const target = { site: 'bili', kind: 'video', bvid: 'BV1aa411c7mA', url: 'https://www.bilibili.com/video/BV1aa411c7mA' }
  const input = {
    actor: OWNER, origin, action: 'comment', target, payload: { text: rawText }, idempotencyKey: 'f8-raw-exec-1',
  }
  const job = await rawW.runtime.jobs.create(input)
  await rawW.runtime.jobs.approve(OWNER, job.id)
  const res = await rawW.runtime.gateway.execute({ ...input, approvalId: job.id, requestId: 'req-f8-raw-1' })
  assert.equal(res.status, 'done', `执行应成功：${safeJson(res)}`)
  assert.ok(got, '执行器应被调用')
  assert.equal(got.payload.text, rawText, '执行器收到的 bot 原话不得被脱敏')
  assert.equal(got.payload.text.includes(PHONE), true)
  assert.equal(got.payload.text.includes(CK), true)
})

test('fix8 N-3 工具输出兜底：view_video/search_video 的 message 与 items 不残留凭据/手机号', async () => {
  const { runtime, host } = await makeRuntime({ douyin: false })
  runtime.biliRead = {
    async search() {
      return [
        { bvid: 'BV1aa411c7mA', title: `视频标题 手机 ${PHONE} Cookie: ${CK}`, author: `UP token=${TOKEN}`, public: true },
      ]
    },
    async videoDetail() {
      return {
        bvid: 'BV1aa411c7mA',
        title: `详情标题 Cookie: ${CK}`,
        owner: { name: `UP 手机 ${PHONE}` },
        url: `https://www.bilibili.com/video/BV1aa411c7mA?token[]=${TOKEN}`,
        desc: `简介 token=${TOKEN} Authorization: Bearer ${AUTH}`,
        public: true,
      }
    },
    isPublic(info) { return info?.public === true },
    async resolveInput(raw) { return { site: 'bili', kind: 'video', bvid: 'BV1aa411c7mA', url: raw } },
  }
  const rv = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1aa411c7mA' })
  assert.equal(rv.ok, true, `view_video 应成功：${safeJson(rv)}`)
  const rvText = safeJson(rv)
  for (const sample of [CK, PHONE, TOKEN, AUTH]) assert.equal(rvText.includes(sample), false, 'view_video 输出不得含原文 ' + sample)
  assert.equal(rvText.includes('***'), true)
  const rs = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(rs.ok, true, `search_video 应成功：${safeJson(rs)}`)
  const rsText = safeJson(rs)
  for (const sample of [CK, PHONE, TOKEN, AUTH]) assert.equal(rsText.includes(sample), false, 'search_video 输出不得含原文 ' + sample)
  assert.equal(rsText.includes('***'), true)
  assert.equal(rs.message.includes('视频标题'), true, '正常标题保留')
  assert.equal(rs.message.includes('BV1aa411c7mA'), true)
})

test('fix8 N-2 平台私信入站/降级：inbox 只留 hash12、事件无 senderId/messageId、fallback 不落对方会话明文', async () => {
  const dir = tempDir('fish-fix8-peer-')
  const clock = fakeClock()
  const config = {
    ...DEFAULTS,
    platform: 'qq', instance: 'bot1', self: '555000', owner: '10001', groups: ['g1'],
    bili: '12345', biliOwner: '90001', douyin: false, quietStart: '00:00', quietEnd: '00:00',
    autoShare: true, requireOwnerConfirm: true, dmAutoReply: true, dmAutoSendVideo: false, fallbackEnabled: true,
  }
  const host = makeAppHost(config, {})
  host.dataDir = () => dir
  const runtime = createApp({ ctx: host.ctx, config, now: clock.now, biliApp: fakeBiliApp('12345', clock) })
  runtime.ctx = host.ctx
  const events = []
  for (const name of EVENTS) runtime.bus.on(name, (payload) => events.push({ event: name, json: safeJson(payload) }))
  await runtime.store.transact((db) => {
    db.identities = {
      owners: ['10001'],
      bindings: [{ ownerId: '10001', site: 'bili', accountId: '90001', at: 1, method: 'test-fixture' }],
    }
    return true
  })
  await runtime.tools.register(host.ctx, runtime)
  runtime.accounts.biliRequest = async () => ({ code: 0, data: { msg_key: 'mk-f8-peer-1' } })

  // 1) B 站主人私信入站：正文不入盘；对方 id/消息 id 只留 hash12
  const dmText = `平台私信正文 Cookie: ${CK} 手机 ${PHONE} 结束`
  const dm = await runtime.inbound.ingest({
    platform: 'bili', kind: 'dm', botId: 'bot1', selfId: '12345', chatId: '90001', senderId: '90001',
    messageId: 'bm-f8-peer-1', at: clock.now(), site: 'bili', text: dmText,
  })
  assert.equal(dm.accepted, true, `平台私信应被接收：${safeJson(dm)}`)

  const db1 = JSON.parse(readFileSync(join(dir, 'fish.json'), 'utf8'))
  const inboxText = JSON.stringify(db1.inbox)
  for (const sample of ['90001', 'bm-f8-peer-1', '12345']) {
    assert.equal(inboxText.includes(sample), false, 'inbox 不得落原文 ' + sample)
  }
  const proc = Object.values(db1.inbox.processed)[0]
  assert.ok(proc && typeof proc === 'object', '应有 processed 记录')
  assert.equal(proc.platform, 'bili')
  assert.equal(proc.chatHash, hash12('90001'))
  assert.equal(proc.messageHash, hash12('bm-f8-peer-1'))
  assert.equal(proc.chatId, undefined)
  assert.equal(proc.messageId, undefined)
  const cursor = Object.values(db1.inbox.cursors)[0]
  assert.ok(cursor && typeof cursor === 'object', '应有 cursors 记录')
  assert.equal(cursor.chatHash, hash12('90001'))
  assert.equal(cursor.lastMessageHash, hash12('bm-f8-peer-1'))
  assert.equal(cursor.accountHash, hash12('12345'))
  assert.equal(cursor.accountId, undefined)
  assert.equal(cursor.chatId, undefined)
  assert.equal(cursor.lastMessageId, undefined)
  const inEvents = events.filter((e) => e.event === 'inbound.message')
  assert.ok(inEvents.length >= 1, '应有 inbound.message 事件')
  const inJson = inEvents[inEvents.length - 1].json
  assert.equal(inJson.includes('90001'), false, '事件不得含 senderId 明文')
  assert.equal(inJson.includes('bm-f8-peer-1'), false, '事件不得含 messageId 明文')
  assert.equal(inJson.includes(hash12('90001')), true, '事件应保留 senderHash')
  assert.equal(inJson.includes(hash12('bm-f8-peer-1')), true, '事件应保留 messageHash')
  for (const sample of [CK, PHONE]) assert.equal(inJson.includes(sample), false, '事件不得含正文原文 ' + sample)

  // 2) 降级（抖音私信来源，无 requestId）：auto/origin/record 都不得落对方 chatId 明文
  const DY_PEER = 'dy-peer-f8-dm'
  const fbInput = {
    intent: {
      action: 'comment',
      target: { site: 'bili', kind: 'video', bvid: 'BV1bb411c7mE', url: 'https://www.bilibili.com/video/BV1bb411c7mE' },
      payload: { text: `想回的话 Cookie: ${CK} 手机 ${PHONE}` },
      origin: { platform: 'douyin', kind: 'dm', botId: 'bot1', selfId: 'dy-self-8', chatId: DY_PEER, senderId: DY_PEER, messageId: 'dy-fb-msg-1' },
    },
    outcome: { status: 'blocked', action: 'comment', reason: { code: 'PLATFORM_VERIFY', message: `拦截 Cookie: ${CK} 手机 ${PHONE}` } },
  }
  const fb = await runtime.fallback.handleFailure(fbInput)
  assert.equal(fb.degraded, true, `应进入降级：${safeJson(fb)}`)
  const db2 = JSON.parse(readFileSync(join(dir, 'fish.json'), 'utf8'))
  const items = Object.values(db2.fallbacks.items || {})
  assert.ok(items.length >= 1, 'fallback 应落盘记录')
  const fbText = JSON.stringify(db2.fallbacks)
  for (const sample of [DY_PEER, CK, PHONE]) assert.equal(fbText.includes(sample), false, 'fallback 落盘不得含原文 ' + sample)
  const item = items.find((v) => safeJson(v).includes(hash12(DY_PEER)))
  assert.ok(item, 'fallback 记录应保留来源会话的 hash12')
  assert.equal(item.origin.chatId, hash12(DY_PEER))
  // 再度同源失败（同键）幂等不再新增
  const before = items.length
  const fb2 = await runtime.fallback.handleFailure(fbInput)
  assert.equal(fb2.degraded, true)
  const db3 = JSON.parse(readFileSync(join(dir, 'fish.json'), 'utf8'))
  assert.equal(Object.values(db3.fallbacks.items || {}).length, before, '同源同因再次失败应幂等')
  // 宿主实际发出的主人通知不得带原文
  const sentText = safeJson(host.sent)
  for (const sample of [DY_PEER, CK, PHONE]) assert.equal(sentText.includes(sample), false, 'host.sent 不得含原文 ' + sample)
})
