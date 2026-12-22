/** 归属：sharecenter（W10）。分享默认关；草稿必须主人确认才投递。 */
export const configModule = 'sharecenter'
export function schema(Schema) {
  return {
    autoShare: Schema.boolean().default(false).title('允许把自主浏览产生的分享草稿送主人确认（不等于自动群发）'),
    requireOwnerConfirm: Schema.boolean().default(true).title('每次分享都必须主人确认'),
    shareDaily: Schema.number().default(3).title('每天最多分享几次（去重后计）'),
    // 三个都默认勾上：没填主人站内号的渠道会自动跳过，所以不会乱发
    shareChannels: Schema.array(Schema.string()).default(['QQ', 'B站私信', '抖音私信']).title('没指定分享目标时发到哪（QQ、B站私信、抖音私信）'),
  }
}
