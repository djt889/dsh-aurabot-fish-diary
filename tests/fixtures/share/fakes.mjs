/**
 * W10 离线夹具（tests/fixtures/share/** 归 W10）。纯内存，不读写真实数据目录、不联网。
 */
export function freshDb() {
  return {
    version: 2,
    meta: {},
    history: {},
    jobs: {},
    inbox: {},
    diary: [],
    scores: {},
    seen: {},
    usage: {},
    identities: { owners: [], bindings: [] },
    memory: { recent: {}, summaries: [], experiences: [] },
    social: { follows: {}, likes: {}, favorites: {}, relations: {} },
    shares: { items: {}, destinations: [], daily: {} },
    schedule: { slots: {}, claims: {} },
    interests: { seeds: [], learned: [] },
    accounts: { bili: [], douyin: [] },
    notices: {},
    migrations: {},
  }
}

/** 内存 store：接口对齐 lib/store（snapshot + transact），事务串行、草稿克隆后提交。 */
export function memoryStore(initial = freshDb()) {
  let state = structuredClone(initial)
  let queue = Promise.resolve()
  return {
    get raw() { return state },
    snapshot() { return state },
    transact(fn) {
      const run = async () => {
        const draft = structuredClone(state)
        const out = await fn(draft)
        state = draft
        return out
      }
      const p = queue.then(run, run)
      queue = p.then(() => {}, () => {})
      return p
    },
  }
}

export function collectingBus() {
  const events = []
  return {
    events,
    emit(event, payload) { events.push({ event, payload: payload === undefined ? undefined : structuredClone(payload) }) },
    names() { return events.map((e) => e.event) },
    byName(name) { return events.filter((e) => e.event === name) },
  }
}

export function fakeGateway(handler) {
  const calls = []
  return {
    calls,
    async execute(intent) {
      calls.push(structuredClone(intent))
      const n = calls.length
      if (handler) return handler(intent, n, calls)
      return { status: 'done', requestId: `req-${n}`, action: 'share', receipt: { id: `msg-${n}`, at: Date.now() } }
    },
  }
}

export const OWNER = Object.freeze({ owner: true, userId: 'owner-1', authority: 5 })
export const MEMBER = Object.freeze({ owner: false, userId: 'member-1', authority: 3 })

export function baseConfig(overrides = {}) {
  return {
    platform: 'qq',
    self: '10000',
    instance: 'bot-main',
    owner: '20000',
    groups: ['30001', '30002', '30003'],
    autoShare: true,
    requireOwnerConfirm: true,
    shareDaily: 3,
    quietStart: '23:00',
    quietEnd: '08:00',
    ...overrides,
  }
}

let seq = 0
export function sampleVideo(overrides = {}) {
  seq++
  return {
    site: 'bili',
    url: `https://www.bilibili.com/video/BV1xx411c7${String.fromCharCode(97 + (seq % 26))}${String.fromCharCode(97 + ((seq + 7) % 26))}`,
    title: '深海奇遇记',
    author: '海风观察',
    summary: 'up 主潜入深海拍摄的纪录片',
    ...overrides,
  }
}

export function groupTarget(chatId, extra = {}) {
  return { platform: 'qq', kind: 'group', botId: 'bot-main', selfId: '10000', chatId: String(chatId), ...extra }
}
