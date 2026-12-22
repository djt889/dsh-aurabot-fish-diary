/** 归属：understand（W7）。理解深度与是否抽帧看画面（默认关，省视觉成本）。 */
export const configModule = 'understand'
export function schema(Schema) {
  return {
    vision: Schema.boolean().default(false).title('允许为视频理解抽取画面帧（视觉模型）'),
    understandDepth: Schema.string().default('normal').title('默认理解档位：fast / normal / deep'),
  }
}
