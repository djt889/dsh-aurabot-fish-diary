/**
 * W2 存储离线验收（lib/store）：覆盖 workplan W2 离线验收清单 1–4、7 及并发/回滚/原子写/备份。
 * 全部使用 tempDir()，不触碰真实数据目录。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync,
} from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  openStore, emptyFishV2, migrateV1, FISH_STORE_VERSION, UPSTREAM_COMMIT,
} from '../lib/store/index.mjs'
import { FishError, ERROR_CODES } from '../lib/core/errors.mjs'
import { fakeClock, tempDir } from './helpers/fakes.mjs'

const fixtureFile = fileURLToPath(new URL('./fixtures/store/fish-v1-sample.json', import.meta.url))
const readFixture = () => JSON.parse(readFileSync(fixtureFile, 'utf8'))
const readDisk = (file) => JSON.parse(readFileSync(file, 'utf8'))
const tmpFilesIn = (dir) => readdirSync(dir).filter((name) => name.endsWith('.tmp'))
const isPosix = process.platform !== 'win32'
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('空/不存在/零字节 fish.json → 空 v2，load 与构造都不主动写盘', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock()
  const store = openStore({ file, clock, appVersion: '1.0.0' })
  assert.equal(existsSync(file), false, '构造期不碰磁盘')
  const expected = emptyFishV2(clock, { appVersion: '1.0.0' })

  const db = await store.load()
  assert.deepEqual(db, expected)
  assert.equal(existsSync(file), false, 'load 不存在文件后不写盘')
  assert.deepEqual(store.snapshot(), expected, 'snapshot 在未加载时返回空 v2 且仍不写盘')
  assert.equal(existsSync(file), false)

  writeFileSync(file, '')
  const store2 = openStore({ file, clock })
  assert.deepEqual(await store2.load(), emptyFishV2(clock))
  assert.equal(readFileSync(file, 'utf8'), '', '零字节文件的 load 不改写文件')

  writeFileSync(file, '  \n\t ')
  const store3 = openStore({ file, clock })
  assert.deepEqual(await store3.load(), emptyFishV2(clock))
  assert.equal(readFileSync(file, 'utf8'), '  \n\t ', '空白文件的 load 不改写文件')
  assert.equal(FISH_STORE_VERSION, 2)
  assert.equal(UPSTREAM_COMMIT.length, 40)
})

test('未配置 file：内存模式可 load/snapshot/transact，不报错', async () => {
  const clock = fakeClock(5000)
  const store = openStore({ clock })
  assert.equal(store.file, null)
  assert.deepEqual(await store.load(), emptyFishV2(clock))
  const out = await store.transact((db) => { db.diary.push({ id: 'mem-1' }); return 'ok' })
  assert.equal(out, 'ok')
  assert.equal(store.snapshot().diary.length, 1)
  assert.equal(store.snapshot().meta.updatedAt, 5000)
  assert.equal(store.backup(), null)
  await store.close()
})

test('migrateV1 纯函数：fixture 六个旧键逐项保留，未知字段进 meta.legacy，输入不被改，幂等', () => {
  const clock = fakeClock(2_000_000)
  const raw = readFixture()
  const before = JSON.stringify(raw)
  const out = migrateV1(raw, clock)

  assert.equal(JSON.stringify(raw), before, '不得修改入参')
  assert.equal(out.version, 2)
  for (const key of Object.keys(emptyFishV2(clock))) assert.ok(Object.hasOwn(out, key), `缺少命名空间 ${key}`)
  for (const key of ['history', 'jobs', 'inbox', 'diary', 'scores', 'seen']) {
    assert.deepEqual(out[key], raw[key], `旧键 ${key} 的值必须逐项相等`)
  }
  assert.deepEqual(out.meta.legacy, { slots: raw.slots, settings: raw.settings })
  assert.equal(out.meta.createdAt, 2_000_000)
  assert.equal(out.meta.updatedAt, 2_000_000)
  assert.equal(out.meta.appVersion, '0.1.0')
  assert.equal(out.meta.license, 'CC-BY-NC-SA-4.0')
  assert.deepEqual(out.usage, {})
  assert.deepEqual(out.identities, { owners: [], bindings: [] })
  assert.deepEqual(out.migrations, {})
  assert.deepEqual(out.frames, { items: {} }, 'v1→v2 给出 frames 空默认值（W7 帧库索引）')
  assert.deepEqual(out.fallbacks, { items: {} }, 'v1→v2 给出 fallbacks 空默认值（W13/W12 降级记录）')
  assert.deepEqual(emptyFishV2(clock).frames, { items: {} })

  const again = migrateV1(out, clock)
  assert.deepEqual(again, out, '再次迁移 no-op')
  assert.notEqual(again, out, '返回新对象')
  again.diary[0].title = '被改了'
  assert.equal(out.diary[0].title, '猫猫视频', '结果不与入参共享引用')

  const withVersion = migrateV1({ ...raw, version: 1 }, clock)
  assert.deepEqual(withVersion, out, '显式 version:1 与缺省等价')
  assert.equal(migrateV1({}, clock).version, 2)
})

test('migrateV1：旧 jobs 缺失/非法 state 补 pending，损坏字段原值进 legacy 不丢', () => {
  const clock = fakeClock(1000)
  const raw = {
    history: { h: [{ id: '1' }] },
    jobs: {
      a: { id: 'a', action: 'like' },
      b: { id: 'b', state: 'done', receipt: { id: 'r1' } },
      c: { id: 'c', state: 'weird' },
      d: 'not-an-object',
    },
    inbox: 'corrupt-inbox',
    diary: { oops: true },
    scores: ['bad'],
    seen: null,
    slots: { s: 1 },
    unknownTop: [1, 2, 3],
    version: 1,
  }
  const out = migrateV1(raw, clock)
  assert.equal(out.jobs.a.state, 'pending')
  assert.equal(out.jobs.b.state, 'done')
  assert.deepEqual(out.jobs.b.receipt, { id: 'r1' })
  assert.equal(out.jobs.c.state, 'pending')
  assert.equal(Object.hasOwn(out.jobs, 'd'), false)
  assert.deepEqual(out.meta.legacy.jobs, { d: 'not-an-object' })
  assert.equal(out.meta.legacy.inbox, 'corrupt-inbox')
  assert.deepEqual(out.meta.legacy.diary, { oops: true })
  assert.deepEqual(out.meta.legacy.scores, ['bad'])
  assert.equal(out.meta.legacy.seen, null)
  assert.deepEqual(out.meta.legacy.slots, { s: 1 })
  assert.deepEqual(out.meta.legacy.unknownTop, [1, 2, 3])
  assert.deepEqual(out.history, { h: [{ id: '1' }] })
  assert.deepEqual(out.inbox, {})
  assert.deepEqual(out.diary, [])
  assert.deepEqual(out.scores, {})
  assert.deepEqual(out.seen, {})

  assert.throws(() => migrateV1('nope', clock), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
  assert.throws(() => migrateV1([], clock), (e) => e instanceof FishError)
  assert.throws(() => migrateV1({ version: 99 }, clock), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('损坏 JSON / 非对象 / 未知新版本：抛 FishError，原文件原字节保留，不产生备份或临时文件', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(7000)

  for (const bad of ['{broken', '[]', '"text"', 'null', '{"version":99,"secret":"keep-me"}']) {
    writeFileSync(file, bad)
    const store = openStore({ file, clock })
    await assert.rejects(() => store.load(), (e) => e instanceof FishError && typeof e.code === 'string')
    assert.equal(readFileSync(file, 'utf8'), bad, `坏文件不得被覆盖：${bad}`)
    assert.throws(() => store.snapshot(), (e) => e instanceof FishError)
    await assert.rejects(() => store.transact((db) => { db.diary.push({ id: 'x' }) }), (e) => e instanceof FishError)
    assert.equal(readFileSync(file, 'utf8'), bad, 'transact 失败也不得覆盖坏文件')
  }
  assert.equal(existsSync(join(dir, 'backups')), false, '迁移前就失败时不建备份目录')
  assert.deepEqual(tmpFilesIn(dir), [])

  const ok = emptyFishV2(clock)
  writeFileSync(file, JSON.stringify(ok))
  const store = openStore({ file, clock })
  assert.deepEqual(await store.load(), ok, '同一 store 加载失败后，文件修好仍可加载')
})

test('v1 自动迁移：备份原字节到 backups/fish-v1-<ts>.json，原子回写 v2，记录 migrations.v1，二次加载不重复备份', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const original = readFileSync(fixtureFile)
  writeFileSync(file, original)
  const raw = readFixture()
  const clock = fakeClock(1_797_650_100_000)
  const store = openStore({ file, clock })

  const db = await store.load()
  assert.equal(db.version, 2)
  for (const key of ['history', 'jobs', 'inbox', 'diary', 'scores', 'seen']) {
    assert.deepEqual(db[key], raw[key], `迁移后 ${key} 与旧值逐项相等`)
  }
  assert.deepEqual(db.meta.legacy, { slots: raw.slots, settings: raw.settings })
  assert.equal(db.migrations.v1.at, clock.now())
  assert.match(db.migrations.v1.backup, /^fish-v1-1797650100000\.json$/)

  const backups = readdirSync(join(dir, 'backups'))
  assert.deepEqual(backups, [db.migrations.v1.backup])
  const backupPath = join(dir, 'backups', db.migrations.v1.backup)
  assert.deepEqual([...readFileSync(backupPath)], [...original], '备份与原文件字节完全相同')
  if (isPosix) assert.equal(statSync(backupPath).mode & 0o777, 0o600)

  const disk = readDisk(file)
  assert.deepEqual(disk, db, '磁盘回写为 v2 且与内存一致')
  assert.equal(disk.version, 2)
  assert.deepEqual(disk.diary, raw.diary)
  if (isPosix) assert.equal(statSync(file).mode & 0o777, 0o600)
  assert.deepEqual(tmpFilesIn(dir), [])
  assert.deepEqual(tmpFilesIn(join(dir, 'backups')), [])

  // 第二次用新 store 加载：已经是 v2，不再备份/改写，数据一致。
  const before = readFileSync(file)
  const store2 = openStore({ file, clock })
  const db2 = await store2.load()
  assert.deepEqual(db2, db)
  assert.equal(readdirSync(join(dir, 'backups')).length, 1)
  assert.deepEqual([...readFileSync(file)], [...before])

  // 之后事务写入：保留 createdAt / migrations.v1，刷新 updatedAt。
  clock.advance(5000)
  await store2.transact((d) => { d.diary.push({ id: 'new-1' }) })
  const after = store2.snapshot()
  assert.equal(after.meta.createdAt, db.meta.createdAt)
  assert.equal(after.meta.updatedAt, clock.now())
  assert.deepEqual(after.migrations.v1, db.migrations.v1)
  assert.equal(after.diary.length, raw.diary.length + 1)
})

test('空对象文件 {} 视为 v1：备份 {} 后回写完整 v2；已含新字段的版本 1 也进 legacy 保留', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(1234)
  writeFileSync(file, '{}')
  const store = openStore({ file, clock })
  const db = await store.load()
  assert.deepEqual(db, { ...emptyFishV2(clock), meta: { ...emptyFishV2(clock).meta, updatedAt: 1234 }, migrations: { v1: { at: 1234, backup: 'fish-v1-1234.json' } } })
  assert.equal(readFileSync(join(dir, 'backups', 'fish-v1-1234.json'), 'utf8'), '{}')
  assert.equal(readDisk(file).version, 2)

  const dir2 = tempDir()
  const file2 = join(dir2, 'fish.json')
  writeFileSync(file2, JSON.stringify({ version: 1, history: {}, custom: { a: 1 } }))
  const db2 = await openStore({ file: file2, clock }).load()
  assert.deepEqual(db2.meta.legacy, { custom: { a: 1 } })
})

test('v2 缺省命名空间：load 在内存补齐且不改写磁盘；已有字段/版本保留', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(9000)
  const partial = {
    version: 2,
    meta: { createdAt: 5, updatedAt: 5, appVersion: '0.9.0', license: 'CC-BY-NC-SA-4.0', upstream: 'x' },
    diary: [{ id: 'a' }],
    jobs: {},
    scores: 'bad-type',
    extraTop: { z: 1 },
  }
  const text = JSON.stringify(partial)
  writeFileSync(file, text)
  const store = openStore({ file, clock })
  const db = await store.load()
  assert.equal(readFileSync(file, 'utf8'), text, '加载 v2 不写盘')
  for (const key of Object.keys(emptyFishV2(clock))) assert.ok(Object.hasOwn(db, key), `补齐 ${key}`)
  assert.equal(db.meta.createdAt, 5)
  assert.equal(db.meta.appVersion, '0.9.0')
  assert.deepEqual(db.diary, [{ id: 'a' }])
  assert.deepEqual(db.usage, {})
  assert.equal(Object.hasOwn(db, 'bogus'), false)
  assert.equal(Object.hasOwn(db, 'extraTop'), false, '不把未知键带进顶层')
  assert.deepEqual(db.scores, {}, '类型不符的已知键用空默认值')
  assert.deepEqual(db.meta.legacy, { scores: 'bad-type', extraTop: { z: 1 } }, '未知/类型不符的 v2 字段进 meta.legacy 留证')
})

test('transact：mutator 收到深拷贝并可 async，成功才写盘，返回值透传，快照隔离', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(10_000)
  const store = openStore({ file, clock })
  await store.load()

  clock.advance(500)
  const result = await store.transact(async (db) => {
    await Promise.resolve()
    db.diary.push({ id: 'd1' })
    db.scores['猫'] = 1
    return { added: 1, n: 3 }
  })
  assert.deepEqual(result, { added: 1, n: 3 })
  assert.equal(store.file, file)

  const snap = store.snapshot()
  assert.equal(snap.diary.length, 1)
  assert.equal(snap.scores['猫'], 1)
  assert.equal(snap.meta.createdAt, 10_000)
  assert.equal(snap.meta.updatedAt, 10_500)
  assert.deepEqual(readDisk(file), snap)

  // 改快照/改 load 的结果都不影响内部状态与磁盘。
  snap.diary.push({ id: 'evil' })
  snap.meta.appVersion = 'hacked'
  const loaded = await store.load()
  loaded.diary.push({ id: 'evil-2' })
  assert.deepEqual(store.snapshot().diary, [{ id: 'd1' }])
  assert.deepEqual(readDisk(file).diary, [{ id: 'd1' }])
  assert.equal(store.snapshot().meta.appVersion, '0.1.0')

  // mutator 返回事务副本里的对象时，调用方拿到的也是副本。
  clock.advance(1)
  const row = await store.transact((db) => {
    db.diary.push({ id: 'd2' })
    return db.diary[0]
  })
  assert.deepEqual(row, { id: 'd1' })
  row.id = 'changed-by-caller'
  assert.equal(store.snapshot().diary[0].id, 'd1')
  assert.equal(store.snapshot().diary.length, 2)

  await assert.rejects(() => store.transact('not-a-function'), (e) => e instanceof FishError && e.code === ERROR_CODES.INVALID_INPUT)
})

test('transact 并发 20 次：串行不丢更新，内存与磁盘一致', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(20_000)
  const store = openStore({ file, clock })
  const jobs = Array.from({ length: 20 }, (_, i) => store.transact(async (db) => {
    await delay(i % 3)
    db.diary.push({ id: `c-${i}` })
    db.scores.count = (db.scores.count || 0) + 1
    db.usage[String(i)] = { view: 1 }
    return i
  }))
  const results = await Promise.all(jobs)
  assert.deepEqual(results, Array.from({ length: 20 }, (_, i) => i), '每个返回值透传')
  const snap = store.snapshot()
  assert.equal(snap.diary.length, 20)
  assert.deepEqual(snap.diary.map((x) => x.id), Array.from({ length: 20 }, (_, i) => `c-${i}`))
  assert.equal(snap.scores.count, 20)
  assert.equal(Object.keys(snap.usage).length, 20)
  assert.deepEqual(readDisk(file), snap)
  assert.deepEqual(tmpFilesIn(dir), [])
})

test('mutator 抛错（同步/async/不可序列化写失败）：回滚内存与磁盘，后续事务照常', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(30_000)
  const store = openStore({ file, clock })
  await store.transact((db) => { db.diary.push({ id: 'base' }) })
  const beforeSnap = store.snapshot()
  const beforeBytes = readFileSync(file)

  await assert.rejects(() => store.transact((db) => {
    db.diary.push({ id: 'sync-throw' })
    db.usage.x = 1
    throw new Error('boom-sync')
  }), /boom-sync/)
  assert.deepEqual(store.snapshot(), beforeSnap, '同步抛错不更新内存')
  assert.deepEqual([...readFileSync(file)], [...beforeBytes], '同步抛错不写盘')

  await assert.rejects(() => store.transact(async (db) => {
    db.diary.push({ id: 'async-throw' })
    await Promise.resolve()
    throw new Error('boom-async')
  }), /boom-async/)
  assert.deepEqual(store.snapshot(), beforeSnap)
  assert.deepEqual([...readFileSync(file)], [...beforeBytes])

  await assert.rejects(() => store.transact((db) => {
    db.bad = db // 循环引用，JSON 无法序列化 → 写盘失败
  }), (e) => e instanceof FishError && e.code === ERROR_CODES.INTERNAL && e.details?.reason === 'write-failed')
  assert.deepEqual(store.snapshot(), beforeSnap, '写盘失败不更新内存')
  assert.equal(Object.hasOwn(store.snapshot(), 'bad'), false)
  assert.deepEqual([...readFileSync(file)], [...beforeBytes], '写盘失败不改磁盘')
  assert.deepEqual(tmpFilesIn(dir), [], '失败后不残留临时文件')

  clock.advance(10)
  await store.transact((db) => { db.diary.push({ id: 'after' }) })
  const snap = store.snapshot()
  assert.deepEqual(snap.diary.map((x) => x.id), ['base', 'after'])
  assert.deepEqual(readDisk(file), snap)
})

test('写盘是提交后原子替换：慢事务进行中旧文件/旧内存不动，不留 .tmp，旧权限被 0600 取代', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(40_000)
  const store = openStore({ file, clock })
  await store.transact((db) => { db.diary.push({ id: 'v1' }) })
  const oldBytes = readFileSync(file)
  const oldInode = isPosix ? statSync(file).ino : 0
  if (isPosix) chmodSync(file, 0o644)

  let release
  const gate = new Promise((resolve) => { release = resolve })
  const pending = store.transact(async (db) => {
    db.diary.push({ id: 'v2' })
    await gate
  })
  await delay(15)
  assert.deepEqual([...readFileSync(file)], [...oldBytes], 'mutator 尚未完成时磁盘仍是旧内容')
  assert.deepEqual(store.snapshot().diary.map((x) => x.id), ['v1'], '提交前内存仍是旧状态')
  release()
  await pending

  const newBytes = readFileSync(file)
  assert.deepEqual(readDisk(file).diary.map((x) => x.id), ['v1', 'v2'])
  assert.deepEqual(store.snapshot().diary.map((x) => x.id), ['v1', 'v2'])
  assert.notDeepEqual([...newBytes], [...oldBytes])
  assert.deepEqual(tmpFilesIn(dir), [])
  if (isPosix) {
    assert.equal(statSync(file).mode & 0o777, 0o600)
    assert.notEqual(statSync(file).ino, oldInode, 'rename 替换为新 inode，而非原地截断')
  }
  const names = readdirSync(dir)
  assert.deepEqual(names, ['fish.json'], '目录里不残留任何临时文件')
})

test('close() 等待写队列排空；之后的 close 幂等', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(50_000)
  const store = openStore({ file, clock })
  const p = store.transact(async (db) => {
    await delay(30)
    db.diary.push({ id: 'slow' })
  })
  const p2 = store.transact((db) => { db.diary.push({ id: 'queued' }) })
  await store.close()
  // close 返回时队列已排空：磁盘包含两次提交。
  assert.deepEqual(readDisk(file).diary.map((x) => x.id), ['slow', 'queued'])
  assert.equal(await p, undefined)
  assert.equal(await p2, undefined)
  await store.close()
  assert.deepEqual(store.snapshot().diary.map((x) => x.id), ['slow', 'queued'])
  // close 之后事务被拒（CONFLICT），快照与磁盘都不再变
  const beforeClose = JSON.stringify(store.snapshot())
  await assert.rejects(
    () => store.transact((db) => { db.diary.push({ id: 'after-close' }) }),
    (error) => error instanceof FishError && error.code === ERROR_CODES.CONFLICT,
  )
  assert.equal(JSON.stringify(store.snapshot()), beforeClose)
  assert.equal(readDisk(file).diary.some((x) => x.id === 'after-close'), false)
  // reopens() 之后重新接收事务（生命周期 stop → start 用）
  assert.equal(store.reopens(), true)
  await store.transact((db) => { db.diary.push({ id: 'reopened' }) })
  assert.equal(readDisk(file).diary.some((x) => x.id === 'reopened'), true)
  await store.close()
})

test('backup()：原字节备份到 backups/<label>-<ts>.json，同毫秒不覆盖已有备份，无文件返回 null', async () => {
  const dir = tempDir()
  const file = join(dir, 'fish.json')
  const clock = fakeClock(60_000)
  const store = openStore({ file, clock })
  assert.equal(store.backup(), null, '还没有 fish.json')
  await store.transact((db) => { db.diary.push({ id: 'b1' }) })
  const current = readFileSync(file)

  const b1 = store.backup('fish')
  assert.match(b1.name, /^fish-60000\.json$/)
  assert.equal(b1.path, join(dir, 'backups', b1.name))
  assert.equal(b1.at, 60_000)
  assert.equal(b1.bytes, current.length)
  assert.deepEqual([...readFileSync(b1.path)], [...current])

  const b2 = store.backup('fish')
  assert.equal(b2.name, 'fish-60000-2.json', '同名冲突追加序号，不覆盖旧备份')
  assert.deepEqual([...readFileSync(b1.path)], [...current])
  assert.deepEqual([...readFileSync(b2.path)], [...current])

  clock.advance(1000)
  const b3 = store.backup('fish')
  assert.equal(b3.name, 'fish-61000.json')
  assert.equal(store.backup('..\\evil/label').path.startsWith(join(dir, 'backups')), true, 'label 被清洗，不能越出 backups 目录')
  const outside = readdirSync(dir).filter((n) => n.includes('evil'))
  assert.deepEqual(outside, [])
  await store.transact((db) => { db.diary.push({ id: 'b2' }) })
  assert.deepEqual([...readFileSync(b1.path)], [...current], 'backup 是快照，不随源文件变化')
})

test('fix9 V8-1 旧 v2 库 load 即脱敏并备份回写（fish-v2-* 保留原文）；再次 load 不重复备份', async () => {
  const dir = tempDir('fish-fix9-v2-')
  const file = join(dir, 'fish.json')
  const clock = fakeClock(123456)
  const PH = '13800138000'
  const CK = 'fakeCookie9abc'
  const TK = 'abc123456789'
  const EX = 'execTok9zzz'
  const exText = '执行原文 13700137000 token=' + EX
  const old = {
    version: 2,
    meta: { createdAt: 1, updatedAt: 1, appVersion: '0.1.0' },
    memory: { recent: { s1: { kind: 'dm', text: '手机 ' + PH + ' 和 Cookie: ' + CK } } },
    history: { 'qq:g1': [{ id: 'h1', bvid: 'BV1xx411c7mD', title: '标题 ' + PH, url: 'https://x.example/v?token=' + TK, note: '正常视频' }] },
    diary: [{ id: 'd1', title: 'Cookie: ' + CK, think: '普通想法' }],
    jobs: {
      j1: { id: 'j1', state: 'pending', payload: { text: '手机 ' + PH }, exec: { payload: { text: exText } } },
    },
  }
  const origText = JSON.stringify(old, null, 2)
  writeFileSync(file, origText)
  const store = openStore({ file, clock, appVersion: '1.0.0' })
  const loaded = await store.load()
  assert.equal(loaded.memory.recent.s1.text.includes(PH), false, 'load 返回的 memory 必须脱敏')
  assert.equal(loaded.memory.recent.s1.text.includes(CK), false)
  assert.equal(loaded.history['qq:g1'][0].title.includes(PH), false)
  assert.equal(loaded.history['qq:g1'][0].url.includes(TK), false)
  assert.equal(loaded.history['qq:g1'][0].url.includes('token=***'), true)
  assert.equal(loaded.history['qq:g1'][0].note, '正常视频')
  assert.equal(loaded.diary[0].title.includes(CK), false)
  assert.equal(loaded.diary[0].think, '普通想法')
  assert.equal(loaded.jobs.j1.payload.text.includes(PH), false)
  assert.equal(loaded.jobs.j1.exec.payload.text, exText, 'jobs[*].exec 豁免原样')
  assert.equal(store.snapshot().memory.recent.s1.text.includes(PH), false, 'snapshot 同步已脱敏')
  const diskText = readFileSync(file, 'utf8')
  assert.equal(diskText.includes(PH), false, '磁盘不得残留手机号')
  assert.equal(diskText.includes(CK), false, '磁盘不得残留 Cookie 值')
  assert.equal(diskText.includes(TK), false, '磁盘不得残留 token 值')
  const disk = JSON.parse(diskText)
  assert.equal(disk.version, 2)
  assert.equal(disk.history['qq:g1'][0].note, '正常视频')
  assert.equal(disk.jobs.j1.exec.payload.text, exText)
  assert.equal(disk.jobs.j1.exec.payload.text.includes('13700137000'), true)
  const backups = readdirSync(join(dir, 'backups'))
  assert.equal(backups.length, 1)
  assert.match(backups[0], /^fish-v2-\d+\.json$/)
  const btext = readFileSync(join(dir, 'backups', backups[0]), 'utf8')
  assert.equal(btext, origText, '备份保留旧 v2 原样逐字节')
  assert.equal(btext.includes(PH), true)
  assert.equal(btext.includes(CK), true)
  const store2 = openStore({ file, clock, appVersion: '1.0.0' })
  await store2.load()
  assert.deepEqual(readdirSync(join(dir, 'backups')), backups, '已脱敏的 v2 再次 load 不再备份/回写')
  assert.equal(readFileSync(file, 'utf8'), diskText)
})

test('fix9 V8-1 干净 v2 只补缺省字段（无敏感差异）不触发备份回写', async () => {
  const dir = tempDir('fish-fix9-v2clean-')
  const file = join(dir, 'fish.json')
  const clock = fakeClock(2222)
  const rawText = '{"version":2,"memory":{"recent":{"s1":{"text":"正常视频笔记"}}}}'
  writeFileSync(file, rawText)
  const store = openStore({ file, clock, appVersion: '1.0.0' })
  const db = await store.load()
  assert.equal(db.memory.recent.s1.text, '正常视频笔记')
  assert.equal(existsSync(join(dir, 'backups')), false, '无敏感差异不建备份')
  assert.equal(readFileSync(file, 'utf8'), rawText, '无敏感差异不回写磁盘')
})

test('fix9 V8-7 store.transact 返回对象经 redactDb（exec 豁免仅 db.jobs[*]，ID 字段保留，标量原样返回）', async () => {
  const dir = tempDir('fish-fix9-transact-')
  const file = join(dir, 'fish.json')
  const clock = fakeClock(3333)
  const store = openStore({ file, clock })
  await store.load()
  const PH = '13800138000'
  const TK = 'fakeTok9abc'
  const CK = 'fakeCookie9abc'
  const r = await store.transact(() => ({
    note: '联系 ' + PH,
    token: TK,
    userId: PH,
    cookie: 'Cookie: ' + CK,
    nested: { reason: 'QQ 10001 手机 ' + PH },
  }))
  assert.equal(r.note.includes(PH), false, '返回对象 note 已脱敏')
  assert.equal(r.userId, PH, 'ID 字段保留纯数字假 QQ 号')
  assert.equal(r.token, '***', '敏感键整值掩码')
  assert.equal(r.cookie, '***', 'Cookie 键整值掩码')
  assert.equal(r.nested.reason.includes('10001'), false, 'QQ 号在返回对象也掩')
  assert.equal(r.nested.reason.includes(PH), false)
  const r2 = await store.transact(() => ({
    jobs: { j1: { note: '手机 ' + PH, exec: { payload: { text: '执行 ' + PH } } } },
  }))
  assert.equal(r2.jobs.j1.note.includes(PH), false, '展示字段脱敏')
  assert.equal(r2.jobs.j1.exec.payload.text, '执行 ' + PH, 'db.jobs[*].exec 豁免同样适用于返回对象')
  assert.equal(await store.transact(() => '保存好了'), '保存好了')
  assert.equal(await store.transact(() => 42), 42)
  await store.transact((db) => {
    db.memory.recent.s1 = { text: '手机 ' + PH }
    db.jobs = { jx: { id: 'jx', exec: { payload: { text: '原文 ' + PH } } } }
    return null
  })
  const disk = JSON.parse(readFileSync(file, 'utf8'))
  assert.equal(disk.memory.recent.s1.text.includes(PH), false, '写盘展示字段仍净')
  assert.equal(disk.jobs.jx.exec.payload.text, '原文 ' + PH, '写盘 exec 白名单保留')
})

test('fix10 V8-1 回写失败重试：同字节备份复用不新增；恢复可写后成功脱敏回写', async () => {
  const dir = tempDir('fish-fix10-v2retry-')
  const file = join(dir, 'fish.json')
  const clock = fakeClock(123456)
  const PH = '13812345678'
  const old = {
    version: 2,
    meta: { createdAt: 1, updatedAt: 1, appVersion: '0.1.0' },
    memory: { recent: { s1: { kind: 'dm', text: '手机 ' + PH } } },
  }
  const origText = JSON.stringify(old)
  writeFileSync(file, origText)
  const backupDir = join(dir, 'backups')
  chmodSync(file, 0o444)
  try {
    await assert.rejects(() => openStore({ file, clock, appVersion: '1.0.0' }).load())
    assert.equal(readdirSync(backupDir).length, 1, '首次失败仍留下 1 份原字节备份')
    assert.equal(readFileSync(file, 'utf8'), origText, '失败时原文件未改')
    await assert.rejects(() => openStore({ file, clock, appVersion: '1.0.0' }).load())
    assert.equal(readdirSync(backupDir).length, 1, '重试失败不重复生成同内容备份')
    assert.equal(readFileSync(join(backupDir, readdirSync(backupDir)[0]), 'utf8'), origText, '备份逐字节等于原文')
    chmodSync(file, 0o644)
    const loaded = await openStore({ file, clock, appVersion: '1.0.0' }).load()
    assert.equal(loaded.memory.recent.s1.text.includes(PH), false, '恢复可写后成功脱敏回写')
    assert.equal(readFileSync(file, 'utf8').includes(PH), false)
    assert.equal(readdirSync(backupDir).length, 1, '成功回写也不新增备份')
  } finally {
    try { chmodSync(file, 0o644) } catch { /* 清理 */ }
  }
})
