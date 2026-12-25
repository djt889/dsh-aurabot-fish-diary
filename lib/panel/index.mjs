/**
 * 面板后端只读状态与受控动作 API（归属：panel，W14；D04/D05）。
 *
 * 路由经宿主 ctx.server 注册，全部 access:'panel'（非面板权限由宿主拦截）。
 * H2：每次 createPanel 生成随机写入令牌，随 boot.js 的 __FISH_BOOT__.token 下发给同源面板页；
 *     所有 POST 动作必须带 x-fish-panel-token 头（常量时间比较），缺/错一律 403，不读 body、不调服务。
 * L3：面板只给主人看：GET /fish/state 固定主人视图（忽略 viewer 查询串），panelOwner 固定按 config.owner 计算。
 * M1：面板批准与 QQ 私聊 fish_requests op=approve 共用 lib/jobs/approve.mjs 的 approveAndExecute（批准→网关执行→回结果）。
 * GET  /fish/state                 十页脱敏视图（engine: ./state.mjs）+ migrate: migrate.status()
 * GET  /fish/panel/                静态十页面板（client/，无构建、无外部资源）
 * GET  /fish/panel/{core,app,mock}.js, style.css, boot.js
 * POST /fish/actions/jobs/approve  { id }             → 批准并执行（jobs.approve → gateway.execute）
 * POST /fish/actions/jobs/reject   { id }             → jobs.reject(owner, id)
 * POST /fish/actions/shares/decide { id, accept }     → sharecenter.decide(owner, id, accept)
 * POST /fish/actions/shares/publish{ id }             → sharecenter.publish(id)
 * POST /fish/actions/notify/pause  { site, reason? }  → notify.pause(site, reason)
 * POST /fish/actions/notify/resume { site }           → notify.resume(site)
 * POST /fish/actions/migrate/dryrun {}                 → migrate.dryRun({trigger:'panel'})
 * POST /fish/actions/migrate/apply   { confirm:true, sites? } → migrate.apply（先完整备份）
 * POST /fish/actions/migrate/rollback{ confirm:true, target?:'auto'|'fish'|'surf' } → migrate.rollback
 * POST /fish/actions/login/open     { site }           → accounts.openLogin(site)（B 站返回扫码票据；抖音打开本机登录窗口）
 * POST /fish/actions/login/check    { loginId }        → accounts.checkLogin(ticket)（B 站带二维码 data:URL）
 * POST /fish/actions/login/cancel   { loginId }        → accounts.cancelLogin(ticket)
 *
 * 面板只调对应服务方法，不直接写 fish.json，不改配置文件；设置走宿主 schema 表单。
 * 上游参考：vendor/bilibili-browse-64e30a7/client/Panel.tsx、Accounts.tsx（CC BY-NC-SA 4.0，
 * 提交 64e30a7）的面板结构与账号面板协议；本实现重写为纯 ESM .mjs + 静态 HTML/CSS/JS，
 * 不引入 React/TS 构建链，交互改为"按钮 → 受控路由 → 服务方法"。
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { FishError, ERROR_CODES, messageOf } from '../core/errors.mjs'
import { newId } from '../core/ids.mjs'
import { approveAndExecute } from '../jobs/approve.mjs'
import { buildPanelState, PAGE_DEFS, redactText } from './state.mjs'
import { deepRedact } from '../notify/redact.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const CLIENT_DIR = join(HERE, '..', '..', 'client')
const MAX_BODY = 16 * 1024
const SITES = new Set(['bili', 'douyin'])

const SECURITY_HEADERS = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self'",
})

const ASSETS = Object.freeze({
  '/fish/panel/style.css': ['style.css', 'text/css; charset=utf-8'],
  '/fish/panel/core.js': ['core.js', 'text/javascript; charset=utf-8'],
  '/fish/panel/app.js': ['app.js', 'text/javascript; charset=utf-8'],
  '/fish/panel/mock.js': ['mock.js', 'text/javascript; charset=utf-8'],
})

function str(v) {
  return typeof v === 'string' ? v : v === null || v === undefined ? '' : String(v)
}

function readClient(name) {
  return readFileSync(join(CLIENT_DIR, name), 'utf8')
}

/**
 * H2：面板写入令牌（每个面板实例随机一个，值来自 core/ids.newId）。
 * 比较时长度不同也把字节逐位比完，不因提前返回泄露前缀是否匹配。
 */
function tokenEquals(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || !a || !b) return false
  const x = Buffer.from(a, 'utf8')
  const y = Buffer.from(b, 'utf8')
  let diff = x.length ^ y.length
  const n = Math.max(x.length, y.length)
  for (let i = 0; i < n; i += 1) diff |= (x[i] || 0) ^ (y[i] || 0)
  return diff === 0
}

function panelTokenOf(req) {
  const headers = req && typeof req === 'object' ? req.headers : null
  if (!headers || typeof headers !== 'object') return ''
  const raw = headers['x-fish-panel-token'] ?? headers['X-Fish-Panel-Token'] ?? headers['X-FISH-PANEL-TOKEN']
  return typeof raw === 'string' ? raw.trim() : ''
}

function fail(code, message) {
  return new FishError(code, message)
}

function errPayload(error) {
  const raw = typeof error?.code === 'string' && error.code ? error.code : ''
  const code = raw || ERROR_CODES.INTERNAL
  const msg = raw === ERROR_CODES.NOT_IMPLEMENTED ? '该服务尚未就绪，操作没有完成' : messageOf(error, '操作没有完成')
  return { ok: false, code, message: redactText(msg, 200) }
}

function writeRaw(res, status, headers, body) {
  if (res && typeof res.setHeader === 'function' && typeof res.end === 'function') {
    res.statusCode = status
    for (const [k, v] of Object.entries(headers)) res.setHeader(k, v)
    res.end(body)
    return undefined
  }
  // 惰性测试替身：返回描述对象供断言
  return { status, headers, body }
}

function sendAsset(res, type, body, status = 200) {
  return writeRaw(res, status, { ...SECURITY_HEADERS, 'content-type': type }, body)
}

function plainBody(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确')
  const proto = Object.getPrototypeOf(value)
  if (proto !== Object.prototype && proto !== null) throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确')
  return value
}

function bodyBytes(value) {
  let json
  try { json = JSON.stringify(value) } catch { throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确') }
  if (typeof json !== 'string') throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确')
  return Buffer.byteLength(json, 'utf8')
}

/**
 * R14：请求体块统一按字节归一。ArrayBuffer.isView 只覆盖 TypedArray/DataView，
 * 裸 ArrayBuffer（`for await` 从某些适配层直接给出）以前会掉进 String(chunk) 变成 "[object ArrayBuffer]"。
 */
function chunkToBuffer(chunk) {
  if (typeof chunk === 'string') return Buffer.from(chunk, 'utf8')
  if (Buffer.isBuffer(chunk)) return chunk
  if (chunk instanceof ArrayBuffer) return Buffer.from(chunk)
  if (ArrayBuffer.isView(chunk)) return Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)
  return Buffer.from(String(chunk), 'utf8')
}

function parseBodyText(raw) {
  if (!raw.trim()) return {}
  let parsed
  try { parsed = JSON.parse(raw) } catch { throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确') }
  return plainBody(parsed)
}

async function readJsonBody(req) {
  let raw = ''
  if (req && req.body !== undefined) {
    if (typeof req.body === 'string') raw = req.body
    else if (req.body && typeof req.body === 'object') {
      // N14：对象体同样 16KB 上限与 plain-object 校验，别绕过。
      if (bodyBytes(req.body) > MAX_BODY) throw fail(ERROR_CODES.INVALID_INPUT, '请求内容过长')
      return plainBody(req.body)
    } else raw = ''
  } else if (req && typeof req.json === 'function') {
    let parsed
    try { parsed = await req.json() } catch { throw fail(ERROR_CODES.INVALID_INPUT, '请求格式不正确') }
    if (bodyBytes(parsed) > MAX_BODY) throw fail(ERROR_CODES.INVALID_INPUT, '请求内容过长')
    return plainBody(parsed)
  } else if (req && typeof req === 'object' && typeof req[Symbol.asyncIterator] === 'function') {
    // 真实宿主请求体（SDK http.server 传进来的是异步可迭代对象，同 SDK host.js 的 readBody：for await (const c of req)）
    // 读体任何失败都收口成 INVALID_INPUT，不让裸异常穿透成 500。
    try {
      const chunks = []
      let size = 0
      for await (const chunk of req) {
        if (chunk === undefined || chunk === null) continue
        // N14：Uint8Array / 裸 ArrayBuffer 块按字节复制，字符串块按 UTF-8 转 Buffer；统一按字节计长。
        const buf = chunkToBuffer(chunk)
        size += buf.length
        if (size > MAX_BODY) throw fail(ERROR_CODES.INVALID_INPUT, '请求内容过长')
        chunks.push(buf)
      }
      raw = Buffer.concat(chunks).toString('utf8')
    } catch (error) {
      if (error && error.code === ERROR_CODES.INVALID_INPUT) throw error
      throw fail(ERROR_CODES.INVALID_INPUT, '请求读取失败')
    }
  } else if (req && typeof req.on === 'function') {
    raw = await new Promise((resolve, reject) => {
      const chunks = []
      let size = 0
      let done = false
      const finish = (fn, arg) => {
        if (done) return
        done = true
        try { fn(arg) } catch { /* 回调内异常不再外泄 */ }
      }
      req.on('data', (chunk) => {
        // N14：字符串块也要转 Buffer 后按字节计长，否则多字节可绕过 16KB 且 Buffer.concat 会抛。
        const buf = chunkToBuffer(chunk)
        size += buf.length
        if (size > MAX_BODY) {
          finish(reject, fail(ERROR_CODES.INVALID_INPUT, '请求内容过长'))
          return
        }
        chunks.push(buf)
      })
      req.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')))
      req.on('error', () => finish(reject, fail(ERROR_CODES.INVALID_INPUT, '请求读取失败')))
    })
  }
  if (Buffer.byteLength(raw, 'utf8') > MAX_BODY) throw fail(ERROR_CODES.INVALID_INPUT, '请求内容过长')
  return parseBodyText(raw)
}

function requireId(body, label = '编号') {
  const id = typeof body?.id === 'string' ? body.id.trim() : ''
  if (!id) throw fail(ERROR_CODES.INVALID_INPUT, `缺少${label}`)
  if (id.length > 120) throw fail(ERROR_CODES.INVALID_INPUT, `${label}过长`)
  return id
}

/**
 * L3：面板只给主人看。面板里的操作者固定按配置里的主人来算，
 * 不再看请求里自报的 req.viewer / body.viewer（那些字段可以随便伪造）。
 */
function panelOwner(req, config) {
  const userId = str(config?.owner).trim() || 'owner'
  return { owner: true, role: 'owner', userId, authority: 5, via: 'panel' }
}

function pickSite(body) {
  const site = str(body?.site).trim().toLowerCase()
  if (!SITES.has(site)) throw fail(ERROR_CODES.INVALID_INPUT, '站点只能是 bili 或 douyin')
  return site
}

/**
 * 登录会话 id：B 站为 SDK 生成的随机 UUID（只是会话键，不是凭据），抖音固定 'douyin'。
 * 字段名用 loginId：deepRedact 会把任何名为 ticket 的字段整体打码。
 */
function pickTicket(body) {
  const ticket = str(body?.loginId).trim()
  if (!/^[A-Za-z0-9_-]{1,80}$/.test(ticket)) throw fail(ERROR_CODES.INVALID_INPUT, '登录票据无效，请重新打开登录。')
  return ticket
}

/** 只放行面板需要的登录字段；二维码只接受 PNG data:URL。 */
function loginView(out) {
  const o = out && typeof out === 'object' ? out : {}
  const view = {
    site: o.site === 'bili' || o.site === 'douyin' || o.site === 'biliapp' ? o.site : '',
    state: str(o.state),
    loginId: str(o.ticket),
    message: redactText(str(o.message), 200),
  }
  if (typeof o.qr === 'string' && /^data:image\/png;base64,[A-Za-z0-9+/=]+$/.test(o.qr) && o.qr.length < 200_000) view.qr = o.qr
  if (o.uid !== undefined) view.uid = str(o.uid)
  if (o.windowOpen !== undefined) view.windowOpen = o.windowOpen === true
  return view
}

/**
 * @param {{ ctx?: any, runtime?: any, get runtime(): any, getRuntime?: () => any, clock?: any, clientDir?: string }} [deps]
 */
export function createPanel(deps = {}) {
  const disposers = []
  let registered = false
  // H2：每次创建面板实例随机生成写入令牌；随 boot.js 下发给同源面板页面，所有 POST 动作都要带上。
  const panelToken = newId('pt')

  const getRuntime = () => {
    try {
      if (typeof deps.getRuntime === 'function') return deps.getRuntime() || {}
      return deps.runtime || {}
    } catch {
      return {}
    }
  }

  const requireService = (name) => {
    const rt = getRuntime()
    const svc = rt[name]
    if (!svc) throw fail(ERROR_CODES.NOT_CONFIGURED, '对应服务尚未就绪')
    return svc
  }

  async function handleState(req, res) {
    // L3：面板只给主人看。查询串里的 viewer 一律忽略，固定按主人视图输出。
    return state()
  }

  async function state(opts = {}) {
    const rt = getRuntime()
    const out = await buildPanelState(rt, { clock: deps.clock || rt.clock, ...opts })
    // 旧数据迁移状态：迁移服务不在十页装配里，单独挂到顶层；未就绪时为 null，不影响其它页。
    try {
      out.migrate = typeof rt.migrate?.status === 'function' ? rt.migrate.status() : null
    } catch {
      out.migrate = null
    }
    // fix8 N-1：面板状态（含 migrate.status() 报告）最后一步整份 deepRedact 兜底。
    return deepRedact(out)
  }

  async function action(req, res, run) {
    // H2：所有写动作先验令牌；缺失/错误一律 403，不读请求体、不调服务。
    if (!tokenEquals(panelTokenOf(req), panelToken)) {
      return writeRaw(res, 403, { ...SECURITY_HEADERS, 'content-type': 'application/json; charset=utf-8' }, jsJson({ ok: false, code: 'FORBIDDEN', message: '面板操作令牌无效或缺失，请刷新面板后重试。' }))
    }
    try {
      // fix8：所有面板 JSON 动作响应最后一步 deepRedact 兜底（错误响应同样处理）。
      const out = await run(req)
      return out && typeof out === 'object' ? deepRedact(out) : out
    } catch (error) {
      return deepRedact(errPayload(error))
    }
  }

  const routes = () => {
    const list = [
      { method: 'GET', path: '/fish/state', access: 'panel', handler: handleState },
      { method: 'GET', path: '/fish/panel', access: 'panel', handler: (req, res) => {
        const raw = str(req?.url || '')
        const pathname = raw.split('?')[0]
        const loc = pathname.endsWith('/fish/panel') ? `${pathname}/` : './panel/'
        return writeRaw(res, 302, { ...SECURITY_HEADERS, location: loc, 'content-type': 'text/plain; charset=utf-8' }, '跳转到面板')
      } },
      { method: 'GET', path: '/fish/panel/', access: 'panel', handler: (req, res) => {
        try {
          return sendAsset(res, 'text/html; charset=utf-8', readClient('index.html'))
        } catch (error) {
          return writeRaw(res, 500, { ...SECURITY_HEADERS, 'content-type': 'text/plain; charset=utf-8' }, `面板静态文件读取失败：${redactText(messageOf(error), 120)}`)
        }
      } },
      { method: 'GET', path: '/fish/panel/boot.js', access: 'panel', handler: async (req, res) => {
        try {
          const st = await state()
          const raw = str(req?.url || '')
          const pathname = raw.split('?')[0]
          const apiBase = pathname.endsWith('/panel/boot.js') ? pathname.slice(0, -'/panel/boot.js'.length) : './..'
          const boot = { mode: 'live', apiBase, state: st, loadedAt: st.generatedAt, token: panelToken }
          const js = `globalThis.__FISH_BOOT__ = ${jsJson(boot)};\n`
          return sendAsset(res, 'text/javascript; charset=utf-8', js)
        } catch (error) {
          return sendAsset(res, 'text/javascript; charset=utf-8', `globalThis.__FISH_BOOT__ = ${jsJson({ mode: 'error', message: redactText(messageOf(error), 160) })};\n`)
        }
      } },
      // —— 受控动作（全部 POST；参数校验 → 服务方法 → 只回摘要）——
      { method: 'POST', path: '/fish/actions/jobs/approve', access: 'panel', handler: (req, res) => action(req, res, async () => {
        const owner = panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const id = requireId(body, '申请编号')
        const jobs = requireService('jobs')
        if (typeof jobs.approve !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '审批服务尚未就绪')
        const runtime = getRuntime()
        // M1：与 QQ 私聊工具同一条「批准并执行」流程（jobs.approve → gateway.execute）
        const done = await approveAndExecute(runtime, owner, id)
        const job = done.job || {}
        const state = str(job.state) || (done.ok ? 'approved' : 'pending')
        if (done.ok) {
          const result = done.result && typeof done.result === 'object' ? done.result : {}
          const status = str(result.status)
          // executed 只看执行结果是否真的完成：blocked/pending/unknown/failed 都是未执行/未确认。
          const executed = status === 'done'
          const reasonCode = str(done.reasonCode || result.reason?.code || result.code || '')
          const receipt = str(result.receipt?.id || '')
          return {
            ok: true, kind: 'job.approve', id, state, executed,
            ...(status ? { status } : {}),
            ...(reasonCode ? { reason: redactText(reasonCode, 80) } : {}),
            ...(!executed && status === 'blocked' ? { message: '已批准，但这次没有执行；把开关打开后再批一次就会执行。' } : {}),
            // N15：只有真正执行完成（status==='done'）才带回执号；blocked/unknown/failed 即便网关给了也不外泄。
            ...(executed && receipt ? { receiptId: redactText(receipt, 80) } : {}),
          }
        }
        if (done.code === 'NOT_CONFIGURED' || done.code === 'NOT_IMPLEMENTED') {
          // 已批准但执行通道没接入：与工具面一致的降级提示，不要让主人以为白点了
          // N15：补 status/reason，面板与工具面口径一致（未配置不算执行）。
          return {
            ok: true, kind: 'job.approve', id,
            state: state === 'approved' ? 'approved' : state || 'approved',
            executed: false, status: 'not_configured',
            reason: redactText(str(done.reasonCode || done.code || 'NOT_CONFIGURED'), 80),
            message: redactText(str(done.message), 200),
          }
        }
        return { ok: false, kind: 'job.approve', id, state, executed: false, code: done.code === 'UNKNOWN' ? 'UNKNOWN_SENT' : str(done.code) || 'INTERNAL', message: redactText(str(done.message), 200) }
      }) },
      { method: 'POST', path: '/fish/actions/jobs/reject', access: 'panel', handler: (req, res) => action(req, res, async () => {
        const owner = panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const id = requireId(body, '申请编号')
        const jobs = requireService('jobs')
        if (typeof jobs.reject !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '审批服务尚未就绪')
        const job = await jobs.reject(owner, id)
        return { ok: true, kind: 'job.reject', id, state: str(job?.state) || 'rejected' }
      }) },
      { method: 'POST', path: '/fish/actions/shares/decide', access: 'panel', handler: (req, res) => action(req, res, async () => {
        const owner = panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const id = requireId(body, '分享编号')
        if (typeof body.accept !== 'boolean') throw fail(ERROR_CODES.INVALID_INPUT, '请选择同意或跳过')
        const sharecenter = requireService('sharecenter')
        if (typeof sharecenter.decide !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '分享服务尚未就绪')
        const out = await sharecenter.decide(owner, id, body.accept)
        return {
          ok: out?.ok !== false, kind: 'share.decide', id,
          state: str(out?.state), reason: redactText(str(out?.reason), 80),
        }
      }) },
      { method: 'POST', path: '/fish/actions/shares/publish', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const id = requireId(body, '分享编号')
        const sharecenter = requireService('sharecenter')
        if (typeof sharecenter.publish !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '分享服务尚未就绪')
        // 只投递已由主人确认过的草稿：先过确认单，再调服务（服务内部还会再校验一次）。
        if (typeof sharecenter.getConfirm === 'function') {
          const confirm = await sharecenter.getConfirm(id)
          if (!confirm || confirm.ok !== true) {
            return { ok: false, code: 'NEED_APPROVAL', kind: 'share.publish', id, state: str(confirm?.state), reason: str(confirm?.reason) || 'NEED_APPROVAL', message: '这条分享还没有得到主人确认，未投递' }
          }
        }
        const out = await sharecenter.publish(id)
        const delivered = Array.isArray(out?.delivered) ? out.delivered.length : 0
        const failed = Array.isArray(out?.failed) ? out.failed.slice(0, 5).map((f) => ({ state: str(f?.state), reason: redactText(str(f?.reason), 80) })) : []
        return { ok: out?.ok !== false, kind: 'share.publish', id, state: str(out?.state), delivered, failed }
      }) },
      { method: 'POST', path: '/fish/actions/notify/pause', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const site = pickSite(body)
        const reason = body.reason === undefined ? 'manual' : redactText(str(body.reason).trim(), 80)
        if (!reason) throw fail(ERROR_CODES.INVALID_INPUT, '请填写暂停原因')
        const notify = requireService('notify')
        if (typeof notify.pause !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '提醒服务尚未就绪')
        await notify.pause(site, reason)
        return { ok: true, kind: 'notify.pause', site, paused: true }
      }) },
      { method: 'POST', path: '/fish/actions/notify/resume', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const site = pickSite(body)
        const notify = requireService('notify')
        if (typeof notify.resume !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '提醒服务尚未就绪')
        await notify.resume(site)
        return { ok: true, kind: 'notify.resume', site, paused: false }
      }) },
      // —— 扫码 / 窗口登录：凭据由 SDK 或本机浏览器资料保存，面板只转发票据与二维码图 ——
      { method: 'POST', path: '/fish/actions/login/open', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        // biliapp：绑定 B 站手机 App（发真视频卡片用），和网页登录分开
        const site = str(body?.site).trim().toLowerCase() === 'biliapp' ? 'biliapp' : pickSite(body)
        const accounts = requireService('accounts')
        if (typeof accounts.openLogin !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '登录服务尚未就绪')
        const out = await accounts.openLogin(site)
        return { ok: out?.state !== 'error', kind: 'login.open', ...loginView(out) }
      }) },
      { method: 'POST', path: '/fish/actions/login/check', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const ticket = pickTicket(body)
        const accounts = requireService('accounts')
        if (typeof accounts.checkLogin !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '登录服务尚未就绪')
        const out = await accounts.checkLogin(ticket)
        return { ok: out?.ok !== false, kind: 'login.check', ...loginView(out) }
      }) },
      { method: 'POST', path: '/fish/actions/login/cancel', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const ticket = pickTicket(body)
        const accounts = requireService('accounts')
        if (typeof accounts.cancelLogin !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '登录服务尚未就绪')
        const out = await accounts.cancelLogin(ticket)
        return { ok: out?.ok !== false, kind: 'login.cancel', ...loginView(out) }
      }) },
      // v1.1：「检查登录状态」——真去平台问一次（B 站 nav 接口 / 抖音屏幕外看一眼）。
      { method: 'POST', path: '/fish/actions/login/verify', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const site = pickSite(body)
        const accounts = requireService('accounts')
        if (typeof accounts.verifyLogin !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '登录服务尚未就绪')
        const out = await accounts.verifyLogin(site)
        const states = ['ok', 'login_required', 'verify', 'restricted', 'unknown', 'error']
        return {
          ok: true,
          kind: 'login.verify',
          site,
          state: states.includes(out?.state) ? out.state : 'unknown',
          message: redactText(str(out?.message), 200),
          ...(out?.nickname ? { nickname: redactText(str(out.nickname), 40) } : {}),
          checkedAt: Number(out?.checkedAt) || 0,
          cached: out?.cached === true,
        }
      }) },
      // v1.1：抖音要人工验证时，把屏幕外的登录窗口挪回电脑桌面。
      { method: 'POST', path: '/fish/actions/login/show', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        const site = pickSite(body)
        const accounts = requireService('accounts')
        if (typeof accounts.showLoginWindow !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '登录服务尚未就绪')
        const out = await accounts.showLoginWindow(site)
        return { ok: out?.ok === true, kind: 'login.show', site, message: redactText(str(out?.message), 120) }
      }) },
      // —— 旧数据迁移（预演只读；迁移/回滚必须 body.confirm===true）——
      { method: 'POST', path: '/fish/actions/migrate/dryrun', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        await readJsonBody(req)
        const migrate = requireService('migrate')
        if (typeof migrate.dryRun !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '迁移服务尚未就绪')
        const report = await migrate.dryRun({ trigger: 'panel' })
        return { ok: true, kind: 'migrate.dryrun', found: report?.exists === true, status: migrate.status() }
      }) },
      { method: 'POST', path: '/fish/actions/migrate/apply', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        if (body.confirm !== true) throw fail(ERROR_CODES.INVALID_INPUT, '请确认后再迁移；迁移前会先完整备份旧数据')
        const sites = Array.isArray(body.sites)
          ? body.sites.filter((s) => typeof s === 'string' && s.trim()).map((s) => s.trim()).slice(0, 10)
          : []
        const migrate = requireService('migrate')
        if (typeof migrate.apply !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '迁移服务尚未就绪')
        const out = await migrate.apply({ confirm: true, ...(sites.length ? { sites } : {}) })
        return {
          ok: out?.applied === true, kind: 'migrate.apply', applied: out?.applied === true,
          reason: str(out?.reason), backup: str(out?.backup), status: migrate.status(),
        }
      }) },
      { method: 'POST', path: '/fish/actions/migrate/rollback', access: 'panel', handler: (req, res) => action(req, res, async () => {
        panelOwner(req, getRuntime().config)
        const body = await readJsonBody(req)
        if (body.confirm !== true) throw fail(ERROR_CODES.INVALID_INPUT, '请确认后再回滚')
        const target = body.target === undefined || body.target === null || body.target === '' ? 'auto' : str(body.target).trim().toLowerCase()
        if (!['auto', 'fish', 'surf'].includes(target)) throw fail(ERROR_CODES.INVALID_INPUT, '回滚目标只能是 auto、fish 或 surf')
        const migrate = requireService('migrate')
        if (typeof migrate.rollback !== 'function') throw fail(ERROR_CODES.NOT_IMPLEMENTED, '迁移服务尚未就绪')
        const out = await migrate.rollback(target)
        return {
          ok: out?.restored === true, kind: 'migrate.rollback', target: str(out?.target) || target,
          restored: out?.restored === true, reason: str(out?.reason), status: migrate.status(),
        }
      }) },
    ]
    for (const [path, [file, type]] of Object.entries(ASSETS)) {
      list.push({ method: 'GET', path, access: 'panel', handler: (req, res) => sendAsset(res, type, readClient(file)) })
    }
    return list
  }

  function register(ctx) {
    const server = (ctx && ctx.server) || null
    if (!server || typeof server.get !== 'function' || typeof server.post !== 'function') {
      return { registered: 0, routes: 0 }
    }
    if (registered) return { registered: disposers.length, routes: routes().length }
    for (const route of routes()) {
      const fn = route.method === 'GET' ? server.get : server.post
      const dispose = fn(route.path, route.handler, { access: 'panel' })
      if (typeof dispose === 'function') disposers.push(dispose)
    }
    // 在 AuraBot 侧栏挂入口（同 meme-vault 的「梗库浏览」）；不挂的话面板只有网址、用户找不到登录按钮。
    // 不带 createServer：宿主把 path 拼成 /aurabot/api/ext/<模块>/fish/panel，正好命中上面的跳转路由。
    if (typeof ctx.page === 'function') {
      try {
        const off = ctx.page({ path: '/fish/panel', name: '鱼游记', icon: '🐟', order: 61 })
        if (typeof off === 'function') disposers.push(off)
      } catch (error) {
        try { ctx.logger?.warn?.(`鱼游记侧栏入口注册失败：${error?.message || error}`) } catch { /* 忽略 */ }
      }
    }
    registered = true
    return { registered: disposers.length, routes: routes().length }
  }

  function unregister() {
    while (disposers.length) {
      const dispose = disposers.pop()
      try { dispose() } catch { /* 宿主已卸载时忽略 */ }
    }
    registered = false
  }

  return { routes, state, register, unregister, token: panelToken }
}

function jsJson(value) {
  return JSON.stringify(value)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029')
}

export { PAGE_DEFS }
