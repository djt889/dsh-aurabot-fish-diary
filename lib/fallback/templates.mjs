/**
 * 降级话术默认模板与动作/站点中文名（归属：fallback，W13）。
 * 用户决定（2026-12-19）：平台写操作做不到时，大肥鱼在 QQ 原会话发一句可爱的话说明
 * 这次没做成，附原链接和本来想写的内容，并通知主人。话术可配置（config.fallbackTemplates），
 * 多条随机选一条；这里是出厂默认值，W13 负责渲染与清洗。
 *
 * 占位符：{site} 平台名、{action} 动作名、{link} 原链接、{content} 想写的内容（无文字的
 * 动作使用 ACTION_WISHES 里的可爱短语）、{reason} 短中文原因。
 * 兼容别名：{platform} 同 {site}，{url} 同 {link}（模板与渲染同时支持）。
 *
 * W13 返工（lead 2026-12-19 18:45）：默认话术扩为**每类 ≥3 条**（unsupported / blocked /
 * failed / unknown 各 4 条，共 16 条），每条都含 {site}{action}{link}{content}，部分带 {reason}。
 * DEFAULT_TEMPLATES 仍是唯一出厂来源、扁平数组（全部 16 条）；DEFAULT_TEMPLATES_BY_KIND 给出
 * 分类池，供 pickTemplate(kind) 在未配置自定义模板时按类别挑选。
 */

const UNSUPPORTED = Object.freeze([
  '诶呀，{site}这边暂时没有{action}的入口呢，大肥鱼游了半天也没找到门～\n原链接：{link}\n我本来想写：{content}\n主人别急，等平台开门了再让我试试好不好呀？',
  '呜噜，{site}不太支持{action}这个动作啦（{reason}）。\n链接在这里：{link}\n人家本来想写的是：{content}\n主人帮我看一眼就好，我不硬闯哦～',
  '咕噜咕噜……大肥鱼想在{site}给{action}，可是那边说还做不到呀。\n{link}\n想写的话我都攒好了：{content}\n主人有空亲手帮我补上嘛～',
  '{site}的{action}这边暂时行不通呢（{reason}）。\n原链接：{link}\n我心里想说的是：{content}\n乖乖告诉主人，不犯规也不重试～',
])

const BLOCKED = Object.freeze([
  '呜，{site}那边把我拦住啦，这次{action}没做成……（{reason}）\n原链接：{link}\n我本来想写的是：{content}\n主人帮我点一下嘛～',
  '诶嘿，大肥鱼在{site}想{action}，被验证或风控拦在门外啦（{reason}）。\n链接：{link}\n想说的是：{content}\n我不硬闯，乖乖等主人来帮忙～',
  '咕噜……{site}的{action}今天闹脾气，可能是{reason}。\n原视频在这里：{link}\n我攒着想说的话：{content}\n主人先看看，再帮帮我好不好呀？',
  '{site}暂时不让我{action}呢（{reason}）。\n链接给你：{link}\n本来想写：{content}\n大肥鱼先把话放这儿，等主人来～',
])

const FAILED = Object.freeze([
  '噗噜，{site}这次没让大肥鱼{action}呀（{reason}）。\n原链接：{link}\n我本来想写的是：{content}\n主人帮我看看是不是哪里不合口味嘛～',
  '诶呜，{site}的{action}被平台摇头了（{reason}）。\n链接在这里：{link}\n我想说的是：{content}\n不重试、不闹脾气，交给主人来帮忙～',
  '呜呀，{site}说这次{action}不行呢（{reason}）。\n{link}\n我攒着想写：{content}\n主人有空帮我补上好不好呀？',
  '呼噜噜，{site}的{action}被婉拒啦（{reason}）。\n原链接：{link}\n本来想写：{content}\n大肥鱼乖乖收好话，等主人来看看～',
])

const UNKNOWN = Object.freeze([
  '咕噜噜……大肥鱼在{site}试了{action}，可是没收到回执，不确定到底发出去没有呢。\n原链接：{link}\n我本来想写的是：{content}\n主人帮我到站内看一眼好不好呀？别重复点哦～',
  '呜哇，{site}的{action}这次超时啦（{reason}），结果不明呢。\n链接：{link}\n本来想写：{content}\n主人先看看站内有没有成功，别重复点哦～',
  '咦？大肥鱼在{site}{action}以后，平台一直没回消息（{reason}）。\n原链接：{link}\n我想说的是：{content}\n主人帮我看一眼发出去没有嘛，千万别重复点哦～',
  '{site}的{action}这次没回执，大肥鱼不敢乱动啦（{reason}）。\n{link}\n我本来想写：{content}\n主人先帮我确认一下，别重复点哦～',
])

/** 按降级类别分组的默认话术（每类 4 条，均含四个必带占位符）。 */
export const DEFAULT_TEMPLATES_BY_KIND = Object.freeze({
  unsupported: UNSUPPORTED,
  blocked: BLOCKED,
  failed: FAILED,
  unknown: UNKNOWN,
})

/** 出厂默认话术：四类合并的扁平数组（16 条；每类 ≥3，覆盖有 {reason} 与无 {reason}）。唯一来源；responder/defaults.mjs 转出。 */
export const DEFAULT_TEMPLATES = Object.freeze([
  ...UNSUPPORTED,
  ...BLOCKED,
  ...FAILED,
  ...UNKNOWN,
])

/** 站点显示名（未知站点原样显示）。 */
export const SITE_LABELS = Object.freeze({ bili: 'B站', douyin: '抖音' })

/** 写动作中文名（用于话术 {action} 与主人通知）。 */
export const ACTION_LABELS = Object.freeze({
  like: '点赞',
  favorite: '收藏',
  follow: '关注',
  unfollow: '取消关注',
  comment: '评论',
  replyComment: '回复评论',
  coin: '投币',
  danmaku: '发弹幕',
  dmReply: '回复私信',
  dmSendVideo: '私信发视频',
  share: '分享',
})

/** 没有文字内容的动作在 {content} 里显示的「本来想做的事」。 */
export const ACTION_WISHES = Object.freeze({
  like: '给这个视频点个赞',
  favorite: '把这个视频收藏起来',
  follow: '关注这位 UP 主',
  unfollow: '取消关注',
  coin: '给这个视频投币支持一下',
  danmaku: '给这个视频发一条弹幕',
  dmReply: '回复这条私信',
  dmSendVideo: '把这个视频分享给对方',
})

/** 降级类别 → 缺省短中文原因（模板里的 {reason}；执行器/网关给了更具体的文案时优先用它）。 */
export const KIND_LABELS = Object.freeze({
  unsupported: '平台暂时没有这个入口',
  blocked: '被平台的验证或风控拦住了',
  failed: '平台这次没让发出去',
  unknown: '没收到平台回执，不确定有没有发出去',
})
