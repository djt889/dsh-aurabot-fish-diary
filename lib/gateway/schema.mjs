/** 归属：gateway（W4）。总闸是 core.write。2026-12-23 主人：点赞投币这些默认开，只看开关不再逐条请示；取关、弹幕仍默认关。 */
export const configModule = 'gateway'
export function schema(Schema) {
  const off = (label) => Schema.boolean().default(false).title(label)
  const on = (label) => Schema.boolean().default(true).title(label)
  return {
    comment: on('允许发评论'),
    replyComment: on('允许回复评论'),
    follow: on('允许关注'),
    unfollow: off('允许经审批取消关注'),
    like: on('允许点赞'),
    favorite: on('允许收藏'),
    coin: on('允许投币'),
    coins: Schema.number().default(1).title('投币时每次投入的硬币数（1 或 2，仅 coin=true 时生效）'),
    danmaku: off('允许经审批发送 B 站弹幕'),
    // 2026-12-24 主人：B 站、抖音分开设。回复评论跟评论走，取关跟关注走；上面那几个共用键只给旧配置兜底
    biliLike: on('B 站点赞'),
    biliFavorite: on('B 站收藏'),
    biliComment: on('B 站评论'),
    biliFollow: on('B 站关注'),
    douyinLike: on('抖音点赞'),
    douyinFavorite: on('抖音收藏'),
    douyinComment: on('抖音评论'),
    douyinFollow: on('抖音关注'),
    approvalTtlSeconds: Schema.number().default(600).title('审批单有效秒数'),
  }
}
