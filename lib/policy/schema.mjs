/** 归属：policy（W3）。群内最低宿主等级与每人/每群每日限额；0 = 关闭该类群内能力。 */
export const configModule = 'policy'
export function schema(Schema) {
  return {
    groupQueryRank: Schema.number().default(1).title('授权群内查看视频/查进度/看公开见闻的最低等级（0=关闭，1-5）'),
    groupSearchRank: Schema.number().default(1).title('授权群内搜索视频的最低等级（0=关闭，1-5）'),
    groupRequestRank: Schema.number().default(1).title('授权群内提交互动申请的最低等级（0=关闭，1-5）'),
    searchDaily: Schema.number().default(3).title('每人每日搜索次数'),
    searchGroupDaily: Schema.number().default(10).title('每群每日搜索次数'),
    viewDaily: Schema.number().default(5).title('每人每日看视频次数'),
    viewGroupDaily: Schema.number().default(20).title('每群每日看视频次数'),
  }
}
