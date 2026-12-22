import type { Ctx } from 'aurabot'
import { Client as PublicClient } from './public-client.js'

export function biliAccounts(ctx: Ctx) {
  return (
    ctx.platformAccounts?.bilibili() ||
    ctx.bilibili ||
    ctx.get<NonNullable<Ctx['bilibili']>>('bilibili')
  )
}
export function selectedUid(ctx: Ctx) {
  const ids = biliAccounts(ctx)?.accounts?.() || []
  const uid = String(ctx.config.accountUid || '')
  if (uid && !ids.includes(uid)) throw Error('所选哔哩哔哩账号已离线，请重新登录或重新选择。')
  if (!uid && ids.length > 1) throw Error('请选择一个哔哩哔哩账号后再浏览。')
  return uid || ids[0] || ''
}

export class Client extends PublicClient {
  constructor(private readonly ctx: Ctx) {
    super(
      () => '',
      (url, init) =>
        ctx.scope.run((signal) => fetch(url, { ...init, signal }), init?.signal ?? undefined),
    )
  }
  async status() {
    const uid = selectedUid(this.ctx)
    return { loggedIn: !!uid, uid, name: uid ? '哔哩哔哩' : '' }
  }
  override async get<T>(
    path: string,
    query: Record<string, string | number> = {},
    signed = false,
  ): Promise<T> {
    const uid = selectedUid(this.ctx)
    if (path === '/x/web-interface/wbi/search/type' || path === '/x/web-interface/view') {
      if (uid) {
        const account = biliAccounts(this.ctx)!.account(uid)
        if (path.endsWith('/type')) {
          const result = await account.internal('searchVideos', {
            keyword: query.keyword,
            options: { page: 1 },
          })
          if (!Array.isArray(result)) throw Error('哔哩哔哩账号服务未返回搜索结果')
          return { result } as T
        }
        if (query.bvid) {
          const info = await account.internal<T>('getVideoInfo', { bvid: query.bvid })
          if (!info) throw Error('所选哔哩哔哩账号无法读取这个视频')
          return info
        }
      }
    }
    return super.get<T>(path, query, signed)
  }
}
export { mediaUrl } from './public-client.js'
