/**
 * 归属：responder（W9）。降级话术默认模板沿用 fallback（W13）的出厂模板，单一来源，
 * 避免「申请前探测到平台不支持」与「执行后失败降级」两处话术不一致。
 * 配置键 fallbackEnabled / fallbackTemplates 归 fallback（W13）；本模块只读。
 */
export {
  DEFAULT_TEMPLATES as DEFAULT_FALLBACK_TEMPLATES,
  DEFAULT_TEMPLATES_BY_KIND as DEFAULT_FALLBACK_TEMPLATES_BY_KIND,
  SITE_LABELS,
  ACTION_LABELS,
  ACTION_WISHES,
  KIND_LABELS,
} from '../fallback/templates.mjs'
