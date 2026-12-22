/** 归属：interests（W8）。兴趣种子与探索比例。 */
export const configModule = 'interests'
export function schema(Schema) {
  return {
    interests: Schema.array(Schema.string()).default([]).title('公开兴趣种子（不填私人信息）'),
    personaInterests: Schema.dict(Schema.array(Schema.string())).default({}).title('按人格设置的公开兴趣'),
    explorePercent: Schema.number().default(20).title('探索新话题的候选占比（0-100）'),
  }
}
