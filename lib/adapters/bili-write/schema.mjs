/**
 * 归属：adapters/bili-write（W11）。只新增两个「实验能力」开关，默认关：
 * - coinEnabled：B 站投币（实测会触发 -401 人机验证，默认关；关闭时 probe 返回不支持并走降级话术）。
 * - danmakuEnabled：B 站弹幕（尚未实号验证，默认关）。
 * 其余写开关（like/favorite/follow/unfollow/comment/replyComment 与总闸 write）归 gateway(W4)/core 所有。
 */
export const configModule = 'biliWrite'
export function schema(Schema) {
  const off = (label) => Schema.boolean().default(false).title(label)
  return {
    coinEnabled: off('允许实验性的 B 站投币（默认关：可能触发人机验证）'),
    danmakuEnabled: off('允许 B 站弹幕（默认关：尚未实号验证）'),
  }
}
