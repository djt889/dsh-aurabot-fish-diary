/**
 * W4（jobs + gateway）离线测试夹具：临时 fish.json + 假时钟 + 假审计 + 假执行器。
 * 不联网、不读写真实用户数据目录；归 W4 独占范围 tests/fixtures/gateway/**。
 */
import { join } from 'node:path'
import { openStore } from '../../../lib/store/index.mjs'
import { createBus } from '../../../lib/core/bus.mjs'
import { createJobs } from '../../../lib/jobs/index.mjs'
import { createGateway } from '../../../lib/gateway/index.mjs'
import { fakeClock, tempDir } from '../../helpers/fakes.mjs'

export const OWNER = { owner: true, role: 'owner', authority: 5, userId: '10001', platform: 'qq' }
export const MEMBER = { owner: false, role: 'member', authority: 1, userId: '20002', platform: 'qq', groupId: 'g1' }
export const MEMBER2 = { owner: false, role: 'member', authority: 1, userId: '20003', platform: 'qq', groupId: 'g1' }

export const DEFAULT_CONFIG = {
  write: false,
  comment: false,
  replyComment: false,
  follow: false,
  unfollow: false,
  like: false,
  favorite: false,
  coin: false,
  coins: 0,
  danmaku: false,
  autoShare: false,
  dmAutoReply: false,
  dmAutoSendVideo: false,
  approvalTtlSeconds: 600,
}

/**
 * 临时环境。opts.config 与默认值合并（返回的 config 是同一个可变对象，测试可直接改开关）。
 * opts.writers 为 {bili, douyin}；opts.timeoutMs 控制执行器超时（默认网关 30s）。
 */
export async function makeEnv(opts = {}) {
  const dir = tempDir('fish-w4-')
  const clock = fakeClock(opts.start)
  const file = join(dir, 'fish.json')
  const store = openStore({ file, clock })
  await store.load()
  const bus = createBus()
  const events = []
  for (const name of ['job.created', 'job.approved', 'job.retried', 'job.rejected', 'job.running', 'job.done', 'job.unknown', 'job.failed', 'job.expired', 'gateway.denied']) {
    bus.on(name, (payload) => events.push({ name, payload }))
  }
  const audits = []
  const audit = { record: async (entry) => { audits.push(entry) } }
  const config = { ...DEFAULT_CONFIG, ...(opts.config || {}) }
  const jobs = createJobs({ store, clock, audit, bus, config })
  const gateway = createGateway({
    store,
    jobs,
    config,
    audit,
    bus,
    clock,
    writers: opts.writers || {},
    timeoutMs: opts.timeoutMs,
    ...(opts.fallback ? { fallback: opts.fallback } : {}),
  })
  const actions = Object.freeze([
    'like',
    'favorite',
    'follow',
    'unfollow',
    'comment',
    'replyComment',
    'coin',
    'danmaku',
    'share',
    'dmReply',
    'dmSendVideo',
  ])
  /** 打开写总闸与全部分项开关（不含 share/dm 的自动开关）。 */
  function openAll() {
    config.write = true
    for (const key of ['comment', 'replyComment', 'follow', 'unfollow', 'like', 'favorite', 'coin', 'danmaku']) config[key] = true
  }
  return { dir, file, clock, store, bus, events, audits, audit, config, jobs, gateway, writers: opts.writers || {}, openAll }
}

/** 假写适配器：handlers 的键是动作名，值是固定返回体或 (intent) => 返回体；probe 可选。 */
export function makeWriter(handlers = {}) {
  const calls = []
  const probes = []
  const map = {}
  for (const [action, handler] of Object.entries(handlers)) {
    if (action === 'probe') continue
    map[action] = {
      execute: async (intent) => {
        calls.push({ action, intent })
        return typeof handler === 'function' ? handler(intent) : handler
      },
    }
  }
  return {
    actions: Object.keys(map),
    executors: () => map,
    probe: async (action, target) => {
      probes.push({ action, target })
      if (typeof handlers.probe === 'function') return handlers.probe(action, target)
      return { supported: true }
    },
    calls,
    probes,
  }
}

/** 一个「未实现」的假写适配器（与 W11/W12 桩同形：executors() 抛 NOT_IMPLEMENTED）。 */
export function stubWriter() {
  return {
    actions: ['like', 'comment'],
    executors() {
      const error = new Error('尚未实现：writer.executors')
      error.code = 'NOT_IMPLEMENTED'
      throw error
    },
    async probe() {
      const error = new Error('尚未实现：writer.probe')
      error.code = 'NOT_IMPLEMENTED'
      throw error
    },
  }
}

/** 群友申请评论的完整 intent（可覆盖字段）。 */
export function commentIntent(over = {}) {
  return {
    actor: MEMBER,
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: MEMBER.userId },
    action: 'comment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
    payload: { text: '这个视频讲得真好呀' },
    accountRef: { site: 'bili', uid: '1001' },
    idempotencyKey: 'key-comment-1',
    ...over,
  }
}

/** 从 intent 生成 jobs.create 入参。 */
export function createInput(intent) {
  return {
    actor: intent.actor,
    origin: intent.origin,
    action: intent.action,
    target: intent.target,
    ...(intent.payload !== undefined ? { payload: intent.payload } : {}),
    ...(intent.accountRef !== undefined ? { accountRef: intent.accountRef } : {}),
    ...(intent.ttlSeconds !== undefined ? { ttlSeconds: intent.ttlSeconds } : {}),
    idempotencyKey: intent.idempotencyKey,
  }
}

/** 在 store 里放一条 sharecenter 确认单（只写 shares 命名空间，模拟 W10 的已确认草稿）。 */
export async function seedShareItem(store, item) {
  return store.transact((db) => {
    if (!db.shares || typeof db.shares !== 'object') db.shares = { items: {}, destinations: [], daily: {} }
    if (!db.shares.items || typeof db.shares.items !== 'object') db.shares.items = {}
    db.shares.items[item.id] = item
    return true
  })
}
