/**
 * W4 jobs 状态机离线验收（A09）。只用临时 fish.json + store/jobs 真实实现，不联网。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { createJobs, JOB_STATES, JOB_TERMINAL, JOB_TRANSITIONS } from '../lib/jobs/index.mjs'
import { createGateway } from '../lib/gateway/index.mjs'
import { makeEnv, makeWriter, OWNER, MEMBER, MEMBER2, commentIntent, createInput } from './fixtures/gateway/harness.mjs'

test('常量：8 个状态、5 个终态、迁移表只有终态无出边', () => {
  assert.equal(JOB_STATES.length, 8)
  assert.deepEqual([...JOB_TERMINAL].sort(), ['done', 'expired', 'failed', 'rejected', 'unknown'].sort())
  for (const state of JOB_STATES) assert.ok(Array.isArray(JOB_TRANSITIONS[state]))
  for (const state of JOB_TERMINAL) assert.equal(JOB_TRANSITIONS[state].length, 0)
  assert.deepEqual([...JOB_TRANSITIONS.approved], ['running', 'expired'])
})

test('主路径：create(pending) → approve → running → done(回执)，事件与审计齐全', async () => {
  const env = await makeEnv()
  const input = createInput(commentIntent())
  const job = await env.jobs.create(input)
  assert.equal(job.state, 'pending')
  assert.ok(JOB_STATES.includes(job.state))
  assert.equal(job.action, 'comment')
  assert.equal(job.actor.userId, MEMBER.userId)
  assert.equal(job.target.bvid, 'BV1xx4114111')
  assert.equal(job.idempotencyKey, 'key-comment-1')
  assert.equal(job.createdAt, env.clock.now())
  assert.equal(job.expiresAt, env.clock.now() + 600 * 1000)
  assert.equal(env.jobs.get(job.id).state, 'pending')
  assert.equal(env.jobs.findByIdempotency('key-comment-1').id, job.id)

  const approved = await env.jobs.approve(OWNER, job.id)
  assert.equal(approved.state, 'approved')
  assert.equal(approved.approvedAt, env.clock.now())
  assert.equal(approved.reviewer.userId, OWNER.userId)

  env.clock.advance(1000)
  const running = await env.jobs.transition(job.id, 'running', { requestId: 'req-1' })
  assert.equal(running.state, 'running')
  assert.equal(running.startedAt, env.clock.now())
  assert.equal(running.requestId, 'req-1')

  const done = await env.jobs.transition(job.id, 'done', { receipt: { id: 'rpid-1001', at: env.clock.now() } })
  assert.equal(done.state, 'done')
  assert.equal(done.receipt.id, 'rpid-1001')
  assert.equal(done.finishedAt, env.clock.now())
  assert.equal(env.jobs.get(job.id).state, 'done')

  assert.deepEqual(env.events.map((e) => e.name), ['job.created', 'job.approved', 'job.running', 'job.done'])
  assert.equal(env.events[3].payload.job.receipt.id, 'rpid-1001')
  const auditEvents = env.audits.map((a) => a.event)
  for (const name of ['job.created', 'job.approved', 'job.running', 'job.done']) assert.ok(auditEvents.includes(name), name)
})

test('briefActor 保留 via：面板主人 reviewer 的 via:"panel" 写进工单，便于和 QQ 私聊批准区分', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  const approved = await env.jobs.approve({ ...OWNER, via: 'panel' }, job.id)
  assert.equal(approved.reviewer.via, 'panel')
  assert.equal(approved.reviewer.userId, OWNER.userId)
  assert.equal(approved.reviewer.owner, true)
  const back = env.jobs.get(job.id)
  assert.equal(back.reviewer.via, 'panel')
})

test('已批准但被开关挡住（lastAttempt blocked）→ 再批一次可重新走网关；普通 approved/终态仍 CONFLICT；过期照常', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  await env.jobs.approve(OWNER, job.id)
  // 普通 approved（没有 blocked 记录）不能重复批准
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT')
  // 网关把工单留在 approved、返回 blocked：recordAttempt 记下未执行原因
  const marked = await env.jobs.recordAttempt(job.id, { status: 'blocked', reason: { code: 'WRITE_DISABLED', message: '总开关没开' } })
  assert.equal(marked.state, 'approved')
  assert.equal(marked.lastAttempt.status, 'blocked')
  assert.equal(marked.lastAttempt.code, 'WRITE_DISABLED')
  assert.equal(env.jobs.canRetry(marked), true)
  env.clock.advance(1000)
  const again = await env.jobs.approve(OWNER, job.id)
  assert.equal(again.state, 'approved')
  assert.equal(again.lastAttempt, undefined)
  assert.equal(env.jobs.canRetry(again), false)
  // N19：重批发 job.retried，不再多发一次 job.approved；审计同名。
  assert.equal(env.events.filter((e) => e.name === 'job.approved').length, 1)
  assert.equal(env.events.filter((e) => e.name === 'job.retried').length, 1)
  assert.equal(env.events.filter((e) => e.name === 'job.retried')[0].payload.job.state, 'approved')
  assert.equal(env.audits.filter((a) => a.event === 'job.approved').length, 1)
  assert.equal(env.audits.filter((a) => a.event === 'job.retried').length, 1)
  // 重批后没有再次被挡：不能第三次重复批
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT')
  // 终态上即使带着 blocked 记录也不放行（且 recordAttempt 不再改终态单）
  const j2 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'key-r-2' })))
  await env.jobs.approve(OWNER, j2.id)
  await env.jobs.recordAttempt(j2.id, { status: 'blocked', reason: { code: 'WRITE_DISABLED' } })
  await env.jobs.transition(j2.id, 'running', {})
  await env.jobs.transition(j2.id, 'done', { receipt: { id: 'rcpt-r-2' } })
  const kept = await env.jobs.recordAttempt(j2.id, { status: 'blocked' })
  assert.equal(kept.state, 'done')
  assert.equal(kept.lastAttempt.code, 'WRITE_DISABLED')
  await assert.rejects(() => env.jobs.approve(OWNER, j2.id), (e) => e.code === 'CONFLICT')
  // 带 blocked 记录的 approved 单过期后仍按 EXPIRED 处理
  const j3 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'key-r-3' })))
  await env.jobs.approve(OWNER, j3.id)
  await env.jobs.recordAttempt(j3.id, { status: 'blocked' })
  env.clock.advance(700000)
  await assert.rejects(() => env.jobs.approve(OWNER, j3.id), (e) => e.code === 'EXPIRED')
  assert.equal(env.jobs.get(j3.id).state, 'expired')
})

test('幂等 create：同 idempotencyKey 返回同一条，不重复建单/发事件/写审计；不同 key 建新单', async () => {
  const env = await makeEnv()
  const a = await env.jobs.create(createInput(commentIntent()))
  const b = await env.jobs.create(createInput(commentIntent()))
  assert.equal(a.id, b.id)
  assert.equal(env.events.filter((e) => e.name === 'job.created').length, 1)
  assert.equal(env.audits.filter((a) => a.event === 'job.created').length, 1)
  const c = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'key-comment-2' })))
  assert.notEqual(c.id, a.id)
  // 并发创建同 key 也只落一条
  const many = await Promise.all(Array.from({ length: 5 }, () => env.jobs.create(createInput(commentIntent({ idempotencyKey: 'race-key' })))))
  assert.equal(new Set(many.map((j) => j.id)).size, 1)
  assert.equal(Object.keys(env.store.snapshot().jobs).length, 3)
})

test('审批人校验：群友 / 非 owner / authority<5 调 approve、reject 全部 FORBIDDEN，状态不变', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  const badReviewers = [
    MEMBER,
    { role: 'owner', authority: 4, userId: '1' },
    { owner: true, authority: 3, userId: '1' },
    { owner: false, authority: 5, userId: '1' },
    null,
    undefined,
    { role: 'stranger', authority: 5, userId: '1' },
  ]
  for (const who of badReviewers) {
    await assert.rejects(() => env.jobs.approve(who, job.id), (e) => e.code === 'FORBIDDEN')
    await assert.rejects(() => env.jobs.reject(who, job.id), (e) => e.code === 'FORBIDDEN')
  }
  assert.equal(env.jobs.get(job.id).state, 'pending')
  await assert.rejects(() => env.jobs.approve({ role: 'admin', owner: true, authority: 4 }, job.id), (e) => e.code === 'FORBIDDEN')
  const ok = await env.jobs.approve({ role: 'owner', userId: '10001', authority: 5 }, job.id)
  assert.equal(ok.state, 'approved')
})

test('listPending 只对主人返回未过期 pending；listForActor 只返回自己的（按平台区分）', async () => {
  const env = await makeEnv()
  const j1 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'm1' })))
  env.clock.advance(10)
  const j2 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'm2', actor: MEMBER2 })))
  env.clock.advance(10)
  const ownerJob = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'o1', actor: OWNER })))
  env.clock.advance(10)
  const j3 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'm3' })))
  await env.jobs.approve(OWNER, j3.id)

  assert.deepEqual(env.jobs.listPending(MEMBER), [])
  assert.deepEqual(env.jobs.listPending({ role: 'owner', owner: true, authority: 4 }), [])
  const pending = env.jobs.listPending(OWNER)
  assert.deepEqual(pending.map((j) => j.id), [j1.id, j2.id, ownerJob.id]) // 按 createdAt 升序，approved 不在内

  const mine = env.jobs.listForActor(MEMBER)
  assert.deepEqual(mine.map((j) => j.id).sort(), [j1.id, j3.id].sort())
  assert.deepEqual(env.jobs.listForActor(MEMBER2).map((j) => j.id), [j2.id])
  assert.deepEqual(env.jobs.listForActor({ ...MEMBER, platform: 'bili' }), [])
  assert.deepEqual(env.jobs.listForActor({ userId: 'nobody' }), [])
  assert.deepEqual(env.jobs.listForActor(null), [])

  // 过期后 listPending 不再返回
  env.clock.advance(700 * 1000)
  assert.deepEqual(env.jobs.listPending(OWNER), [])
})

test('拒绝：pending→rejected；再批准/再拒绝抛 CONFLICT 且文案说明已拒绝', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  const rejected = await env.jobs.reject(OWNER, job.id)
  assert.equal(rejected.state, 'rejected')
  assert.equal(rejected.rejectedAt, env.clock.now())
  await assert.rejects(() => env.jobs.approve(OWNER, job.id), (e) => e.code === 'CONFLICT' && /拒绝/.test(e.message))
  await assert.rejects(() => env.jobs.reject(OWNER, job.id), (e) => e.code === 'CONFLICT')
  assert.equal(env.jobs.get(job.id).state, 'rejected')
  assert.equal(env.events.filter((e) => e.name === 'job.rejected').length, 1)
  assert.equal(env.events.filter((e) => e.name === 'job.approved').length, 0)
})

test('终态不可再迁移：done/unknown/failed/rejected/expired 各自拒绝任何后续迁移', async () => {
  const env = await makeEnv()
  const make = async (key) => {
    const j = await env.jobs.create(createInput(commentIntent({ idempotencyKey: key })))
    await env.jobs.approve(OWNER, j.id)
    const r = await env.jobs.transition(j.id, 'running', {})
    return r
  }
  const done = await make('t-done')
  await env.jobs.transition(done.id, 'done', { receipt: { id: 'r-1' } })
  const unknown = await make('t-unknown')
  await env.jobs.transition(unknown.id, 'unknown', { reason: { code: 'UNKNOWN_SENT', message: '结果不明' } })
  const failed = await make('t-failed')
  await env.jobs.transition(failed.id, 'failed', { reason: { code: 'RATE_LIMIT', message: '没发出去' } })

  for (const [job, tos] of [[done, ['failed', 'unknown', 'running', 'expired']], [unknown, ['done', 'failed', 'running']], [failed, ['done', 'unknown', 'running']]]) {
    for (const to of tos) {
      await assert.rejects(() => env.jobs.transition(job.id, to, {}), (e) => e.code === 'CONFLICT', `${job.id} → ${to}`)
    }
  }
  // unknown 单再 approve/reject 也是 CONFLICT，并提示勿重试
  await assert.rejects(() => env.jobs.approve(OWNER, unknown.id), (e) => e.code === 'CONFLICT' && /勿重试/.test(e.message))
  await assert.rejects(() => env.jobs.reject(OWNER, unknown.id), (e) => e.code === 'CONFLICT')
  assert.equal(env.jobs.get(unknown.id).state, 'unknown')
  assert.equal(env.jobs.get(done.id).state, 'done')
  assert.equal(env.jobs.get(failed.id).state, 'failed')
})

test('非法迁移 CONFLICT（pending→done/running、approved→done、running→approved）；未知状态 INVALID_INPUT；不存在 NOT_FOUND', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  for (const to of ['running', 'done', 'unknown', 'failed']) {
    await assert.rejects(() => env.jobs.transition(job.id, to, {}), (e) => e.code === 'CONFLICT', `pending→${to}`)
  }
  await env.jobs.approve(OWNER, job.id)
  for (const to of ['done', 'failed', 'unknown', 'pending', 'approved']) {
    await assert.rejects(() => env.jobs.transition(job.id, to, {}), (e) => e.code === 'CONFLICT', `approved→${to}`)
  }
  await env.jobs.transition(job.id, 'running', {})
  for (const to of ['approved', 'pending', 'rejected', 'expired', 'running']) {
    await assert.rejects(() => env.jobs.transition(job.id, to, {}), (e) => e.code === 'CONFLICT', `running→${to}`)
  }
  await assert.rejects(() => env.jobs.transition(job.id, 'bogus', {}), (e) => e.code === 'INVALID_INPUT')
  await assert.rejects(() => env.jobs.transition('job_missing', 'done', {}), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(() => env.jobs.approve(OWNER, 'job_missing'), (e) => e.code === 'NOT_FOUND')
  await assert.rejects(() => env.jobs.reject(OWNER, 'job_missing'), (e) => e.code === 'NOT_FOUND')
  assert.equal(env.jobs.get('job_missing'), null)
  // transition 的 patch 不能篡改身份/对象/幂等键
  const done = await env.jobs.transition(job.id, 'done', { state: 'pending', id: 'hacked', action: 'like', target: { site: 'douyin' }, idempotencyKey: 'x', receipt: { id: 'r-9' } })
  assert.equal(done.state, 'done')
  assert.equal(done.id, job.id)
  assert.equal(done.action, 'comment')
  assert.equal(done.target.bvid, 'BV1xx4114111')
  assert.equal(done.idempotencyKey, 'key-comment-1')
  assert.equal(done.receipt.id, 'r-9')
})

test('过期：过期单不可批准/拒绝，自动落 expired；expireDue 同时处理 pending/approved 并返回数量', async () => {
  const env = await makeEnv()
  const j1 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e1' })))
  const j2 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e2' })))
  await env.jobs.approve(OWNER, j2.id)
  const j3 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e3', ttlSeconds: 3600 })))
  const ja = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e4' })))
  await env.jobs.approve(OWNER, ja.id)
  await env.jobs.transition(ja.id, 'running', {})

  env.clock.advance(601 * 1000)
  // 已过期的 pending 单批准：抛 EXPIRED，同时状态落 expired
  await assert.rejects(() => env.jobs.approve(OWNER, j1.id), (e) => e.code === 'EXPIRED')
  assert.equal(env.jobs.get(j1.id).state, 'expired')
  const expiredEvent = env.events.filter((e) => e.name === 'job.expired' && e.payload.job.id === j1.id)
  assert.equal(expiredEvent.length, 1)

  const n = await env.jobs.expireDue()
  assert.equal(n, 1) // 只有 j2（approved 过期）；ja 在 running 不处理；j3 未过期
  assert.equal(env.jobs.get(j2.id).state, 'expired')
  assert.equal(env.jobs.get(j3.id).state, 'pending')
  assert.equal(env.jobs.get(ja.id).state, 'running')
  assert.equal(await env.jobs.expireDue(), 0)
  await assert.rejects(() => env.jobs.reject(OWNER, j2.id), (e) => e.code === 'CONFLICT')

  // 未到期的 pending 单在过期后 transition 到 running（若曾 approved）也按过期拒绝
  env.clock.advance(3601 * 1000)
  assert.equal(await env.jobs.expireDue(), 1) // j3 到期
  assert.equal(env.jobs.get(j3.id).state, 'expired')
  const j4 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e5', ttlSeconds: 10 })))
  await env.jobs.approve(OWNER, j4.id)
  env.clock.advance(11 * 1000)
  await assert.rejects(() => env.jobs.transition(j4.id, 'running', {}), (e) => e.code === 'EXPIRED')
  assert.equal(env.jobs.get(j4.id).state, 'expired')
  // 直接 expireDue(now) 可传时间
  const j5 = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'e6', ttlSeconds: 10 })))
  assert.equal(await env.jobs.expireDue(env.clock.now() + 20 * 1000), 1)
  assert.equal(env.jobs.get(j5.id).state, 'expired')
})

test('TTL 与输入校验：非法入参抛 INVALID_INPUT 且不落库；ttl 上限 86400 秒', async () => {
  const env = await makeEnv()
  const bad = [
    null,
    {},
    { ...createInput(commentIntent()), action: 'bad action!' },
    { ...createInput(commentIntent()), actor: null },
    { ...createInput(commentIntent()), actor: { role: 'member' } },
    { ...createInput(commentIntent()), target: null },
    { ...createInput(commentIntent()), target: 'x' },
    { ...createInput(commentIntent()), payload: { text: 'x'.repeat(20000) } },
    { ...createInput(commentIntent()), payload: ['not-object'] },
    { ...createInput(commentIntent()), idempotencyKey: 'k'.repeat(300) },
    { ...createInput(commentIntent()), ttlSeconds: 0 },
    { ...createInput(commentIntent()), ttlSeconds: 'abc' },
  ]
  for (const input of bad) {
    await assert.rejects(() => env.jobs.create(input), (e) => e.code === 'INVALID_INPUT')
  }
  assert.equal(Object.keys(env.store.snapshot().jobs).length, 0)
  assert.equal(env.events.length, 0)

  const long = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'ttl-long', ttlSeconds: 9999999 })))
  assert.equal(long.expiresAt - long.createdAt, 86400 * 1000)
  const quick = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'ttl-short', ttlSeconds: 30 })))
  assert.equal(quick.expiresAt - quick.createdAt, 30 * 1000)
  // 缺省 idempotencyKey 用 stableKey(action, target, accountRef, origin) 推导
  const noKey = createInput(commentIntent())
  delete noKey.idempotencyKey
  const d1 = await env.jobs.create(noKey)
  const d2 = await env.jobs.create({ ...noKey })
  assert.equal(d1.id, d2.id)
  assert.equal(d1.idempotencyKey.length, 64)
})

test('openDirect：建 running 账本（auto:true）并可直接落终态；同 key 返回 existing 不重复建', async () => {
  const env = await makeEnv()
  const input = createInput(commentIntent({ action: 'dmReply', idempotencyKey: 'direct-1' }))
  const a = await env.jobs.openDirect(input)
  assert.equal(a.existing, false)
  assert.equal(a.job.state, 'running')
  assert.equal(a.job.auto, true)
  assert.equal(a.job.startedAt, env.clock.now())
  assert.equal(a.job.approvedAt, env.clock.now())
  assert.ok(env.events.some((e) => e.name === 'job.running' && e.payload.job.id === a.job.id))

  const b = await env.jobs.openDirect({ ...input, target: { ...input.target, bvid: 'BVother' } })
  assert.equal(b.existing, true)
  assert.equal(b.job.id, a.job.id)
  assert.equal(Object.keys(env.store.snapshot().jobs).length, 1)

  const done = await env.jobs.transition(a.job.id, 'done', { receipt: { id: 'msg-1' } })
  assert.equal(done.state, 'done')
  assert.equal(env.jobs.findByIdempotency('direct-1').state, 'done')
  assert.ok(env.events.some((e) => e.name === 'job.done'))
})

test('审计脱敏：记录不含评论原文，只带状态/单号/对象摘要', async () => {
  const env = await makeEnv()
  const secret = '秘密评论内容XYZ不要进审计'
  const job = await env.jobs.create(createInput(commentIntent({ payload: { text: secret } })))
  await env.jobs.approve(OWNER, job.id)
  await env.jobs.transition(job.id, 'running', {})
  await env.jobs.transition(job.id, 'done', { receipt: { id: 'rpid-1' } })
  const text = JSON.stringify(env.audits)
  assert.equal(text.includes(secret), false)
  assert.ok(env.audits.some((a) => a.event === 'job.created' && a.jobId === job.id))
  assert.ok(env.audits.some((a) => a.event === 'job.done' && a.receiptId === 'rpid-1'))
  // 落盘 fish.json 里 jobs 子键齐全，且没有任何凭据字段
  const db = JSON.parse(await (await import('node:fs/promises')).readFile(env.file, 'utf8'))
  assert.equal(db.jobs[job.id].state, 'done')
  assert.equal(db.jobs[job.id].receipt.id, 'rpid-1')
  assert.ok(!/cookie|token|sessdata/i.test(JSON.stringify(db.jobs)))
})

test('N3 入盘/事件/审计/回显都脱敏，执行仍用 exec 原文；exec 不出现在事件里', async () => {
  const bili = makeWriter({ comment: { ok: true, receipt: { id: 'rpid-n3' } } })
  const env = await makeEnv({ writers: { bili } })
  env.openAll()
  const secretText = '评论 token=abc123 电话 13800138000 正常文字'
  const secretUrl = 'https://www.bilibili.com/video/BV1xx4114111?token=abc123'
  const target = { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', url: secretUrl }
  const intent = commentIntent({ payload: { text: secretText }, target, idempotencyKey: 'n3-1' })
  const job = await env.jobs.create(createInput(intent))

  // 落盘只存可展示版；原文放进 exec 供执行。
  const stored = env.store.snapshot().jobs[job.id]
  assert.equal(stored.payload.text.includes('abc123'), false)
  assert.equal(stored.payload.text.includes('13800138000'), false)
  assert.ok(stored.payload.text.includes('正常文字'))
  assert.equal(stored.target.url.includes('abc123'), false)
  assert.equal(stored.exec.payload.text, secretText)
  // exec.targetUrl 只留执行必需的部分：敏感查询参数（这里被掩的 abc123）不再整段落盘，bvid 路径保留。
  assert.equal(stored.exec.targetUrl.includes('abc123'), false)
  assert.ok(stored.exec.targetUrl.startsWith('https://www.bilibili.com/video/BV1xx4114111'), stored.exec.targetUrl)

  // 事件里只有脱敏视图，且不暴露 exec。
  const eventJob = env.events.find((e) => e.name === 'job.created').payload.job
  assert.equal(JSON.stringify(eventJob).includes('abc123'), false)
  assert.equal(JSON.stringify(eventJob).includes('exec'), false)
  assert.equal(JSON.stringify(env.audits).includes('abc123'), false)

  // 对外读取口只给脱敏视图；执行链路用 getForExecution 取原文（网关 sameData / approve.mjs 构造 intent 都靠它）。
  const pub = env.jobs.get(job.id)
  assert.equal(pub.payload.text.includes('abc123'), false)
  assert.equal(pub.exec, undefined)
  const internal = env.jobs.getForExecution(job.id)
  assert.equal(internal.payload.text, secretText)
  assert.equal(internal.target.url.includes('abc123'), false)
  assert.equal(internal.exec, undefined)

  // 逐条批准后仍把原文交给执行器（F4：执行用审批单冻结的 target，敏感查询参数按 exec 视图去掉）。
  const approved = await env.jobs.approve(OWNER, job.id)
  assert.equal(approved.payload.text.includes('abc123'), false)
  const r = await env.gateway.execute({ ...intent, approvalId: job.id })
  assert.equal(r.status, 'done', JSON.stringify(r.reason || r))
  assert.equal(bili.calls.length, 1)
  assert.equal(bili.calls[0].intent.payload.text, secretText)
  assert.equal(bili.calls[0].intent.target.bvid, 'BV1xx4114111')
  assert.equal(bili.calls[0].intent.target.url.includes('abc123'), false)
  const doneEvent = env.events.find((e) => e.name === 'job.done').payload.job
  assert.equal(doneEvent.payload.text.includes('abc123'), false)
  assert.equal(JSON.stringify(doneEvent).includes('exec'), false)
})

test('骨架契约保留：createJobs({}) 与 createGateway({}).execute({}) 抛 NOT_IMPLEMENTED', async () => {
  const jobs = createJobs({})
  assert.throws(() => jobs.get('x'), (e) => e.code === 'NOT_IMPLEMENTED')
  await assert.rejects(() => jobs.create({}), (e) => e.code === 'NOT_IMPLEMENTED')
  const gateway = createGateway({})
  await assert.rejects(() => gateway.execute({}), (e) => e.code === 'NOT_IMPLEMENTED')
})

test('持久化：同一 fish.json 重新打开后 job 仍在（状态/回执不丢）', async () => {
  const env = await makeEnv()
  const job = await env.jobs.create(createInput(commentIntent()))
  await env.jobs.approve(OWNER, job.id)
  await env.jobs.transition(job.id, 'running', {})
  await env.jobs.transition(job.id, 'done', { receipt: { id: 'rpid-77' } })
  const { openStore } = await import('../lib/store/index.mjs')
  const reopened = openStore({ file: env.file, clock: env.clock })
  await reopened.load()
  const jobs2 = createJobs({ store: reopened, clock: env.clock })
  assert.equal(jobs2.get(job.id).state, 'done')
  assert.equal(jobs2.get(job.id).receipt.id, 'rpid-77')
  assert.equal(jobs2.findByIdempotency('key-comment-1').id, job.id)
})

test('fix10 V9-1：64 位十六进制幂等键不被脱敏改写——重复 create 去重、重启后 findByIdempotency 命中', async () => {
  const env = await makeEnv()
  const hexKey = 'a3f9c2d4e5b6789012ab34cd56ef7890a3f9c2d4e5b6789012ab34cd56ef7890'
  const intent = commentIntent({ idempotencyKey: hexKey })
  const job = await env.jobs.create(createInput(intent))
  assert.equal(job.idempotencyKey, hexKey, '幂等键原样落单')
  assert.deepEqual(job.keys, [hexKey], 'keys 数组原样')
  const again = await env.jobs.create(createInput(intent))
  assert.equal(again.id, job.id, '同 64-hex 键去重')
  const { openStore } = await import('../lib/store/index.mjs')
  const reopened = openStore({ file: env.file, clock: env.clock })
  await reopened.load()
  const jobs2 = createJobs({ store: reopened, clock: env.clock })
  assert.equal(jobs2.findByIdempotency(hexKey).id, job.id, '重启后仍按 64-hex 键命中')
  assert.equal(jobs2.get(job.id).idempotencyKey, hexKey, '重启后键原样')
})

test('R1 exec 不泄漏：创建/读取/列表/审批/迁移/openDirect/事件全都不带 exec 原文', async () => {
  const env = await makeEnv()
  const secretText = '这条评论里有手机号 13800138000 和密码 {{SECRET_w4q2kxbn}}'
  const intent = commentIntent({ payload: { text: secretText }, idempotencyKey: 'r1-leak' })
  const job = await env.jobs.create(createInput(intent))
  const noExec = (label, value) => {
    assert.equal(value.exec, undefined, label + '：不得带 exec')
    assert.equal(JSON.stringify(value).includes('exec'), false, label + '：JSON 里也不得有 exec 字段')
    assert.equal(JSON.stringify(value).includes('13800138000'), false, label + '：不得带原文手机号')
    assert.equal(JSON.stringify(value).includes('hunter2'), false, label + '：不得带原文口令')
  }
  noExec('create 返回', job)
  noExec('get', env.jobs.get(job.id))
  noExec('listPending', env.jobs.listPending(OWNER)[0])
  noExec('listForActor', env.jobs.listForActor(MEMBER).find((row) => row.id === job.id))
  noExec('findByIdempotency', env.jobs.findByIdempotency('r1-leak'))
  noExec('approve 返回', await env.jobs.approve(OWNER, job.id))
  noExec('transition 返回', await env.jobs.transition(job.id, 'running', { requestId: 'req-r1' }))
  noExec('transition 终态', await env.jobs.transition(job.id, 'failed', { reason: { code: 'X', message: '测试' } }))
  for (const event of env.events) noExec('事件 ' + event.name, event.payload.job)

  // 落盘也没有原文（exec 只留执行所需，正文原文以 exec.payload 存在于库内，但展示字段是掩码）。
  const raw = JSON.parse(await (await import('node:fs/promises')).readFile(env.file, 'utf8'))
  const row = raw.jobs[job.id]
  assert.equal(row.payload.text.includes('13800138000'), false, '落盘展示字段必须是掩码')
  assert.equal(row.payload.text.includes('***'), true)
  assert.equal(row.exec.payload.text, secretText, 'exec 里保留执行用原文')
  assert.equal(row.exec.masked, true, 'exec 带 masked 标记，方便执行前校验')

  // 无敏感内容时不生成 exec（兼容旧数据、避免无谓复制）。
  const plain = await env.jobs.create(createInput(commentIntent({ payload: { text: '普通评论' }, idempotencyKey: 'r1-plain' })))
  assert.equal(plain.exec, undefined)
  const plainRow = JSON.parse(await (await import('node:fs/promises')).readFile(env.file, 'utf8')).jobs[plain.id]
  assert.equal(plainRow.exec, undefined)
})

test('R1 别名：payload.message 展示时掩码、exec 留原文（执行器读 text ?? content ?? message）', async () => {
  const env = await makeEnv()
  const secret = '私信内容带手机号 13800138000'
  const job = await env.jobs.openDirect({
    actor: OWNER,
    origin: { platform: 'qq', kind: 'private', chatId: '90001', senderId: '90001' },
    action: 'dmReply',
    target: { site: 'bili', kind: 'dm', url: 'https://message.bilibili.com/#/whisper/mid90001' },
    payload: { message: secret },
    idempotencyKey: 'r1-message',
  })
  const pub = env.jobs.get(job.job.id)
  assert.equal(pub.payload.message.includes('13800138000'), false)
  assert.equal(pub.payload.message.includes('***'), true)
  assert.equal(pub.exec, undefined)
  const internal = env.jobs.getForExecution(job.job.id)
  assert.equal(internal.payload.message, secret)
  const running = env.events.find((e) => e.name === 'job.running')
  assert.ok(running, 'openDirect 发 job.running')
  assert.equal(running.payload.job.exec, undefined)
  assert.equal(running.payload.job.payload.message.includes('13800138000'), false)
})

test('O1 启动收口：approved 无 lastAttempt / running → unknown(RESTART_UNCERTAIN)，幂等不重复', async () => {
  const env = await makeEnv()
  const approvedJob = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'o1-a' })))
  await env.jobs.approve(OWNER, approvedJob.id)
  const runningJob = await env.jobs.openDirect({
    actor: OWNER,
    origin: { platform: 'qq', kind: 'private', chatId: '90001', senderId: '90001' },
    action: 'dmReply',
    target: { site: 'bili', kind: 'dm', url: 'https://message.bilibili.com/#/whisper/mid90001' },
    payload: { text: '谢谢' },
    idempotencyKey: 'o1-b',
  })
  // 已批准 + 有过 blocked 尝试的单不算半路（可重试），不该被收口。
  const retriedJob = await env.jobs.create(createInput(commentIntent({ idempotencyKey: 'o1-c' })))
  await env.jobs.approve(OWNER, retriedJob.id)
  await env.jobs.recordAttempt(retriedJob.id, { status: 'blocked', code: 'WRITE_DISABLED', message: '开关没开' })

  const before = env.audits.length
  const out = await env.jobs.recoverStale()
  assert.equal(out.already, false)
  assert.deepEqual(out.recovered.map((row) => row.id).sort(), [approvedJob.id, runningJob.job.id].sort())
  assert.equal(out.recovered.find((row) => row.id === approvedJob.id).from, 'approved')
  assert.equal(out.recovered.find((row) => row.id === runningJob.job.id).from, 'running')

  for (const id of [approvedJob.id, runningJob.job.id]) {
    const job = env.jobs.get(id)
    assert.equal(job.state, 'unknown')
    assert.equal(job.reason.code, 'RESTART_UNCERTAIN')
    assert.equal(job.finishedAt, env.clock.now())
    assert.equal(job.lastAttempt, undefined, '收口不伪造执行尝试')
  }
  assert.equal(env.jobs.get(retriedJob.id).state, 'approved', '有 blocked 尝试的单保留可重试')
  assert.ok(env.events.filter((e) => e.name === 'job.unknown').length >= 2)
  assert.ok(env.audits.slice(before).some((a) => a.event === 'job.restart_recovered' && a.code === 'RESTART_UNCERTAIN'))

  const again = await env.jobs.recoverStale()
  assert.equal(again.already, true)
  assert.equal(again.recovered.length, 0, '同一进程重复调用不再收口')
})

test('B1 深度脱敏：任意字段名/任意深度的字符串叶子都不原文落盘或进事件，exec 只收执行字段', async () => {
  const env = await makeEnv()
  const phone = '13900139000'
  const token = '{{SECRET_b1deep}}'
  const body = '这条评论要原样发出去'
  const payload = {
    text: body,
    x_note_1: { nested: { 联系人电话: `备用联系 ${phone}`, access_token: token } },
    some_list: [`盘外号码 ${phone}`, { deep: { deep_access_token: token } }],
    'weird-field': `随便写的号码 ${phone}`,
  }
  const intent = commentIntent({ payload, idempotencyKey: 'b1-deep' })
  const job = await env.jobs.create(createInput(intent))
  const readRow = async () => JSON.parse(await (await import('node:fs/promises')).readFile(env.file, 'utf8')).jobs[job.id]
  const row = await readRow()
  assert.equal(row.exec, undefined, '只有非执行字段被打码时不生成 exec（执行器根本不读它们）')
  const rawJson = JSON.stringify(row)
  assert.equal(rawJson.includes(phone), false, 'fish.json 里不得出现随机字段里的手机号')
  assert.equal(rawJson.includes(token), false, 'fish.json 里不得出现随机字段里的 token')
  assert.equal(row.payload.text, body, '正文本身不含敏感内容时不必打码')

  // 正文确实需要原文才能执行：exec 只收执行字段，随机字段仍然不进 exec。
  const bodySecret = `正文本身带手机号 ${phone}`
  const job2 = await env.jobs.create(createInput(commentIntent({ payload: { text: bodySecret, x_note_1: { nested_token: token } }, idempotencyKey: 'b1-deep-2' })))
  const row2 = JSON.parse(await (await import('node:fs/promises')).readFile(env.file, 'utf8')).jobs[job2.id]
  assert.equal(row2.exec.payload.text, bodySecret, '执行正文仍在 exec')
  assert.equal(row2.exec.payload.x_note_1, undefined, '非执行字段不进 exec')
  assert.equal(JSON.stringify(row2).includes(token), false, '随机字段的 token 不进 fish.json')
  assert.equal(row2.payload.text.includes(phone), false, '展示面正文打码')
  assert.equal(env.jobs.get(job2.id).masked, true)

  await env.jobs.approve(OWNER, job.id)
  const surfaces = [
    job,
    await env.jobs.get(job.id),
    env.jobs.listPending(OWNER)[0],
    env.jobs.listForActor(MEMBER).find((r) => r.id === job.id),
    env.jobs.findByIdempotency('b1-deep'),
    await env.jobs.approve(OWNER, job.id).catch(() => null),
    ...env.events.map((e) => e.payload.job),
    ...env.audits,
  ]
  for (const surface of surfaces) {
    const s = JSON.stringify(surface)
    assert.equal(s.includes(phone), false)
    assert.equal(s.includes(token), false)
    assert.equal(s.includes('"exec"'), false)
  }
  const internal = env.jobs.getForExecution(job.id)
  assert.equal(internal.payload.text, body)
})

test('B1/B4 执行原文完整性只看结构：exec 半丢/全丢 → originalMissing；正文自带 *** 不算缺失', async () => {
  const env = await makeEnv()
  const secret = '评论带手机号 13800138000，正文里我自己写了 ***'
  const job = await env.jobs.create(createInput(commentIntent({ payload: { text: secret }, idempotencyKey: 'b4-jobs' })))
  assert.equal(env.jobs.getForExecution(job.id).originalMissing, false)
  assert.equal(env.jobs.getForExecution(job.id).payload.text, secret)
  // 只搬走掩码字段、把 exec 里的 payload 弄丢（模拟迁移只保留展示面）
  await env.store.transact((db) => { delete db.jobs[job.id].exec.payload })
  const half = env.jobs.getForExecution(job.id)
  assert.equal(half.originalMissing, true)
  assert.equal(half.payload.text.includes('13800138000'), false)
  await env.store.transact((db) => { delete db.jobs[job.id].exec })
  assert.equal(env.jobs.getForExecution(job.id).originalMissing, true)

  // 正文本来就只有 ***、没有需要打码的内容：不是原文缺失
  const plain = await env.jobs.create(createInput(commentIntent({ payload: { text: '***好耶' }, idempotencyKey: 'b4-plain' })))
  // F8：masked 三态显式落盘（false 表示没有需要保密的执行原文），新单另带 schemaVersion。
  assert.equal(env.jobs.get(plain.id).masked, false)
  assert.equal(env.jobs.get(plain.id).schemaVersion, 2)
  assert.equal(env.jobs.getForExecution(plain.id).originalMissing, false)
  assert.equal(env.jobs.getForExecution(plain.id).legacy, false)
  assert.equal(env.jobs.getForExecution(plain.id).payload.text, '***好耶')
})

test('B5 启动收口：approved + 不可重试的 lastAttempt（failed/rejected）→ failed(EXEC_NOT_SENT)，blocked 仍可重试', async () => {
  const env = await makeEnv()
  const mk = async (key, attempt) => {
    const j = await env.jobs.create(createInput(commentIntent({ idempotencyKey: key })))
    await env.jobs.approve(OWNER, j.id)
    await env.jobs.recordAttempt(j.id, attempt)
    return j.id
  }
  const failedId = await mk('b5-failed', { status: 'failed', code: 'INVALID_INPUT', message: '目标非法' })
  const rejectedId = await mk('b5-rejected', { status: 'rejected', code: 'INVALID_INPUT', message: '参数不对' })
  const blockedId = await mk('b5-blocked', { status: 'blocked', code: 'WRITE_DISABLED', message: '开关没开' })
  const out = await env.jobs.recoverStale()
  assert.deepEqual(out.recovered.map((r) => r.id).sort(), [failedId, rejectedId].sort())
  assert.equal(env.jobs.get(failedId).state, 'failed')
  assert.equal(env.jobs.get(failedId).reason.code, 'INVALID_INPUT')
  assert.equal(env.jobs.get(rejectedId).state, 'failed')
  assert.equal(env.jobs.get(blockedId).state, 'approved', '可重试的 blocked 单保留')
  assert.ok(env.events.some((e) => e.name === 'job.failed' && e.payload.job.id === failedId))
})

test('F9 exec.target 只保执行字段：展示字段（note）不进 exec，chatId 等执行标识保留', async () => {
  const env = await makeEnv()
  const target = { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', chatId: '123456789012', note: '备注里也有 13800138000' }
  const job = await env.jobs.create(createInput(commentIntent({ target, idempotencyKey: 'f9-1' })))
  const stored = env.store.snapshot().jobs[job.id]
  assert.equal(stored.target.note.includes('13800138000'), false, '落盘展示面照旧打码')
  assert.equal(stored.exec.target.note, undefined, '展示字段不进 exec')
  assert.equal(stored.exec.target.chatId, '123456789012', '执行标识保留')
  assert.equal(stored.exec.target.bvid, 'BV1xx4114111')
  const internal = env.jobs.getForExecution(job.id)
  assert.equal(internal.target.note, undefined)
  assert.equal(internal.target.chatId, '123456789012')
})

test('fix9 V8-3 QQ actor ID 字段（假 QQ 号）落盘不掩、listForActor 能查到自己的单；自由文本手机仍掩', async () => {
  const env = await makeEnv()
  const qqid = '13800138000'
  const gid = '1234567890'
  const actor = { platform: 'qq', userId: qqid, owner: false, role: 'member', authority: 1, groupId: gid }
  const job = await env.jobs.create(createInput(commentIntent({
    actor,
    origin: { platform: 'qq', kind: 'group', chatId: qqid, senderId: qqid },
    payload: { text: '联系我 ' + qqid + ' 看这个视频' },
    idempotencyKey: 'key-qq-fix9',
  })))
  assert.equal(job.actor.userId, qqid, '创建返回 actor.userId 保留假 QQ 号')
  assert.equal(job.actor.groupId, gid)
  assert.equal(JSON.stringify(job.payload).includes(qqid), false, '自由文本手机号仍掩')
  assert.ok(job.payload.text.includes('***'))
  const listed = env.jobs.listForActor({ platform: 'qq', userId: qqid })
  assert.equal(listed.some((j) => j.id === job.id), true, 'QQ 假号可按 actor 列出自己的申请单')
  assert.equal(listed.find((j) => j.id === job.id).actor.userId, qqid)
  const disk = JSON.parse(readFileSync(env.file, 'utf8'))
  assert.equal(disk.jobs[job.id].actor.userId, qqid, '落盘 actor.userId 不得被掩')
  assert.equal(JSON.stringify(disk.jobs[job.id].payload).includes(qqid), false, '落盘展示 payload 自由文本仍掩')
  assert.equal(env.jobs.listForActor({ platform: 'qq', userId: '13800138001' }).length, 0, '别的号查不到')
  assert.equal(env.jobs.listForActor({ platform: 'bili', userId: qqid }).length, 0, '平台不匹配查不到')
})
