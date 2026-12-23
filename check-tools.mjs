/**
 * W13 更新：工具面验收（离线，真实 createApp + 假宿主 ctx + 内存 store）。
 * 与原 v0.1 版的差异：旧版围绕 lib/entry.mjs 的 install/9 个旧工具/口令式审批；
 * v1 工具面改为 lib/tools/index.mjs 的工具（2026-12-23 由 20 个合并为 8 个），旧入口仅保留基线兼容（见 worklog W13）。
 * 本文件不再检查旧工具名 fish_decide_request 等，改用新工具名与新的注册方式。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { makeRuntime, ownerWhere, groupWhere, namesFor, defsFor, callTool, callToolAs } from './tests/fixtures/tools/harness.mjs'
import { toolNames, GROUP_TOOLS, OWNER_TOOLS } from './lib/tools/index.mjs'
import { toolNames as entryToolNames } from './lib/entry.mjs'

const VID = 'https://www.bilibili.com/video/BV1234567890'
const PUBLIC_5 = [...GROUP_TOOLS].sort()
const fakeReader = (over = {}) => {
  const calls = []
  return {
    calls,
    async resolveInput(raw) { calls.push(['resolve', raw]); return { site: 'bili', kind: 'video', bvid: 'BV1234567890', url: raw } },
    async search(q, opts) {
      calls.push(['search', q, opts])
      return [
        { bvid: 'BV1234567890', title: '公开视频', author: '阿鱼', public: true },
        { bvid: 'BV1234567891', title: '不公开视频', author: '别人', public: false },
        { bvid: 'BV1234567892', title: '公开两条', author: '阿鱼二', public: true },
        { bvid: 'BV1234567893', title: '公开三条', author: '阿鱼三', public: true },
        { bvid: 'BV1234567894', title: '公开四条', author: '阿鱼四', public: true },
        { bvid: 'BV1234567890', title: '重复', author: '重复', public: true },
      ]
    },
    async videoDetail(ref) { calls.push(['detail', ref]); return { bvid: 'BV1234567890', title: '公开视频', owner: { name: '阿鱼' }, url: VID, desc: '简介', public: true } },
    isPublic(info) { return info?.public === true },
    ...over,
  }
}

test('工具清单：导出名 8 个、与 entry/index 对外声明一致；不含旧工具名', () => {
  const expected = ['fish_view_video', 'fish_search_video', 'fish_read_diary', 'fish_request_action', 'fish_requests', 'fish_summary', 'fish_manage_account', 'fish_browse']
  assert.deepEqual([...toolNames], expected)
  assert.deepEqual([...entryToolNames], expected)
  assert.deepEqual([...OWNER_TOOLS], expected)
  assert.deepEqual([...PUBLIC_5], ['fish_read_diary', 'fish_request_action', 'fish_requests', 'fish_search_video', 'fish_view_video'])
  for (const old of ['fish_decide_request', 'fish_check_progress', 'fish_list_pending', 'fish_approve_request', 'fish_reject_request', 'fish_read_summary', 'fish_share_summary', 'fish_browse_now', 'fish_preview_video', 'fish_search_bili', 'fish_search_douyin', 'fish_search_comments', 'fish_migrate_status', 'fish_migrate_apply']) assert.equal(toolNames.includes(old), false, old)
})

test('可见性：主人私聊 8 个；授权群仅 5 个公共工具；陌生人/越权/错 bot/错 selfId/错平台/未授权群一律 0', async () => {
  const { host } = await makeRuntime()
  assert.equal(namesFor(host, ownerWhere()).length, 8)
  assert.deepEqual([...namesFor(host, groupWhere())].sort(), PUBLIC_5)
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, userId: '99999' } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, authority: 4 } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, selfId: '666' } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ target: { ...ownerWhere().target, botId: 'other-bot' } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, platform: 'bili' } })), [])
  assert.deepEqual(namesFor(host, groupWhere({}, '20002', 2, 'g-other')), [])
  assert.deepEqual(namesFor(host, groupWhere({}, '20002', 0)), [])
})

test('工具工厂零副作用：只读定义，不写库、不触达平台、不发消息', async () => {
  const { runtime, host } = await makeRuntime()
  const before = JSON.stringify(runtime.store.snapshot())
  for (const w of [ownerWhere(), groupWhere(), ownerWhere({ session: { ...ownerWhere().session, userId: '9' } })]) {
    for (const d of defsFor(host, w)) {
      assert.equal(typeof d.name, 'string')
      assert.equal(typeof d.description, 'string')
      assert.equal(typeof d.execute, 'function')
    }
  }
  assert.equal(JSON.stringify(runtime.store.snapshot()), before)
  assert.equal(host.sent.length, 0)
})

test('执行前复核：定义生成后会话被换人/换群/降权，execute 都拒绝且零平台调用', async () => {
  const { runtime, host } = await makeRuntime()
  const reader = fakeReader()
  runtime.biliRead = reader
  const r = await callToolAs(host, 'fish_view_video', { url: VID }, { session: { ...ownerWhere().session, userId: '99999' } })
  assert.deepEqual(r, { ok: false, message: '仅限已绑定的主人私聊或授权群。' })
  const g = await callToolAs(host, 'fish_requests', { op: 'list' }, () => ({ target: groupWhere().target, session: groupWhere().session }))
  assert.deepEqual(g, { ok: false, message: '该工具仅限绑定主人私聊。' })
  const low = await callToolAs(host, 'fish_view_video', { url: VID }, { session: { ...ownerWhere().session, authority: 0 } })
  assert.equal(low.ok, false)
  assert.equal(reader.calls.length, 0)
})

test('异步等待后会话变化：固定文案，不返回业务结果', async () => {
  const { runtime, host } = await makeRuntime()
  const w = ownerWhere()
  runtime.biliRead = fakeReader({
    async resolveInput(raw) { return { site: 'bili', kind: 'video', bvid: 'BV1234567890', url: raw } },
    async videoDetail(ref) { w.session.authority = 0; return { bvid: 'BV1234567890', title: '公开视频', url: VID, public: true } },
  })
  const r = await callTool(host, w, 'fish_view_video', { url: VID })
  assert.deepEqual(r, { ok: false, message: '会话身份已变化，未返回结果。' })
})

test('群内看视频：非公开/未证实一律不返回标题等详情；可严格证实公开才展示', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.biliRead = fakeReader({ async videoDetail() { return { bvid: 'BV1234567890', title: '不该出现的标题', public: false } } })
  let r = await callTool(host, groupWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, false)
  assert.equal(r.message, 'B 站视频暂无法核实是否公开，请在主人私聊查看。')
  assert.doesNotMatch(r.message, /不该出现的标题/)
  clock.advance(5000)
  runtime.biliRead = fakeReader()
  r = await callTool(host, groupWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, true)
  assert.match(r.message, /公开视频/)
  assert.match(r.message, /阿鱼/)
})

test('搜索边界：非法参数零调用；每站最多 3 条、去重；群内只留严格公开；登录/验证拒绝整批结果', async () => {
  const { runtime, host, clock } = await makeRuntime()
  const reader = fakeReader()
  runtime.biliRead = reader
  for (const args of [{}, { query: '' }, { query: 'a\nb' }, { query: 'x'.repeat(61) }, { query: '猫', site: 'kuaishou' }, { query: '猫', extra: 1 }]) {
    const r = await callTool(host, ownerWhere(), 'fish_search_video', args)
    assert.equal(r.ok, false, JSON.stringify(args))
  }
  assert.equal(reader.calls.length, 0)
  let r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(r.ok, true)
  const ownerLinks = r.message.split('\n').filter((l) => /bilibili\.com\/video\/BV/.test(l))
  assert.equal(ownerLinks.length, 3)
  assert.equal(ownerLinks.filter((l) => l.includes('BV1234567890')).length, 1)
  assert.doesNotMatch(r.message, /重复/)
  clock.advance(5000)
  r = await callTool(host, groupWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(r.ok, true)
  assert.doesNotMatch(r.message, /不公开视频/)
  // 未证实公开的被过滤后，用后面的公开条目补满 3 条
  assert.equal(r.message.split('\n').filter((l) => /bilibili\.com\/video\/BV/.test(l)).length, 3)
  // 登录/验证：拒绝整批结果（固定文案，不带内部错误细节）
  clock.advance(5000)
  runtime.biliRead = fakeReader({ async search() { throw Object.assign(new Error('SESSDATA=secret'), { code: 'PLATFORM_LOGIN' }) } })
  r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(r.ok, false)
  assert.equal(r.message, '搜索需要登录或验证，已拒绝结果；请主人先在本机完成后再试。')
  // 其它异常：兜底文案，不泄露堆栈/路径/cookie
  runtime.biliRead = fakeReader({ async search() { throw new Error('ECONNRESET C:\\secret SESSDATA=x') } })
  r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(r.ok, false)
  assert.equal(r.message, '搜索服务暂时无法确认，未返回结果，请稍后再试。')
})

test('试读：仅主人、最多 3 条标题+链接、不调用 browse.run、不占额度', async () => {
  const { runtime, host } = await makeRuntime()
  let runs = 0
  runtime.browse = {
    preview: async (site, opts) => ({ items: [{ title: '甲', url: VID }, { title: '乙', url: 'https://www.bilibili.com/video/BV1234567891' }, { title: '丙', url: 'https://www.bilibili.com/video/BV1234567892' }, { title: '丁', url: 'https://www.bilibili.com/video/BV1234567893' }] }),
    run: async () => { runs += 1 },
  }
  const r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili', term: '猫' })
  assert.equal(r.ok, true)
  assert.equal(r.message.split('\n').filter((l) => /^\d+\. /.test(l)).length, 3)
  assert.equal(runs, 0)
  assert.equal(namesFor(host, groupWhere()).includes('fish_browse'), false)
})

test('审批边界：申请只登记不调用网关；群友不暴露审批工具；批准/拒绝/未知/回执文案正确', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.biliRead = fakeReader()
  let gatewayCalls = 0
  runtime.gateway = { ...runtime.gateway, execute: async () => { gatewayCalls += 1; return { status: 'done', receipt: { id: 'rcpt_1' } } } }
  // 群友申请评论：只登记
  let r = await callTool(host, groupWhere(), 'fish_request_action', { action: 'comment', url: VID, text: '写得好' })
  assert.equal(r.ok, true)
  const jobId = /job_[a-f0-9]{32}/.exec(r.message)[0]
  assert.equal(gatewayCalls, 0)
  assert.equal(runtime.store.snapshot().jobs[jobId].state, 'pending')
  assert.equal(runtime.store.snapshot().jobs[jobId].payload.text, '写得好')
  // 群友不能列出/批准/拒绝（工具不暴露；直接执行也拒）
  assert.deepEqual(defsFor(host, groupWhere()).find((d) => d.name === 'fish_requests').properties.op.enum, ['progress'])
  for (const op of ['list', 'reject']) assert.equal((await callTool(host, groupWhere(), 'fish_requests', { op, code: jobId })).message, '该工具仅限绑定主人私聊。')
  const denied = await callToolAs(host, 'fish_requests', { op: 'approve', code: jobId }, () => ({ target: groupWhere().target, session: groupWhere().session }))
  assert.equal(denied.ok, false)
  assert.equal(denied.message, '该工具仅限绑定主人私聊。')
  assert.equal(gatewayCalls, 0)
  // 群友只能查自己的申请
  clock.advance(5000)
  let p = await callTool(host, groupWhere({}, '20003', 2), 'fish_requests', { op: 'progress', code: jobId })
  assert.equal(p.message, '只能查询自己提交的申请。')
  p = await callTool(host, groupWhere(), 'fish_requests', { op: 'progress', code: jobId })
  assert.match(p.message, /待审/)
  assert.doesNotMatch(p.message, /10001/)
  // 主人列出待审
  let lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.match(lp.message, new RegExp(jobId))
  // 主人批准 → 假网关 done
  let a = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(a.ok, true)
  assert.match(a.message, /回执号：rcpt_1/)
  assert.equal(gatewayCalls, 1)
  a = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(a.ok, false)
  assert.match(a.message, /不能再审批/)
  // 新申请：unknown 文案
  r = await callTool(host, groupWhere(), 'fish_request_action', { action: 'like', url: VID })
  const job2 = /job_[a-f0-9]{32}/.exec(r.message)[0]
  runtime.gateway = { ...runtime.gateway, execute: async () => ({ status: 'unknown' }) }
  a = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: job2 })
  assert.equal(a.ok, true)
  assert.match(a.message, /结果不明，请站内核对，勿重试/)
  // 拒绝
  r = await callTool(host, groupWhere(), 'fish_request_action', { action: 'favorite', url: VID })
  const job3 = /job_[a-f0-9]{32}/.exec(r.message)[0]
  const rj = await callTool(host, ownerWhere(), 'fish_requests', { op: 'reject', code: job3 })
  assert.equal(rj.ok, true)
  assert.equal(runtime.store.snapshot().jobs[job3].state, 'rejected')
  // 不存在的编号
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: 'job_' + '0'.repeat(32) })).message, '没有找到该编号的申请。')
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: 'job_' + '0'.repeat(32) })).message, '没有找到该编号的申请。')
})

test('异常安全：平台/本地抛错只给安全中文，不泄露 SESSDATA/路径/堆栈', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeReader({ async videoDetail() { throw new Error('boom SESSDATA=abc C:\\secret\\dir') } })
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, false)
  assert.doesNotMatch(r.message, /SESSDATA|secret|C:\\|boom/)
  assert.match(r.message, /未能确认/)
  runtime.biliRead = fakeReader({ async videoDetail() { throw Object.assign(new Error('请登录'), { code: 'PLATFORM_VERIFY' }) } })
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, false)
  assert.match(r.message, /本机完成/)
  assert.doesNotMatch(r.message, /SESSDATA/)
})

test('摘要/账号/浏览：主人专属；群内不暴露；手动浏览不受 autoBrowse 限制且不直接发消息', async () => {
  const { runtime, host, config } = await makeRuntime({ autoBrowse: false, douyinUid: '67890' })
  for (const name of ['fish_summary', 'fish_manage_account', 'fish_browse']) {
    assert.equal(namesFor(host, groupWhere()).includes(name), false, name)
  }
  assert.deepEqual(await callTool(host, ownerWhere(), 'fish_summary', { op: 'read' }), { ok: true, message: '暂无摘要。' })
  assert.equal((await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: '主人喜欢猫。' })).ok, true)
  assert.match((await callTool(host, ownerWhere(), 'fish_summary', { op: 'read' })).message, /主人喜欢猫。/)
  const calls = []
  runtime.browse = { run: async (input) => { calls.push(input); return { viewed: 2 } } }
  const r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'now' })
  assert.equal(r.ok, true)
  assert.equal(calls.length, 2)
  assert.equal(calls[0].manual, true)
  assert.equal(calls[0].site, 'bili')
  assert.equal(calls[1].site, 'douyin')
  assert.equal(calls[1].accountId, '67890')
  assert.match(r.message, /浏览了 2 个/)
  assert.equal(host.sent.length, 0)
  assert.equal(config.autoBrowse, false)
})

test('无口令入口：不注册 ctx.command；心跳 60s 挂上；重复注册幂等', async () => {
  const { runtime, host } = await makeRuntime()
  assert.equal(host.commandCalls, 0)
  assert.equal(host.intervals.length, 1)
  assert.equal(host.intervals[0].ms, 60000)
  const again = await runtime.tools.register(host.ctx, runtime)
  assert.equal(again.registered, 0)
  assert.equal(host.factories.length, 1)
})
