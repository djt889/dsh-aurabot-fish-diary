import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Ctx, PersonaService, Target } from 'aurabot'

type Robot = { platform: string; id: string; selfId: string }
export const robotKey = (b: Robot) => JSON.stringify([b.platform, b.id, b.selfId])
export const online = (ctx: Ctx) =>
  ctx.bots.list().filter((b) => b.status === 'online' && b.selfId && b.id)
export function schedule(ctx: Ctx) {
  const file = ctx.dataDir('schedule.json')
  const state: { robot?: string; slot?: string } = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : {}
  function persist(patch: typeof state) {
    const temp = file + '.' + randomUUID() + '.tmp'
    writeFileSync(temp, JSON.stringify({ ...state, ...patch }))
    renameSync(temp, file)
    Object.assign(state, patch)
  }
  function selected() {
    const choices = online(ctx)
    const key = ctx.config.robot || state.robot
    if (key) return choices.find((b) => robotKey(b) === key)
    return choices.length === 1 ? choices[0] : undefined
  }
  function slot(now: number) {
    const local = new Date(now + 8 * 3600000).toISOString()
    const time = local.slice(11, 16)
    const period =
      time >= '11:15' && time < '12:00' ? 'am' : time >= '16:45' && time < '18:00' ? 'pm' : ''
    return period && local.slice(0, 10) + '/' + period
  }
  function claim(now: number, bot: Robot) {
    const key = slot(now)
    const current = selected()
    if (!current || robotKey(current) !== robotKey(bot) || !key || state.slot === key) return false
    persist({ slot: key, robot: robotKey(bot) })
    return true
  }
  return {
    selected,
    claim,
    due(now: number) {
      const key = slot(now)
      return !!key && key !== state.slot
    },
  }
}

export const home = (bot: Robot): Target => ({
  platform: bot.platform,
  botId: bot.id,
  type: 'private',
  id: bot.selfId,
})
export function currentCard(ctx: Ctx, bot: Robot) {
  const card = ctx.get<PersonaService>('persona')?.current(home(bot))
  return { id: card?.id || ctx.root.config.persona?.current || '', name: card?.name || '' }
}
export function topics(ctx: Ctx, id: string, legacy: string[] = []) {
  const local = ctx.config.personaInterests?.[id]
  const words =
    Array.isArray(local) && local.some((s) => String(s).trim())
      ? local
      : ctx.config.interests?.length
        ? ctx.config.interests
        : legacy
  return [
    ...new Set<string>(
      (Array.isArray(words) ? words : []).map((s) => String(s).trim().slice(0, 80)).filter(Boolean),
    ),
  ].slice(0, 50)
}
