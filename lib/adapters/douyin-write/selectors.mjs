/**
 * 抖音写适配的 DOM 锚点与路由（归属：adapters/douyin-write，W12）。
 * 来源：项目内部抖音网页端调研笔记（§5/§7.2，2026-12-19，未随仓库发布）
 * 与网上冲浪 1.4.0 的 sites.ts（账号态检测）。选择器是 2026-12 的快照，抖音改版即失效：
 * 失效时适配器一律「找不到入口 → 不点 → 降级」，绝不猜相近元素。
 */

export const SITE = '抖音'
export const HOME = 'https://www.douyin.com/'

/** 视频页规范链接。 */
export function videoUrl(awemeId) {
  return `${HOME}video/${awemeId}`
}

/** 用户主页规范链接。 */
export function userUrl(secUid) {
  return `${HOME}user/${secUid}`
}

/** 网页通知面板用的接口（2026-12-25 实号：960 组里有赞、回复我的评论、@我、关注；601 组是空的）。 */
export const NOTICE_GROUP_MENTION = 960
export function mentionNoticeUrl(limit) {
  const q = [
    `notice_group=${NOTICE_GROUP_MENTION}`,
    `count=${limit}`,
    'min_time=0',
    'max_time=0',
    'device_platform=webapp',
    'aid=6383',
    'channel=channel_pc_web',
  ].join('&')
  return `${HOME}aweme/v1/web/notice/?${q}`
}

/**
 * 选择器表：name -> [primary, fallback...]（按顺序取第一个可见元素）。
 * 说明：
 * - like / collect 只在「当前视频作用域」里找；找不到作用域就不点。
 * - follow 不写裸 `span:has-text("关注")`（会点到顶栏「关注」feed），只用 data-e2e 锚点。
 * - commentEditor 来自旧 AuraBot 模块的评论输入框与草稿编辑区结构。
 */
export const SELECTORS = Object.freeze({
  like: ['[data-e2e="video-player-digg"]'],
  collect: ['[data-e2e="video-player-collect"]', '[aria-label*="收藏"]'],
  followBtn: ['[data-e2e="user-info-follow-btn"]'],
  commentIcon: ['[data-e2e="feed-comment-icon"]', '[data-e2e="comment-icon"]'],
  commentEditor: [
    '.comment-input-inner-container [contenteditable="true"]',
    '[data-e2e="comment-input"] [contenteditable="true"]',
    '.comment-input-inner-container [data-e2e="comment-input"]',
    '[data-e2e="comment-input"][contenteditable="true"]',
  ],
  commentContainer: ['.comment-input-inner-container'],
  commentList: ['[data-e2e="comment-list"]'],
  commentItem: ['[data-e2e="comment-item"]'],
  commentReply: ['[data-e2e="comment-reply"]'],
  profile: ['[data-e2e="user-info"] a[href*="/user/"]', '[data-e2e="user-avatar"]'],
  captcha: [
    '#captcha_container',
    '.captcha_verify_container',
    '[id^=captcha]',
    'iframe[src*="verifycenter"]',
    'iframe[src*="captcha"]',
  ],
})

/** 写响应里与回执判定相关的接口路径片段（页面脚本按包含匹配）。 */
export const ENDPOINTS = Object.freeze({
  like: ['/commit/item/digg/'],
  favorite: ['/aweme/v1/web/aweme/collect/'],
  comment: ['/aweme/v1/web/comment/publish'],
  follow: ['/commit/follow/user/', '/relation/follow/'],
})

/** 取关/关注可能的二次确认弹层按钮文案（只在弹层可见时点击一次）。 */
export const FOLLOW_CONFIRM_TEXTS = Object.freeze(['取消关注', '确认取消', '确定', '确认'])
