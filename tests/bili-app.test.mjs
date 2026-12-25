/**
 * B 站 App 通道（0.5.0）：签名、gRPC 帧、扫码绑定落盘、发卡片三态、点赞走 App 与回退网页。全部离线。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { appSign, sendMsgFrame, createBiliApp, APP_KEY } from '../lib/accounts/bili-app.mjs'
import { qrPngDataUrl } from '../lib/core/qr.mjs'
import { createBiliWrite } from '../lib/adapters/bili-write.mjs'
import { fakeBili, fakeClock } from './helpers/fakes.mjs'

const NOW = 1_800_000_000_000
const json = (j) => ({ json: async () => j })

function boundDir(extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'biliapp-'))
  writeFileSync(join(dir, 'bili-app.json'), JSON.stringify({ mid: '1001', accessKey: 'ak_secret_value_123', refreshToken: 'rt', appkey: APP_KEY, expiresAt: NOW + 100 * 86400_000, devId: 'DEV', at: 1, ...extra }))
  return dir
}

test('签名：按键排序 urlencode，sign = md5(query + appsec)', () => {
  const out = appSign({ b: '2', a: '中' }, 'SEC')
  const q = 'a=%E4%B8%AD&b=2'
  assert.equal(out, `${q}&sign=${createHash('md5').update(q + 'SEC').digest('hex')}`)
})

test('gRPC 帧：5 字节帧头 + msg(发件人/收件人/类型/内容) + dev_id', () => {
  const f = sendMsgFrame({ sender: '1001', receiver: '2002', msgType: 7, content: '{"id":1}', devId: 'DEV', now: 5 })
  assert.equal(f[0], 0)
  assert.equal(f.readUInt32BE(1), f.length - 5)
  assert.equal(f[5], 0x0a) // field 1, length-delimited
  assert.ok(f.includes(Buffer.from('{"id":1}')))
  assert.ok(f.includes(Buffer.from('DEV')))
})

test('二维码：输出 PNG data:URL', () => {
  const url = qrPngDataUrl('https://passport.bilibili.com/x/passport-tv-login/h5/qrcode/auth?auth_code=abc')
  assert.match(url, /^data:image\/png;base64,/)
  assert.ok(Buffer.from(url.split(',')[1], 'base64').subarray(1, 4).equals(Buffer.from('PNG')))
})

test('扫码绑定：auth_code → 等待 → 成功落盘，之后可用', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'biliapp-'))
  let polls = 0
  const fetch = async (url) => {
    if (url.includes('auth_code')) return json({ code: 0, data: { url: 'https://x/auth?auth_code=c1', auth_code: 'c1' } })
    polls++
    return polls === 1 ? json({ code: 86039 }) : json({ code: 0, data: { mid: 1001, access_token: 'newtoken_' + 'value456', refresh_token: 'r', expires_in: 86400 } })
  }
  const app = createBiliApp({ dir: () => dir, fetch, now: () => NOW })
  assert.equal(app.usable(), false)
  const open = await app.startBind()
  assert.equal(open.state, 'pending')
  assert.match(open.qr, /^data:image\/png/)
  assert.equal((await app.checkBind(open.ticket)).state, 'pending')
  const done = await app.checkBind(open.ticket)
  assert.equal(done.state, 'done')
  assert.equal(JSON.parse(readFileSync(join(dir, 'bili-app.json'), 'utf8')).accessKey, 'newtoken_value456')
  assert.equal(app.usable('1001'), true)
  assert.equal(app.usable('999'), false, '号对不上不用')
})

test('发私信：成功认回执；连接前失败 = 确定没发；连上后断 = 不确定；鉴权码作废凭据', async () => {
  const fetch = async (url) => json(url.includes('spi') ? { data: { b_3: 'BUVID' } } : { code: 0, data: { ticket: 'T' } })
  let reply
  const seen = []
  const app = createBiliApp({ dir: () => boundDir(), fetch, now: () => NOW, grpc: async (h, f) => { seen.push(h); return reply } })
  reply = { stage: 'sent', grpcStatus: '0', biliCode: '0', body: Buffer.from([0, 0, 0, 0, 3, 0x08, 0x96, 0x01]) }
  const ok = await app.sendMsg({ receiver: '2002', msgType: 7, content: { id: 1 } })
  assert.equal(ok.ok, true)
  assert.equal(ok.receipt.id, '150')
  assert.equal(seen[0].authorization, 'identify_v1 ak_secret_value_123')
  assert.equal(seen[0]['x-bili-ticket'], 'T')
  reply = { stage: 'connect', error: 'ECONNREFUSED' }
  assert.equal((await app.sendMsg({ receiver: '2002', msgType: 7, content: {} })).definitelyNotSent, true)
  reply = { stage: 'sent', error: 'reset' }
  const u = await app.sendMsg({ receiver: '2002', msgType: 7, content: {} })
  assert.equal(u.definitelyNotSent, undefined)
  assert.equal(u.code, 'UNKNOWN_SENT')
  reply = { stage: 'sent', grpcStatus: '0', biliCode: '-101' }
  assert.equal((await app.sendMsg({ receiver: '2002', msgType: 7, content: {} })).definitelyNotSent, true)
  assert.equal(app.usable(), false, '鉴权失效后不再用 App')
  assert.match(app.notice().text, /重新扫/)
})

test('点赞：绑了 App 走 App 接口（aid + like=0），App 明确拒绝就退回网页', async () => {
  const BVID = 'BV1GJ411x7h7'
  let liked = false
  const webCalls = []
  const web = async (path, params, opts) => {
    webCalls.push(path)
    if (path === '/x/web-interface/archive/has/like') return { code: 0, data: liked ? 1 : 0 }
    if (path === '/x/web-interface/view') return { code: 0, data: { aid: 80433022 } }
    if (path === '/x/web-interface/archive/like') { liked = true; return { code: 0 } }
    return { code: 0, data: {} }
  }
  const appCalls = []
  let appReply = { code: 0 }
  const app = { usable: (mid) => mid === '1001', request: async (url, p) => { appCalls.push([url, p]); if (appReply.code === 0) liked = true; return appReply } }
  const w = createBiliWrite({ bili: fakeBili({ accounts: ['1001'] }), clock: fakeClock(), biliRequest: web, getBiliApp: () => app })
  const intent = { action: 'like', target: { site: 'bili', bvid: BVID }, payload: {}, accountRef: { site: 'bili', uid: '1001' } }
  assert.equal((await w.executors().like.execute(intent)).ok, true)
  assert.deepEqual(appCalls[0], ['https://app.bilibili.com/x/v2/view/like', { aid: '80433022', like: 0 }])
  assert.ok(!webCalls.includes('/x/web-interface/archive/like'), '走了 App 就不再走网页写')
  liked = false
  appReply = { code: -101, message: '账号未登录' }
  const w2 = createBiliWrite({ bili: fakeBili({ accounts: ['1001'] }), clock: fakeClock(), biliRequest: web, getBiliApp: () => app })
  assert.equal((await w2.executors().like.execute({ ...intent, target: { site: 'bili', bvid: 'BV1xx411c7mD' } })).ok, true)
  assert.ok(webCalls.includes('/x/web-interface/archive/like'), 'App 明确拒绝后退回网页')
})
