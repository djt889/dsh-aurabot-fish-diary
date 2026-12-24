/**
 * 归属：adapters/douyin-write（W12）。
 * 这些键目前只存在于本文件与 createDouyinWrite 的 deps/config 读取逻辑里：
 * lib/config/index.mjs 是共享文件（W12 不改），lib/app.mjs 也还没把 config 传给 createDouyinWrite。
 * 若 lead 把本 schema 合入 config 聚合，并把 config 传入 createDouyinWrite({ config, ... })，下列键即生效。
 * 全部默认安全：实验写能力默认关；评论长度只做本地发送前校验。
 */
export const configModule = 'douyinWrite'
export function schema(Schema) {
  const off = (label) => Schema.boolean().default(false).title(label)
  return {
    douyinWriteExperimentalFollow: off('抖音关注实验实现（未实号验证，默认关；开启仍需网关写开关 + 主人审批）'),
    douyinWriteExperimentalUnfollow: off('抖音取关实验实现（未实号验证，默认关；开启仍需网关写开关 + 主人审批）'),
    douyinWriteExperimentalReply: off('抖音楼中楼回复实验实现（未实号验证，默认关；开启仍需网关写开关 + 主人审批）'),
    douyinMaxCommentLength: Schema.number().default(1000).title('抖音评论发送前的本地最大字数（1-1000）'),
    // 只读不写：盯页面自己的私信长连接，比反复读角标少跳页
    dmListen: Schema.boolean().default(true).title('挂着听抖音私信'),
  }
}
