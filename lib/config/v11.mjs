/**
 * v1.1 新增配置键（2026-12-21 主人反馈）：刷视频时自主互动、按间隔自动刷。
 * 归属：autoact（自主互动）与 schedule（间隔模式）共用这一片段，避免多处改 schema。
 * 全部是新键，旧配置读不到时用默认值，无需迁移。
 */
export const configModule = 'v11'
export function schema(Schema) {
  return {
    autoAct: Schema.boolean().default(true).title('刷视频时自己决定点赞/收藏/评论/关注/投币'),
    autoActDaily: Schema.number().default(12).title('每天自主互动总上限（0-30）'),
    autoActComments: Schema.number().default(3).title('每天自主评论上限（0-10）'),
    autoActFollows: Schema.number().default(2).title('每天自主关注上限（0-5）'),
    autoActGapMinutes: Schema.number().default(3).title('两次自主互动最少间隔分钟（1-120）'),
    // 2026-12-28 主人「点赞评论那些不要 qq 给我发」：旧键 autoActReport 线上存档里已写成 true，光改默认值不生效，
    // 换新键 autoActReportQQ（默认关），旧键只留着不读。
    autoActReport: Schema.boolean().default(false).title('（旧）自主互动后私聊告诉主人'),
    autoActReportQQ: Schema.boolean().default(false).title('自主评论后私聊告诉主人'),
    browseEveryHours: Schema.number().default(4).title('自动浏览间隔小时（0=只用上午/下午两个时间点）'),
    // 2026-12-22 设置精简：一档换算多项上限（见 config/derive.mjs）
    autoActLevel: Schema.string().default('normal').title('自主互动活跃度'),
    groupLevel: Schema.string().default('normal').title('群友每天能用多少'),
    // 2026-12-24 主人：刷视频看评论区，看到喜欢的表情包就收藏（只抖音；B 站网页没有收藏表情）
    autoCollectSticker: Schema.boolean().default(false).title('刷抖音时收藏评论区里喜欢的表情包'),
    autoCollectStickerDaily: Schema.number().default(3).title('每天最多收藏几个表情包（0-10）'),
  }
}
