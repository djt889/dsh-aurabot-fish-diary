/** 归属：accounts（W1）。账号选择与浏览器资料根目录；凭据永远不在这里。 */
export const configModule = 'accounts'
export function schema(Schema) {
  return {
    accountUid: Schema.string().default('').title('选用的 B 站 UID（留空=自动选择唯一账号）'),
    douyinUid: Schema.string().default('').title('选用的抖音账号标识（留空=自动选择）'),
    browserEnabled: Schema.boolean().default(false).title('允许本机浏览器资料读取抖音（小白鼠功能）'),
    profileRoot: Schema.string().default('').title('浏览器资料根目录（留空=宿主 dataDir 下）'),
  }
}
