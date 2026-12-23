/**
 * 生命周期（M8）与网上冲浪迁移自动定位（H5）离线测试：
 * runtime.dispose()/stop() 清 60s 定时器与注册、可幂等重复、stop 后可重新 start 不叠加；
 * 启动后自动只读 dryRun 把结果放进 runtime.migrate.status()，两种旧布局都能从 SDK 公开路径找到，
 * 找不到时提示配置 surfDir，配置优先。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createApp } from '../lib/app.mjs'
import { DEFAULTS, makeAppHost } from './helpers/app-fixtures.mjs'
import { fakeClock } from './helpers/fakes.mjs'
import { ownerWhere, callTool } from './fixtures/tools/harness.mjs'

function tempDir(tag) {
  return mkdtempSync(join(tmpdir(), `fish-${tag}-`))
}

function baseConfig(overrides = {}) {
  return {
    ...DEFAULTS,
    platform: 'qq',
    instance: 'bot1',
    self: '555000',
    owner: '10001',
    groups: ['g1'],
    bili: '12345',
    biliOwner: '90001',
    douyin: true,
    quietStart: '00:00',
    quietEnd: '00:00',
    ...overrides,
  }
}

async function waitFor(predicate, label, timeoutMs = 2000) {
  const until = Date.now() + timeoutMs
  while (Date.now() < until) {
    if (await predicate()) return
    await new Promise((resolve) => setTimeout(resolve, 5))
  }
  assert.fail(`超时等待：${label}`)
}

function hostWithRoutes(config) {
  const host = makeAppHost(config)
  const routes = []
  host.server = {
    get(path, handler) {
      routes.push({ method: 'GET', path })
      return () => { const i = routes.findIndex((r) => r.method === 'GET' && r.path === path); if (i >= 0) routes.splice(i, 1) }
    },
    post(path, handler) {
      routes.push({ method: 'POST', path })
      return () => { const i = routes.findIndex((r) => r.method === 'POST' && r.path === path); if (i >= 0) routes.splice(i, 1) }
    },
  }
  return { host, routes }
}

test('生命周期：start 接线（工具 + 60s 定时器 + 面板路由），dispose 全部撤掉，重复 dispose 安全，restart 不叠加', async () => {
  const config = baseConfig()
  const { host, routes } = hostWithRoutes(config)
  const clock = fakeClock()
  const runtime = createApp({ ctx: host.ctx, config, now: clock.now })

  assert.equal(runtime.started, false)
  runtime.start()
  assert.equal(runtime.started, true)
  runtime.start() // 已启动时重复 start 直接返回，不重复注册
  await waitFor(() => runtime.toolRegistration && host.intervals.length >= 3 && routes.length > 0, '启动接线完成')

  const factoriesAfterStart = host.factories.length
  assert.equal(factoriesAfterStart, 1, 'tools.register 只调一次 ctx.tool 工厂')
  assert.equal(host.intervals.length, 3, 'tools 的 60s tick + inbound 的 60s 轮询 + 3s 抖音盯未读')
  assert.deepEqual(host.intervals.map((row) => row.ms), [60000, 60000, 3000])
  assert.equal(runtime.toolRegistration && typeof runtime.toolRegistration.dispose, 'function')
  assert.ok(routes.length > 0, '面板路由已注册到 ctx.server')
  assert.equal(typeof runtime.dispose, 'function')

  // dispose 等价 stop：全部定时器取消、路由撤掉、工具注册句柄清空
  await runtime.dispose()
  assert.equal(runtime.started, false)
  assert.equal(runtime.toolRegistration, null)
  assert.equal(host.toolUnregisters, 1, 'ctx.tool 返回的反注册句柄必须被调用一次')
  // 旧定义闭包仍可被拿到，但调它们必须被停用挡下（不写盘）
  const beforeDispose = JSON.stringify(runtime.store.snapshot())
  const staleTool = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: 'DISPOSED-WRITE-MARKER' })
  assert.equal(staleTool.ok, false)
  assert.equal(staleTool.message, '模块已停用')
  assert.equal(JSON.stringify(runtime.store.snapshot()), beforeDispose)
  // stop 时 store.close() 已生效：新事务被拒（CONFLICT）
  const closedErr = await runtime.store.transact((db) => { db.diary.push({ id: 'after-close' }) }).then(() => null, (e) => e)
  assert.ok(closedErr && closedErr.code === 'CONFLICT', String(closedErr && closedErr.code))
  assert.ok(host.intervals.every((row) => row.cancelled === true), '三枚定时器都必须被取消')
  assert.equal(routes.length, 0, '面板路由必须注销')
  await runtime.dispose() // 幂等：再 dispose 不抛、不产生新注册
  const snapshot = { intervals: host.intervals.length, factories: host.factories.length, routes: routes.length, offs: host.offs.length }
  await new Promise((resolve) => setTimeout(resolve, 30))
  assert.deepEqual({ intervals: host.intervals.length, factories: host.factories.length, routes: routes.length, offs: host.offs.length }, snapshot,
    'dispose 之后后台微任务不能再注册任何东西')

  // 再 start：重新注册一轮，不叠加旧句柄
  runtime.start()
  runtime.start()
  await waitFor(() => runtime.toolRegistration && host.intervals.filter((row) => !row.cancelled).length >= 3 && routes.length > 0, '重启接线完成')
  assert.equal(host.factories.length, factoriesAfterStart + 1, '重新 start 只多注册一次工具面')
  const active = host.intervals.filter((row) => !row.cancelled)
  assert.equal(active.length, 3, '重新 start 后活跃定时器正好三枚（旧的已取消，不叠加）')
  assert.equal(host.intervals.length, 6, '共产生 6 枚定时器：两轮各三枚')
  // 重新 start 后 store 已重新开放、工具可用
  await runtime.store.transact((db) => { db.diary.push({ id: 'reopen-ok' }) })
  assert.equal(runtime.store.snapshot().diary.some((x) => x.id === 'reopen-ok'), true)
  const freshTool = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(freshTool.ok, true)

  await runtime.stop()
  assert.ok(host.intervals.every((row) => row.cancelled === true), '第二次 stop 同样清空全部定时器')
  assert.equal(host.toolUnregisters, 2)
  assert.equal(routes.length, 0)
  assert.equal(runtime.started, false)
})

function surfDataInto(dir) {
  mkdirSync(join(dir, 'profiles', '抖音'), { recursive: true })
  writeFileSync(join(dir, 'profiles', '抖音', 'Preferences'), '{"fake":true}')
  const key = 'a'.repeat(64)
  writeFileSync(join(dir, `account-${key}.json`), JSON.stringify({
    account: { platform: 'bilibili', selfId: 'fake-self' },
    history: [],
    deliveries: [],
    pending: [],
    cookie: 'FAKE-COOKIE-MUST-NOT-LEAK'
  }))
}

function appWithRoot(root, configOverrides = {}) {
  const config = baseConfig(configOverrides)
  const host = makeAppHost(config)
  const home = join(root, 'data', 'homes', 'shangxueink', 'fish-diary')
  mkdirSync(home, { recursive: true })
  // SDK 公开路径：ctx.baseDir = 插件 home；ctx.dataDir() = home/data（真实宿主里是指向 data/plugins/<pkg> 的链接）。
  host.baseDir = home
  host.dataDir = () => join(home, 'data')
  const runtime = createApp({ ctx: host.ctx, config, now: fakeClock().now })
  return { runtime, host, config }
}

test('H5：启动后自动只读 dryRun，从 ctx.baseDir 推出 AuraBot 数据根并找到 data/modules/shangxueink/bilibili-browse', async () => {
  const root = tempDir('aura-roots')
  const surfDir = join(root, 'data', 'modules', 'shangxueink', 'bilibili-browse')
  surfDataInto(surfDir)
  const { runtime, host } = appWithRoot(root)
  try {
    assert.equal(runtime.migrate.status().checked, false, 'createApp 构造期不做 dryRun')
    assert.equal(typeof runtime.migrate.dryRun, 'function')
    assert.equal(typeof runtime.migrate.apply, 'function')
    assert.equal(typeof runtime.migrate.rollback, 'function')
    assert.equal(typeof runtime.migrate.status, 'function')
    assert.equal(runtime.services.migrate, runtime.migrate)

    runtime.start()
    await waitFor(() => runtime.migrate.status().checked === true, '启动自动 dryRun')
    const st = runtime.migrate.status()
    assert.equal(st.trigger, 'startup')
    assert.equal(st.found, true)
    assert.equal(st.surfDir, surfDir)
    assert.equal(st.surfDirSource, 'sdk')
    assert.equal(st.checkedAt > 0, true)
    assert.equal(st.running, false)
    assert.equal(st.report.exists, true)
    assert.equal(st.report.readOnly, true)
    assert.equal(st.report.accounts.length, 1)
    assert.equal(st.report.profiles.length, 1)
    assert.equal(JSON.stringify(st).includes('FAKE-COOKIE-MUST-NOT-LEAK'), false, '状态里不回显 cookie 内容')
    await runtime.dispose()
  } finally {
    await runtime.dispose().catch(() => {})
  }
})

test('H5：整理后的 data/plugins 布局也能找到；找不到时 status/report 提示配置 surfDir；显式 config.surfDir 优先', async () => {
  // 布局 B：data/plugins/@aurabot-plugin/bilibili-browse
  const rootB = tempDir('aura-roots')
  const surfB = join(rootB, 'data', 'plugins', '@aurabot-plugin', 'bilibili-browse')
  surfDataInto(surfB)
  mkdirSync(join(rootB, 'data', 'modules', 'shangxueink'), { recursive: true }) // data/modules 存在，但没有旧插件目录
  const appB = appWithRoot(rootB)
  try {
    appB.runtime.start()
    await waitFor(() => appB.runtime.migrate.status().checked === true, '布局 B 启动 dryRun')
    assert.equal(appB.runtime.migrate.status().found, true)
    assert.equal(appB.runtime.migrate.status().surfDir, surfB)
    assert.equal(appB.runtime.migrate.status().surfDirSource, 'sdk')
  } finally {
    await appB.runtime.dispose().catch(() => {})
  }

  // 找不到：既没有 modules 旧插件目录也没有 plugins 旧数据 → 提示配置 surfDir（不抛、不阻断启动）
  const rootNone = tempDir('aura-none')
  mkdirSync(join(rootNone, 'data', 'modules', 'someone-else'), { recursive: true })
  const appNone = appWithRoot(rootNone)
  try {
    appNone.runtime.start()
    await waitFor(() => appNone.runtime.migrate.status().checked === true, '找不到时也完成 dryRun')
    const st = appNone.runtime.migrate.status()
    assert.equal(st.found, false)
    assert.equal(st.report.exists, false)
    assert.equal(st.error, null, '只读清点失败/找不到都不应记成异常')
    assert.match(st.hint, /surfDir/)
    assert.equal(st.report.notes.some((line) => line.includes('surfDir')), true, '报告 notes 提示显式配置 surfDir')
    assert.equal(appNone.runtime.migrate.status().surfDirSource, 'none')
  } finally {
    await appNone.runtime.dispose().catch(() => {})
  }

  // 显式 config.surfDir 优先：即使自动路径找不到，也用配置指定的目录
  const rootC = tempDir('aura-config')
  const explicit = join(tempDir('custom-surf'), 'my-surf-data')
  surfDataInto(explicit)
  const appC = appWithRoot(rootC, { surfDir: explicit })
  try {
    appC.runtime.start()
    await waitFor(() => appC.runtime.migrate.status().checked === true, '配置 surfDir 时启动 dryRun')
    const st = appC.runtime.migrate.status()
    assert.equal(st.found, true)
    assert.equal(st.surfDirSource, 'config')
    assert.equal(st.surfDir, explicit)
    assert.equal(st.report.accounts.length, 1)
  } finally {
    await appC.runtime.dispose().catch(() => {})
  }
})

test('H5：手动 dryRun / apply 需要 confirm / rollback 走 migrate 状态，启动清点本身不写任何文件', async () => {
  const root = tempDir('aura-run')
  const surfDir = join(root, 'data', 'modules', 'shangxueink', 'bilibili-browse')
  surfDataInto(surfDir)
  const app = appWithRoot(root)
  const { runtime } = app
  try {
    runtime.start()
    await waitFor(() => runtime.migrate.status().checked === true, '启动自动 dryRun')
    // 自动清点只读：没有备份目录、没有 fish.json
    assert.equal(app.host.logs.some((row) => row[0] === 'warn' && String(row[1]).includes('启动清点')), false, '启动清点不应告警')

    const refused = await runtime.migrate.apply({})
    assert.equal(refused.applied, false)
    assert.equal(refused.reason, 'confirm-required')
    assert.equal(runtime.migrate.status().applied, false)

    const report2 = await runtime.migrate.dryRun({ trigger: 'manual' })
    assert.equal(report2.readOnly, true)
    assert.equal(runtime.migrate.status().trigger, 'manual')
    assert.equal(runtime.migrate.status().found, true)

    const rolled = await runtime.migrate.rollback('auto')
    assert.equal(rolled.restored, false, '尚未应用迁移，auto 回滚无事可做')
    await runtime.dispose()
  } finally {
    await runtime.dispose().catch(() => {})
  }
})

test('O1 启动收口：重启前停在半路的工单 → unknown + 只私聊主人一次，不重跑执行器、不重复通知', async () => {
  const root = tempDir('fish-o1')
  const owner = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
  const member = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }
  const hint = /上次重启前这单可能执行到一半/

  // 第一段进程：留下一张「已批准但没开始执行」和一张「正在执行」的工单，然后退出。
  const first = appWithRoot(root)
  let approvedId = ''
  let runningId = ''
  try {
    const jobs = first.runtime.jobs
    const approved = await jobs.create({
      actor: member,
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: member.userId },
      action: 'comment',
      target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
      payload: { text: '这个视频讲得真好呀' },
      idempotencyKey: 'o1-approved-1',
    })
    approvedId = approved.id
    await jobs.approve(owner, approvedId)
    const running = await jobs.openDirect({
      actor: owner,
      origin: { platform: 'qq', kind: 'private', chatId: '90001', senderId: '90001' },
      action: 'dmReply',
      target: { site: 'bili', kind: 'dm', url: 'https://message.bilibili.com/#/whisper/mid90001' },
      payload: { text: '谢谢你的关注～' },
      idempotencyKey: 'o1-running-1',
    })
    runningId = running.job.id
    assert.equal(first.runtime.jobs.get(approvedId).state, 'approved')
    assert.equal(first.runtime.jobs.get(runningId).state, 'running')
  } finally {
    await first.runtime.dispose().catch(() => {})
  }

  // 第二段进程：同一个 fish.json → 收口成 unknown，并各私聊主人一次。
  const second = appWithRoot(root)
  try {
    second.runtime.start()
    await waitFor(() => second.runtime.jobs.get(approvedId)?.state === 'unknown', '启动收口 approved 单')
    const a = second.runtime.jobs.get(approvedId)
    const b = second.runtime.jobs.get(runningId)
    assert.equal(a.state, 'unknown')
    assert.equal(a.reason.code, 'RESTART_UNCERTAIN')
    assert.equal(b.state, 'unknown')
    assert.equal(b.reason.code, 'RESTART_UNCERTAIN')
    // 收口不伪造执行尝试：执行器一次都没被调用过。
    assert.equal(a.lastAttempt, undefined)
    assert.equal(b.lastAttempt, undefined)
    // 对外视图永不带 exec 原文。
    assert.equal(a.exec, undefined)
    assert.equal(b.exec, undefined)

    await waitFor(() => second.host.sent.filter((m) => m.kind === 'private').length >= 2, '主人收到重启提醒')
    const privates = second.host.sent.filter((m) => m.kind === 'private')
    assert.equal(privates.length, 2, '两张半路工单各一条提醒')
    for (const msg of privates) {
      assert.match(JSON.stringify(msg.element), hint)
      assert.equal(String(msg.channelId), '10001', '只私聊主人，不发群')
    }
    assert.equal(second.host.sent.filter((m) => m.kind === 'group').length, 0, '原会话零发言')
  } finally {
    await second.runtime.dispose().catch(() => {})
  }

  // 第三段进程：上一轮已收口完，重启不再重复打扰。
  const third = appWithRoot(root)
  try {
    third.runtime.start()
    await waitFor(() => third.runtime.migrate.status().checked === true, '第三次启动接线完成')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(third.host.sent.filter((m) => m.kind === 'private').length, 0, '没有新的半路工单就不重复通知')
    assert.equal(third.runtime.jobs.get(approvedId).state, 'unknown')
  } finally {
    await third.runtime.dispose().catch(() => {})
  }
})

test('lead 收尾：重启收口成 failed 的单（执行前确定没发出），主人收到「没有发出去」而不是「不确定」', async () => {
  const root = tempDir('fish-o1-failed')
  const owner = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
  const member = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }
  const first = appWithRoot(root)
  let id = ''
  try {
    const jobs = first.runtime.jobs
    const job = await jobs.create({
      actor: member,
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: member.userId },
      action: 'comment',
      target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
      payload: { text: '这个视频讲得真好呀' },
      idempotencyKey: 'o1-failed-1',
    })
    id = job.id
    await jobs.approve(owner, id)
    await jobs.recordAttempt(id, { status: 'failed', reason: { code: 'INVALID_INPUT' } })
    assert.equal(jobs.get(id).state, 'approved')
  } finally {
    await first.runtime.dispose().catch(() => {})
  }

  const second = appWithRoot(root)
  try {
    second.runtime.start()
    await waitFor(() => second.runtime.jobs.get(id)?.state === 'failed', '启动收口 failed 单')
    await waitFor(() => second.host.sent.filter((m) => m.kind === 'private').length >= 1, '主人收到提醒')
    const privates = second.host.sent.filter((m) => m.kind === 'private')
    assert.equal(privates.length, 1)
    const text = JSON.stringify(privates[0].element)
    assert.match(text, /没有发出去/)
    assert.doesNotMatch(text, /不确定/)
    assert.equal(second.host.sent.filter((m) => m.kind === 'group').length, 0, '原会话零发言')
  } finally {
    await second.runtime.dispose().catch(() => {})
  }
})

function restartHostWithBot(root, bot) {
  const config = baseConfig()
  const host = makeAppHost(config, { bots: [bot] })
  const home = join(root, 'data', 'homes', 'shangxueink', 'fish-diary')
  mkdirSync(home, { recursive: true })
  host.baseDir = home
  host.dataDir = () => join(home, 'data')
  const runtime = createApp({ ctx: host.ctx, config, now: fakeClock().now })
  return { runtime, host }
}

test('B6 重启收口提醒可有限重试：前两次发不出去，第三次启动补发成功、之后不再重复', async () => {
  const root = tempDir('fish-b6-retry')
  const state = { fail: true }
  const sent = []
  const bot = {
    id: 'bot1',
    platform: 'qq',
    async sendMessage(channelId, element) {
      if (state.fail) {
        const error = new Error('transport down')
        error.sent = false
        error.code = 'NO_TRANSPORT'
        throw error
      }
      sent.push({ channelId, element })
      return { id: 'qq-msg-' + sent.length }
    },
  }
  const owner = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
  const member = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }
  const hint = /上次重启前这单可能执行到一半/

  const first = restartHostWithBot(root, bot)
  let jobId = ''
  try {
    const job = await first.runtime.jobs.create({
      actor: member,
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: member.userId },
      action: 'comment',
      target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
      payload: { text: '这个视频讲得真好呀' },
      idempotencyKey: 'b6-approved-1',
    })
    jobId = job.id
    await first.runtime.jobs.approve(owner, jobId)
  } finally {
    await first.runtime.dispose().catch(() => {})
  }
  const notices = (host) => host.logs.filter((row) => row[0] === 'warn' && String(row[1]).includes(jobId))

  const second = restartHostWithBot(root, bot)
  try {
    state.fail = true
    second.runtime.start()
    await waitFor(() => second.runtime.jobs.get(jobId)?.state === 'unknown', '第二次启动收口')
    await waitFor(() => notices(second.host).length === 1, '首启失败告警')
    assert.match(String(notices(second.host)[0][1]), /第 1 次未送达/)
    assert.equal(second.host.sent.length, 0)
  } finally {
    await second.runtime.dispose().catch(() => {})
  }

  const third = restartHostWithBot(root, bot)
  try {
    state.fail = true
    third.runtime.start()
    await waitFor(() => notices(third.host).length === 1, '第二次启动再次尝试后告警')
    assert.match(String(notices(third.host)[0][1]), /第 2 次未送达/)
    assert.equal(third.host.sent.length, 0)
  } finally {
    await third.runtime.dispose().catch(() => {})
  }

  const fourth = restartHostWithBot(root, bot)
  try {
    state.fail = false
    fourth.runtime.start()
    await waitFor(() => sent.length === 1, '第三次启动补发成功')
    assert.match(JSON.stringify(sent[0].element), hint)
    assert.equal(String(sent[0].channelId), '10001', '只私聊主人')
    await new Promise((resolve) => setTimeout(resolve, 30))
    assert.equal(notices(fourth.host).length, 0, '补发成功不再告警')
    const view = await fourth.runtime.notify.view()
    assert.deepEqual(view.log.filter((l) => l.event === 'notify.failed'), [], '未耗尽前不写通知失败日志')
  } finally {
    await fourth.runtime.dispose().catch(() => {})
  }

  const fifth = restartHostWithBot(root, bot)
  try {
    fifth.runtime.start()
    await waitFor(() => fifth.runtime.migrate.status().checked === true, '第五次启动接线完成')
    await new Promise((resolve) => setTimeout(resolve, 50))
    assert.equal(sent.length, 1, '已经送达的提醒不再重复发')
    assert.equal(notices(fifth.host).length, 0)
  } finally {
    await fifth.runtime.dispose().catch(() => {})
  }
})

test('B6 重启收口提醒连续 3 次没送达就停手：告警如实标累计次数，面板日志出现通知失败，不再自动重试', async () => {
  const root = tempDir('fish-b6-exhaust')
  const state = { fail: true }
  const bot = {
    id: 'bot1',
    platform: 'qq',
    async sendMessage() {
      const error = new Error('transport down')
      error.sent = false
      error.code = 'NO_TRANSPORT'
      throw error
    },
  }
  const owner = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
  const member = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }

  const first = restartHostWithBot(root, bot)
  let jobId = ''
  try {
    const job = await first.runtime.jobs.create({
      actor: member,
      origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: member.userId },
      action: 'comment',
      target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
      payload: { text: '这个视频讲得真好呀' },
      idempotencyKey: 'b6-exhaust-1',
    })
    jobId = job.id
    await first.runtime.jobs.approve(owner, jobId)
  } finally {
    await first.runtime.dispose().catch(() => {})
  }
  const notices = (host) => host.logs.filter((row) => row[0] === 'warn' && String(row[1]).includes(jobId))

  for (const round of [1, 2, 3]) {
    const app = restartHostWithBot(root, bot)
    try {
      app.runtime.start()
      if (round === 1) await waitFor(() => app.runtime.jobs.get(jobId)?.state === 'unknown', '收口')
      await waitFor(() => notices(app.host).length === 1, `第 ${round + 1} 次启动的失败告警`)
      const text = String(notices(app.host)[0][1])
      if (round < 3) assert.match(text, new RegExp(`第 ${round} 次未送达`))
      else assert.match(text, /累计 3 次未送达/)
      const view = await app.runtime.notify.view()
      const failed = view.log.filter((l) => l.event === 'notify.failed')
      if (round < 3) assert.equal(failed.length, 0, '未耗尽前不写通知失败日志')
      else {
        assert.equal(failed.length, 1)
        assert.match(failed[0].text, /通知失败/)
      }
    } finally {
      await app.runtime.dispose().catch(() => {})
    }
  }

  // N1 第四次启动：耗尽且已告警过 → 不再尝试发送，也不重复告警/写日志（告警只此一次）
  const fourth = restartHostWithBot(root, bot)
  try {
    fourth.runtime.start()
    await waitFor(() => fourth.runtime.migrate.status().checked === true, '第四次启动接线完成')
    await new Promise((r) => setTimeout(r, 80))
    assert.equal(notices(fourth.host).length, 0, '已耗尽的告警只报一次，重启不再重复告警')
    const view = await fourth.runtime.notify.view()
    assert.equal(view.log.filter((l) => l.event === 'notify.failed').length, 1)
    assert.equal(fourth.host.sent.length, 0, '耗尽后不再发任何通知')
    const rec = fourth.runtime.store.snapshot().notices.ownerSent['restart-' + jobId]
    assert.equal(rec.exhaustedNotified, true)
  } finally {
    await fourth.runtime.dispose().catch(() => {})
  }
})
