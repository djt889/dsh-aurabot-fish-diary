/** 归属：schedule（W8）。默认关；两窗默认 11:15 / 16:45 北京时间，免打扰 23:00–08:00。 */
export const configModule = 'schedule'
export function schema(Schema) {
  return {
    autoBrowse: Schema.boolean().default(false).title('启用每日两窗自动浏览（B 站 + 抖音）'),
    windowMorning: Schema.string().default('11:15').title('上午浏览窗口开始（HH:MM，北京时间）'),
    windowEvening: Schema.string().default('16:45').title('下午浏览窗口开始（HH:MM，北京时间）'),
    windowGraceMinutes: Schema.number().default(45).title('错过开始后仍可补跑的分钟数'),
    quietStart: Schema.string().default('23:00').title('免打扰开始（HH:MM）'),
    quietEnd: Schema.string().default('08:00').title('免打扰结束（HH:MM）'),
  }
}
