/** 归属：notify（W13）。只含给主人的安全提醒；不打开任何业务写开关。 */
export const configModule = 'notify'
export function schema(Schema) {
  return {
    notifyOwnerOnBlock: Schema.boolean().default(true).title('登录/验证码/风控阻断时私聊提醒主人'),
    notifyCooldownHours: Schema.number().default(24).title('同一站点同一状态的提醒冷却小时数'),
  }
}
