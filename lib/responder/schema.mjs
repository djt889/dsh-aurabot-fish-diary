/**
 * 归属：responder（W9）。平台私信自动回复与自动送视频；默认关。
 * 降级开关 fallbackEnabled / fallbackTemplates 归 fallback（W13）；本模块只读不占键。
 */
export const configModule = 'responder'
export function schema(Schema) {
  return {
    dmAutoReply: Schema.boolean().default(false).title('允许对已授权陌生人/群友的平台私信自动文字回复'),
    dmAutoSendVideo: Schema.boolean().default(false).title('允许在平台私信里自动发送视频卡片/链接'),
    dmAutoCollectSticker: Schema.boolean().default(false).title('抖音私信里主人发来的表情自动收藏'),
  }
}
