import type { Ctx, PlatformAccounts } from 'aurabot'
import { registerBilibili } from './account-bili.js'
import { createSessions, desktopAvailable } from './sessions.js'
import { assertSite, platforms } from './sites.js'

export function registerAccounts(ctx: Ctx) {
  // Older hosts already provide these services.
  if (!ctx.createPlatformAccountBackend || ctx.get('platform-accounts') || ctx.get('bilibili'))
    return
  const backend = ctx.createPlatformAccountBackend()
  const sessions = createSessions(ctx, backend.profileRoot)
  const { status, withPage, check, openLogin } = sessions
  const provider = registerBilibili(ctx, backend)
  ctx.provide('platform-accounts', {
    status,
    withPage,
    check,
    openLogin,
    bilibili: () => provider,
  } satisfies PlatformAccounts)
  const list = () => ({
    ok: true,
    browser: !!ctx.puppeteer,
    desktop: desktopAvailable(),
    accounts: platforms.map(status),
  })
  ctx.server.get('/platform-accounts', list, { access: 'panel' })
  ctx.server.post(
    '/platform-accounts',
    async (req) => {
      const { action, site } = (await ctx.server.body(req)) as Record<string, string>
      assertSite(site)
      try {
        if (action === 'open') await openLogin(site)
        else if (action === 'check') await check(site)
        else if (action === 'cancel' || action === 'forget')
          await sessions.clear(site, action === 'forget')
        else return { ok: false, message: '不支持的操作' }
        return list()
      } catch (error) {
        return {
          ...list(),
          ok: false,
          message: error instanceof Error ? error.message : '访问失败',
        }
      }
    },
    { access: 'panel' },
  )
  return true
}
