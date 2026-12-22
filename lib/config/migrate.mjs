/** 归属：migrate（旧数据迁移只读定位）。 */
export const configModule = 'migrate'
export function schema(Schema) {
  return {
    surfDir: Schema.string().default('').title('旧版网上冲浪数据目录（留空自动查找）'),
  }
}
