/**
 * B 站手机 App 通道（2026-12-25 实号验证）：主人用 B 站 App 扫一次码，换来 App 的 access_key，
 * 存在插件数据目录 bili-app.json（约 180 天有效）。网页私信发不了视频卡片（只收文字/图片），
 * App 的 gRPC SendMsg 能发 msg_type 7 真卡片；点赞、投币也走 App 接口。
 *
 * - 扫码：TV 端 auth_code → 面板显示二维码 → poll 拿 access_token。
 * - REST：参数加 appkey/access_key/ts，按键排序 urlencode，sign = md5(query + appsec)。
 * - gRPC：http2 连 grpc.biliapi.net，头里带 identify_v1 access_key、buvid、x-bili-ticket、x-bili-device-bin。
 * 结果三态：发送前就失败、或平台明确拒绝 → definitelyNotSent（调用方可以改走网页）；连上后断了 → 不确定，不重发。
 */
import { createHash, createHmac, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import http2 from 'node:http2'
import { registerSecretValue } from '../notify/redact.mjs'
import { qrPngDataUrl } from '../core/qr.mjs'

// 扫码换来的 access_key 跟这对 appkey 绑定，签名必须用同一对（2026-12-25 实测）
export const APP_KEY = 'bca7e84c2d947ac6'
const APP_SEC = '60698ba2f68e01ce44738920a0ffe768'
const APP_UA = 'Mozilla/5.0 BiliDroid/9.8.0 (bbcallen@gmail.com)'
const WEB_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36'
const FILE = 'bili-app.json'
/** 这些码说明 App 凭据失效了：标记作废、提醒主人重扫，这次改走网页。 */
const AUTH_CODES = new Set([-101, -2, -658, -663, -400, -401, -403])
const TICKET_TTL = 2.5 * 24 * 3600_000
const BIND_TTL = 170_000
const DAY = 24 * 3600_000

export function appSign(params, appsec = APP_SEC) {
  const q = Object.keys(params).sort().map((k) => `${encodeURIComponent(k)}=${encodeURIComponent(params[k])}`).join('&')
  return `${q}&sign=${createHash('md5').update(q + appsec).digest('hex')}`
}

// ── 极简 protobuf：只写 varint 与字符串字段 ─────────────────────────────────
const varint = (n) => { let v = BigInt(n); const o = []; while (v >= 0x80n) { o.push(Number(v & 0x7fn) | 0x80); v >>= 7n } o.push(Number(v)); return Buffer.from(o) }
const tag = (f, w) => varint((BigInt(f) << 3n) | BigInt(w))
const pbInt = (f, n) => Buffer.concat([tag(f, 0), varint(n)])
const pbStr = (f, s) => { const b = Buffer.isBuffer(s) ? s : Buffer.from(String(s), 'utf8'); return Buffer.concat([tag(f, 2), varint(b.length), b]) }

export function deviceBin(buvid) {
  return Buffer.concat([pbInt(1, 1), pbInt(2, 9080300), pbStr(3, buvid), pbStr(4, 'android'), pbStr(5, 'android'), pbStr(7, 'bili'),
    pbStr(8, 'Android'), pbStr(9, 'generic'), pbStr(10, '13'), pbStr(13, '9.8.0'), pbInt(15, 0)]).toString('base64').replace(/=+$/, '')
}

/** SendMsg 请求体（带 5 字节 gRPC 帧头）。 */
export function sendMsgFrame({ sender, receiver, msgType, content, devId, now }) {
  const msg = Buffer.concat([pbInt(1, sender), pbInt(2, 1), pbInt(3, receiver), pbInt(4, now), pbInt(5, msgType), pbStr(6, content), pbInt(16, 1)])
  const body = Buffer.concat([pbStr(1, msg), pbStr(5, devId)])
  const frame = Buffer.alloc(5 + body.length)
  frame.writeUInt32BE(body.length, 1)
  body.copy(frame, 5)
  return frame
}

/** 回包第 1 个字段（msg_key）；读不出来返回 ''。 */
function msgKeyOf(buf) {
  if (!buf || buf.length < 7 || buf[5] !== 0x08) return ''
  let v = 0n, shift = 0n
  for (let i = 6; i < buf.length && i < 16; i++) { v |= BigInt(buf[i] & 0x7f) << shift; if (!(buf[i] & 0x80)) return String(v); shift += 7n }
  return ''
}

/**
 * @param {{ dir: () => string|null, fetch?: Function, now?: () => number, logger?: any, grpc?: Function }} deps
 */
export function createBiliApp(deps = {}) {
  const fetchFn = deps.fetch || globalThis.fetch
  const now = () => Number(deps.now?.() ?? Date.now())
  let cred = undefined // undefined = 还没读过文件
  let broken = ''
  let buvid = ''
  let ticket = { value: '', at: 0 }
  const binds = new Map()

  function fileOf() { const d = deps.dir?.(); return d ? join(d, FILE) : '' }
  function load() {
    if (cred !== undefined) return cred
    cred = null
    const f = fileOf()
    if (!f) return cred
    try {
      const j = JSON.parse(readFileSync(f, 'utf8'))
      if (j && typeof j.accessKey === 'string' && /^\d+$/.test(String(j.mid))) {
        cred = { ...j, mid: String(j.mid) }
        registerSecretValue(cred.accessKey)
        if (cred.refreshToken) registerSecretValue(String(cred.refreshToken))
      }
    } catch { cred = null }
    return cred
  }
  function save(next) {
    const f = fileOf()
    if (!f) throw new Error('没有插件数据目录，存不了 App 凭据')
    writeFileSync(f + '.tmp', JSON.stringify(next, null, 2))
    renameSync(f + '.tmp', f)
    registerSecretValue(next.accessKey)
    if (next.refreshToken) registerSecretValue(String(next.refreshToken))
    cred = next
    broken = ''
  }

  /** 可用 = 有凭据、没过期、没被平台判失效；mid 给了就还要对上号。 */
  function usable(mid) {
    const c = load()
    if (!c || broken || Number(c.expiresAt) <= now()) return false
    return !mid || String(mid) === c.mid
  }
  function info() {
    const c = load()
    return { bound: !!c, usable: usable(), mid: c?.mid || '', expiresAt: Number(c?.expiresAt) || 0, broken }
  }
  function markBroken(code) {
    if (broken) return
    broken = `B 站 App 凭据失效（${code}）`
    try { deps.logger?.warn?.(`鱼游记：${broken}，B 站读写先停下，等主人在面板重新绑定 B 站 App`) } catch { /* 忽略 */ }
  }
  /** 给定时器：快过期或失效时要提醒主人的话（dedupeKey 保证一件事只提醒一次）。 */
  function notice() {
    const c = load()
    if (!c) return null
    if (broken) return { key: `bili-app-broken-${c.at}`, text: '大肥鱼的 B 站 App 绑定失效了，B 站的点赞、评论、私信这些先都停了。到鱼游记面板「账号管理」点「绑定 B 站 App」重新扫一下就好。' }
    const left = Number(c.expiresAt) - now()
    if (left < 7 * DAY) return { key: `bili-app-expire-${c.expiresAt}`, text: `大肥鱼的 B 站 App 绑定${left > 0 ? `还有 ${Math.max(1, Math.round(left / DAY))} 天到期` : '已经到期了'}，到期后 B 站这边就都用不了了。有空到鱼游记面板「账号管理」点「绑定 B 站 App」重新扫一下。` }
    return null
  }

  async function signedFetch(url, params, method = 'GET', withKey = true) {
    const c = load()
    const p = { ...params, appkey: APP_KEY, ts: Math.floor(now() / 1000) }
    if (withKey) p.access_key = c?.accessKey || ''
    const body = appSign(p)
    const res = method === 'GET'
      ? await fetchFn(`${url}?${body}`, { headers: { 'user-agent': APP_UA }, signal: AbortSignal.timeout(15000) })
      : await fetchFn(url, { method: 'POST', headers: { 'user-agent': APP_UA, 'content-type': 'application/x-www-form-urlencoded' }, body, signal: AbortSignal.timeout(15000) })
    return await res.json()
  }

  /** App 签名的 REST 请求；返回平台 JSON，网络错误照常抛。鉴权失效码会把凭据标成作废。 */
  async function request(url, params = {}, { method = 'GET' } = {}) {
    const j = await signedFetch(url, params, method)
    if (j && AUTH_CODES.has(Number(j.code)) && Number(j.code) !== -400) markBroken(j.code)
    return j
  }

  async function ensureBuvid() {
    if (buvid) return buvid
    const j = await (await fetchFn('https://api.bilibili.com/x/frontend/finger/spi', { headers: { 'user-agent': WEB_UA }, signal: AbortSignal.timeout(15000) })).json()
    buvid = String(j?.data?.b_3 || '')
    return buvid
  }
  async function ensureTicket() {
    if (ticket.value && now() - ticket.at < TICKET_TTL) return ticket.value
    const ts = Math.floor(now() / 1000)
    const hex = createHmac('sha256', 'XgwSnGZ1p').update('ts' + ts).digest('hex')
    const j = await (await fetchFn(`https://api.bilibili.com/bapis/bilibili.api.ticket.v1.Ticket/GenWebTicket?key_id=ec02&hexsign=${hex}&context%5Bts%5D=${ts}&csrf=`, { method: 'POST', headers: { 'user-agent': WEB_UA }, signal: AbortSignal.timeout(15000) })).json()
    ticket = { value: String(j?.data?.ticket || ''), at: now() }
    return ticket.value
  }

  /** 真发 gRPC；返回 { stage:'connect'|'sent', grpcStatus, biliCode, message, body }。 */
  function grpcCall(headers, frame) {
    if (deps.grpc) return deps.grpc(headers, frame)
    return new Promise((resolve) => {
      let stage = 'connect'
      let done = false
      const client = http2.connect('https://grpc.biliapi.net')
      const finish = (out) => { if (done) return; done = true; clearTimeout(timer); try { client.close() } catch { /* 忽略 */ } resolve(out) }
      const timer = setTimeout(() => { finish({ stage, error: '超时' }); try { client.destroy() } catch { /* 忽略 */ } }, 20000)
      client.on('error', (e) => finish({ stage, error: e.message }))
      client.on('connect', () => {
        stage = 'sent'
        const s = client.request({ ':method': 'POST', ':path': '/bilibili.im.interface.v1.ImInterface/SendMsg', ...headers })
        const chunks = []
        let head = {}
        s.on('response', (h) => { head = h })
        s.on('data', (c) => chunks.push(c))
        s.on('trailers', (h) => { head = { ...head, ...h } })
        s.on('end', () => finish({ stage, grpcStatus: head['grpc-status'], biliCode: head['bili-status-code'], message: decodeURIComponent(String(head['grpc-message'] || '')), body: Buffer.concat(chunks) }))
        s.on('error', (e) => finish({ stage, error: e.message }))
        s.end(frame)
      })
    })
  }

  /**
   * 发一条私信（msgType 7 视频卡片 / 1 文字），content 是对象（会 JSON 序列化）。
   * @returns {Promise<{ok:true, receipt:{id:string, at:number}} | {ok:false, definitelyNotSent?:boolean, sent?:boolean, code:string, message:string}>}
   */
  async function sendMsg({ receiver, msgType, content }) {
    const no = (code, message) => ({ ok: false, definitelyNotSent: true, code, message })
    const c = load()
    if (!usable()) return no('NOT_CONFIGURED', 'B 站 App 还没绑定或已失效。')
    if (!/^\d{1,20}$/.test(String(receiver))) return no('INVALID_INPUT', '私信收件人不对。')
    let headers
    try {
      const b = await ensureBuvid()
      const t = await ensureTicket()
      if (!b) return no('PLATFORM_UNAVAILABLE', '拿不到 B 站设备号，这次没发。')
      headers = {
        'content-type': 'application/grpc', te: 'trailers', 'user-agent': APP_UA,
        authorization: `identify_v1 ${c.accessKey}`, 'x-bili-mid': c.mid, buvid: b, 'x-bili-ticket': t, 'x-bili-device-bin': deviceBin(b),
      }
    } catch (error) {
      return no('PLATFORM_UNAVAILABLE', `准备 B 站 App 私信时出错，这次没发：${String(error?.message || error).slice(0, 60)}`)
    }
    const frame = sendMsgFrame({ sender: c.mid, receiver: String(receiver), msgType, content: JSON.stringify(content), devId: c.devId || randomUUID().toUpperCase(), now: now() })
    const out = await grpcCall(headers, frame)
    if (out.error) {
      if (out.stage === 'connect') return no('PLATFORM_UNAVAILABLE', `连不上 B 站 App 私信服务，这次没发：${out.error}`)
      return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: 'B 站 App 私信发送时连接断了，不确定有没有发出去，先别重复发。' }
    }
    const biliCode = Number(out.biliCode ?? 0)
    if (String(out.grpcStatus) === '0' && biliCode === 0) {
      return { ok: true, receipt: { id: msgKeyOf(out.body) || `app:${now()}`, at: now() } }
    }
    if (AUTH_CODES.has(biliCode)) { markBroken(biliCode); return no('PLATFORM_LOGIN', 'B 站 App 凭据失效了，这次没发。') }
    // 平台明确回了错误码就是拒收；只有服务端内部错误说不准
    if (biliCode === -500 || biliCode === -504 || biliCode === -8888 || !Number.isFinite(biliCode)) {
      return { ok: false, sent: true, code: 'UNKNOWN_SENT', message: `B 站 App 私信回了 ${out.biliCode}，不确定有没有发出去，先别重复发。` }
    }
    return no('PLATFORM_REFUSED', `B 站 App 私信被拒（${biliCode}${out.message ? '：' + out.message.slice(0, 40) : ''}）。`)
  }

  // ── 扫码绑定（面板登录弹层复用）─────────────────────────────────────────────
  async function startBind() {
    for (const [k, v] of binds) if (now() - v.at > BIND_TTL) binds.delete(k)
    const j = await signedFetch('https://passport.bilibili.com/x/passport-tv-login/qrcode/auth_code', { local_id: 0 }, 'POST', false)
    if (Number(j?.code) !== 0 || !j?.data?.url) return { site: 'biliapp', state: 'error', message: `B 站没给绑定二维码（${j?.code}），过会儿再试。` }
    const id = 'app-' + randomBytes(12).toString('hex')
    const qr = qrPngDataUrl(j.data.url)
    binds.set(id, { authCode: String(j.data.auth_code), at: now(), qr })
    return { site: 'biliapp', state: 'pending', ticket: id, qr, message: '用大肥鱼那个 B 站号的手机 App 扫码，扫完在手机上点确认。' }
  }
  async function checkBind(id) {
    const b = binds.get(id)
    if (!b) return { ok: false, site: 'biliapp', state: 'error', ticket: id, message: '绑定会话不存在或已结束，请重新打开。' }
    const base = { site: 'biliapp', ticket: id, qr: b.qr }
    if (now() - b.at > BIND_TTL) { binds.delete(id); return { ok: false, ...base, state: 'error', message: '二维码过期了，点「重新打开」换一张。' } }
    let j
    try { j = await signedFetch('https://passport.bilibili.com/x/passport-tv-login/qrcode/poll', { auth_code: b.authCode, local_id: 0 }, 'POST', false) } catch { return { ok: true, ...base, state: 'pending', message: '网络抖了一下，继续等扫码…' } }
    const code = Number(j?.code)
    if (code === 86038) { binds.delete(id); return { ok: false, ...base, state: 'error', message: '二维码过期了，点「重新打开」换一张。' } }
    if (code === 86090) return { ok: true, ...base, state: 'pending', message: '扫到了，请在手机上点确认。' }
    if (code !== 0) return { ok: true, ...base, state: 'pending', message: '等你用手机 B 站 App 扫码…' }
    const d = j.data || {}
    const t = d.token_info || d
    const mid = String(d.mid || t.mid || '')
    if (!t.access_token || !/^\d+$/.test(mid)) { binds.delete(id); return { ok: false, ...base, state: 'error', message: 'B 站返回的登录信息不完整，请重新扫码。' } }
    const old = load()
    save({ mid, accessKey: t.access_token, refreshToken: t.refresh_token || '', appkey: APP_KEY, expiresAt: now() + Number(t.expires_in || 0) * 1000, devId: old?.devId || randomUUID().toUpperCase(), at: now() })
    binds.delete(id)
    return { ok: true, site: 'biliapp', state: 'done', ticket: id, uid: mid, message: `绑定好了（账号 ${mid}），B 站的读写都走这个号。` }
  }
  function cancelBind(id) { return binds.delete(id) }

  return { info, usable, notice, request, sendMsg, startBind, checkBind, cancelBind }
}
