/**
 * 抖音写适配（归属：adapters/douyin-write，W12；C07/C09/C11/C13/C15/C18）。
 *
 * 只实现网关执行器（execute(intent)）与能力探测（probe(action,target)），不自己做审批/开关/重试。
 * 策略（lead 2026-12-19 拍板，依据 fish-research/douyin.md §5/§7）：
 * - 首版默认启用：like（点赞）、favorite（收藏，单条）、comment（评论）。
 *   回执判据：接口 status_code===0，且 like/favorite 还要看到按钮状态真的翻转；comment 必须有 cid。
 * - 实验、默认关：follow / unfollow / replyComment。DOM 锚点与判定已写成可开启实现（deps.experimental），
 *   未开启时 probe 返回 supported:false，executors() 不注册 → 网关记 not_configured/PLATFORM_UNSUPPORTED → 降级。
 * - 投币、弹幕：抖音没有 → probe 恒 supported:false，永不进 executors()。
 * - 评论里带 @ 的文字（假 @）首版一律不发 → missing-entry → 降级。
 * - 失败分类见 classify.mjs；网关据 code 触发降级（lib/fallback）。点过之后出任何岔子都是 uncertain，不重试。
 * - 本模块不发 QQ、不写库、不读 cookie、不绕过验证码；降级话术由 lib/fallback（W13）负责。
 */
import {
  buildSnapshotScript, buildClickScript, buildArmScript, buildAwaitScript, buildClickAwaitScript,
  buildReadEditorScript, buildClearEditorScript, buildInsertScript, buildMarkSendScript,
  buildMarkReplyScript, buildNoticesScript,
} from './douyin-write/scripts.mjs'
import {
  SELECTORS, SITE, HOME, videoUrl, userUrl, mentionNoticeUrl, ENDPOINTS, FOLLOW_CONFIRM_TEXTS,
} from './douyin-write/selectors.mjs'
import {
  fail, failUnsupported, classifyGuard, classifyThrown, classifyResponse, parseResponseJson,
  FAILURE_KINDS, KIND_TO_CODE,
} from './douyin-write/classify.mjs'
import {
  normalizeNoticeList, buildDraft, validateReplyText, MAX_COMMENT_LENGTH,
} from './douyin-write/notices.mjs'
import { douyinDmText, douyinDmKind } from './douyin-write/dm-content.mjs'

export { FAILURE_KINDS, KIND_TO_CODE, SELECTORS, ENDPOINTS }
export { douyinDmText }
export { videoUrl, userUrl, mentionNoticeUrl }

/** 写网关支持的动作（顺序与骨架一致，骨架契约不可删）。 */
export const ALL_ACTIONS = Object.freeze(['like', 'favorite', 'follow', 'unfollow', 'comment', 'replyComment', 'coin', 'danmaku'])
/** 抖音网页端没有的动作（C18）：永不进 executors()。 */
export const UNSUPPORTED_ACTIONS = Object.freeze(['coin', 'danmaku'])
/** 首版默认启用的动作。 */
export const DEFAULT_ACTIONS = Object.freeze(['like', 'favorite', 'comment'])
/** 实验动作（需 deps.experimental / config 显式打开，默认关）。 */
export const EXPERIMENTAL_ACTIONS = Object.freeze(['follow', 'unfollow', 'replyComment'])

const FORBIDDEN_CTRL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/
const VIDEO_ID_RE = /^\d{6,25}$/
const SEC_UID_RE = /^[A-Za-z0-9_.=-]{8,200}$/
const COMMENT_ID_RE = /^[0-9A-Za-z_-]{1,40}$/
/** 正文里的「@昵称」：前面是开头或空白，昵称到空白为止（邮箱 a@b.com 不算） */
const MENTION_RE = /(^|[\s\u3000])@([^\s@]{1,30})/g
const SELF_URL = `${HOME}user/self`

/** 私信页面脚本（只读 DOM / React 消息对象；点击和输入走真实鼠标键盘）。 */
const DM_EDITOR = '.editor-kit-container[contenteditable="true"]'
const DM_SCRIPTS = Object.freeze({
  mark: `(() => { const n = [...document.querySelectorAll('button')].find((b) => (b.innerText || '').trim() === '私信' && b.getBoundingClientRect().width > 10); if (!n) return false; n.setAttribute('data-fish-dm', 'open'); return true })()`,
  head: `(() => { const e = document.querySelector('${DM_EDITOR}'); const h = document.querySelector('[class*="ChatHeaderuser"],[class*="ChatHeaderinfo"]'); return { ready: !!e, head: h ? (h.innerText || '').trim().split('\\n')[0] : '', title: document.title } })()`,
  read: `((document.querySelector('${DM_EDITOR}') || {}).innerText || '')`,
  clear: `(() => { const e = document.querySelector('${DM_EDITOR}'); if (!e) return false; e.focus(); document.execCommand('selectAll'); document.execCommand('delete'); return true })()`,
  // 顶栏「消息」入口上的未读数：没找到入口返回 -1，调用方退回定时轮询
  unread: `(() => { const e = document.querySelector('[data-e2e="im-entry"]'); if (!e) return -1; const m = (e.innerText || '').match(/\\d+/); return m ? Number(m[0]) : 0 })()`,
  messages: (groupId = '') => `(() => {
    const groupId = ${JSON.stringify(groupId)}
    const out = [], seen = new Set()
    for (const n of document.querySelectorAll('div')) {
      const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$')); if (!k) continue
      let m = null
      for (let f = n[k], j = 0; f && j < 3 && !m; f = f.return, j++) { const v = f.memoizedProps && f.memoizedProps.message; if (v && typeof v === 'object' && 'isMyMessage' in v) m = v }
      if (!m) continue
      if (groupId && String(m.conversationId ?? m.conversation_id ?? '') !== groupId) continue
      // 自己刚发的本地回显 serverId 是 -1（服务器回了才换成真 id）：记成空 id，发送确认当「还在发」继续等；读私信只认有 id 的
      const raw = String(m.serverId ?? ''), id = raw === '-1' || raw === '0' ? '' : raw
      if (!id && m.isMyMessage !== true) continue
      if (id && seen.has(id)) continue
      seen.add(id)
      const at = (m.createdAt instanceof Date ? m.createdAt.getTime() : Number(m.createdAt)) || (id ? 0 : Date.now())
      const pc = m.parsedContent || {}
      const mentions = m.mentionedUsers ?? m.mentioned_users ?? pc.mentionedUsers ?? pc.mentioned_users ?? pc.at_users
      // 非文字消息：字段名按开源实现兼容读，DOM 类名兜底（未实号核对）
      const cls = [n, ...n.querySelectorAll('[class*="MessageItem"]')].slice(0, 6).map((e) => e.getAttribute('class') || '').join(' ')
      const dm = cls.match(/MessageItem(Emoji|Image|ShareAweme|Video|Audio|Location|Unsupport)/)
      const first = (o) => (o && Array.isArray(o.url_list) && o.url_list[0]) || (o && Array.isArray(o.origin_url_list) && o.origin_url_list[0]) || (o && Array.isArray(o.large_url_list) && o.large_url_list[0]) || ''
      const img = n.querySelector('img')
      const nameEl = n.querySelector('[class*="MessageItemEmojiname"]')
      const aid = String(pc.itemId ?? pc.aweme_id ?? pc.awemeId ?? pc.item_id ?? (pc.aweme && pc.aweme.aweme_id) ?? '')
      out.push({
        conversationId: String(m.conversationId ?? m.conversation_id ?? ''),
        ...(groupId ? {
          senderName: String(m.senderInfo?.nickname ?? m.senderUser?.nickname ?? m.senderName ?? '').slice(0, 80),
          mentionIds: Array.isArray(mentions) ? mentions.map(u => String(u?.uid ?? u?.userId ?? u?.user_id ?? u)) : [],
        } : {}),
        id, mine: m.isMyMessage === true, sender: String(m.sender ?? ''), text: String(pc.text || ''), at,
        type: Number(m.type) || 0, aweType: Number(pc.aweType ?? pc.awe_type) || 0, dom: dm ? dm[1].toLowerCase().replace('shareaweme', 'share') : '',
        awemeId: /^\\d{6,25}$/.test(aid) ? aid : '',
        title: String(pc.content_title ?? pc.aweme_title ?? pc.desc ?? pc.title ?? ''), author: String(pc.content_name ?? pc.author_name ?? ''),
        name: String(pc.display_name ?? pc.keyword ?? pc.sticker_name ?? pc.alt ?? (nameEl ? nameEl.innerText : '') ?? ''),
        url: String(first(pc.url) || first(pc.resource_url) || first(pc.image) || (img && img.src) || ''),
        stickerId: String(pc.sticker_id ?? pc.stickerId ?? pc.id ?? ''), stickerUri: String((pc.url && pc.url.uri) || pc.uri || ''),
      })
    }
    return out.sort((a, c) => a.at - c.at).slice(groupId ? -20 : -6)
  })()`,
  // 页内私信弹层（未实号核对）：在弹层会话列表里按 React props 的 sec_uid 找主人那一行，打标记并返回行上的昵称
  imRow: (secUid) => `(() => {
    const want = ${JSON.stringify(String(secUid))}
    const secOf = (n) => { const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$')); for (let f = k && n[k], j = 0; f && j < 8; f = f.return, j++) for (const v of Object.values(f.memoizedProps || {})) { if (!v || typeof v !== 'object') continue; const s = v.sec_uid || v.secUid || (v.user && (v.user.sec_uid || v.user.secUid)); if (s) return String(s) } return '' }
    for (const e of document.querySelectorAll('[data-fish-im]')) e.removeAttribute('data-fish-im')
    for (const n of document.querySelectorAll('div')) {
      const r = n.getBoundingClientRect()
      if (r.height < 40 || r.height > 120 || !r.width || secOf(n) !== want) continue
      n.setAttribute('data-fish-im', 'row')
      return (n.innerText || '').trim().split('\\n')[0].trim()
    }
    return ''
  })()`,
  hasEditor: `!!document.querySelector('${DM_EDITOR}')`,
})
/** 顶栏私信入口：点一下开弹层，再点一下关。 */
const IM_ENTRY = '[data-e2e="im-entry"]'
// 2026-12-28 实号核对：会话行 fiber 上一层是 props.conversation（conversationType 2 = 群，1 = 单聊，id 纯数字），
// 打开的会话在输入框上 9~11 层的 props.curConversation；自己的 uid 在 conversation.member.uid（BigInt），页面上没有 currentUserId/selfId。
// 只接受明确的群会话，不以昵称或人数后缀认群。
function groupDom(mode, want, editor) {
  function groupOf(node) {
    const key = Object.keys(node).find((k) => k.startsWith('__reactFiber$'))
    for (let f = node[key], i = 0; f && i < 14; f = f.return, i++) {
      const p = f.memoizedProps || {}
      for (const v of [p.conversation, p.curConversation, p.conversationInfo, p]) {
        if (!v) continue
        const id = v.conversationId ?? v.conversation_id ?? (v !== p ? v.id : null)
        if (id == null) continue
        const type = v.conversationType ?? v.conversation_type ?? (v !== p ? v.type : null)
        if (!['2', 'group'].includes(String(type).toLowerCase())) return ''
        if (typeof id === 'number' && !Number.isSafeInteger(id)) return ''
        if (!/^[1-9]\d{0,29}$/.test(String(id))) return ''
        const self = v.member?.uid ?? v.currentUserId ?? v.selfId ?? p.currentUserId ?? p.selfId ?? p.currentUser?.uid
        const selfId = (typeof self !== 'number' || Number.isSafeInteger(self)) && /^[1-9]\d{0,29}$/.test(String(self)) ? String(self) : ''
        const unread = Number(v.unreadCount ?? v.unread_count ?? p.unreadCount ?? p.unread_count)
        const title = String(v.name ?? v.title ?? v.coreInfo?.name ?? node.querySelector?.('[class*="ConversationItemtitle"],[class*="ConversationItemTitle"]')?.innerText ?? '').trim().slice(0, 100)
        return { id: String(id), selfId, unread, title }
      }
    }
    return ''
  }
  if (mode === 'active') {
    const inputs = document.querySelectorAll(editor)
    const active = inputs.length === 1 && groupOf(inputs[0])
    return active && active.id === want ? active.selfId : ''
  }
  for (const n of document.querySelectorAll('[data-fish-group]')) n.removeAttribute('data-fish-group')
  const rows = new Map()
  for (const n of document.querySelectorAll('[data-e2e="conversation-item"],[class*="ConversationItem"],[class*="conversation-item"]')) {
    const r = n.getBoundingClientRect()
    if (!r.width || r.height < 40 || r.height > 120) continue
    const info = groupOf(n)
    if (!info || (mode !== 'mark' && !(info.unread > 0))) continue
    if (mode === 'list') {
      rows.set(info.id, { id: info.id, title: info.title })
      if (rows.size === 3) break
    } else if (info.id === want && (!rows.has(want) || rows.get(want).contains(n))) rows.set(want, n)
  }
  if (mode === 'list') return [...rows.values()]
  if (!rows.has(want)) return false
  rows.get(want).setAttribute('data-fish-group', 'row')
  return true
}
const groupScript = (mode, id = '') => `(${groupDom})(${JSON.stringify(mode)},${JSON.stringify(id)},${JSON.stringify(DM_EDITOR)})`
/**
 * 私信表情面板（2026-12-25 实号）：输入框右边第二个图标打开，第一个标签是带名字的抖音表情。
 * 名字清单是当天面板上的全部 25 个，给模型挑；页面上找不到就判没发。
 */
export const DOUYIN_DM_STICKERS = Object.freeze(['续火花', '比心', '毁灭博士', '雷神', '史蒂夫', '吃饺子', '在干嘛', '笑死', '麻了', '躺平', '摇骰子', '猜拳', '开心', '嗨', '吹泡泡', '黑人问号', '早上好', '晚上好', '早点睡', '爱心', '便便', '戳一戳', '绝了', '已阅', '生日祝福'])
const STICKER_SEND = Object.freeze({
  button: 'svg.messageMsgInputiconAction',
  upload: 'input.semi-upload-hidden-input',
  mark: (name) => `(() => { document.querySelectorAll('[data-fish-emo]').forEach((e) => e.removeAttribute('data-fish-emo')); const d = [...document.querySelectorAll('.componentsemojiemojiPanel .emojiEmojiItememojiItemDesc')].find((n) => n.innerText.trim() === ${JSON.stringify(String(name))}); if (!d) return false; d.parentElement.setAttribute('data-fish-emo', '1'); return true })()`,
  // 「发送给 某某」确认框：收件人要和聊天头一致才给「发送」按钮打标
  confirm: (who) => `(() => { const m = [...document.querySelectorAll('.semi-modal')].find((d) => /发送给/.test(d.innerText || '')); if (!m) return ''; const want = ${JSON.stringify(String(who || ''))}; if (!want || !(m.innerText || '').includes('发送给 ' + want)) return 'other'; const b = m.querySelector('button.MsgInputSendFileModalbtnSure') || [...m.querySelectorAll('button')].find((x) => /^发送/.test((x.innerText || '').trim())); if (!b) return ''; b.setAttribute('data-fish-up', '1'); return 'ok' })()`,
  cancel: `(() => { const m = [...document.querySelectorAll('.semi-modal')].find((d) => /发送给/.test(d.innerText || '')); const b = m && [...m.querySelectorAll('button')].find((x) => (x.innerText || '').trim() === '取消'); if (b) b.click(); return !!b })()`,
})
/** 挂着听：只认抖音私信长连接上的大帧；2 字节左右的是心跳。 */
const IM_WS = Object.freeze({ match: 'frontier-im', minBytes: 200 })

/**
 * 视频页分享面板（2026-12-23 实号验证）：悬停分享图标弹出面板，面板里每行好友的 React props 带 sec_uid；
 * 按 secUid 精确认人（面板第一行常常是自己），点那一行的「分享」，成功后按钮变成「捎句话」。
 */
const SHARE_ICON = '[data-e2e="video-share-icon-container"]'
const SHARE_SCRIPTS = Object.freeze({
  icon: `(() => [...document.querySelectorAll('${SHARE_ICON}')].some((e) => e.getBoundingClientRect().width > 0))()`,
  mark: (secUid) => `(() => {
    const want = ${JSON.stringify(String(secUid))}
    const secOf = (n) => { const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$')); for (let f = k && n[k], j = 0; f && j < 8; f = f.return, j++) for (const v of Object.values(f.memoizedProps || {})) if (v && typeof v === 'object' && (v.sec_uid || v.secUid)) return String(v.sec_uid || v.secUid); return '' }
    for (const b of document.querySelectorAll('[data-fish-share]')) b.removeAttribute('data-fish-share')
    for (const b of document.querySelectorAll('div')) {
      if (b.children.length || !['分享', '捎句话'].includes((b.innerText || '').trim()) || !b.getBoundingClientRect().width) continue
      // 评论自己的「分享」按钮不算（转评论时它和面板同时在页面上）
      if (b.closest('[data-fish-cshare]')) continue
      let row = b, sec = ''
      for (let i = 0; i < 6 && row.parentElement && !sec; i++) { row = row.parentElement; sec = secOf(row) }
      const h = row.getBoundingClientRect().height
      if (sec === want && h > 30 && h < 100) { b.setAttribute('data-fish-share', '1'); return b.innerText.trim() }
    }
    return ''
  })()`,
  state: `((document.querySelector('[data-fish-share="1"]') || {}).innerText || '').trim()`,
})

/**
 * 评论分享（2026-12-24，面板未实号核对）：网页版每条评论底下有「分享」，点开后假定和视频分享面板一样按好友行认人。
 * mark：按 cid（评论里 tooltip_<cid>）或原文找到那条评论，给它的「分享」打标；没找到就把评论区往下翻一点。
 */
const COMMENT_SHARE_SCRIPTS = Object.freeze({
  mark: (cid, text) => `(() => {
    const cid = ${JSON.stringify(String(cid || ''))}, want = ${JSON.stringify(String(text || '').replace(/\s+/g, ''))}
    for (const b of document.querySelectorAll('[data-fish-cshare]')) b.removeAttribute('data-fish-cshare')
    const items = [...document.querySelectorAll('[data-e2e="comment-item"]')]
    const it = items.find((e) => (cid && e.querySelector('[id="tooltip_' + cid + '"]')) || (want && (e.innerText || '').replace(/\\s+/g, '').includes(want)))
    if (!it) { const last = items[items.length - 1]; if (last) last.scrollIntoView({ block: 'end' }); return '' }
    it.scrollIntoView({ block: 'center' })
    const leaf = [...it.querySelectorAll('div,span')].find((e) => !e.children.length && (e.innerText || '').trim() === '分享' && e.getBoundingClientRect().width)
    if (!leaf) return 'no-button'
    ;(leaf.parentElement || leaf).setAttribute('data-fish-cshare', '1')
    return 'ok'
  })()`,
})

const EXPERIMENTAL_REASON = Object.freeze({
  follow: '关注还没通过实号验证，首版不自动做',
  unfollow: '取关还没通过实号验证，首版不自动做',
  replyComment: '楼中楼回复还没通过实号验证，首版不自动做',
})

function isObj(v) {
  return !!v && typeof v === 'object' && !Array.isArray(v)
}

function cloneResult(result) {
  if (!isObj(result)) return result
  return JSON.parse(JSON.stringify(result))
}

/** 解析 deps.experimental / config，默认全关。 */
function readExperimental(deps, config) {
  const out = { follow: false, unfollow: false, replyComment: false }
  const src = deps.experimental !== undefined ? deps.experimental : (isObj(config.douyinWrite) ? config.douyinWrite.experimental : undefined)
  if (src === true) {
    out.follow = true
    out.unfollow = true
    out.replyComment = true
  } else if (isObj(src)) {
    out.follow = src.follow === true
    out.unfollow = src.unfollow === true
    out.replyComment = src.replyComment === true
  }
  if (deps.experimentalFollow === true || config.douyinWriteExperimentalFollow === true) out.follow = true
  if (deps.experimentalUnfollow === true || config.douyinWriteExperimentalUnfollow === true) out.unfollow = true
  if (deps.experimentalReply === true || config.douyinWriteExperimentalReply === true) out.replyComment = true
  return out
}

function normEditor(s) {
  return String(s ?? '').replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim()
}

function onTargetVideoUrl(url, awemeId) {
  if (typeof url !== 'string' || !awemeId) return false
  const id = String(awemeId)
  return new RegExp(`/(?:video|note)/${id}(?:$|[/?#])`).test(url) || new RegExp(`[?&]modal_id=${id}(?:&|$)`).test(url)
}

function onTargetUserUrl(url, secUid) {
  if (typeof url !== 'string' || !secUid) return false
  return url.includes(`/user/${secUid}`)
}

/** 站点匹配：缺省放行（网关已按 site 解析到本 writer）；写了就只接受抖音。 */
export function isDouyinSite(target) {
  const raw = target && (target.site ?? target.platform)
  if (raw === undefined || raw === null || raw === '') return true
  const s = String(raw).trim().toLowerCase()
  return s === 'douyin' || s === '抖音' || s === 'douyin.com' || s === 'www.douyin.com'
}

/** 抖音链接解析（只认 https + douyin.com 域名；短链 v.douyin.com 不解析，避免离线猜目标）。 */
export function parseDouyinUrl(raw, kind = 'video') {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 500) return ''
  let u
  try { u = new URL(raw.trim()) } catch { return '' }
  if (u.protocol !== 'https:') return ''
  const host = u.hostname.toLowerCase()
  if (host !== 'douyin.com' && host !== 'www.douyin.com' && host !== 'm.douyin.com') return ''
  if (kind === 'user') {
    const m = u.pathname.match(/^\/user\/([^/]+)\/?$/)
    if (!m) return ''
    try {
      const sec = decodeURIComponent(m[1])
      return SEC_UID_RE.test(sec) ? sec : ''
    } catch { return '' }
  }
  const m = u.pathname.match(/^\/(?:video|note)\/(\d{6,25})\/?$/)
  if (m) return m[1]
  const modal = u.searchParams.get('modal_id')
  if (modal && VIDEO_ID_RE.test(modal)) return modal
  return ''
}

export function parseVideoTarget(target) {
  if (!isObj(target)) return { ok: false, error: '目标格式不对。' }
  if (!isDouyinSite(target)) return { ok: false, error: '这个目标不是抖音的。' }
  const urlId = parseDouyinUrl(target.url, 'video')
  let id = ''
  for (const raw of [target.awemeId, target.videoId, target.aweme_id, target.video_id, target.id]) {
    if (raw === undefined || raw === null || raw === '') continue
    if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return { ok: false, error: '视频编号要用字符串，数字会丢精度。' }
    id = String(raw).trim()
    break
  }
  if (id && urlId && id !== urlId) return { ok: false, error: '目标和链接对不上。' }
  if (!id) id = urlId
  if (!id) return { ok: false, error: '缺少抖音视频编号或视频链接。' }
  if (!VIDEO_ID_RE.test(id)) return { ok: false, error: '抖音视频编号格式不对。' }
  return { ok: true, awemeId: id }
}

export function parseUserTarget(target) {
  if (!isObj(target)) return { ok: false, error: '目标格式不对。' }
  if (!isDouyinSite(target)) return { ok: false, error: '这个目标不是抖音的。' }
  const urlSec = parseDouyinUrl(target.url, 'user')
  let sec = ''
  for (const raw of [target.secUid, target.sec_uid, target.userSecId, target.user_sec_uid]) {
    if (typeof raw !== 'string' || !raw.trim()) continue
    sec = raw.trim()
    break
  }
  if (sec && urlSec && sec !== urlSec) return { ok: false, error: '目标和主页链接对不上。' }
  if (!sec) sec = urlSec
  if (!sec) return { ok: false, error: '缺少用户主页 secUid 或主页链接（只有数字 uid 打不开主页）。' }
  if (!SEC_UID_RE.test(sec)) return { ok: false, error: '抖音用户 secUid 格式不对。' }
  return { ok: true, secUid: sec }
}

function readCommentText(payload, maxLen) {
  const text = payload.text
  if (typeof text !== 'string' || !text.trim()) return { ok: false, error: '评论内容不能是空的。' }
  if (text.length > maxLen) return { ok: false, error: `评论内容太长了，最多 ${maxLen} 个字。` }
  if (FORBIDDEN_CTRL.test(text)) return { ok: false, error: '评论内容里有不能用的字符。' }
  // 2026-12-25 实号验证真 @：输入「@昵称」→ 候选框里点一字不差的那个人
  const extra = []
  for (const k of ['at', 'mention', 'atUsers', 'mentionUsers', 'mentions']) {
    for (const v of [].concat(payload[k] ?? [])) {
      const n = String(typeof v === 'string' ? v : (isObj(v) ? v.nickname ?? v.name ?? '' : '')).trim().replace(/^@/, '')
      if (n.length > 30 || /[\s@]/.test(n)) return { ok: false, error: '要 @ 的昵称格式不对。' }
      if (n) extra.push(n)
    }
  }
  const hasSec = ['atSecUid', 'mentionSecUid'].some((k) => payload[k] !== undefined && payload[k] !== null && payload[k] !== '')
  if (hasSec && !extra.length) return { ok: false, error: '@ 人要给对方的抖音昵称，只有 secUid 在候选框里认不出人。' }
  const parts = []
  let last = 0
  for (const m of text.matchAll(MENTION_RE)) {
    const start = m.index + m[1].length
    if (start > last) parts.push({ t: text.slice(last, start) })
    parts.push({ at: m[2] })
    last = start + 1 + m[2].length
  }
  if (!parts.length && !extra.length) return { ok: true, text }
  if (last < text.length) parts.push({ t: text.slice(last) })
  const inText = new Set(parts.filter((p) => p.at).map((p) => p.at))
  for (const n of extra) if (!inText.has(n)) { inText.add(n); parts.push({ t: ' ' }, { at: n }) }
  return { ok: true, text, parts }
}

function readRootId(payload, target) {
  let raw = payload.rootRpid ?? payload.root ?? payload.parentRpid ?? target.rootRpid ?? target.commentId ?? target.cid
  if (raw === undefined || raw === null) return ''
  if (typeof raw === 'number' && !Number.isSafeInteger(raw)) return ''
  const id = String(raw).trim()
  return COMMENT_ID_RE.test(id) ? id : ''
}

/** intent → 可执行计划；错误/平台不支持都提前返回，不打开页面。 */
function buildPlan(action, intent, o, enabled) {
  const target = intent.target
  const payload = isObj(intent.payload) ? intent.payload : {}
  if (!isObj(target)) return { error: '目标格式不对。' }
  if (!isDouyinSite(target)) return { error: '这个目标不是抖音的。' }
  if (action === 'coin' || action === 'danmaku') {
    return { unsupported: failUnsupported(action === 'coin' ? '抖音没有投币，这个动作在抖音上做不了' : '抖音发弹幕还没做，这个动作在抖音上先不做', 'no-such-feature') }
  }
  if (!enabled[action]) {
    return { unsupported: failUnsupported(`${EXPERIMENTAL_REASON[action] || '这个动作还没通过实号验证，先不自动做'}`, 'experimental-off') }
  }
  if (action === 'like' || action === 'favorite') {
    const v = parseVideoTarget(target)
    if (!v.ok) return { error: v.error }
    return { plan: { action, awemeId: v.awemeId, url: videoUrl(v.awemeId) } }
  }
  if (action === 'comment' || action === 'replyComment') {
    const v = parseVideoTarget(target)
    if (!v.ok) return { error: v.error }
    const t = readCommentText(payload, o.maxCommentLength)
    if (!t.ok) return { error: t.error }
    const plan = { action, awemeId: v.awemeId, url: videoUrl(v.awemeId), text: t.text }
    if (t.parts) plan.parts = t.parts
    if (action === 'replyComment') {
      const root = readRootId(payload, target)
      if (!root) return { error: '缺少要回复的评论编号（或格式不对）。' }
      plan.rootRpid = root
      // 从视频页翻楼中楼找不到被回复的评论（2026-12-25 实号）：改从个人页的通知点进去
      plan.gotoUrl = SELF_URL
      const nid = String(payload.nid ?? '').trim()
      if (/^\d{1,30}$/.test(nid)) plan.nid = nid
    }
    return { plan }
  }
  if (action === 'follow' || action === 'unfollow') {
    const u = parseUserTarget(target)
    if (!u.ok) return { error: u.error }
    return { plan: { action, secUid: u.secUid, url: userUrl(u.secUid) } }
  }
  return { error: '这个动作不支持。' }
}

/**
 * @param {{
 *   ctx?: any, platformAccounts?: any, clock?: { now: () => number }, config?: any,
 *   experimental?: boolean | { follow?: boolean, unfollow?: boolean, replyComment?: boolean },
 *   sleep?: (ms: number) => Promise<void>,
 *   openWaitMs?: number, pollMs?: number, editorWaitMs?: number, confirmWaitMs?: number,
 *   responseTimeoutMs?: number, confirmTimeoutMs?: number, maxCommentLength?: number,
 * }} [deps]
 */
export function createDouyinWrite(deps = {}) {
  const d = isObj(deps) ? deps : {}
  const ctx = isObj(d.ctx) ? d.ctx : {}
  const config = isObj(d.config) ? d.config : {}
  const clock = isObj(d.clock) && typeof d.clock.now === 'function' ? d.clock : { now: () => Date.now() }
  const sleep = typeof d.sleep === 'function' ? d.sleep : (ms) => new Promise((resolve) => setTimeout(resolve, ms))
  const now = () => {
    try {
      const t = Number(clock.now())
      return Number.isFinite(t) && t > 0 ? Math.round(t) : Date.now()
    } catch { return Date.now() }
  }
  const num = (v, fallback) => {
    const n = Number(v)
    return Number.isFinite(n) && n >= 0 ? n : fallback
  }
  const maxLen = Math.max(1, Math.min(MAX_COMMENT_LENGTH, Math.floor(num(d.maxCommentLength ?? config.douyinMaxCommentLength, MAX_COMMENT_LENGTH))))
  const opts = {
    openWaitMs: num(d.openWaitMs, 10000),
    pollMs: Math.max(1, Math.floor(num(d.pollMs, 600))),
    editorWaitMs: num(d.editorWaitMs, 8000),
    confirmWaitMs: num(d.confirmWaitMs, 1500),
    responseTimeoutMs: num(d.responseTimeoutMs, 12000),
    confirmTimeoutMs: num(d.confirmTimeoutMs, 6000),
    // 私信等回显的窗口：页面忙时 6 秒不够（2026-12-24 实号 UNKNOWN_SENT）
    dmConfirmMs: num(d.confirmTimeoutMs, 20000),
    panelWaitMs: num(d.panelWaitMs, 3000),
    maxCommentLength: maxLen,
  }
  const experimental = readExperimental(d, config)
  const enabled = {
    like: true,
    favorite: true,
    comment: true,
    follow: experimental.follow,
    unfollow: experimental.unfollow,
    replyComment: experimental.replyComment,
  }
  const logger = (isObj(d.logger) ? d.logger : null) || (isObj(ctx.logger) ? ctx.logger : null)
  function log(entry) {
    try { if (logger && typeof logger.debug === 'function') logger.debug(`douyinWrite ${JSON.stringify(entry)}`) } catch { /* 日志失败不影响结果 */ }
  }
  function getAccounts() {
    const fromDeps = d.platformAccounts
    const acc = fromDeps || ctx.platformAccounts
    return acc && typeof acc.withPage === 'function' ? acc : null
  }
  /** 只缓存「已成功」与「不确定」：同 key 再次调用不碰页面、不重点。明确没发出的失败不缓存。 */
  const attempts = new Map()
  function cacheKey(req) {
    if (typeof req.idempotencyKey === 'string' && req.idempotencyKey.trim()) return `k:${req.idempotencyKey.trim()}`
    if (typeof req.requestId === 'string' && req.requestId.trim()) return `r:${req.requestId.trim()}`
    return ''
  }
  function remember(key, result) {
    if (!key || !isObj(result)) return result
    if (result.ok === true || result.uncertain === true) {
      attempts.set(key, cloneResult(result))
      while (attempts.size > 300) attempts.delete(attempts.keys().next().value)
    }
    return result
  }

  async function snap(page, plan) {
    const arg = { awemeId: plan.awemeId || null, secUid: plan.secUid || null, want: plan.action, selectors: SELECTORS }
    const facts = await page.evaluate(buildSnapshotScript(arg))
    if (!isObj(facts)) throw Object.assign(new Error('页面快照没有返回'), { kind: 'unavailable' })
    if (!isObj(facts.guard)) facts.guard = {}
    if (!isObj(facts.video)) facts.video = { scope: false, ids: [] }
    if (!isObj(facts.like)) facts.like = { found: false, state: null, selector: null }
    if (!isObj(facts.collect)) facts.collect = { found: false, state: null, selector: null }
    if (!isObj(facts.comment)) facts.comment = {}
    if (!isObj(facts.user)) facts.user = {}
    if (!isObj(facts.user.followBtn)) facts.user.followBtn = { found: false, state: null, selector: null }
    return facts
  }

  async function pageClick(page, selector) {
    if (typeof page.click === 'function') {
      try {
        await page.click(selector)
        return { clicked: true }
      } catch {
        // 真实点击助手抛错：不再补点第二次，交给调用方降级
        return { clicked: false, reason: 'click-helper-threw' }
      }
    }
    const r = await page.evaluate(buildClickScript({ selector }))
    if (isObj(r) && r.clicked === true) return { clicked: true }
    return { clicked: false, reason: isObj(r) && typeof r.reason === 'string' ? r.reason : 'not-clicked' }
  }

  function normalizeClickResult(r) {
    if (!isObj(r)) throw Object.assign(new Error('页面没有响应'), { kind: 'unavailable' })
    return r
  }

  /**
   * 点击一次并等响应。有 page.click（真实鼠标点击）就走「装抄收器 → page.click → 等响应」；
   * 否则在页面内 el.click() 并同一个 evaluate 里等响应。抄收器只抄 URL 命中 endpoints 的响应。
   */
  async function clickAndAwait(page, state, cfg) {
    const arg = {
      selector: cfg.selector,
      scope: cfg.scope || null,
      endpoints: cfg.endpoints,
      timeoutMs: cfg.timeoutMs,
      confirmTexts: cfg.confirmTexts || [],
      confirmTimeoutMs: opts.confirmTimeoutMs,
    }
    // inPage：按钮在页面上但被收起（0×0），真实鼠标点不到，只能页面内 el.click()（仍然只点一次）
    if (typeof page.click === 'function' && cfg.inPage !== true) {
      const armed = await page.evaluate(buildArmScript(arg))
      state.clicked = true
      if (!isObj(armed) || armed.armed !== true) {
        // 抄收器装不上：退回页面内点击+等待（仍然只点一次）
        return normalizeClickResult(await page.evaluate(buildClickAwaitScript(arg)))
      }
      try {
        await page.click(cfg.selector)
      } catch (error) {
        return { clicked: false, threw: true, got: false, error }
      }
      const out = normalizeClickResult(await page.evaluate(buildAwaitScript(arg)))
      out.clicked = true
      return out
    }
    state.clicked = true
    return normalizeClickResult(await page.evaluate(buildClickAwaitScript(arg)))
  }

  async function insertEditorText(page, selector, text) {
    const wants = normEditor(text)
    if (typeof page.insertText === 'function' || typeof page.type === 'function') {
      if (typeof page.click === 'function') {
        try { await page.click(selector) } catch { return { matched: false, textNow: '', via: 'page-input-focus-failed' } }
      }
      try {
        if (typeof page.insertText === 'function') await page.insertText(text)
        else await page.type(text)
      } catch {
        return { matched: false, textNow: '', via: 'page-input-failed' }
      }
      const r = await page.evaluate(buildReadEditorScript({ selector }))
      const nowText = normEditor(isObj(r) && r.found ? r.text : '')
      return { matched: nowText === wants, textNow: nowText, via: 'page-input' }
    }
    const r = await page.evaluate(buildInsertScript({ selector, text }))
    if (!isObj(r)) throw Object.assign(new Error('页面没有响应'), { kind: 'unavailable' })
    return { matched: r.matched === true, textNow: normEditor(r.textNow || ''), via: 'in-page' }
  }

  /**
   * 带真 @ 的输入：正文照常打，遇到 @ 就打「@昵称」等候选框、点一字不差的那个人。
   * 打完核对：字（忽略空白）和 @ 的名单都对上才算数。
   */
  async function insertWithMentions(page, selector, parts) {
    if (typeof page.insertText !== 'function' || typeof page.click !== 'function') return { matched: false, reason: 'no-real-input' }
    try { await page.click(selector) } catch { return { matched: false, reason: 'page-input-focus-failed' } }
    const names = []
    try {
      for (const [i, p] of parts.entries()) {
        // 选中 @ 后抖音自己补一个空格，紧跟的正文就少打一个
        const t = p.t && parts[i - 1]?.at && p.t.startsWith(' ') ? p.t.slice(1) : p.t
        if (p.t) { if (t) await page.insertText(t); continue }
        await page.insertText(`@${p.at}`)
        let mk = null
        for (let waited = 0; ; waited += opts.pollMs) {
          await sleep(opts.pollMs)
          mk = await page.evaluate(buildMarkReplyScript({ step: 'at', name: p.at }))
          if ((isObj(mk) && mk.found === true) || waited >= opts.panelWaitMs) break
        }
        if (!isObj(mk) || mk.found !== true) return { matched: false, reason: 'at-user-not-found', name: p.at }
        await page.click(mk.selector)
        names.push(`@${p.at}`)
      }
    } catch {
      return { matched: false, reason: 'page-input-failed' }
    }
    const r = await page.evaluate(buildReadEditorScript({ selector, detail: true }))
    const squash = (s) => String(s).replace(/\s+/g, '')
    const want = squash(parts.map((p) => (p.t ? p.t : `@${p.at}`)).join(''))
    const got = isObj(r) && r.found ? r : { text: '', mentions: [] }
    const sameNames = Array.isArray(got.mentions) && got.mentions.length === names.length && got.mentions.every((m, i) => m === names[i])
    return { matched: squash(got.text) === want && sameNames, reason: sameNames ? 'editor-mismatch' : 'mention-mismatch' }
  }

  async function bestEffortClear(page, selector) {
    try { await page.evaluate(buildClearEditorScript({ selector })) } catch { /* 清不掉不影响「确定未发出」 */ }
  }

  /**
   * 从评论发布响应里取评论编号（回执 id）。字段名有拼写/嵌套差异（实号未最终确认，见 worklog §8）：
   * 标准拼写 comment 与少一个 m 的变体、以及 json.data 下的嵌套都兼容；
   * 键为 cid / comment_id / commentId 及对应变体（snake/camel 都收），数字 cid 转字符串。
   */
  function readCommentId(json) {
    if (!isObj(json)) return ''
    const holders = []
    const BAGS = ['coment', 'coment', 'comment']
    for (const name of BAGS) if (isObj(json[name])) holders.push(json[name])
    if (isObj(json.data)) {
      for (const name of BAGS) if (isObj(json.data[name])) holders.push(json.data[name])
    }
    holders.push(json)
    const KEYS = ['cid', 'coment_id', 'comentId', 'coment_id', 'comentId', 'comment_id', 'commentId']
    for (const h of holders) {
      for (const k of KEYS) {
        const v = h[k]
        if (v !== undefined && v !== null && String(v).trim() !== '') return String(v).trim()
      }
    }
    return ''
  }

  /** 回复是否指向目标评论：看发布请求体或响应里的 reply_id（实验路径）。 */
  function replyLinked(json, reqBody, rootId) {
    const vals = []
    if (typeof reqBody === 'string' && reqBody) {
      try {
        const b = JSON.parse(reqBody)
        if (isObj(b)) vals.push(b.reply_id, b.reply_to_reply_id, b.replyId, b.replyToReplyId)
      } catch {
        const re = /(?:^|&)(reply_id|reply_to_reply_id|replyId)=([^&]*)/g
        let m
        while ((m = re.exec(reqBody))) { try { vals.push(decodeURIComponent(m[2])) } catch { vals.push(m[2]) } }
      }
    }
    if (isObj(json) && isObj(json.comment)) vals.push(json.comment.reply_id, json.comment.reply_to_reply_id, json.comment.replyId)
    return vals.some((v) => v !== undefined && v !== null && String(v) === String(rootId))
  }

  /* ───────────── like / favorite ───────────── */

  async function runToggle(page, plan, state) {
    const isLike = plan.action === 'like'
    const key = isLike ? 'like' : 'collect'
    const base = { awemeId: plan.awemeId, secUid: null, want: plan.action, selectors: SELECTORS }
    state.stage = 'open'
    let facts = null
    let waited = 0
    for (;;) {
      facts = await snap(page, base)
      const gf = classifyGuard(facts.guard, 'pre')
      if (gf) return gf
      if (facts.video.scope === true && facts[key].found === true) break
      if (waited >= opts.openWaitMs) break
      await sleep(opts.pollMs)
      waited += opts.pollMs
    }
    state.stage = 'click'
    if (!(facts.video.scope === true && facts[key].found === true)) {
      if (!onTargetVideoUrl(facts.url, plan.awemeId)) return fail('unavailable', '这条视频打不开，可能下架了或被抖音挡住了', { stage: 'pre' })
      if (facts.video.scope !== true) return fail('missing-entry', '没确认到是这条视频，就没敢动', { detail: 'video-scope-missing', stage: 'pre' })
      return fail('missing-entry', isLike ? '没找到点赞按钮，抖音可能改版了' : '没找到收藏按钮，抖音可能改版了', { detail: 'button-missing', stage: 'pre' })
    }
    const st = facts[key].state
    if (st === 'yes') {
      return { ok: true, already: true, receipt: { id: `already:${plan.action}:${plan.awemeId}`, at: now(), url: plan.url } }
    }
    if (st !== 'no') {
      return fail('missing-entry', isLike ? '认不出现在有没有点过赞，没敢点（怕点成取消赞）' : '认不出现在有没有收藏过，没敢点（怕点成取消收藏）', { detail: 'state-unknown', stage: 'pre' })
    }
    const r = await clickAndAwait(page, state, {
      selector: facts[key].selector || (isLike ? SELECTORS.like[0] : SELECTORS.collect[0]),
      scope: facts.video.scopeSelector || null,
      inPage: facts[key].hidden === true,
      endpoints: isLike ? ENDPOINTS.like : ENDPOINTS.favorite,
      timeoutMs: opts.responseTimeoutMs,
      confirmTexts: [],
    })
    if (r.threw) return fail('unknown', '点下去的时候页面出了岔子，不确定有没有点上，没敢再点', { sent: true, stage: 'post' })
    if (r.clicked !== true) return fail('missing-entry', '按钮在我要点的时候不见了，没有点上', { detail: typeof r.reason === 'string' ? r.reason : 'not-clicked', stage: 'pre' })
    if (r.got !== true || !isObj(r.response)) {
      const post = await snap(page, base)
      const gf2 = classifyGuard(post.guard, 'post')
      if (gf2) return gf2
      return fail('unknown', '点了一下，但没等到平台的回音，不确定有没有成功，没敢再点', { sent: true, stage: 'post', detail: 'timeout' })
    }
    const rf = classifyResponse(r.response, 'post')
    if (rf) return rf
    // status_code===0：还要看到按钮状态真的变成已赞/已收藏才算成功（回执 = 接口响应 + 按钮状态变化）
    let post = null
    let waited2 = 0
    for (;;) {
      post = await snap(page, base)
      const gf2 = classifyGuard(post.guard, 'post')
      if (gf2) return gf2
      if (post[key].state === 'yes') break
      if (waited2 >= opts.confirmWaitMs) break
      await sleep(opts.pollMs)
      waited2 += opts.pollMs
    }
    if (post[key].state !== 'yes') {
      return fail('unknown', isLike ? '平台说成功了，但按钮没变成已赞的样子，没法确认，先别重复点' : '平台说成功了，但按钮没变成已收藏的样子，没法确认，先别重复点', { sent: true, stage: 'post', detail: 'state-not-flipped' })
    }
    return { ok: true, receipt: { id: `${plan.action}:${plan.awemeId}`, at: now(), url: plan.url }, evidence: { status: 0, state: 'yes' } }
  }

  /* ───────────── comment / replyComment ───────────── */

  async function waitForCommentEditor(page, plan, state) {
    const base = { awemeId: plan.awemeId, secUid: null, want: plan.action, selectors: SELECTORS }
    state.stage = 'open'
    let facts = null
    let waited = 0
    let clickedIcon = false
    let clickedBox = false
    let iconWaited = 0
    for (;;) {
      facts = await snap(page, base)
      const gf = classifyGuard(facts.guard, 'pre')
      if (gf) return { failure: gf, facts }
      if (facts.comment.editorFound === true) return { facts }
      // 评论区开着但编辑器没挂出来：点一下输入区（2026-12-25 实号：之前 4 次评论全卡在这里）
      if (!clickedBox && facts.comment.containerFound === true && onTargetVideoUrl(facts.url, plan.awemeId)) {
        clickedBox = true
        clickedIcon = true
        state.stage = 'open-editor'
        await pageClick(page, facts.comment.containerSelector || SELECTORS.commentContainer[0])
      } else if (!clickedIcon && facts.comment.iconFound === true && onTargetVideoUrl(facts.url, plan.awemeId)) {
        clickedIcon = true
        state.stage = 'open-panel'
        await pageClick(page, facts.comment.iconSelector || SELECTORS.commentIcon[0])
        // 入口点不开也不点第二次：继续只读等一会儿（可能本来就已展开）
      }
      if (clickedIcon) {
        if (iconWaited >= opts.editorWaitMs) break
        await sleep(opts.pollMs)
        iconWaited += opts.pollMs
      } else {
        if (waited >= opts.openWaitMs) break
        await sleep(opts.pollMs)
        waited += opts.pollMs
      }
    }
    if (!onTargetVideoUrl(facts.url, plan.awemeId)) {
      return { failure: fail('unavailable', '这条视频打不开，可能下架了或被抖音挡住了', { stage: 'pre' }), facts }
    }
    if (!clickedIcon && facts.comment.iconFound !== true) {
      return { failure: fail('missing-entry', '没找到评论入口，抖音可能改版了', { detail: 'comment-icon-missing', stage: 'pre' }), facts }
    }
    return { failure: fail('missing-entry', '评论输入框没出现，抖音可能改版了', { detail: clickedIcon ? 'editor-missing-after-open' : 'editor-missing', stage: 'pre' }), facts }
  }

  async function composeAndSend(page, plan, state, comment) {
    const editorSelector = (isObj(comment) && comment.editorSelector) || SELECTORS.commentEditor[0]
    state.stage = 'type'
    const ins = plan.parts ? await insertWithMentions(page, editorSelector, plan.parts) : await insertEditorText(page, editorSelector, plan.text)
    state.typed = true
    if (ins.matched !== true) {
      await bestEffortClear(page, editorSelector)
      if (ins.reason === 'at-user-not-found') return fail('missing-entry', `@ 的候选里没有叫「${ins.name}」的人，就没发送`, { detail: 'at-user-not-found', stage: 'pre' })
      return fail('missing-entry', plan.parts ? '评论框里的字或 @ 的人和我想写的不一样，就没发送' : '评论框里的字和我想写的不一样，就没发送', { detail: ins.reason || 'editor-mismatch', stage: 'pre' })
    }
    if (plan.action === 'replyComment') {
      // 发之前确认还在「回复某人」状态，丢了就会发成一条新评论
      const ed = await page.evaluate(buildReadEditorScript({ selector: editorSelector, detail: true }))
      if (!isObj(ed) || !ed.replyTo) {
        await bestEffortClear(page, editorSelector)
        return fail('missing-entry', '输入框不在回复那条评论的状态了，怕发成新评论，就没发送', { detail: 'reply-mode-lost', stage: 'pre' })
      }
    }
    state.stage = 'mark-send'
    const mk = await page.evaluate(buildMarkSendScript({ selectors: SELECTORS }))
    if (!isObj(mk) || mk.found !== true) {
      await bestEffortClear(page, editorSelector)
      return fail('missing-entry', '没找到评论的发送按钮，抖音可能改版了', { detail: isObj(mk) && typeof mk.reason === 'string' ? mk.reason : 'send-button-missing', stage: 'pre' })
    }
    state.stage = 'send'
    const r = await clickAndAwait(page, state, {
      selector: typeof mk.selector === 'string' && mk.selector ? mk.selector : '[data-fish-w="send"]',
      endpoints: ENDPOINTS.comment,
      timeoutMs: opts.responseTimeoutMs,
      confirmTexts: [],
    })
    if (r.threw) return fail('unknown', '按发送的时候页面出了岔子，不确定有没有发出去，没敢再按第二次', { sent: true, stage: 'post' })
    if (r.clicked !== true) {
      await bestEffortClear(page, editorSelector)
      return fail('missing-entry', '发送按钮在我要按的时候不见了，没有发出去', { detail: typeof r.reason === 'string' ? r.reason : 'send-not-clicked', stage: 'pre' })
    }
    if (r.got !== true || !isObj(r.response)) {
      const post = await snap(page, { awemeId: plan.awemeId, secUid: null, want: plan.action, selectors: SELECTORS })
      const gf = classifyGuard(post.guard, 'post')
      // 已经按过发送：不确定时不再去清输入框（看不清是不是已经发出去，乱清只会添乱）
      if (gf) return gf
      return fail('unknown', '按了发送，但没等到平台的回音，不确定发出去没有，没敢再按第二次', { sent: true, stage: 'post', detail: 'timeout' })
    }
    const rf = classifyResponse(r.response, 'post')
    // 只有平台明确拒单（确定未发）才清输入框；不确定（unknown）时保留原样
    if (rf) { if (rf.definitelyNotSent === true) await bestEffortClear(page, editorSelector); return rf }
    const json = parseResponseJson(r.response)
    const cid = readCommentId(json)
    if (!cid) {
      return fail('unknown', '平台回了成功，但没给评论编号，不确定发出去没有，先别重复发', { sent: true, stage: 'post', detail: 'missing-cid' })
    }
    if (plan.action === 'replyComment' && !replyLinked(json, r.response.reqBody, plan.rootRpid)) {
      return fail('unknown', '平台回了成功，但没看到回复的是哪条评论，不确定发出去没有，先别重复发', { sent: true, stage: 'post', detail: 'reply-link-unconfirmed' })
    }
    return { ok: true, receipt: { id: cid, at: now(), url: plan.url } }
  }

  async function runComment(page, plan, state) {
    const opened = await waitForCommentEditor(page, plan, state)
    if (opened.failure) return opened.failure
    return composeAndSend(page, plan, state, opened.facts.comment)
  }

  async function runReply(page, plan, state) {
    const base = { awemeId: plan.awemeId, secUid: null, want: plan.action, selectors: SELECTORS }
    // 一直找到 ok 或超时；每轮先看有没有验证码
    const until = async (budget, probe) => {
      let waited = 0
      for (;;) {
        const facts = await snap(page, base)
        const gf = classifyGuard(facts.guard, 'pre')
        if (gf) return { failure: gf }
        const r = await probe(facts)
        if (r) return r
        if (waited >= budget) return {}
        await sleep(opts.pollMs)
        waited += opts.pollMs
      }
    }
    const mark = async (arg) => {
      const r = await page.evaluate(buildMarkReplyScript({ commentId: plan.rootRpid, ...arg }))
      return isObj(r) && r.found === true ? r : null
    }
    // 1) 个人页 →「通知」→ 那条通知（点进去就是那条视频，被回复的评论就在眼前）
    state.stage = 'notice'
    const entry = await until(opts.openWaitMs, () => mark({ step: 'entry' }))
    if (entry.failure) return entry.failure
    if (!entry.selector) return fail('missing-entry', '个人页上没找到「通知」，抖音可能改版了', { detail: 'notice-entry-not-found', stage: 'pre' })
    if ((await pageClick(page, entry.selector)).clicked !== true) return fail('missing-entry', '「通知」点不开', { detail: 'notice-entry-click-failed', stage: 'pre' })
    const row = await until(opts.openWaitMs, () => mark({ step: 'row', nid: plan.nid || '' }))
    if (row.failure) return row.failure
    if (!row.selector) return fail('missing-entry', '通知里没找到这条评论（可能太早了，被新通知挤下去了），就没敢回复', { detail: 'notice-not-found', stage: 'pre' })
    if ((await pageClick(page, row.selector)).clicked !== true) return fail('missing-entry', '那条通知点不开', { detail: 'notice-click-failed', stage: 'pre' })
    state.stage = 'mark-reply'
    let onVideo = false
    const mk = await until(opts.openWaitMs, async (facts) => {
      onVideo = onTargetVideoUrl(facts.url, plan.awemeId)
      return onVideo ? await mark({ step: 'comment' }) : null
    })
    if (mk.failure) return mk.failure
    if (!mk.selector) {
      if (!onVideo) return fail('unavailable', '点了通知，但没打开那条视频', { detail: 'notice-no-video', stage: 'pre' })
      return fail('missing-entry', '没在评论区找到要回复的那条评论（或找不到它的回复按钮），就没敢回复', { detail: 'comment-not-found', stage: 'pre' })
    }
    state.stage = 'open-reply'
    const c = await pageClick(page, typeof mk.selector === 'string' && mk.selector ? mk.selector : '[data-fish-w="reply"]')
    if (c.clicked !== true) return fail('missing-entry', '回复按钮在我要点的时候点不开，就没有回复', { detail: typeof c.reason === 'string' ? c.reason : 'reply-click-failed', stage: 'pre' })
    let facts = null
    let waited = 0
    for (;;) {
      facts = await snap(page, { awemeId: plan.awemeId, secUid: null, want: plan.action, selectors: SELECTORS })
      const gf = classifyGuard(facts.guard, 'pre')
      if (gf) return gf
      if (facts.comment.editorFound === true) break
      if (waited >= opts.editorWaitMs) break
      await sleep(opts.pollMs)
      waited += opts.pollMs
    }
    if (facts.comment.editorFound !== true) return fail('missing-entry', '回复输入框没出现，抖音可能改版了', { detail: 'reply-editor-missing', stage: 'pre' })
    return composeAndSend(page, plan, state, facts.comment)
  }

  /* ───────────── follow / unfollow（实验，默认关） ───────────── */

  async function runFollow(page, plan, state) {
    const wantFollow = plan.action === 'follow'
    const base = { awemeId: null, secUid: plan.secUid, want: plan.action, selectors: SELECTORS }
    state.stage = 'open'
    let facts = null
    let waited = 0
    for (;;) {
      facts = await snap(page, base)
      const gf = classifyGuard(facts.guard, 'pre')
      if (gf) return gf
      if (facts.user.followBtn.found === true && onTargetUserUrl(facts.url, plan.secUid)) break
      if (waited >= opts.openWaitMs) break
      await sleep(opts.pollMs)
      waited += opts.pollMs
    }
    if (!(facts.user.followBtn.found === true && onTargetUserUrl(facts.url, plan.secUid))) {
      if (!onTargetUserUrl(facts.url, plan.secUid)) return fail('unavailable', '没打开这个人的主页，可能被抖音挡住了', { stage: 'pre' })
      return fail('missing-entry', '没找到关注按钮，抖音可能改版了', { detail: 'follow-button-missing', stage: 'pre' })
    }
    const st = facts.user.followBtn.state
    if (wantFollow && st === 'yes') return { ok: true, already: true, receipt: { id: `already:follow:${plan.secUid}`, at: now(), url: plan.url } }
    if (!wantFollow && st === 'no') return { ok: true, already: true, receipt: { id: `already:unfollow:${plan.secUid}`, at: now(), url: plan.url } }
    if (st !== 'yes' && st !== 'no') return fail('missing-entry', '认不出现在有没有关注，没敢点', { detail: 'follow-state-unknown', stage: 'pre' })
    state.stage = 'follow-click'
    const r = await clickAndAwait(page, state, {
      selector: facts.user.followBtn.selector || SELECTORS.followBtn[0],
      endpoints: ENDPOINTS.follow,
      timeoutMs: opts.responseTimeoutMs,
      confirmTexts: FOLLOW_CONFIRM_TEXTS,
    })
    if (r.threw) return fail('unknown', '点关注的时候页面出了岔子，不确定有没有点上，没敢再点', { sent: true, stage: 'post' })
    if (r.clicked !== true) return fail('missing-entry', '关注按钮在我要点的时候不见了，没有点上', { detail: typeof r.reason === 'string' ? r.reason : 'not-clicked', stage: 'pre' })
    if (r.got !== true || !isObj(r.response)) {
      const post = await snap(page, base)
      const gf = classifyGuard(post.guard, 'post')
      if (gf) return gf
      return fail('unknown', '点了一下，但没等到平台的回音，不确定有没有成功，没敢再点', { sent: true, stage: 'post', detail: 'timeout' })
    }
    const rf = classifyResponse(r.response, 'post')
    if (rf) return rf
    const expect = wantFollow ? 'yes' : 'no'
    let post = null
    let w2 = 0
    for (;;) {
      post = await snap(page, base)
      const gf = classifyGuard(post.guard, 'post')
      if (gf) return gf
      if (post.user.followBtn.state === expect) break
      if (w2 >= opts.confirmWaitMs) break
      await sleep(opts.pollMs)
      w2 += opts.pollMs
    }
    if (post.user.followBtn.state !== expect) {
      return fail('unknown', wantFollow ? '平台说成功了，但按钮没变成已关注，没法确认，先别重复点' : '平台说成功了，但按钮没变成未关注，没法确认，先别重复点', { sent: true, stage: 'post', detail: 'state-not-flipped' })
    }
    return { ok: true, receipt: { id: `${plan.action}:${plan.secUid}`, at: now(), url: plan.url }, evidence: { status: 0, state: expect } }
  }

  async function runOnPage(page, plan, state) {
    if (!page || typeof page.goto !== 'function' || typeof page.evaluate !== 'function') {
      throw Object.assign(new Error('页面对象不可用'), { kind: 'unavailable' })
    }
    state.stage = 'goto'
    await page.goto(plan.gotoUrl || plan.url)
    if (plan.action === 'like' || plan.action === 'favorite') return runToggle(page, plan, state)
    if (plan.action === 'comment') return runComment(page, plan, state)
    if (plan.action === 'replyComment') return runReply(page, plan, state)
    if (plan.action === 'follow' || plan.action === 'unfollow') return runFollow(page, plan, state)
    return failUnsupported('这个动作在抖音上做不了。', 'unsupported')
  }

  async function execute(intent) {
    const req = isObj(intent) ? intent : {}
    const action = typeof req.action === 'string' ? req.action.trim() : ''
    const key = cacheKey(req)
    if (key && attempts.has(key)) return cloneResult(attempts.get(key))
    let result
    // 阶段状态提到 try 外：最外层 catch 也要知道有没有点过（点过就不能再说「没发出去」）
    const state = { clicked: false, typed: false, blocked: null, stage: 'open' }
    try {
      if (!ALL_ACTIONS.includes(action)) {
        result = fail('invalid', '这个动作不支持。', { stage: 'pre' })
      } else {
        const built = buildPlan(action, req, opts, enabled)
        if (built.error) result = fail('invalid', built.error, { stage: 'pre' })
        else if (built.unsupported) result = built.unsupported
        else {
          const plan = built.plan
          const accounts = getAccounts()
          if (!accounts) {
            result = fail('unavailable', '浏览器账号服务还没准备好，这次没有发出去', { detail: 'no-platform-accounts', stage: 'pre' })
          } else {
            try {
              result = await accounts.withPage(SITE, async (page) => await runOnPage(page, plan, state), undefined, (blocked) => { state.blocked = blocked })
            } catch (error) {
              result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked, stage: state.stage }, state.clicked ? 'post' : 'pre')
            }
            if (!isObj(result) || typeof result.ok !== 'boolean') {
              // 页面流程 abnormal 返回：点过就是 unknown，否则确定未发
              result = state.clicked
                ? fail('unknown', '页面没给出明确结果，不确定有没有成功，没敢再试', { sent: true, stage: 'post' })
                : fail('unavailable', '页面没有给出结果，这次没有发出去', { detail: 'bad-result', stage: 'pre' })
            }
          }
        }
      }
    } catch (error) {
      result = state.clicked
        ? fail('unknown', '抖音写适配内部出了岔子，不确定有没有发出去，没敢再试', { sent: true, stage: 'post', detail: 'internal' })
        : fail('unavailable', '抖音写适配内部出了岔子，这次没有发出去', { detail: 'internal', stage: 'pre' })
    }
    log({ action: action || '?', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return remember(key, result)
  }

  function executors() {
    const map = {}
    for (const action of ALL_ACTIONS) {
      if (enabled[action] !== true) continue
      map[action] = { site: 'douyin', execute }
    }
    return map
  }

  /**
   * 能力探测（只看动作是否支持 + 目标格式是否合法；不碰页面、不发给平台）。
   * 网关只把 target 传进 probe（不传 payload），所以评论正文/回复目标在 execute 里校验。
   */
  function probe(action, target) {
    const act = typeof action === 'string' ? action.trim() : ''
    if (act === 'coin' || act === 'danmaku') {
      return { supported: false, kind: 'unsupported', code: 'PLATFORM_UNSUPPORTED', reason: act === 'coin' ? '抖音没有投币，这个动作在抖音上做不了。' : '抖音发弹幕还没做，这个动作在抖音上先不做。' }
    }
    if (!ALL_ACTIONS.includes(act)) return { supported: false, kind: 'unsupported', code: 'PLATFORM_UNSUPPORTED', reason: '不支持的动作。' }
    if (enabled[act] !== true) {
      return { supported: false, kind: 'missing-entry', code: 'PLATFORM_UNSUPPORTED', reason: `${EXPERIMENTAL_REASON[act] || '这个动作还没通过实号验证'}，会降级请主人手动处理。` }
    }
    const probePayload = act === 'comment' || act === 'replyComment' ? { text: '（能力探测）', rootRpid: '1' } : {}
    const built = buildPlan(act, { action: act, target, payload: probePayload }, opts, enabled)
    if (built.error) return { supported: false, kind: 'invalid', code: 'INVALID_INPUT', reason: built.error }
    if (built.unsupported) return { supported: false, kind: built.unsupported.kind || 'unsupported', code: built.unsupported.code || 'PLATFORM_UNSUPPORTED', reason: built.unsupported.message }
    return { supported: true, action: act }
  }

  /* ───────────── C15：@ 通知只读 + 主人确认草稿（绝不自动回复） ───────────── */

  async function readMentions(input = {}) {
    const rawLimit = isObj(input) ? input.limit : undefined
    const limit = Math.max(1, Math.min(50, Math.floor(num(rawLimit, 20)) || 20))
    const accounts = getAccounts()
    if (!accounts) return { ok: false, items: [], drafts: [], unread: null, kind: 'unavailable', reason: '浏览器账号服务还没准备好' }
    let blocked = null
    let raw
    try {
      raw = await accounts.withPage(SITE, async (page) => await page.evaluate(buildNoticesScript({ url: mentionNoticeUrl(limit), limit })), undefined, (s) => { blocked = s })
    } catch (error) {
      const f = classifyThrown(error, { blocked, clicked: false }, 'pre')
      return { ok: false, items: [], drafts: [], unread: null, kind: f.kind, reason: f.message }
    }
    const empty = { ok: false, items: [], drafts: [], unread: null }
    if (!isObj(raw)) return { ...empty, kind: 'unavailable', reason: '页面没有返回通知内容' }
    if (raw.error || Number(raw.status) === 0) return { ...empty, kind: 'unavailable', reason: '通知没拉到，可能是页面不在抖音上或者网络不通' }
    const status = Number(raw.status)
    if (Number.isFinite(status) && status >= 400) {
      const f = classifyResponse({ status, headers: isObj(raw.headers) ? raw.headers : {}, bodyText: '' }, 'pre')
      return { ...empty, kind: f ? f.kind : 'unavailable', reason: f ? f.message : '通知接口暂时不可用' }
    }
    const bodyText = typeof raw.bodyText === 'string' ? raw.bodyText.trim() : ''
    let json = null
    try { json = bodyText ? JSON.parse(bodyText) : null } catch { json = null }
    if (!isObj(json)) return { ...empty, kind: 'risk', reason: '通知接口没有返回可读的内容，可能被风控拦住了' }
    const sc = Number(json.status_code ?? json.statusCode)
    if (Number.isFinite(sc) && sc !== 0) {
      const f = classifyResponse({ status: Number.isFinite(status) ? status : 200, headers: isObj(raw.headers) ? raw.headers : {}, bodyText }, 'pre')
      return { ...empty, kind: f ? f.kind : 'rejected', reason: f ? f.message : '平台没有给出通知内容' }
    }
    const normalized = normalizeNoticeList(json, { limit, now: now() })
    if (!normalized.ok) return { ...empty, kind: 'risk', reason: normalized.reason }
    log({ action: 'readMentions', kind: 'ok', code: `items:${normalized.items.length}` })
    return {
      ok: true,
      items: normalized.items,
      drafts: normalized.drafts,
      unread: normalized.unread,
      notice: '这些只是 @ 我的通知；回复需要主人确认，本模块不会自动发。',
    }
  }

  /** 为某条 @ 通知生成一条「待主人确认」的回复草稿；只产出草稿，不发送、不入队。 */
  function draftReply(mention, replyText) {
    if (!isObj(mention)) return { ok: false, error: 'INVALID_INPUT', message: '缺少要回复的通知条目。' }
    const err = validateReplyText(replyText, opts.maxCommentLength)
    if (err) return { ok: false, error: 'INVALID_INPUT', message: err }
    const draft = buildDraft(mention, replyText, now())
    return { ok: true, draft, notice: '草稿还要主人确认；本模块不会自动发送。' }
  }

  /* ───────────── 私信（只用于主人确认过的分享；2026-12-22 实号验证：主页 → 私信 → 输入 → 回车） ───────────── */

  /** 打开某人的私信窗口；成功返回 null，失败返回 fail(...)。 */
  async function openDm(page, secUid) {
    await page.goto(userUrl(secUid))
    let marked = false
    for (let t = 0; t <= opts.openWaitMs && !marked; t += opts.pollMs) {
      marked = (await page.evaluate(DM_SCRIPTS.mark)) === true
      if (!marked) await sleep(opts.pollMs)
    }
    if (!marked) return fail('missing-entry', '主页上没找到「私信」按钮，可能对方关了私信或者页面改版了', { stage: 'pre' })
    await page.click('[data-fish-dm="open"]')
    let chat = null
    for (let t = 0; t <= opts.editorWaitMs && !chat; t += opts.pollMs) {
      await sleep(opts.pollMs)
      const c = await page.evaluate(DM_SCRIPTS.head)
      if (isObj(c) && c.ready === true && typeof c.head === 'string' && c.head) chat = c
    }
    if (!chat) return fail('missing-entry', '私信窗口没打开', { stage: 'pre' })
    // 聊天头的昵称必须和主页标题对上，防止发进别人的会话
    if (!String(chat.title || '').startsWith(chat.head)) return fail('invalid', '打开的私信窗口不是这个人的，没敢发', { stage: 'pre' })
    return null
  }

  /**
   * 不跳页打开主人会话（未实号核对）：只在停靠页上试，点顶栏私信入口弹出会话列表，
   * 按 sec_uid 认出主人那一行点开，聊天头昵称必须和那一行的昵称对上。成功返回 true，失败返回 false（调用方退回跳页）。
   */
  async function openDmInPage(page, secUid) {
    if (typeof page.url !== 'function' || String(page.url() || '') !== PARK_URL || typeof page.click !== 'function') return false
    if (Number(await page.evaluate(DM_SCRIPTS.unread)) < 0) return false
    await page.click(IM_ENTRY)
    let name = ''
    for (let t = 0; t <= opts.openWaitMs && !name; t += opts.pollMs) {
      await sleep(opts.pollMs)
      name = String((await page.evaluate(DM_SCRIPTS.imRow(secUid))) || '')
    }
    if (!name) return await closeInPage(page, false)
    await page.click('[data-fish-im="row"]')
    for (let t = 0; t <= opts.editorWaitMs; t += opts.pollMs) {
      await sleep(opts.pollMs)
      const c = await page.evaluate(DM_SCRIPTS.head)
      if (!isObj(c) || c.ready !== true || !c.head) continue
      if (c.head === name) return true
      break
    }
    return await closeInPage(page, false)
  }

  /** 关掉页内私信弹层（再点一次入口）；编辑器还在就跳回停靠页，别让之后的消息被秒标已读。 */
  async function closeInPage(page, out = true) {
    try {
      await page.click(IM_ENTRY)
      await sleep(opts.pollMs)
      if ((await page.evaluate(DM_SCRIPTS.hasEditor)) === true) await page.goto(PARK_URL)
    } catch { /* 关不掉就算了，下次盯未读会跳回停靠页 */ }
    return out
  }

  /** 打开主人会话、做完事再收尾：能页内就页内，不行再跳主页；跳过页的事后回停靠页。 */
  async function withDm(page, secUid, work) {
    if (await openDmInPage(page, secUid)) {
      try { return await work() } finally { await closeInPage(page) }
    }
    const bad = await openDm(page, secUid)
    try {
      return bad || await work()
    } finally {
      try { await page.goto(PARK_URL) } catch { /* 回不去就等下次盯未读再回 */ }
    }
  }

  async function runDm(page, secUid, text, state) {
    if (state.groupId) return withGroupPanel(page, async () => {
      state.selfId = await selectGroup(page, state.groupId)
      if (!state.selfId) return fail('missing-entry', '未确认目标群或当前账号，未发送', { stage: 'pre' })
      return typeDm(page, text, state)
    })
    return await withDm(page, secUid, () => typeDm(page, text, state))
  }

  const groupsEnabled = () => config.douyin === true && config.douyinGroupChat !== false
  async function withGroupPanel(page, work) {
    if (page.url?.() !== PARK_URL) await page.goto(PARK_URL)
    await page.click(IM_ENTRY)
    try {
      await sleep(opts.pollMs)
      return await work()
    } finally { await closeInPage(page) }
  }

  async function selectGroup(page, id, unreadOnly = false) {
    if (await page.evaluate(groupScript(unreadOnly ? 'markUnread' : 'mark', id)) !== true) return false
    await page.click('[data-fish-group="row"]')
    for (let t = 0; t <= opts.panelWaitMs; t += opts.pollMs) {
      await sleep(opts.pollMs)
      const selfId = await page.evaluate(groupScript('active', id))
      if (typeof selfId === 'string' && /^[1-9]\d{0,29}$/.test(selfId)) return selfId
    }
    return false
  }

  /**
   * 私信发表情（2026-12-25 实号验证）：
   *   name：输入框旁 😊 面板第一个标签里带名字的抖音表情（比心、笑死…），点一下直接发出，回执是 type 5 + display_name；
   *   file：本地图片（QQ 表情库兜底）塞进隐藏的上传框 → 弹「发送给 某某」→ 点「发送（1）」，回执是 type 27 图片。
   * 「收藏」标签当时是空的（暂无收藏表情），网页版里没法核对，先不碰。
   */
  async function typeSticker(page, pick, state) {
    if (state.deadline && now() > state.deadline - 8000) return fail('timeout', '打开私信太慢了，这次没敢发', { stage: 'pre' })
    const head = await page.evaluate(DM_SCRIPTS.head)
    const startedAt = now()
    if (pick.name) {
      await page.click(STICKER_SEND.button)
      let marked = false
      for (let t = 0; t <= opts.panelWaitMs && !marked; t += opts.pollMs) {
        await sleep(opts.pollMs)
        marked = (await page.evaluate(STICKER_SEND.mark(pick.name))) === true
      }
      if (!marked) return fail('missing-entry', `表情面板里没找到「${pick.name}」`, { stage: 'pre' })
      state.clicked = true
      await page.click('[data-fish-emo="1"]')
    } else {
      if (typeof page.upload !== 'function') return fail('unavailable', '浏览器不支持上传图片', { stage: 'pre' })
      await page.upload(STICKER_SEND.upload, pick.file)
      let ok = ''
      for (let t = 0; t <= opts.panelWaitMs && !ok; t += opts.pollMs) {
        await sleep(opts.pollMs)
        ok = String((await page.evaluate(STICKER_SEND.confirm(isObj(head) ? head.head : ''))) || '')
      }
      // 确认框里的收件人和聊天头对不上就不点（点取消也算没发）
      if (ok !== 'ok') {
        try { await page.evaluate(STICKER_SEND.cancel) } catch { /* 关不掉就留着，下次跳页会刷掉 */ }
        return fail(ok === 'other' ? 'invalid' : 'missing-entry', ok === 'other' ? '发图确认框里的人不是主人，没敢发' : '选了图片但没弹出发送确认', { stage: 'pre' })
      }
      state.clicked = true
      await page.click('[data-fish-up="1"]')
    }
    let echoed = false
    for (let t = 0; t <= opts.dmConfirmMs && !(state.deadline && now() > state.deadline); t += opts.pollMs) {
      await sleep(opts.pollMs)
      const list = await page.evaluate(DM_SCRIPTS.messages())
      const mine = Array.isArray(list)
        ? list.filter((m) => isObj(m) && m.mine === true && Number(m.at) >= startedAt - 5000 && (pick.name ? douyinDmKind(m) === 'sticker' && String(m.name) === pick.name : douyinDmKind(m) === 'image'))
        : []
      const hit = mine.find((m) => m.id)
      if (hit) return { ok: true, receipt: { id: String(hit.id), at: now() } }
      if (mine.length) echoed = true
    }
    return fail('unknown', echoed ? '表情只看到本地显示，没等到平台确认' : '点了表情但聊天里没看到', { sent: true })
  }

  /** intent: { target:{ chatId|secUid }, payload:{ name } 或 { file }, idempotencyKey? }；只发一次，点过就不重试。 */
  async function sendSticker(intent) {
    const req = isObj(intent) ? intent : {}
    const key = cacheKey(req)
    if (key && attempts.has(key)) return cloneResult(attempts.get(key))
    const target = isObj(req.target) ? req.target : {}
    const p = isObj(req.payload) ? req.payload : {}
    const pick = { name: String(p.name ?? '').trim().slice(0, 20), file: String(p.file ?? '').trim() }
    const state = { clicked: false, blocked: null, deadline: now() + 27000 }
    const u = parseUserTarget({ ...target, secUid: target.secUid ?? target.chatId })
    let result
    if (!u.ok || /^\d+$/.test(u.secUid)) result = fail('invalid', '抖音私信要用主页 secUid。', { stage: 'pre' })
    else if (!pick.name && !/\.(png|jpe?g|gif|webp)$/i.test(pick.file)) result = fail('invalid', '不知道要发哪个表情。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有发出去', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            result = await accounts.withPage(SITE, async (page) => await withDm(page, u.secUid, () => typeSticker(page, pick, state)), undefined, (blocked) => { state.blocked = blocked })
            break
          } catch (error) {
            const retry = !state.clicked && !state.blocked && attempt < 3 && (error?.code === 'BUSY' || error?.kind === 'unavailable')
            if (!retry) { result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre'); break }
            await sleep(5000)
          }
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked ? fail('unknown', '页面没给出明确结果，不确定表情发出去没有', { sent: true }) : fail('unavailable', '页面没有给出结果，表情没发', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'sticker', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return remember(key, result)
  }

  async function typeDm(page, text, state) {
    // 网关 30 秒就判结果不明：打开会话已经用掉太多时间就别按回车了，确定没发、交给降级
    if (state.deadline && now() > state.deadline - 8000) return fail('timeout', '打开私信太慢了，这次没敢发', { stage: 'pre' })
    await page.evaluate(DM_SCRIPTS.clear)
    await page.click(DM_EDITOR)
    await page.insertText(text)
    const typed = normEditor(String((await page.evaluate(DM_SCRIPTS.read)) ?? '').replace(/[\u200b\ufeff]/g, ''))
    if (state.groupId && (!groupsEnabled() || await page.evaluate(groupScript('active', state.groupId)) !== state.selfId)) {
      return fail('invalid', '发送前群会话已变化，未发送', { stage: 'pre' })
    }
    if (typed !== text) {
      await page.evaluate(DM_SCRIPTS.clear)
      return fail('unavailable', '输入框里的字和要发的对不上，没敢发', { stage: 'pre' })
    }
    const startedAt = now()
    state.clicked = true
    await page.type(DM_EDITOR, '\n')
    // 发送接口先走一次 OPTIONS 预检，抄响应不可靠；改为读聊天里自己刚发的那条，拿 serverId 当回执。
    // 页面忙时回显和 id 都会晚到：没 id 的回显（serverId -1）只是本地显示，服务器没确认，继续等真 id。
    // 2026-12-24 实号：只有回显的那几条主人其实没收到，所以窗口结束仍只有回显就判结果不明。绝不重按回车
    let echoed = false
    for (let t = 0; t <= opts.dmConfirmMs && !(state.deadline && now() > state.deadline); t += opts.pollMs) {
      await sleep(opts.pollMs)
      const list = await page.evaluate(DM_SCRIPTS.messages(state.groupId))
      const mine = Array.isArray(list)
        ? list.filter((m) => isObj(m) && m.mine === true && (!state.groupId || (m.sender === state.selfId && m.conversationId === state.groupId && Number(m.at) >= startedAt)) && normEditor(String(m.text ?? '').replace(/[\u200b\ufeff]/g, '')) === text && Number(m.at) >= startedAt - 60000)
        : []
      const hit = mine.find((m) => m.id)
      if (hit) return { ok: true, receipt: { id: String(hit.id), at: now() } }
      if (mine.length) echoed = true
    }
    return fail('unknown', echoed ? '聊天里只看到本地显示，没等到平台确认' : '按了发送但聊天里没看到这条', { sent: true })
  }

  async function sendDm(intent) {
    const req = isObj(intent) ? intent : {}
    const target = isObj(req.target) ? req.target : {}
    const groupId = typeof target.chatId === 'string' && /^group:([1-9]\d{0,29})$/.exec(target.chatId)?.[1]
    if (req.origin === 'inbound-group' || String(target.chatId ?? '').trim().startsWith('group:') || target.kind === 'group') {
      if (!groupId || req.origin !== 'inbound-group' || !groupsEnabled() || !isDouyinSite(target) || target.secUid || target.sec_uid || target.url) {
        return fail('invalid', '群回复来源或目标不匹配，未发送', { stage: 'pre' })
      }
    }
    const key = cacheKey(req)
    if (key && attempts.has(key)) return cloneResult(attempts.get(key))
    const payload = isObj(req.payload) ? req.payload : {}
    // 网关等执行器 30 秒：留 3 秒余量，按回车前后都按这个截止时间收手
    const state = { clicked: false, blocked: null, deadline: now() + 27000, groupId }
    let result
    const u = groupId ? { ok: true } : parseUserTarget({ ...target, secUid: target.secUid ?? target.chatId })
    const text = normEditor(String(payload.text ?? '').replace(/\s*\n+\s*/g, ' '))
    if (!u.ok || /^\d+$/.test(u.secUid)) result = fail('invalid', u.ok ? '抖音私信要用主页 secUid，只有数字 uid 打不开主页。' : u.error, { stage: 'pre' })
    else if (!text) result = fail('invalid', '私信内容不能是空的。', { stage: 'pre' })
    else if (text.length > 500 || FORBIDDEN_CTRL.test(text)) result = fail('invalid', '私信内容太长了或含有不能用的字符。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有发出去', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        // 刚读完私信时浏览器可能还占着/没退干净（BUSY、already running）：还没点发送，等一下重试最多 3 次，不会重复发。
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            result = await accounts.withPage(SITE, async (page) => await runDm(page, u.secUid, text, state), undefined, (blocked) => { state.blocked = blocked })
            break
          } catch (error) {
            const retry = !state.clicked && !state.blocked && attempt < 3 && (error?.code === 'BUSY' || error?.kind === 'unavailable')
            if (!retry) {
              try { logger?.warn?.(`douyinWrite dm 失败：${String(error?.code || error?.kind || '')} ${String(error?.message || '').slice(0, 80)} ${String(error?.details?.cause || '').slice(0, 120)}`) } catch { /* 忽略 */ }
              result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre')
              break
            }
            await sleep(5000)
          }
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked
            ? fail('unknown', '页面没给出明确结果，不确定有没有发出去，没敢再发', { sent: true })
            : fail('unavailable', '页面没有给出结果，这次没有发出去', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'dm', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return remember(key, result)
  }

  /** 设置页「你本人的抖音号」里的 secUid（数字 uid 打不开主页，跳过）。 */
  const ownerSecUids = () => String(config.douyinOwner ?? '').split(/[\s,，]+/).filter((s) => SEC_UID_RE.test(s) && !/^\d+$/.test(s)).slice(0, 2)
  const ownerNumIds = () => String(config.douyinOwner ?? '').split(/[\s,，]+/).filter((s) => /^\d{5,25}$/.test(s))
  /**
   * 收私信（inbound 的 douyinReader）：只打开主人的会话读最近几条，陌生人的私信本来也不回。
   * 2026-12-22 实号验证：主页 → 私信 → React 消息对象（serverId / isMyMessage / createdAt）。
   */
  async function readOwnerDm(page) {
    const messages = []
    for (const sec of config.dmAutoReply === true ? ownerSecUids() : []) {
      const list = await withDm(page, sec, async () => {
        let got = []
        for (let t = 0; t <= opts.editorWaitMs && !got.length; t += opts.pollMs) {
          const raw = await page.evaluate(DM_SCRIPTS.messages())
          got = Array.isArray(raw) ? raw.filter(isObj) : []
          if (!got.length) await sleep(opts.pollMs)
        }
        return got
      })
      if (!Array.isArray(list)) continue
      // 2026-12-22 实号：主人发来的消息 isMyMessage 也是 true，靠不住；填了主人数字 uid 就按发送者判断。
      const nums = ownerNumIds()
      for (const m of list) {
        const fromSelf = nums.length && m.sender ? !nums.includes(String(m.sender)) : m.mine === true
        // 表情/图片/分享卡片没有 text：转成一句话交给回复流程（分享带视频链接，走看视频）
        const c = m.id ? douyinDmText(m) : null
        if (!c || !c.text) continue
        const item = { messageId: String(m.id), senderId: sec, chatId: sec, text: c.text, at: Number(m.at) || 0, fromSelf }
        if (c.media) item.media = { ...c.media, messageId: String(m.id), ...(m.stickerId ? { stickerId: String(m.stickerId).slice(0, 40) } : {}) }
        messages.push(item)
      }
    }
    const conversations = []
    if (groupsEnabled()) {
      try {
        await withGroupPanel(page, async () => {
          const groups = await page.evaluate(groupScript('list'))
          if (!Array.isArray(groups)) return
          for (const { id, title } of groups.slice(0, 3)) {
            const selfId = await selectGroup(page, id, true)
            if (!selfId) continue
            const list = await page.evaluate(DM_SCRIPTS.messages(id))
            const chatId = `group:${id}`, items = []
            for (const m of Array.isArray(list) ? list : []) {
              if (!m?.id || !m.sender || m.conversationId !== id) continue
              const c = douyinDmText(m)
              if (!c?.text) continue
              const item = { messageId: String(m.id), senderId: String(m.sender), senderName: m.senderName || '',
                mentionedMe: Array.isArray(m.mentionIds) && m.mentionIds.includes(selfId),
                chatId, text: c.text, at: Number(m.at) || 0, fromSelf: String(m.sender) === selfId || m.mine === true }
              if (c.media) item.media = { ...c.media, messageId: item.messageId, ...(m.stickerId ? { stickerId: String(m.stickerId).slice(0, 40) } : {}) }
              items.push(item)
            }
            if (items.length) conversations.push({ kind: 'group', title, peerId: chatId, chatId, messages: items.slice(-20) })
          }
        })
      } catch (error) {
        if (!messages.length) throw error
        log({ action: 'readGroup', kind: 'unavailable' })
      }
    }
    if (!conversations.length) return { messages }
    for (const sec of new Set(messages.map((m) => m.chatId))) {
      conversations.push({ peerId: sec, chatId: sec, messages: messages.filter((m) => m.chatId === sec) })
    }
    return { messages, conversations }
  }
  readOwnerDm.ready = () => groupsEnabled() || (config.douyin === true && config.dmAutoReply === true && ownerSecUids().length > 0)

  /** 停靠页：有顶栏私信入口，不自动播视频，也不触发已读。 */
  const PARK_URL = 'https://www.douyin.com/user/self'
  // 挂着听刚刷新过停靠页：下一次盯未读角标还没渲染，跳过
  let parkedFresh = false
  // 刷视频时页面停在视频/搜索页：先不拽回停靠页，同一页停够 30 秒（刷完了）再回
  let away = { url: '', at: 0 }
  /**
   * 盯未读：把页面停回停靠页（刚读完/发完私信时正停在会话页，不挪开会把之后的消息秒标已读），
   * 再读顶栏「消息」角标。返回未读数；没找到入口返回 -1，调用方退回定时轮询。
   * 刚跳转回停靠页时角标还没渲染（会读成 0），这次返回 -2 让调用方跳过，不拿它当基线；
   * 否则下一次读到真实未读数就误判成「来新消息」，在停靠页和会话页之间来回跳（验证码主因）。
   * 私信读写收尾都会自己回停靠页，所以不在停靠页基本就是在刷视频：等它停够 30 秒再回，别打断。
   */
  async function peekUnread(page) {
    const url = typeof page.url === 'function' ? String(page.url() || '') : ''
    if (url !== PARK_URL || parkedFresh) {
      parkedFresh = false
      if (url !== PARK_URL) {
        if (away.url !== url) away = { url, at: now() }
        if (now() - away.at < 30000) return -2
        away = { url: '', at: 0 }
        await page.goto(PARK_URL)
      }
      return -2
    }
    const n = Number(await page.evaluate(DM_SCRIPTS.unread))
    return Number.isFinite(n) ? n : -1
  }
  peekUnread.ready = () => readOwnerDm.ready()
  /**
   * 挂着听（inbound 每次盯未读时顺手调用）：在受管浏览器上装 WS 监听，返回会实时更新的信号对象
   * { alive, open, sockets, openedAt, lastHeartbeatAt, lastSignalAt, signals, on(fn) }；
   * 浏览器不支持就返回 null，调用方照旧只靠角标。设置里关了「挂着听私信」也返回 null。
   * 装上之前已经连好的 WS 看不到，所以第一次装上时刷新一次停靠页，让页面重新连。
   */
  async function listenDm(page) {
    if (typeof page.watchWs !== 'function') return null
    const w = await page.watchWs(IM_WS)
    if (w && !w.openedAt && !w.reloaded && typeof page.goto === 'function') {
      w.reloaded = true
      await page.goto(PARK_URL)
      parkedFresh = true
    }
    return w || null
  }
  peekUnread.listen = listenDm

  /* ───────────── 收藏表情：主人会话里悬停那条表情 → 菜单「添加到表情」（网页入口未实号核对） ───────────── */

  const STICKER_SCRIPTS = Object.freeze({
    // 按 serverId 找到那条表情消息并打标；返回 'ok' / 'not-sticker' / ''（没找到）
    mark: (id) => `(() => {
      for (const n of document.querySelectorAll('div')) {
        const k = Object.keys(n).find((x) => x.startsWith('__reactFiber$')); if (!k) continue
        let m = null
        for (let f = n[k], j = 0; f && j < 3 && !m; f = f.return, j++) { const v = f.memoizedProps && f.memoizedProps.message; if (v && typeof v === 'object' && 'isMyMessage' in v) m = v }
        if (!m || String(m.serverId ?? '') !== ${JSON.stringify(String(id))}) continue
        const pc = m.parsedContent || {}, awe = Number(pc.aweType ?? pc.awe_type) || 0
        const box = n.querySelector('[class*="MessageItemEmoji"]')
        if (!(Number(m.type) === 5 || (awe >= 500 && awe < 600) || box)) return 'not-sticker'
        document.querySelectorAll('[data-fish-sticker]').forEach((e) => e.removeAttribute('data-fish-sticker'))
        ;(box || n.querySelector('img') || n).setAttribute('data-fish-sticker', '1')
        return 'ok'
      }
      return ''
    })()`,
    // 悬停后弹出的菜单里找「添加到表情」一类的项；已经收藏过返回 'already'
    menu: `(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 }
      const items = [...document.querySelectorAll('div,span,li,button')].filter((e) => e.children.length <= 2 && vis(e))
      const text = (e) => (e.innerText || '').trim()
      if (items.some((e) => /^(已添加|已收藏|取消收藏)$/.test(text(e)))) return 'already'
      const hit = items.find((e) => /^(添加到表情|添加表情|收藏表情|添加到表情包|收藏)$/.test(text(e)))
      if (!hit) return ''
      document.querySelectorAll('[data-fish-collect]').forEach((e) => e.removeAttribute('data-fish-collect'))
      hit.setAttribute('data-fish-collect', '1')
      return 'ok'
    })()`,
    toast: `(() => /(已添加|添加成功|收藏成功|已收藏)/.test(document.body ? document.body.innerText.slice(-4000) : ''))()`,
  })

  async function runCollect(page, secUid, messageId, state) {
    if (typeof page.hover !== 'function') return fail('unavailable', '浏览器不支持悬停，表情菜单打不开', { stage: 'pre' })
    const bad = await openDm(page, secUid)
    if (bad) return bad
    let found = ''
    for (let t = 0; t <= opts.editorWaitMs && !found; t += opts.pollMs) {
      found = String((await page.evaluate(STICKER_SCRIPTS.mark(messageId))) || '')
      if (!found) await sleep(opts.pollMs)
    }
    if (found === 'not-sticker') return fail('invalid', '这条不是表情，没法收藏', { stage: 'pre' })
    if (found !== 'ok') return fail('missing-entry', '会话里没找到这条表情，可能太早了已经翻不到', { stage: 'pre' })
    let menu = ''
    for (let i = 0; i < 3 && !menu; i++) {
      await page.hover('[data-fish-sticker="1"]')
      await sleep(opts.panelWaitMs)
      menu = String((await page.evaluate(STICKER_SCRIPTS.menu)) || '')
    }
    if (menu === 'already') return { ok: true, receipt: { id: `sticker:${messageId}`, at: now() }, already: true }
    if (menu !== 'ok') return fail('missing-entry', '表情上没找到「添加到表情」，网页版可能不支持收藏', { stage: 'pre' })
    const resp = typeof page.waitForResponse === 'function'
      ? page.waitForResponse('sticker/collect', { timeoutMs: opts.confirmTimeoutMs }).catch(() => null)
      : Promise.resolve(null)
    state.clicked = true
    await page.click('[data-fish-collect="1"]')
    const r = await resp
    const code = r && isObj(r.body) ? Number(r.body.status_code) : NaN
    if (r && r.ok && r.method !== 'OPTIONS' && code === 0) return { ok: true, receipt: { id: `sticker:${messageId}`, at: now() } }
    if (r && r.ok && Number.isFinite(code) && code !== 0) {
      return fail('unknown', `点了收藏，平台回了错误码 ${code}，不确定收没收上，没敢再点`, { sent: true })
    }
    if ((await page.evaluate(STICKER_SCRIPTS.toast)) === true) return { ok: true, receipt: { id: `sticker:${messageId}`, at: now() } }
    return fail('unknown', '点了收藏但没看到结果，不确定收没收上，没敢再点', { sent: true })
  }

  /**
   * 把主人会话里的一条表情收藏到自己的表情里。只做一次：点过就不重试，同一条消息记住结果不再碰页面。
   * intent: { target:{ chatId|secUid }, payload:{ messageId }, idempotencyKey? }
   */
  async function collectSticker(intent) {
    const req = isObj(intent) ? intent : {}
    const target = isObj(req.target) ? req.target : {}
    const payload = isObj(req.payload) ? req.payload : {}
    const messageId = String(payload.messageId ?? '').trim()
    const u = parseUserTarget({ ...target, secUid: target.secUid ?? target.chatId })
    // 去重按消息号：同一条表情不管从哪个入口触发都只点一次
    const key = messageId ? `s:${messageId}` : ''
    if (key && attempts.has(key)) return cloneResult(attempts.get(key))
    const state = { clicked: false, blocked: null }
    let result
    if (!u.ok || /^\d+$/.test(u.secUid)) result = fail('invalid', '收藏表情要用会话对方主页的 secUid。', { stage: 'pre' })
    else if (!/^[0-9A-Za-z_-]{1,40}$/.test(messageId)) result = fail('invalid', '不知道要收藏哪条表情。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有收藏', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        // 和私信一样：还没点收藏时浏览器忙（刚读完私信）就等一下再试；点过之后绝不重试
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            result = await accounts.withPage(SITE, async (page) => await runCollect(page, u.secUid, messageId, state), undefined, (blocked) => { state.blocked = blocked })
            break
          } catch (error) {
            const retry = !state.clicked && !state.blocked && attempt < 3 && (error?.code === 'BUSY' || error?.kind === 'unavailable')
            if (!retry) {
              result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre')
              break
            }
            await sleep(5000)
          }
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked
            ? fail('unknown', '页面没给出明确结果，不确定收没收上，没敢再点', { sent: true })
            : fail('unavailable', '页面没有给出结果，这次没有收藏', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'collectSticker', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return remember(key, result)
  }

  /* ───── 评论区表情包：视频页评论里找到那张贴纸 → 悬停菜单「添加到表情」；没有入口就在页面里调收藏接口 ───── */

  const COMMENT_STICKER_SCRIPTS = Object.freeze({
    // 评论区里按贴纸 uri 找图并打标；返回 true/false
    mark: (uri) => `(() => {
      const key = ${JSON.stringify(String(uri).split('/').pop() || '')}
      if (!key) return false
      const img = [...document.querySelectorAll('[data-e2e="comment-item"] img')].find((e) => String(e.currentSrc || e.src || '').includes(key))
      if (!img) return false
      document.querySelectorAll('[data-fish-sticker]').forEach((e) => e.removeAttribute('data-fish-sticker'))
      img.setAttribute('data-fish-sticker', '1')
      return true
    })()`,
    // 视频页上光秃秃的「收藏」「已收藏」是视频收藏按钮，这里只认带「表情」字样的菜单项，免得点错成收藏视频
    menu: `(() => {
      const vis = (e) => { const r = e.getBoundingClientRect(); return r.width > 4 && r.height > 4 }
      const items = [...document.querySelectorAll('div,span,li,button')].filter((e) => e.children.length <= 2 && vis(e))
      const text = (e) => (e.innerText || '').trim()
      if (items.some((e) => /^(已添加到表情|已添加表情|已收藏表情)$/.test(text(e)))) return 'already'
      const hit = items.find((e) => /^(添加到表情|添加表情|收藏表情|添加到表情包)$/.test(text(e)))
      if (!hit) return ''
      document.querySelectorAll('[data-fish-collect]').forEach((e) => e.removeAttribute('data-fish-collect'))
      hit.setAttribute('data-fish-collect', '1')
      return 'ok'
    })()`,
    toast: `(() => /(已添加到表情|添加表情成功|表情已添加|表情收藏成功)/.test(document.body ? document.body.innerText.slice(-4000) : ''))()`,
    // 收藏接口（参数照 CialloJS/douyin.ts stickerCollect）：页内 fetch 自动带 cookie 和页面签名
    api: (id, uri, url) => `(async () => {
      const q = new URLSearchParams({ device_platform: 'webapp', aid: '6383', channel: 'channel_pc_web', action: '0', sticker_ids: '[' + ${JSON.stringify(id)} + ']', sticker_uri: ${JSON.stringify(uri)}, sticker_url: ${JSON.stringify(url)}, resource_id: '0', sticker_type: '0' })
      try {
        const r = await Promise.race([
          fetch('/aweme/v1/web/im/resource/sticker/collect/?' + q, { method: 'POST', credentials: 'include', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: '{}' }).then(async (x) => ({ ok: x.ok, text: await x.text() })),
          new Promise((res) => setTimeout(() => res({ ok: false, text: '', timeout: true }), 12000)),
        ])
        let code = null
        try { code = Number(JSON.parse(r.text).status_code) } catch (e) {}
        return { ok: !!r.ok, code, timeout: !!r.timeout }
      } catch (e) { return { ok: false, code: null } }
    })()`,
  })

  async function runCommentCollect(page, awemeId, sticker, state) {
    await page.goto(videoUrl(awemeId))
    const guard = classifyGuard((await snap(page, { awemeId, action: 'like' })).guard, 'pre')
    if (guard) return guard
    let found = false
    if (sticker.uri && typeof page.hover === 'function') {
      for (let t = 0; t <= opts.editorWaitMs && !found; t += opts.pollMs) {
        found = (await page.evaluate(COMMENT_STICKER_SCRIPTS.mark(sticker.uri))) === true
        if (!found) await sleep(opts.pollMs)
      }
    }
    let menu = ''
    for (let i = 0; found && i < 2 && !menu; i++) {
      await page.hover('[data-fish-sticker="1"]')
      await sleep(opts.panelWaitMs)
      menu = String((await page.evaluate(COMMENT_STICKER_SCRIPTS.menu)) || '')
    }
    const receipt = () => ({ id: `sticker:${sticker.id}`, at: now() })
    if (menu === 'already') return { ok: true, receipt: receipt(), already: true }
    if (menu === 'ok') {
      const resp = typeof page.waitForResponse === 'function'
        ? page.waitForResponse('sticker/collect', { timeoutMs: opts.confirmTimeoutMs }).catch(() => null)
        : Promise.resolve(null)
      state.clicked = true
      await page.click('[data-fish-collect="1"]')
      const r = await resp
      const code = r && isObj(r.body) ? Number(r.body.status_code) : NaN
      if (r && r.ok && r.method !== 'OPTIONS' && code === 0) return { ok: true, receipt: receipt(), route: 'menu' }
      if ((await page.evaluate(COMMENT_STICKER_SCRIPTS.toast)) === true) return { ok: true, receipt: receipt(), route: 'menu' }
      return fail('unknown', '点了收藏但没看到结果，不确定收没收上，没敢再点', { sent: true })
    }
    // 网页评论区没找到收藏入口：用页面自己的登录态调收藏接口（和网页表情面板同一个接口）
    state.clicked = true
    const r = await page.evaluate(COMMENT_STICKER_SCRIPTS.api(sticker.id, sticker.uri || '', sticker.url || ''))
    if (isObj(r) && r.ok && r.code === 0) return { ok: true, receipt: receipt(), route: 'api' }
    return fail('unknown', isObj(r) && Number.isFinite(r.code) ? `收藏接口回了错误码 ${r.code}，不确定收没收上，没敢再试` : '调了收藏接口但没拿到结果，不确定收没收上，没敢再试', { sent: true })
  }

  /**
   * 把刷视频时评论区里看到的表情包收藏到自己的表情里。规则同 collectSticker：一次不重试，按贴纸 id 去重。
   * intent: { target:{ videoId|awemeId|url }, payload:{ sticker:{ id, uri?, url } } }
   */
  async function collectCommentSticker(intent) {
    const req = isObj(intent) ? intent : {}
    const target = isObj(req.target) ? req.target : {}
    const s = isObj(req.payload) && isObj(req.payload.sticker) ? req.payload.sticker : {}
    const sticker = { id: String(s.id ?? '').trim(), uri: typeof s.uri === 'string' ? s.uri.slice(0, 200) : '', url: typeof s.url === 'string' && /^https:\/\//.test(s.url) ? s.url.slice(0, 1000) : '' }
    const key = /^\d{1,30}$/.test(sticker.id) ? `s:${sticker.id}` : ''
    if (key && attempts.has(key)) return cloneResult(attempts.get(key))
    const v = parseVideoTarget({ site: 'douyin', awemeId: target.videoId ?? target.awemeId, url: target.url })
    const state = { clicked: false, blocked: null }
    let result
    if (!key) result = fail('invalid', '不知道要收藏哪个表情包。', { stage: 'pre' })
    else if (!v.ok) result = fail('invalid', '不是抖音视频，找不到那条评论。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有收藏', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        try {
          result = await accounts.withPage(SITE, async (page) => await runCommentCollect(page, v.awemeId, sticker, state), undefined, (blocked) => { state.blocked = blocked })
        } catch (error) {
          result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre')
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked
            ? fail('unknown', '页面没给出明确结果，不确定收没收上，没敢再点', { sent: true })
            : fail('unavailable', '页面没有给出结果，这次没有收藏', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'collectCommentSticker', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return remember(key, result)
  }

  /* ───────────── 分享卡片：视频页「分享」面板直接发给主人，对方收到的是视频卡片 ───────────── */

  async function runShare(page, awemeId, secUid, state) {
    if (typeof page.hover !== 'function') return fail('unavailable', '浏览器不支持悬停，分享面板打不开', { stage: 'pre' })
    await page.goto(videoUrl(awemeId))
    let icon = false
    for (let t = 0; t <= opts.openWaitMs && !icon; t += opts.pollMs) {
      icon = (await page.evaluate(SHARE_SCRIPTS.icon)) === true
      if (!icon) await sleep(opts.pollMs)
    }
    if (!icon) return fail('missing-entry', '视频页上没找到分享按钮，可能视频下架了或者页面改版了', { stage: 'pre' })
    let mark = ''
    // 第一次悬停有时不生效（组件还在懒加载），多试几次
    for (let i = 0; i < 4 && !mark; i++) {
      await page.hover(SHARE_ICON)
      await sleep(opts.panelWaitMs)
      mark = String((await page.evaluate(SHARE_SCRIPTS.mark(secUid))) || '')
    }
    if (!mark) return fail('missing-entry', '分享面板里没找到你，可能最近没跟这个号聊过天', { stage: 'pre' })
    if (mark === '捎句话') return { ok: true, receipt: { id: `share:${awemeId}`, at: now() }, already: true }
    const resp = typeof page.waitForResponse === 'function'
      ? page.waitForResponse('/v1/message/send', { timeoutMs: opts.confirmTimeoutMs }).catch(() => null)
      : Promise.resolve(null)
    state.clicked = true
    await page.click('[data-fish-share="1"]')
    const r = await resp
    let flipped = false
    for (let t = 0; t <= opts.confirmTimeoutMs && !flipped; t += opts.pollMs) {
      flipped = (await page.evaluate(SHARE_SCRIPTS.state)) === '捎句话'
      if (!flipped) await sleep(opts.pollMs)
    }
    if ((r && r.ok && r.method !== 'OPTIONS') || flipped) return { ok: true, receipt: { id: `share:${awemeId}:${now()}`, at: now() } }
    return fail('unknown', '点了分享但没看到发出去的迹象，不确定发没发，没敢再点', { sent: true })
  }

  /** 把抖音视频用分享面板发给某人（对方收到视频卡片）。intent.payload 要有 videoId 或抖音视频链接。 */
  async function shareVideo(intent) {
    const req = isObj(intent) ? intent : {}
    const key = cacheKey(req)
    if (key && attempts.has(`v:${key}`)) return cloneResult(attempts.get(`v:${key}`))
    const target = isObj(req.target) ? req.target : {}
    const payload = isObj(req.payload) ? req.payload : {}
    const state = { clicked: false, blocked: null }
    let result
    const u = parseUserTarget({ ...target, secUid: target.secUid ?? target.chatId })
    const v = parseVideoTarget({ site: 'douyin', awemeId: payload.videoId, url: payload.url })
    if (!u.ok || /^\d+$/.test(u.secUid)) result = fail('invalid', '分享要用对方主页的 secUid。', { stage: 'pre' })
    else if (!v.ok) result = fail('invalid', '不是抖音视频，分享面板发不了。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有发出去', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        for (let attempt = 1; attempt <= 3; attempt++) {
          try {
            result = await accounts.withPage(SITE, async (page) => await runShare(page, v.awemeId, u.secUid, state), undefined, (blocked) => { state.blocked = blocked })
            break
          } catch (error) {
            const retry = !state.clicked && !state.blocked && attempt < 3 && (error?.code === 'BUSY' || error?.kind === 'unavailable')
            if (!retry) {
              result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre')
              break
            }
            await sleep(5000)
          }
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked
            ? fail('unknown', '页面没给出明确结果，不确定有没有发出去，没敢再发', { sent: true })
            : fail('unavailable', '页面没有给出结果，这次没有发出去', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'shareVideo', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return key ? remember(`v:${key}`, result) : result
  }

  /* ───── 分享评论：视频页找到那条评论 → 点它的「分享」→ 面板里按 secUid 认出主人那行 → 点「分享」（面板未实号核对） ───── */

  async function runCommentShare(page, awemeId, comment, secUid, state) {
    await page.goto(videoUrl(awemeId))
    const guard = classifyGuard((await snap(page, { awemeId, action: 'like' })).guard, 'pre')
    if (guard) return guard
    let found = ''
    for (let t = 0; t <= opts.editorWaitMs && found !== 'ok'; t += opts.pollMs) {
      found = String((await page.evaluate(COMMENT_SHARE_SCRIPTS.mark(comment.cid, comment.probe))) || '')
      if (found === 'no-button') break
      if (found !== 'ok') await sleep(opts.pollMs)
    }
    if (found === 'no-button') return fail('missing-entry', '那条评论底下没有「分享」，网页版可能不支持', { stage: 'pre' })
    if (found !== 'ok') return fail('missing-entry', '评论区里没翻到那条评论', { stage: 'pre' })
    await page.click('[data-fish-cshare="1"]')
    let mark = ''
    for (let t = 0; t <= opts.openWaitMs && !mark; t += opts.pollMs) {
      await sleep(Math.max(opts.pollMs, opts.panelWaitMs))
      mark = String((await page.evaluate(SHARE_SCRIPTS.mark(secUid))) || '')
    }
    if (!mark) return fail('missing-entry', '评论的分享面板里没找到你，可能面板长得不一样或者最近没聊过', { stage: 'pre' })
    if (mark === '捎句话') return { ok: true, receipt: { id: `cshare:${comment.cid || awemeId}`, at: now() }, already: true }
    const resp = typeof page.waitForResponse === 'function'
      ? page.waitForResponse('/v1/message/send', { timeoutMs: opts.confirmTimeoutMs }).catch(() => null)
      : Promise.resolve(null)
    state.clicked = true
    await page.click('[data-fish-share="1"]')
    const r = await resp
    let flipped = false
    for (let t = 0; t <= opts.confirmTimeoutMs && !flipped; t += opts.pollMs) {
      flipped = (await page.evaluate(SHARE_SCRIPTS.state)) === '捎句话'
      if (!flipped) await sleep(opts.pollMs)
    }
    if ((r && r.ok && r.method !== 'OPTIONS') || flipped) return { ok: true, receipt: { id: `cshare:${comment.cid || awemeId}:${now()}`, at: now() } }
    return fail('unknown', '点了分享评论但没看到发出去的迹象，不确定发没发，没敢再点', { sent: true })
  }

  /**
   * 把视频底下的一条评论用评论自己的分享面板发给某人（对方收到「分享 @某某 的评论」卡片）。
   * intent: { target:{ chatId|secUid }, payload:{ videoId|url, cid?, commentText } }；只点一次，同 key 不重发。
   */
  async function shareComment(intent) {
    const req = isObj(intent) ? intent : {}
    const key = cacheKey(req)
    if (key && attempts.has(`c:${key}`)) return cloneResult(attempts.get(`c:${key}`))
    const target = isObj(req.target) ? req.target : {}
    const payload = isObj(req.payload) ? req.payload : {}
    const state = { clicked: false, blocked: null }
    const u = parseUserTarget({ ...target, secUid: target.secUid ?? target.chatId })
    const v = parseVideoTarget({ site: 'douyin', awemeId: payload.videoId, url: payload.url })
    const cid = /^\d{5,30}$/.test(String(payload.cid ?? '')) ? String(payload.cid) : ''
    // 原文兜底找评论：去掉 [捂脸] 这类表情码（页面上是图片），取前 20 个字
    const probe = String(payload.commentText ?? '').replace(/\[[^\]]{1,8}\]/g, '').replace(/\s+/g, '').slice(0, 20)
    let result
    if (!u.ok || /^\d+$/.test(u.secUid)) result = fail('invalid', '分享要用对方主页的 secUid。', { stage: 'pre' })
    else if (!v.ok) result = fail('invalid', '不是抖音视频，找不到那条评论。', { stage: 'pre' })
    else if (!cid && probe.length < 4) result = fail('invalid', '不知道要分享哪条评论。', { stage: 'pre' })
    else {
      const accounts = getAccounts()
      if (!accounts) result = fail('unavailable', '浏览器账号服务还没准备好，这次没有发出去', { detail: 'no-platform-accounts', stage: 'pre' })
      else {
        try {
          result = await accounts.withPage(SITE, async (page) => await runCommentShare(page, v.awemeId, { cid, probe }, u.secUid, state), undefined, (blocked) => { state.blocked = blocked })
        } catch (error) {
          result = classifyThrown(error, { blocked: state.blocked, clicked: state.clicked }, state.clicked ? 'post' : 'pre')
        }
        if (!isObj(result) || typeof result.ok !== 'boolean') {
          result = state.clicked
            ? fail('unknown', '页面没给出明确结果，不确定有没有发出去，没敢再发', { sent: true })
            : fail('unavailable', '页面没有给出结果，这次没有发出去', { detail: 'bad-result', stage: 'pre' })
        }
      }
    }
    log({ action: 'shareComment', kind: result.ok ? 'ok' : result.kind, code: result.ok ? 'OK' : result.code })
    return key ? remember(`c:${key}`, result) : result
  }

  return {
    site: 'douyin',
    // 与骨架一致：只列支持的写动作；coin/danmaku 永不出现（哪怕实验全开）
    actions: ALL_ACTIONS.filter((a) => !UNSUPPORTED_ACTIONS.includes(a)),
    experimental: Object.freeze({ ...experimental }),
    executors,
    probe,
    readMentions,
    draftReply,
    sendDm,
    sendSticker,
    shareVideo,
    shareComment,
    readOwnerDm,
    peekUnread,
    collectSticker,
    collectCommentSticker,
  }
}
