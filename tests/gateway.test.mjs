/**
 * W4 动作网关离线验收（A09；C06–C18 的统一写入口）。只用临时 fish.json + 假执行器，不联网、不发真实请求。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PlatformError } from '../lib/core/errors.mjs'
import { ACTIONS, ACTION_SWITCH, createGateway, shareTargetKey } from '../lib/gateway/index.mjs'
import { EXEC_PAYLOAD_FIELDS, EXEC_TARGET_FIELDS } from '../lib/jobs/index.mjs'
import { approveAndExecute } from '../lib/jobs/approve.mjs'
import { makeEnv, makeWriter, stubWriter, OWNER, MEMBER, MEMBER2, commentIntent, createInput, seedShareItem } from './fixtures/gateway/harness.mjs'

const SECRET_TEXT = '秘密评论内容XYZ不要进审计'

async function approvedJob(env, intent) {
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)
  return job
}

function deferred() {
  let resolve
  let reject
  const promise = new Promise((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

test('常量：11 个动作与开关映射（share→autoShare、dmReply→dmAutoReply、dmSendVideo→dmAutoSendVideo）', () => {
  assert.deepEqual([...ACTIONS], ['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku', 'share', 'dmReply', 'dmSendVideo'])
  for (const action of ACTIONS) assert.ok(typeof ACTION_SWITCH[action] === 'string' && ACTION_SWITCH[action], action)
  assert.equal(ACTION_SWITCH.share, 'autoShare')
  assert.equal(ACTION_SWITCH.dmReply, 'dmAutoReply')
  assert.equal(ACTION_SWITCH.dmSendVideo, 'dmAutoSendVideo')
  assert.equal(ACTION_SWITCH.comment, 'comment')
})

test('默认全关：write=false 或分项=false → blocked WRITE_DISABLED，executor 不调用，已批工单保持 approved', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } } })
  const env = await makeEnv({ writers: { bili } })
  const intent = commentIntent({ payload: { text: SECRET_TEXT }, idempotencyKey: 'sw-1' })
  const job = await approvedJob(env, intent)

  // 默认 config：write=false
  const r1 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r1.status, 'blocked')
  assert.equal(r1.reason.code, 'WRITE_DISABLED')
  assert.equal(r1.action, 'comment')
  assert.equal(bili.calls.length, 0)
  assert.equal(env.jobs.get(job.id).state, 'approved')

  // write=true 但 comment 分项仍关
  env.config.write = true
  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r2.status, 'blocked')
  assert.equal(r2.reason.code, 'WRITE_DISABLED')
  assert.equal(bili.calls.length, 0)

  assert.ok(env.audits.some((a) => a.event === 'gateway.blocked' && a.code === 'WRITE_DISABLED' && a.action === 'comment'))
  assert.ok(env.events.some((e) => e.name === 'gateway.denied' && e.payload.code === 'WRITE_DISABLED'))
  // 审计不出现评论原文
  assert.equal(JSON.stringify(env.audits).includes(SECRET_TEXT), false)

  // 分项开、总闸关也是 block
  env.config.write = false
  env.config.comment = true
  const r3 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r3.status, 'blocked')
  assert.equal(r3.reason.code, 'WRITE_DISABLED')
})

test('未审批不执行：无 approvalId / approvalId 指向 pending 单 → pending NEED_APPROVAL，executor 不调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'na-1' })

  const r1 = await env.gateway.execute(intent)
  assert.equal(r1.status, 'pending')
  assert.equal(r1.reason.code, 'NEED_APPROVAL')
  assert.equal(bili.calls.length, 0)

  const job = await env.jobs.create(createInput(intent))
  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r2.status, 'pending')
  assert.equal(r2.reason.code, 'NEED_APPROVAL')
  assert.equal(r2.jobId, job.id)
  assert.equal(bili.calls.length, 0)
  assert.equal(env.jobs.get(job.id).state, 'pending')

  // 指向不存在的单也是 pending，不执行
  const r3 = await env.gateway.execute({ ...intent, approvalId: 'job_nope' })
  assert.equal(r3.status, 'pending')
  assert.equal(bili.calls.length, 0)
  assert.equal(env.jobs.findByIdempotency('na-1').state, 'pending')
})

test('群友申请 → 主人批准 → 网关执行成功：done 带回执，job done，job.running/job.done 事件与脱敏审计', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-9001', at: 1700000000000, url: 'https://www.bilibili.com/opu/123' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ payload: { text: SECRET_TEXT }, idempotencyKey: 'ok-1' })
  // 群友不能自批
  const job = await env.jobs.create(createInput(intent))
  await assert.rejects(() => env.jobs.approve(MEMBER, job.id), (e) => e.code === 'FORBIDDEN')
  assert.equal(env.jobs.listPending(OWNER).length, 1)
  await env.jobs.approve(OWNER, job.id)

  const r = await env.gateway.execute({ ...intent, approvalId: job.id, requestId: 'req-abc' })
  assert.equal(r.status, 'done')
  assert.ok(r.receipt && r.receipt.id === 'rpid-9001')
  assert.equal(r.receipt.at, 1700000000000)
  assert.equal(r.receipt.url, 'https://www.bilibili.com/opu/123')
  assert.equal(r.jobId, job.id)
  assert.equal(r.requestId, 'req-abc')
  assert.equal(r.action, 'comment')

  const saved = env.jobs.get(job.id)
  assert.equal(saved.state, 'done')
  assert.equal(saved.receipt.id, 'rpid-9001')
  assert.equal(saved.requestId, 'req-abc')
  assert.equal(saved.actor.userId, MEMBER.userId)

  assert.equal(bili.calls.length, 1)
  const got = bili.calls[0].intent
  assert.equal(got.action, 'comment')
  assert.equal(got.jobId, job.id)
  assert.equal(got.IdempotencyKey ?? got.idempotencyKey, 'ok-1')
  assert.equal(got.payload.text, SECRET_TEXT)
  assert.equal(got.target.bvid, 'BV1xx4114111')
  assert.equal(got.approvalId, job.id)
  assert.equal(got.requestId, 'req-abc')

  assert.ok(env.events.some((e) => e.name === 'job.running' && e.payload.job.id === job.id))
  assert.ok(env.events.some((e) => e.name === 'job.done' && e.payload.job.id === job.id && e.payload.job.receipt.id === 'rpid-9001'))
  assert.ok(env.audits.some((a) => a.event === 'gateway.done' && a.receiptId === 'rpid-9001' && a.action === 'comment'))
  assert.ok(env.audits.some((a) => a.event === 'job.done' && a.receiptId === 'rpid-9001'))
  assert.equal(JSON.stringify(env.audits).includes(SECRET_TEXT), false)
})

test('幂等：同 idempotencyKey 重复/并发只调一次 executor，第二次返回原回执；同 approvalId 换 key 也不再执行', async () => {
  const gate = deferred()
  const bili = makeWriter({ comment: (i) => gate.promise })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'idem-1' })
  const job = await teamApproved(env, intent)

  // 并发两次（同 key）：executor 只调一次
  const p1 = env.gateway.execute({ ...intent, approvalId: job.id })
  const p2 = env.gateway.execute({ ...intent, approvalId: job.id })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(bili.calls.length, 1)
  gate.resolve({ ok: true, receipt: { id: 'rpid-1', at: env.clock.now() } })
  const [r1, r2] = await Promise.all([p1, p2])
  assert.equal(r1.status, 'done')
  assert.equal(r2.status, 'done')
  assert.equal(r1.receipt.id, 'rpid-1')
  assert.equal(r2.receipt.id, 'rpid-1')
  assert.equal(bili.calls.length, 1)

  // 连续第三次：同 key 不再调用
  const r3 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r3.status, 'done')
  assert.equal(r3.receipt.id, 'rpid-1')
  assert.equal(bili.calls.length, 1)

  // 同 approvalId、不同 idempotencyKey：单已是 done，不重复执行，返回原回执
  const r4 = await env.gateway.execute({ ...intent, approvalId: job.id, idempotencyKey: 'idem-2' })
  assert.equal(r4.status, 'done')
  assert.equal(r4.receipt.id, 'rpid-1')
  assert.equal(bili.calls.length, 1)

  // 同 key 不带 approvalId 也命中幂等
  const r5 = await env.gateway.execute({ ...intent })
  assert.equal(r5.status, 'done')
  assert.equal(r5.receipt.id, 'rpid-1')
  assert.equal(bili.calls.length, 1)
})

async function teamApproved(env, intent) {
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)
  return job
}

test('并发不同 key 抢同一审批单：executor 只调一次，后到者 pending IN_PROGRESS 或 done（不重复执行）', async () => {
  const gate = deferred()
  const bili = makeWriter({ comment: () => gate.promise })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'race-a' })
  const job = await teamApproved(env, intent)

  const p1 = env.gateway.execute({ ...intent, approvalId: job.id })
  await new Promise((r) => setTimeout(r, 15))
  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id, idempotencyKey: 'race-b' })
  assert.equal(bili.calls.length, 1)
  assert.ok(r2.status === 'pending' || r2.status === 'done', r2.status)
  gate.resolve({ ok: true, receipt: { id: 'rpid-race' } })
  const r1 = await p1
  assert.equal(r1.status, 'done')
  assert.equal(bili.calls.length, 1)
  // 后到者没消耗审批单，也没再调执行器
  assert.equal(env.jobs.get(job.id).state, 'done')
})

test('平台称成功但缺回执/回执异常 → unknown 终态；同 key 再调只返回 unknown，不重试', async () => {
  const bodies = {
    '无回执': { ok: true },
    '空回执': { ok: true, receipt: {} },
    '空号': { ok: true, receipt: { id: '   ' } },
    '占位号': { ok: true, receipt: { id: 'simulated-1' } },
    '数字零': { ok: true, receipt: { id: 0 } },
    '非对象': 'ok:true',
    '怪形状': { confirmed: true },
    '裸 false': { ok: false },
  }
  for (const [label, body] of Object.entries(bodies)) {
    const bili = makeWriter({ comment: body })
    const env = await makeEnv({ writers: { bili } })
    env.openAll()
    const intent = commentIntent({ idempotencyKey: `unk-${label}`, payload: { text: `评论 ${label}` } })
    const job = await teamApproved(env, intent)
    const r = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r.status, 'unknown', label)
    assert.equal(r.reason.code, 'UNKNOWN_SENT', label)
    assert.match(r.reason.message, /结果不明.*核对.*勿重试/, label)
    assert.equal(env.jobs.get(job.id).state, 'unknown', label)
    assert.equal(bili.calls.length, 1, label)

    const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r2.status, 'unknown', label)
    assert.equal(bili.calls.length, 1, label)
    // unknown 不能再批准/拒绝
    await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT', label)
    assert.ok(env.audits.some((a) => a.event === 'gateway.unknown' && a.code === 'UNKNOWN_SENT'), label)
  }
})

test('执行器抛错/PlatformError：不能证明未发出 → unknown；同 key 不重试', async () => {
  const cases = [
    () => { throw new Error('内部异常见') },
    () => { throw new PlatformError('timeout', '网络超时了', { sent: true }) },
    () => { throw new PlatformError('unknown', '不知道发没发出去') },
    () => { throw new PlatformError('unavailable', '平台不可用') },
  ]
  for (const [idx, handler] of cases.entries()) {
    const bili = makeWriter({ comment: handler })
    const env = await makeEnv({ writers: { bili } })
    env.openAll()
    const intent = commentIntent({ idempotencyKey: `threw-${idx}` })
    const job = await teamApproved(env, intent)
    const r = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r.status, 'unknown', `case ${idx}`)
    assert.equal(r.reason.code, 'UNKNOWN_SENT', `case ${idx}`)
    assert.equal(env.jobs.get(job.id).state, 'unknown', `case ${idx}`)
    const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r2.status, 'unknown', `case ${idx}`)
    assert.equal(bili.calls.length, 1, `case ${idx}`)
  }
})

test('明确未发出 → failed：PlatformError sent:false 或返回 {ok:false, definitelyNotSent:true}；换新单可重新申请', async () => {
  let mode = 'threwPlatform'
  const bili = makeWriter({
    comment: () => {
      if (mode === 'threwPlatform') throw new PlatformError('rate_limit', '平台在限流，这条没发出去', { sent: false })
      if (mode === 'threwFlag') {
        const error = new Error('还没发出去')
        error.definitelyNotSent = true
        error.code = 'RATE_LIMIT'
        throw error
      }
      if (mode === 'returned') return { ok: false, definitelyNotSent: true, code: 'RATE_LIMIT', message: '平台说这条没发出去。' }
      return { ok: true, receipt: { id: 'rpid-retry-ok' } }
    },
  })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  for (const [idx, m] of ['threwPlatform', 'threwFlag', 'returned'].entries()) {
    mode = m
    const intent = commentIntent({ idempotencyKey: `fail-${m}` })
    const job = await teamApproved(env, intent)
    const before = bili.calls.length
    const r = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r.status, 'failed', m)
    assert.equal(r.reason.code, 'RATE_LIMIT', m)
    assert.equal(env.jobs.get(job.id).state, 'failed', m)
    assert.equal(env.jobs.get(job.id).reason.code, 'RATE_LIMIT', m)
    assert.equal(bili.calls.length, before + 1, m)
    // 同 key 再调仍 failed，不调执行器
    const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r2.status, 'failed', m)
    assert.equal(bili.calls.length, before + 1, m)
    // 失败的终态不能再次批准
    await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT', m)
    assert.ok(env.audits.some((a) => a.event === 'gateway.failed' && a.code === 'RATE_LIMIT'), m)
  }
  // 主人重新批一张新单（新 key）→ 可正常执行成功
  mode = 'ok'
  const retry = commentIntent({ idempotencyKey: 'fail-retry' })
  const job2 = await teamApproved(env, retry)
  const r = await env.gateway.execute({ ...retry, approvalId: job2.id })
  assert.equal(r.status, 'done')
  assert.equal(r.receipt.id, 'rpid-retry-ok')
})

test('执行器超时不 resolve → unknown；迟到的成功不再改状态', async () => {
  const late = deferred()
  const bili = makeWriter({ comment: () => late.promise })
  const env = await makeEnv({ writers: { bili }, timeoutMs: 40 })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'timeout-1' })
  const job = await teamApproved(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'unknown')
  assert.equal(r.reason.code, 'UNKNOWN_SENT')
  assert.equal(env.jobs.get(job.id).state, 'unknown')
  assert.equal(bili.calls.length, 1)
  late.resolve({ ok: true, receipt: { id: 'rpid-late' } })
  await new Promise((r) => setTimeout(r, 20))
  assert.equal(env.jobs.get(job.id).state, 'unknown')
  assert.equal(env.jobs.get(job.id).receipt, undefined)
  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r2.status, 'unknown')
  assert.equal(bili.calls.length, 1)
})

test('N21 审批并发：执行中再批 CONFLICT、并发两批准只执行 1 次、重批不延窗', async () => {
  const late = deferred()
  const bili = makeWriter({ comment: () => late.promise })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'n21-running' })
  const job = await env.jobs.create(createInput(intent))
  const rt = { jobs: env.jobs, gateway: env.gateway }
  const first = approveAndExecute(rt, OWNER, job.id)
  for (let i = 0; i < 200 && bili.calls.length === 0; i += 1) await new Promise((r) => setTimeout(r, 5))
  assert.equal(bili.calls.length, 1, '第一张批准已进入执行器')
  assert.equal((await env.jobs.get(job.id)).state, 'running')
  // 执行中再批：直接 CONFLICT，不会第二次调执行器
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT')
  await assert.rejects(() => approveAndExecute(rt, OWNER, job.id), (e) => e.code === 'CONFLICT')
  late.resolve({ ok: true, receipt: { id: 'n21-ok' } })
  const r1 = await first
  assert.equal(r1.status, 'done')
  assert.equal(bili.calls.length, 1, '并发两批准只执行一次')
  assert.equal((await env.jobs.get(job.id)).state, 'done')

  // 重批不延窗：blocked 后重走批准，expiresAt 不变；过窗后批 → EXPIRED
  const bili2 = makeWriter({ comment: { ok: true, receipt: { id: 'n21-late' } } })
  const env2 = await makeEnv({ writers: { bili: bili2 } })
  env2.openAll()
  env2.config.comment = false // 第一次批准被开关挡住 → approved + lastAttempt(blocked)
  const job2 = await env2.jobs.create(createInput(commentIntent({ idempotencyKey: 'n21-exp', ttlSeconds: 60 })))
  const expiresAt = job2.expiresAt
  const rt2 = { jobs: env2.jobs, gateway: env2.gateway }
  const blocked1 = await approveAndExecute(rt2, OWNER, job2.id)
  assert.equal(blocked1.status, 'blocked')
  assert.equal(blocked1.executed, false)
  assert.equal((await env2.jobs.get(job2.id)).state, 'approved')
  env2.clock.advance(30000)
  const blocked2 = await approveAndExecute(rt2, OWNER, job2.id)
  assert.equal(blocked2.status, 'blocked')
  assert.equal((await env2.jobs.get(job2.id)).expiresAt, expiresAt, '重批不延长有效期')
  env2.clock.advance(31000)
  await assert.rejects(() => approveAndExecute(rt2, OWNER, job2.id), (e) => e.code === 'EXPIRED')
})

test('崩溃残留：approved 工单被人工落成 running（模拟进程中断）→ 再 execute 标 unknown 且不调执行器', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'crash-1' })
  const job = await teamApproved(env, intent)
  await env.jobs.transition(job.id, 'running', {})
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'unknown')
  assert.equal(r.reason.code, 'UNKNOWN_SENT')
  assert.equal(env.jobs.get(job.id).state, 'unknown')
  assert.equal(bili.calls.length, 0)
  assert.ok(env.audits.some((a) => a.event === 'gateway.unknown'))
})

test('审批单复核：目标/内容/动作/申请人不一致 → blocked 且不调用执行器；过期 → EXPIRED', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()

  const tIntent = commentIntent({ idempotencyKey: 'mm-target' })
  const tJob = await teamApproved(env, tIntent)
  const rTarget = await env.gateway.execute({ ...tIntent, approvalId: tJob.id, target: { site: 'bili', kind: 'video', bvid: 'BVother0001' } })
  assert.equal(rTarget.status, 'blocked')
  assert.equal(rTarget.reason.code, 'TARGET_MISMATCH')

  const pIntent = commentIntent({ idempotencyKey: 'mm-payload' })
  const pJob = await teamApproved(env, pIntent)
  const rPayload = await env.gateway.execute({ ...pIntent, approvalId: pJob.id, payload: { text: '主人没批准过的另一句话' } })
  assert.equal(rPayload.status, 'blocked')
  assert.equal(rPayload.reason.code, 'PAYLOAD_MISMATCH')

  const aIntent = commentIntent({ idempotencyKey: 'mm-action' })
  const aJob = await teamApproved(env, aIntent)
  const rAction = await env.gateway.execute({ ...aIntent, approvalId: aJob.id, action: 'like' })
  assert.equal(rAction.status, 'blocked')
  assert.ok(rAction.reason.code === 'TARGET_MISMATCH' || rAction.reason.code === 'APPROVAL_MISMATCH')

  const uIntent = commentIntent({ idempotencyKey: 'mm-actor' })
  const uJob = await teamApproved(env, uIntent)
  const rActor = await env.gateway.execute({ ...uIntent, approvalId: uJob.id, actor: MEMBER2 })
  assert.equal(rActor.status, 'blocked')
  assert.equal(rActor.reason.code, 'ACTOR_MISMATCH')

  assert.equal(bili.calls.length, 0)
  for (const j of [tJob, pJob, aJob, uJob]) assert.equal(env.jobs.get(j.id).state, 'approved')

  // 过期审批单
  const eIntent = commentIntent({ idempotencyKey: 'mm-expired' })
  const eJob = await teamApproved(env, eIntent)
  env.clock.advance(601 * 1000)
  const rExp = await env.gateway.execute({ ...eIntent, approvalId: eJob.id })
  assert.equal(rExp.status, 'rejected')
  assert.equal(rExp.reason.code, 'EXPIRED')
  assert.equal(env.jobs.get(eJob.id).state, 'expired')
  assert.equal(bili.calls.length, 0)
})

test('二次读目标（probe）：不支持/目标失效 → blocked，executor 不调用，工单保持 approved；gateway.probe 同口径', async () => {
  let probed = null
  const bili = makeWriter({
    comment: { ok: true, receipt: { id: 'rpid-1' } },
    probe: (action, target) => {
      probed = { action, target }
      return { supported: false, reason: '这个视频已经被删掉了。' }
    },
  })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'probe-1' })
  const job = await teamApproved(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'blocked')
  assert.equal(r.reason.code, 'PLATFORM_UNSUPPORTED')
  assert.match(r.reason.message, /已经被删掉/)
  assert.equal(bili.calls.length, 0)
  assert.ok(probed && probed.action === 'comment' && probed.target.bvid === 'BV1xx4114111')
  assert.equal(env.jobs.get(job.id).state, 'approved') // 没消耗审批单

  const p = await env.gateway.probe('comment', intent.target)
  assert.equal(p.supported, false)
  assert.match(p.reason, /已经被删掉/)

  // 未带 probe 的执行器：视为支持
  const li = makeWriter({ like: { ok: true, receipt: { id: 'rpid-like' } }, probe: () => true })
  const env2 = await makeEnv({ writers: { bili: li } })
  env2.openAll()
  assert.equal((await env2.gateway.probe('like', { site: 'bili', kind: 'video', bvid: 'BV1' })).supported, true)
})

test('未接执行器 / 抖音投币弹幕不支持：not_configured 与 pro咨 false；stub writers 不炸', async () => {
  const bili = makeWriter({ like: { ok: true, receipt: { id: 'rpid-like' } } })
  const env = await makeEnv({ writers: { bili, douyin: stubWriter() } })
  env.openAll()
  const cIntent = commentIntent({ idempotencyKey: 'nc-1' })
  const job = await teamApproved(env, cIntent)
  const r = await env.gateway.execute({ ...cIntent, approvalId: job.id })
  assert.equal(r.status, 'not_configured')
  assert.equal(r.reason.code, 'NOT_CONFIGURED')
  assert.equal(bili.calls.length, 0)

  const pc = await env.gateway.probe('comment', cIntent.target)
  assert.equal(pc.supported, false)
  // 抖音的投币/弹幕：probe 必须 false（适配器没这个动作）
  for (const action of ['coin', 'danmaku']) {
    const p = await env.gateway.probe(action, { site: 'douyin', kind: 'video', videoId: '7001' })
    assert.equal(p.supported, false, `douyin ${action}`)
  }
  // 抖音 stub writer：probe 不会抛错，只返回 false
  const pd = await env.gateway.probe('like', { site: 'douyin', kind: 'video', videoId: '7001' })
  assert.equal(pd.supported, false)
  const dIntent = commentIntent({ idempotencyKey: 'nc-douyin', action: 'like', target: { site: 'douyin', kind: 'video', videoId: '7001' } })
  const dJob = await teamApproved(env, dIntent)
  const rd = await env.gateway.execute({ ...dIntent, approvalId: dJob.id })
  assert.equal(rd.status, 'not_configured')
  assert.equal(rd.reason.code, 'NOT_CONFIGURED')
  // 未知动作 probe
  assert.equal((await env.gateway.probe('fly', cIntent.target)).supported, false)
})

test('N2 投币枚数创建时冻结：缺省按当时 config.coins；批准后改配置不影响实投；count 别名归一并冻结；坏值创建即拒', async () => {
  const bili = makeWriter({ coin: { ok: true, receipt: { id: 'rpid-coin-1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const base = commentIntent({ action: 'coin', target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', upId: '1001' }, payload: undefined })

  // 缺省：创建时 config.coins=1 → 冻结 coins=1；批准后 config 改 2 也不影响实投。
  env.config.coins = 1
  const intent1 = { ...base, idempotencyKey: 'coin-freeze-1' }
  const job1 = await teamApproved(env, intent1)
  const view1 = await env.jobs.getForExecution(job1.id)
  assert.equal(view1.payload.coins, 1, '缺省按创建时 config.coins 冻结')
  env.config.coins = 2
  const r1 = await env.gateway.execute({ ...intent1, approvalId: job1.id, payload: view1.payload })
  assert.equal(r1.status, 'done', JSON.stringify(r1.reason || r1))
  assert.equal(bili.calls.length, 1)
  assert.equal(bili.calls[0].intent.payload.coins, 1)

  // 显式 coins:2 → 冻结 2；批准后 config 改 3 不影响实投 2。
  env.config.coins = 1
  const pIntent = { ...base, idempotencyKey: 'coin-freeze-2', payload: { coins: 2 } }
  const pJob = await teamApproved(env, pIntent)
  assert.equal((await env.jobs.getForExecution(pJob.id)).payload.coins, 2)
  env.config.coins = 3
  const r2 = await env.gateway.execute({ ...pIntent, approvalId: pJob.id })
  assert.equal(r2.status, 'done')
  assert.equal(bili.calls[1].intent.payload.coins, 2)

  // 仅 count:2 → 创建冻结 {count:2, coins:2}；按冻结内容执行实投 2；调用方还拿旧的 {count:2} 来则整份比对不过。
  env.config.coins = 1
  const cIntent = { ...base, idempotencyKey: 'coin-freeze-3', payload: { count: 2 } }
  const cJob = await teamApproved(env, cIntent)
  const cView = await env.jobs.getForExecution(cJob.id)
  assert.equal(cView.payload.coins, 2)
  assert.equal(cView.payload.count, 2)
  const r3bad = await env.gateway.execute({ ...cIntent, approvalId: cJob.id })
  assert.equal(r3bad.status, 'blocked')
  assert.equal(r3bad.reason.code, 'PAYLOAD_MISMATCH')
  const r3 = await env.gateway.execute({ ...cIntent, approvalId: cJob.id, payload: cView.payload })
  assert.equal(r3.status, 'done')
  assert.equal(bili.calls[2].intent.payload.coins, 2)

  // fix10：config.coins=0 时创建缺省即拒（坏单不落库、不审批、不执行）。
  env.config.coins = 0
  const zIntent = { ...base, idempotencyKey: 'coin-freeze-4' }
  await assert.rejects(env.jobs.create(createInput(zIntent)), (error) => error.code === 'INVALID_INPUT')
  assert.equal(bili.calls.length, 3)

  // 显式 coins:3 同样创建即拒。
  const bIntent = { ...base, idempotencyKey: 'coin-freeze-5', payload: { coins: 3 } }
  await assert.rejects(env.jobs.create(createInput(bIntent)), (error) => error.code === 'INVALID_INPUT')
  assert.equal(bili.calls.length, 3)
})

test('intent 校验：非对象/未知动作/缺目标/缺文本/超长/坏控制字符/坏去重键 → rejected INVALID_INPUT，不落库不调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } }, danmaku: { ok: true, receipt: { id: 'rpid-d' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const base = commentIntent({ idempotencyKey: 'va-1' })
  const bad = [
    null,
    'text',
    {},
    { ...base, action: 'fly' },
    { ...base, actor: undefined },
    { ...base, target: undefined },
    { ...base, target: { kind: 'video', bvid: 'BV1' } },
    { ...base, target: { site: 'bili' } },
    { ...base, target: { site: 'bili', kind: 'video' } },
    { ...base, payload: undefined },
    { ...base, payload: { text: '   ' } },
    { ...base, payload: { text: 'x'.repeat(1001) } },
    { ...base, payload: { text: '正常文字\u0001开头控制符' } },
    { ...base, payload: ['text'] },
    { ...base, action: 'replyComment', payload: { text: '回复' } },
    { ...base, action: 'replyComment', payload: { text: '回复', rootRpid: '' }, target: { site: 'bili', kind: 'video', bvid: 'BV1' } },
    { ...base, action: 'danmaku', payload: { text: '弹'.repeat(101) }, target: { site: 'bili', kind: 'video', bvid: 'BV1' } },
    { ...base, payload: { text: 'ok', extra: 'y'.repeat(20000) } },
    { ...base, idempotencyKey: 'k'.repeat(300) },
    { ...base, origin: 'qq' },
  ]
  for (const [idx, input] of bad.entries()) {
    const r = await env.gateway.execute(input)
    assert.equal(r.status, 'rejected', `case ${idx}`)
    assert.equal(r.reason.code, 'INVALID_INPUT', `case ${idx}`)
    assert.ok(typeof r.requestId === 'string' && r.requestId.length > 0, `case ${idx}`)
    assert.equal(bili.calls.length, 0, `case ${idx}`)
  }
  assert.equal(Object.keys(env.store.snapshot().jobs).length, 0)
  assert.ok(env.audits.some((a) => a.event === 'gateway.denied' && a.code === 'INVALID_INPUT'))
  assert.ok(env.audits.filter((a) => a.event === 'gateway.denied').length >= bad.length)
  assert.ok(env.events.some((e) => e.name === 'gateway.denied' && e.payload.code === 'INVALID_INPUT'))

  // replyComment 带 rootRpid 合法、danmaku 100 字内合法
  const rc = { ...base, idempotencyKey: 'va-reply', action: 'replyComment', payload: { text: '回复你', rootRpid: 'rpid-1' } }
  const rcJob = await teamApproved(env, rc)
  const rrc = await env.gateway.execute({ ...rc, approvalId: rcJob.id })
  // replyComment 没执行器 → not_configured（通过校验，不是 INVALID_INPUT）
  assert.equal(rrc.status, 'not_configured')
})

test('share：需 sharecenter 已确认单且目标在确认范围内；未确认/目标不符/非主人/无确认单都不执行', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.autoShare = true
  env.gateway.registerExecutor('share', { execute: async (intent) => { calls.push(intent); return { ok: true, receipt: { id: 'qq-msg-1' } } } })
  const target = { platform: 'qq', kind: 'group', botId: 'bot-1', selfId: 'self-1', chatId: 'group-100' }
  const otherTarget = { ...target, chatId: 'group-999' }
  const baseItem = { id: 'share_ok', ownerId: OWNER.userId, state: 'approved', confirmed: true, targets: [target] }
  await seedShareItem(env.store, baseItem)
  const makeIntent = (over = {}) => ({
    actor: { owner: true, role: 'owner', userId: OWNER.userId, platform: 'qq' },
    origin: { source: 'sharecenter', shareId: 'share_ok', scopeKey: 'g:group-100', ownerId: OWNER.userId },
    action: 'share',
    target,
    payload: { text: '分享给你看看呀', kind: 'text', shareId: 'share_ok' },
    approvalId: 'share_ok',
    confirmToken: 'share_ok',
    idempotencyKey: 'share-key-1',
    ...over,
  })

  // 未确认 → pending
  const rNo = await env.gateway.execute(makeIntent({ approvalId: undefined, confirmToken: undefined }))
  assert.equal(rNo.status, 'pending')
  assert.equal(rNo.reason.code, 'NEED_APPROVAL')
  assert.equal(calls.length, 0)

  // 确认单不存在 → pending
  const rMiss = await env.gateway.execute(makeIntent({ approvalId: 'share_nope', confirmToken: 'share_nope' }))
  assert.equal(rMiss.status, 'pending')
  assert.equal(calls.length, 0)

  // 确认单还没批完（confirmed:false, pending-owner）
  await seedShareItem(env.store, { id: 'share_wait', ownerId: OWNER.userId, state: 'pending-owner', confirmed: false, targets: [target] })
  const rWait = await env.gateway.execute(makeIntent({ approvalId: 'share_wait', confirmToken: 'share_wait', idempotencyKey: 'share-key-w' }))
  assert.equal(rWait.status, 'pending')
  assert.equal(rWait.reason.code, 'NEED_APPROVAL')
  assert.equal(calls.length, 0)

  // 被拒绝的确认单 → rejected
  await seedShareItem(env.store, { id: 'share_no', ownerId: OWNER.userId, state: 'rejected', confirmed: false, targets: [target] })
  const rRej = await env.gateway.execute(makeIntent({ approvalId: 'share_no', confirmToken: 'share_no', idempotencyKey: 'share-key-r' }))
  assert.equal(rRej.status, 'rejected')
  assert.equal(rRej.reason.code, 'REJECTED')
  assert.equal(calls.length, 0)

  // 目标不在确认范围 → blocked
  const rTarget = await env.gateway.execute(makeIntent({ target: otherTarget, idempotencyKey: 'share-key-t' }))
  assert.equal(rTarget.status, 'blocked')
  assert.equal(rTarget.reason.code, 'TARGET_MISMATCH')
  assert.equal(calls.length, 0)

  // 非主人 actor 借确认单发送 → blocked
  const rActor = await env.gateway.execute(makeIntent({ actor: MEMBER, idempotencyKey: 'share-key-a' }))
  assert.equal(rActor.status, 'blocked')
  assert.equal(rActor.reason.code, 'FORBIDDEN')
  assert.equal(calls.length, 0)

  // 确认单号与确认码不一致 → blocked
  const rToken = await env.gateway.execute(makeIntent({ confirmToken: 'share_other', idempotencyKey: 'share-key-c' }))
  assert.equal(rToken.status, 'blocked')
  assert.equal(rToken.reason.code, 'CONFIRM_MISMATCH')
  assert.equal(calls.length, 0)

  // 已确认 + 目标匹配 + 主人 → done
  const rOk = await env.gateway.execute(makeIntent())
  assert.equal(rOk.status, 'done')
  assert.equal(rOk.receipt.id, 'qq-msg-1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].action, 'share')
  assert.equal(calls[0].payload.shareId, 'share_ok')
  // 幂等：同 key 再调不重发
  const rAgain = await env.gateway.execute(makeIntent())
  assert.equal(rAgain.status, 'done')
  assert.equal(rAgain.receipt.id, 'qq-msg-1')
  assert.equal(calls.length, 1)
  // 有自动建幂等记录（auto:true）
  const ledger = env.jobs.findByIdempotency('share-key-1')
  assert.ok(ledger && ledger.state === 'done' && ledger.auto === true && ledger.action === 'share')
  // 目标键与 sharecenter 的 targetKey 同算法（stableKey('share-target', …).slice(0,24)）
  assert.equal(shareTargetKey(target), shareTargetKey({ platform: 'qq', kind: 'group', botId: 'bot-1', selfId: 'self-1', chatId: 'group-100' }))
  assert.notEqual(shareTargetKey(target), shareTargetKey(otherTarget))
})

test('share 各已确认状态（approved/partial/failed/unknown/delivered）都放行；autoShare 关 → blocked', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.autoShare = true
  env.gateway.registerExecutor('share', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: `q-${calls.length}` } } } })
  const target = { platform: 'qq', kind: 'private', botId: 'b', selfId: 's', chatId: 'u-1' }
  for (const state of ['approved', 'partial', 'failed', 'unknown', 'delivered']) {
    const id = `share_${state}`
    await seedShareItem(env.store, { id, ownerId: OWNER.userId, state, confirmed: true, targets: [target] })
    const r = await env.gateway.execute({
      actor: { owner: true, role: 'owner', userId: OWNER.userId },
      action: 'share',
      target,
      payload: { text: `状态 ${state} 的分享` },
      approvalId: id,
      confirmToken: id,
      idempotencyKey: `share-state-${state}`,
    })
    assert.equal(r.status, 'done', state)
  }
  assert.equal(calls.length, 5)

  env.config.autoShare = false
  const rBlocked = await env.gateway.execute({
    actor: { owner: true, role: 'owner', userId: OWNER.userId },
    action: 'share',
    target,
    payload: { text: '关了开关' },
    approvalId: 'share_delivered',
    confirmToken: 'share_delivered',
    idempotencyKey: 'share-off',
  })
  assert.equal(rBlocked.status, 'blocked')
  assert.equal(rBlocked.reason.code, 'WRITE_DISABLED')
  assert.equal(calls.length, 5)
})

test('dmReply / dmSendVideo：开关即授权（无需审批单）；关开关 blocked；幂等只发一次', async () => {
  const dmCalls = []
  const env = await makeEnv()
  env.openAll()
  env.gateway.registerExecutor('dmReply', { execute: async (i) => { dmCalls.push(i); return { ok: true, receipt: { id: 'dm-1' } } } })
  env.gateway.registerExecutor('dmSendVideo', { execute: async (i) => { dmCalls.push(i); return { ok: true, receipt: { id: 'dm-video-1' } } } })
  const target = { platform: 'bili', kind: 'dm', botId: 'b1', selfId: 's1', chatId: 'uid-9' }
  const reply = {
    actor: MEMBER,
    origin: { platform: 'bili', kind: 'dm', botId: 'b1', selfId: 's1', chatId: 'uid-9', senderId: 'uid-9', messageId: 'msg-in-1', at: env.clock.now() },
    action: 'dmReply',
    target,
    payload: { text: '感谢你的留言呀' },
    idempotencyKey: 'dm-key-1',
  }

  // 开关没开 → blocked，不调执行器
  const r0 = await env.gateway.execute(reply)
  assert.equal(r0.status, 'blocked')
  assert.equal(r0.reason.code, 'WRITE_DISABLED')
  assert.equal(dmCalls.length, 0)

  env.config.dmAutoReply = true
  const r1 = await env.gateway.execute(reply)
  assert.equal(r1.status, 'done')
  assert.equal(r1.receipt.id, 'dm-1')
  assert.equal(dmCalls.length, 1)
  assert.equal(dmCalls[0].action, 'dmReply')
  assert.equal(dmCalls[0].payload.text, '感谢你的留言呀')
  const rec = env.jobs.findByIdempotency('dm-key-1')
  assert.ok(rec && rec.state === 'done' && rec.auto === true && rec.action === 'dmReply')
  assert.ok(env.events.some((e) => e.name === 'job.done' && e.payload.job.action === 'dmReply'))
  // 连续再发同 key：不重复调用
  const r2 = await env.gateway.execute(reply)
  assert.equal(r2.status, 'done')
  assert.equal(dmCalls.length, 1)

  // dmSendVideo
  const video = { ...reply, action: 'dmSendVideo', payload: { text: '给你看这个', title: '视频', url: 'https://www.bilibili.com/video/BV1' }, idempotencyKey: 'dm-video-key-1' }
  const rv0 = await env.gateway.execute(video)
  assert.equal(rv0.status, 'blocked')
  env.config.dmAutoSendVideo = true
  const rv1 = await env.gateway.execute(video)
  assert.equal(rv1.status, 'done')
  assert.equal(rv1.receipt.id, 'dm-video-1')
  assert.equal(dmCalls.length, 2)

  // 总闸关掉：即使分项开也 blocked
  env.config.write = false
  const r3 = await env.gateway.execute({ ...reply, idempotencyKey: 'dm-key-off' })
  assert.equal(r3.status, 'blocked')
  assert.equal(r3.reason.code, 'WRITE_DISABLED')
  assert.equal(dmCalls.length, 2)
})

test('H1 开关即授权只放行入站私信原会话：目标不是原会话 → 转待审工单，主人批准后才执行', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.dmAutoReply = true
  env.gateway.registerExecutor('dmReply', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: 'dm-ok-1' } } } })
  const origin = { platform: 'bili', kind: 'dm', botId: 'b1', selfId: 's1', chatId: 'uid-9', senderId: 'uid-9', messageId: 'msg-in-1', at: env.clock.now() }
  const intent = { actor: MEMBER, origin, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'other-7' }, payload: { text: '回错人了' }, idempotencyKey: 'dm-wrong-target-1' }

  const r = await env.gateway.execute(intent)
  assert.equal(r.status, 'pending')
  assert.equal(r.reason.code, 'NEED_APPROVAL')
  assert.ok(typeof r.jobId === 'string' && r.jobId, '转成工单应带单号')
  assert.equal(calls.length, 0, '目标不是原会话不能自动放行')
  const ticket = await env.jobs.get(r.jobId)
  assert.equal(ticket.state, 'pending')
  assert.equal(ticket.auto, undefined)
  assert.equal(ticket.action, 'dmReply')
  // fix8 隐私：公开视图对平台私信对方/来源 id 做 hash12，不再出现原文；执行视图仍能取回原文。
  assert.notEqual(ticket.target.chatId, 'other-7')
  assert.notEqual(ticket.origin.chatId, 'uid-9')
  const internal = await env.jobs.getForExecution(r.jobId)
  assert.equal(internal.target.chatId, 'other-7')
  assert.equal(internal.origin.chatId, 'uid-9')

  // 同一幂等键再发：不重复建单
  const again = await env.gateway.execute(intent)
  assert.equal(again.status, 'pending')
  assert.equal(again.jobId, r.jobId)
  assert.equal(calls.length, 0)

  // 主人逐条批准后带 approvalId 执行：才调用执行器
  const approved = await env.jobs.approve(OWNER, ticket.id)
  assert.equal(approved.state, 'approved')
  const done = await env.gateway.execute({ ...intent, approvalId: ticket.id })
  assert.equal(done.status, 'done')
  assert.equal(done.receipt.id, 'dm-ok-1')
  assert.equal(calls.length, 1)
  assert.equal(calls[0].target.chatId, 'other-7')
})

test('H1 无入站私信来源（缺 origin / qq 群来源 / 缺入站时间 / 跨站 / 缺对方）→ 一律转待审工单不自动发', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.dmAutoReply = true
  env.gateway.registerExecutor('dmReply', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: 'must-not' } } } })
  const base = { actor: MEMBER, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'uid-9' }, payload: { text: '你好' } }
  const at = env.clock.now()
  const cases = [
    ['dm-none-1', undefined],
    ['dm-group-1', { platform: 'qq', kind: 'group', chatId: 'g1', senderId: MEMBER.userId, at }],
    ['dm-noat-1', { platform: 'bili', kind: 'dm', chatId: 'uid-9', senderId: 'uid-9', messageId: 'm-1' }],
    ['dm-cross-1', { platform: 'douyin', kind: 'dm', chatId: 'uid-9', senderId: 'uid-9', messageId: 'm-1', at }],
    ['dm-nosender-1', { platform: 'bili', kind: 'dm', chatId: 'uid-9', senderId: '', messageId: 'm-1', at }],
    ['dm-nochat-1', { platform: 'bili', kind: 'dm', chatId: '', senderId: 'uid-9', messageId: 'm-1', at }],
  ]
  for (const [key, origin] of cases) {
    const r = await env.gateway.execute({ ...base, ...(origin !== undefined ? { origin } : {}), idempotencyKey: key })
    assert.equal(r.status, 'pending', key)
    assert.equal(r.reason.code, 'NEED_APPROVAL', key)
    assert.ok(r.jobId, key)
    const ticket = await env.jobs.get(r.jobId)
    assert.equal(ticket.state, 'pending', key)
  }
  assert.equal(calls.length, 0, '没有有效入站来源一律不自动放行')
})

test('H1 入站私信超过 10 分钟 → rejected EXPIRED，不转工单也不调执行器；恰好 10 分钟仍放行', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.dmAutoReply = true
  env.gateway.registerExecutor('dmReply', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: 'dm-fresh' } } } })
  const now = env.clock.now()
  const inbound = (key, at) => ({
    actor: MEMBER,
    action: 'dmReply',
    target: { platform: 'bili', kind: 'dm', chatId: 'uid-9' },
    origin: { platform: 'bili', kind: 'dm', chatId: 'uid-9', senderId: 'uid-9', messageId: 'm-1', at },
    payload: { text: '你好' },
    idempotencyKey: key,
  })
  const okEdge = await env.gateway.execute(inbound('dm-edge-ok', now - 10 * 60 * 1000))
  assert.equal(okEdge.status, 'done')
  assert.equal(calls.length, 1)
  const old = await env.gateway.execute(inbound('dm-expired-1', now - 10 * 60 * 1000 - 1))
  assert.equal(old.status, 'rejected')
  assert.equal(old.reason.code, 'EXPIRED')
  assert.equal(calls.length, 1)
  assert.equal(env.jobs.findByIdempotency('dm-expired-1'), null, '过期被拒不能留工单')
  // 未来时间没法确认入站时间 → 待审
  const future = await env.gateway.execute(inbound('dm-future-1', now + 5000))
  assert.equal(future.status, 'pending')
  assert.equal(future.reason.code, 'NEED_APPROVAL')
  assert.equal(calls.length, 1)
})

test('M10 并发不同 key 抢同一审批单：后到者不抹掉执行中标记，第三个调用不得把 running 误改 unknown', async () => {
  const gate = deferred()
  const bili = makeWriter({ comment: () => gate.promise })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'race-m10-a' })
  const job = await teamApproved(env, intent)

  const p1 = env.gateway.execute({ ...intent, approvalId: job.id })
  await new Promise((r) => setTimeout(r, 15))
  assert.equal(env.jobs.get(job.id).state, 'running')
  const r2 = await env.gateway.execute({ ...intent, idempotencyKey: 'race-m10-b', approvalId: job.id })
  assert.equal(r2.status, 'pending')
  assert.equal(r2.reason.code, 'IN_PROGRESS')
  const r3 = await env.gateway.execute({ ...intent, idempotencyKey: 'race-m10-c', approvalId: job.id })
  assert.equal(r3.status, 'pending')
  assert.equal(r3.reason.code, 'IN_PROGRESS')
  assert.equal(env.jobs.get(job.id).state, 'running', '执行中的工单不能被并发调用误标 unknown')
  assert.equal(bili.calls.length, 1)

  gate.resolve({ ok: true, receipt: { id: 'rpid-m10' } })
  const r1 = await p1
  assert.equal(r1.status, 'done')
  assert.equal(r1.receipt.id, 'rpid-m10')
  assert.equal(env.jobs.get(job.id).state, 'done')
  assert.equal(bili.calls.length, 1)
  assert.equal(env.audits.some((a) => a.event === 'gateway.unknown'), false)
})

test('L9 执行器超时计时器用完即清：超时返回 unknown 后 clearTimeout 已清掉这次 setTomeout', async () => {
  const origSet = globalThis.setTimeout
  const origClear = globalThis.clearTimeout
  const created = []
  const cleared = []
  globalThis.setTimeout = (fn, ms) => { const tm = origSet(fn, ms); created.push(tm); return tm }
  globalThis.clearTimeout = (tm) => { cleared.push(tm); return origClear(tm) }
  try {
    const late = deferred()
    const bili = makeWriter({ comment: () => late.promise })
    const env = await makeEnv({ writers: { bili }, timeoutMs: 30 })
    env.openAll()
    const intent = commentIntent({ idempotencyKey: 'timeout-clear-1' })
    const job = await teamApproved(env, intent)
    const r = await env.gateway.execute({ ...intent, approvalId: job.id })
    assert.equal(r.status, 'unknown')
    assert.equal(r.reason.code, 'UNKNOWN_SENT')
    assert.ok(created.length > 0, '应创建过超时计时器')
    assert.ok(created.some((tm) => cleared.includes(tm)), '超时计时器必须被 clearTimeout 清掉')
  } finally {
    globalThis.setTimeout = origSet
    globalThis.clearTimeout = origClear
  }
})

test('registerExecutor：重复注册抛 CONFLICT、{replace:true} 覆盖；site 专属优先并按 site 路由；writers 兜底', async () => {
  const env = await makeEnv()
  env.openAll()
  const calls = []
  const ex = (label) => ({ execute: async (i) => { calls.push(`${label}:${i.action}:${i.target.site ?? i.target.platform}`); return { ok: true, receipt: { id: `${label}-1` } } } })

  env.gateway.registerExecutor('like', ex('generic'))
  assert.throws(() => env.gateway.registerExecutor('like', ex('dup')), (e) => e.code === 'CONFLICT')
  assert.throws(() => env.gateway.registerExecutor('nope', ex('bad')), (e) => e.code === 'INVALID_INPUT')
  assert.throws(() => env.gateway.registerExecutor('like', null), (e) => e.code === 'INVALID_INPUT')
  // replace 覆盖
  const rep = env.gateway.registerExecutor('like', ex('replaced'), { replace: true })
  assert.equal(rep.replaced, true)
  assert.throws(() => env.gateway.registerExecutor('like', ex('dup2')), (e) => e.code === 'CONFLICT')

  // site 专属优先于通用
  env.gateway.registerExecutor('bili:like', ex('bili-ex'))
  env.gateway.registerExecutor('douyin:like', ex('douyin-ex'))
  // 用不同 key 绕开幂等（同 key 同 site 会命中幂等）
  const runLike = async (site, key) => {
    const intent = commentIntent({ action: 'like', idempotencyKey: key, target: { site, kind: 'video', bvid: site === 'bili' ? 'BV1' : undefined, videoId: site === 'douyin' ? '7001' : undefined }, payload: undefined })
    const job = await teamApproved(env, intent)
    return env.gateway.execute({ ...intent, approvalId: job.id })
  }
  const rb = await runLike('bili', 'like-b-1')
  assert.equal(rb.status, 'done')
  assert.equal(rb.receipt.id, 'bili-ex-1')
  const rd = await runLike('douyin', 'like-d-1')
  assert.equal(rd.status, 'done')
  assert.equal(rd.receipt.id, 'douyin-ex-1')
  assert.deepEqual(calls, ['bili-ex:like:bili', 'douyin-ex:like:douyin'])

  // 通用注册（follow）覆盖两个站点
  env.gateway.registerExecutor('follow', ex('follow-any'))
  const followIntent = commentIntent({ action: 'follow', idempotencyKey: 'follow-1', payload: undefined, target: { site: 'douyin', kind: 'user', userId: 'u-1' } })
  const followJob = await teamApproved(env, followIntent)
  const rf = await env.gateway.execute({ ...followIntent, approvalId: followJob.id })
  assert.equal(rf.status, 'done')
  assert.equal(calls[2], 'follow-any:follow:douyin')

  // writers 兜底：bili writer 的 comment 被调用
  const biliWriter = makeWriter({ comment: { ok: true, receipt: { id: 'w-comment-1' } } })
  const env2 = await makeEnv({ writers: { bili: biliWriter } })
  env2.openAll()
  const ci = commentIntent({ idempotencyKey: 'w-c-1' })
  const cj = await teamApproved(env2, ci)
  const rc = await env2.gateway.execute({ ...ci, approvalId: cj.id })
  assert.equal(rc.status, 'done')
  assert.equal(rc.receipt.id, 'w-comment-1')
  assert.equal(biliWriter.calls.length, 1)

  // 函数形执行器也被接受（包成 {execute}）
  const env3 = await makeEnv()
  env3.openAll()
  env3.gateway.registerExecutor('dmReply', async () => ({ ok: true, receipt: { id: 'fn-1' } }))
  const rfn = await env3.gateway.execute({ actor: MEMBER, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'u-1' }, payload: { text: '你好' }, idempotencyKey: 'fn-dm-1' })
  // 开关默认关 → blocked
  assert.equal(rfn.status, 'blocked')
  env3.config.dmAutoReply = true
  const fnOrigin = { platform: 'bili', kind: 'dm', chatId: 'u-1', senderId: 'u-1', messageId: 'm-fn-1', at: env3.clock.now() }
  const rfn2 = await env3.gateway.execute({ actor: MEMBER, origin: fnOrigin, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'u-1' }, payload: { text: '你好' }, idempotencyKey: 'fn-dm-1' })
  assert.equal(rfn2.status, 'done')
  assert.equal(rfn2.receipt.id, 'fn-1')
})

test('capabilities：默认全 false；按 write+分项开关+执行器就绪逐项变 true；开全部+全执行器 → 全 true', async () => {
  const feed = { ok: true, receipt: { id: 'rpid-x' } }
  const env = await makeEnv({ writers: { bili: makeWriter({ like: feed, comment: feed, coin: feed }) } })
  const c0 = env.gateway.capabilities()
  for (const action of ACTIONS) assert.equal(c0[action], false, action)
  assert.deepEqual(Object.keys(c0).sort(), [...ACTIONS].sort())

  env.openAll()
  let c1 = env.gateway.capabilities()
  assert.equal(c1.like, true)
  assert.equal(c1.comment, true)
  assert.equal(c1.coin, true)
  assert.equal(c1.follow, false)
  assert.equal(c1.share, false)
  assert.equal(c1.dmReply, false)

  env.config.autoShare = true
  env.gateway.registerExecutor('share', { execute: async () => feed })
  env.config.dmAutoReply = true
  env.gateway.registerExecutor('dmReply', { execute: async () => feed })
  c1 = env.gateway.capabilities()
  assert.equal(c1.share, true)
  assert.equal(c1.dmReply, true)
  assert.equal(c1.dmSendVideo, false)

  // 关掉分项立刻变 false
  env.config.like = false
  assert.equal(env.gateway.capabilities().like, false)

  // 全部执行器就绪 + 全开关 → 全 true
  const env2 = await makeEnv()
  env2.openAll()
  env2.config.coins = 1
  env2.config.autoShare = true
  env2.config.dmAutoReply = true
  env2.config.dmAutoSendVideo = true
  for (const action of ACTIONS) env2.gateway.registerExecutor(action, { execute: async () => feed })
  const c2 = env2.gateway.capabilities()
  for (const action of ACTIONS) assert.equal(c2[action], true, action)

  // stub writers 且无注册执行器：开关打开也全 false
  const env3 = await makeEnv({ writers: { bili: stubWriter(), douyin: stubWriter() } })
  env3.openAll()
  for (const action of ACTIONS) assert.equal(env3.gateway.capabilities()[action], false, action)
})

test('骨架契约：createGateway({}).execute({}) 抛 NOT_IMPLEMENTED；capabilities 不需 store 也能跑', async () => {
  const gateway = createGateway({})
  await assert.rejects(() => gateway.execute({}), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => gateway.execute(null), (e) => e.code === 'NOT_IMPLEMENTED')
  assert.deepEqual(gateway.capabilities(), Object.fromEntries(ACTIONS.map((a) => [a, false])))
  const p = await gateway.probe('like', { site: 'bili', kind: 'video', bvid: 'BV1' })
  assert.equal(p.supported, false)
})

test('审计脱敏与只记摘要：done/unknown 审计无评论原文/无凭据，requestId/jobId 对得上', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-a' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const secret = '不要进审计的评论原文zZ9'
  const intent = commentIntent({ idempotencyKey: 'audit-1', payload: { text: secret } })
  const job = await teamApproved(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id, requestId: 'req-audit' })
  assert.equal(r.status, 'done')
  const doneEntry = env.audits.find((a) => a.event === 'gateway.done')
  assert.ok(doneEntry)
  assert.equal(doneEntry.requestId, 'req-audit')
  assert.equal(doneEntry.jobId, job.id)
  assert.equal(doneEntry.action, 'comment')
  assert.equal(doneEntry.receiptId, 'rpid-a')
  assert.equal(doneEntry.target.site, 'bili')
  assert.equal(doneEntry.target.bvid, 'BV1xx4114111')
  assert.equal(JSON.stringify(doneEntry).includes(secret), false)
  assert.equal(JSON.stringify(env.audits).includes(secret), false)
  assert.equal(JSON.stringify(doneEntry).includes(secret).valueOf(), false)
  // 所有审计条目都带 at/event
  for (const entry of env.audits) {
    assert.ok(typeof entry.event === 'string' && entry.event.length > 0)
    assert.equal(typeof entry.at, 'number')
  }
})

test('S2/N3 循环引用 accountRef：与冻结值无法等价比较 → blocked ACCOUNT_MISMATCH、执行器零调用、执行权不泄漏；同键再来按冻结值正常执行', async () => {
  const env = await makeEnv()
  env.openAll()
  const calls = []
  env.gateway.registerExecutor('comment', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: 'rpid-s2' } } } })
  const job = await approvedJob(env, commentIntent({ idempotencyKey: 'cycle-1' }))
  assert.equal((await env.jobs.get(job.id)).state, 'approved')
  const accountRef = { site: 'bili', uid: '1001' }
  accountRef.self = accountRef
  const r = await env.gateway.execute({ ...commentIntent({ idempotencyKey: 'cycle-1' }), approvalId: job.id, accountRef })
  assert.equal(r.status, 'blocked')
  assert.equal(r.reason.code, 'ACCOUNT_MISMATCH')
  assert.equal(calls.length, 0, '没进入执行器')
  const after = await env.jobs.get(job.id)
  assert.equal(after.state, 'approved', 'blocked 不改审批单状态')
  assert.equal(env.audits.some((a) => a.event === 'gateway.blocked' && a.jobId === job.id && a.code === 'ACCOUNT_MISMATCH'), true)
  assert.equal(env.audits.some((a) => a.event === 'gateway.failed' && a.jobId === job.id), false, '没有领取执行权去跑，不该有 gateway.failed')
  // 同键再来（正确 accountRef，与冻结值一致）：正常执行一次，执行器拿到的是单里冻结的 accountRef
  const again = await env.gateway.execute({ ...commentIntent({ idempotencyKey: 'cycle-1' }), approvalId: job.id })
  assert.equal(again.status, 'done', JSON.stringify(again.reason || again))
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].accountRef, { site: 'bili', uid: '1001' })
})

test('N18 循环引用 origin：stableKey 在开票/占坑前抛错 → failed/INTERNAL 并走降级，不裸抛', async () => {
  const env = await makeEnv()
  env.openAll()
  const fbCalls = []
  const gateway = createGateway({
    store: env.store, jobs: env.jobs, config: env.config, audit: env.audit, bus: env.bus, clock: env.clock, writers: env.writers || {},
    fallback: { async handleFailure(x) { fbCalls.push(x); return { degraded: true, state: 'owner-only', originSent: false, ownerNotified: true, text: '【鱼游记】降级话术' } } },
  })
  const origin = { platform: 'qq', kind: 'group', chatId: 'g1', senderId: MEMBER.userId }
  origin.self = origin
  const r = await gateway.execute(commentIntent({ idempotencyKey: undefined, origin }))
  assert.equal(r.status, 'failed')
  assert.equal(r.reason.code, 'INTERNAL')
  assert.equal(r.fallback?.degraded, true)
  assert.equal(fbCalls.length, 1)
  assert.equal(fbCalls[0].outcome.status, 'failed')
  assert.equal(fbCalls[0].outcome.reason.code, 'INTERNAL')
  assert.equal(Object.keys(env.store.snapshot().jobs || {}).length, 0, '开票前失败，不产生工单')
})

test('统一出口：审批后终态（探针不支持 / 未接执行器 / 开单失败）都走 attachFallback；非法入参不经 run 不触发', async () => {
  const calls = []
  const fbResult = { degraded: true, state: 'owner-only', originSent: false, ownerNotified: true, text: '【鱼游记】降级话术样例' }
  const withFallback = (e) => createGateway({
    store: e.store, jobs: e.jobs, config: e.config, audit: e.audit, bus: e.bus, clock: e.clock, writers: e.writers || {},
    fallback: { async handleFailure(x) { calls.push(x); return fbResult } },
  })

  // (1) 批准后二次读目标：探针明确不支持 → blocked PLATFORM_UNSUPPORTED → 附 fallback
  const w1 = makeWriter({
    comment: { ok: true, receipt: { id: 'no' } },
    probe: () => ({ supported: false, reason: '平台没有这个入口' }),
  })
  const e1 = await makeEnv({ writers: { bili: w1 } })
  e1.openAll()
  const g1 = withFallback(e1)
  const intent1 = commentIntent({ idempotencyKey: 'fb-unsupported-1' })
  const job1 = await approvedJob(e1, intent1)
  const r1 = await g1.execute({ ...intent1, approvalId: job1.id })
  assert.equal(r1.status, 'blocked'); assert.equal(r1.reason.code, 'PLATFORM_UNSUPPORTED')
  assert.equal(r1.fallback?.degraded, true); assert.equal(r1.fallback.text, fbResult.text)
  assert.equal(calls.length, 1); assert.equal(calls[0].outcome.status, 'blocked'); assert.equal(calls[0].outcome.reason.code, 'PLATFORM_UNSUPPORTED')
  assert.equal(calls[0].intent.idempotencyKey, 'fb-unsupported-1')
  assert.equal(w1.calls.length, 0, '探针不支持不调执行器')

  // (2) 未接执行器 → not_configured NOT_CONFIGURED → 附 fallback
  const e2 = await makeEnv(); e2.openAll()
  const g2 = withFallback(e2)
  const intent2 = commentIntent({ idempotencyKey: 'fb-notconf-1' })
  const job2 = await approvedJob(e2, intent2)
  const r2 = await g2.execute({ ...intent2, approvalId: job2.id })
  assert.equal(r2.status, 'not_configured'); assert.equal(r2.reason.code, 'NOT_CONFIGURED'); assert.equal(r2.fallback?.degraded, true)
  assert.equal(calls.length, 2); assert.equal(calls[1].outcome.status, 'not_configured'); assert.equal(calls[1].outcome.reason.code, 'NOT_CONFIGURED')

  // (3) 开关授权私信但入站来源不合格 → openTicket；jobs.create 抛通用异常 → stop failed INTERNAL → 也附 fallback
  const e3 = await makeEnv(); e3.openAll(); e3.config.dmAutoReply = true
  const g3 = withFallback(e3)
  const origCreate = e3.jobs.create
  e3.jobs.create = async () => { throw new Error('磁盘满了') }
  let r3
  try {
    r3 = await g3.execute({ actor: MEMBER, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'uid-9' }, payload: { text: '你好' }, idempotencyKey: 'fb-openfail-1' })
  } finally {
    e3.jobs.create = origCreate
  }
  assert.equal(r3.status, 'failed'); assert.equal(r3.reason.code, 'INTERNAL'); assert.equal(r3.fallback?.degraded, true)
  assert.equal(calls.length, 3); assert.equal(calls[2].outcome.status, 'failed'); assert.equal(calls[2].outcome.reason.code, 'INTERNAL')

  // (4) 校验层 rejected INVALID_INPUT 不走 run、不触发 fallback（本来就不该降级）
  const before = calls.length
  const r4 = await g3.execute({})
  assert.equal(r4.status, 'rejected'); assert.equal(r4.reason.code, 'INVALID_INPUT')
  assert.equal(calls.length, before)

  // (5) 开关关着（WRITE_DISABLED）/待审（NEED_APPROVAL）：终态原样交给 fallback 判定（由 fallback.classify 按码表决定不降级）
  const e5 = await makeEnv()
  const g5 = withFallback(e5)
  const r5 = await g5.execute(commentIntent({ idempotencyKey: 'fb-off-1' }))
  assert.equal(r5.status, 'blocked'); assert.equal(r5.reason.code, 'WRITE_DISABLED'); assert.equal(r5.fallback?.degraded, true)
  assert.equal(calls.length, before + 1); assert.equal(calls.at(-1).outcome.reason.code, 'WRITE_DISABLED')
  const e6 = await makeEnv(); e6.openAll()
  const g6 = withFallback(e6)
  const r6 = await g6.execute(commentIntent({ idempotencyKey: 'fb-pending-2' }))
  assert.equal(r6.status, 'pending'); assert.equal(r6.reason.code, 'NEED_APPROVAL')
  assert.equal(r6.fallback, undefined, '待审只是中间态，不触发 fallback')
  assert.equal(calls.length, before + 1)
})

test('H1 补充：atKnown:false / 目标 kind 不是 dm / 发送者≠会话对方 / 当前时间不可用 都不自动放行；checkDmInbound 直接拒绝 NaN 时刻', async () => {
  const calls = []
  const env = await makeEnv()
  env.openAll()
  env.config.dmAutoReply = true
  env.gateway.registerExecutor('dmReply', { execute: async (i) => { calls.push(i); return { ok: true, receipt: { id: 'must-not-send' } } } })
  const now = env.clock.now()
  const fresh = { platform: 'bili', kind: 'dm', botId: 'b1', selfId: 's1', chatId: 'uid-9', senderId: 'uid-9', messageId: 'msg-in-1', at: now }
  const base = { actor: MEMBER, action: 'dmReply', target: { platform: 'bili', kind: 'dm', chatId: 'uid-9' }, payload: { text: '你好' } }
  const cases = [
    ['dm-atknown-false', { origin: { ...fresh, atKnown: false } }],
    ['dm-target-kind-group', { origin: fresh, target: { platform: 'bili', kind: 'group', chatId: 'uid-9' } }],
    ['dm-sender-ne-chat', { origin: { ...fresh, senderId: 'other-7' } }],
    ['dm-atknown-true', { origin: { ...fresh, atKnown: true }, expect: 'done' }],
  ]
  for (const [key, c] of cases) {
    const r = await env.gateway.execute({ ...base, ...(c.target ? { target: c.target } : {}), origin: c.origin, idempotencyKey: key })
    if (c.expect === 'done') {
      assert.equal(r.status, 'done', key)
      continue
    }
    assert.equal(r.status, 'pending', key)
    assert.equal(r.reason.code, 'NEED_APPROVAL', key)
    assert.ok(r.jobId, key)
    const ticket = await env.jobs.get(r.jobId)
    assert.equal(ticket.state, 'pending', key)
    assert.ok(/需要主人逐条批准/.test(ticket.reason?.message || r.reason.message || ''), key)
  }
  assert.equal(calls.length, 1, '只有显式 atKnown:true 的那条自动放行')

  // checkDmInbound：当前时间不可确认（undefined / NaN / 0）时不能因为 NaN 比较而放行
  const { checkDmInbound } = await import('../lib/gateway/index.mjs')
  const intent = { origin: fresh, target: { platform: 'bili', kind: 'dm', chatId: 'uid-9' } }
  assert.equal(checkDmInbound(intent, now).ok, true)
  for (const bad of [undefined, null, NaN, 0, -1, 'abc']) {
    const r = checkDmInbound(intent, bad)
    assert.equal(r.ok, false, String(bad)); assert.equal(r.code, 'NEED_APPROVAL', String(bad))
  }
  // 入站时间非法 / 未来 → 不放行
  for (const at of [undefined, null, NaN, 0, -5, now + 1, 'abc']) {
    const r = checkDmInbound({ ...intent, origin: { ...fresh, at } }, now)
    assert.equal(r.ok, false, String(at)); assert.equal(r.code, 'NEED_APPROVAL', String(at))
  }
  // 正好 10 分钟放行；10 分钟零 1 毫秒拒绝过期
  assert.equal(checkDmInbound({ ...intent, origin: { ...fresh, at: now - 600000 } }, now).ok, true)
  assert.equal(checkDmInbound({ ...intent, origin: { ...fresh, at: now - 600001 } }, now).code, 'EXPIRED')
  // 没有 target.kind 的老调用形状仍可放行（只在 target 明确带 kind 时才要求是 dm）
  assert.equal(checkDmInbound({ origin: fresh, target: { platform: 'bili', chatId: 'uid-9' } }, now).ok, true)
})

test('R2 原文缺失：exec 被删/只剩掩码 → 执行器零调用、failed ORIGINAL_MISSING、只走「只私聊主人」降级', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-1' } } })
  const fallbacks = []
  const env = await makeEnv({
    writers: { bili },
    fallback: { handleFailure: async (input) => { fallbacks.push(input); return { degraded: true, state: 'owner-only' } } },
  })
  env.openAll()
  const secretText = '评论里有手机号 13800138000 和口令 {{SECRET_wfaq7bcm}}'
  const intent = commentIntent({ payload: { text: secretText }, idempotencyKey: 'r2-missing' })
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)

  // 模拟 exec 原文被清理/迁移丢失：展示字段只剩掩码，执行链路再也拿不到原文。
  await env.store.transact((db) => { delete db.jobs[job.id].exec })
  assert.equal(env.jobs.get(job.id).payload.text.includes('***'), true)

  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason.code, 'ORIGINAL_MISSING')
  assert.match(r.reason.message, /原文找不到/)
  assert.equal(r.fallbackKind, 'failed')
  assert.equal(r.fallbackOwnerOnly, true, '本地原因确定没发出去：只私聊主人，不在原会话发言')
  assert.equal(bili.calls.length, 0, '执行器一次都不能调用')
  assert.equal(bili.probes.length, 0, '连探测都不做')
  assert.equal(env.jobs.get(job.id).state, 'failed')
  assert.equal(env.jobs.get(job.id).reason.code, 'ORIGINAL_MISSING')

  assert.equal(fallbacks.length, 1, '交给降级模块处理一次')
  assert.equal(fallbacks[0].outcome.fallbackOwnerOnly, true)
  assert.equal(fallbacks[0].outcome.reason.code, 'ORIGINAL_MISSING')
  assert.ok(env.audits.some((a) => a.event === 'gateway.refused' && a.code === 'ORIGINAL_MISSING'))
  // 审计与事件里都没有原文/手机号。
  assert.equal(JSON.stringify(env.audits).includes('13800138000'), false)
  assert.equal(JSON.stringify(env.events).includes('13800138000'), false)
  // 再批一次也不会执行（终态 failed，审批直接 CONFLICT）。
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT')
  assert.equal(bili.calls.length, 0)
})

test('B4 正文自带 *** 不算打码：照原文执行；只有 exec 真丢了才拒绝（执行器零调用）', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-b4' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const literal = '***好耶*** 这段是我自己写的'
  const intent = commentIntent({ payload: { text: literal }, idempotencyKey: 'b4-star' })
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)
  // F8：新单显式写 masked 布尔三态（没有要打码的内容就是 false，不是缺字段）
  assert.equal(env.jobs.get(job.id).masked, false, '没有要打码的内容：masked 写布尔 false')
  assert.equal(env.jobs.get(job.id).schemaVersion, 2, '新单带 schemaVersion')
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'done', JSON.stringify(r.reason || r))
  assert.equal(bili.calls[0].intent.payload.text, literal)

  // 正文里有手机号：展示面打码、exec 留原文，执行器仍拿到原文（其中 *** 是用户自己写的）
  const mixed = `打 *** 也要原样发，手机号 13800138000`
  const intent2 = commentIntent({ payload: { text: mixed }, idempotencyKey: 'b4-star-2' })
  const job2 = await env.jobs.create(createInput(intent2))
  // 走真实「批准并执行」：执行链路从 exec 取原文，展示面仍是打码副本
  const r2 = await approveAndExecute({ jobs: env.jobs, gateway: env.gateway }, OWNER, job2.id)
  assert.equal(r2.status, 'done', JSON.stringify(r2.reasonMessage || r2))
  assert.equal(bili.calls[1].intent.payload.text, mixed)
  assert.equal(env.jobs.get(job2.id).payload.text.includes('13800138000'), false)
})

test('B3 审批对象比对：query 里的定位参数变了要拒，sign/w_rid/参数顺序差异放行', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-b3' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const base = 'https://www.bilibili.com/video/BV1xx4114111?bvid=BV1xx4114111&p=1'
  const intent = commentIntent({ payload: { text: '定位参数比对' }, target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: base }, idempotencyKey: 'b3-1' })
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)

  const r1 = await env.gateway.execute({ ...intent, approvalId: job.id, target: { ...intent.target, url: base.replace('p=1', 'p=2') } })
  assert.equal(r1.status, 'blocked', JSON.stringify(r1.reason || r1))
  assert.equal(r1.reason.code, 'TARGET_MISMATCH')
  assert.equal(bili.calls.length, 0)

  const okUrl = 'https://www.bilibili.com/video/BV1xx4114111?p=1&sign=deadbeef&w_rid=aa&bvid=BV1xx4114111'
  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id, target: { ...intent.target, url: okUrl } })
  assert.equal(r2.status, 'done', JSON.stringify(r2.reason || r2))
  assert.equal(bili.calls.length, 1)
})

test('B5 probe 判定目标非法：审批单直接 failed(INVALID_INPUT)，只私聊主人说明，绝不留在 approved', async () => {
  const bili = makeWriter({
    comment: { ok: true, receipt: { id: 'rpid-b5' } },
    probe: () => ({ supported: false, kind: 'invalid', reason: '视频已经被删除了。' }),
  })
  const fallbacks = []
  const env = await makeEnv({ writers: { bili }, fallback: { handleFailure: async (input) => { fallbacks.push(input); return { degraded: true } } } })
  env.openAll()
  const intent = commentIntent({ idempotencyKey: 'b5-invalid' })
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason.code, 'INVALID_INPUT')
  assert.equal(r.fallbackKind, 'failed')
  assert.equal(r.fallbackOwnerOnly, true)
  assert.equal(bili.calls.length, 0, '执行器一次都不调用')
  const saved = env.jobs.get(job.id)
  assert.equal(saved.state, 'failed', '不能停在 approved 卡死')
  assert.equal(saved.reason.code, 'INVALID_INPUT')
  // 再拿同一个 approvalId 执行：终态直接回报，不再探测、不再执行
  const again = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(again.status, 'failed')
  assert.equal(bili.probes.length, 1)
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT')
  // 再次执行终态单也会经过降级入口，真实 fallback 用 dedupeKey 去重；这里只看首次的输入形状。
  assert.ok(fallbacks.length >= 1)
  assert.equal(fallbacks[0].outcome.fallbackOwnerOnly, true)
  assert.match(fallbacks[0].outcome.reason.message, /没有执行/)
  assert.ok(env.events.some((e) => e.name === 'job.failed' && e.payload.job.id === job.id))
})

test('B7 正文别名统一：payload.message / payload.content 也能过校验，执行器只读归一的 text', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-b7' } }, danmaku: { ok: true, receipt: { id: 'dm-b7' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ payload: { message: '消息别名正文' }, idempotencyKey: 'b7-message' })
  const job = await env.jobs.create(createInput(intent))
  await env.jobs.approve(OWNER, job.id)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'done', JSON.stringify(r.reason || r))
  assert.equal(bili.calls[0].intent.payload.text, '消息别名正文')

  const dIntent = commentIntent({ action: 'danmaku', payload: { content: '弹幕别名正文' }, idempotencyKey: 'b7-danmaku' })
  const dJob = await env.jobs.create(createInput(dIntent))
  await env.jobs.approve(OWNER, dJob.id)
  const r2 = await env.gateway.execute({ ...dIntent, approvalId: dJob.id })
  assert.equal(r2.status, 'done', JSON.stringify(r2.reason || r2))
  assert.equal(bili.calls[1].intent.payload.text, '弹幕别名正文')
})

test('F4 执行内容双向比对：追加/删掉/改动执行字段一律 blocked PAYLOAD_MISMATCH，执行器零调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f4' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ payload: { text: 'F4 审批正文' }, idempotencyKey: 'f4-1' })
  const job = await approvedJob(env, intent)
  const cases = [
    { payload: { text: 'F4 审批正文', coins: 2 } },
    { payload: { text: 'F4 审批正文', color: 'ff0000' } },
    { payload: { text: 'F4 审批正文', at: ['10001'] } },
    { payload: { message: 'F4 审批正文' } },
    { payload: { text: 'F4 审批正文改' } },
    // N1：白名单外的任意追加字段也不再放行——整份 payload 双向全等。
    { payload: { text: 'F4 审批正文', note: '调用方追加的展示字段' } },
  ]
  for (const over of cases) {
    const r = await env.gateway.execute({ ...intent, approvalId: job.id, ...over })
    assert.equal(r.status, 'blocked', JSON.stringify(over) + ' → ' + JSON.stringify(r))
    assert.equal(r.reason.code, 'PAYLOAD_MISMATCH')
  }
  assert.equal(bili.calls.length, 0, '比对不过时执行器一次都不该被调用')
  assert.equal(env.jobs.get(job.id).state, 'approved', '比对失败不改审批单状态')

  // 与审批单冻结内容完全一致才放行；执行器只拿到冻结内容，审批外字段不达执行器。
  const ok = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(ok.status, 'done', JSON.stringify(ok.reason || ok))
  assert.equal(bili.calls.length, 1)
  assert.equal(bili.calls[0].intent.payload.text, 'F4 审批正文')
  assert.equal(bili.calls[0].intent.payload.note, undefined, '执行内容只认审批单冻结的那份')
  assert.deepEqual(bili.calls[0].intent.payload, { text: 'F4 审批正文' })
})

test('F1 片段路由不能被换：审批/执行两边只差 #/ 后面的视频号 → blocked，执行器零调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f1' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const base = 'https://www.bilibili.com/video/BV1xx4114111?p=1#/BV1xx4114111'
  const intent = commentIntent({
    payload: { text: 'F1 片段' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: base },
    idempotencyKey: 'f1-1',
  })
  const job = await approvedJob(env, intent)
  const swapped = base.replace('#/BV1xx4114111', '#/BV1yy4114111')
  const r = await env.gateway.execute({ ...intent, approvalId: job.id, target: { ...intent.target, url: swapped } })
  assert.equal(r.status, 'blocked', JSON.stringify(r))
  assert.equal(r.reason.code, 'TARGET_MISMATCH')
  assert.equal(bili.calls.length, 0)

  // 只是无害的 query 差异（敏感参数、顺序）仍然放行，保持 B3 的行为。
  const noisy = 'https://www.bilibili.com/video/BV1xx4114111?sign=deadbeef&p=1&w_rid=aa#/BV1xx4114111'
  const ok = await env.gateway.execute({ ...intent, approvalId: job.id, target: { ...intent.target, url: noisy } })
  assert.equal(ok.status, 'done', JSON.stringify(ok.reason || ok))
  assert.equal(bili.calls.length, 1)
})

test('F2 同名 query 参数重复：即使换顺序也 blocked TARGET_MISMATCH，执行器零调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f2' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const a = 'https://www.bilibili.com/video/BV1xx4114111?bvid=BV1xx4114111&bvid=BV1yy4114111&p=1'
  const b = 'https://www.bilibili.com/video/BV1xx4114111?p=1&bvid=BV1yy4114111&bvid=BV1xx4114111'
  const intent = commentIntent({
    payload: { text: 'F2 重复参数' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: a },
    idempotencyKey: 'f2-1',
  })
  const job = await approvedJob(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id, target: { ...intent.target, url: b } })
  assert.equal(r.status, 'blocked', JSON.stringify(r))
  assert.equal(r.reason.code, 'TARGET_MISMATCH')
  assert.equal(bili.calls.length, 0)
})

test('F5 审批单内容本身坏（正文超长）：failed 收口，不再永远挂 approved，执行器零调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f5' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  // jobs.create 只做形状/脱敏，不校验动作语义，模拟老单或绕过工具层建出来的单。
  const intent = commentIntent({ payload: { text: '长'.repeat(1200) }, idempotencyKey: 'f5-1' })
  const job = await approvedJob(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'failed', JSON.stringify(r))
  assert.equal(r.reason.code, 'INVALID_INPUT')
  assert.equal(r.fallbackOwnerOnly, true)
  assert.equal(bili.calls.length, 0)
  const saved = env.jobs.get(job.id)
  assert.equal(saved.state, 'failed')
  assert.match(saved.reason.message, /这单没有执行/)
})

test('F8 旧版本单（没有 schemaVersion）拒绝执行：failed/LEGACY_JOB，不回退掩码内容，执行器零调用', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f8' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ payload: { text: '旧单正文' }, idempotencyKey: 'f8-1' })
  const job = await approvedJob(env, intent)
  // 模拟 fix5 之前落盘的老单：没有 schemaVersion。
  await env.store.transact((db) => { delete db.jobs[job.id].schemaVersion })
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'failed', JSON.stringify(r))
  assert.equal(r.reason.code, 'LEGACY_JOB')
  assert.equal(r.fallbackOwnerOnly, true)
  assert.equal(bili.calls.length, 0, '旧单一次都不执行')
  const saved = env.jobs.get(job.id)
  assert.equal(saved.state, 'failed')
  assert.match(saved.reason.message, /旧版本/)
  assert.equal(env.jobs.getForExecution(job.id).legacy, true)
})

test('F8 新单显式落 schemaVersion 与 masked 三态；带掩码时执行视图仍是原文', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-f8b' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({
    payload: { text: '联系 13800138000 的正文明文' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', note: '备注里也有 13800138000' },
    idempotencyKey: 'f8-masked',
  })
  const job = await env.jobs.create(createInput(intent))
  const stored = env.jobs.get(job.id)
  assert.equal(stored.schemaVersion, 2)
  assert.equal(stored.masked, true)
  assert.equal(JSON.stringify(stored.payload).includes('13800138000'), false)
  const internal = env.jobs.getForExecution(job.id)
  assert.equal(internal.legacy, false)
  assert.equal(internal.originalMissing, false)
  assert.equal(internal.payload.text, '联系 13800138000 的正文明文')
  assert.equal(internal.target.note, undefined, '展示字段不进执行视图（F9）')
  assert.equal(internal.target.bvid, 'BV1xx4114111')
  await env.jobs.approve(OWNER, job.id)
  // 调用方传执行视图能看到的字段（审批/执行两侧同源，与 approveAndExecute 一致）。
  const r = await env.gateway.execute({ ...intent, approvalId: job.id, target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' } })
  assert.equal(r.status, 'done', JSON.stringify(r.reason || r))
  assert.equal(bili.calls[0].intent.payload.text, '联系 13800138000 的正文明文')
})

test('N3 accountRef/origin 绑单：调用方传不同 → blocked ACCOUNT_MISMATCH / ORIGIN_MISMATCH 零调用；执行只用冻结值', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-n3' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({ payload: { text: 'N3 绑定正文' }, accountRef: { site: 'bili', uid: '1001' }, idempotencyKey: 'n3-1' })
  const job = await approvedJob(env, intent)

  const r1 = await env.gateway.execute({ ...intent, approvalId: job.id, accountRef: { site: 'bili', uid: '9999' } })
  assert.equal(r1.status, 'blocked')
  assert.equal(r1.reason.code, 'ACCOUNT_MISMATCH')
  assert.equal(bili.calls.length, 0)
  assert.equal((await env.jobs.get(job.id)).state, 'approved')

  const r2 = await env.gateway.execute({ ...intent, approvalId: job.id, origin: { platform: 'qq', kind: 'group', chatId: 'g2', senderId: MEMBER.userId } })
  assert.equal(r2.status, 'blocked')
  assert.equal(r2.reason.code, 'ORIGIN_MISMATCH')
  assert.equal(bili.calls.length, 0)

  // 只传缺省/不同 ref 同样拒：冻结了 accountRef 的单不允许调用方不带账号引用。
  const r3bad = await env.gateway.execute({ ...intent, approvalId: job.id, accountRef: undefined })
  assert.equal(r3bad.status, 'blocked')
  assert.equal(r3bad.reason.code, 'ACCOUNT_MISMATCH')

  // 与冻结值一致才放行；执行器拿到的是单里冻结的账号引用与来源。
  const r3 = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r3.status, 'done', JSON.stringify(r3.reason || r3))
  assert.equal(bili.calls.length, 1)
  assert.deepEqual(bili.calls[0].intent.accountRef, { site: 'bili', uid: '1001' })
  assert.deepEqual(bili.calls[0].intent.origin, intent.origin)
})

test('N4 链接无法忠实还原（unfaithful）：failed/UNFAITHFUL_TARGET，独立于「原文找不到」，0 调用、ownerOnly、审计同码', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'never' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({
    payload: { text: '正常正文' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: 'https://www.bilibili.com/video/BV1xx4114111?x=13800138000' },
    idempotencyKey: 'n4-1',
  })
  const job = await env.jobs.create(createInput(intent))
  const internal = await env.jobs.getForExecution(job.id)
  assert.equal(internal.unfaithful, true)
  assert.equal(internal.originalMissing, true, '无法忠实还原也按原文不可用判')
  await env.jobs.approve(OWNER, job.id)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'failed')
  assert.equal(r.reason.code, 'UNFAITHFUL_TARGET')
  assert.ok(r.reason.message.includes('链接里有需要打码的内容'), r.reason.message)
  assert.equal(r.reason.message.includes('原文找不到'), false, '不能混成原文缺失文案')
  assert.equal(r.fallbackOwnerOnly, true)
  assert.equal(bili.calls.length, 0)
  const after = await env.jobs.get(job.id)
  assert.equal(after.state, 'failed')
  assert.equal(after.reason.code, 'UNFAITHFUL_TARGET')
  assert.equal(env.audits.some((a) => a.event === 'gateway.refused' && a.code === 'UNFAITHFUL_TARGET' && a.jobId === job.id), true)
  assert.equal(env.audits.some((a) => a.code === 'ORIGINAL_MISSING'), false)
})

test('N6 缺 getForExecution/findForExecution：直接 NOT_CONFIGURED 拒执行，绝不回退公开脱敏 jobs.get/findByIdempotency', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'never' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const hits = []
  const fakeJobs = {
    ...env.jobs,
    getForExecution: undefined,
    findForExecution: undefined,
    get: (id) => { hits.push('get'); return env.jobs.get(id) },
    findByIdempotency: (key) => { hits.push('find'); return env.jobs.findByIdempotency(key) },
  }
  const gateway = createGateway({ store: env.store, jobs: fakeJobs, config: env.config, audit: env.audit, bus: env.bus, clock: env.clock, writers: env.writers || {} })
  const r = await gateway.execute(commentIntent({ idempotencyKey: 'n6-1' }))
  assert.equal(r.status, 'not_configured')
  assert.equal(r.reason.code, 'NOT_CONFIGURED')
  assert.equal(hits.length, 0, '不得回退公开接口')
  assert.equal(bili.calls.length, 0)
})

test('N5/F10 执行器入参白名单投影并冻结：白名单外字段不达执行器，执行器拿到的是冻结的 payload/target', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-n5' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const intent = commentIntent({
    payload: { text: 'N5 投影正文', note: '审批单里的展示字段' },
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', note: '目标展示字段' },
    idempotencyKey: 'n5-1',
  })
  const job = await approvedJob(env, intent)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'done', JSON.stringify(r.reason || r))
  assert.equal(bili.calls.length, 1)
  const got = bili.calls[0].intent
  assert.equal(Object.isFrozen(got.payload), true)
  assert.equal(Object.isFrozen(got.target), true)
  assert.equal(got.payload.text, 'N5 投影正文')
  assert.equal(got.payload.note, undefined, '白名单外 payload 字段不进执行器')
  assert.equal(got.target.bvid, 'BV1xx4114111')
  assert.equal(got.target.note, undefined, '白名单外 target 字段不进执行器')
  assert.equal(Object.keys(got.payload).every((k) => EXEC_PAYLOAD_FIELDS.includes(k)), true)
  assert.equal(Object.keys(got.target).every((k) => EXEC_TARGET_FIELDS.includes(k)), true)
})
