/** 归属：browse（W8）。浏览采集策略。 */
export const configModule = 'browse'
export function schema(Schema) {
  return {
    browseBy: Schema.string().default('count').title('每轮按条数还是按时间刷'),
    perRun: Schema.number().default(3).title('每轮自主浏览最多看几个视频（1-20）'),
    browseMinutes: Schema.number().default(15).title('每轮刷多少分钟（5-120）'),
    subscriptions: Schema.array(Schema.string()).default(['B站', '抖音']).title('自主浏览平台（仅支持 B站、抖音）'),
    minViews: Schema.number().default(5000).title('B 站候选最低播放量'),
    maxAgeDays: Schema.number().default(60).title('候选最大发布天数'),
  }
}
