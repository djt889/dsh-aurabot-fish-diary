/** W9 测试夹具：内存 store / bus / 假 memory / identity / policy / gateway / biliRead / douyinRead / understand。 */
export function createFakeStore(initial = {}) {
  let db = structuredClone({ version: 2, history: [], jobs: [], inbox: {}, diary: [], scores: {}, seen: {}, ...initial })
  let writes = 0
  return {
    async load() {
      return structuredClone(db)
    },
    async transact(fn) {
      const draft = structuredClone(db)
      const result = await fn(draft)
      db = draft
      writes++
      return result
    },
    async snapshot() {
      return structuredClone(db)
    },
    async close() {},
    get raw() {
      return db
    },
    get writes() {
      return writes
    },
  }
}

export function createFakeBus() {
  const events = []
  return {
    events,
    emit(name, payload) {
      events.push({ name, payload })
    },
    on() {
      return () => {}
    },
  }
}

export const OWNER_SECRET_SUMMARY = 'OWNER_SECRET_SUMMARY_主人的私密摘要不要外泄'

export function createFakeMemory() {
  const calls = { buildContext: [], recent: [], appendRecent: [], rememberExperience: [], getSharedSummary: [] }
  return {
    calls,
    async buildContext(input) {
      calls.buildContext.push(input)
      if (input && input.ownerId) return { summary: OWNER_SECRET_SUMMARY, recent: ['主人私密摘要'] }
      return { summary: '', recent: [] }
    },
    async recent(scopeKey, limit) {
      calls.recent.push({ scopeKey, limit })
      return []
    },
    async appendRecent(scopeKey, entry) {
      calls.appendRecent.push({ scopeKey, entry })
    },
    async rememberExperience(entry) {
      calls.rememberExperience.push(entry)
    },
    async getSharedSummary(ownerId) {
      calls.getSharedSummary.push(ownerId)
      return OWNER_SECRET_SUMMARY
    },
  }
}

export function createFakeIdentity({ biliOwners = { 'u-owner': '10001' }, douyinOwners = {} } = {}) {
  const calls = []
  return {
    calls,
    async resolve(input) {
      calls.push(input)
      const map = input.platform === 'bili' || input.platform === 'bilibili' ? biliOwners : (input.platform === 'douyin' ? douyinOwners : null)
      if (map && Object.hasOwn(map, input.userId)) return { ownerId: map[input.userId], role: 'owner' }
      return { ownerId: null, role: 'stranger' }
    },
  }
}

export function createFakePolicy({ owner = '10001', memberGroup = 'g-member', memberUser = '20002', classify } = {}) {
  const calls = { classify: [], guard: [], consume: [], withQuerySlot: [] }
  const denied = new Set()
  const quotas = {}
  return {
    calls,
    denied,
    quotas,
    async classify(input) {
      calls.classify.push(input)
      if (typeof classify === 'function') return classify(input)
      if (input.platform === 'qq') {
        if (String(input.userId) === String(owner)) {
          return { role: 'owner', ownerId: String(owner), userId: input.userId, ...(input.groupId ? { groupId: input.groupId } : {}) }
        }
        if (input.groupId === memberGroup && input.userId === memberUser) {
          return { role: 'member', userId: input.userId, groupId: input.groupId }
        }
      }
      return { role: 'stranger', userId: input.userId, ...(input.groupId ? { groupId: input.groupId } : {}) }
    },
    async guard(actor, capability) {
      calls.guard.push({ role: actor.role, capability, userId: actor.userId })
      if (denied.has(`${actor.role}:${capability}`)) {
        const error = new Error('权限不够哦')
        error.code = 'FORBIDDEN'
        throw error
      }
    },
    consume(kind, actor) {
      calls.consume.push({ kind, userId: actor.userId })
      const key = `${actor.userId}:${kind}`
      const left = quotas[key] ?? 3
      if (left <= 0) return { allowed: false, reason: '今天的次数用完啦' }
      quotas[key] = left - 1
      return { allowed: true, remaining: left - 1 }
    },
    async withQuerySlot(task, { actor, kind }) {
      calls.withQuerySlot.push({ userId: actor.userId, kind })
      const result = this.consume(kind, actor)
      if (!result.allowed) {
        const error = new Error(result.reason || '今天的次数用完啦')
        error.code = 'QUOTA_EXCEEDED'
        throw error
      }
      return task()
    },
  }
}

export function createFakeGateway(handler) {
  const state = { calls: [], probes: [], probeResult: null, probeError: null }
  return {
    ...state,
    get calls() {
      return state.calls
    },
    get probes() {
      return state.probes
    },
    setProbe(result, error) {
      state.probeResult = result
      state.probeError = error || null
    },
    async probe(action, target) {
      state.probes.push({ action, target })
      if (state.probeError) throw state.probeError
      return state.probeResult ?? { supported: true }
    },
    async execute(intent) {
      state.calls.push(intent)
      if (typeof handler === 'function') return handler(intent, state.calls.length)
      return { status: 'done', requestId: `req-${state.calls.length}`, action: intent.action, receipt: { id: `rcpt-${state.calls.length}` } }
    },
  }
}

export function createFakeBiliRead(detail = {}) {
  const calls = { resolveInput: [], videoDetail: [] }
  return {
    calls,
    async resolveInput(raw) {
      calls.resolveInput.push(raw)
      const bv = /\bBV[0-9A-Za-z]{10}\b/.exec(raw)
      if (bv) return { site: 'bili', kind: 'video', bvid: bv[0], url: `https://www.bilibili.com/video/${bv[0]}` }
      if (/bilibili\.com\/video\/BV/.test(raw)) return { site: 'bili', kind: 'video', bvid: raw.match(/BV[0-9A-Za-z]{10}/)[0], url: raw }
      if (/b23\.tv\//.test(raw)) return { site: 'bili', kind: 'video', bvid: 'BV1short001', url: raw }
      return { site: 'bili', kind: 'space', url: raw }
    },
    async videoDetail(ref) {
      calls.videoDetail.push(ref)
      return {
        bvid: ref.bvid,
        title: '测试用公开视频',
        author: '测试UP主',
        cover: 'https://i0.hdslb.com/cover.jpg',
        duration: 83,
        url: `https://www.bilibili.com/video/${ref.bvid}`,
        ...detail,
      }
    },
  }
}

export function createFakeDouyinRead(detail = {}) {
  const calls = { videoDetail: [] }
  return {
    calls,
    async videoDetail(input) {
      calls.videoDetail.push(input)
      return {
        id: '7300000000000000001',
        title: '测试用抖音视频',
        author: '抖音作者',
        cover: 'https://p3.douyinpic.com/cover.jpg',
        duration: 42,
        url: input.url,
        ...detail,
      }
    },
  }
}

export function createFakeUnderstand(result = {}) {
  const calls = []
  return {
    calls,
    async understand(video, opts) {
      calls.push({ video, opts })
      return { summary: '这是一条测试视频的摘要', points: ['要点一', '要点二'], sources: [video.url], ...result }
    },
  }
}

export function createFakeJobs(result) {
  const calls = []
  return {
    calls,
    async create(intent) {
      calls.push(intent)
      if (typeof result === 'function') return result(intent, calls.length)
      return result ?? { id: `job_${calls.length}`, status: 'pending' }
    },
  }
}

/** 模拟宿主 QQ 机器人：sendMessage 返回真实消息号。 */
export function createFakeCtxBots({ id = 'bot1', selfId = '10001', fail = false } = {}) {
  const sent = []
  const bot = {
    id,
    selfId,
    async sendMessage(channelId, element, options) {
      if (fail) throw new Error('network down')
      sent.push({ channelId, element, options })
      return { id: `qq-msg-${sent.length}` }
    },
  }
  return {
    sent,
    bots: {
      get(botId) {
        return String(botId) === String(id) || String(botId) === String(selfId) ? bot : null
      },
      list() {
        return [bot]
      },
    },
  }
}
