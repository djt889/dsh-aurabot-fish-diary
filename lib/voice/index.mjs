/**
 * 多主人 / 多群 / 多账号的语气与人格（归属：voice，W13；E11）。
 * 从宿主 persona 服务取该场景的人格；群里用群友可读的口吻，私聊才说主人私有摘要；
 * 不模仿机器人口吻，不在 A 群引用 B 群内容，不泄露另一个主人的称呼或偏好。
 *
 * 设计：宿主人格服务按可用方法顺序探测（forScope/resolve/get/describe/persona），只在
 * 调用时读取，不缓存跨群状态；宿主没有 persona 服务时按场景给出本地默认，绝不把
 * 一个会话的变量或文本带进另一个会话。模板替换单次完成，变量值先清洗/转义，
 * 群场景屏蔽私有变量名，防止模板不小心把主人摘要带进群。
 */
import { stableKey } from '../core/ids.mjs'

const CONTROL = /[\u0000-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]+/g
const MAX_TEXT = 2000

function clean(value, max = 200) {
  return String(value ?? '')
    .replace(CONTROL, ' ')
    .replace(/[<>]/g, (m) => (m === '<' ? '＜' : '＞'))
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max)
}

function kindOf(scope) {
  const kind = String(scope?.kind ?? '').toLowerCase()
  if (kind === 'group') return 'group'
  if (kind === 'private') return 'private'
  if (kind === 'dm') return 'dm'
  return 'unknown'
}

function scopeKey(scope) {
  return [
    String(scope?.platform ?? 'unknown'),
    String(scope?.kind ?? 'unknown'),
    String(scope?.botId ?? ''),
    String(scope?.chatId ?? ''),
  ].join('|')
}

/** 群/平台私信是公共或半公共场景：这些变量名不允许被替换出内容。 */
const PRIVATE_VARS = new Set([
  'summary', 'shared', 'ownerSummary', 'privateSummary', 'memory', 'memories',
  'private', 'reviewer', 'approval', 'diary', 'privateDiary', 'secret',
])

export function createVoice(deps = {}) {
  const ctx = deps.ctx
  const config = () => (deps.config && typeof deps.config === 'object' ? deps.config : {})

  function personaService() {
    try {
      if (ctx?.persona && typeof ctx.persona === 'object') return ctx.persona
      if (typeof ctx?.get === 'function') {
        const p = ctx.get('persona')
        if (p) return p
      }
      if (ctx?.services && typeof ctx.services.get === 'function') {
        const p = ctx.services.get('persona')
        if (p) return p
      }
    } catch { /* 宿主没有 persona 服务就走本地默认 */ }
    return null
  }

  function normalize(raw, scope) {
    if (!raw) return null
    if (typeof raw === 'string') return { id: stableKey('persona', raw).slice(0, 16), name: clean(raw, 40), prompt: clean(raw, 400) }
    if (typeof raw === 'object') {
      const name = clean(raw.name ?? raw.displayName ?? raw.nickname ?? raw.title ?? '', 40)
      const id = clean(raw.id ?? raw.key ?? raw.personaId ?? '', 60)
      const prompt = clean(raw.systemPrompt ?? raw.prompt ?? raw.description ?? raw.text ?? raw.content ?? '', 400)
      if (!id && !name && !prompt) return null
      return { ...(id ? { id } : {}), ...(name ? { name } : {}), ...(prompt ? { prompt } : {}), scope: scopeKey(scope) }
    }
    return null
  }

  return {
    /**
     * 取该场景的人格。优先宿主 persona 服务；没有则回退到本地按场景区分的默认人格。
     * @param {{platform:string,kind:string,chatId?:string,botId?:string}} scope
     * @returns {Promise<{id?:string,name?:string,prompt?:string,scope?:string,source:'host'|'local'}|null>}
     */
    async personaFor(scope) {
      const s = scope && typeof scope === 'object' ? scope : {}
      const svc = personaService()
      if (svc) {
        const methods = ['forScope', 'resolve', 'get', 'describe', 'persona']
        for (const m of methods) {
          if (typeof svc[m] !== 'function') continue
          try {
            const raw = await svc[m]({
              platform: s.platform, kind: s.kind, chatId: s.chatId, botId: s.botId, scope: { ...s },
            })
            const p = normalize(raw, s)
            if (p) return { ...p, scope: scopeKey(s), source: 'host' }
          } catch { /* 试下一个方法；不因人格服务异常阻断聊天 */ }
        }
      }
      const kind = kindOf(s)
      const baseName = clean(config().voiceName ?? config().personaName ?? '大肥鱼', 40) || '大肥鱼'
      const id = `${kind}:${stableKey('voice', s.platform ?? '', s.botId ?? '', s.chatId ?? '').slice(0, 12)}`
      const prompt = kind === 'private'
        ? '对主人温柔、亲近一点，可以自然撒个娇，但不黏人；只说主人自己的事。'
        : kind === 'group'
          ? '在群里像群友一样轻松自然地说话，别用客服腔；只聊公开内容，不提主人的私事、摘要或别的群。'
          : '客气但有边界，只给公开的固定说明，不透露主人的任何事。'
      return { id, name: baseName, prompt, scope: scopeKey(s), source: 'local' }
    },

    /**
     * 模板变量替换：`{name}` 单次替换；变量值先清洗（去控制符、双向符、尖括号转义），
     * 不会因变量值里含 `{other}` 而二次展开。群/dm 场景屏蔽私有变量名。
     * @param {string} template
     * @param {Record<string,string>} [vars]
     * @param {{platform?:string,kind?:string,chatId?:string,botId?:string}} [scope]
     */
    async compose(template, vars = {}, scope = {}) {
      const text = String(template ?? '')
      const kind = kindOf(scope)
      const publicScene = kind === 'group' || kind === 'dm'
      const map = vars && typeof vars === 'object' ? vars : {}
      const out = text.replace(/\{([a-zA-Z_][a-zA-Z0-9_]*)\}/g, (match, name) => {
        if (publicScene && PRIVATE_VARS.has(name)) return ''
        if (!Object.hasOwn(map, name)) return match
        return clean(map[name], 500)
      })
      return out.replace(CONTROL, ' ').slice(0, MAX_TEXT)
    },

    /**
     * 给模型/编排层的场景语气提示（不读别的群内容，不携带记忆）。
     * @param {{platform?:string,kind?:string,chatId?:string,botId?:string}} scope
     */
    async styleGuide(scope = {}) {
      const p = await this.personaFor(scope)
      const kind = kindOf(scope)
      const lines = []
      lines.push(`场景：${kind === 'group' ? 'QQ 群聊（公开场合）' : kind === 'private' ? 'QQ 主人私聊（私有场合）' : kind === 'dm' ? '平台私信（对方可能是陌生人）' : '未知场景'}`)
      if (p?.name) lines.push(`人格：${p.name}`)
      if (p?.prompt) lines.push(`语气：${p.prompt}`)
      if (kind === 'group' || kind === 'dm') {
        lines.push('边界：只谈公开内容；不提主人的私事、共享摘要、审批单或别的群发生的事。用短句、自然口吻，别像客服或机器人。')
      } else if (kind === 'private') {
        lines.push('边界：可以说主人的私有摘要和审批，但不要把私聊内容发到群里。')
      }
      lines.push('不要编造没有发生过的平台操作；没做成就老实说明。')
      return lines.join('\n')
    },
  }
}
