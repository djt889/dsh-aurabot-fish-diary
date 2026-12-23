/**
 * W13 工具面测试（离线）：可见性、执行前复核、能力/配额拒绝、输入校验、审批/回执文案、
 * 搜索公开性过滤、账号/日记/摘要/浏览、注册接线（幂等/零命令/心跳/事件/直连发送）。
 * 使用真实 createApp（内存 store）与假宿主 ctx，不联网、不写真实数据目录。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { makeRuntime, makeHost, ownerWhere, groupWhere, namesFor, defsFor, callTool, callToolAs } from './fixtures/tools/harness.mjs'
import { createTools, toolNames } from '../lib/tools/index.mjs'
import { stableKey } from '../lib/core/ids.mjs'

const OWNER_TOOLS = [...toolNames]
const PUBLIC_5 = ['fish_view_video', 'fish_search_video', 'fish_requests', 'fish_read_diary', 'fish_request_action'].sort()

function fakeBiliReader(over = {}) {
  const calls = []
  const reader = {
    calls,
    async resolveInput(raw) {
      calls.push(['resolveInput', raw])
      return { site: 'bili', kind: 'video', bvid: 'BV1xx411c7mD', aid: '1001', part: 1, url: raw }
    },
    async search(keyword, opts) {
      calls.push(['search', keyword, opts])
      return [
        { bvid: 'BV1aa411c7mA', title: '公开一', author: '阿一', public: true },
        { bvid: 'BV1bb411c7mB', title: '未证实', author: '阿二' },
        { url: 'https://www.bilibili.com/video/BV1cc411c7mC', title: '公开三', owner: { name: '阿三' }, public: true },
        { bvid: 'BV1aa411c7mA', title: '重复项', author: '重复', public: true },
        { bvid: 'BV1dd411c7mD', title: '公开五', author: '阿五', public: true },
        { bvid: 'BV1ee411c7mE', title: '公开六', author: '阿六', public: true },
      ]
    },
    async videoDetail(ref) {
      calls.push(['videoDetail', ref])
      return { bvid: ref?.bvid || 'BV1xx411c7mD', title: '测试视频', owner: { name: '测试UP' }, url: 'https://www.bilibili.com/video/BV1xx411c7mD', desc: '公开简介', public: true }
    },
    isPublic(info) { return info?.public === true },
    ...over,
  }
  return reader
}
function fakeDouyinReader(over = {}) {
  const calls = []
  return {
    calls,
    async search(keyword, opts) {
      calls.push(['search', keyword, opts])
      return {
        items: [
          { awemeId: '7123456789012345678', title: '抖音一', author: '抖一' },
          { url: 'https://www.douyin.com/video/7123456789012345679', title: '抖音二', nickname: '抖二' },
          { awemeId: '7123456789012345670', title: '抖音三', author: '抖三' },
          { awemeId: '7123456789012345671', title: '抖音四', author: '抖四' },
        ],
      }
    },
    async videoDetail({ url }) {
      calls.push(['videoDetail', url])
      return { title: '抖音视频', author: '抖音作者', url, desc: '简介' }
    },
    ...over,
  }
}

// ───────────── 可见性 ─────────────
test('注册：工具名 8 个、ctx.tool 工厂一次、命令零注册、心跳 60s，重复注册幂等', async () => {
  const { runtime, host, registered } = await makeRuntime()
  assert.equal(registered.registered, 8)
  assert.equal(registered.names.length, 8)
  assert.equal(host.factories.length, 1)
  assert.deepEqual(host.factories[0].names, OWNER_TOOLS)
  assert.equal(host.commandCalls, 0)
  assert.equal(host.middlewareCalls, 0)
  assert.equal(host.intervals.length, 1)
  assert.equal(host.intervals[0].ms, 60000)
  assert.equal(host.intervals[0].label, 'fish-diary-tick')
  assert.equal(host.toolCalls, 1)
  const again = await runtime.tools.register(host.ctx, runtime)
  assert.equal(again.registered, 0)
  assert.equal(again.already, true)
  assert.equal(host.toolCalls, 1)
  assert.deepEqual([...toolNames], ['fish_view_video', 'fish_search_video', 'fish_read_diary', 'fish_request_action', 'fish_requests', 'fish_summary', 'fish_manage_account', 'fish_browse'])
  // 合并前的旧名和迁移工具都不再注册
  for (const name of ['fish_preview_video', 'fish_check_progress', 'fish_list_pending', 'fish_approve_request', 'fish_reject_request', 'fish_read_summary', 'fish_share_summary', 'fish_browse_now', 'fish_search_bili', 'fish_search_douyin', 'fish_search_comments', 'fish_migrate_status', 'fish_migrate_dryrun', 'fish_migrate_apply', 'fish_migrate_rollback']) {
    assert.equal(toolNames.includes(name), false, name)
  }
})

test('可见性：主人私聊 8 个；授权群只 5 个公共工具；陌生人/未授权群/错 bot/错 selfId/错平台/authority<1 为 []', async () => {
  const { host } = await makeRuntime()
  const ownerNames = namesFor(host, ownerWhere())
  assert.equal(ownerNames.length, 8)
  assert.deepEqual([...ownerNames].sort(), [...OWNER_TOOLS].sort())

  const g = namesFor(host, groupWhere())
  assert.deepEqual([...g].sort(), PUBLIC_5)
  // 群主/管理员即使 authority=5 在群里也按群友口径
  assert.deepEqual([...namesFor(host, groupWhere({}, '30003', 5))].sort(), PUBLIC_5)

  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, userId: '99999', authority: 5 } })), [])
  assert.deepEqual(namesFor(host, groupWhere({}, '20002', 2, 'g-not-allowed')), [])
  assert.deepEqual(namesFor(host, ownerWhere({ target: { ...ownerWhere().target, botId: 'other' } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, selfId: '666' } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, platform: 'bili', bot: { id: 'bot1', selfId: '555000', platform: 'bili' } } })), [])
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, authority: 0 } })), [])
  assert.deepEqual(namesFor(host, groupWhere({}, '20002', 0)), [])
  assert.deepEqual(namesFor(host, {}), [])
  // 主人 authority=4 也不是主人私聊
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, authority: 4 } })), [])
})

test('群门槛：等级不足时工具不暴露（工厂返回空），任何服务都不会被触碰', async () => {
  const { runtime, host, clock } = await makeRuntime({ groupQueryRank: 5, groupSearchRank: 5, groupRequestRank: 5 })
  const reader = fakeBiliReader()
  runtime.biliRead = reader
  const where = groupWhere({}, '20002', 2)
  assert.deepEqual(namesFor(host, where), [])
  for (const name of PUBLIC_5) {
    const r = await callTool(host, where, name, { url: 'https://www.bilibili.com/video/BV1xx411c7mD', query: '猫' })
    assert.equal(r.ok, false, name)
    assert.equal(r.hidden, true, name)
  }
  assert.equal(reader.calls.length, 0)
  // 门槛降低后同一会话（authority=2）可见且可执行
  runtime.config.groupQueryRank = 2
  runtime.ctx.config = runtime.config
  assert.ok(namesFor(host, where).includes('fish_view_video'))
  // 2026-12-22 设置精简：搜索、请求门槛跟随「群里多少级能用它」，不再单独设
  assert.ok(namesFor(host, where).includes('fish_search_video'))
  const ok = await callTool(host, where, 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(ok.ok, true, JSON.stringify(ok))
  assert.match(ok.message, /测试视频/)
  void clock
})

test('执行前复核：拿到的定义在会话变陌生/变群聊后仍拒绝，固定文案，不触达服务', async () => {
  const { runtime, host } = await makeRuntime()
  const reader = fakeBiliReader()
  runtime.biliRead = reader
  // 陌生人：工厂不给定义
  assert.deepEqual(namesFor(host, ownerWhere({ session: { ...ownerWhere().session, userId: '99999' } })), [])
  // 工厂按主人给了定义，execute 时会话被换成陌生人 → 固定拒绝
  const r = await callToolAs(host, 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' }, { session: { ...ownerWhere().session, userId: '99999' } })
  assert.deepEqual(r, { ok: false, message: '仅限已绑定的主人私聊或授权群。' })
  // 工厂按主人给了定义，execute 时会话被换成授权群 → 主人专属工具固定拒绝
  const asGroup = () => ({ target: groupWhere().target, session: groupWhere().session })
  const g = await callToolAs(host, 'fish_requests', { op: 'list' }, asGroup)
  assert.deepEqual(g, { ok: false, message: '该工具仅限绑定主人私聊。' })
  const g2 = await callToolAs(host, 'fish_summary', { op: 'read' }, asGroup)
  assert.equal(g2.message, '该工具仅限绑定主人私聊。')
  // 群友在群里也拿不到主人专属工具（工厂不出现在定义里）
  for (const name of ['fish_summary', 'fish_browse', 'fish_manage_account']) {
    assert.equal(namesFor(host, groupWhere()).includes(name), false, name)
  }
  assert.equal(reader.calls.length, 0)
})

test('异步等待后会话身份变化：不返回结果', async () => {
  const { runtime, host } = await makeRuntime()
  const where = ownerWhere()
  runtime.biliRead = fakeBiliReader({
    async resolveInput(raw) { return { site: 'bili', kind: 'video', bvid: 'BV1xx411c7mD', url: raw } },
    async videoDetail(ref) {
      where.session.authority = 0 // 模拟等待期间会话被篡改/切换
      return { bvid: 'BV1xx411c7mD', title: '测试', url: 'https://www.bilibili.com/video/BV1xx411c7mD', public: true }
    },
  })
  const r = await callTool(host, where, 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.deepEqual(r, { ok: false, message: '会话身份已变化，未返回结果。' })
})

// ───────────── 查看 / 搜索 / 试读 ─────────────
test('view_video：主人看详情；群内 B 站必须严格公开，未证实不返回内容', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const owner = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(owner.ok, true)
  assert.match(owner.message, /测试视频/)
  assert.match(owner.message, /测试UP/)
  assert.match(owner.message, /https:\/\/www\.bilibili\.com\/video\/BV1xx411c7mD/)
  // 群内未证实公开 → 固定拒绝文案（isPublic=false，不得用标题/作者推断）
  clock.advance(5000)
  runtime.biliRead = fakeBiliReader({
    async videoDetail(ref) { return { bvid: 'BV1xx411c7mD', title: '疑似非公开', owner: { name: 'UP' }, url: 'https://www.bilibili.com/video/BV1xx411c7mD', public: false } },
  })
  let g = await callTool(host, groupWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(g.ok, false)
  assert.equal(g.message, 'B 站视频暂无法核实是否公开，请在主人私聊查看。')
  assert.doesNotMatch(JSON.stringify(g), /疑似非公开/)
  // 公开可核实 → 返回标题等
  clock.advance(5000)
  runtime.biliRead = fakeBiliReader({ async videoDetail(ref) { return { bvid: 'BV1xx411c7mD', title: '公开视频', owner: { name: 'UP' }, url: 'https://www.bilibili.com/video/BV1xx411c7mD', desc: '简介', public: true } } })
  g = await callTool(host, groupWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(g.ok, true)
  assert.match(g.message, /公开视频/)
  // 抖音走公开详情
  runtime.douyinRead = fakeDouyinReader()
  const dy = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.douyin.com/video/7123456789012345678' })
  assert.equal(dy.ok, true)
  assert.match(dy.message, /抖音视频/)
  assert.match(dy.message, /抖音作者/)
  // 不支持的链接
  const bad = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://example.com/video/1' })
  assert.equal(bad.ok, false)
  assert.match(bad.message, /B 站或抖音/)
  const extra = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD', foo: 1 })
  assert.equal(extra.ok, false)
})

test('view/search 的平台异常：登录/验证拒绝结果，其它异常给通用安全文案且不泄内部细节', async () => {
  const { runtime, host } = await makeRuntime()
  const auth = Object.assign(new Error('SESSDATA=verysecret cookie expired'), { code: 'PLATFORM_LOGIN' })
  runtime.biliRead = fakeBiliReader({
    async videoDetail() { throw auth },
    async search() { throw auth },
  })
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(r.ok, false)
  assert.doesNotMatch(r.message, /SESSDATA|verysecret|cookie/)
  assert.match(r.message, /登录|验证/)
  // 搜索：任一平台 auth 错误 → 整批拒绝，固定文案
  r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫' })
  assert.equal(r.ok, false)
  assert.equal(r.message, '搜索需要登录或验证，已拒绝结果；请主人先在本机完成后再试。')
  // 其它异常：搜索兜底文案
  runtime.biliRead = fakeBiliReader({ async search() { throw new Error('ECONNRESET at C:\\secret\\path') } })
  r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '猫', site: 'bili' })
  assert.equal(r.ok, false)
  assert.equal(r.message, '搜索服务暂时无法确认，未返回结果，请稍后再试。')
  assert.doesNotMatch(r.message, /ECONNRESET|secret|C:\\/)
  // view 普通异常 → 通用文案
  runtime.biliRead = fakeBiliReader({ async videoDetail() { throw new Error('ECONNRESET at C:\\secret\\path') } })
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD' })
  assert.equal(r.ok, false)
  assert.doesNotMatch(r.message, /ECONNRESET|secret|C:\\/)
  assert.match(r.message, /未能确认/)
})

test('search_video：每站最多 3 条、去重、规范链接；群内 B 站只留严格公开的；抖音按开关', async () => {
  const { runtime, host, clock } = await makeRuntime({ douyin: true })
  const bili = fakeBiliReader()
  const douyin = fakeDouyinReader()
  runtime.biliRead = bili
  runtime.douyinRead = douyin
  // 主人：B 站 3 条（去重后）+ 抖音 3 条
  let r = await callTool(host, ownerWhere(), 'fish_search_video', { query: '小猫' })
  assert.equal(r.ok, true)
  const biliLinks = r.message.split('\n').filter((l) => /bilibili\.com\/video\/BV/.test(l))
  assert.equal(biliLinks.length, 3)
  const dyLinks = r.message.split('\n').filter((l) => /douyin\.com\/video\//.test(l))
  assert.equal(dyLinks.length, 3)
  assert.equal(biliLinks.filter((l) => l.includes('BV1aa411c7mA')).length, 1, '同一 BV 只出现一次')
  assert.doesNotMatch(r.message, /重复项/)
  // 群内：B 站只留 public===true 的；非 public 不出现
  clock.advance(5000)
  r = await callTool(host, groupWhere(), 'fish_search_video', { query: '小猫', site: 'bili' })
  assert.equal(r.ok, true)
  const gLinks = r.message.split('\n').filter((l) => /bilibili\.com\/video\/BV/.test(l))
  assert.equal(gLinks.length, 3) // 未证实被过滤，公开一/三/五凑满 3 条
  assert.match(r.message, /公开一/)
  assert.doesNotMatch(r.message, /未证实|重复项/)
  // 抖音单独站且开关关闭
  const off = await makeRuntime({ douyin: false })
  off.runtime.biliRead = fakeBiliReader()
  off.runtime.douyinRead = fakeDouyinReader()
  const ro = await callTool(off.host, ownerWhere(), 'fish_search_video', { site: 'douyin', query: '猫' })
  assert.equal(ro.ok, true)
  assert.match(ro.message, /没开启|没有找到/)
  assert.equal(off.runtime.douyinRead.calls.length, 0)
  // 原 fish_search_bili / fish_search_douyin 已并入 site 参数（上面 site:'douyin' 即原 search_douyin）
  // 参数校验
  for (const args of [{}, { query: '' }, { query: 'x'.repeat(61) }, { query: 'a\nb' }, { query: '猫', site: 'kuaishou' }, { query: '猫', extra: 1 }]) {
    const rr = await callTool(host, ownerWhere(), 'fish_search_video', args)
    assert.equal(rr.ok, false, JSON.stringify(args))
  }
})

test('preview_video：仅主人、最多 3 条标题+链接、不调用 browse.run', async () => {
  const { runtime, host } = await makeRuntime()
  let previewArgs = null
  let runs = 0
  runtime.browse = {
    preview: async (site, opts) => { previewArgs = [site, opts]; return { items: [{ title: '一', url: 'https://www.bilibili.com/video/BV1aa411c7mA' }, { title: '二', url: 'https://www.bilibili.com/video/BV1bb411c7mB' }, { title: '三', url: 'https://www.bilibili.com/video/BV1cc411c7mC' }, { title: '四', url: 'https://www.bilibili.com/video/BV1dd411c7mD' }] } },
    run: async () => { runs += 1; return { viewed: 0 } },
  }
  const r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili', term: '猫' })
  assert.equal(r.ok, true)
  assert.deepEqual(previewArgs, ['bili', { term: '猫' }])
  assert.match(r.message, /不写历史/)
  const items = r.message.split('\n').filter((l) => /^\d+\. /.test(l))
  assert.equal(items.length, 3)
  assert.equal(runs, 0)
  const g = await callTool(host, groupWhere(), 'fish_browse', { op: 'preview', site: 'bili' })
  assert.equal(g.hidden, true)
  assert.equal(namesFor(host, groupWhere()).includes('fish_browse'), false)
  const gAs = await callToolAs(host, 'fish_browse', { op: 'preview', site: 'bili' }, () => ({ target: groupWhere().target, session: groupWhere().session }))
  assert.equal(gAs.message, '该工具仅限绑定主人私聊。')
  const bad = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'kuaishou' })
  assert.equal(bad.ok, false)
  // 空结果
  runtime.browse = { preview: async () => ({ items: [], reason: '暂时没有推荐' }) }
  const empty = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili' })
  assert.equal(empty.message, '暂时没有推荐')
})

test('preview_video：W8 英文诊断串翻成中文再回给用户，不回显英文 code', async () => {
  const { runtime, host } = await makeRuntime()
  let reason = ''
  runtime.browse = { preview: async () => ({ items: [], reason }) }
  const expected = {
    AUTO_BROWSE_DISABLED: '自动浏览',
    ADAPTER_NOT_AVAILABLE: '读取服务还没就绪',
    NO_ELIGIBLE_CANDIDATES: '没有找到合适的候选内容',
    PAUSED: '暂停了浏览',
    QUIET_HOURS: '免打扰时段',
    NO_PUBLIC_ITEMS: '公开试读',
    UNSUPPORTED_SITE: 'bili 或 douyin',
    PREVIEW_FAILED: '没能完成',
    NOT_CONFIGURED: '还没配置好',
    NOT_IMPLEMENTED: '还没准备好',
    login: '登录',
    auth: '登录',
    verify: '验证',
    restricted: '受限',
    rate_limit: '太频繁',
    timeout: '超时',
    unavailable: '暂时不可用',
    blocked: '拦住了访问',
    unknown: '结果不明',
    failed: '没成功',
  }
  for (const [code, needle] of Object.entries(expected)) {
    reason = code
    const r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili' })
    assert.equal(r.ok, true, code)
    assert.ok(r.message.includes(needle), `${code} → ${r.message}`)
    assert.ok(!r.message.includes(code), `${code} 不应回显英文诊断：${r.message}`)
    assert.ok(!/ADAPTER|AUTO_BROWSE|NO_ELIGIBLE|QUIET_HOURS|PREVIEW_FAILED|NOT_CONFIGURED|NOT_IMPLEMENTED/.test(r.message), code)
    assert.ok(/[\u4e00-\u9fff]/.test(r.message), code)
  }
  // 未知英文诊断串也不回显；中文原因原样保留
  reason = 'SOME_NEW_BACKEND_CODE'
  let r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'douyin' })
  assert.ok(!r.message.includes('SOME_NEW_BACKEND_CODE'))
  assert.ok(/[\u4e00-\u9fff]/.test(r.message))
  reason = '暂时没有推荐'
  r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili' })
  assert.equal(r.message, '暂时没有推荐')
  reason = ''
  r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'preview', site: 'bili' })
  assert.equal(r.message, '暂时没有可试读的内容。')
})

// ───────────── 申请 / 审批 / 进度 ─────────────
const VID = 'https://www.bilibili.com/video/BV1xx411c7mD'

test('申请全流程：request_action 只登记 → list_pending → approve（假网关 done/unknown/failed）→ 回执/未知文案', async () => {
  const { runtime, host, config, clock } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  // 群友提交评论申请 → 只登记
  let r = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', { action: 'comment', url: VID, text: '好看' })
  assert.equal(r.ok, true)
  const m = /job_[a-f0-9]{32}/.exec(r.message)
  assert.ok(m, r.message)
  const jobId = m[0]
  assert.match(r.message, /已登记申请/)
  assert.match(r.message, /还没有对平台做任何操作/)
  const snap = runtime.store.snapshot()
  const job = snap.jobs[jobId]
  assert.ok(job, '申请已写入 store.jobs')
  assert.equal(job.state, 'pending')
  assert.equal(job.action, 'comment')
  assert.equal(job.payload.text, '好看')
  assert.equal(job.actor.userId, '20002')
  assert.equal(job.actor.role, 'member')
  assert.equal(job.origin.kind, 'group')
  assert.equal(job.origin.chatId, 'g1')
  assert.equal(job.origin.userId, '20002')
  assert.equal(job.target.site, 'bili')
  assert.equal(job.target.bvid, 'BV1xx411c7mD')
  assert.equal(job.target.url, VID)
  assert.equal(job.accountRef.site, 'bili')
  assert.equal(job.idempotencyKey, stableKey('fish-request', 'qq', 'group', 'g1', '20002', 'comment', 'bili', VID, '好看', '12345').slice(0, 32))
  assert.equal(job.expiresAt - job.createdAt, 600 * 1000)
  // 同一请求幂等：不重复登记
  const dup = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', { action: 'comment', url: VID, text: '好看' })
  assert.equal(dup.ok, true)
  assert.match(dup.message, new RegExp(jobId))
  assert.match(dup.message, /已经有记录/)
  assert.equal(Object.keys(runtime.store.snapshot().jobs).length, 1)

  // 群友只能查自己的申请
  let p = await callTool(host, groupWhere({}, '20003', 2), 'fish_requests', { op: 'progress', code: jobId })
  assert.equal(p.ok, true)
  assert.equal(p.message, '只能查询自己提交的申请。')
  clock.advance(5000)
  p = await callTool(host, groupWhere({}, '20002', 2), 'fish_requests', { op: 'progress', code: jobId })
  assert.equal(p.ok, true)
  assert.match(p.message, /待审/)
  assert.match(p.message, new RegExp(jobId))
  assert.match(p.message, /评论/)
  assert.doesNotMatch(p.message, /审批人|reviewer|10001/)
  // 不存在的编号
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: 'job_' + '0'.repeat(32) })).message, '没有找到该编号的申请。')
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: 'not-a-code' })).message, '没有找到该编号的申请。')
  // 群友不能看待审列表、不能批准/拒绝：fish_requests 群里可见，但定义只列 progress，手写其它 op 也被拒
  const gw = groupWhere({}, '20002', 2)
  const gDef = defsFor(host, gw).find((d) => d.name === 'fish_requests')
  assert.deepEqual(gDef.properties.op.enum, ['progress'])
  assert.equal('page' in gDef.properties, false)
  let gwExec = 0
  const realExec = runtime.gateway.execute
  runtime.gateway = { ...runtime.gateway, execute: async (...a) => { gwExec += 1; return realExec(...a) } }
  for (const op of ['list', 'approve', 'reject', 'APPROVE', ' approve ', '', undefined]) {
    const x = await callTool(host, gw, 'fish_requests', { op, code: jobId })
    assert.deepEqual(x, { ok: false, message: '该工具仅限绑定主人私聊。' }, String(op))
    // 群主（authority=5）在群里也一样
    const y = await callTool(host, groupWhere({}, '30003', 5), 'fish_requests', { op, code: jobId })
    assert.equal(y.message, '该工具仅限绑定主人私聊。', String(op))
  }
  // 参数不是对象 / 缺 op：同样按主人专属拒绝，不落到任何处理函数
  for (const bad of [null, 'approve', ['approve']]) {
    assert.equal((await callTool(host, gw, 'fish_requests', bad)).message, '该工具仅限绑定主人私聊。')
  }
  // 主人拿到的定义在执行时被换成群会话：approve 被拒
  const asG = await callToolAs(host, 'fish_requests', { op: 'approve', code: jobId }, () => ({ target: gw.target, session: gw.session }))
  assert.equal(asG.message, '该工具仅限绑定主人私聊。')
  assert.equal(gwExec, 0)
  assert.equal(runtime.store.snapshot().jobs[jobId].state, 'pending')
  runtime.gateway = { ...runtime.gateway, execute: realExec }
  // 未知 op（主人）：报 op 取值
  assert.match((await callTool(host, ownerWhere(), 'fish_requests', { op: 'delete', code: jobId })).message, /op 只能是 progress、list、approve、reject/)
  // 主人列出待审
  let lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(lp.ok, true)
  assert.match(lp.message, new RegExp(jobId))
  assert.match(lp.message, /共 1 条/)

  // 批准：假网关 done → 回执号
  runtime.gateway = { ...runtime.gateway, execute: async () => ({ status: 'done', receipt: { id: 'rcpt_001' }, requestId: jobId }) }
  let ap = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(ap.ok, true)
  assert.match(ap.message, /回执号：rcpt_001/)
  assert.match(ap.message, /已批准并完成/)
  // 真实网关会把单子推进到 done 并写回执；这里用的是假网关，手动补上终态以验证进度渲染
  await runtime.store.transact((db) => { db.jobs[jobId].state = 'done'; db.jobs[jobId].receipt = { id: 'rcpt_001' } })
  // 重复审批被拒
  ap = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(ap.ok, false)
  assert.match(ap.message, /不能再审批/)
  // 查进度：done 显示回执
  clock.advance(5000)
  p = await callTool(host, groupWhere({}, '20002', 2), 'fish_requests', { op: 'progress', code: jobId })
  assert.match(p.message, /已确认/)
  assert.match(p.message, /回执号：rcpt_001/)

  // 三个新申请，分别测 unknown / failed / not_configured
  const mk = async (text) => {
    const rr = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', { action: 'comment', url: VID, text })
    return /job_[a-f0-9]{32}/.exec(rr.message)[0]
  }
  const jUnknown = await mk('未知1')
  const jFailed = await mk('失败1')
  const jBlocked = await mk('未配置1')
  runtime.gateway = { ...runtime.gateway, execute: async () => ({ status: 'unknown', reason: { code: 'UNKNOWN_SENT', message: '不确定' } }) }
  let u = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jUnknown })
  assert.equal(u.ok, true)
  assert.match(u.message, /结果不明，请站内核对，勿重试/)
  await runtime.store.transact((db) => { db.jobs[jUnknown].state = 'unknown' })
  runtime.gateway = { ...runtime.gateway, execute: async () => ({ status: 'failed', reason: { code: 'PLATFORM_VERIFY', message: '平台要验证码' } }) }
  let f = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jFailed })
  assert.equal(f.ok, true)
  assert.match(f.message, /这次没有执行/)
  assert.match(f.message, /平台要验证码/)
  runtime.gateway = { ...runtime.gateway, execute: async () => ({ status: 'not_configured', reason: { code: 'NOT_CONFIGURED', message: '没有写入执行器' } }) }
  let b = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jBlocked })
  assert.equal(b.ok, true)
  assert.match(b.message, /发布通道尚未接入/)
  // unknown 后进度文案
  clock.advance(5000)
  const pu = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: jUnknown })
  assert.match(pu.message, /结果不明，请站内核对，勿重试/)
  // 拒绝一条新申请
  const jRej = await mk('拒绝1')
  const rj = await callTool(host, ownerWhere(), 'fish_requests', { op: 'reject', code: jRej })
  assert.equal(rj.ok, true)
  assert.match(rj.message, /已拒绝/)
  assert.equal(runtime.store.snapshot().jobs[jRej].state, 'rejected')
  // 不存在的批准/拒绝
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: 'job_' + 'f'.repeat(32) })).message, '没有找到该编号的申请。')
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'reject', code: 'bad' })).message, '没有找到该编号的申请。')
  // 待审清空（都处理过了）；提示用默认 ttl 600s
  lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  // 列表只剩未过期 pending；所有已处理 → 暂无（或已过期）
  assert.ok(lp.ok === true)
  assert.match(lp.message, /暂无待审|待审申请/)
  assert.equal(config.approvalTtlSeconds, 600)
})

test('批准被开关挡住：executed:false + status/reason + 开闸提示；再批一次重走网关→done；普通 approved 不可重复审批', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const VID = 'https://www.bilibili.com/video/BV1xx411c7mD'
  const req = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', { action: 'comment', url: VID, text: '开关测试' })
  assert.equal(req.ok, true)
  const jobId = /job_[a-z0-9]{32}/.exec(req.message)[0]
  let calls = 0
  runtime.gateway = { ...runtime.gateway, execute: async () => {
    calls += 1
    if (calls === 1) return { status: 'blocked', reason: { code: 'WRITE_DISABLED', message: '主人还没打开对外写入的总开关，这次先不乱动啦。' } }
    return { status: 'done', receipt: { id: 'rcpt_retry_1' }, requestId: jobId }
  } }
  const b = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(b.ok, true)
  assert.equal(b.executed, false)
  assert.equal(b.status, 'blocked')
  assert.equal(b.reason, 'WRITE_DISABLED')
  assert.match(b.message, /这次没有执行/)
  assert.match(b.message, /开关打开后再批一次就会执行/)
  // N16：网关原因自带句号时不能拼成中文双句号。
  assert.equal(b.message.includes('。。'), false)
  const afterBlocked = runtime.store.snapshot().jobs[jobId]
  assert.equal(afterBlocked.state, 'approved')
  assert.equal(afterBlocked.lastAttempt.status, 'blocked')
  assert.equal(afterBlocked.lastAttempt.code, 'WRITE_DISABLED')
  // 开闸后再批一次：网关放行并完成 → executed:true + 回执号
  const again = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(again.ok, true)
  assert.equal(again.executed, true)
  assert.equal(again.status, 'done')
  assert.match(again.message, /回执号：rcpt_retry_1/)
  assert.equal(calls, 2)
  // 这次没有再被挡（记录已在重批时清掉）：不能第三次重复批
  const third = await callTool(host, ownerWhere(), 'fish_requests', { op: 'approve', code: jobId })
  assert.equal(third.ok, false)
  assert.match(third.message, /不能再审批/)
  assert.equal(calls, 2)
})

test('dispose：反注册句柄被调用、旧定义返回「模块已停用」且不写盘；store 关闭拒事务；重新 register 恢复', async () => {
  const { runtime, host } = await makeRuntime()
  const before = JSON.stringify(runtime.store.snapshot())
  await runtime.dispose()
  assert.equal(host.toolUnregisters, 1)
  const stale = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: 'DISPOSED-WRITE-MARKER' })
  assert.equal(stale.ok, false)
  assert.equal(stale.message, '模块已停用')
  assert.equal(JSON.stringify(runtime.store.snapshot()), before)
  // stop() 已关 store：新事务被拒（CONFLICT），快照不变
  const closedErr = await runtime.store.transact((db) => { db.diary.push({ id: 'after-close' }) }).then(() => null, (e) => e)
  assert.ok(closedErr && closedErr.code === 'CONFLICT', String(closedErr && closedErr.code))
  assert.equal(JSON.stringify(runtime.store.snapshot()), before)
  // 与应用生命周期一致：启动时 reopens + 重新注册
  runtime.store.reopens()
  const again = await runtime.tools.register(host.ctx, runtime)
  assert.equal(again.registered, toolNames.length)
  assert.equal(host.toolUnregisters, 1)
  const fresh = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(fresh.ok, true)
  await runtime.store.transact((db) => { db.diary.push({ id: 'reopen-ok' }) })
  assert.equal(runtime.store.snapshot().diary.some((x) => x.id === 'reopen-ok'), true)
  // 第二次 dispose 再调一次旧句柄并再次停用
  await runtime.dispose()
  assert.equal(host.toolUnregisters, 2)
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })).message, '模块已停用')
})

test('N9/N10/N12：ctx.tool 失败不提交注册、可重试；ctx.on 返回的 off 与 Promise 句柄都进 dispose', async () => {
  const { runtime, host } = await makeRuntime()
  await runtime.dispose()

  // N9：第一次宿主注册抛错 → register 抛错，且不能被记成「已注册」；同 runtime 重试必须真正重来。
  const realTool = host.tool.bind(host)
  let failOnce = true
  host.tool = (factory, names) => {
    if (failOnce) {
      failOnce = false
      throw new Error('宿主工具注册失败')
    }
    return realTool(factory, names)
  }
  await assert.rejects(() => runtime.tools.register(host.ctx, runtime), /宿主工具注册失败/)
  const retried = await runtime.tools.register(host.ctx, runtime)
  assert.equal(retried.registered, toolNames.length)
  assert.equal(retried.already, undefined)
  assert.equal((await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })).ok, true)

  // N10：ctx.on('dispose') 的返回值（off）也要在 dispose 时调用。
  let offCalled = 0
  host.on = (event, fn) => {
    host.disposers.push(fn)
    return () => { offCalled += 1 }
  }
  await runtime.dispose()
  await runtime.tools.register(host.ctx, runtime)
  await runtime.dispose()
  assert.equal(offCalled, 1)

  // N12：ctx.tool 返回 Promise 句柄时，await 后收集，dispose 时仍能反注册。
  const realTool2 = host.tool.bind(host)
  host.tool = (factory, names) => Promise.resolve(realTool2(factory, names))
  host.on = (event, fn) => { host.disposers.push(fn); return undefined }
  const before = host.toolUnregisters || 0
  await runtime.tools.register(host.ctx, runtime)
  await runtime.dispose()
  assert.equal(host.toolUnregisters, before + 1)
})

test('N11：stop→start 后旧 factory 闭包永久失效，最新 factory 正常', async () => {
  const { runtime, host } = await makeRuntime()
  const staleDefs = defsFor(host, ownerWhere())
  await runtime.dispose()
  runtime.store.reopens()
  await runtime.tools.register(host.ctx, runtime)
  const stale = await staleDefs.find((d) => d.name === 'fish_requests').execute({ op: 'list' })
  assert.equal(stale.ok, false)
  assert.equal(stale.message, '模块已停用')
  const fresh = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(fresh.ok, true)
})

test('N13：没有 runtime 时 register 抛 NOT_CONFIGURED，不再被空的 rt() 兜底绕过', async () => {
  const { runtime } = await makeRuntime()
  const tools = createTools({ runtime })
  const host = makeHost()
  const first = await tools.register(host.ctx)
  assert.equal(first.registered, toolNames.length)
  tools.dispose()
  await assert.rejects(() => tools.register(host.ctx), (e) => e.code === 'NOT_CONFIGURED')
})

test('N3 工具回显脱敏：list_pending / check_progress 不显示 URL 敏感参数与正文凭据', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const req = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', {
    action: 'comment',
    url: 'https://www.bilibili.com/video/BV1xx411c7mD?token=abc123',
    text: '评论 13800138000 token=abc123 正常文字',
  })
  assert.equal(req.ok, true)
  const lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(lp.message.includes('abc123'), false)
  assert.equal(lp.message.includes('13800138000'), false)
  const jobId = /job_[a-f0-9]{32}/.exec(lp.message)[0]
  const cp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: jobId })
  assert.equal(cp.message.includes('abc123'), false)
  assert.equal(cp.message.includes('13800138000'), false)
  assert.ok(cp.message.includes('正常文字'))
})

test('list_pending 每页 5 条；空列表「暂无待审。」', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  let lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.deepEqual(lp, { ok: true, message: '暂无待审。' })
  for (let i = 0; i < 7; i++) {
    const r = await callTool(host, groupWhere({}, `2100${i}`, 2), 'fish_request_action', { action: 'like', url: `https://www.bilibili.com/video/BV1xx411c7m${'ABCDEFG'[i]}` })
    assert.equal(r.ok, true)
  }
  lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.match(lp.message, /共 7 条，第 1\/2 页/)
  assert.equal(lp.message.split('\n').filter((l) => l.startsWith('- job_')).length, 5)
  lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list', page: 2 })
  assert.match(lp.message, /第 2\/2 页/)
  assert.equal(lp.message.split('\n').filter((l) => l.startsWith('- job_')).length, 2)
  const bad = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list', page: 0 })
  assert.equal(bad.ok, false)
})

test('L2 幂等键：旧申请被拒/过期/失败后同一请求可重新登记（换轮次键），待审/已批/执行中/完成/不明仍复用原单', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const w = groupWhere({}, '20002', 2)
  const send = () => callTool(host, w, 'fish_request_action', { action: 'comment', url: VID, text: '轮次测试' })
  const r1 = await send()
  assert.equal(r1.ok, true)
  const j1 = /job_[a-f0-9]{32}/.exec(r1.message)[0]
  const base = runtime.store.snapshot().jobs[j1].idempotencyKey
  // 1) rejected → 换 :r2 重新登记新单
  await runtime.store.transact((db) => { db.jobs[j1].state = 'rejected' })
  const r2 = await send()
  assert.equal(r2.ok, true)
  const j2 = /job_[a-f0-9]{32}/.exec(r2.message)[0]
  assert.notEqual(j2, j1)
  assert.equal(runtime.store.snapshot().jobs[j2].state, 'pending')
  assert.equal(runtime.store.snapshot().jobs[j2].idempotencyKey, `${base}:r2`)
  // 2) 非终态（待审/已批准/执行中/已完成/结果不明）都复用原单，不新建
  for (const st of ['pending', 'approved', 'running', 'done', 'unknown']) {
    await runtime.store.transact((db) => { db.jobs[j2].state = st })
    const again = await send()
    assert.equal(again.ok, true, st)
    assert.match(again.message, new RegExp(j2), st)
    assert.match(again.message, /已经有记录/, st)
  }
  assert.equal(Object.keys(runtime.store.snapshot().jobs).length, 2)
  // 3) expired → 换 :r3；failed → 再换 :r4
  await runtime.store.transact((db) => { db.jobs[j2].state = 'expired' })
  const r3 = await send()
  const j3 = /job_[a-f0-9]{32}/.exec(r3.message)[0]
  assert.notEqual(j3, j2)
  assert.equal(runtime.store.snapshot().jobs[j3].idempotencyKey, `${base}:r3`)
  await runtime.store.transact((db) => { db.jobs[j3].state = 'failed' })
  const r4 = await send()
  const j4 = /job_[a-f0-9]{32}/.exec(r4.message)[0]
  assert.notEqual(j4, j3)
  assert.equal(runtime.store.snapshot().jobs[j4].idempotencyKey, `${base}:r4`)
  assert.equal(runtime.store.snapshot().jobs[j4].state, 'pending')
  // 4) 新单在待审时再发同请求：复用新单，不继续换轮次
  const r5 = await send()
  assert.match(r5.message, new RegExp(j4))
  assert.match(r5.message, /已经有记录/)
  clock.advance(1000)
  assert.equal(Object.keys(runtime.store.snapshot().jobs).length, 4)
})

test('L1 申请与待审文案：请主人在私聊里说批准或拒绝，不再要求回复编号/掐点批准', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const r = await callTool(host, groupWhere({}, '20002', 2), 'fish_request_action', { action: 'comment', url: VID, text: '文案检查' })
  assert.equal(r.ok, true)
  assert.match(r.message, /请主人在私聊里跟我说批准或拒绝就行/)
  assert.doesNotMatch(r.message, /回复编号/)
  assert.doesNotMatch(r.message, /分钟内批准或拒绝/)
  const lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(lp.ok, true)
  assert.match(lp.message, /主人在私聊里跟我说批准或拒绝就行/)
  assert.doesNotMatch(lp.message, /回复编号/)
})

test('request_action 输入校验：动作/文字/链接/多余参数；评论需正文、非评论不收正文', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  const w = ownerWhere()
  const cases = [
    [{ action: 'hack', url: VID }, /不支持/],
    [{ action: 'comment', url: VID }, /评论/],
    [{ action: 'comment', url: VID, text: '' }, /评论/],
    [{ action: 'comment', url: VID, text: 'x'.repeat(201) }, /太长/],
    [{ action: 'comment', url: VID, text: 'a\u0007b' }, /控制字符/],
    [{ action: 'danmaku', url: VID, text: '弹幕' }, null], // 允许登记（B 站）
    [{ action: 'danmaku', url: 'https://www.douyin.com/video/7123456789012345678', text: '弹幕' }, /抖音/],
    [{ action: 'coin', url: 'https://www.douyin.com/video/7123456789012345678' }, /抖音/],
    [{ action: 'like', url: VID, text: '多余' }, /不需要附加文字/],
    [{ action: 'like', url: 'https://example.com/x' }, /B 站或抖音/],
    [{ action: 'like', url: 'javascript:alert(1)' }, /视频链接/],
    [{ action: 'like', url: VID, extra: 1 }, /参数格式不对/],
    [{ action: 'like' }, /视频链接/],
  ]
  for (const [args, re] of cases) {
    const r = await callTool(host, w, 'fish_request_action', args)
    if (re === null) { assert.equal(r.ok, true, JSON.stringify(args)); continue }
    assert.equal(r.ok, false, JSON.stringify(args))
    assert.match(r.message, re, JSON.stringify(args))
  }
})

test('request_action 群配额用尽：policy.consume 拒绝后不创建申请（requests=1）', async () => {
  // groupLevel 清空：直接测底层上限（设置页里由档位换算）
  const { runtime, host } = await makeRuntime({ requests: 1, approvalTtlSeconds: 120, groupLevel: undefined })
  runtime.biliRead = fakeBiliReader()
  let r = await callTool(host, groupWhere(), 'fish_request_action', { action: 'like', url: VID })
  assert.equal(r.ok, true)
  assert.match(r.message, /2 分钟/)
  r = await callTool(host, groupWhere(), 'fish_request_action', { action: 'like', url: 'https://www.bilibili.com/video/BV1yy411c7mE' })
  assert.equal(r.ok, false)
  assert.match(r.message, /今日申请已达上限/)
  assert.equal(Object.keys(runtime.store.snapshot().jobs).length, 1)
})

test('群查询配额/冷却：viewDaily=1 时第二次被拒；冷却内被拒；不触达 reader 不重复扣', async () => {
  const { runtime, host, clock } = await makeRuntime({ viewDaily: 1, viewGroupDaily: 20, groupLevel: undefined })
  runtime.biliRead = fakeBiliReader({ async videoDetail(ref) { return { bvid: 'BV1xx411c7mD', title: '公开视频', url: 'https://www.bilibili.com/video/BV1xx411c7mD', public: true } } })
  let r = await callTool(host, groupWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, true)
  // 冷却内（<1500ms）再查 → COOLDOWN 文案
  r = await callTool(host, groupWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, false)
  assert.match(r.message, /查询太快|稍后/)
  clock.advance(5000)
  const callsBefore = runtime.biliRead.calls.length
  r = await callTool(host, groupWhere(), 'fish_view_video', { url: VID })
  assert.equal(r.ok, false)
  assert.match(r.message, /今日看视频次数已用完/)
  assert.equal(runtime.biliRead.calls.length, callsBefore, '配额拒绝时不触达平台读取')
})

test('owner 操作不占群配额；持久化 notices/usage 等命名空间不受工具污染', async () => {
  const { runtime, host } = await makeRuntime({ viewDaily: 1 })
  runtime.biliRead = fakeBiliReader()
  for (let i = 0; i < 3; i++) {
    const r = await callTool(host, ownerWhere(), 'fish_view_video', { url: VID })
    assert.equal(r.ok, true)
  }
  // 主人不消耗 usage；只有 jobs 是自己写的
  const snap = runtime.store.snapshot()
  assert.ok(!snap.usage || Object.keys(snap.usage).length === 0)
})

// ───────────── 日记 / 摘要 / 账号 / 浏览 ─────────────
test('read_diary：群内只看 publicOnly===true 且非作废；主人看全部非作废；默认 5 条最多 10 条', async () => {
  const { runtime, host } = await makeRuntime()
  const rows = []
  for (let i = 0; i < 12; i++) {
    rows.push({ id: 'd' + i, scopeKey: 's1', site: 'bili', url: `https://www.bilibili.com/video/BV1aa411c7m${'ABCDEFGHIJKL'[i]}`, title: `公开日记${i}`, author: '作者', summary: `公开摘要${i}`, at: 1000 + i, publicOnly: true, invalid: false })
  }
  rows.push({ id: 'p1', scopeKey: 's1', site: 'douyin', url: 'https://www.douyin.com/video/7123456789012345678', title: '私密日记标题', author: '作者', summary: '主人私密摘要', at: 2000, publicOnly: false, invalid: false })
  rows.push({ id: 'x1', scopeKey: 's1', site: 'bili', url: 'https://www.bilibili.com/video/BV1xx411c7mD', title: '作废日记', author: '作者', summary: '作废', at: 3000, publicOnly: true, invalid: true })
  rows.push({ id: 'old', title: 'v0.1 旧行', at: 9999 }) // 非当前形状：忽略
  runtime.store = { snapshot: () => ({ diary: rows }) }
  // owner 默认 5 条，最新在前；不含作废/旧行；包含私密
  let r = await callTool(host, ownerWhere(), 'fish_read_diary', {})
  assert.equal(r.ok, true)
  assert.match(r.message, /最近 5 条/)
  assert.match(r.message, /私密日记标题/)
  assert.match(r.message, /摘要：主人私密摘要/)
  assert.doesNotMatch(r.message, /作废日记|v0\.1 旧行/)
  assert.equal((r.message.match(/^   链接：https:\/\//gm) || []).length, 5)
  // owner limit=10 上限
  r = await callTool(host, ownerWhere(), 'fish_read_diary', { limit: 10 })
  assert.equal((r.message.match(/^   链接：https:\/\//gm) || []).length, 10)
  for (const bad of [0, 11, 1.5, '3']) {
    const rr = await callTool(host, ownerWhere(), 'fish_read_diary', { limit: bad })
    assert.equal(rr.ok, false, String(bad))
  }
  // 群友：只看 publicOnly 且非 invalid，不含私密/作废，不看摘要
  const g = await callTool(host, groupWhere(), 'fish_read_diary', { limit: 10 })
  assert.equal(g.ok, true)
  assert.doesNotMatch(g.message, /私密日记标题|主人私密摘要|作废日记/)
  assert.match(g.message, /公开日记11/)
  assert.doesNotMatch(g.message, /摘要：/)
  assert.equal((g.message.match(/^   链接：https:\/\//gm) || []).length, 10)
  // 空数据
  runtime.store = { snapshot: () => ({ diary: [] }) }
  assert.deepEqual(await callTool(host, ownerWhere(), 'fish_read_diary', {}), { ok: true, message: '还没有日记。' })
  assert.deepEqual(await callTool(host, groupWhere(), 'fish_read_diary', {}), { ok: true, message: '还没有可以公开分享的见闻。' })
})

test('fish_summary read/append：主人专属、追加、总长≤2000、空摘要默认文案', async () => {
  const { runtime, host, config } = await makeRuntime()
  assert.deepEqual(await callTool(host, ownerWhere(), 'fish_summary', { op: 'read' }), { ok: true, message: '暂无摘要。' })
  let r = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: '主人喜欢猫。' })
  assert.deepEqual(r, { ok: true, message: '已加入绑定主人的跨平台共享摘要。' })
  r = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: '最近在学做饭。' })
  assert.equal(r.ok, true)
  r = await callTool(host, ownerWhere(), 'fish_summary', { op: 'read' })
  assert.equal(r.ok, true)
  assert.match(r.message, /主人喜欢猫。/)
  assert.match(r.message, /最近在学做饭。/)
  assert.ok(String(await runtime.memory.getSharedSummary(config.owner)).includes('最近在学做饭。'))
  // 空 / 全空白 / 超长 / 非字符串
  for (const args of [{}, { text: '' }, { text: '   ' }, { text: 'x'.repeat(2001) }, { text: 123 }, { text: '好', extra: 1 }]) {
    const rr = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', ...args })
    assert.equal(rr.ok, false, JSON.stringify(args))
  }
  // op 缺失/未知、read 带多余参数：拒绝
  for (const args of [{}, { op: 'write', text: '好' }, { text: '好' }, { op: 'read', text: '好' }]) {
    assert.equal((await callTool(host, ownerWhere(), 'fish_summary', args)).ok, false, JSON.stringify(args))
  }
  // 追加会超 2000 → 拒绝且保留原文
  const big = 'a'.repeat(1900)
  const rr = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: big })
  assert.equal(rr.ok, true)
  const too = await callTool(host, ownerWhere(), 'fish_summary', { op: 'append', text: 'b'.repeat(200) })
  assert.equal(too.ok, false)
  assert.match(too.message, /2000/)
  // 群内不暴露主人专属的读/写摘要；即使拿到主人定义后切到群会话也会被拒
  assert.equal(namesFor(host, groupWhere()).includes('fish_summary'), false)
  for (const op of ['read', 'append']) {
    const x = await callToolAs(host, 'fish_summary', { op, ...(op === 'append' ? { text: '群友想写' } : {}) }, () => ({ target: groupWhere().target, session: groupWhere().session }))
    assert.equal(x.ok, false)
    assert.equal(x.message, '该工具仅限绑定主人私聊。')
  }
  assert.doesNotMatch(String(await runtime.memory.getSharedSummary(config.owner)), /群友想写/)
})

test('manage_account：list/select/login 走 accounts 服务；参数校验；群内拒绝', async () => {
  const { runtime, host } = await makeRuntime()
  const calls = []
  runtime.accounts = {
    async list() { calls.push(['list']); return [{ site: 'bili', uid: '12345', nickname: '小鱼' }, { site: 'douyin', uid: '67890' }] },
    async select(site, uid) { calls.push(['select', site, uid]) },
    async openLogin(site) { calls.push(['openLogin', site]) },
  }
  let r = await callTool(host, ownerWhere(), 'fish_manage_account', { action: 'list' })
  assert.equal(r.ok, true)
  assert.match(r.message, /B 站：12345（小鱼）/)
  assert.match(r.message, /抖音：67890/)
  r = await callTool(host, ownerWhere(), 'fish_manage_account', { action: 'select', site: 'douyin', uid: '67890' })
  assert.equal(r.ok, true)
  assert.match(r.message, /已选用抖音账号 67890/)
  r = await callTool(host, ownerWhere(), 'fish_manage_account', { action: 'login', site: 'bili' })
  assert.equal(r.ok, true)
  assert.match(r.message, /电脑/)
  assert.deepEqual(calls, [['list'], ['select', 'douyin', '67890'], ['openLogin', 'bili']])
  for (const args of [{ action: 'delete' }, { action: 'select', site: 'bili' }, { action: 'select', site: 'kuaishou', uid: '1' }, { action: 'login' }, { action: 'list', extra: 1 }]) {
    const rr = await callTool(host, ownerWhere(), 'fish_manage_account', args)
    assert.equal(rr.ok, false, JSON.stringify(args))
  }
  assert.equal(namesFor(host, groupWhere()).includes('fish_manage_account'), false)
  const g = await callToolAs(host, 'fish_manage_account', { action: 'list' }, () => ({ target: groupWhere().target, session: groupWhere().session }))
  assert.equal(g.message, '该工具仅限绑定主人私聊。')
})

test('browse_now：手动触发 browse.run（不受 autoBrowse 限制）、两站互不阻塞、无人发消息', async () => {
  const { runtime, host, config } = await makeRuntime({ autoBrowse: false, bili: '12345', douyin: true, douyinUid: '67890' })
  const runs = []
  runtime.browse = {
    async run(input) {
      runs.push(input)
      if (input.site === 'bili') return { viewed: 2 }
      throw Object.assign(new Error('需要登录'), { code: 'PLATFORM_LOGIN' })
    },
  }
  let r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'now' })
  assert.equal(r.ok, true)
  assert.equal(runs.length, 2)
  assert.equal(runs[0].site, 'bili')
  assert.equal(runs[0].manual, true)
  assert.equal(runs[0].accountId, '12345')
  assert.equal(runs[0].robotKey, stableKey('robot', 'qq', 'bot1', '555000').slice(0, 24))
  assert.equal(runs[1].site, 'douyin')
  assert.equal(runs[1].accountId, '67890')
  assert.match(r.message, /B 站：浏览了 2 个/)
  assert.match(r.message, /抖音：需要登录或验证/)
  assert.equal(host.sent.length, 0)
  // 只跑指定站点
  runs.length = 0
  runtime.browse = { async run(input) { runs.push(input); return { viewed: 1 } } }
  r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'now', site: 'douyin' })
  assert.equal(runs.length, 1)
  assert.equal(runs[0].site, 'douyin')
  assert.match(r.message, /抖音：浏览了 1 个/)
  assert.doesNotMatch(r.message, /B 站/)
  // 参数错误
  for (const args of [{ op: 'now', site: 'kuaishou' }, { op: 'now', site: 'all', extra: 1 }, { site: 'all' }, { op: 'run' }]) {
    const rr = await callTool(host, ownerWhere(), 'fish_browse', args)
    assert.equal(rr.ok, false)
  }
  assert.equal(namesFor(host, groupWhere()).includes('fish_browse'), false)
  const g = await callToolAs(host, 'fish_browse', { op: 'now' }, () => ({ target: groupWhere().target, session: groupWhere().session }))
  assert.equal(g.message, '该工具仅限绑定主人私聊。')
  void config
})

test('accountUid（W1 实际键）优先、旧 bili 兼容回退：browse_now 的 accountId 与 request_action 的 accountRef/幂等键', async () => {
  const { runtime, host } = await makeRuntime({ accountUid: '77777', bili: '12345', douyin: true, douyinUid: '67890' })
  runtime.biliRead = fakeBiliReader()
  const runs = []
  runtime.browse = { async run(input) { runs.push(input); return { viewed: 1 } } }
  let r = await callTool(host, ownerWhere(), 'fish_browse', { op: 'now' })
  assert.equal(r.ok, true)
  assert.equal(runs[0].accountId, '77777', 'B 站优先用 accountUid')
  assert.equal(runs[1].accountId, '67890')
  // accountUid 为空/未配 → 回退旧键 bili
  const legacy = await makeRuntime({ accountUid: '', bili: '12345' })
  const runs2 = []
  legacy.runtime.browse = { async run(input) { runs2.push(input); return { viewed: 1 } } }
  r = await callTool(legacy.host, ownerWhere(), 'fish_browse', { op: 'now', site: 'bili' })
  assert.equal(r.ok, true)
  assert.equal(runs2[0].accountId, '12345', '旧 bili 键仍兼容')
  // request_action：accountRef.accountId 与幂等键都取 accountUid（旧键回退）
  r = await callTool(host, ownerWhere(), 'fish_request_action', { action: 'comment', url: VID, text: '账号键优先' })
  assert.equal(r.ok, true)
  const jobId = /job_[a-f0-9]{32}/.exec(r.message)[0]
  const job = runtime.store.snapshot().jobs[jobId]
  assert.equal(job.accountRef.accountId, '77777')
  assert.equal(job.idempotencyKey, stableKey('fish-request', 'qq', 'private', '10001', '10001', 'comment', 'bili', VID, '账号键优先', '77777').slice(0, 32))
  r = await callTool(legacy.host, ownerWhere(), 'fish_request_action', { action: 'comment', url: VID, text: '旧键回退' })
  assert.equal(r.ok, true)
  const jobId2 = /job_[a-f0-9]{32}/.exec(r.message)[0]
  const job2 = legacy.runtime.store.snapshot().jobs[jobId2]
  assert.equal(job2.accountRef.accountId, '12345')
})

// ───────────── 注册接线 ─────────────
test('register 接线：router.setTransport 直连宿主私聊（仅提醒用途）；dispose 清理定时器与 transport', async () => {
  const { runtime, host } = await makeRuntime()
  const bot = {
    id: 'bot1', platform: 'qq', selfId: '555000', status: 'online',
    async sendMessage(chatId, arg, opts) { host.sent.push({ chatId, arg, opts }); return { messageId: 'msg_' + host.sent.length } },
  }
  // 重新注册一个新 runtime 的 host，带真实 bot
  const h2 = await makeRuntime()
  h2.host.bots.get = () => bot
  h2.host.bots.list = () => [bot]
  // 已经注册过的 runtime 会幂等返回；因此对 h2 的同一个 runtime 无需再次注册（transport 在首次注册时未拿到 bot）。
  // 这里单独验证“注册时 host 有 bot”的场景。
  const h3 = await makeRuntime()
  h3.host.bots.get = () => bot
  h3.host.bots.list = () => [bot]
  // 手动再触发一次 transport 注入：直接调用 router.replyText(direct) 会走 host.bots 回退逻辑
  const res = await h3.runtime.router.replyText(
    { platform: 'qq', kind: 'private', botId: 'bot1', selfId: '555000', chatId: '10001', senderId: 'system', text: 'hi' },
    '提醒：主人请看电脑',
    { direct: true, privateOnly: true, purpose: 'notify' },
  )
  assert.equal(res.ok, true, JSON.stringify(res))
  assert.equal(host.sent.length + h3.host.sent.length, 1)
  // 私聊才允许提醒：privateOnly 发群被拒
  const bad = await h3.runtime.router.replyText({ platform: 'qq', kind: 'group', botId: 'bot1', selfId: '555000', chatId: 'g1', senderId: 'system', text: 'x' }, 'x', { direct: true, privateOnly: true })
  assert.equal(bad.ok, false)
  // dispose 清理定时器
  assert.equal(h3.host.intervals.length, 1)
  for (const fn of h3.host.disposers) fn()
  assert.equal(h3.host.intervals.length, 0)
  // 重注册后可再挂载
  const r2 = await h3.runtime.tools.register(h3.host.ctx, h3.runtime)
  assert.equal(r2.registered, toolNames.length)
  void runtime; void host
})

test('register 接线：job.done → social.record（仅成功且有回执）；心跳先 tick 再 notify.flush，异常只记日志', async () => {
  const { runtime, host, clock } = await makeRuntime()
  const recorded = []
  runtime.social = { async record(e) { recorded.push(e) } }
  const job = { id: 'job_' + 'a'.repeat(32), state: 'done', action: 'like', target: { site: 'bili', bvid: 'BV1xx411c7mD', url: VID }, receipt: { id: 'rcpt_9' }, finishedAt: clock.now() }
  runtime.bus.emit('job.done', { job })
  await new Promise((r) => setImmediate(r))
  assert.equal(recorded.length, 1)
  assert.equal(recorded[0].ownerId, '10001')
  assert.equal(recorded[0].site, 'bili')
  assert.equal(recorded[0].kind, 'like')
  assert.equal(recorded[0].targetId, 'BV1xx411c7mD')
  assert.equal(recorded[0].receiptId, 'rcpt_9')
  // 失败终态 / 无回执不记账
  runtime.bus.emit('job.done', { job: { ...job, state: 'failed' } })
  runtime.bus.emit('job.done', { job: { ...job, receipt: null } })
  await new Promise((r) => setImmediate(r))
  assert.equal(recorded.length, 1)
  // 心跳：tick 抛错只 warn；notify.flush 仍执行
  const order = []
  runtime.tick = async () => { order.push('tick'); throw new Error('内部错误 token=abc') }
  runtime.notify = { flush: async () => { order.push('flush'); return { sent: 0, pending: 0 } } }
  await host.intervals[0].fn()
  assert.deepEqual(order, ['tick', 'flush'])
  assert.ok(host.logs.some(([lvl, msg]) => lvl === 'warn' && /鱼游记定时任务失败/.test(msg)))
  assert.ok(!host.logs.some(([, msg]) => /token=abc/.test(msg)), '日志不带原始错误细节')
})

test('迁移不再给 AI：主人/群都看不到 fish_migrate_*，旧名调用拿不到定义（面板「迁移」照旧）', async () => {
  const { runtime, host } = await makeRuntime()
  let touched = 0
  runtime.migrate = new Proxy({}, { get() { touched += 1; return async () => ({}) } })
  for (const where of [ownerWhere(), groupWhere()]) {
    assert.equal(namesFor(host, where).some((n) => n.startsWith('fish_migrate')), false)
    for (const name of ['fish_migrate_status', 'fish_migrate_dryrun', 'fish_migrate_apply', 'fish_migrate_rollback']) {
      assert.equal((await callTool(host, where, name, { confirm: true })).hidden, true, name)
    }
  }
  assert.equal(touched, 0)
})

test('B7 展示正文别名：replyComment 工单在待审列表与进度里也显示打码正文', async () => {
  const { runtime, host } = await makeRuntime()
  const created = await runtime.jobs.create({
    actor: { platform: 'qq', userId: '20002', role: 'member' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'replyComment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
    payload: { message: '楼中楼回复带手机号 13800138000', rootRpid: '456' },
    idempotencyKey: 'b7-display-1',
  })
  const lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(lp.ok, true)
  assert.match(lp.message, /回复评论/)
  assert.match(lp.message, /楼中楼回复/)
  assert.equal(lp.message.includes('13800138000'), false, '列表里只能是打码正文')
  const cp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: created.id })
  assert.equal(cp.ok, true)
  assert.match(cp.message, /内容：/)
  assert.match(cp.message, /楼中楼回复/)
  assert.equal(cp.message.includes('13800138000'), false, '进度里只能是打码正文')
})

test('F7/F11 审批预览：text 空串回落 message；element 是卡片对象时给安全摘要，不出现 [object Object]', async () => {
  const { runtime, host } = await makeRuntime()
  await runtime.jobs.create({
    actor: { platform: 'qq', userId: '20002', role: 'member' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'replyComment',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111' },
    payload: { text: '   ', message: '别名正文', rootRpid: '456' },
    idempotencyKey: 'f7-display-1',
  })
  await runtime.jobs.create({
    actor: { platform: 'qq', userId: '20002', role: 'member' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'dmSendVideo',
    target: { site: 'bili', kind: 'user', uid: '1001' },
    payload: { element: { type: 'card', data: { title: '卡片标题', text: '卡片正文 13800138000' } } },
    idempotencyKey: 'f11-card-1',
  })
  const lp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'list' })
  assert.equal(lp.ok, true)
  assert.match(lp.message, /别名正文/, 'F7：text 空串时预览回落到 message')
  assert.match(lp.message, /［卡片］/, 'F11：element 对象给安全摘要')
  assert.match(lp.message, /卡片标题/)
  assert.equal(lp.message.includes('[object Object]'), false)
  assert.equal(lp.message.includes('13800138000'), false, '摘要同样走打码')
})

test('N2 投币预览与建单用归一冻结枚数：payload 仅 count:2 → 冻结 coins:2 且预览显示 2；request_action 按 config.coins 透传', async () => {
  const { runtime, host, config } = await makeRuntime()
  runtime.biliRead = fakeBiliReader()
  config.coins = 1
  const created = await runtime.jobs.create({
    actor: { platform: 'qq', userId: '20002', role: 'member' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'coin',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', upId: '1001' },
    payload: { count: 2 },
    idempotencyKey: 'n2-count-2',
  })
  const snap = runtime.store.snapshot().jobs[created.id]
  assert.equal(snap.payload.coins, 2, '仅 count:2 在创建时归一并冻结 coins=2')
  assert.equal(snap.payload.count, 2)
  let cp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: created.id })
  assert.equal(cp.ok, true)
  assert.match(cp.message, /投币数：2/, cp.message)
  assert.equal(cp.message.includes('投币数：1'), false)

  // 缺省：按创建时 config.coins=1 冻结，预览显示 1。
  const created2 = await runtime.jobs.create({
    actor: { platform: 'qq', userId: '20002', role: 'member' },
    origin: { platform: 'qq', kind: 'group', chatId: 'g1', senderId: '20002' },
    action: 'coin',
    target: { site: 'bili', kind: 'video', bvid: 'BV1xx4114111', upId: '1001' },
    payload: undefined,
    idempotencyKey: 'n2-default-1',
  })
  const snap2 = runtime.store.snapshot().jobs[created2.id]
  assert.equal(snap2.payload.coins, 1)
  cp = await callTool(host, ownerWhere(), 'fish_requests', { op: 'progress', code: created2.id })
  assert.match(cp.message, /投币数：1/, cp.message)

  // 工具入口 request_action coin：{coins: config.coins} 冻结进单（不再把 0 强行写成 1）。
  config.coins = 2
  const r = await callTool(host, ownerWhere(), 'fish_request_action', { action: 'coin', url: VID })
  assert.equal(r.ok, true, r.message)
  const m = /job_[a-f0-9]{32}/.exec(r.message)
  assert.ok(m, r.message)
  const snap3 = runtime.store.snapshot().jobs[m[0]]
  assert.equal(snap3.action, 'coin')
  assert.equal(snap3.payload.coins, 2)
})

// ───────────── 抖音能力补全（2026-12-23）─────────────
const DY_SHARE = '7.43 复制打开抖音，看看【猫猫的作品】猫咪学会开门了 # 萌宠 https://v.douyin.com/iAbCdEf/ Xyz:/ a@B.Ok 01/02'

test('view_video：整段分享文案里挑出抖音短链 / B 站链接 / 裸 BV 号；没有可用链接照旧拒绝', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.douyinRead = fakeDouyinReader()
  runtime.biliRead = fakeBiliReader()
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE })
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(runtime.douyinRead.calls.at(-1), ['videoDetail', 'https://v.douyin.com/iAbCdEf/'])
  clock.advance(5000)
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: '【猫猫合集-哔哩哔哩】 https://b23.tv/AbCdEf1。' })
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(runtime.biliRead.calls.find((c) => c[0] === 'resolveInput'), ['resolveInput', 'https://b23.tv/AbCdEf1'])
  clock.advance(5000)
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: '看看这个 BV1xx411c7mD 好好笑' })
  assert.equal(r.ok, true, r.message)
  assert.equal(runtime.biliRead.calls.filter((c) => c[0] === 'resolveInput').at(-1)[1], 'https://www.bilibili.com/video/BV1xx411c7mD')
  // 文案里先出现站外链接也跳过，挑抖音
  clock.advance(5000)
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: '广告 https://example.com/x 正片 https://www.douyin.com/video/7123456789012345678' })
  assert.equal(r.ok, true, r.message)
  assert.equal(runtime.douyinRead.calls.at(-1)[1], 'https://www.douyin.com/video/7123456789012345678')
  for (const bad of ['今天天气不错', '看 https://example.com/v/1 这个', 'x'.repeat(2001)]) {
    const b = await callTool(host, ownerWhere(), 'fish_view_video', { url: bad })
    assert.equal(b.ok, false, bad.slice(0, 20))
  }
  const defs = defsFor(host, ownerWhere())
  const view = defs.find((d) => d.name === 'fish_view_video')
  assert.match(view.description, /引用/)
  assert.match(view.description, /分享文案/)
  assert.deepEqual(view.properties.detail.enum, ['fast', 'normal', 'deep'])
  assert.ok(view.properties.question)
})

test('view_video：detail/question 传给 understand（带 comments:true）；不传只给公开信息；理解失败降级；群里 deep 降常规', async () => {
  const { runtime, host, clock } = await makeRuntime()
  runtime.douyinRead = fakeDouyinReader()
  const calls = []
  runtime.understand = {
    async understand(video, opts) {
      calls.push({ video, opts })
      return { summary: '猫用爪子扒开了门', points: ['先跳上门把', '再用力一拉'], sources: ['title', 'subtitles', 'comments'] }
    },
  }
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE })
  assert.equal(r.ok, true)
  assert.equal(calls.length, 0, '没要档位/问题时不看内容')
  assert.doesNotMatch(r.message, /看了/)
  clock.advance(5000)
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, detail: 'normal', question: '猫是怎么开门的？' })
  assert.equal(r.ok, true, r.message)
  assert.equal(calls.length, 1)
  assert.deepEqual(calls[0].opts, { depth: 'normal', question: '猫是怎么开门的？', comments: true })
  assert.equal(calls[0].video.site, 'douyin')
  assert.equal(calls[0].video.title, '抖音视频')
  assert.match(r.message, /抖音视频/)
  assert.match(r.message, /看了（常规）：猫用爪子扒开了门/)
  assert.match(r.message, /- 先跳上门把/)
  assert.match(r.message, /依据：标题、字幕、评论/)
  // 只带问题：默认常规档
  clock.advance(5000)
  await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, question: '好看吗' })
  assert.equal(calls.at(-1).opts.depth, 'normal')
  clock.advance(5000)
  await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, detail: 'FAST' })
  assert.deepEqual(calls.at(-1).opts, { depth: 'fast', comments: true })
  // 群里 deep → normal
  clock.advance(5000)
  r = await callTool(host, groupWhere(), 'fish_view_video', { url: DY_SHARE, detail: 'deep' })
  assert.equal(r.ok, true, r.message)
  assert.equal(calls.at(-1).opts.depth, 'normal')
  assert.match(r.message, /群里最多看到常规档/)
  // 参数校验
  for (const args of [{ url: DY_SHARE, detail: 'ultra' }, { url: DY_SHARE, question: 'a\u0007b' }, { url: DY_SHARE, question: 'x'.repeat(201) }]) {
    const b = await callTool(host, ownerWhere(), 'fish_view_video', args)
    assert.equal(b.ok, false, JSON.stringify(args).slice(0, 60))
  }
  // 理解失败：仍给公开信息
  clock.advance(5000)
  runtime.understand = { async understand() { throw new Error('model down SECRET') } }
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, detail: 'normal' })
  assert.equal(r.ok, true)
  assert.match(r.message, /抖音视频/)
  assert.match(r.message, /没看成视频内容/)
  assert.doesNotMatch(r.message, /SECRET/)
  // 理解服务没接：如实说
  clock.advance(5000)
  runtime.understand = null
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, detail: 'fast' })
  assert.equal(r.ok, true)
  assert.match(r.message, /视频理解服务还没就绪/)
})

test('view_video 带 keyword（原 search_comments）：抖音按关键词搜一级评论和楼中楼，大小写不敏感，读评论参数正确，仅主人可用', async () => {
  const { runtime, host } = await makeRuntime()
  const got = []
  runtime.douyinRead = fakeDouyinReader({
    async comments(ref, opts) {
      got.push({ ref, opts })
      return {
        comments: [
          { cid: '1', text: '这只猫好聪明 Cat', author: '甲', likes: 12, replies: [{ cid: '11', text: 'cat 真会开门', author: '乙', likes: 0 }] },
          { cid: '2', text: '狗也会', author: '丙', likes: 3, replies: [] },
          { cid: '3', text: '', author: '丁', replies: [] },
        ],
      }
    },
  })
  const r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, keyword: 'CAT' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /找到 2 条提到「CAT」/)
  assert.match(r.message, /翻了 3 条评论/)
  assert.match(r.message, /1\. 甲：这只猫好聪明 Cat（12 赞）/)
  assert.match(r.message, /2\. \[楼中楼\] 乙：cat 真会开门/)
  assert.equal(got[0].ref.url, 'https://v.douyin.com/iAbCdEf/')
  assert.equal(got[0].opts.includeReplies, true)
  assert.equal(got[0].opts.pages, 3)
  assert.equal(got[0].opts.limit, 50)
  assert.ok(got[0].opts.signal instanceof AbortSignal)
  // 群里 fish_view_video 的定义不含 keyword/limit；手写 keyword（含空串）也按主人专属拒绝，不读评论
  const gDef = defsFor(host, groupWhere()).find((d) => d.name === 'fish_view_video')
  assert.equal('keyword' in gDef.properties, false)
  assert.equal('limit' in gDef.properties, false)
  assert.ok('keyword' in defsFor(host, ownerWhere()).find((d) => d.name === 'fish_view_video').properties)
  const before = got.length
  for (const keyword of ['cat', '', null]) {
    const g = await callTool(host, groupWhere(), 'fish_view_video', { url: DY_SHARE, keyword })
    assert.deepEqual(g, { ok: false, message: '该工具仅限绑定主人私聊。' }, String(keyword))
  }
  assert.equal(got.length, before)
  // 没命中
  const none = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, keyword: '兔子' })
  assert.equal(none.ok, true)
  assert.match(none.message, /没找到「兔子」/)
  // 校验
  for (const args of [{ url: DY_SHARE, keyword: '' }, { url: DY_SHARE, keyword: 'x'.repeat(31) }, { url: DY_SHARE, keyword: 'a', limit: 0 }, { url: DY_SHARE, keyword: 'a', limit: 21 }, { url: 'https://example.com/1', keyword: 'a' }, { url: DY_SHARE, keyword: 'a', foo: 1 }, { url: DY_SHARE, keyword: 'a', detail: 'fast' }, { url: DY_SHARE, keyword: 'a', question: '?' }, { url: DY_SHARE, limit: 3 }]) {
    const b = await callTool(host, ownerWhere(), 'fish_view_video', args)
    assert.equal(b.ok, false, JSON.stringify(args).slice(0, 80))
  }
})

test('search_comments：B 站翻页 + 热评 + 楼中楼预览 + 补读楼（最多 5 楼）+ 条数上限 + 去重', async () => {
  const { runtime, host } = await makeRuntime()
  const pages = []
  const threads = []
  const mk = (rpid, text, extra = {}) => ({ rpid, author: { name: 'U' + rpid }, text, content: text, likes: 1, replyCount: 0, replies: [], ...extra })
  runtime.biliRead = fakeBiliReader({
    async comments(ref, opts) {
      pages.push(opts.page)
      if (opts.page === 1) {
        return {
          hots: [mk('1', '热评：猫猫')],
          items: [mk('1', '热评：猫猫'), mk('2', '楼主', { replyCount: 9, replies: [mk('21', '预览里的猫猫')] }), ...Array.from({ length: 6 }, (_, i) => mk('3' + i, '无关', { replyCount: 2 }))],
          hasMore: true,
        }
      }
      return { items: [mk('4', '第二页猫猫')], hasMore: false }
    },
    async thread(ref, rpid, opts) {
      threads.push(rpid)
      if (rpid === '2') return { items: [mk('22', '楼里猫猫'), mk('21', '预览里的猫猫')] }
      throw new Error('楼读不到')
    },
  })
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD', keyword: '猫猫' })
  assert.equal(r.ok, true, r.message)
  assert.deepEqual(pages, [1, 2])
  assert.deepEqual(threads, ['2', '30', '31', '32', '33'], '只补读 5 楼；某楼失败不影响整体')
  assert.match(r.message, /找到 4 条/)
  assert.equal((r.message.match(/预览里的猫猫/g) || []).length, 1, '同一条楼中楼不重复')
  assert.match(r.message, /\[楼中楼\] U22：楼里猫猫/)
  // limit=1：找到一条就不再翻页
  pages.length = 0
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD', keyword: '猫猫', limit: 1 })
  assert.match(r.message, /找到 1 条/)
  assert.deepEqual(pages, [1])
})

test('search_comments：超时交付已找到的部分并注明；读取出错走统一错误文案', async () => {
  const { runtime, host } = await makeRuntime()
  runtime.config.commentSearchTimeoutMs = 50
  let aborted = false
  runtime.biliRead = fakeBiliReader({
    async comments(ref, opts) {
      if (opts.page === 1) return { items: [{ rpid: '1', author: { name: '甲' }, text: '猫猫一号', replies: [] }], hasMore: true }
      return await new Promise(() => {}) // 第二页一直不回
    },
  })
  runtime.douyinRead = fakeDouyinReader({
    async comments(ref, opts) {
      return await new Promise((_, reject) => opts.signal.addEventListener('abort', () => { aborted = true; reject(new Error('aborted')) }))
    },
  })
  let r = await callTool(host, ownerWhere(), 'fish_view_video', { url: 'https://www.bilibili.com/video/BV1xx411c7mD', keyword: '猫猫' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /找到 1 条/)
  assert.match(r.message, /到时间了/)
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, keyword: '猫猫' })
  assert.equal(r.ok, true, r.message)
  assert.match(r.message, /没找到「猫猫」.*到时间了/)
  assert.equal(aborted, true, '超时会中止抖音读取')
  const verify = Object.assign(new Error('captcha token=abc'), { code: 'PLATFORM_VERIFY' })
  runtime.douyinRead = fakeDouyinReader({ async comments() { throw verify } })
  r = await callTool(host, ownerWhere(), 'fish_view_video', { url: DY_SHARE, keyword: '猫猫' })
  assert.equal(r.ok, false)
  assert.doesNotMatch(r.message, /token=abc/)
})
