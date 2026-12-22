import { Schema, type Ctx } from 'aurabot'

export function registerBilibili(
  ctx: Ctx,
  backend: ReturnType<NonNullable<Ctx['createPlatformAccountBackend']>>,
) {
  const { provider, forget, startScan, status, cancel } = backend
  ctx.provide('bilibili', provider)
  ctx.schema.set('bilibili.accounts', () => {
    const uids = provider.accounts()
    const label = !uids.length
      ? '请先在网上冲浪登录 B 站'
      : uids.length === 1
        ? '自动使用唯一账号（UID ' + uids[0] + '）'
        : '请选择来源账号'
    return Schema.union([
      Schema.const('').title(label),
      ...uids.map((uid) => Schema.const(uid).title('UID ' + uid)),
    ])
  })
  ctx.server.get('/bilibili/accounts', () => ({ ok: true, accounts: provider.accounts() }), {
    access: 'panel',
  })
  ctx.server.post(
    '/bilibili/accounts/forget',
    async (req) => {
      const { uid } = (await ctx.server.body(req)) as Record<string, string>
      forget(uid)
      return { ok: true }
    },
    { access: 'panel' },
  )
  ctx.server.post(
    '/bilibili/scan',
    async (req) => {
      const { action, ticket, requestId } = (await ctx.server.body(req)) as Record<string, string>
      if (action === 'start') {
        return {
          ok: true,
          ticket: startScan(requestId),
        }
      }
      if (action === 'status') return { ok: true, ...status(ticket) }
      if (action === 'cancel') {
        cancel(ticket)
        return { ok: true }
      }
      return { ok: false, message: '无效的扫码操作' }
    },
    { access: 'panel' },
  )
  return provider
}
