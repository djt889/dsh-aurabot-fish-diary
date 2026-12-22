/** 归属：fallback（W13）。平台写操作做不到时的降级说明与主人通知；默认开（只是说明与通知，不触达平台写）。 */
import { DEFAULT_TEMPLATES } from './templates.mjs'

export const configModule = 'fallback'
export function schema(Schema) {
  return {
    fallbackEnabled: Schema.boolean().default(true)
      .title('写操作做不到时由大肥鱼在原 QQ 会话降级说明并通知主人（不重试、不绕过）'),
    fallbackTemplates: Schema.array(Schema.string()).default([...DEFAULT_TEMPLATES])
      .title('降级话术模板（多条随机选一条，可改；占位符 {site} {action} {link} {content} {reason}）'),
  }
}
