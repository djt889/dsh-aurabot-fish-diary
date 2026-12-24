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

/** 两层开关合成一个：读左边的键时用右边主开关的值（给了几个就用第一个设置过的）。 */
const FOLLOW = Object.freeze({
  coinEnabled: 'coin',
  danmakuEnabled: 'danmaku',
  browserEnabled: 'douyin',
  douyinWriteExperimentalFollow: ['douyinFollow', 'follow'],
  douyinWriteExperimentalUnfollow: ['douyinFollow', 'unfollow'],
  douyinWriteExperimentalReply: ['douyinComment', 'replyComment'],
  // 2026-12-24 主人：不要额外开关。私信里看主人发来的视频跟着「回私信」走
  dmAutoSendVideo: 'dmAutoReply',
  groupSearchRank: 'groupQueryRank',
  groupRequestRank: 'groupQueryRank',
})

/** 只隐藏、不换算：用存档值或默认值就够了。 */
const HIDE_ONLY = ['dmListen', 'windowGraceMinutes', 'shotLibrary', 'notifyCooldownHours', 'approvalTtlSeconds', 'douyinMaxCommentLength', 'requireOwnerConfirm', 'douyinUid', 'profileRoot']

const LEVEL_OF = {}
for (const [levelKey, table] of Object.entries(LEVELS)) for (const k of Object.keys(table.normal)) LEVEL_OF[k] = levelKey

/** 设置页要藏起来的键（值由本文件推出）。 */
const COMPUTED = new Set([...Object.keys(FOLLOW), ...Object.keys(LEVEL_OF), 'visionFrames'])
export const DERIVED_KEYS = Object.freeze(new Set([...COMPUTED, ...HIDE_ONLY]))

/** 2026-12-24 主人：B 站、抖音的点赞 / 收藏 / 评论 / 关注分开设；回复评论跟评论走，取关跟关注走。 */
const SITE_SWITCH = Object.freeze({ like: 'Like', favorite: 'Favorite', comment: 'Comment', replyComment: 'Comment', follow: 'Follow', unfollow: 'Follow' })
export const SITE_SWITCH_KEYS = Object.freeze(['bili', 'douyin'].flatMap((s) => ['Like', 'Favorite', 'Comment', 'Follow'].map((a) => s + a)))

/** 某平台某动作看哪个开关：有分平台的键（布尔）就用它，没有时（旧配置、离线测试）用共用键 fallback。 */
export function switchKey(config, action, site, fallback = action) {
  const k = SITE_SWITCH[action] && (site === 'bili' || site === 'douyin') ? site + SITE_SWITCH[action] : ''
  return k && typeof config?.[k] === 'boolean' ? k : fallback
}

/** 换算；主键没设置时（旧调用、离线测试）退回原值。 */
function derive(target, prop, raw) {
  if (Object.hasOwn(FOLLOW, prop)) {
    for (const k of [].concat(FOLLOW[prop])) if (target[k] !== undefined) return target[k]
    return raw
  }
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
