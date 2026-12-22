/** 归属：gateway（W4）。写操作分项开关全部默认关；总闸是 core.write。 */
export const configModule = 'gateway'
export function schema(Schema) {
  const off = (label) => Schema.boolean().default(false).title(label)
  return {
    comment: off('允许经审批发布 B 站视频评论/回复'),
    replyComment: off('允许经审批回复评论'),
    follow: off('允许经审批关注'),
    unfollow: off('允许经审批取消关注'),
    like: off('允许经审批点赞'),
    favorite: off('允许经审批收藏'),
    coin: off('允许经审批投币'),
    coins: Schema.number().default(0).title('投币时每次投入的硬币数（1 或 2，仅 coin=true 时生效）'),
    danmaku: off('允许经审批发送 B 站弹幕'),
    approvalTtlSeconds: Schema.number().default(600).title('审批单有效秒数'),
  }
}
