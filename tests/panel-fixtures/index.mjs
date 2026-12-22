/**
 * W14 面板测试夹具：纯假数据（假 UID、假标题、example.test 链接），
 * 不含任何真实 cookie / token / 私信原文。
 * 十页各有一份 mock：state.json 按页拆分后与 client/mock.js 的 __FISH_MOCK__ 完全一致。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))

export const PAGE_IDS = Object.freeze([
  'overview', 'accounts', 'interests', 'dm', 'understand', 'shares', 'social', 'journal', 'permissions', 'diagnostics',
])

export const PAGE_TITLES = Object.freeze({
  overview: '总览',
  accounts: '账号管理',
  interests: '兴趣作息',
  dm: '私信与跨平台聊天',
  understand: '视频理解与模型设置',
  shares: '分享与推送',
  social: '关注收藏',
  journal: '冲浪日记与记忆',
  permissions: '权限管理',
  diagnostics: '操作记录与故障诊断',
})

const base = JSON.parse(readFileSync(join(HERE, 'state.json'), 'utf8'))

/** 组合完整的 mock state；可覆盖任意顶层字段（如 viewer）。 */
export function loadFixtureState(overrides = {}) {
  return { ...structuredClone(base), ...overrides }
}

export function loadFixturePage(pageId) {
  return structuredClone(base[pageId])
}

export function listFixturePages() {
  return PAGE_IDS.slice()
}

export function fixtureText() {
  return JSON.stringify(base)
}
