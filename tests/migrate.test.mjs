/**
 * W15 离线测试：E10 旧版迁移（fish.json v0.1→v2、网上冲浪旧数据 dry-run/确认/备份/幂等/回滚）
 * 与发布脚本（zip 读写、打包、包体校验、发布整合检查）。
 * 全部用临时目录与假旧数据，不联网、不碰真实数据目录、不读真实 cookie。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { fakeClock } from './helpers/fakes.mjs'
import { createMigrate } from '../lib/migrate/index.mjs'
import { hash12 } from '../lib/core/ids.mjs'
import { openStore, emptyFishV2, FISH_STORE_VERSION } from '../lib/store/index.mjs'
import { FishError, ERROR_CODES } from '../lib/core/errors.mjs'
import { createJournal } from '../lib/journal/index.mjs'
import { createZip, readZip, crc32 } from '../scripts/zip.mjs'
import { buildPackage, verifyPackage, forbiddenReason, LICENSE_SHA256, MANIFEST_NAME, ROOT } from '../scripts/package.mjs'
import { checkRelease } from '../scripts/check-release.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const PROJECT_ROOT = dirname(TEST_DIR)
const T0 = Date.UTC(2026, 11, 19, 4, 0, 0) // 与 fakeClock 默认一致（北京 12:00）
const COOKIE_MARK = 'FAKE-COOKIE-VALUE-MUST-NOT-LEAK-7f3a'

function tempDir(tag = 'mig') {
  return mkdtempSync(join(tmpdir(), `fish-${tag}-`))
}

function sha(buf) {
  return createHash('sha256').update(buf).digest('hex')
}

function walk(dir, base = dir, out = {}) {
  if (!existsSync(dir)) return out
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name)
    const st = statSync(full)
    if (st.isDirectory()) walk(full, base, out)
    else out[full.slice(base.length + 1).split('\\').join('/')] = sha(readFileSync(full))
  }
  return out
}

const accountKey = (platform, selfId) => createHash('sha256').update(JSON.stringify([platform, selfId])).digest('hex')

/** 构造一份假的「网上冲浪」旧数据目录（不是真实数据；内容均为测试占位）。 */
function makeSurf() {
  const surfDir = tempDir('surf')
  const keyA = accountKey('qq', '10001')
  const keyB = accountKey('qq', '10002')
  const t = T0
  // 浏览器资料（占位内容，故意放一个标记串检测是否泄漏到 fish.json / 返回值）
  mkdirSync(join(surfDir, 'profiles', '抖音', 'Default'), { recursive: true })
  writeFileSync(join(surfDir, 'profiles', '抖音', 'Cookies'), `fake cookie ${COOKIE_MARK}`)
  writeFileSync(join(surfDir, 'profiles', '抖音', 'Local State'), '{"fake":true}')
  writeFileSync(join(surfDir, 'profiles', '抖音', 'Default', 'Preferences.json'), '{"fake":1}')
  mkdirSync(join(surfDir, 'profiles', '小红书'), { recursive: true })
  writeFileSync(join(surfDir, 'profiles', '小红书', 'Cookies'), 'other site fake')
  // 机器人的旧 journal（account-<sha256>.json）
  writeFileSync(join(surfDir, `account-${keyA}.json`), JSON.stringify({
    account: { platform: 'qq', selfId: '10001' },
    history: [
      { bvid: 'BV1xx411c7mD', title: '旧历史一', author: 'up甲', part: 1, at: t - 3000, thought: '想法一', desc: '描述一' },
      { bvid: 'BV1yy411c7mE', title: '旧历史二', author: 'up乙', part: 2, at: t - 2000, thought: '想法二', desc: '描述二' },
      { bvid: 'not-a-bvid', title: '坏条目', at: t - 1000, thought: '坏' },
    ],
    deliveries: [{ id: 'd1', video: { bvid: 'BV1xx411c7mD' }, target: { platform: 'qq', group: '123' } }],
    pending: [{ id: 'p1' }],
    day: '2026-12-18',
    counts: { browse: 2 },
    lastRun: t - 1000,
  }))
  writeFileSync(join(surfDir, `account-${keyB}.json`), JSON.stringify({
    account: { platform: 'qq', selfId: '10002' },
    history: [{ bvid: 'BV1zz411c7mF', title: '旧历史三', author: 'up丙', part: 1, at: t - 4000, thought: '想法三' }],
    deliveries: [], pending: [],
  }))
  // 旧帧库：frames-<key>/<md5>.jpg + .json；legacy/ 平铺图片与 journal.json
  mkdirSync(join(surfDir, `frames-${keyA}`), { recursive: true })
  writeFileSync(join(surfDir, `frames-${keyA}`, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg'), Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]))
  writeFileSync(join(surfDir, `frames-${keyA}`, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg.json'), JSON.stringify({ second: 3 }))
  mkdirSync(join(surfDir, `frames-${keyB}`), { recursive: true })
  writeFileSync(join(surfDir, `frames-${keyB}`, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg'), Buffer.from([0xff, 0xd8, 0xff, 4, 5]))
  mkdirSync(join(surfDir, 'legacy'), { recursive: true })
  writeFileSync(join(surfDir, 'legacy', 'journal.json'), JSON.stringify({
    history: [{ bvid: 'BV1xx411c7mD', part: 1, at: t - 9000 }], deliveries: [{ id: 'old-d1' }],
  }))
  writeFileSync(join(surfDir, 'legacy', 'cccccccccccccccccccccccccccccccc.jpg'), Buffer.from([0xff, 0xd8, 0xff, 6]))
  writeFileSync(join(surfDir, 'legacy', 'cccccccccccccccccccccccccccccccc.jpg.json'), '{"second":8}')
  // 旧设置（可选文件）与上游 migration.json
  writeFileSync(join(surfDir, 'settings.json'), JSON.stringify({
    accountUid: '12345', subscriptions: ['抖音', '小红书'], keywords: ['猫', '音乐'],
    autoShare: true, shareLimit: 3, perRun: 2, unknownKey: 'should-not-be-reported',
  }))
  writeFileSync(join(surfDir, 'migration.json'), JSON.stringify({ migrated: true, interests: ['历史关键词'] }))
  return { surfDir, keyA, keyB }
}

function v1Fixture() {
  return {
    // 无 version 字段 = v0.1（version:1 同义），故意含旧形状与未知键
    accounts: { bili: '10001' },
    history: { 'qq:1': [{ bvid: 'BV1xx411c7mD', at: T0 - 5000 }] },
    jobs: {
      job_1: { id: 'job_1', state: 'approved', action: 'comment', createdAt: T0 - 1000 },
      job_2: { id: 'job_2', state: 'weird-legacy-state', action: 'like' },
      job_bad: 'not-an-object',
    },
    inbox: { 'm1': { id: 'm1', text: '旧私信占位' } },
    diary: [{ id: 'old-1', title: '旧日记一', at: T0 - 9000 }],
    scores: { '猫': 3, '音乐': 1 },
    seen: { 'BV1xx411c7mD': 1 },
    legacyTopKey: { keep: true },
    customFlag: 42,
  }
}

/** 找第一个满足条件的文件/目录不存在断言等小工具。 */
function readFish(dataDir) {
  return JSON.parse(readFileSync(join(dataDir, 'fish.json'), 'utf8'))
}

// ============================ A. fish.json v0.1 → v2 ============================

test('migrateFishV1：dry-run 不写盘、不建备份；apply 先备份原字节再原子迁移并保留旧键', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const raw = v1Fixture()
  const originalText = JSON.stringify(raw, null, 2) // 故意带缩进，验证备份是逐字节原件
  writeFileSync(join(dataDir, 'fish.json'), originalText)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir })

  // dry-run：不创建 backups/，不改文件
  const dry = await migrate.migrateFishV1({ dryRun: true })
  assert.equal(dry.migrated, false)
  assert.equal(dry.dryRun, true)
  assert.equal(dry.wouldMigrate, true)
  assert.equal(dry.fromVersion, 1)
  assert.equal(dry.toVersion, 2)
  assert.equal(dry.counts.historyBuckets, 1)
  assert.equal(dry.counts.diaries ?? dry.counts.diary, 1)
  assert.equal(existsSync(join(dataDir, 'backups')), false)
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), originalText)

  // apply
  const res = await migrate.migrateFishV1()
  assert.equal(res.migrated, true)
  assert.equal(res.fromVersion, 1)
  assert.equal(res.toVersion, 2)
  assert.equal(typeof res.backup, 'string')
  assert.match(res.backup, /^fish-v1-\d+\.json$/)
  const backupPath = join(dataDir, 'backups', res.backup)
  assert.equal(readFileSync(backupPath, 'utf8'), originalText, '备份必须是迁移前逐字节原件')

  const db = readFish(dataDir)
  assert.equal(db.version, FISH_STORE_VERSION)
  assert.deepEqual(db.history, raw.history)
  assert.deepEqual(db.inbox, raw.inbox)
  assert.deepEqual(db.diary, raw.diary)
  assert.deepEqual(db.scores, raw.scores)
  assert.deepEqual(db.seen, raw.seen)
  // jobs：合法行保留（缺 state 的补 pending），非对象行进 meta.legacy 留证
  assert.equal(db.jobs.job_1.state, 'approved')
  assert.equal(db.jobs.job_1.action, 'comment')
  assert.equal(db.jobs.job_2.state, 'pending')
  assert.equal(Object.hasOwn(db.jobs, 'job_bad'), false)
  assert.equal(db.meta.legacy.jobs.job_bad, 'not-an-object')
  // 未知顶层键与旧 accounts 不丢，进 meta.legacy
  assert.deepEqual(db.meta.legacy.legacyTopKey, { keep: true })
  assert.equal(db.meta.legacy.customFlag, 42)
  assert.equal(db.meta.legacy.accounts.bili, '10001')
  assert.deepEqual(db.migrations.v1, { at: T0, backup: res.backup, fromVersion: 1 })
  assert.ok(db.jobs && db.identities && db.memory && db.schedule && db.interests && db.accounts && db.notices && db.shares)

  // 幂等：再次调用是 no-op，不再新增备份
  const backupsBefore = readdirSync(join(dataDir, 'backups')).sort()
  const again = await migrate.migrateFishV1()
  assert.deepEqual(again, { migrated: false, reason: 'already-v2', version: 2 })
  assert.deepEqual(readdirSync(join(dataDir, 'backups')).sort(), backupsBefore)
})

test('migrateFishV1：version:1 视作 v1；version:2 已是最新返回 already-v2', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  writeFileSync(join(dataDir, 'fish.json'), JSON.stringify({ ...v1Fixture(), version: 1 }))
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir })
  const res = await migrate.migrateFishV1()
  assert.equal(res.migrated, true)
  assert.equal(res.fromVersion, 1)

  const dataDir2 = tempDir('fishdata')
  const v2 = emptyFishV2(clock)
  v2.scores = { '旧分数': 9 }
  const text2 = JSON.stringify(v2)
  writeFileSync(join(dataDir2, 'fish.json'), text2)
  const store2 = openStore({ file: join(dataDir2, 'fish.json'), clock })
  const migrate2 = createMigrate({ store: store2, clock, dataDir: dataDir2 })
  const res2 = await migrate2.migrateFishV1()
  assert.equal(res2.migrated, false)
  assert.equal(res2.reason, 'already-v2')
  assert.equal(readFileSync(join(dataDir2, 'fish.json'), 'utf8'), text2)
  assert.equal(existsSync(join(dataDir2, 'backups')), false)
})

test('migrateFishV1：损坏 JSON / 空文件 / 未来版本 → 保留原文件、不建备份、不伪装成功', async () => {
  const clock = fakeClock(T0)
  // 损坏 JSON
  let dataDir = tempDir('fishdata')
  writeFileSync(join(dataDir, 'fish.json'), '{ this is not json')
  let migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  await assert.rejects(() => migrate.migrateFishV1(), (e) => e.code === 'INTERNAL' && e.details?.reason === 'corrupt-json')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), '{ this is not json')
  assert.equal(existsSync(join(dataDir, 'backups')), false)

  // 空文件
  dataDir = tempDir('fishdata')
  writeFileSync(join(dataDir, 'fish.json'), '   \n')
  migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  assert.deepEqual(await migrate.migrateFishV1(), { migrated: false, reason: 'empty' })
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), '   \n')

  // 不存在的文件
  dataDir = tempDir('fishdata')
  migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  assert.deepEqual(await migrate.migrateFishV1(), { migrated: false, reason: 'no-file' })

  // 未来版本
  dataDir = tempDir('fishdata')
  const future = JSON.stringify({ version: 9, x: 1 })
  writeFileSync(join(dataDir, 'fish.json'), future)
  migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  await assert.rejects(() => migrate.migrateFishV1(), (e) => e.code === 'INTERNAL' && e.details?.reason === 'unsupported-version')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), future)
  assert.equal(existsSync(join(dataDir, 'backups')), false)
})

test('migrateFishV1：迁移结果校验不通过（缺命名空间 / 丢旧键）→ 拒绝写盘、原件与无备份不变', async () => {
  const clock = fakeClock(T0)
  // 缺命名空间
  let dataDir = tempDir('fishdata')
  const raw = v1Fixture()
  const text = JSON.stringify(raw)
  writeFileSync(join(dataDir, 'fish.json'), text)
  let migrate = createMigrate({
    store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir,
    migrateV1: () => ({ version: 2 }),
  })
  await assert.rejects(() => migrate.migrateFishV1(), (e) => e.code === 'INTERNAL' && e.details?.reason === 'bad-namespace')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), text)
  assert.equal(existsSync(join(dataDir, 'backups')), false)

  // 丢失旧 seen 键
  dataDir = tempDir('fishdata')
  writeFileSync(join(dataDir, 'fish.json'), text)
  const good = emptyFishV2(clock)
  good.diary = raw.diary
  good.history = raw.history
  good.inbox = raw.inbox
  good.scores = raw.scores
  good.jobs = raw.jobs
  good.seen = {}
  migrate = createMigrate({
    store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir,
    migrateV1: () => good,
  })
  await assert.rejects(() => migrate.migrateFishV1(), (e) => e.code === 'INTERNAL' && e.details?.reason === 'changed-seen')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), text)
  assert.equal(existsSync(join(dataDir, 'backups')), false)

  // 依赖抛错 → 包装为 INTERNAL，保留原文件
  dataDir = tempDir('fishdata')
  writeFileSync(join(dataDir, 'fish.json'), text)
  migrate = createMigrate({
    store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir,
    migrateV1: () => { throw new Error('W2 blew up') },
  })
  await assert.rejects(() => migrate.migrateFishV1(), (e) => e.code === 'INTERNAL' && e.details?.reason === 'migrate-failed')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), text)
})

test('rollback(fish)：恢复迁移前逐字节原件并留安全副本；同毫秒再次迁移备份名不覆盖', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0) // 不推进：验证同毫秒冲突命名
  const raw = v1Fixture()
  const original = JSON.stringify(raw, null, 2)
  writeFileSync(join(dataDir, 'fish.json'), original)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir })

  const first = await migrate.migrateFishV1()
  assert.equal(first.migrated, true)
  const v2Text = readFileSync(join(dataDir, 'fish.json'), 'utf8')
  const rb = await migrate.rollback()
  assert.equal(rb.restored, true)
  assert.equal(rb.target, 'fish')
  assert.equal(rb.backup, first.backup)
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), original, '回滚后应与迁移前原件逐字节一致')
  assert.ok(rb.safety && existsSync(join(dataDir, 'backups', rb.safety)), '回滚前应留 v2 安全副本')
  assert.equal(readFileSync(join(dataDir, 'backups', rb.safety), 'utf8'), v2Text)

  // 再次迁移：同一毫秒 → 备份名加 -2，不覆盖第一份备份
  const second = await migrate.migrateFishV1()
  assert.equal(second.migrated, true)
  assert.notEqual(second.backup, first.backup)
  assert.equal(second.backup, first.backup.replace(/\.json$/, '-2.json'))
  assert.equal(readFileSync(join(dataDir, 'backups', first.backup), 'utf8'), original)
  assert.equal(readFileSync(join(dataDir, 'backups', second.backup), 'utf8'), original)

  // 显式 rollback('fish') 也可用；再回滚没有备份 → nothing
  const rb2 = await migrate.rollback('fish')
  assert.equal(rb2.restored, true)
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), original)
  assert.equal((await migrate.rollback('fish')).restored, false)
  await assert.rejects(() => migrate.rollback('bogus'), (e) => e.code === 'INVALID_INPUT')
})

// ============================ B. dryRunSurf 只读扫描 ============================

test('dryRunSurf：目录不存在/不存在时安全返回空清点，不创建任何目录', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir, surfDir: join(dataDir, 'not-there') })
  const res = await migrate.dryRunSurf()
  assert.equal(res.exists, false)
  assert.equal(res.readOnly, true)
  assert.deepEqual(res.accounts, [])
  assert.equal(res.journal.history, 0)
  assert.equal(res.frames, 0)
  assert.ok(res.notes.length >= 1)
  assert.equal(existsSync(join(dataDir, 'backups')), false)
  assert.equal(existsSync(join(dataDir, 'fish.json')), false)
  assert.equal(existsSync(join(dataDir, 'browser')), false)

  const noDir = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  assert.equal((await noDir.dryRunSurf()).exists, false)
})

test('dryRunSurf：清点旧账号日记/历史/帧/资料目录/设置/迁移标记，且全程只读、不回显 cookie 内容', async () => {
  const dataDir = tempDir('fishdata')
  const { surfDir, keyA, keyB } = makeSurf()
  const before = walk(surfDir)
  const clock = fakeClock(T0)
  const migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir, surfDir })

  const res = await migrate.dryRunSurf()
  assert.equal(res.exists, true)
  assert.equal(res.readOnly, true)
  assert.equal(res.accounts.length, 2)
  const a = res.accounts.find((x) => x.key === keyA)
  const b = res.accounts.find((x) => x.key === keyB)
  assert.equal(a.platform, 'qq')
  // fix8 N-1：旧账号标识只留 hash12，报告不再搬 selfId 原文。
  assert.equal(a.selfId, undefined)
  assert.equal(a.selfIdHash, hash12('10001'))
  assert.equal(a.history, 3)
  assert.equal(a.deliveries, 1)
  assert.equal(a.pending, 1)
  assert.equal(b.history, 1)
  assert.equal(res.journal.present, true)
  assert.equal(res.journal.accounts, 2)
  assert.equal(res.journal.history, 4)
  assert.equal(res.journal.deliveries, 1)
  assert.equal(res.journal.pending, 1)
  assert.equal(res.journal.legacy, true)
  assert.deepEqual(res.legacy, { history: 1, deliveries: 1 })
  assert.equal(res.frames, 3)
  const dirs = Object.fromEntries(res.frameDirs.map((d) => [d.key, d]))
  assert.equal(dirs[keyA].images, 1)
  assert.equal(dirs[keyA].meta, 1)
  assert.equal(dirs.legacy.images, 1)
  assert.deepEqual(res.profiles.map((p) => ({ site: p.site, files: p.files, defaultCopy: p.defaultCopy })), [
    { site: '小红书', files: 1, defaultCopy: false },
    { site: '抖音', files: 3, defaultCopy: true },
  ])
  assert.ok(res.profiles.every((p) => p.bytes > 0))
  assert.equal(res.settings.present, true)
  assert.deepEqual(res.settings.subscriptions, ['抖音', '小红书'])
  // fix8 N-1：报告只留键名/类型/长度/哈希摘要，旧值（uid/开关/关键词）一律不搬。
  assert.equal(res.settings.values, undefined)
  assert.equal(res.settings.fields.accountUid.kind, 'string')
  assert.equal(res.settings.fields.accountUid.hash, hash12('12345'))
  assert.equal(res.settings.fields.autoShare.kind, 'boolean')
  assert.equal(JSON.stringify(res.settings).includes('12345'), false)
  assert.equal(JSON.stringify(res.settings).includes('猫'), false)
  assert.equal(JSON.stringify(res.settings).includes('音乐'), false)
  assert.equal(Object.hasOwn(res.settings.fields, 'unknownKey'), false)
  assert.equal(res.settings.fields.keywords.kind, 'array')
  assert.deepEqual(res.settings.fields.keywords.hashes, [hash12('猫'), hash12('音乐')])
  assert.equal(res.settings.hashes.accountUid, hash12('12345'))
  assert.deepEqual(res.migration, { migrated: true, hasInterests: true, keywordCount: 1, keywordHashes: [hash12('历史关键词')] })
  assert.equal(JSON.stringify(res.migration).includes('历史关键词'), false)
  assert.ok(res.notes.some((n) => n.includes('不读取内容')))
  assert.ok(res.notes.some((n) => n.includes('不会自动写入/打开任何鱼游记开关')))
  assert.ok(res.settings.note.includes('只做清点与报告'))

  // 全程只读：旧目录逐文件哈希不变；dataDir 没产生任何文件；报告文本不含 cookie 标记
  assert.deepEqual(walk(surfDir), before)
  assert.deepEqual(readdirSync(dataDir), [])
  assert.equal(JSON.stringify(res).includes(COOKIE_MARK), false)
  assert.equal(JSON.stringify(res).includes('Cookies'), false, '报告不应列出浏览器资料文件名')

  // 与 apply 无确认时一致：不扫描不写盘
  const denied = await migrate.applySurf({})
  assert.equal(denied.applied, false)
  assert.equal(denied.reason, 'confirm-required')
  assert.deepEqual(walk(surfDir), before)
  assert.deepEqual(readdirSync(dataDir), [])
})

test('dryRunSurf：损坏的旧 account JSON 只记 corrupt 并提示，不抛错、不中断其它账号清点', async () => {
  const surfDir = tempDir('surf')
  const badKey = accountKey('qq', '99999')
  writeFileSync(join(surfDir, `account-${badKey}.json`), '{broken')
  const goodKey = accountKey('qq', '10003')
  writeFileSync(join(surfDir, `account-${goodKey}.json`), JSON.stringify({ account: { platform: 'qq', selfId: '10003' }, history: [{ bvid: 'BV1xx411c7mD', at: T0 }] }))
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir, surfDir })
  const res = await migrate.dryRunSurf()
  assert.equal(res.accounts.length, 2)
  const bad = res.accounts.find((x) => x.key === badKey)
  assert.equal(bad.corrupt, true)
  assert.ok(res.notes.some((n) => n.includes('无法解析')))
  assert.equal(res.journal.history, 1)
})

// ============================ C. applySurf 安全门 ============================

test('applySurf：未 confirm 拒绝；目录缺失/空目录/目标落在旧目录内 都拒绝且不产生备份', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })

  // 未 confirm
  const { surfDir } = makeSurf()
  const before = walk(surfDir)
  let migrate = createMigrate({ store, clock, dataDir, surfDir })
  for (const arg of [undefined, {}, { confirm: false }, { confirm: 'yes' }, { confirm: 1 }]) {
    const res = await migrate.applySurf(arg)
    assert.equal(res.applied, false)
    assert.equal(res.reason, 'confirm-required')
  }
  assert.deepEqual(walk(surfDir), before)
  assert.equal(existsSync(join(dataDir, 'backups')), false)
  assert.equal(existsSync(join(dataDir, 'browser')), false)

  // 旧目录缺失
  migrate = createMigrate({ store, clock, dataDir, surfDir: join(dataDir, 'missing-surf') })
  assert.deepEqual(await migrate.applySurf({ confirm: true }), { applied: false, reason: 'no-surf-dir' })

  // 空旧目录：nothing-to-migrate，不建备份
  const emptySurf = tempDir('surf-empty')
  migrate = createMigrate({ store, clock, dataDir, surfDir: emptySurf })
  const empty = await migrate.applySurf({ confirm: true })
  assert.equal(empty.applied, false)
  assert.equal(empty.reason, 'nothing-to-migrate')
  assert.equal(existsSync(join(dataDir, 'backups')), false)

  // 目标目录放在旧数据目录里面 → 拒绝（不做任何改动）
  const inside = tempDir('surf-inside')
  mkdirSync(join(inside, 'profiles', '抖音'), { recursive: true })
  writeFileSync(join(inside, 'profiles', '抖音', 'Cookies'), 'x')
  migrate = createMigrate({ store, clock, dataDir, surfDir: inside })
  const res = await migrate.applySurf({ confirm: true, profileRoot: join(inside, 'browser') })
  assert.equal(res.applied, false)
  assert.equal(res.reason, 'target-inside-surf-dir')
  assert.equal(existsSync(join(inside, 'browser')), false)
})

// ============================ D. applySurf 全流程 ============================

test('applySurf：确认后先完整备份并逐文件哈希，再映射复制资料/帧、导入旧历史、写 migrations.surf；旧目录不删', async () => {
  const { surfDir, keyA, keyB } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir, surfDir })
  const before = walk(surfDir)

  const res = await migrate.applySurf({ confirm: true })
  assert.equal(res.applied, true)
  assert.equal(res.at, T0)
  const report = res.report
  assert.equal(report.status, 'applied')
  assert.equal(report.backup, res.backup)
  assert.match(report.backup, /^surf-\d+$/)
  assert.deepEqual(report.counts, {
    accounts: 2,
    historyFound: 4,
    historyImported: 3,
    historySkipped: 1,
    historyFailed: 0,
    deliveries: 1,
    pending: 1,
    framesFound: 3,
    framesCopied: 3,
    profilesFound: 2,
    profilesCopied: 1,
    profileFiles: 3,
  })

  // 1) 完整备份：payload 与原旧目录逐文件一致，manifest.json 逐文件留哈希
  const backupDir = join(dataDir, 'backups', res.backup)
  assert.deepEqual(walk(join(backupDir, 'payload')), before)
  const manifest = JSON.parse(readFileSync(join(backupDir, 'manifest.json'), 'utf8'))
  assert.equal(manifest.count, Object.keys(before).length)
  assert.equal(manifest.files.length, manifest.count)
  for (const row of manifest.files) {
    assert.equal(row.sha256, before[row.path], `备份清单哈希应等于原件：${row.path}`)
    assert.ok(row.bytes > 0)
  }
  assert.equal(manifest.files.some((r) => r.path.includes('profiles')), true)

  // 2) 浏览器资料：只搬默认站点「抖音」，原样目录复制；不支持的站点不搬
  assert.equal(readFileSync(join(dataDir, 'browser', '抖音', 'Cookies'), 'utf8'), `fake cookie ${COOKIE_MARK}`)
  assert.equal(readFileSync(join(dataDir, 'browser', '抖音', 'Local State'), 'utf8'), '{"fake":true}')
  assert.equal(readFileSync(join(dataDir, 'browser', '抖音', 'Default', 'Preferences.json'), 'utf8'), '{"fake":1}')
  assert.equal(existsSync(join(dataDir, 'browser', '小红书')), false)
  assert.deepEqual(report.profiles.map((p) => ({ site: p.site, copied: p.copied, files: p.files, replaced: p.replaced })), [
    { site: '抖音', copied: true, files: 3, replaced: false },
  ])

  // 3) 旧帧拷贝到 dataDir/frames/surf-legacy/（按账号 key 目录 + legacy 平铺）
  assert.equal(report.frames.copied, true)
  assert.equal(report.frames.images, 3)
  assert.equal(report.frames.meta, 2)
  assert.deepEqual(
    readFileSync(join(dataDir, 'frames', 'surf-legacy', keyA, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg')),
    Buffer.from([0xff, 0xd8, 0xff, 1, 2, 3]),
  )
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', keyB, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb.jpg')), true)
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', 'legacy', 'cccccccccccccccccccccccccccccccc.jpg')), true)
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', 'legacy', 'cccccccccccccccccccccccccccccccc.jpg.json')), true)

  // 4) 旧历史经 W10 journal.record 导入（legacy 作用域）：坏条目跳过，字段映射正确
  const journal = createJournal({ store, clock })
  assert.equal(report.history.imported, 3)
  assert.equal(report.history.skipped, 1)
  assert.equal(report.history.failed, 0)
  assert.equal(report.createdDiaryIds.length, 3)
  assert.equal(report.history.scopes.length, 2)
  const scopeA = report.history.scopes.find((s) => s.accountId === `legacy-surf:${keyA}`)
  const scopeB = report.history.scopes.find((s) => s.accountId === `legacy-surf:${keyB}`)
  assert.equal(scopeA.robotKey, `legacy-surf:${keyA}`)
  assert.equal(scopeA.imported, 2)
  assert.equal(scopeB.robotKey, `legacy-surf:${keyB}`)
  assert.equal(scopeB.imported, 1)
  const rowsA = await journal.list({ accountId: `legacy-surf:${keyA}`, robotKey: `legacy-surf:${keyA}`, limit: 10 })
  assert.equal(rowsA.length, 2)
  assert.deepEqual(rowsA.map((r) => r.title), ['旧历史二', '旧历史一'])
  assert.equal(rowsA[0].author, 'up乙')
  assert.equal(rowsA[0].summary, '想法二')
  assert.equal(rowsA[0].part, 2)
  assert.equal(rowsA[0].url, 'https://www.bilibili.com/video/BV1yy411c7mE?p=2')
  assert.equal(rowsA[0].key, 'bili:BV1yy411c7mE#p2')
  assert.equal(rowsA[0].site, 'bili')
  assert.equal(rowsA[0].trigger, 'auto')
  assert.equal(rowsA[0].publicOnly, false)
  assert.equal(rowsA[1].url, 'https://www.bilibili.com/video/BV1xx411c7mD')
  assert.equal(rowsA[1].summary, '想法一')
  assert.equal(rowsA[1].at, T0 - 3000)
  const rowsB = await journal.list({ accountId: `legacy-surf:${keyB}`, limit: 10 })
  assert.equal(rowsB.length, 1)
  assert.equal(rowsB[0].title, '旧历史三')
  // 隔离：别的账号作用域看不到
  assert.deepEqual(await journal.list({ accountId: 'some-other-account', limit: 10 }), [])

  // 5) fish.json：报告在 migrations.surf，状态与计数正确；绝不含 cookie 内容/资料文件名
  const fishText = readFileSync(join(dataDir, 'fish.json'), 'utf8')
  const db = JSON.parse(fishText)
  assert.equal(db.migrations.surf.status, 'applied')
  assert.equal(db.migrations.surf.backup, res.backup)
  assert.equal(db.migrations.surf.counts.historyImported, 3)
  assert.equal(fishText.includes(COOKIE_MARK), false, 'fish.json 不得含 cookie 内容')
  assert.equal(fishText.includes('Local State'), false, 'fish.json 不得列浏览器资料文件名')
  assert.equal(fishText.includes('faque'), false)
  // 旧设置只报告不启用：不写入任何配置/开关命名空间
  assert.deepEqual(db.interests, { seeds: [], learned: [] })
  assert.deepEqual(db.schedule, { slots: {}, claims: {} })
  assert.equal(JSON.stringify(report).includes(COOKIE_MARK), false)
  assert.equal(JSON.stringify(res).includes('Cookies'), false)
  assert.equal(JSON.stringify(report).includes(COOKIE_MARK), false)

  // 6) 旧数据目录原样保留，一个字节都不少
  assert.deepEqual(walk(surfDir), before)
  assert.equal(existsSync(surfDir), true)

  // 7) 幂等：再次 confirm 调用是 no-op，不新增备份、不重复导入
  const backupsList = readdirSync(join(dataDir, 'backups')).sort()
  const diaryBefore = db.diary.length
  const again = await migrate.applySurf({ confirm: true })
  assert.equal(again.applied, false)
  assert.equal(again.reason, 'already-applied')
  assert.deepEqual(readdirSync(join(dataDir, 'backups')).sort(), backupsList)
  assert.equal(readFish(dataDir).diary.length, diaryBefore)

  // 8) 回滚 surf：新建目标消失、被覆盖项还原、导入的旧日记行删除；旧目录与备份保留；可再次迁移
  const rb = await migrate.rollback() // auto：有已应用 surf → 先撤 surf
  assert.equal(rb.restored, true)
  assert.equal(rb.target, 'surf')
  assert.equal(rb.backup, res.backup)
  assert.equal(rb.removedDiaryRows, 3)
  assert.equal(existsSync(join(dataDir, 'browser', '抖音')), false)
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy')), false)
  assert.deepEqual(await journal.list({ accountId: `legacy-surf:${keyA}`, limit: 10 }), [])
  let after = readFish(dataDir)
  assert.equal(after.diary.length, 0)
  assert.deepEqual(after.history, {})
  assert.equal(after.migrations.surf.status, 'rolled-back')
  assert.equal(after.migrations.surf.removedDiaryRows, 3)
  assert.deepEqual(walk(surfDir), before, '回滚不删旧数据目录')
  assert.equal(existsSync(backupDir), true, '回滚保留备份供事故取证')
  // 重复回滚：没有已应用迁移 → restored:false
  const rbAgain = await migrate.rollback('surf')
  assert.equal(rbAgain.restored, false)
  assert.equal(rbAgain.reason, 'no-applied-migration')

  // 9) 回滚后可重新迁移：产生新的备份目录（同毫秒冲突 → surf-<at>-2），再次导入 3 条
  const reapplied = await migrate.applySurf({ confirm: true })
  assert.equal(reapplied.applied, true)
  assert.notEqual(reapplied.backup, res.backup)
  assert.equal(reapplied.report.counts.historyImported, 3)
  assert.equal((await journal.list({ accountId: `legacy-surf:${keyA}`, limit: 10 })).length, 2)
  assert.equal((await journal.list({ accountId: `legacy-surf:${keyB}`, limit: 10 })).length, 1)
  assert.equal(readFileSync(join(dataDir, 'browser', '抖音', 'Cookies'), 'utf8'), `fake cookie ${COOKIE_MARK}`)
})

test('applySurf：已有目标会被先快照再替换，回滚还原覆盖前内容；支持自定义 profileRoot 与 sites', async () => {
  const { surfDir, keyA } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const customRoot = join(tempDir('customprofiles'), 'my-browser-root')
  // 预置旧目标（迁移前已存在）与旧帧目标目录
  mkdirSync(join(customRoot, '抖音'), { recursive: true })
  writeFileSync(join(customRoot, '抖音', 'OLD.txt'), 'old-profile-content')
  mkdirSync(join(dataDir, 'frames', 'surf-legacy'), { recursive: true })
  writeFileSync(join(dataDir, 'frames', 'surf-legacy', 'old-frame.txt'), 'old-frame')
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir, surfDir })

  const res = await migrate.applySurf({ confirm: true, profileRoot: customRoot, sites: ['抖音', '小红书'] })
  assert.equal(res.applied, true)
  assert.equal(res.report.profileRoot, customRoot)
  assert.deepEqual(res.report.profiles.map((p) => [p.site, p.replaced, p.files]), [['抖音', true, 3], ['小红书', false, 1]])
  assert.equal(existsSync(join(customRoot, '抖音', 'Cookies')), true)
  assert.equal(existsSync(join(customRoot, '抖音', 'OLD.txt')), false)
  assert.equal(existsSync(join(customRoot, '小红书', 'Cookies')), true)
  assert.equal(existsSync(join(dataDir, 'browser')), false, '自定义 profileRoot 时不写默认 browser/')
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', 'old-frame.txt')), false)
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', keyA, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.jpg')), true)
  // 备份里有被覆盖目标的快照
  assert.equal(readFileSync(join(dataDir, 'backups', res.backup, 'target-before', `profile-${Buffer.from('抖音').toString('hex')}`, 'OLD.txt'), 'utf8'), 'old-profile-content')

  const rb = await migrate.rollback('surf')
  assert.equal(rb.restored, true)
  assert.equal(readFileSync(join(customRoot, '抖音', 'OLD.txt'), 'utf8'), 'old-profile-content')
  assert.equal(existsSync(join(customRoot, '抖音', 'Cookies')), false)
  assert.equal(existsSync(join(customRoot, '小红书')), false, '迁移前不存在的新建目标回滚时应删除')
  assert.equal(existsSync(join(dataDir, 'browser')), false)
  assert.equal(readFileSync(join(dataDir, 'frames', 'surf-legacy', 'old-frame.txt'), 'utf8'), 'old-frame')
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy', keyA)), false)
  assert.equal(readFish(dataDir).diary.length, 0)
})

test('applySurf：报告落盘失败（最终事务抛错）→ 自动撤销导入的日记行与文件目标，备份保留', async () => {
  const { surfDir } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const real = openStore({ file: join(dataDir, 'fish.json'), clock })
  let calls = 0
  // 第 1..3 次事务是 journal.record；第 4 次是写 migrations.surf —— 让它失败；之后的撤销事务放行。
  const store = {
    file: real.file,
    load: () => real.load(),
    snapshot: () => real.snapshot(),
    transact: (mutator) => {
      calls += 1
      if (calls === 4) return Promise.reject(new Error('simulated disk failure'))
      return real.transact(mutator)
    },
  }
  const migrate = createMigrate({ store, clock, dataDir, surfDir })
  await assert.rejects(() => migrate.applySurf({ confirm: true }), (e) => e.code === 'INTERNAL' && e.details?.reason === 'apply-failed')
  assert.equal(calls >= 5, true, '失败后应执行撤销事务')
  assert.equal(existsSync(join(dataDir, 'browser', '抖音')), false, '新建的资料目标应被撤销')
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy')), false, '新建的帧目标应被撤销')
  const db = readFish(dataDir)
  assert.equal(db.diary.length, 0, '已导入的旧历史行应被撤销')
  assert.deepEqual(db.history, {})
  assert.equal(db.migrations.surf, undefined)
  // 备份仍在 backups/ 供人工恢复
  const backups = readdirSync(join(dataDir, 'backups')).filter((n) => n.startsWith('surf-'))
  assert.equal(backups.length, 1)
  assert.equal(existsSync(join(dataDir, 'backups', backups[0], 'manifest.json')), true)
})

test('applySurf：旧目录没有任何可迁移内容之外的设置时仍可迁移；无 store 时只归档不导入历史', async () => {
  const surfDir = tempDir('surf')
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  writeFileSync(join(surfDir, 'settings.json'), JSON.stringify({ subscriptions: ['抖音'], autoShare: false }))
  // 无 store、无数据目录时 applySurf 返回 no-data-dir
  const noDir = createMigrate({ clock, surfDir })
  assert.equal((await noDir.applySurf({ confirm: true })).reason, 'no-data-dir')

  // 有 dataDir、有 fish.json v2、无 store：回退到文件读写，只归档设置并写 migrations.surf
  writeFileSync(join(dataDir, 'fish.json'), JSON.stringify(emptyFishV2(clock)))
  const migrate = createMigrate({ clock, dataDir, surfDir })
  const dry = await migrate.dryRunSurf()
  assert.deepEqual(dry.settings.subscriptions, ['抖音'])
  const res = await migrate.applySurf({ confirm: true })
  assert.equal(res.applied, true)
  assert.equal(res.report.settings.present, true)
  assert.deepEqual(res.report.settings.subscriptions, ['抖音'])
  const db = readFish(dataDir)
  assert.equal(db.migrations.surf.status, 'applied')
  const rb = await migrate.rollback('surf')
  assert.equal(rb.restored, true)
  assert.equal(readFish(dataDir).migrations.surf.status, 'rolled-back')
  // 无内容的二轮：已回滚可再次决定不迁移空内容（这里设置仍在 → 允许重新 apply）
  const again = await migrate.applySurf({ confirm: true })
  assert.equal(again.applied, true)
})

test('fix10 §5.3：migrate 无 store 回退写文件也走 redactDb（自由文本脱敏、exec 豁免不变）', async () => {
  const surfDir = tempDir('surf')
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  writeFileSync(join(surfDir, 'settings.json'), JSON.stringify({ subscriptions: ['抖音'] }))
  const dirty = emptyFishV2(clock)
  dirty.legacy = { note: '手机 13812345678 和 token: abc123', keep: '正常中文' }
  writeFileSync(join(dataDir, 'fish.json'), JSON.stringify(dirty))
  const migrate = createMigrate({ clock, dataDir, surfDir })
  const res = await migrate.applySurf({ confirm: true })
  assert.equal(res.applied, true)
  const raw = readFileSync(join(dataDir, 'fish.json'), 'utf8')
  assert.equal(raw.includes('13812345678'), false, '无 store 回退写不得残留手机号')
  assert.equal(raw.includes('abc123'), false, '无 store 回退写不得残留凭据')
  const disk = JSON.parse(raw)
  assert.equal(disk.migrations.surf.status, 'applied')
  assert.equal(disk.legacy.keep, '正常中文', '普通中文原样')
  assert.equal(disk.legacy.note.includes('***'), true)
})

// ============================ D2. 健壮性（L6）============================

test('备份落盘后 fsync：writeBackupBytes 与 surfs manifest 的写入都带 flush:true', () => {
  const src = readFileSync(join(PROJECT_ROOT, 'lib', 'migrate', 'index.mjs'), 'utf8')
  const start = src.indexOf('function writeBackupBytes')
  const end = src.indexOf('function writeFileAtomic', start)
  assert.ok(start > 0 && end > start, '找到 writeBackupBytes 与 writeFileAtomic')
  const body = src.slice(start, end)
  assert.match(body, /writeFileSync\(path,\s*bytes,\s*\{[^}]*flush:\s*true/)
  assert.match(src, /manifest\.json'\)[^\n]*flush:\s*true/)
})

test('applySurf：自动撤销失败不覆盖原始错误——包装错 cause 指向原错、链尾挂撤销错；快照缺失不删已有目标', async () => {
  const { surfDir } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const real = openStore({ file: join(dataDir, 'fish.json'), clock })
  const profileRoot = join(tempDir('customprofiles'), 'browser')
  mkdirSync(join(profileRoot, '抖音'), { recursive: true })
  writeFileSync(join(profileRoot, '抖音', 'OLD.txt'), 'old-profile-content')
  const originalError = new Error('simulated disk failure')
  let calls = 0
  const store = {
    file: real.file,
    load: () => real.load(),
    snapshot: () => real.snapshot(),
    transact: (mutator) => {
      calls += 1
      if (calls === 4) {
        // 模拟备份里的 target-before 快照丢了：撤销会因此失败
        for (const name of readdirSync(join(dataDir, 'backups')).filter((n) => n.startsWith('surf-'))) {
          rmSync(join(dataDir, 'backups', name, 'target-before'), { recursive: true, force: true })
        }
        return Promise.reject(originalError)
      }
      return real.transact(mutator)
    },
  }
  const migrate = createMigrate({ store, clock, dataDir, surfDir })
  let caught = null
  try { await migrate.applySurf({ confirm: true, profileRoot }) } catch (error) { caught = error }
  assert.ok(caught, '应抛错')
  assert.equal(caught.code, ERROR_CODES.INTERNAL)
  assert.equal(caught.details?.reason, 'apply-failed')
  assert.equal(caught.cause, originalError, '包出来的 FishError.cause 保留原始错误')
  assert.ok(caught.cause.cause, '撤销错误挂在 cause 链尾，不被吞掉')
  assert.equal(caught.cause.cause.code, ERROR_CODES.INTERNAL)
  assert.equal(String(caught.cause.cause.details?.reason || '').startsWith('snapshot-missing'), true)
  // 快照缺失时绝不能把已被替换的目标删掉
  assert.equal(existsSync(join(profileRoot, '抖音')), true, '目标目录仍在，没有因快照缺失被删除')
  assert.equal(existsSync(join(profileRoot, '抖音', 'Cookies')), true, '目标内容原样保留（迁移时复制的资料）')
  const db = readFish(dataDir)
  assert.equal(db.diary.length, 0, '日记行的撤销仍成功执行')
  assert.equal(db.migrations.surf, undefined)
  assert.equal(existsSync(join(dataDir, 'frames', 'surf-legacy')), false, '新建的帧目标被删除')
})

test('applySurf：原始错误本身是 FishError 时原样抛出，并沿 cause 链挂上撤销失败（不换错）', async () => {
  const { surfDir } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const real = openStore({ file: join(dataDir, 'fish.json'), clock })
  const profileRoot = join(tempDir('customprofiles'), 'browser')
  mkdirSync(join(profileRoot, '抖音'), { recursive: true })
  writeFileSync(join(profileRoot, '抖音', 'OLD.txt'), 'old-profile-content')
  const original = new FishError(ERROR_CODES.INTERNAL, '原始错误-必须原样保留', { reason: 'original-boom' })
  let calls = 0
  const store = {
    file: real.file,
    load: () => real.load(),
    snapshot: () => real.snapshot(),
    transact: (mutator) => {
      calls += 1
      if (calls === 4) {
        for (const name of readdirSync(join(dataDir, 'backups')).filter((n) => n.startsWith('surf-'))) {
          rmSync(join(dataDir, 'backups', name, 'target-before'), { recursive: true, force: true })
        }
        return Promise.reject(original)
      }
      return real.transact(mutator)
    },
  }
  const migrate = createMigrate({ store, clock, dataDir, surfDir })
  let caught = null
  try { await migrate.applySurf({ confirm: true, profileRoot }) } catch (error) { caught = error }
  assert.equal(caught, original, 'FishError 原样抛出')
  assert.equal(caught.details?.reason, 'original-boom')
  assert.ok(caught.cause, '撤销失败挂在原错误的 cause 上')
  assert.equal(String(caught.cause.details?.reason || '').startsWith('snapshot-missing'), true)
  assert.equal(existsSync(join(profileRoot, '抖音')), true, '目标目录未被删除')
})

test('rollback(surf)：target-before 快照缺失时报错停止，不删目标、db 迁移状态不变', async () => {
  const { surfDir } = makeSurf()
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const profileRoot = join(tempDir('customprofiles'), 'browser')
  mkdirSync(join(profileRoot, '抖音'), { recursive: true })
  writeFileSync(join(profileRoot, '抖音', 'OLD.txt'), 'old-profile-content')
  const migrate = createMigrate({ store, clock, dataDir, surfDir })
  const applied = await migrate.applySurf({ confirm: true, profileRoot })
  assert.equal(applied.applied, true)
  const beforeDb = readFish(dataDir)
  assert.equal(beforeDb.migrations.surf.status, 'applied')
  // 丢掉 target-before 快照
  rmSync(join(dataDir, 'backups', applied.backup, 'target-before'), { recursive: true, force: true })
  await assert.rejects(() => migrate.rollback('surf'),
    (e) => e instanceof FishError && e.code === ERROR_CODES.INTERNAL && String(e.details?.reason || '').startsWith('snapshot-missing'))
  assert.equal(existsSync(join(profileRoot, '抖音')), true, '快照缺失时不能把目标删掉')
  assert.equal(existsSync(join(profileRoot, '抖音', 'Cookies')), true)
  assert.deepEqual(readFish(dataDir), beforeDb, '回滚失败，db 保持迁移已应用状态（日记行、migrations.surf 都没动）')
})

test('rollback(fish)：跳过非 v1 形状/损坏的备份，自动挑最近合法 v1；只有坏备份时不回滚且 fish.json 不变', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const backs = join(dataDir, 'backups')
  mkdirSync(backs, { recursive: true })
  const goodRaw = JSON.stringify(v1Fixture(), null, 2)
  writeFileSync(join(backs, 'fish-v1-1000.json'), goodRaw)
  writeFileSync(join(backs, 'fish-v1-2000.json'), JSON.stringify({ version: 2, diary: [], history: {} }))
  writeFileSync(join(backs, 'fish-v1-3000.json'), JSON.stringify([1, 2, 3]))
  writeFileSync(join(backs, 'fish-v1-4000.json'), JSON.stringify({ version: 1, diary: 'not-an-array' }))
  writeFileSync(join(backs, 'fish-v1-5000.json'), '{not json')
  const v2Bytes = JSON.stringify({ ...emptyFishV2(), version: 2, diary: [{ id: 'new-row' }] }, null, 2)
  writeFileSync(join(dataDir, 'fish.json'), v2Bytes)
  const migrate = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  const res = await migrate.rollback('fish')
  assert.equal(res.restored, true)
  assert.equal(res.target, 'fish')
  assert.equal(res.backup, 'fish-v1-1000.json', '最新但形状不对的候选被跳过，回滚到更早的合法 v1')
  assert.deepEqual(readFish(dataDir), v1Fixture(), '恢复的是合法 v1 原件的逐字节内容')

  // 只有坏备份：auto 与 fish 都不回滚，fish.json 字节不变
  const dataDir2 = tempDir('fishdata')
  const backs2 = join(dataDir2, 'backups')
  mkdirSync(backs2, { recursive: true })
  writeFileSync(join(backs2, 'fish-v1-2000.json'), JSON.stringify({ version: 2, diary: [] }))
  writeFileSync(join(backs2, 'fish-v1-3000.json'), JSON.stringify({ version: 1, diary: 'oops' }))
  writeFileSync(join(backs2, 'fish-v1-4000.json'), '{broken')
  writeFileSync(join(dataDir2, 'fish.json'), v2Bytes)
  const migrate2 = createMigrate({ store: openStore({ file: join(dataDir2, 'fish.json'), clock }), clock, dataDir: dataDir2 })
  assert.deepEqual(await migrate2.rollback('fish'), { restored: false, target: 'fish', reason: 'no-backup' })
  assert.deepEqual(await migrate2.rollback('auto'), { restored: false, target: 'auto', reason: 'nothing-to-rollback' })
  assert.equal(readFileSync(join(dataDir2, 'fish.json'), 'utf8'), v2Bytes)
})

test('rollback(fish)：current.migrations.v1.backup 指到形状不对/损坏的备份时明确报错（区分两种原因），不回到 v2', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const backs = join(dataDir, 'backups')
  mkdirSync(backs, { recursive: true })
  writeFileSync(join(backs, 'fish-v1-2000.json'), JSON.stringify({ version: 2, diary: [], history: {} }))
  writeFileSync(join(backs, 'fish-v1-5000.json'), '{not json')
  writeFileSync(join(backs, 'fish-v1-1000.json'), JSON.stringify(v1Fixture()))
  const withRecord = (name) => {
    const v2 = { ...emptyFishV2(), version: 2, diary: [{ id: 'new-row' }] }
    v2.migrations = { v1: { backup: name } }
    return JSON.stringify(v2, null, 2)
  }
  const badShape = withRecord('fish-v1-2000.json')
  writeFileSync(join(dataDir, 'fish.json'), badShape)
  const m1 = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  await assert.rejects(() => m1.rollback('fish'),
    (e) => e instanceof FishError && e.details?.reason === 'backup-not-v1')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), badShape, '报错后 fish.json 保持不变')

  const corrupt = withRecord('fish-v1-5000.json')
  writeFileSync(join(dataDir, 'fish.json'), corrupt)
  const m2 = createMigrate({ store: openStore({ file: join(dataDir, 'fish.json'), clock }), clock, dataDir })
  await assert.rejects(() => m2.rollback('fish'),
    (e) => e instanceof FishError && e.details?.reason === 'backup-corrupt')
  assert.equal(readFileSync(join(dataDir, 'fish.json'), 'utf8'), corrupt, '报错后 fish.json 保持不变')
})

// ============================ E. 发布脚本 ============================

test('zip 读写：UTF-8 文件名、deflate + store 混合、CRC/长度校验、往返一致', () => {
  assert.equal(crc32(Buffer.from('123456789')), 0xcbf43926)
  const big = Buffer.from('鱼游记 '.repeat(400), 'utf8')
  const tiny = Buffer.from([1, 2, 3])
  const entries = [
    { name: 'docs/中文说明.md', data: Buffer.from('# 你好，鱼游记\n') },
    { name: 'big.txt', data: big },
    { name: 'tiny.bin', data: tiny },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ]
  const zip = createZip(entries, { mtime: T0 })
  const back = readZip(zip)
  assert.deepEqual(back.map((e) => e.name), entries.map((e) => e.name))
  for (const e of entries) {
    const hit = back.find((x) => x.name === e.name)
    assert.deepEqual(hit.data, e.data)
  }
  assert.equal(back.find((e) => e.name === 'big.txt').method, 8)
  assert.equal(back.find((e) => e.name === 'tiny.bin').method, 0)
  assert.equal(back.find((e) => e.name === 'empty.txt').method, 0)
  // 确定性：同样输入 + 同样 mtime → 同样字节
  assert.deepEqual(createZip(entries, { mtime: T0 }), zip)
  // 篡改 CRC：把某条目数据改一个字节 → readZip 抛错
  const idx = zip.indexOf(Buffer.from('tiny.bin')) + 'tiny.bin'.length
  const tampered = Buffer.from(zip)
  tampered[idx] ^= 0xff
  assert.throws(() => readZip(tampered), /CRC|长度|截断/)
  // 非法条目名被拒绝
  assert.throws(() => createZip([{ name: '../evil.txt', data: 'x' }]), /条目名非法/)
  assert.throws(() => createZip([{ name: '/abs.txt', data: 'x' }]), /条目名非法/)
  assert.throws(() => createZip([{ name: 'a/', data: 'x' }]), /条目名非法/)
  assert.throws(() => readZip(Buffer.from('not a zip')), /EOCD/)
})

test('forbiddenReason：运行数据/凭据/测试脚本/隐藏文件都被拒绝，正常发布文件放行', () => {
  for (const bad of ['fish.json', 'backups/a.json', 'browser/抖音/Cookies', 'audit.ndjson', 'tests/x.mjs', 'scripts/package.mjs',
    'lib/x.tmp', '.env', 'profiles/a', 'docs/.hidden', 'Cookies', 'Local State', 'fish-v1-123.json', 'x.log', 'db.sqlite']) {
    assert.notEqual(forbiddenReason(bad), '', `应拒绝 ${bad}`)
  }
  for (const good of ['package.json', 'index.mjs', 'lib/migrate/index.mjs', 'lib/accounts/browser.mjs', 'docs/architecture.md',
    'vendor/bilibili-browse-64e30a7/src/browser.ts', 'THIRD_PARTY/bilibili-browse/LICENSE', 'NOTICE', 'MANIFEST.sha256', 'client/panel.js']) {
    assert.equal(forbiddenReason(good), '', `应放行 ${good}`)
  }
})

test('buildPackage / verifyPackage：真实项目打成 zip，包内无运行数据/测试脚本，许可与清单逐文件通过', () => {
  const outDir = tempDir('pkg')
  const out = join(outDir, 'fish-diary-test.zip')
  const built = buildPackage({ root: PROJECT_ROOT, out })
  assert.equal(existsSync(out), true)
  assert.equal(built.sha256, sha(readFileSync(out)))
  assert.ok(built.fileCount > 20)
  assert.equal(built.version, '0.2.0')
  assert.equal(built.skipped.some((s) => s.path.startsWith('tests/') || s.path.startsWith('scripts/')), false, 'tests/scripts 不在白名单里，根本不会被收集')

  const entries = readZip(readFileSync(out))
  const names = entries.map((e) => e.name)
  for (const required of ['package.json', 'index.mjs', 'LICENSE', 'NOTICE', 'CHANGES.md', 'README.md', MANIFEST_NAME,
    'vendor/bilibili-browse-64e30a7/LICENSE', 'vendor/bilibili-browse-64e30a7/MANIFEST.sha256', 'THIRD_PARTY/bilibili-browse/LICENSE',
    'THIRD_PARTY/bilibili-browse/UPSTREAM-METADATA.txt', 'THIRD_PARTY/bilibili-browse/MANIFEST.sha256', 'lib/migrate/index.mjs', 'docs/privacy-boundary.md']) {
    assert.ok(names.includes(required), `包内应含 ${required}`)
  }
  // 整合阶段补：THIRD_PARTY 清单是纯文件名清单，逐条列出该目录下的两个上游副本文件（不含自身）
  const thirdRows = entries.find((e) => e.name === 'THIRD_PARTY/bilibili-browse/MANIFEST.sha256').data.toString('utf8').trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean)
  assert.deepEqual(thirdRows.sort(), ['LICENSE', 'UPSTREAM-METADATA.txt'])
  for (const name of names) {
    assert.equal(forbiddenReason(name), '', `包内不应出现禁止条目 ${name}`)
  }
  assert.equal(names.some((n) => n.startsWith('tests/') || n.startsWith('scripts/') || n.includes('/backups/') || n.includes('/browser/') || n === 'fish.json'), false)
  // LICENSE 与工作树一致
  assert.equal(sha(entries.find((e) => e.name === 'LICENSE').data), LICENSE_SHA256)
  // MANIFEST 覆盖包内除自身外每个文件
  const manifest = entries.find((e) => e.name === MANIFEST_NAME).data.toString('utf8').trimEnd().split('\n')
  assert.equal(manifest.length, names.length - 1)
  for (const line of manifest) {
    const [hash, path] = line.split('  ')
    assert.equal(sha(entries.find((e) => e.name === path).data), hash, `MANIFEST 哈希：${path}`)
  }
  // 校验通过；再打一次的字节相同（复现构建）
  const ok = verifyPackage(out, { root: PROJECT_ROOT })
  assert.equal(ok.ok, true, ok.errors.join('\n'))
  assert.deepEqual(ok.errors, [])
  assert.equal(ok.version, '0.2.0')
  const out2 = join(outDir, 'again.zip')
  buildPackage({ root: PROJECT_ROOT, out: out2 })
  assert.deepEqual(readFileSync(out2), readFileSync(out))
})

test('verifyPackage：篡改内容/混入禁止条目/混入未列文件 都会被拒绝', () => {
  const outDir = tempDir('pkg')
  const out = join(outDir, 'fish-diary-test.zip')
  buildPackage({ root: PROJECT_ROOT, out })
  const entries = readZip(readFileSync(out)).map((e) => ({ name: e.name, data: e.data }))
  const write = (name, list) => {
    const p = join(outDir, name)
    writeFileSync(p, createZip(list, { mtime: T0 }))
    return verifyPackage(p, { root: PROJECT_ROOT })
  }
  // 1) 篡改 README 内容（MANIFEST 不符）
  let tampered = entries.map((e) => (e.name === 'README.md' ? { ...e, data: Buffer.concat([e.data, Buffer.from('\n篡改\n')]) } : e))
  let res = write('tampered-readme.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('README.md') && m.includes('MANIFEST')), res.errors.join('\n'))

  // 2) 替换 LICENSE（哈希不符 + 与 MANIFEST 不符）
  tampered = entries.map((e) => (e.name === 'LICENSE' ? { ...e, data: Buffer.from('Attribution-NonCommercial-ShareAlike 4.0 International\nfake') } : e))
  res = write('tampered-license.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('LICENSE 哈希不符')), res.errors.join('\n'))
  assert.ok(res.errors.some((m) => m.includes('CC BY-NC-SA 4.0 原文') || m.includes('LICENSE 哈希不符')))

  // 3) 混入运行数据 fish.json / backups/ / browser/ / tests/
  tampered = [...entries, { name: 'fish.json', data: Buffer.from('{"accounts":{"bili":"cookie"}}') },
    { name: 'backups/fish-v1-1.json', data: Buffer.from('{}') }, { name: 'browser/抖音/Cookies', data: Buffer.from('secret') },
    { name: 'tests/leak.test.mjs', data: Buffer.from('//') }]
  res = write('with-junk.zip', tampered)
  assert.equal(res.ok, false)
  for (const bad of ['fish.json', 'backups/', 'browser/', 'tests/']) {
    assert.ok(res.errors.some((m) => m.includes(bad) && m.includes('禁止')), `应报告禁止条目 ${bad}：${res.errors.join(' | ')}`)
  }

  // 4) 未列入 MANIFEST 的正常路径文件
  tampered = [...entries, { name: 'docs/sneaky.md', data: Buffer.from('未列入清单') }]
  res = write('unlisted.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('未列入 MANIFEST') && m.includes('docs/sneaky.md')))

  // 5) 非合法 UTF-8 的 README（即使 MANIFEST 同步篡改也会被 UTF-8 检查拦下）
  const badUtf8 = Buffer.from([0xff, 0xfe, 0xfd])
  let list = entries.map((e) => (e.name === 'README.md' ? { ...e, data: badUtf8 } : e))
  const rebuilt = list.map((e) => (e.name === MANIFEST_NAME ? { ...e, data: Buffer.from(list.filter((x) => x.name !== MANIFEST_NAME).map((x) => `${sha(x.data)}  ${x.name}`).join('\n') + '\n') } : e))
  res = write('bad-utf8.zip', rebuilt)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('README.md') && m.includes('UTF-8')), res.errors.join('\n'))

  // 6) 根本不是 zip
  const bogus = join(outDir, 'bogus.zip')
  writeFileSync(bogus, 'not a zip')
  assert.equal(verifyPackage(bogus, { root: PROJECT_ROOT }).ok, false)

  // 7) 整合阶段补：THIRD_PARTY 清单被删/漏列/多列文件都会被拒绝；重算根 MANIFEST 也不能绕过
  const rebuildRoot = (list) => list.map((e) => (e.name === MANIFEST_NAME ? { ...e, data: Buffer.from(list.filter((x) => x.name !== MANIFEST_NAME).map((x) => `${sha(x.data)}  ${x.name}`).join('\n') + '\n') } : e))
  tampered = rebuildRoot(entries.map((e) => (e.name === 'THIRD_PARTY/bilibili-browse/MANIFEST.sha256' ? { ...e, data: Buffer.from('LICENSE\n') } : e)))
  res = write('thirdparty-missing-row.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('THIRD_PARTY') && m.includes('多出清单未列文件')), res.errors.join('\n'))
  tampered = rebuildRoot(entries.map((e) => (e.name === 'THIRD_PARTY/bilibili-browse/MANIFEST.sha256' ? { ...e, data: Buffer.from('LICENSE\nUPSTREAM-METADATA.txt\nEXTRA.txt\n') } : e)))
  res = write('thirdparty-extra-row.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('THIRD_PARTY') && m.includes('清单列出的文件不在包内')), res.errors.join('\n'))
  tampered = rebuildRoot(entries.filter((e) => e.name !== 'THIRD_PARTY/bilibili-browse/MANIFEST.sha256'))
  res = write('thirdparty-no-manifest.zip', tampered)
  assert.equal(res.ok, false)
  assert.ok(res.errors.some((m) => m.includes('缺少 THIRD_PARTY/bilibili-browse/MANIFEST.sha256')), res.errors.join('\n'))
})

test('checkRelease：当前工作树版本/元数据/许可/vendor 清单一致；缺文件或版本不一致会报错', () => {
  const res = checkRelease({ root: PROJECT_ROOT })
  assert.deepEqual(res.errors, [], res.errors.join('\n'))
  assert.equal(res.ok, true)
  assert.equal(res.version, '0.2.0')
  assert.equal(res.checklist.versionConsistent, true)
  assert.equal(res.checklist.licenseHash, true)
  assert.equal(res.checklist.vendorManifest, true)
  // 提醒项：CHANGES 还未合并的 worklog / 未完成桩（只提醒，不阻断）
  assert.ok(Array.isArray(res.warnings))
  assert.ok(res.stubCount >= 0)

  // 在临时副本上制造问题：版本不一致 + LICENSE 被改 + 许可证缺失
  const copy = tempDir('release-copy')
  const items = ['package.json', 'index.mjs', 'LICENSE', 'NOTICE', 'CHANGES.md', 'README.md', 'THIRD_PARTY', 'vendor']
  for (const it of items) {
    const src = join(PROJECT_ROOT, it)
    if (!existsSync(src)) continue
    cpSync(src, join(copy, it), { recursive: true })
  }
  let bad = checkRelease({ root: copy })
  assert.equal(bad.ok, true, bad.errors.join('\n'))
  writeFileSync(join(copy, 'index.mjs'), readFileSync(join(copy, 'index.mjs'), 'utf8').replace("version='0.2.0'", "version='9.9.9'"))
  writeFileSync(join(copy, 'LICENSE'), 'not the license')
  rmSync(join(copy, 'NOTICE'))
  bad = checkRelease({ root: copy })
  assert.equal(bad.ok, false)
  assert.ok(bad.errors.some((m) => m.includes('版本不一致')))
  assert.ok(bad.errors.some((m) => m.includes('LICENSE 哈希不符')))
  assert.ok(bad.errors.some((m) => m.includes('缺少必需文件/目录：NOTICE')))
  assert.equal(bad.checklist.versionConsistent, false)
})

test('fix9 V8-1 migrateFishV1 写盘前走 redactDb：备份保留原样、磁盘脱敏（exec 豁免）、写后复核通过', async () => {
  const dataDir = tempDir('fishdata')
  const clock = fakeClock(T0)
  const PH = '13800138000'
  const CK = 'fakeCookie9abc'
  const TK = 'abc123456789'
  const EX = 'execTok9zzz'
  const raw = v1Fixture()
  raw.diary.push({ id: 'old-2', title: '手机 ' + PH + ' Cookie: ' + CK })
  raw.inbox.m2 = { id: 'm2', text: 'token=' + TK + ' 手机 ' + PH }
  raw.jobs.job_1.exec = { payload: { text: '执行原文 13700137000 token=' + EX } }
  const origText = JSON.stringify(raw, null, 2)
  writeFileSync(join(dataDir, 'fish.json'), origText)
  const store = openStore({ file: join(dataDir, 'fish.json'), clock })
  const migrate = createMigrate({ store, clock, dataDir })
  const res = await migrate.migrateFishV1()
  assert.equal(res.migrated, true)
  assert.match(res.backup, /^fish-v1-\d+\.json$/)
  assert.equal(readFileSync(join(dataDir, 'backups', res.backup), 'utf8'), origText, '备份保留 v1 原样逐字节')
  const diskText = readFileSync(join(dataDir, 'fish.json'), 'utf8')
  assert.equal(diskText.includes(PH), false, '磁盘不得残留手机号')
  assert.equal(diskText.includes(CK), false, '磁盘不得残留 Cookie 值')
  assert.equal(diskText.includes(TK), false, '磁盘不得残留 token 值')
  const db = JSON.parse(diskText)
  assert.equal(db.version, FISH_STORE_VERSION)
  assert.equal(db.diary[0].title, '旧日记一')
  const old2 = db.diary.find((d) => d && d.id === 'old-2')
  assert.ok(old2, '旧日记行保留')
  assert.equal(old2.title.includes(PH), false)
  assert.equal(JSON.stringify(db.inbox.m2).includes(TK), false)
  assert.equal(JSON.stringify(db.inbox.m2).includes(PH), false)
  assert.equal(db.jobs.job_1.exec.payload.text, '执行原文 13700137000 token=' + EX, 'jobs[*].exec 原文豁免')
  assert.equal(db.migrations.v1.backup, res.backup)
  // 再次迁移幂等 no-op，不新增备份
  const backups = readdirSync(join(dataDir, 'backups')).sort()
  const again = await migrate.migrateFishV1()
  assert.deepEqual(again, { migrated: false, reason: 'already-v2', version: 2 })
  assert.deepEqual(readdirSync(join(dataDir, 'backups')).sort(), backups)
})
