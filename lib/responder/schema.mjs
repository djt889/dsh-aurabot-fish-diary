/**
 * 归属：responder（W9）。平台私信自动回复与自动送视频；默认关。
 * 降级开关 fallbackEnabled / fallbackTemplates 归 fallback（W13）；本模块只读不占键。
 */
export const configModule = 'responder'
export function schema(Schema) {
  return {
    douyinGroupChat: Schema.boolean().default(true).title('抖音群聊陪聊'),
    douyinGroupChimeIn: Schema.number().min(0).max(0.3).default(0).title('抖音群插话概率'),
    douyinGroupDailyMax: Schema.number().min(0).max(1000).default(30).title('抖音群每天最多回几句'),
    dmAutoReply: Schema.boolean().default(false).title('允许对已授权陌生人/群友的平台私信自动文字回复'),
    dmAutoSendVideo: Schema.boolean().default(false).title('平台私信里看主人发来的视频并聊感想'),
    dmAutoCollectSticker: Schema.boolean().default(false).title('抖音私信里主人发来的表情自动收藏'),
    // 入站（lib/inbound）读这个键；放在私信回复这里是因为它只影响私信怎么回
    dmBatchQuietSeconds: Schema.number().default(6).title('私信连发合并：最后一条后安静多少秒再回（0-30，0=逐条回）'),
  }
}
