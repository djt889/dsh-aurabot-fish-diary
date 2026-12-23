/** 归属：sharecenter（W10）。分享默认关；草稿必须主人确认才投递。 */
export const configModule = 'sharecenter'
export function schema(Schema) {
  return {
    autoShare: Schema.boolean().default(false).title('允许把自主浏览产生的分享草稿送主人确认（不等于自动群发）'),
    requireOwnerConfirm: Schema.boolean().default(true).title('每次分享都必须主人确认'),
    shareDaily: Schema.number().default(3).title('每天最多分享几次（去重后计）'),
    // 旧键：现在按视频来自哪个平台分开发（B 站视频发 B 站私信，抖音视频发抖音私信），只保留值不再读
    shareChannels: Schema.array(Schema.string()).default(['QQ', 'B站私信', '抖音私信']).title('（旧）没指定分享目标时发到哪'),
    biliShareQQ: Schema.boolean().default(true).title('B 站视频分享时同时发到 QQ'),
    douyinShareQQ: Schema.boolean().default(true).title('抖音视频分享时同时发到 QQ'),
  }
}
