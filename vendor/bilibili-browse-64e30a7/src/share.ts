import {
  h,
  subscriptionChange,
  subscriptionStrategyFields,
  subscriptionTargetFields,
  resolveSubscriptionTarget,
  type ToolContext,
  type ToolSpec,
  type SubscriptionDecision,
} from 'aurabot'
import type { Ctx, Target, RoomTimeline, RoomMemory, PersonaService } from 'aurabot'
import { randomUUID } from 'node:crypto'
import { Journal, type Entry, type Destination } from './journal.js'
import { link } from './video.js'
import type { Account } from './migration.js'
import type { schedule } from './schedule.js'

type Robot = NonNullable<ReturnType<ReturnType<typeof schedule>['selected']>>
const same = (a: Target, b: Target) =>
  a.platform === b.platform && a.botId === b.botId && a.id === b.id && a.type === b.type
const matches = (b: Robot, row: { platform: string; botId?: string }) =>
  row.platform === b.platform && (!row.botId || row.botId === b.id)
type Owner = { platform: string; botId?: string; userId: string; role?: number }
const owners = (ctx: Ctx): Owner[] => ctx.root.config.owners ?? []
const feature = 'highlights'

function allowed(ctx: Ctx, bot: Robot, target: Target) {
  if (
    !target.id ||
    target.id.includes('*') ||
    !matches(bot, target) ||
    (bot.supports && !bot.supports('text', target.type))
  )
    return false
  const personal = target.type === 'private'
  if (personal) {
    if (
      target.id === bot.selfId ||
      !owners(ctx).some((o) => matches(bot, o) && o.role !== 4 && String(o.userId) === target.id)
    )
      return false
    const level = ctx.services
      .get('identity-directory')
      ?.level({ kind: 'user', platform: bot.platform, botId: bot.id, id: target.id })
    if (level !== undefined && level !== 5) return false
  }
  const access = ctx.accessOf({
    bot,
    authority: personal ? 5 : 1,
    type: target.type,
    channelId: target.id,
    userId: personal ? target.id : '',
  })
  return access === 'whitelisted' || (personal && access === 'owner')
}

export function recipients(ctx: Ctx, bot: Robot, journal: Journal) {
  const rows =
    journal.data.destinations?.[bot.id] ??
    owners(ctx)
      .filter((o) => matches(bot, o) && o.role !== 4 && o.userId)
      .map((o): Destination => ({
        type: 'private',
        id: String(o.userId),
        binding: 'owner:' + o.userId,
        mode: 'one',
      }))
  const unique = new Map(rows.map((r) => [r.binding, r]))
  return [...unique.values()]
    .map((row) => ({
      ...row,
      platform: bot.platform,
      botId: bot.id,
      selfId: bot.selfId,
    }))
    .filter((t) => allowed(ctx, bot, t))
}

function save(journal: Journal, bot: Robot, rows: Destination[]) {
  const old = journal.data.destinations
  journal.data.destinations = { ...old, [bot.id]: rows }
  try {
    journal.save()
  } catch (error) {
    journal.data.destinations = old
    throw error
  }
}

export function registerShares(
  ctx: Ctx,
  selected: () => Robot | undefined,
  journalOf: (bot: Robot) => Journal,
  active: () => boolean,
) {
  ctx.subscriptions!.register({
    name: '网上冲浪',
    features: [
      { id: feature, name: '有趣的视频与帖子', description: '自动浏览后挑选值得分享的内容' },
    ],
    origins() {
      const bot = selected()
      return bot && active() ? recipients(ctx, bot, journalOf(bot)) : []
    },
    async deduplicate({ target, feature: id, bindings, valid }) {
      const bot = selected()
      const failed = { ok: false, removed: 0 }
      if (
        !bot ||
        id !== feature ||
        bot.selfId !== target.selfId ||
        bot.id !== target.botId ||
        bot.platform !== target.platform ||
        !active() ||
        !allowed(ctx, bot, target)
      )
        return failed
      const journal = journalOf(bot)
      const saved = journal.data.destinations?.[bot.id]
      if (!saved) return failed
      const here = (r: Destination) => r.type === target.type && r.id === target.id
      const rows = saved.filter(here)
      const expected = new Set(bindings)
      if (
        rows.length < 2 ||
        rows.length !== bindings.length ||
        !rows.every((r) => expected.delete(r.binding) && r.mode === rows[0].mode) ||
        !valid()
      )
        return failed
      save(
        journal,
        bot,
        saved.filter((r) => !here(r) || r === rows[0]),
      )
      return { ok: true, removed: rows.length - 1 }
    },
    async cancel(request) {
      const bot = selected()
      if (
        !bot ||
        bot.selfId !== request.target.selfId ||
        request.feature !== feature ||
        !active() ||
        !request.valid()
      )
        return { ok: false, message: '订阅已失效。' }
      const journal = journalOf(bot)
      const rows = recipients(ctx, bot, journal)
      const row = rows.find((r) => same(r, request.target) && r.binding === request.binding)
      if (!row) return { ok: false, message: '原订阅已变更。' }
      const saved = journal.data.destinations?.[bot.id] ?? rows
      save(
        journal,
        bot,
        saved.filter((r) => r.binding !== row.binding),
      )
      return { ok: true, message: '已取消本会话的网上冲浪分享。' }
    },
  })
  let queue = Promise.resolve()
  async function manage(
    turn: ToolContext,
    args: Record<string, unknown>,
    decide?: SubscriptionDecision,
  ) {
    const s = await resolveSubscriptionTarget(ctx, turn, args)
    if (!s.ok) return s
    const bot = selected()
    if (
      !bot ||
      !matches(bot, s.target) ||
      bot.selfId !== s.selfId ||
      !s.valid() ||
      !active() ||
      s.request.authority !== 5 ||
      turn.session?.authority !== 5 ||
      !allowed(ctx, bot, s.target)
    )
      return { ok: false, message: '仅冲浪机器人当前账号的主人可以管理分享，目标必须在白名单中。' }
    const journal = journalOf(bot)
    const saved = journal.data.destinations?.[bot.id]
    const here = (r: Destination) => r.type === s.target.type && r.id === s.target.id
    const rows = saved ?? recipients(ctx, bot, journal)
    if (args.action === 'list')
      return {
        ok: true,
        message: s.label + (rows.some(here) ? ' 已订阅网上冲浪。' : ' 未订阅网上冲浪。'),
      }
    if (args.action === 'unsubscribe') {
      if (rows.some(here))
        save(
          journal,
          bot,
          rows.filter((r) => !here(r)),
        )
      return { ok: true, message: s.label + ' 已停止网上冲浪分享。' }
    }
    if (args.action !== 'subscribe' || !decide) return { ok: false, message: '请指定订阅操作。' }
    const existing = saved?.find(here)
    const strategy = decide(
      '网上冲浪分享',
      JSON.stringify(saved ?? []),
      !!saved?.length && !existing,
    )
    if (existing && !strategy) return { ok: true, message: s.label + ' 已订阅网上冲浪。' }
    const mode = strategy === 'all' ? 'all' : 'one'
    const next: Destination[] = strategy === 'replace' ? [] : (saved ?? []).filter((r) => !here(r))
    next.push({
      type: s.target.type,
      id: s.target.id,
      binding: existing?.binding ?? randomUUID(),
      mode,
    })
    save(
      journal,
      bot,
      next.map((r) => ({ ...r, mode })),
    )
    return {
      ok: true,
      message:
        s.label +
        ' 已订阅网上冲浪。' +
        (strategy === 'replace'
          ? '仅保留本次目标。'
          : mode === 'all'
            ? '全部推送。'
            : '每次随机选一个目标。'),
    }
  }
  return (turn: ToolContext): ToolSpec[] => {
    if (
      !active() ||
      ctx.root.config.debug ||
      !turn.target ||
      !turn.session?.platformTurn ||
      turn.session.authority !== 5
    )
      return []
    const bot = selected()
    if (!bot || !matches(bot, turn.target) || bot.selfId !== turn.selfId) return []
    return [
      {
        name: 'surf_subscription',
        description:
          '仅主人明确要求时订阅、退订或查询网上冲浪分享。默认发主人私聊，首次指定群后改发指定群。多个目标必须先问主人选全部、随机一处或替换。仅浏览请用 surf_browse。',
        properties: {
          action: { type: 'string', enum: ['subscribe', 'unsubscribe', 'list'] },
          ...subscriptionTargetFields,
          ...subscriptionStrategyFields(ctx, turn),
        },
        required: ['messageId', 'action'],
        execute(args) {
          const job = queue.then(() =>
            args.action === 'subscribe'
              ? subscriptionChange(ctx, turn, args, manage)
              : manage(turn, args),
          )
          queue = job.then(
            () => {},
            () => {},
          )
          return job
        },
      },
    ]
  }
}

export function sharing(
  ctx: Ctx,
  journal: Journal,
  active: () => boolean,
  account: Account,
  selected: () => Robot | undefined,
) {
  const onlineBot = () => {
    const b = selected()
    return b && b.platform === account.platform && b.selfId === account.selfId ? b : undefined
  }
  async function send(item: Entry, only?: Target, selfId = account.selfId) {
    const bot = onlineBot()
    if (!active() || !bot || ctx.root.config.debug || bot.selfId !== selfId)
      throw Error('机器人或推送范围已变更')
    const all = recipients(ctx, bot, journal)
    const targets = all.filter(
      (t) => (!only || same(only, t)) && !journal.hasShared(t, selfId, item),
    )
    if (only && !all.some((t) => same(only, t))) throw Error('机器人或推送范围已变更')
    if (!targets.length || !journal.take('share', Number(ctx.config.shareLimit ?? 3))) return false
    const event = link(item)
    const distribution = { event, candidates: targets.map((t) => t.binding) }
    let sent = false
    for (const row of targets) {
      if (
        !active() ||
        ctx.root.config.debug ||
        onlineBot()?.id !== bot.id ||
        !recipients(ctx, bot, journal).some((t) => t.binding === row.binding)
      )
        break
      const { platform, botId, type, id } = row
      const target = { platform, botId, type, id }
      const content = [h.text([item.thought, item.title, event].filter(Boolean).join('\n'))]
      if (item.cover && bot.supports?.('image', type)) content.push(h.image(item.cover))
      const result = await ctx.subscriptions!.publish({
        feature,
        key: event,
        source: { ...target, selfId },
        content,
        distribution,
      })
      if (!result.ok) ctx.logger.warn('网上冲浪分享未收到投递确认。')
      for (const receipt of result.receipts) {
        sent = true
        await remember(target, selfId, receipt.ids, item)
      }
    }
    return sent
  }
  async function remember(target: Target, senderId: string, ids: string[], item: Entry) {
    try {
      journal.recordDelivery(target, senderId, ids, item, Boolean)
    } catch (error) {
      ctx.logger.warn('分享已送达，保存引用来源失败', error)
    }
    try {
      const card = ctx.get<PersonaService>('persona')?.current(target)
      const timeline = ctx.get<RoomTimeline>('room-timeline')
      if (!card || !timeline?.enabled()) return true
      const text = '向会话分享了《' + item.title.slice(0, 120) + '》 ' + link(item)
      const { room } = timeline.read(target, senderId, card.id)
      await timeline.record(target, senderId, card.id, {
        role: 'assistant',
        speaker: card.name,
        text,
        at: Date.now(),
      })
      await ctx
        .get<RoomMemory>('room-memory')
        ?.remember(
          { room, persona: card.id, user: target.type === 'private' ? target.id : senderId },
          text,
        )
    } catch (error) {
      ctx.logger.warn('分享已送达，记录记忆失败', error)
    }
  }
  async function offer(item: Entry) {
    if (!active() || !item.thought || ctx.root.config.debug || !onlineBot()) return false
    return send(item)
  }
  const approving = new Set<string>()
  async function decide(id: string, accept: boolean) {
    const entry = journal.pending().find((p) => p.id === id)
    if (!entry) throw Error('审批已处理或过期')
    if (approving.has(id)) throw Error('正在处理这条分享')
    approving.add(id)
    try {
      if (accept && !(await send(entry.item, entry.target, entry.selfId)))
        throw Error('已发过或已达分享上限')
      journal.remove(id)
      return { ok: true }
    } finally {
      approving.delete(id)
    }
  }
  async function previewShare(target: Target, item: Entry) {
    const bot = onlineBot()
    if (
      !bot ||
      target.type !== 'group' ||
      !recipients(ctx, bot, journal).some((t) => same(t, target))
    )
      return '请先让主人为目标群订阅网上冲浪，并核对群白名单和框架会话权限。'
    if (!(await send(item, target))) return '已向该群分享过或已达分享上限。'
    return '已向群 ' + target.id + ' 发送《' + item.title + '》。'
  }
  function noticeOwner() {
    const bot = onlineBot()
    if (
      !bot ||
      !active() ||
      ctx.root.config.debug ||
      ctx.config.notifyOwner === false ||
      !bot.supports('text', 'private')
    )
      return
    for (const row of ctx.root.config.owners || []) {
      if (row.platform !== bot.platform || !matches(bot, row) || row.role === 4) continue
      const id = String(row.userId || '')
      if (!id || id.includes('*') || id === bot.selfId) continue
      const level = ctx.services
        .get('identity-directory')
        ?.level({ kind: 'user', platform: bot.platform, botId: bot.id, id })
      if (level !== undefined && level !== 5) continue
      const access = ctx.accessOf({ bot, authority: 5, type: 'private', channelId: id, userId: id })
      if (access === 'owner') return { bot, id }
    }
  }
  async function requestHelp(
    site: string,
    reason: 'login' | 'verify' | 'restricted',
    stillWaiting = () => true,
  ) {
    const target = noticeOwner()
    if (!target) return
    const notices = (journal.data.loginNotices ??= {})
    if (Date.now() - (notices[site] || 0) < 86400000) return
    const biliLogin = site === 'B站' && reason === 'login'
    const task = biliLogin
      ? '请主人在「网上冲浪 → 管理平台账号」扫码登录哔哩哔哩'
      : reason === 'login'
        ? '请主人在运行 AuraBot 的电脑上打开浏览器窗口登录'
        : reason === 'verify'
          ? '请主人在运行 AuraBot 的电脑上切到原浏览器窗口，亲自完成验证'
          : '当前网络访问受限，说明已暂停，稍后再试，不要求扫码'
    const fallback = biliLogin
      ? '主人，B站账号需要登录了。能帮我在「网上冲浪 → 管理平台账号」里扫个码吗？'
      : reason === 'restricted'
        ? '主人，我刷' + site + '时遇到网络限制了，我先歇会儿，晚点再试。'
        : '主人，我刚想刷' +
          site +
          '，' +
          (reason === 'verify'
            ? '遇到了人机验证。能帮我切到运行 AuraBot 的电脑上的浏览器窗口，验证一下吗？'
            : '需要登录。能帮我在运行 AuraBot 的电脑上登录一下吗？')
    let text = fallback
    try {
      const draft = await ctx.think(
        target.bot,
        {
          type: 'private',
          id: target.id,
        },
        '你刚刚在网上冲浪，' +
          site +
          ' 暂时无法继续。' +
          task +
          '。用当前人格私聊主人一句话，点明平台，不添加链接，不索取密码、验证码或 Cookie，不声称已发图片。只返回纯文本。',
        { key: 'surf-account-help', title: '冲浪登录提醒', noTools: true, timeoutMs: 30000 },
      )
      const message = ctx.text.clean(draft, '冲浪登录提醒').trim()
      if (
        message.includes(site) &&
        message.length <= 160 &&
        !/https?:|www\.|[<>]|密码|验证码|cookie|短信|\d{5}/i.test(message)
      )
        text = message
    } catch {}
    if (!stillWaiting()) return
    const fresh = noticeOwner()
    if (!fresh || fresh.id !== target.id || fresh.bot.id !== target.bot.id) return
    const receipt = await fresh.bot.sendPrivateMessage(fresh.id, h.text(text))
    if (ctx.text.sent(receipt)) {
      notices[site] = Date.now()
      journal.save()
      const room: Target = {
        platform: fresh.bot.platform,
        botId: fresh.bot.id,
        type: 'private',
        id: fresh.id,
      }
      const persona = ctx.get<PersonaService>('persona')?.current(room)
      const timeline = ctx.get<RoomTimeline>('room-timeline')
      if (persona && timeline?.enabled()) {
        await timeline.record(room, fresh.bot.selfId, persona.id, {
          role: 'assistant',
          speaker: persona.name,
          text,
          at: Date.now(),
        })
      }
    }
  }
  return { offer, decide, previewShare, requestHelp }
}
