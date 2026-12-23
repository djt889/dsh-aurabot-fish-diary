/**
 * v0.1 既有配置键。这些键在 W13 切换前仍由 lib/entry.mjs 读取；新模块如需
 * 同一语义，读归一化后的 config（由各模块 schema 片段声明的新键优先）。
 * 归属：core（架构师维护，工作包不得改默认值）。
 */
export const configModule = 'core'

export function schema(Schema) {
  const text = (label) => Schema.string().default('').title(label)
  const flag = (label) => Schema.boolean().default(false).title(label)
  return {
    platform: Schema.string().default('qq').title('QQ 适配器平台名（按实际平台填写）')
      .description('一般不用改。只有在非 QQ 平台上使用时才改。'),
    instance: text('QQ 机器人实例 ID')
      .description('留空＝自动用本机唯一的 QQ 机器人。有多个机器人时才需要填。'),
    self: text('QQ 登录号')
      .description('留空＝自动用上面那个机器人的登录号。'),
    owner: text('QQ 主人号（另验宿主 5 级权限）')
      .description('留空＝自动用控制台里设置的主人。填了就只认这个号。'),
    groups: Schema.array(Schema.string()).default([]).title('允许提交的群号'),
    bili: text('使用的 B 站 UID（留空时自动选择唯一账号）'),
    biliOwner: text('同一主人的 B 站 UID（可留空）'),
    douyinOwner: text('同一主人的抖音号（数字 uid 和主页 secUid，可留空）'),
    douyin: flag('允许读取抖音（本机浏览器资料）'),
    write: Schema.boolean().default(true).title('互动写操作总闸（2026-12-23 起默认开，各动作看自己的开关）'),
    daily: Schema.number().default(3).title('每日发布上限（0 至 20，含结果不明）'),
    requests: Schema.number().default(5).title('每人每群每日申请上限（0 至 30）'),
    reply: flag('接管已绑定 B 站账号的普通文字私信并原路回复'),
    topics: Schema.array(Schema.string()).default([]).title('公开浏览兴趣（不填私人信息）'),
    auto: flag('每天北京时间 11、17 点各尝试一次公开浏览（v0.1 旧调度）'),
    share: flag('自动浏览后允许投递到下面指定的 QQ 群（v0.1 旧分享）'),
    shareGroup: text('唯一分享目标：须为上面已授权的群号（与分享频道相同的裸群号，不加 group: 前缀）'),
    shareChannel: text('目标群的真实 channelId，须与分享目标为同一裸群号（群内问大肥鱼当前群频道即可查看，不加 group: 前缀）'),
  }
}
