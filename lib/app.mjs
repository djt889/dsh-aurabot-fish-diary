/**
 * 组合根（架构师独占，工作包不修改）。index.mjs 的 apply() 只调用 createApp().start()。
 *
 * 所有模块在这里一次性实例化并注入 deps；模块之间只依赖接口。构造期不碰磁盘、
 * 不发网络请求（openStore 在骨架里是懒的；W2 实现后 load/transact 才读写）。
 * 过渡期（tools.IMPLEMENTED === false）：start() 同步调用 v0.1 的 install() 保持
 * 旧工具面与既有基线；W13 把 IMPLEMENTED 改为 true 后自动改走 tools.register。
 * accounts.register 若返回 {provided:false}（stub 占位）不抛错；W1 实现后在此提供
 * bilibili 与 platform-accounts。其余 start 钩子（inbound、panel）在微任务里尝试，
 * 只有 NOT_IMPLEMENTED 被忽略，其它异常写日志不打断宿主。
 */
import { join } from 'node:path'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createClock } from './core/clock.mjs'
import { createBus } from './core/bus.mjs'
import { ERROR_CODES } from './core/errors.mjs'
import { install } from './entry.mjs'
import { createAccounts } from './accounts/index.mjs'
import { openStore } from './store/index.mjs'
import { createAudit } from './audit/index.mjs'
import { createIdentity } from './identity/index.mjs'
import { createMemory } from './memory/index.mjs'
import { createPolicy } from './policy/index.mjs'
import { createJobs } from './jobs/index.mjs'
import { createGateway } from './gateway/index.mjs'
import { createBiliRead } from './adapters/bili-read.mjs'
import { createDouyinRead } from './adapters/douyin-read.mjs'
import { createBiliWrite } from './adapters/bili-write.mjs'
import { createDouyinWrite } from './adapters/douyin-write.mjs'
import { createTranscript } from './transcript/index.mjs'
import { createFrames } from './frames/index.mjs'
import { createUnderstand } from './understand/index.mjs'
import { createInterests } from './interests/index.mjs'
import { createSchedule } from './schedule/index.mjs'
import { createBrowse } from './browse/index.mjs'
import { createAutoAct } from './autoact/index.mjs'
import { createJournal } from './journal/index.mjs'
import { createSharecenter } from './sharecenter/index.mjs'
import { createPresenter } from './presenter/index.mjs'
import { createRouter } from './router/index.mjs'
import { createResponder } from './responder/index.mjs'
import { createSeeImage } from './responder/see-image.mjs'
import { createInbound } from './inbound/index.mjs'
import { createSocial } from './social/index.mjs'
import { createNotify } from './notify/index.mjs'
import { createVoice } from './voice/index.mjs'
import { createFallback } from './fallback/index.mjs'
import { createTools, IMPLEMENTED as TOOLS_IMPLEMENTED } from './tools/index.mjs'
import { createPanel } from './panel/index.mjs'
import { createMigrate } from './migrate/index.mjs'
import { provideFishService } from './service.mjs'
import { hostAwareConfig } from './config/host-defaults.mjs'
import { derivedConfig } from './config/derive.mjs'

function isNotImplemented(error) {
  return error?.code === ERROR_CODES.NOT_IMPLEMENTED
}

/** 取宿主提供的服务：优先 ctx.get(name)，兼容直接挂在 ctx 上的形状。 */
function serviceOf(ctx, name) {
  let value
  try { value = ctx && typeof ctx.get === 'function' ? ctx.get(name) : undefined } catch { value = undefined }
  if (value) return value
  try { value = ctx ? ctx[name] : undefined } catch { value = undefined }
  return value || null
}

// B 站私信只读：new_sessions 拿会话，fetch_session_msgs 拿消息（字段口径见 docs/worklog/W09.md）。
const BILI_NEW_SESSIONS_URL = 'https://api.vc.bilibili.com/session_svr/v1/session_svr/new_sessions'
// 消息记录接口在 svr_sync 下（不在 session_svr；v14 实测 session_svr 路径 HTTP 404，见 bilibili-API-collect private_msg.md）
const BILI_FETCH_SESSION_MSGS_URL = 'https://api.vc.bilibili.com/svr_sync/v1/svr_sync/fetch_session_msgs'

/**
 * 用 W1 biliRequest（自动选号、带 cookie、不落盘）实现入站模块需要的 messages 形状：
 * { newSessions(): session_list[], history(peer): messages[] }。只读、单次请求、不重试。
 */
function createBiliMessagesReader(callBiliRequest) {
  async function request(url, query) {
    const res = await callBiliRequest(url, query, {})
    const code = res && res.code !== undefined ? Number(res.code) : NaN
    if (Number.isFinite(code) && code !== 0) {
      const message = res && typeof res.message === 'string' && res.message ? res.message.slice(0, 160) : 'B 站私信接口没有成功。'
      const error = new Error(message)
      error.code = 'BILI_INBOX_FAILED'
      error.kind = 'unavailable'
      throw error
    }
    return res && typeof res === 'object' ? res : {}
  }
  return {
    async newSessions() {
      const res = await request(BILI_NEW_SESSIONS_URL, { build: 0, mobi_app: 'web' })
      const data = res.data && typeof res.data === 'object' ? res.data : res
      if (Array.isArray(data.session_list)) return data.session_list
      if (Array.isArray(data.sessions)) return data.sessions
      return []
    },
    async history(peer) {
      const talker = String(peer ?? '').trim()
      if (!talker) return []
      // 不带 size 时接口固定回 0 条（2026-12-22 实号核实），所以私信一直收不到。
      const res = await request(BILI_FETCH_SESSION_MSGS_URL, { talker_id: talker, session_type: 1, size: 20, build: 0, mobi_app: 'web' })
      const data = res.data && typeof res.data === 'object' ? res.data : res
      if (Array.isArray(data.messages)) return data.messages
      if (Array.isArray(data.items)) return data.items
      return []
    },
  }
}

/**
 * @param {{ ctx?: any, config?: Record<string, any>, plain?: (text: string) => any, now?: number | (() => number) }} [input]
 */
export function createApp(input = {}) {
  const ctx = input.ctx || {}
  // QQ 绑定（机器人实例 / 登录号 / 主人）留空时自动取宿主已有设置，见 lib/config/host-defaults.mjs。
  // 被精简掉的设置键由 derive.mjs 现场换算（档位、合并的开关、固定值）。
  const config = derivedConfig(hostAwareConfig(input.config || {}, ctx))
  const plain = input.plain || ((text) => text)
  const clock = createClock(input.now ?? Date.now)
  const bus = createBus({
    onError: (error, event) => {
      try { ctx.logger?.debug?.(`鱼游记：事件 ${event} 处理失败：${error?.message || error}`) } catch { /* 日志失败不影响主流程 */ }
    },
  })
  let dataDir = null
  try { dataDir = typeof ctx.dataDir === 'function' ? ctx.dataDir() || null : null } catch { dataDir = null }

  const services = {}
  const store = openStore({ file: dataDir ? join(dataDir, 'fish.json') : null, clock })
  const audit = createAudit({ dir: dataDir, clock, store })
  const accounts = createAccounts({ ctx, config, clock, bus, audit, store, ...(input.biliApp ? { biliApp: input.biliApp } : {}) })
  // accounts.register 必须在构造会读取/快照 bilibili、platform-accounts 的适配器之前完成（W1/W11 接口约定）。
  let accountRegistration
  try {
    accountRegistration = accounts.register(ctx)
  } catch (error) {
    if (!isNotImplemented(error)) throw error
    accountRegistration = { provided: false, reason: 'not-implemented' }
  }
  // B 站一律用自己的 App provider，不借宿主的网页 cookie 账号（2026-12-25 主人）
  const biliService = accounts.bilibili || serviceOf(ctx, 'bilibili')
  const platformAccounts = serviceOf(ctx, 'platform-accounts')
  // 用闭包转发，测试可在注册后替换 accounts.biliRequest 注入假实现（仍只走 W1 传输层）。
  const biliRequest = (...args) => accounts.biliRequest(...args)
  const biliMessages = createBiliMessagesReader(biliRequest)
  const identity = createIdentity({ store, clock, accounts, audit, config })
  const memory = createMemory({ store, clock, ctx })
  const policy = createPolicy({ config, store, clock, identity, bus, audit })
  const jobs = createJobs({ store, clock, audit, bus, config })
  const biliRead = createBiliRead({ ctx, bili: biliService, biliRequest, clock, config })
  const douyinRead = createDouyinRead({ ctx, platformAccounts, clock, config, ask: ctx.ask })
  const biliWrite = createBiliWrite({ ctx, bili: biliService, biliRequest, clock, config, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) })
  const douyinWrite = createDouyinWrite({ ctx, platformAccounts, clock, config })
  const gateway = createGateway({
    config, store, jobs, policy, audit, clock, bus,
    writers: { bili: biliWrite, douyin: douyinWrite },
    // fallback 在 notify/voice/router 之后创建；getter 延迟取，避免循环依赖。
    get fallback() { return services.fallback },
  })
  const transcript = createTranscript({ config, ctx, clock, biliRead, douyinRead })
  const frames = createFrames({
    config, dir: dataDir ? join(dataDir, 'frames') : null, store, clock, biliRead, douyinRead, ask: ctx.ask, ctx,
  })
  const understand = createUnderstand({ config, ask: ctx.ask, transcript, frames, clock, biliRead, douyinRead })
  const interests = createInterests({ config, store, clock })
  const schedule = createSchedule({
    config, store, clock, ask: ctx.ask, logger: ctx.logger,
    bots: () => { try { return ctx.bots?.list?.() || [] } catch { return [] } },
  })
  const journal = createJournal({ store, clock })
  const presenter = createPresenter({ plain })
  const router = createRouter({
    config, clock, presenter, gateway,
    get sharecenter() { return services.sharecenter },
  })
  const notify = createNotify({ config, clock, store, router, identity, logger: ctx.logger })
  // v1.1 自主互动：browse 看完视频后调用；直接走网关 autonomy 通道，做完私聊主人。
  const seeImage = createSeeImage({ config, ask: ctx.ask, ctx })
  // 刷抖音顺手收藏评论区表情包：同一次模型调用里挑，收藏走 douyinWrite，成功记到 social（getter：social 在后面才建）
  const autoact = createAutoAct({
    config, clock, store, gateway, ask: ctx.ask, notify, interests, logger: ctx.logger,
    douyinRead, douyinWrite, seeImage, get social() { return services.social },
    memeVault: () => serviceOf(ctx, 'meme-vault'),
    persona: () => ctx.chat?.persona?.current?.() || '',
  })
  const sharecenter = createSharecenter({
    config, store, clock, gateway, journal, memory, notify, router, presenter, bus, audit, schedule,
  })
  const browse = createBrowse({
    config, store, clock, interests, schedule, biliRead, douyinRead, understand,
    journal, sharecenter, memory, notify, policy, accounts, autoact,
    sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    // 插话：inbound 在后面才建，闭包里延迟取
    dmBusy: () => inbound.busy(),
  })
  async function groupJournal(env, role, text) {
    if (typeof ctx.chat?.logChat !== 'function') return
    const room = `group:${encodeURIComponent(env.chatId.slice(6))}#douyin/${encodeURIComponent(env.selfId || 'douyin-web')}`
    // 群友昵称可以叫 bot，不能让流水把他当成机器人。
    if (role === 'user') await ctx.chat.logChat(room, `群友·${env.senderName}`, text, env.senderId, { via: '抖音群聊', at: env.at, mid: env.messageId })
    else await ctx.chat.logChat(room, 'bot', text, '', { via: '抖音群聊' })
  }
  const responder = createResponder({
    config, router, presenter, memory, identity, policy, jobs, gateway, clock, store,
    biliRead, douyinRead, understand, ask: ctx.ask,
    // 抖音表情收藏（只在主人会话里，按消息号只点一次）与私信表情/图片识图（要开「截图看画面」）
    douyinWrite, seeImage,
    // 私信回复用框架当前的人格卡（和 QQ 里是同一个大肥鱼）
    persona: () => ctx.chat?.persona?.current?.() || '',
    // 抖音群友印象：宿主记忆模块的 room-memory（按群和人分开存）；记忆模块关着就是 undefined，群聊照常
    roomMemory: () => serviceOf(ctx, 'room-memory'),
    // 私信发表情：抖音自带的有名字表情优先；QQ 表情库（框架 stickers 模块，当前 QQ 号那一份）兜底，存成临时图片上传
    qqStickers: {
      list() {
        try {
          const bot = ctx.bots?.get?.(config.instance, config.platform || 'qq')
          const items = bot ? ctx.use?.('stickers')?.of?.(bot)?.available?.(40) : null
          return Array.isArray(items) ? items.map((i) => ({ md5: String(i.md5), name: String(i.name || ''), tags: Array.isArray(i.tags) ? i.tags.map(String) : [] })).filter((i) => i.md5 && i.name) : []
        } catch { return [] }
      },
      file(md5) {
        try {
          const pic = ctx.use?.('stickers')?.picture?.(md5)
          if (!pic?.bytes || !dataDir) return ''
          const ext = { 'image/gif': 'gif', 'image/png': 'png', 'image/webp': 'webp' }[pic.type] || 'jpg'
          const dir = join(dataDir, 'tmp')
          mkdirSync(dir, { recursive: true })
          const file = join(dir, `sticker-${String(md5).replace(/\W/g, '').slice(0, 32)}.${ext}`)
          writeFileSync(file, pic.bytes)
          return file
        } catch { return '' }
      },
    },
    // 主人会话抄进框架聊天流水：借主人 QQ 私聊房间，DSH 会话和记忆都能看到（via 标明来自哪个平台）
    journal: async (env, role, text) => {
      if (env.platform === 'douyin' && env.kind === 'group') return groupJournal(env, role, text)
      const owner = String(config.owner || ''), bot = String(config.instance || '')
      if (!owner || !bot || typeof ctx.chat?.logChat !== 'function') return
      const room = `private:${encodeURIComponent(owner)}#${config.platform || 'qq'}/${bot}`
      const via = env.platform === 'douyin' ? '抖音私信' : env.platform === 'bili' ? 'B站私信' : String(env.platform || '站内私信')
      await ctx.chat.logChat(room, role === 'user' ? (ctx.root?.config?.ownerName || '主人') : 'bot', text, role === 'user' ? owner : '', { via })
    },
    // 降级模块在 responder 之后创建；getter 延迟取，供 responder 统一走网关降级。
    get fallback() { return services.fallback },
  })
  const inbound = createInbound({ ctx, config, store, clock, responder, bus, accounts, biliRead, biliMessages, journal: groupJournal, douyinReader: douyinWrite.readOwnerDm, douyinPeek: douyinWrite.peekUnread, douyinEveryMs: 180000 })
  const social = createSocial({ store, clock, bus, config, ownerId: config.owner })
  services.social = social
  const voice = createVoice({ ctx, config })
  // 降级模块（W13）：网关终态非成功后由它发言+通知主人；capabilities 供面板能力标签。
  const fallback = createFallback({
    config, store, clock, router, notify, voice, presenter, bus, audit,
    random: input.random,
    // 站点 × 动作矩阵（gateway.capabilitiesBySite）；扁平 capabilities() 保留给旧调用方
    capabilities: () => gateway.capabilitiesBySite(),
  })
  services.fallback = fallback
  const panel = createPanel({ ctx, get runtime() { return runtime } })
  const migrate = createMigrate({
    store, clock, dataDir, ctx, config,
    // 旧版「网上冲浪」数据目录：由 lib/migrate 从 SDK 公开的 ctx.baseDir / ctx.dataDir() 自动定位
    // （data/modules/shangxueink/bilibili-browse 与 data/plugins/... 两种布局），也可用 config.surfDir 显式指定。
  })

  const runtime = {
    ctx, config, clock, bus, services,
    store, audit, accounts, identity, memory, policy, jobs, gateway,
    biliRead, douyinRead, biliWrite, douyinWrite,
    transcript, frames, understand, interests, schedule, browse, journal, autoact,
    presenter, router, notify, sharecenter, responder, inbound, social, voice, panel, migrate,
    fallback, biliMessages,
    started: false,
    legacyTools: false,
    run: 0,
    toolRegistration: null,
    accountRegistration,
    start() {
      if (runtime.started) return runtime
      runtime.started = true
      runtime.run = (runtime.run || 0) + 1
      const run = runtime.run
      const stale = () => runtime.started !== true || runtime.run !== run
      // stop() 关过 store；再次 start() 要重新接收事务，否则后续接线/心跳写入都会被拒。
      try { store.reopens?.() } catch { /* 忽略 */ }
      try {
        runtime.accountRegistration = accounts.register(ctx)
      } catch (error) {
        if (!isNotImplemented(error)) throw error
        runtime.accountRegistration = { provided: false, reason: 'not-implemented' }
      }
      runtime.fishService = provideFishService(ctx, runtime)
      // v1.1：主人重新登录成功 = 已处理掉登录失效 / 验证码；自动解除该站点的风控暂停，不用再去面板点恢复。
      try {
        runtime.offLoginResume?.()
        runtime.offLoginResume = bus.on('account.login', (ev) => {
          const site = ev && (ev.site === 'bili' || ev.site === 'douyin') ? ev.site : ''
          if (!site || ev.state !== 'signedIn') return
          Promise.resolve()
            .then(async () => { if (await notify.paused(site)) await notify.resume(site) })
            .catch(() => { /* 恢复失败不影响登录 */ })
        })
      } catch { /* 总线不可用时退回手动恢复 */ }
      if (!TOOLS_IMPLEMENTED) {
        install(ctx, config, plain)
        runtime.legacyTools = true
      }
      Promise.resolve().then(async () => {
        if (stale()) return
        // H5：启动时自动做一次只读 dry-run，把清点结果放进 runtime.migrate 状态；失败只记日志不打断宿主。
        try {
          await runtime.migrate.dryRun({ trigger: 'startup' })
        } catch (error) {
          if (!isNotImplemented(error)) {
            try { ctx.logger?.warn?.(`鱼游记启动清点旧版数据失败：${error?.message || error}`) } catch { /* 忽略 */ }
          }
        }
        if (stale()) return
        if (TOOLS_IMPLEMENTED) {
          const registration = await services.tools?.register?.(ctx, runtime)
          if (stale()) {
            // stop() 恰好发生在 register 完成之后：立即撤掉刚注册的工具与 60s 定时器，避免泄漏。
            try { registration?.dispose?.() } catch { /* 忽略 */ }
            return
          }
          runtime.toolRegistration = registration || null
        }
        if (stale()) return
        // O1：上次进程退出时停在半路的工单不猜结果，统一收口成 unknown 并私聊主人。
        // 放在 transport 接好之后、入站开轮询之前；通知失败只记日志，绝不阻塞启动；
        // 同一单 dedupeKey 固定，重复收口不会重复打扰主人。
        // B6：先补发上次启动没发出去的通知（每单最多 3 次）；超过后日志与面板通知日志如实标注「通知失败」。
        const restartNotice = '上次重启前这单可能执行到一半，不确定成没成，请去平台看一眼；确认没发的话可以让我重新建一单。'
        const restartFailedNotice = '上次重启前这单没有发出去（执行前就失败了），平台上不会有这条。需要的话可以让我重新建一单。'
        const warnRestartNotice = (id, info = {}) => {
          const reason = typeof info.reason === 'string' && info.reason ? info.reason : 'send-failed'
          const attempts = Number(info.attempts) || 1
          const tail = info.exhausted === true
            ? `累计 ${attempts} 次未送达，已停止自动重试（面板通知日志已标通知失败）`
            : `第 ${attempts} 次未送达，下次启动会再试`
          try { ctx.logger?.warn?.(`鱼游记重启收口通知失败（单号 ${id}）：${reason}；${tail}`) } catch { /* 忽略 */ }
        }
        try {
          const retried = await notify.retryFailed?.('restart-')
          for (const item of retried?.items || []) {
            if (item.notified !== true) warnRestartNotice(item.id || item.key, item)
          }
        } catch (error) {
          try { ctx.logger?.warn?.(`鱼游记补发失败通知出错：${error?.message || error}`) } catch { /* 忽略 */ }
        }
        try {
          const recovered = await jobs.recoverStale()
          for (const item of recovered?.recovered || []) {
            try {
              const res = await notify.owner({
                kind: 'restart',
                dedupeKey: `restart-${item.id}`,
                retryable: true,
                // recoverStale 收成 failed 的单已确定没发出，不能说「不确定」。
                text: item.state === 'failed' ? restartFailedNotice : restartNotice,
              })
              if (res?.notified !== true) warnRestartNotice(item.id, res)
            } catch (error) {
              warnRestartNotice(item.id, { reason: error?.message || 'send-failed' })
            }
          }
        } catch (error) {
          if (!isNotImplemented(error)) {
            try { ctx.logger?.warn?.(`鱼游记重启收口失败：${error?.message || error}`) } catch { /* 忽略 */ }
          }
        }
        if (stale()) return
        await inbound.start()
        if (stale()) { try { await inbound.stop() } catch { /* 忽略 */ } ; return }
        await panel.register(ctx)
        if (stale()) { try { panel.unregister?.() } catch { /* 忽略 */ } ; return }
      }).catch((error) => {
        if (isNotImplemented(error)) return
        try { ctx.logger?.warn?.(`鱼游记后台接线失败：${error?.message || error}`) } catch { /* 忽略 */ }
      })
      return runtime
    },
    /**
     * 停止本运行时：撤工具与 60s 定时器、停入站钩子、撤面板路由、释放账号票据/会话、关 store。
     * 可重复调用；之后可以再次 start()（重新注册，不叠加）。
     */
    async stop() {
      runtime.started = false
      runtime.run = (runtime.run || 0) + 1
      const registration = runtime.toolRegistration
      runtime.toolRegistration = null
      const offLogin = runtime.offLoginResume
      runtime.offLoginResume = null
      const stops = [
        () => offLogin?.(),
        () => registration?.dispose?.(),
        () => services.tools?.dispose?.(),
        () => inbound.stop(),
        () => panel.unregister?.(),
        () => accounts.dispose(),
        () => store.close(),
      ]
      const failures = []
      for (const fn of stops) {
        try { await fn() } catch (error) { if (!isNotImplemented(error)) failures.push(error) }
      }
      if (failures.length) throw failures[0]
    },
    /** 宿主模块卸载钩子（SDK kernel 调 exports.dispose()）；等价于 stop()。 */
    async dispose() {
      return runtime.stop()
    },
    /**
     * 宿主定时器每 60 秒调用一次（由 W13 tools.register 用 ctx.setInterval 挂上）。
     * 先让审批单过期，再让调度器检查两窗 / 补跑 / 到点调用 browse。
     * 尚未实现的钩子抛 NOT_IMPLEMENTED 时忽略；其它异常向上抛给定时器日志。
     */
    async tick(now = clock.now()) {
      const out = { expired: 0, schedule: null }
      try { out.expired = await jobs.expireDue(now) } catch (error) { if (!isNotImplemented(error)) throw error }
      try { out.schedule = await schedule.tick(now) } catch (error) { if (!isNotImplemented(error)) throw error }
      // 抖音评论区有人回复 / @ 她：自己限 10 分钟一轮，不拖住定时器
      autoact.checkReplies().catch(() => {})
      // B 站 App 绑定快到期或失效：提醒主人一次（同一件事 dedupeKey 只发一次）
      try {
        const n = accounts.biliApp?.notice?.()
        if (n) notify.owner({ kind: 'notice', dedupeKey: n.key, text: n.text }).catch(() => {})
      } catch { /* 忽略 */ }
      return out
    },
  }

  services.tools = createTools({ runtime, getRuntime: () => runtime })
  services.panel = panel
  services.migrate = migrate
  runtime.tools = services.tools
  return runtime
}
