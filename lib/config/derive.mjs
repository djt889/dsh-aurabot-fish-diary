/**
 * 设置精简（2026-12-22 主人：设置太多太繁琐）：一些键不再让人填，改由别的键或档位推出来。
 * 设置页把这些键藏起来（DERIVED_KEYS），运行时读它们时现场换算；存档里的旧值保留不动、也不再生效。
 */

/** 档位 → 各上限。normal 与旧默认值一致，升级后行为不变。 */
export const LEVELS = Object.freeze({
  autoActLevel: {
    low: { autoActDaily: 6, autoActComments: 1, autoActFollows: 1, autoActCoins: 1, autoActGapMinutes: 10 },
    normal: { autoActDaily: 12, autoActComments: 3, autoActFollows: 2, autoActCoins: 2, autoActGapMinutes: 3 },
    high: { autoActDaily: 20, autoActComments: 5, autoActFollows: 3, autoActCoins: 3, autoActGapMinutes: 2 },
  },
  groupLevel: {
    low: { searchDaily: 2, searchGroupDaily: 5, viewDaily: 3, viewGroupDaily: 10, requests: 3 },
    normal: { searchDaily: 3, searchGroupDaily: 10, viewDaily: 5, viewGroupDaily: 20, requests: 5 },
    high: { searchDaily: 6, searchGroupDaily: 20, viewDaily: 10, viewGroupDaily: 40, requests: 10 },
  },
})

/** 两层开关合成一个：读右边的键时直接用左边主开关的值。 */
const FOLLOW = Object.freeze({
  coinEnabled: 'coin',
  danmakuEnabled: 'danmaku',
  browserEnabled: 'douyin',
  douyinWriteExperimentalFollow: 'follow',
  douyinWriteExperimentalUnfollow: 'unfollow',
  douyinWriteExperimentalReply: 'replyComment',
  groupSearchRank: 'groupQueryRank',
  groupRequestRank: 'groupQueryRank',
})

/** 只隐藏、不换算：用存档值或默认值就够了。 */
const HIDE_ONLY = ['windowGraceMinutes', 'shotLibrary', 'notifyCooldownHours', 'approvalTtlSeconds', 'douyinMaxCommentLength', 'requireOwnerConfirm', 'douyinUid', 'profileRoot']

const LEVEL_OF = {}
for (const [levelKey, table] of Object.entries(LEVELS)) for (const k of Object.keys(table.normal)) LEVEL_OF[k] = levelKey

/** 设置页要藏起来的键（值由本文件推出）。 */
const COMPUTED = new Set([...Object.keys(FOLLOW), ...Object.keys(LEVEL_OF), 'visionFrames'])
export const DERIVED_KEYS = Object.freeze(new Set([...COMPUTED, ...HIDE_ONLY]))

/** 换算；主键没设置时（旧调用、离线测试）退回原值。 */
function derive(target, prop, raw) {
  if (Object.hasOwn(FOLLOW, prop)) return target[FOLLOW[prop]] === undefined ? raw : target[FOLLOW[prop]]
  if (Object.hasOwn(LEVEL_OF, prop)) {
    const level = target[LEVEL_OF[prop]]
    if (level === undefined) return raw
    const table = LEVELS[LEVEL_OF[prop]]
    return (table[level] || table.normal)[prop]
  }
  if (prop === 'visionFrames') return target.understandDepth === undefined ? raw : target.understandDepth === 'deep' ? 3 : 2
  return raw
}

/**
 * 活视图：读被精简掉的键时现场换算，其它键原样转发（宿主给的配置也是活的，改设置立即生效）。
 * @param {Record<string, any>} config
 */
export function derivedConfig(config) {
  const base = config && typeof config === 'object' ? config : {}
  return new Proxy(base, {
    get(target, prop, receiver) {
      const raw = Reflect.get(target, prop, receiver)
      return typeof prop === 'string' && COMPUTED.has(prop) ? derive(target, prop, raw) : raw
    },
  })
}
