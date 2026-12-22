/**
 * W2 审计离线验收（lib/audit）：覆盖 workplan W2 离线验收清单 5–7。
 * 全部使用 tempDir()，不触碰真实数据目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { createAudit, redact, MASK, AUDIT_FILE, DEFAULT_MAX_EVENTS } from '../lib/audit/index.mjs'
import { FishError, ERROR_CODES } from '../lib/core/errors.mjs'
import { fakeClock, tempDir } from './helpers/fakes.mjs'

const isPosix = process.platform !== 'win32'
const tmpFilesIn = (dir) => readdirSync(dir).filter((name) => name.endsWith('.tmp'))
const linesOf = (file) => readFileSync(file, 'utf8').split('\n').filter((line) => line.trim() !== '')
const readEvents = (file) => linesOf(file).map((line) => JSON.parse(line))

const SECRETS = [
  'secret-sess-123', 'secret-jct-456', 'abc.def.ghi', 'sk-supersecret123',
  '13812345678', '13900001111', 'a.b+c@example.com', 'apikey-secret-xyz',
  'secret-cookie-xyz', 'other-sess', 'other-jct',
]
const assertNoSecrets = (text, where) => {
  for (const secret of SECRETS) assert.equal(String(text).includes(secret), false, `${where} 不得包含秘密 ${secret}`)
}

test('redact 字符串：cookie/SESSDATA/bili_jct/Authorization/Bearer/sk-/手机号/邮箱/apiKey 都被替换', () => {
  assert.equal(DEFAULT_MAX_EVENTS, 2000)
  assert.equal(typeof redact, 'function')

  const s1 = redact('SESSDATA=secret-sess-123; bili_jct=secret-jct-456; DedeUserID=10086')
  assertNoSecrets(s1, 'cookie 串')
  assert.equal(s1.includes(MASK), true)
  assert.equal(s1.includes('DedeUserID'), true, '保留字段名便于排查')
  assert.equal(s1.includes('10086'), false)

  const s2 = redact('Authorization: Bearer abc.def.ghi')
  assertNoSecrets(s2, 'Authorization')
  assert.equal(s2.includes(MASK), true)

  const s3 = redact('Authorization: Basic dXNlcjpwYXNz')
  assert.equal(s3.includes('dXNlcjpwYXNz'), false)
  assert.equal(s3.includes(MASK), true)

  const s4 = redact('请求头里带 Bearer abc.def.ghi 和 sk-supersecret123')
  assertNoSecrets(s4, 'Bearer/sk')
  assert.equal(s4.includes('Bearer'), true)

  const s5 = redact('联系 13812345678 或 +86 13900001111，邮箱 a.b+c@example.com')
  assertNoSecrets(s5, '手机号邮箱')
  assert.equal(s5.split(MASK).length - 1 >= 3, true)

  const s6 = redact('cookie=secret-cookie-xyz')
  assert.equal(s6.includes('secret-cookie-xyz'), false)
  assert.equal(s6.includes(MASK), true)

  const s7 = redact('apiKey=apikey-secret-xyz')
  assert.equal(s7.includes('apikey-secret-xyz'), false)
  assert.equal(s7.includes(MASK), true)

  // 普通文本不被误伤。
  assert.equal(redact('今天天气很好，没有任何秘密。'), '今天天气很好，没有任何秘密。')
  assert.equal(redact(''), '')
  assert.equal(redact('视频 BV1xx411c7mD 时长 03:21'), '视频 BV1xx411c7mD 时长 03:21')
  // 重复脱敏幂等。
  const twice = redact(s1)
  assert.equal(twice, s1)
})

test('redact 递归：嵌套对象/数组里的秘密替换，结构与非敏感值保留，不改入参，循环引用安全', () => {
  const raw = {
    cookie: 'SESSDATA=secret-sess-123',
    nested: {
      headers: { Authorization: 'Bearer abc.def.ghi', 'X-Note': 'ok', Cookie: 'a=1; b=2' },
      token: 'abc.def.ghi',
      bili_jct: 'secret-jct-456',
      list: [
        'sk-supersecret123', '13812345678', 'a.b+c@example.com',
        { SESSDATA: 'secret-sess-123', inner: 'SESSDATA=other-sess; bili_jct=other-jct' },
      ],
      deep: { deeper: { email: 'a.b+c@example.com', phone: '13900001111', keep: '保留' } },
    },
    note: 'email a.b+c@example.com, phone 13812345678, cookie=secret-cookie-xyz, key sk-supersecret123',
    count: 3, ok: true, nothing: null,
  }
  const out = raw && redact(raw)
  const text = JSON.stringify(out)
  assertNoSecrets(text, '嵌套 redact')
  assert.equal(out.cookie, MASK)
  assert.equal(out.nested.headers.Authorization, MASK)
  assert.equal(out.nested.headers.Cookie, MASK)
  assert.equal(out.nested.headers['X-Note'], 'ok', '非敏感字段原样保留')
  assert.equal(out.nested.token, MASK)
  assert.equal(out.nested.bili_jct, MASK)
  assert.equal(out.nested.list[0], MASK)
  assert.equal(out.nested.list[1], MASK)
  assert.equal(out.nested.list[2], MASK)
  assert.equal(out.nested.list[3].SESSDATA, MASK)
  assert.equal(out.nested.list[3].inner.includes('other-sess'), false)
  assert.equal(out.nested.list[3].inner.includes(MASK), true)
  assert.equal(out.nested.deep.deeper.email, MASK)
  assert.equal(out.nested.deep.deeper.phone, MASK)
  assert.equal(out.nested.deep.deeper.keep, '保留')
  assert.equal(out.count, 3)
  assert.equal(out.ok, true)
  assert.equal(out.nothing, null)
  assert.equal(out.note.includes(MASK), true)
  assert.deepEqual(Object.keys(out), Object.keys(raw), '对象键集合不变')
  assert.equal(raw.cookie, 'SESSDATA=secret-sess-123', '不得修改入参')
  assert.equal(raw.nested.token, 'abc.def.ghi')

  // 循环引用不爆栈。
  const cyclic = { a: 1 }
  cyclic.self = cyclic
  const red = redact(cyclic)
  assert.equal(red.a, 1)
  assert.equal(red.self, '[循环引用]')
  // 非 JSON 值安全处理。
  assert.equal(redact(undefined), undefined)
  assert.equal(redact(12), 12)
  assert.equal(redact(true), true)
})

test('record：追加 audit.ndjson（单行 JSON，含 at/event 等字段），落盘与返回值均脱敏，0600', async () => {
  const dir = tempDir()
  const file = join(dir, AUDIT_FILE)
  const clock = fakeClock(100_000)
  const audit = createAudit({ dir, clock })
  assert.equal(existsSync(file), false, '构造期不建文件')

  const input = {
    event: 'gateway.done',
    actor: 'owner:10001',
    action: 'comment',
    code: 'OK',
    target: 'BV1xx411c7mD',
    requestId: 'req-1',
    durationMs: 321,
    details: {
      cookie: 'SESSDATA=secret-sess-123',
      note: '联系 13812345678 / a.b+c@example.com, Authorization: Bearer abc.def.ghi',
      list: ['sk-supersecret123', 'bili_jct=secret-jct-456', 'apiKey=apikey-secret-xyz'],
    },
  }
  const ret = await audit.record(input)
  assert.equal(existsSync(file), true)
  assert.equal(ret.at, 100_000)
  assert.equal(ret.event, 'gateway.done')
  assert.equal(ret.actor, 'owner:10001')
  assert.equal(ret.action, 'comment')
  assert.equal(ret.code, 'OK')
  assert.equal(ret.target, 'BV1xx411c7mD')
  assert.equal(ret.requestId, 'req-1')
  assert.equal(ret.durationMs, 321)
  assert.equal(ret.details.cookie, MASK)
  assertNoSecrets(JSON.stringify(ret), 'record 返回值')

  const text = readFileSync(file, 'utf8')
  assert.equal(text.endsWith('\n'), true)
  assertNoSecrets(text, 'audit.ndjson')
  const lines = linesOf(file)
  assert.equal(lines.length, 1)
  const disk = JSON.parse(lines[0])
  assert.deepEqual(disk, ret, '磁盘内容即脱敏后的事件')
  for (const key of ['at', 'event', 'actor', 'action', 'code', 'target', 'requestId']) {
    assert.ok(Object.hasOwn(disk, key), `缺少字段 ${key}`)
  }
  assert.equal(disk.details.note.includes(MASK), true)
  assert.equal(disk.details.list[0], MASK)
  assert.equal(disk.details.list[1].includes('secret-jct-456'), false)
  assert.equal(disk.details.list[2].includes('apikey-secret-xyz'), false)
  assert.equal(input.details.cookie, 'SESSDATA=secret-sess-123', 'record 不改入参')
  if (isPosix) assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(tmpFilesIn(dir), [])

  // 时钟推进 + 显式 at。
  clock.advance(500)
  await audit.record({ event: 'job.created', requestId: 'req-2' })
  await audit.record({ event: 'job.approved', at: 123, requestId: 'req-3' })
  const all = readEvents(file)
  assert.equal(all.length, 3)
  assert.equal(all[1].at, 100_500)
  assert.equal(all[2].at, 123, '显式 at 原样保留')
  assert.equal(all[1].actor, undefined, '缺省可选字段不强塞')
})

test('record 入参校验：非对象/缺 event/空白 event 抛 FishError(INVALID_INPUT) 且不建文件', async () => {
  const dir = tempDir()
  const file = join(dir, AUDIT_FILE)
  const audit = createAudit({ dir, clock: fakeClock(1) })
  for (const bad of [null, undefined, 'x', 5, [], {}, { event: '' }, { event: '   ' }, { event: 12 }]) {
    await assert.rejects(() => audit.record(bad), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  }
  assert.equal(existsSync(file), false)
  assert.deepEqual(await audit.query(), [])
})

test('query：since/code/requestId/event/limit 与组合过滤正确，返回旧→新顺序、limit 取最近 N 条', async () => {
  const dir = tempDir()
  const file = join(dir, AUDIT_FILE)
  const clock = fakeClock(1_000_000)
  const audit = createAudit({ dir, clock })
  const t0 = clock.now()
  await audit.record({ event: 'job.created', code: 'OK', requestId: 'r1' })
  clock.advance(1000)
  await audit.record({ event: 'platform.call', code: 'RATE_LIMITED', requestId: 'r2', message: '慢一点' })
  clock.advance(1000)
  await audit.record({ event: 'platform.call', code: 'UNKNOWN_SENT', requestId: 'r2' })
  clock.advance(1000)
  await audit.record({ event: 'job.done', code: 'OK', requestId: 'r1' })
  const t3 = clock.now()

  const names = (list) => list.map((e) => e.event)
  assert.deepEqual(names(await audit.query()), ['job.created', 'platform.call', 'platform.call', 'job.done'])
  assert.deepEqual(await audit.query(), await audit.query({}), '无过滤=全部')
  assert.deepEqual(names(await audit.query({ since: t0 + 1000 })), ['platform.call', 'platform.call', 'job.done'])
  assert.deepEqual(names(await audit.query({ since: t0 + 2500 })), ['job.done'])
  assert.deepEqual(names(await audit.query({ since: t0 + 10_000 })), [])
  assert.deepEqual(names(await audit.query({ code: 'OK' })), ['job.created', 'job.done'])
  assert.deepEqual(names(await audit.query({ requestId: 'r2' })), ['platform.call', 'platform.call'])
  assert.deepEqual(names(await audit.query({ code: 'UNKNOWN_SENT', requestId: 'r2' })), ['platform.call'])
  assert.deepEqual(names(await audit.query({ code: 'UNKNOWN_SENT', requestId: 'r1' })), [])
  assert.deepEqual((await audit.query({ event: 'platform.call' })).length, 2)
  assert.deepEqual(names(await audit.query({ limit: 2 })), ['platform.call', 'job.done'], 'limit 取最近 2 条')
  assert.deepEqual(names(await audit.query({ code: 'OK', limit: 1 })), ['job.done'])
  assert.deepEqual(await audit.query({ limit: 0 }), [])
  assert.deepEqual(await audit.query({ code: 'NOPE' }), [])
  assert.deepEqual(names(await audit.query({ since: t0 + 1000, code: 'OK' })), ['job.done'])
  const limited = await audit.query({ limit: 2 })
  assert.equal(limited[limited.length - 1].at, t3)
  assert.equal(readEvents(file).length, 4, 'query 不修改文件')
})

test('exportDiagnostics：汇总最近事件与错误码计数，失败原因可读（限流/未登录/无回执），输出无秘密', async () => {
  const dir = tempDir()
  const clock = fakeClock(2_000_000)
  const audit = createAudit({ dir, clock })
  await audit.record({
    event: 'platform.call', code: 'RATE_LIMITED', requestId: 'r1', message: '又被限流了',
    details: { cookie: 'SESSDATA=secret-sess-123' },
  })
  clock.advance(10)
  await audit.record({
    event: 'platform.call', code: 'UNKNOWN_SENT', requestId: 'r2',
    message: '结果不明 cookie=SESSDATA=secret-sess-123 phone 13812345678',
  })
  clock.advance(10)
  await audit.record({ event: 'job.done', code: 'OK', requestId: 'r3' })
  clock.advance(10)
  await audit.record({ event: 'job.created', requestId: 'r4' })
  clock.advance(10)
  await audit.record({
    event: 'platform.call', code: 'BLOCKED', requestId: 'r5', message: '需要登录',
    email: 'a.b+c@example.com', details: { Authorization: 'Bearer abc.def.ghi', token: 'sk-supersecret123' },
  })
  clock.advance(10)
  await audit.record({ event: 'share.delivered' })

  const diag = await audit.exportDiagnostics()
  assert.equal(diag.generatedAt, clock.now())
  assert.equal(diag.summary.total, 6)
  assert.deepEqual(diag.summary.byCode, { RATE_LIMITED: 1, UNKNOWN_SENT: 1, OK: 1, BLOCKED: 1 })
  assert.deepEqual(diag.summary.byEvent, { 'platform.call': 3, 'job.done': 1, 'job.created': 1, 'share.delivered': 1 })
  assert.equal(diag.summary.app, null, '无 store 时 app 为 null')

  const failure = (code) => diag.summary.failures.find((f) => f.code === code)
  assert.equal(failure('OK'), undefined, '成功码不计入失败')
  assert.equal(diag.summary.failures.length, 3)
  assert.equal(failure('RATE_LIMITED').count, 1)
  assert.match(failure('RATE_LIMITED').reason, /限流/)
  assert.match(failure('UNKNOWN_SENT').reason, /结果不明/)
  assert.match(failure('UNKNOWN_SENT').reason, /不自动重试/)
  assert.match(failure('BLOCKED').reason, /登录|拦截/)
  assert.equal(typeof failure('RATE_LIMITED').reason, 'string')

  assert.equal(diag.recent.length, 6)
  assert.equal(diag.recent[0].event, 'share.delivered', 'recent 新→旧')
  assert.equal(diag.recent[diag.recent.length - 1].event, 'platform.call')

  const diagText = JSON.stringify(diag)
  assertNoSecrets(diagText, 'exportDiagnostics')
  assert.equal(diagText.includes('secret-jct-456'), false)
  assert.equal(diagText.includes(MASK), true)
  // 文件本身也未落盘秘密。
  assertNoSecrets(readFileSync(join(dir, AUDIT_FILE), 'utf8'), 'audit.ndjson')

  // store 提供应用信息；store.snapshot 抛错不影响诊断。
  const auditWithStore = createAudit({
    dir, clock,
    store: { snapshot: () => ({ version: 2, meta: { appVersion: '1.2.3', license: 'CC-BY-NC-SA-4.0' } }) },
  })
  const diag2 = await auditWithStore.exportDiagnostics()
  assert.deepEqual(diag2.summary.app, { version: '1.2.3', storeVersion: 2, license: 'CC-BY-NC-SA-4.0' })
  const auditBadStore = createAudit({ dir, clock, store: { snapshot: () => { throw new Error('boom') } } })
  const diag3 = await auditBadStore.exportDiagnostics()
  assert.equal(diag3.summary.total, 6)
  assert.equal(diag3.summary.app, null)
})

test('exportDiagnostics.recent 只保留最近 20 条（新→旧），summary.total 统计全部', async () => {
  const dir = tempDir()
  const clock = fakeClock(3_000_000)
  const audit = createAudit({ dir, clock })
  for (let i = 0; i < 25; i += 1) {
    clock.advance(1)
    await audit.record({ event: 'tick', code: i % 5 === 0 ? 'TIMEOUT' : 'OK', requestId: `r-${i}` })
  }
  const diag = await audit.exportDiagnostics()
  assert.equal(diag.summary.total, 25)
  assert.equal(diag.recent.length, 20)
  assert.equal(diag.recent[0].requestId, 'r-24')
  assert.equal(diag.recent[19].requestId, 'r-5')
  assert.equal(diag.summary.byCode.TIMEOUT, 5)
  const timeout = diag.summary.failures.find((f) => f.code === 'TIMEOUT')
  assert.match(timeout.reason, /超时/)
  assert.equal(timeout.count, 5)
})

test('容量上限：超过 maxEvents 只保留最新条目（文件与内存模式），不残留临时文件', async () => {
  const dir = tempDir()
  const clock = fakeClock(4_000_000)
  const audit = createAudit({ dir, clock, maxEvents: 3 })
  for (let i = 1; i <= 5; i += 1) {
    clock.advance(1)
    await audit.record({ event: 'e', requestId: `r${i}` })
  }
  const file = join(dir, AUDIT_FILE)
  const events = readEvents(file)
  assert.deepEqual(events.map((e) => e.requestId), ['r3', 'r4', 'r5'], '文件裁剪到最近 3 条')
  assert.deepEqual((await audit.query()).map((e) => e.requestId), ['r3', 'r4', 'r5'])
  assert.equal((await audit.exportDiagnostics()).summary.total, 3)
  assert.deepEqual(tmpFilesIn(dir), [])
  if (isPosix) assert.equal(statSync(file).mode & 0o777, 0o600)

  // 新实例以现有文件行数为准继续裁剪。
  const audit2 = createAudit({ dir, clock, maxEvents: 3 })
  clock.advance(1)
  await audit2.record({ event: 'e', requestId: 'r6' })
  assert.deepEqual(readEvents(file).map((e) => e.requestId), ['r4', 'r5', 'r6'])

  // 内存模式同样受上限约束。
  const mem = createAudit({ dir: null, clock, maxEvents: 3 })
  for (let i = 1; i <= 5; i += 1) await mem.record({ event: 'm', requestId: `m${i}` })
  assert.deepEqual((await mem.query()).map((e) => e.requestId), ['m3', 'm4', 'm5'])
  assert.equal((await mem.exportDiagnostics()).summary.total, 3)

  const defaultAudit = createAudit({ dir: null, clock })
  await defaultAudit.record({ event: 'x', cookie: 'SESSDATA=secret-sess-123' })
  const only = await defaultAudit.query()
  assert.equal(only.length, 1)
  assert.equal(only[0].cookie, MASK)
})

test('无 dir 的内存模式：record/query/exportDiagnostics 可用且脱敏，不建任何文件', async () => {
  const clock = fakeClock(5_000_000)
  const audit = createAudit({ clock })
  await audit.record({ event: 'a', code: 'WRITE_DISABLED', note: 'a.b+c@example.com' })
  clock.advance(10)
  await audit.record({ event: 'b', code: 'OK', note: '13812345678' })
  const all = await audit.query()
  assert.equal(all.length, 2)
  assert.equal(all[0].at, 5_000_000)
  assert.equal(all[1].at, 5_000_010)
  assert.deepEqual((await audit.query({ code: 'OK' })).map((e) => e.event), ['b'])
  assertNoSecrets(JSON.stringify(all), '内存审计')
  const diag = await audit.exportDiagnostics()
  assert.equal(diag.summary.total, 2)
  assert.match(diag.summary.failures[0].reason, /写开关未开启/)
  // 内存模式返回副本：调用方改查询结果不影响后续读取。
  all[0].event = 'hacked'
  assert.equal((await audit.query())[0].event, 'a')
  assert.equal(createAudit({}).redact('SESSDATA=secret-sess-123').includes('secret-sess-123'), false)
})

test('文件损坏行跳过、旧脏行读取时再次脱敏；并发 record 不丢行', async () => {
  const dir = tempDir()
  const file = join(dir, AUDIT_FILE)
  const clock = fakeClock(6_000_000)
  const audit = createAudit({ dir, clock })
  for (let i = 0; i < 10; i += 1) {
    await Promise.all([
      audit.record({ event: 'parallel', requestId: `p-${i}` }),
      audit.record({ event: 'parallel', requestId: `q-${i}` }),
    ])
  }
  const events = readEvents(file)
  assert.equal(events.length, 20)
  assert.equal(new Set(events.map((e) => e.requestId)).size, 20)

  // 手工写入坏行与未脱敏的旧行（模拟旧版本/外部写入）。
  appendFileSync(file, 'not-json-at-all\n')
  appendFileSync(file, JSON.stringify({ event: 'legacy', at: 1, cookie: 'SESSDATA=secret-cookie-xyz', note: 'a.b+c@example.com' }) + '\n')
  const list = await audit.query()
  assert.equal(list.length, 21, '坏行跳过，有效行全部返回')
  const legacy = list[list.length - 1]
  assert.equal(legacy.event, 'legacy')
  assert.equal(legacy.cookie, MASK)
  assert.equal(legacy.note, MASK)
  const diag = await audit.exportDiagnostics()
  assert.equal(diag.summary.total, 21)
  assert.equal(JSON.stringify(diag).includes('secret-cookie-xyz'), false)

  // event 名称本身含凭据也必须先脱敏再落盘/返回。
  const weird = await audit.record({ event: 'token=topsecret123', requestId: 'r-weird' })
  assert.equal(JSON.stringify(weird).includes('topsecret123'), false)
  assert.equal(weird.event.includes(MASK), true)
  assert.equal(readFileSync(file, 'utf8').includes('topsecret123'), false)
})

test('audit：键名掩码复用 redact（ticket/jct/sign/sess/auth），文本里的 QQ/本地路径/手机号落盘与读回已掩', async () => {
  const dir = tempDir()
  const file = join(dir, AUDIT_FILE)
  const clock = fakeClock(7_000_000)
  const audit = createAudit({ dir, clock })
  const dirty = 'token=abc123 SESSDATA=xyz789 Authorization: Bearer auth999 手机 13800138000 QQ 10001 路径 C:\\Users\\Alice\\secret\\x.json'
  const masked = 'token=*** SESSDATA=*** Authorization: *** 手机 *** QQ *** 路径 ***'
  const row = await audit.record({
    event: 'privacy.check', actor: 'owner:10001', target: 'BV1xx411c7mD', requestId: 'r-1',
    ticket: 'ticket-value', jct: 'jct-value', sign: 'sign-value', sess: 'sess-value', auth: 'auth-value',
    note: dirty, nested: { msg: dirty },
  })
  for (const key of ['ticket', 'jct', 'sign', 'sess', 'auth']) assert.equal(row[key], MASK, key + ' 键整值掩码')
  assert.equal(row.actor, 'owner:10001', '非敏感字段原样保留')
  assert.equal(row.target, 'BV1xx411c7mD')
  assert.equal(row.requestId, 'r-1')
  assert.equal(row.note, masked)
  assert.equal(row.nested.msg, masked)
  const onDisk = readFileSync(file, 'utf8')
  for (const secret of ['abc123', 'xyz789', 'auth999', '13800138000', 'QQ 10001', 'Alice', 'x.json', 'ticket-value', 'jct-value', 'sign-value', 'sess-value', 'auth-value']) {
    assert.equal(JSON.stringify(row).includes(secret), false, 'record 返回不应残留：' + secret)
    assert.equal(onDisk.includes(secret), false, 'audit.ndjson 不应残留：' + secret)
  }
  const readBack = (await audit.query()).at(-1)
  assert.equal(readBack.note, masked)
  assert.equal(readBack.nested.msg, masked)
  assert.equal(JSON.stringify(readBack).includes('13800138000'), false)
})
