/**
 * 分享/告知时像朋友随口说话的小工具（2026-12-28 主人：分享活人感不够，别是报告腔）。
 * pickOne 按种子稳定挑一句（同一视频重试时说的一样，不同视频轮着换），不用 Math.random 方便测试。
 */
import { hashText } from './ids.mjs'

/** 模型没写话时的保底：不复述标题，不写「原因：」。 */
export const CASUAL_SHARE_LINES = Object.freeze([
  '这个你看看',
  '刷到个有意思的',
  '哈哈哈你看这个',
  '这个有点东西',
  '给你看个好玩的',
  '看到这个想到你了',
  '这个绝了，你看看',
])

/** 自主动手后告诉主人时的开头。 */
export const REPORT_OPENERS = Object.freeze(['刚刷到这个，', '看到个视频，', '这个挺好，', '刷视频的时候', '这条我挺喜欢，'])

export function pickOne(list, seed) {
  const n = parseInt(hashText(String(seed ?? '')).slice(0, 8), 16)
  return list[(Number.isFinite(n) ? n : 0) % list.length]
}

/** 模型用 || 分两条短消息说；最多两条，每条 1~60 字。 */
export function splitNote(text) {
  return String(text ?? '').split('||').map((x) => x.trim().slice(0, 60)).filter(Boolean).slice(0, 2)
}

/**
 * 转了评论还跟一句话时的兜底（2026-12-28 主人：转发评论后那句话成了「评论的观后感」，刻意）。
 * 去掉空白、标点、[表情码] 再比：和评论原文有连续 4 个字一样就算复述，这句话就别发了。
 * 「哈哈哈哈」「呜呜呜呜」这种同一个字重复不算（本来就允许只回个语气）。
 */
export function echoesComment(text, commentText) {
  const norm = (x) => String(x ?? '').replace(/\[[^\]]{1,8}\]/g, '').replace(/[\s\p{P}\p{S}]+/gu, '').toLowerCase()
  const a = norm(text)
  const b = norm(commentText)
  if (a.length < 4 || b.length < 4) return false
  for (let i = 0; i + 4 <= a.length; i++) {
    const w = a.slice(i, i + 4)
    if (/^(.)\1{3}$/u.test(w)) continue
    if (b.includes(w)) return true
  }
  return false
}
