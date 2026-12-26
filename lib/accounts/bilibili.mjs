/**
 * 鱼游记自有 B 站 provider（归属：accounts）：全部走 B 站手机 App 凭据（bili-app.mjs），不再用网页 cookie（2026-12-25 主人）。
 * 形状沿用 SDK BilibiliService：accounts(): string[]；account(uid) → { internal(action, params), comments }，
 * 读写适配器（bili-read / bili-write / at）不用跟着改。
 * request 是 accounts.biliRequest（App 签名，返回平台 envelope {code,message,data}）。
 */
import { ERROR_CODES, FishError } from '../core/errors.mjs'

function normalizeUid(uid) {
  let text = ''
  if (typeof uid === 'string') text = uid.trim()
  else if (typeof uid === 'number' && Number.isFinite(uid)) text = String(uid)
  if (!/^\d{1,32}$/.test(text)) throw new FishError(ERROR_CODES.INVALID_INPUT, '无效的哔哩哔哩账号 UID')
  return text
}

const NOT_BOUND = '还没有可用的 B 站账号，请到鱼游记面板「账号管理」点「绑定 B 站 App」扫码。'

/**
 * @param {{ getApp?: () => any, request?: (path: string, query?: any, opts?: any) => Promise<any> }} [deps]
 */
export function createBilibiliProvider(deps = {}) {
  const options = deps && typeof deps === 'object' ? deps : {}

  function app() {
    try { return typeof options.getApp === 'function' ? options.getApp() || null : null } catch { return null }
  }

  function accounts() {
    const a = app()
    try {
      if (!a || typeof a.usable !== 'function' || !a.usable()) return []
      const mid = String(a.info?.()?.mid || '').trim()
      return /^\d{1,32}$/.test(mid) ? [mid] : []
    } catch {
      return []
    }
  }

  /** 调一次接口，code 不是 0 就抛带平台码的错（sdkError / fromBiliError 按码分类）。 */
  async function call(path, params = {}, method = 'GET') {
    if (typeof options.request !== 'function') throw new FishError(ERROR_CODES.NOT_CONFIGURED, NOT_BOUND)
    const res = method === 'POST'
      ? await options.request(path, {}, { method: 'POST', form: params })
      : await options.request(path, params, { method: 'GET' })
    const code = Number(res?.code)
    if (code !== 0) {
      const error = new Error(`B 站返回 ${Number.isFinite(code) ? code : '格式不对'}`)
      error.code = Number.isFinite(code) ? code : -1
      error.apiCode = error.code
      throw error
    }
    return res.data
  }

  async function aidOf(bvid) {
    const v = await call('/x/web-interface/view', { bvid })
    const aid = String(v?.aid ?? '')
    if (!/^\d+$/.test(aid)) throw Object.assign(new Error('B 站返回 -404'), { code: -404, apiCode: -404 })
    return aid
  }
  async function postReply(fields) {
    const d = await call('/x/v2/reply/add', { type: 1, plat: 2, ...fields }, 'POST')
    // rpid 超出 JS 安全整数，取字符串版
    return { rpid: String(d?.rpid_str ?? d?.rpid ?? '') }
  }

  function internalFor(mid) {
    // attribute：0 没关注，1 悄悄关注，2 关注，6 互相关注，128 拉黑
    const following = (d) => [1, 2, 6].includes(Number(d?.attribute))
    const actions = {
      isFollowing: async ({ uid }) => following(await call('/x/relation', { fid: uid })),
      followUser: async ({ uid }) => { await call('/x/relation/modify', { fid: uid, act: 1, re_src: 11 }, 'POST'); return true },
      unfollowUser: async ({ uid }) => { await call('/x/relation/modify', { fid: uid, act: 2, re_src: 11 }, 'POST'); return true },
      getFollowedUsers: async ({ maxPages = 10 } = {}) => {
        const all = []
        for (let pn = 1; pn <= maxPages; pn += 1) {
          const d = await call('/x/relation/followings', { vmid: mid, pn, ps: 50, order: 'desc' })
          const list = Array.isArray(d?.list) ? d.list : []
          all.push(...list)
          if (list.length < 50) break
        }
        return all
      },
      getAllFollowedDynamics: async ({ offset = '' } = {}) => (await call('/x/polymer/web-dynamic/v1/feed/all', { type: 'all', offset }))?.items || [],
      getPersonalDynamics: async ({ uid, offset = '' } = {}) => (await call('/x/polymer/web-dynamic/v1/feed/space', { host_mid: uid, offset }))?.items || [],
      getDynamicDetail: async ({ dynamicId } = {}) => (await call('/x/polymer/web-dynamic/v1/detail', { id: dynamicId }))?.item || null,
      getVideoInfo: async ({ bvid } = {}) => call('/x/web-interface/view', { bvid }),
    }
    return async (action, params) => {
      const fn = actions[action]
      if (!fn) throw new FishError(ERROR_CODES.PLATFORM_UNSUPPORTED, 'B 站 App 通道不支持这个操作。')
      return fn(params || {})
    }
  }

  const comments = {
    create: async ({ bvid, text }) => postReply({ oid: await aidOf(bvid), message: text }),
    reply: async ({ bvid, text, rootRpid, parentRpid }) => postReply({ oid: await aidOf(bvid), message: text, root: rootRpid, parent: parentRpid }),
    notifications: (feed, query) => call(`/x/msgfeed/${feed}?${query || ''}`),
  }

  function account(uid) {
    const id = normalizeUid(uid)
    const ids = accounts()
    if (ids.length === 0) throw new FishError(ERROR_CODES.NOT_FOUND, NOT_BOUND)
    if (!ids.includes(id)) throw new FishError(ERROR_CODES.NOT_FOUND, '没有找到这个 B 站账号，绑定的 B 站 App 是另一个号。')
    return { internal: internalFor(id), comments }
  }

  async function forget(uid) {
    normalizeUid(uid)
    throw new FishError(ERROR_CODES.INVALID_INPUT, 'B 站 App 绑定不用删，想换号就在面板点「重新绑定 B 站 App」扫另一个号。')
  }

  return { accounts, account, forget }
}
