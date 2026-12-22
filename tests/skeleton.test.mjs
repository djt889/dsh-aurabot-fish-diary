/**
 * v1 骨架契约：每个模块工厂返回约定的方法名；桩方法统一抛 NOT_IMPLEMENTED。
 * 任何工作包替换实现后，本测试仍要求保留同名方法（可加方法，不可删）。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createAccounts } from '../lib/accounts/index.mjs'
import { createBilibiliProvider } from '../lib/accounts/bilibili.mjs'
import { createBrowserSessions } from '../lib/accounts/browser.mjs'
import { openStore, emptyFishV2, FISH_STORE_VERSION } from '../lib/store/index.mjs'
import { createAudit } from '../lib/audit/index.mjs'
import { createIdentity } from '../lib/identity/index.mjs'
import { createMemory } from '../lib/memory/index.mjs'
import { createPolicy, CAPABILITIES } from '../lib/policy/index.mjs'
import { createJobs, JOB_STATES, JOB_TERMINAL } from '../lib/jobs/index.mjs'
import { createGateway, ACTIONS } from '../lib/gateway/index.mjs'
import { createBiliRead } from '../lib/adapters/bili-read.mjs'
import { createDouyinRead } from '../lib/adapters/douyin-read.mjs'
import { createBiliWrite } from '../lib/adapters/bili-write.mjs'
import { createDouyinWrite, UNSUPPORTED_ACTIONS as DOUYIN_UNSUPPORTED_ACTIONS } from '../lib/adapters/douyin-write.mjs'
import { createTranscript } from '../lib/transcript/index.mjs'
import { createFrames } from '../lib/frames/index.mjs'
import { createUnderstand } from '../lib/understand/index.mjs'
import { createInterests } from '../lib/interests/index.mjs'
import { createSchedule } from '../lib/schedule/index.mjs'
import { createBrowse } from '../lib/browse/index.mjs'
import { createJournal } from '../lib/journal/index.mjs'
import { createSharecenter } from '../lib/sharecenter/index.mjs'
import { createPresenter } from '../lib/presenter/index.mjs'
import { createRouter } from '../lib/router/index.mjs'
import { createResponder } from '../lib/responder/index.mjs'
import { createInbound } from '../lib/inbound/index.mjs'
import { createSocial } from '../lib/social/index.mjs'
import { createNotify } from '../lib/notify/index.mjs'
import { createFallback, FALLBACK_KINDS, PLATFORM_WRITE_ACTIONS, PLATFORM_FAILURE_CODES, DEFAULT_TEMPLATES } from '../lib/fallback/index.mjs'
import { createTools, IMPLEMENTED } from '../lib/tools/index.mjs'
import { createVoice } from '../lib/voice/index.mjs'
import { createPanel } from '../lib/panel/index.mjs'
import { createMigrate } from '../lib/migrate/index.mjs'
import { createApp } from '../lib/app.mjs'
import { createFishService } from '../lib/service.mjs'
import { fakeClock } from './helpers/fakes.mjs'

const isNotImplemented = (error) => error?.code === 'NOT_IMPLEMENTED'
const rejectsNotImplemented = (fn) => assert.rejects(async () => fn(), isNotImplemented)
const throwsNotImplemented = (fn) => assert.throws(fn, isNotImplemented)

function shape(name, object, methods) {
  test(`骨架形状：${name}`, () => {
    for (const key of methods) assert.equal(typeof object[key], 'function', `${name}.${key} 应为函数`)
  })
}

const accounts = createAccounts({})
shape('createAccounts', accounts, ['register', 'list', 'status', 'select', 'openLogin', 'cancelLogin', 'checkLogin', 'forget', 'withPage', 'dispose'])
shape('createBilibiliProvider', createBilibiliProvider({}), ['accounts', 'account', 'forget'])
shape('createBrowserSessions', createBrowserSessions({}), ['status', 'withPage', 'check', 'openLogin', 'clear', 'dispose'])
shape('openStore', openStore({}), ['load', 'snapshot', 'transact', 'close'])
shape('createAudit', createAudit({}), ['record', 'query', 'redact', 'exportDiagnostics'])
shape('createIdentity', createIdentity({}), ['issueBindCode', 'confirmBind', 'revokeBind', 'resolve', 'isOwnerAccount', 'linkedAccounts'])
shape('createMemory', createMemory({}), ['appendRecent', 'recent', 'rememberExperience', 'experiences', 'getSharedSummary', 'setSharedSummary', 'buildContext'])
shape('createPolicy', createPolicy({}), ['classify', 'allowed', 'guard', 'consume', 'peek', 'withQuerySlot'])
shape('createJobs', createJobs({}), ['create', 'get', 'findByIdempotency', 'listPending', 'listForActor', 'approve', 'reject', 'expireDue', 'transition'])
shape('createGateway', createGateway({}), ['registerExecutor', 'execute', 'probe', 'capabilities'])
shape('createBiliRead', createBiliRead({}), ['resolveInput', 'hot', 'search', 'videoDetail', 'partDetail', 'userProfile', 'userVideos', 'followings', 'subtitles', 'comments', 'isPublic'])
shape('createDouyinRead', createDouyinRead({}), ['search', 'videoDetail', 'userProfile', 'userVideos', 'followings', 'comments', 'subtitle', 'captureFrames'])
shape('createBiliWrite', createBiliWrite({}), ['executors', 'probe'])
shape('createDouyinWrite', createDouyinWrite({}), ['executors', 'probe'])
shape('createTranscript', createTranscript({}), ['available', 'subtitles', 'transcribe', 'exportSubtitles'])
shape('createFrames', createFrames({}), ['capture', 'list', 'get', 'describe', 'prune'])
shape('createUnderstand', createUnderstand({}), ['understand', 'coverage'])
shape('createInterests', createInterests({}), ['seed', 'current', 'recordExposure', 'recordFeedback', 'setTemporary', 'scores'])
shape('createSchedule', createSchedule({}), ['plan', 'claim', 'complete', 'pickRobot', 'inQuietHours', 'tick'])
shape('createBrowse', createBrowse({}), ['preview', 'run', 'tick'])
shape('createJournal', createJournal({}), ['record', 'list', 'get', 'markInvalid'])
shape('createSharecenter', createSharecenter({}), ['offer', 'list', 'decide', 'publish', 'recent', 'quota'])
shape('createPresenter', createPresenter({}), ['video', 'text', 'approvalCard', 'sanitize'])
shape('createRouter', createRouter({}), ['envelopeFromEvent', 'targetOf', 'replyText', 'replyVideo'])
shape('createResponder', createResponder({}), ['handle', 'handleInbound'])
shape('createInbound', createInbound({}), ['start', 'stop', 'ingest', 'pollOnce'])
shape('createSocial', createSocial({}), ['record', 'query', 'relation', 'syncFollowings', 'summary'])
shape('createNotify', createNotify({}), ['block', 'pause', 'resume', 'paused', 'pending', 'owner'])
shape('createFallback', createFallback({}), ['classify', 'templates', 'pickTemplate', 'render', 'handleFailure', 'list', 'capabilityReport'])
// W13 实现版 createTools 返回 register/definitions/visibleNames/dispose（不再有 names）；names 列表叫 toolNames。
shape('createTools', createTools({}), ['register', 'definitions', 'visibleNames', 'dispose'])
shape('createVoice', createVoice({}), ['personaFor', 'compose', 'styleGuide'])
shape('createPanel', createPanel({}), ['routes', 'state', 'register'])
shape('createMigrate', createMigrate({}), ['migrateFishV1', 'dryRunSurf', 'applySurf', 'rollback'])

// 「桩统一抛 NOT_IMPLEMENTED」断言已于 2026-12-19 由 lead 移除：各工作包实现后桩会消失，
// 骨架契约只保留方法形状（上方 shape）与常量/结构断言。
void rejectsNotImplemented; void throwsNotImplemented; void IMPLEMENTED

test('骨架常量：动作 / 状态 / 能力', async () => {
  assert.ok(ACTIONS.includes('comment') && ACTIONS.includes('coin') && ACTIONS.includes('dmReply'))
  assert.deepEqual([...JOB_STATES], ['pending', 'approved', 'running', 'done', 'unknown', 'failed', 'rejected', 'expired'])
  assert.deepEqual([...JOB_TERMINAL], ['done', 'unknown', 'failed', 'rejected', 'expired'])
  assert.equal(CAPABILITIES.SEARCH, 'search')
  assert.ok(createBiliWrite({}).actions.includes('danmaku'))
  // W12 新契约：actions 列出全部已知动作（含抖音做不到的 coin/danmaku），由 UNSUPPORTED_ACTIONS 标出；
  // executors() 只给平台支持的，probe 对做不到的动作返回 supported:false + kind:'unsupported'（走降级，不重试、不绕过）。
  assert.ok(DOUYIN_UNSUPPORTED_ACTIONS.includes('coin') && DOUYIN_UNSUPPORTED_ACTIONS.includes('danmaku'))
  const dw = createDouyinWrite({})
  for (const action of ['coin', 'danmaku']) {
    assert.equal(dw.executors()[action], undefined, `${action} 不能有可执行执行器`)
    const probed = await dw.probe(action, {})
    assert.equal(probed.supported, false, `${action} 应探测为平台不支持`)
    assert.equal(probed.code, 'PLATFORM_UNSUPPORTED')
  }
  assert.deepEqual([...FALLBACK_KINDS], ['unsupported', 'blocked', 'failed', 'unknown'])
  assert.ok(PLATFORM_WRITE_ACTIONS.includes('comment') && PLATFORM_WRITE_ACTIONS.includes('dmSendVideo'))
  assert.equal(PLATFORM_WRITE_ACTIONS.includes('share'), false, 'share 是 QQ 内分享，不属于平台写降级')
  assert.equal(PLATFORM_FAILURE_CODES.PLATFORM_UNSUPPORTED, 'unsupported')
  assert.equal(PLATFORM_FAILURE_CODES.PLATFORM_VERIFY, 'blocked')
  assert.equal(PLATFORM_FAILURE_CODES.PLATFORM_REFUSED, 'failed')
  assert.equal(PLATFORM_FAILURE_CODES.UNKNOWN_SENT, 'unknown')
  assert.equal(Object.hasOwn(PLATFORM_FAILURE_CODES, 'WRITE_DISABLED'), false, '主人关闭写开关不降级')
  assert.ok(Array.isArray(DEFAULT_TEMPLATES) && DEFAULT_TEMPLATES.length >= 4)
})

test('fish.json v2 空结构：命名空间齐全且每次独立', () => {
  const clock = fakeClock(1000)
  const a = emptyFishV2(clock)
  const b = emptyFishV2(clock)
  assert.equal(FISH_STORE_VERSION, 2)
  assert.equal(a.version, 2)
  assert.deepEqual(a.meta.createdAt, 1000)
  assert.equal(a.meta.license, 'CC-BY-NC-SA-4.0')
  for (const key of ['history', 'jobs', 'inbox', 'diary', 'scores', 'seen', 'usage', 'identities', 'memory', 'social', 'shares', 'schedule', 'interests', 'accounts', 'notices', 'fallbacks', 'migrations']) {
    assert.ok(Object.hasOwn(a, key), `缺少 fish.json v2 命名空间：${key}`)
  }
  assert.deepEqual(a.fallbacks, { items: {} })
  a.diary.push({ id: 'x' })
  assert.equal(b.diary.length, 0, 'emptyFishV2 返回必须互不共享引用')
})

test('createApp 组装全部服务但不触碰磁盘；对外 fish 服务为只读契约', () => {
  const runtime = createApp({ ctx: {}, config: {}, now: fakeClock() })
  for (const key of ['accounts', 'identity', 'memory', 'policy', 'jobs', 'gateway', 'biliRead', 'douyinRead', 'biliWrite', 'douyinWrite', 'transcript', 'frames', 'understand', 'interests', 'schedule', 'browse', 'journal', 'presenter', 'router', 'notify', 'fallback', 'sharecenter', 'responder', 'inbound', 'social', 'voice', 'panel', 'migrate', 'tools']) {
    assert.ok(runtime[key], `runtime.${key} 未接线`)
  }
  assert.equal(typeof runtime.start, 'function')
  assert.equal(typeof runtime.stop, 'function')
  const service = createFishService(runtime)
  assert.equal(service.info().name, '鱼游记')
  assert.equal(service.info().license, 'CC-BY-NC-SA-4.0')
  assert.equal(Object.hasOwn(service, 'execute'), false, 'fish 服务不暴露写操作')
  assert.equal(typeof service.diary.list, 'function')
  assert.equal(typeof service.shares.recent, 'function')
})
