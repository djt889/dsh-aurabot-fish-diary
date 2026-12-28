/**
 * 配置 schema 聚合点（架构师独占）。index.mjs 只调用 buildConfig(Schema)；
 * 各模块在自己的 schema.mjs 里导出 configModule + schema(Schema)，不修改本文件。
 * 新键冲突会在模块加载时直接抛错（一个键只能有一个归属模块）。
 */
import { configModule as coreModule, schema as coreSchema } from './core.mjs'
import { configModule as accountsModule, schema as accountsSchema } from '../accounts/schema.mjs'
import { configModule as policyModule, schema as policySchema } from '../policy/schema.mjs'
import { configModule as gatewayModule, schema as gatewaySchema } from '../gateway/schema.mjs'
import { configModule as responderModule, schema as responderSchema } from '../responder/schema.mjs'
import { configModule as sharecenterModule, schema as sharecenterSchema } from '../sharecenter/schema.mjs'
import { configModule as scheduleModule, schema as scheduleSchema } from '../schedule/schema.mjs'
import { configModule as browseModule, schema as browseSchema } from '../browse/schema.mjs'
import { configModule as understandModule, schema as understandSchema } from '../understand/schema.mjs'
import { configModule as framesModule, schema as framesSchema } from '../frames/schema.mjs'
import { configModule as interestsModule, schema as interestsSchema } from '../interests/schema.mjs'
import { configModule as notifyModule, schema as notifySchema } from '../notify/schema.mjs'
import { configModule as fallbackModule, schema as fallbackSchema } from '../fallback/schema.mjs'
import { configModule as biliWriteModule, schema as biliWriteSchema } from '../adapters/bili-write/schema.mjs'
import { configModule as douyinWriteModule, schema as douyinWriteSchema } from '../adapters/douyin-write/schema.mjs'
import { configModule as migrateModule, schema as migrateSchema } from './migrate.mjs'
import { configModule as v11Module, schema as v11Schema } from './v11.mjs'
import { LABELS, CHOICES, MULTI } from './labels.mjs'
import { DERIVED_KEYS } from './derive.mjs'

export const CONFIG_FRAGMENTS = Object.freeze([
  [coreModule, coreSchema],
  [accountsModule, accountsSchema],
  [policyModule, policySchema],
  [gatewayModule, gatewaySchema],
  [responderModule, responderSchema],
  [sharecenterModule, sharecenterSchema],
  [scheduleModule, scheduleSchema],
  [browseModule, browseSchema],
  [understandModule, understandSchema],
  [framesModule, framesSchema],
  [interestsModule, interestsSchema],
  [notifyModule, notifySchema],
  [fallbackModule, fallbackSchema],
  [biliWriteModule, biliWriteSchema],
  [douyinWriteModule, douyinWriteSchema],
  [migrateModule, migrateSchema],
  [v11Module, v11Schema],
])

/**
 * 构建宿主 Schema 对象。传入的 Schema 必须是 aurapbot 导出的 Schema（index.mjs 负责）；
 * 离线测试可传最小假 Schema 以读取默认值。
 *
 * 设置页分组由 SECTIONS 决定：Schema.intersect + 每节 Schema.object().description(节名)，
 * 同时导出 configSections（tab: true）让宿主设置页把每节画成顶部一排页签，点哪页只显示哪页（宿主本地补丁）。
 * 标题和说明统一用 labels.mjs 的大白话覆盖；CHOICES 里的项改成下拉，存的值不变。
 * 存储仍是同一层平铺键，旧配置无需迁移。LEGACY_HIDDEN 里的旧键设置页隐藏，值保留。
 */
export function buildConfig(Schema) {
  const fields = collectFields(Schema)
  const placed = new Set()
  const sections = []
  for (const { title, fields: keys } of SECTIONS) {
    const obj = {}
    for (const key of keys) {
      if (!Object.hasOwn(fields, key)) throw new Error(`分节引用了不存在的配置键：${key}`)
      if (placed.has(key)) throw new Error(`配置键被放进了两个分节：${key}`)
      placed.add(key)
      let def = present(Schema, key, fields[key])
      if ((LEGACY_HIDDEN.has(key) || DERIVED_KEYS.has(key)) && typeof def.hidden === 'function') def = def.hidden()
      obj[key] = def
    }
    sections.push(Schema.object(obj).description(title))
  }
  const missing = Object.keys(fields).filter((k) => !placed.has(k))
  if (missing.length) throw new Error(`配置键没有放进任何分节：${missing.join(', ')}`)
  return Schema.intersect(sections)
}

/** 换成大白话标题/说明；CHOICES 中的键换成同默认值的下拉。 */
function present(Schema, key, def) {
  const choice = CHOICES[key]
  const multi = MULTI[key]
  let out = def
  if (choice && typeof Schema.union === 'function' && typeof Schema.const === 'function') {
    out = Schema.union(choice.map(([value, label]) => Schema.const(value).description(label)))
    const dv = def?.meta?.default
    if (dv !== undefined) out = out.default(dv)
  } else if (multi && typeof Schema.union === 'function' && typeof Schema.const === 'function') {
    // 宿主把 array(union(const)).role('checkbox') 画成勾选框
    out = Schema.array(Schema.union(multi.map(([value, label]) => Schema.const(value).description(label)))).role('checkbox')
    const dv = def?.meta?.default
    if (dv !== undefined) out = out.default(dv)
  }
  const label = LABELS[key]
  if (label) {
    out = out.title(label[0])
    if (label[1]) out = out.description(label[1])
  }
  return out
}

/**
 * 设置页分节（顺序即页签顺序）。tab=true 的节在宿主设置页顶部显示成页签，默认停在第一页；
 * hint 显示在该页最上面。宿主按 configSections 读取（title/fields 必填，其余字段原样透传给前端）。
 */
export const SECTIONS = Object.freeze([
  { title: '常用', tab: true, hint: '最要紧的几个开关：能不能动你的号、要不要自己刷视频、刷到好的要不要转给你、要不要回私信。登录账号在左边侧栏「鱼游记」→「账号管理」。', fields: ['write', 'autoBrowse', 'autoAct', 'autoActLevel', 'autoShare', 'shareDaily', 'dmAutoReply'] },
  { title: '自己刷视频', tab: true, hint: '大肥鱼自己刷视频的节奏：多久刷一次、每轮刷多少、爱看什么、几点别打扰你。要先在「常用」打开「自己去刷视频」才生效。', fields: ['browseEveryHours', 'subscriptions', 'browseBy', 'perRun', 'browseMinutes', 'interests', 'understandDepth', 'quietStart', 'quietEnd'] },
  { title: 'B 站', tab: true, hint: '大肥鱼在 B 站能替你做哪些事，每样单独开关，关掉的它就不做。', fields: ['biliOwner', 'biliLike', 'biliFavorite', 'biliComment', 'biliFollow', 'coin', 'coins', 'danmaku', 'biliShareQQ'] },
  { title: '抖音', tab: true, hint: '抖音总开关，和大肥鱼在抖音能做哪些事。登录在侧栏「鱼游记」→「账号管理」→「扫码登录抖音」。', fields: ['douyin', 'douyinOwner', 'douyinLike', 'douyinFavorite', 'douyinComment', 'douyinFollow', 'douyinShareQQ', 'douyinGroupChat', 'douyinGroupChimeIn', 'autoCollectSticker', 'autoCollectStickerDaily', 'dmAutoCollectSticker'] },
  { title: '群友', tab: true, hint: '哪些群能用大肥鱼、谁能用、每天能用几次。群友请它点赞评论，都要你点头。', fields: ['groups', 'groupQueryRank', 'groupLevel'] },
  { title: '高级', tab: true, hint: '一般不用动，默认就好：提醒方式、做不到时说的话、挑视频的门槛、QQ 绑定（留空会自动认）。', fields: ['notifyOwnerOnBlock', 'autoActReportQQ', 'fallbackEnabled', 'fallbackTemplates', 'dmBatchQuietSeconds', 'douyinGroupDailyMax', 'vision', 'minViews', 'maxAgeDays', 'explorePercent', 'personaInterests', 'windowMorning', 'windowEvening', 'accountUid', 'platform', 'instance', 'self', 'owner'] },
  { title: '自动换算（已隐藏）', fields: ['requireOwnerConfirm', 'autoActDaily', 'autoActComments', 'autoActFollows', 'autoActGapMinutes', 'coinEnabled', 'danmakuEnabled', 'browserEnabled', 'douyinWriteExperimentalFollow', 'douyinWriteExperimentalUnfollow', 'douyinWriteExperimentalReply', 'douyinMaxCommentLength', 'groupSearchRank', 'groupRequestRank', 'searchDaily', 'searchGroupDaily', 'viewDaily', 'viewGroupDaily', 'requests', 'approvalTtlSeconds', 'windowGraceMinutes', 'visionFrames', 'shotLibrary', 'notifyCooldownHours', 'douyinUid', 'profileRoot', 'dmAutoSendVideo', 'dmListen'] },
  { title: '旧版设置（已隐藏）', fields: ['like', 'favorite', 'comment', 'replyComment', 'follow', 'unfollow', 'bili', 'reply', 'topics', 'auto', 'share', 'shareGroup', 'shareChannel', 'shareChannels', 'daily', 'surfDir', 'autoActReport'] },
])

/** 宿主读取的分组声明（index.mjs 导出为 configSections）。 */
export const CONFIG_SECTIONS = SECTIONS.map((s) => ({ ...s, fields: [...s.fields] }))

/** 旧键：运行代码已改读新键或不再使用，设置页隐藏（值保留，不迁移）。daily 只在 v0.1 entry 里用。点赞这几个共用键 2026-12-24 起分成 B 站 / 抖音各一套，只给旧配置兜底。 */
export const LEGACY_HIDDEN = new Set(['like', 'favorite', 'comment', 'replyComment', 'follow', 'unfollow', 'bili', 'reply', 'topics', 'auto', 'share', 'shareGroup', 'shareChannel', 'shareChannels', 'daily', 'surfDir', 'autoActReport'])
function collectFields(Schema) {
  const fields = {}
  for (const [owner, fragment] of CONFIG_FRAGMENTS) {
    for (const [key, def] of Object.entries(fragment(Schema))) {
      if (Object.hasOwn(fields, key)) throw new Error(`配置键重复：${key}（${owner}）`)
      fields[key] = def
    }
  }
  return fields
}

/** 配置键 → 归属模块（文档与自检共用）。 */
export function configOwners(Schema) {
  const owners = {}
  for (const [module, fragment] of CONFIG_FRAGMENTS) {
    for (const key of Object.keys(fragment(Schema))) {
      if (Object.hasOwn(owners, key)) throw new Error(`配置键重复：${key}`)
      owners[key] = module
    }
  }
  return owners
}
