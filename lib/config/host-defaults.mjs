/**
 * QQ 绑定自动补全：platform / instance / self / owner 留空时，从宿主已有信息推断。
 *   - 主人：宿主全局 owners 里 role=5（缺省视为 5）、平台匹配、且 botId 为空或等于该机器人 的第一条；
 *   - 机器人：ctx.bots.list() 里同平台、非沙盒的机器人；只在恰好一个时采用（多个时不猜）。
 * 用户在设置里显式填写的值永远优先；推断不写回设置文件，只在内存里生效。
 * 宿主读不到时（离线测试、旧宿主）原样返回，行为与改动前一致。
 */

const SANDBOX = new Set(['sandbox', 'aurabot-sandbox'])

function text(v) {
  return v === undefined || v === null ? '' : String(v).trim()
}

/** 只看宿主能给的机器人列表；任何异常都当作没有。 */
function listBots(ctx) {
  try {
    const list = ctx?.bots?.list?.()
    return Array.isArray(list) ? list : []
  } catch {
    return []
  }
}

function listOwners(ctx) {
  try {
    const owners = ctx?.root?.config?.owners
    return Array.isArray(owners) ? owners : []
  } catch {
    return []
  }
}

/**
 * @param {Record<string, any>} config 模块设置（不会被修改）
 * @param {any} ctx 宿主上下文
 * @returns {{ values: Record<string, string>, source: Record<string, 'config' | 'host'> }}
 */
export function inferQqBinding(config, ctx) {
  const c = config && typeof config === 'object' ? config : {}
  const platform = text(c.platform) || 'qq'
  const values = { platform, instance: text(c.instance), self: text(c.self), owner: text(c.owner) }
  const source = { platform: 'config', instance: values.instance ? 'config' : 'host', self: values.self ? 'config' : 'host', owner: values.owner ? 'config' : 'host' }

  const bots = listBots(ctx).filter((b) => b && text(b.platform) === platform && !SANDBOX.has(text(b.platform)) && text(b.id))
  let bot = null
  if (values.instance) bot = bots.find((b) => text(b.id) === values.instance) || null
  else if (bots.length === 1) bot = bots[0]

  if (!values.instance && bot) values.instance = text(bot.id)
  if (!values.self && bot && text(bot.selfId)) values.self = text(bot.selfId)

  if (!values.owner) {
    const botId = values.instance
    const hit = listOwners(ctx).find((o) => o && (o.role ?? 5) === 5
      && text(o.platform) === platform
      && text(o.userId)
      && (!text(o.botId) || !botId || text(o.botId) === botId))
    if (hit) values.owner = text(hit.userId)
  }
  for (const k of ['instance', 'self', 'owner']) if (!values[k]) source[k] = 'missing'
  return { values, source }
}

const QQ_KEYS = new Set(['platform', 'instance', 'self', 'owner'])

/**
 * 活视图：读 platform/instance/self/owner 时若为空就现场从宿主推断（机器人可能晚于模块上线）；
 * 其它键与写入原样转发到原配置对象（宿主给的也是活 Proxy，改设置后立即可见）。
 * @param {Record<string, any>} config
 * @param {any} ctx
 */
export function hostAwareConfig(config, ctx) {
  const base = config && typeof config === 'object' ? config : {}
  if (!ctx || (typeof ctx.bots?.list !== 'function' && !ctx.root)) return base
  const fill = (prop, raw) => {
    if (!QQ_KEYS.has(prop) || text(raw)) return raw
    const v = inferQqBinding(base, ctx).values[prop]
    return v || raw
  }
  return new Proxy(base, {
    get(target, prop, receiver) {
      const raw = Reflect.get(target, prop, receiver)
      return typeof prop === 'string' ? fill(prop, raw) : raw
    },
    has(target, prop) {
      return Reflect.has(target, prop) || (typeof prop === 'string' && QQ_KEYS.has(prop) && !!fill(prop, undefined))
    },
    getOwnPropertyDescriptor(target, prop) {
      const desc = Reflect.getOwnPropertyDescriptor(target, prop)
      if (!desc || typeof prop !== 'string' || !QQ_KEYS.has(prop) || !('value' in desc)) return desc
      return { ...desc, value: fill(prop, desc.value), configurable: true }
    },
  })
}

/**
 * 把推断值叠到配置上（只补空值），返回新对象。
 * @param {Record<string, any>} config
 * @param {any} ctx
 */
export function withHostDefaults(config, ctx) {
  const base = config && typeof config === 'object' ? config : {}
  const { values } = inferQqBinding(base, ctx)
  const out = { ...base }
  for (const k of ['platform', 'instance', 'self', 'owner']) if (!text(out[k]) && values[k]) out[k] = values[k]
  return out
}
