/**
 * B 站写适配（归属：adapters/bili-write，W11；C06/C08/C10/C12/C14/C16/C17）。
 * 只实现网关执行器与能力探测，不自己做审批/重试/开关判断。每个动作单独可开关、单独可探测。
 * 平台回执号必须来自真实返回（rpid / 关系读回确认 / dmid_str 等），不凭「请求成功」假设。
 *
 * 通道：
 * - 公开 SDK（deps.bili）：follow / unfollow / comment / replyComment。
 * - W1 的 deps.biliRequest（自动带 cookie/csrf/WBI）：like / favorite / coin / danmaku。
 *   coin 需 config.coinEnabled===true（默认关：实测触发 -401 人机验证）；
 *   danmaku 需 config.danmakuEnabled===true（默认关：未实号验证）。
 * 没有对应通道/开关的动作：probe 返回 {supported:false, reason, kind:'unsupported', code:'PLATFORM_UNSUPPORTED'}，
 * 且 executors() 不包含它（网关会记为 blocked/PLATFORM_UNSUPPORTED，交给降级话术，不重试）。
 *
 * @ 通知（C14）：见 ./bili-write/at.mjs，createBiliAt 也在本模块 re-export；
 * 只读、只生成待主人确认的草稿，不发送任何内容。
 */
import { createExecutors, probeReason, HARD_MAX } from './bili-write/executors.mjs'
import { createBiliAt, normalizeNotificationPage, buildBiliDraft } from './bili-write/at.mjs'
import { ALL_ACTIONS, SDK_ACTIONS, WEB_ACTIONS, videoRefOf } from './bili-write/common.mjs'

export { HARD_MAX, createBiliAt, normalizeNotificationPage, buildBiliDraft }
export { ALL_ACTIONS, SDK_ACTIONS, WEB_ACTIONS }

const ACTION_LIST = Object.freeze(['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku'])

/**
 * @param {{ ctx?: any, bili?: any, clock?: any, config?: any, biliRequest?: Function, uid?: string }} [deps]
 * @returns {{ actions: string[], executors: () => Record<string, { execute: (intent: any) => Promise<any>, probe?: (target: any) => Promise<any> }>, probe: (action: string, target: any) => Promise<{ supported: boolean, reason?: string }>, atFeed: Function, atDrafts: Function }}
 */
export function createBiliWrite(deps = {}) {
  const config = deps.config || {}
  const { map } = createExecutors(deps)
  const at = createBiliAt({ bili: deps.bili, biliRequest: deps.biliRequest, clock: deps.clock, uid: deps.uid, signal: deps.ctx?.signal, notifications: deps.notifications })

  /** 纯本地判断，不访问网络。 */
  async function probe(action, target) {
    const reason = probeReason(action, { bili: deps.bili, biliRequest: deps.biliRequest, config })
    if (reason) {
      return { supported: false, reason, kind: 'unsupported', code: 'PLATFORM_UNSUPPORTED' }
    }
    if (!map[action]) {
      return { supported: false, reason: '这个动作现在还不能执行。', kind: 'unsupported', code: 'PLATFORM_UNSUPPORTED' }
    }
    // 目标侧的最低限度检查（不发请求）：明显无效的目标提前拦下
    const t = target && typeof target === 'object' ? target : {}
    if (action === 'follow' || action === 'unfollow') {
      const raw = String(t.uid ?? t.mid ?? t.userId ?? t.targetUid ?? t.id ?? '').trim()
      const okUid = /^[1-9]\d{0,19}$/.test(raw) || /space\.bilibili\.com\/\d+/.test(String(t.url || ''))
      if (!okUid) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '缺少有效的 UP 主 UID。' }
      return { supported: true }
    }
    const ref = videoRefOf(t)
    if (!ref.bvid && !ref.aid) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '缺少有效的视频 BV 号。' }
    if (action === 'comment' || action === 'replyComment' || action === 'danmaku') {
      if (!ref.bvid) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: '缺少有效的视频 BV 号。' }
    }
    return { supported: true }
  }

  return {
    /** 全部已知动作（含当前不支持的），与 W12 抖音写适配的 actions 约定一致。 */
    actions: [...ACTION_LIST],
    /** 只返回当前真正可执行的执行器。 */
    executors: () => ({ ...map }),
    probe,
    /** C14：读取 @/回复通知并生成审批草稿（只读，不发送）。 */
    atFeed: at.atFeed,
    atDrafts: async (input = {}) => {
      const out = await at.atFeed(input)
      return out
    },
  }
}
