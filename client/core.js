/**
 * 鱼游记 · 主人面板十页纯渲染内核（归属：panel，W14；D04）。
 *
 * 无构建、零依赖、无 DOM/网络访问：只把脱敏后的 state 变成虚拟节点树
 * {tag, attrs, children}。client/app.js 负责把节点树挂到页面；测试可用 node:vm 直接渲染断言。
 *
 * 安全约定：
 * - 平台/视频/私信/搜索文本一律作为文本节点（children 里的字符串）输出，绝不拼 HTML；
 * - 平台提供的链接只在 ^https?:// 校验通过后才生成 href，否则只显示文字；
 * - 审批 / 拒绝 / 分享确认 / 暂停恢复按钮只在主人面板（canApprove）时渲染。
 *
 * 参考：vendor/bilibili-browse-64e30a7/client/Panel.tsx、Accounts.tsx 的分页与卡片结构
 * （CC BY-NC-SA 4.0，提交 64e30a7）；本文件为纯手写静态实现，不含上游代码原文。
 */
(function (root) {
  const PAGES = [
    { id: 'overview', title: '总览', subtitle: '大肥鱼现在好不好、有没有事等你处理。',
      tip: '先看「需要注意」；数字卡片可以点，点了直接跳到对应页。' },
    { id: 'accounts', title: '账号管理', subtitle: 'B 站、抖音登没登上，现在用的是哪个号。',
      tip: '没登录就点卡片上的绑定或扫码按钮；不确定时点「检查登录状态」问一下平台。' },
    { id: 'interests', title: '兴趣作息', subtitle: '大肥鱼喜欢看什么、几点去刷视频。',
      tip: '想换话题或时间，点左下「设置」→「自己刷视频」。' },
    { id: 'dm', title: '私信与跨平台聊天', subtitle: '私信开没开，做不到的事会怎么回人家。',
      tip: '这页只看不改，也不显示私信原文；要开关私信去「设置」→「常用」。' },
    { id: 'understand', title: '视频理解与模型设置', subtitle: '大肥鱼看视频看多仔细，截了哪些画面。',
      tip: '嫌它看得太粗或太慢，去「设置」→「自己刷视频」改「看多仔细」。' },
    { id: 'shares', title: '分享与推送', subtitle: '大肥鱼想往群里发的视频，都先在这等你点头。',
      tip: '看一眼标题和理由，点「同意分享」或「跳过」；同意后再点「确认投递」才会真的发出去。' },
    { id: 'social', title: '关注收藏', subtitle: '大肥鱼自己点过的赞、发过的评论、关注过的人。',
      tip: '只用来翻记录；没成功的动作会标红，写着原因。' },
    { id: 'journal', title: '冲浪日记与记忆', subtitle: '大肥鱼刷完视频写的日记，和它记住的东西。',
      tip: '用上面的按钮切换「当前账号」和「旧网上冲浪记录」。' },
    { id: 'permissions', title: '权限管理', subtitle: '群友能让大肥鱼做什么，每天能用几次。',
      tip: '想放开或收紧，去「设置」→「群友」。' },
    { id: 'diagnostics', title: '操作记录与故障诊断', subtitle: '最近做过什么、哪里出过错。',
      tip: '出问题先看「诊断汇总」里的失败原因；平台老出错可以先点「先停一停」。' },
  ]

  const SITE_LABELS = { bili: 'B 站', douyin: '抖音', qq: 'QQ 机器人' }
  const ACTION_LABELS = {
    like: '点赞', favorite: '收藏', follow: '关注', unfollow: '取消关注', comment: '发布评论',
    replyComment: '回复评论', coin: '投币', danmaku: '发送弹幕', share: '分享到群',
    dmReply: '私信回复', dmSendVideo: '私信发送视频',
    collectSticker: '收藏表情',
  }
  const DIARY_SCOPES = { live: '当前账号', legacy: '旧网上冲浪记录' }
  const DEPTH_LABELS = { fast: '快读', normal: '常规', deep: '细看' }
  const PAUSE_LABELS = { verify: '要人工过验证', login_required: '登录掉了', restricted: '被平台限制', rate_limit: '被限流', manual: '你手动暂停的', blocked: '被平台拦住' }
  const EVENT_LABELS = {
    'gateway.failed': '动作失败', 'gateway.refused': '动作被拒', 'gateway.ticket': '建了审批单', 'gateway.unknown': '结果不明',
    'identity.bind.confirmed': '账号绑定', 'identity.bind.revoked': '解除绑定', 'job.approve_denied': '批准被拦', 'job.reject_denied': '驳回被拦',
    'job.restart_recovered': '重启后接上', 'notify.blocked': '平台拦住', 'notify.failed': '提醒没发出', 'notify.paused': '暂停平台',
    'notify.queued': '提醒排队', 'notify.resumed': '恢复平台', 'tool.call': '工具调用',
    'job.created': '任务创建', 'job.approved': '任务获批', 'job.rejected': '任务驳回', 'job.running': '任务执行中',
    'job.done': '任务完成', 'job.unknown': '任务结果不明', 'job.failed': '任务失败',
  }
  // 帧库按视频归组：同一视频的多张截图合成一行
  const groupFrames = (frames) => {
    const map = new Map()
    for (const f of frames) {
      const x = one(f)
      const k = compact(x.site) + '|' + (compact(x.videoId) || compact(x.title))
      if (!map.has(k)) map.set(k, [])
      map.get(k).push(f)
    }
    return [...map.values()]
  }

  const S = String
  const A = Array

  function isArray(v) { return A.isArray(v) }
  function list(v) { return A.isArray(v) ? v : [] }
  function one(v) { return v && typeof v === 'object' ? v : {} }
  function textOf(v) { return typeof v === 'string' ? v : v === null || v === undefined ? '' : S(v) }

  function h(tag, attrs, ...children) {
    const out = []
    const push = (c) => {
      if (c === null || c === undefined || c === false || c === true) return
      if (A.isArray(c)) { for (const x of c) push(x); return }
      out.push(c)
    }
    for (const c of children) push(c)
    return { tag, attrs: attrs || {}, children: out }
  }

  function txt(value) { return { tag: '#text', text: textOf(value) } }

  function compact(value) { return textOf(value).replace(/\s+/g, ' ').trim() }

  function safeHref(url) {
    const u = compact(url)
    if (!/^https?:\/\/[^\s]+$/i.test(u)) return ''
    if (/[<>"']/.test(u)) return ''
    return u
  }

  function extLink(url, label) {
    const href = safeHref(url)
    const text = compact(label || url) || '（无链接）'
    if (!href) return h('span', { class: 'url-text' }, text)
    return h('a', { class: 'url-link', href, target: '_blank', rel: 'noreferrer no-openner' }, text)
  }

  function pad2(n) { return (n < 10 ? '0' : '') + S(n) }
  function dayParts(ms) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return null
    const d = new Date(n + 8 * 3600 * 1000) // 统一按北京时间展示
    const s = d.toISOString()
    return { day: s.slice(0, 10), time: s.slice(11, 16), md: s.slice(5, 10) }
  }
  function fmtTime(ms) {
    const p = dayParts(ms)
    return p ? `${p.md} ${p.time}` : '—'
  }
  function fmtDayTime(ms) {
    const p = dayParts(ms)
    return p ? `${p.day} ${p.time}` : '—'
  }
  function fmtClock(ms) {
    const p = dayParts(ms)
    return p ? p.time : '—'
  }

  function canApprove(state) {
    const v = one(one(state).viewer)
    return v.role === 'owner' && v.panel === true && v.canApprove === true
  }

  function badge(label, tone) {
    return h('span', { class: `badge tone-${tone || 'muted'}` }, textOf(label))
  }

  function badgeTone(status) {
    const s = compact(status)
    if (s === '正常' || s === '已送达' || s === '可用') return 'ok'
    if (s === '未知' || s === '待主人确认' || s === '结果不明') return 'muted'
    if (s === '未通过/平台不支持') return 'muted'
    return 'warn'
  }

  function valText(row) {
    const r = one(row)
    if (r.kind === 'flag') return r.value === true ? '开' : '关'
    if (r.kind === 'list') {
      const xs = list(r.value).map(compact).filter(Boolean)
      return xs.length ? xs.join('、') : '（空）'
    }
    const s = compact(r.value)
    if (s === '') return '（空）'
    return s
  }

  function configTable(rows) {
    const xs = list(rows)
    if (!xs.length) return h('p', { class: 'muted' }, '没有可展示的配置项。')
    const tableOf = (items) => h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, h('th', {}, '设置项'), h('th', {}, '当前值'))),
      h('tbody', {}, items.map((r) => h('tr', { class: 'cfg-row' },
        h('td', {}, h('div', { class: 'cfg-label' }, compact(r.label || r.key))),
        h('td', {}, h('span', { class: r.kind === 'flag' ? (r.value === true ? 'tag on' : 'tag off') : 'cfg-val' }, valText(r))),
      ))),
    )
    // 旧版留下的设置默认折起来，免得新旧混在一张表里。
    const live = xs.filter((r) => one(r).legacy !== true)
    const legacy = xs.filter((r) => one(r).legacy === true)
    return [
      live.length ? tableOf(live) : h('p', { class: 'muted' }, '没有可展示的设置项。'),
      legacy.length ? fold(`旧版留下的设置（${legacy.length} 项，只能看不能改）`, tableOf(legacy)) : null,
    ]
  }

  /** 折叠块：默认收起，点标题展开（原生 details，不用额外脚本）。 */
  function fold(title, ...children) {
    return h('details', { class: 'fold' }, h('summary', {}, compact(title)), ...children)
  }

  function kvTable(headers, rows) {
    return h('table', { class: 'tbl' },
      h('thead', {}, h('tr', {}, headers.map((t) => h('th', {}, t)))),
      h('tbody', {}, list(rows)),
    )
  }

  function cards(items) {
    return h('div', { class: 'cards' }, list(items))
  }

  function emptyLine(text) { return h('p', { class: 'empty', }, text) }

  function section(title, ...children) {
    return h('div', { class: 'card' },
      title ? h('h3', { class: 'card-title' }, title) : null,
      ...children,
    )
  }

  function noteText(text) {
    return h('p', { class: 'note' }, text)
  }

  /** 动作按钮（只在 canApprove 时由各页调用） */
  function actBtn(label, action, data, confirm) {
    const attrs = { type: 'button', class: 'btn', 'data-action': action, 'data-confirm': confirm || '' }
    for (const k of Object.keys(one(data))) attrs['data-' + k] = textOf(data[k])
    return h('button', attrs, label)
  }

  /** 即时动作按钮：不带 data-confirm，点击直接执行（如迁移预演）。 */
  function instantBtn(label, action, data) {
    const attrs = { type: 'button', class: 'btn', 'data-action': action }
    for (const k of Object.keys(one(data))) attrs['data-' + k] = textOf(data[k])
    return h('button', attrs, label)
  }

  /** 需二次确认的动作按钮：确认后 body 带 confirm:true。 */
  function sureBtn(label, action, data, confirm) {
    const attrs = { type: 'button', class: 'btn', 'data-action': action, 'data-confirm': confirm || '', 'data-sure': 'true' }
    for (const k of Object.keys(one(data))) attrs['data-' + k] = textOf(data[k])
    return h('button', attrs, label)
  }

  function confirmHint(state) {
    if (canApprove(state)) return null
    return h('p', { class: 'muted small', 'data-role': 'approve-readonly' }, '当前不是主人面板：审批与确认按钮不显示。')
  }

  function pageDef(pageId) {
    return PAGES.find((p) => p.id === pageId) || null
  }

  function stateOfPage(state, pageId) {
    const d = one(one(state)[pageId])
    return d
  }

  // ───────────────────────── 十页渲染 ─────────────────────────

  function renderOverview(state, opts) {
    const d = stateOfPage(state, 'overview')
    const app = one(state.app)
    const cardsRow = h('div', { class: 'stat-grid' }, list(d.summary).map((c) => {
      const x = one(c)
      return h('button', { type: 'button', class: 'stat-card', 'data-goto': compact(x.page || ''), title: '点击前往相关页面' },
        h('span', { class: 'stat-value' }, textOf(x.value)),
        h('span', { class: 'stat-label' }, compact(x.label)),
      )
    }))
    const health = section('平台健康',
      h('ul', { class: 'health-list' }, list(d.health).map((it) => {
        const x = one(it)
        const right = []
        if (x.paused === true) right.push(badge('已暂停', 'warn'))
        if (x.uid) right.push(h('span', { class: 'muted small' }, '账号 ' + compact(x.uid)))
        return h('li', { class: `health-item site-${compact(x.site)}`, 'data-site': compact(x.site) },
          h('span', { class: 'health-name' }, compact(x.label || SITE_LABELS[compact(x.site)] || x.site)),
          badge(x.stateText, x.tone),
          ...right,
        )
      })),
    )
    const switches = section('功能开关（写操作默认关）',
      h('ul', { class: 'switch-list' }, list(d.switches).map((it) => {
        const x = one(it)
        return h('li', { class: 'switch-item' },
          h('span', { class: 'switch-name' }, compact(x.label)),
          h('span', { class: `tag ${x.on === true ? 'on' : 'off'}` }, x.on === true ? '开' : '关'),
          x.hint ? h('span', { class: 'muted small' }, compact(x.hint)) : null,
        )
      })),
    )
    const cap = one(d.capabilitySummary)
    const capList = list(d.capabilities)
    const capChip = (x) => h('span', { class: `cap-chip ${one(x).supported === true ? 'cap-on' : 'cap-off'}`, title: compact(one(x).reason || '') },
      ACTION_LABELS[compact(one(x).action)] || compact(one(x).action))
    const capBySite = []
    for (const it of capList) {
      const x = one(it)
      const name = compact(x.siteLabel || SITE_LABELS[compact(x.site)] || x.site) || '其它'
      let g = capBySite.find((y) => y.name === name)
      if (!g) { g = { name, on: [], off: [] }; capBySite.push(g) }
      ;(x.supported === true ? g.on : g.off).push(x)
    }
    const caps = section('大肥鱼现在能做哪些动作',
      capBySite.length
        ? capBySite.map((g) => h('div', { class: 'cap-site' },
            h('p', {}, h('strong', {}, g.name), h('span', { class: 'muted small' }, ` 能做 ${g.on.length} 件 · 做不了 ${g.off.length} 件`)),
            g.on.length ? h('div', { class: 'cap-gride' }, g.on.map(capChip)) : h('p', { class: 'muted small' }, '这个平台暂时一件都做不了。'),
            g.off.length ? fold(`做不了的 ${g.off.length} 件（鼠标停上去看原因）`, h('div', { class: 'cap-gride' }, g.off.map(capChip))) : null,
          ))
        : emptyLine('还没读到能力清单。等大肥鱼启动好，点右上角「刷新」再看。'),
      h('p', { class: 'muted small' }, capList.length
        ? `一共 ${capList.length} 件，能做 ${Number(cap.available) || capList.filter((x) => x.supported === true).length} 件，做不了 ${Number(cap.unavailable) || capList.filter((x) => x.supported !== true).length} 件。`
        : '还没读到能力清单，等服务启动好再看。'),
      confirmHint(state),
    )
    const alerst = list(d.alerts)
    const alerts = section('需要注意',
      alerst.length
        ? h('ul', { class: 'alert-list' }, alerst.map((a) => h('li', {}, compact(a.text))))
        : emptyLine('一切正常，没有要你处理的事。'),
    )
    return [
      h('p', { class: 'app-line' },
        `${compact(app.name)} v${compact(app.version)} · 许可 ${compact(app.license)} · 页面生成于 ${fmtDayTime(state.generatedAt)}`),
      cardsRow,
      health,
      switches,
      caps,
      alerts,
    ]
  }

  function renderAccounts(state, opts) {
    const d = stateOfPage(state, 'accounts')
    const items = list(d.items)
    const cardsRow = h('div', { class: 'cards' }, items.map((it) => {
      const x = one(it)
      const st = { stateText: x.stateText, tone: x.tone }
      return h('div', { class: `card account-card site-${compact(x.site)}`, 'data-site': compact(x.site) },
        h('div', { class: 'card-head' },
          h('h3', {}, compact(x.label || SITE_LABELS[compact(x.site)] || x.site)),
          badge(st.stateText, st.tone),
        ),
        h('p', {}, '状态：', compact(x.stateText || '未知'), x.paused === true ? '（已暂停）' : ''),
        h('p', {}, '正在用的账号：', x.selected ? compact(x.selected) : '还没指定，自动挑一个'),
        x.nickname ? h('p', {}, '账号昵称：', compact(x.nickname)) : null,
        x.uid ? h('p', { class: 'muted small' }, '账号标识：', compact(x.uid)) : null,
        x.updatedAt ? h('p', { class: 'muted small' }, '状态更新：', fmtDayTime(x.updatedAt)) : null,
        x.message ? h('p', { class: 'muted small' }, compact(x.message)) : null,
        loginButton(x, state),
      )
    }))
    const qq = one(d.qq)
    const qqCard = section('QQ 机器人',
      h('p', {}, '平台：', compact(qq.platform || 'qq'), ' · 实例：', compact(qq.instance) || '（空）'),
      h('p', {}, '机器人：', compact(qq.self) || '（空）', ' · 绑定主人：', compact(qq.owner) || '（空）'),
      h('p', {}, qq.bound === true ? '已绑定机器人。' : '尚未配置机器人（instance / self 为空）。'),
    )
    return [
      h('p', { class: 'note' }, compact(d.loginHint) || '点账号卡片上的按钮登录 B 站 / 抖音。'),
      cardsRow,
      qqCard,
      section('相关设置（这里只能看，要改请点上面的「设置」）', configTable(d.config)),
    ]
  }

  /** 账号卡片上的登录按钮：只有主人面板显示；B 站只绑手机 App，抖音在本机弹登录窗口。 */
  function loginButton(x, state) {
    const site = compact(x.site)
    if (site !== 'bili' && site !== 'douyin') return null
    if (!canApprove(state)) return null
    const signedIn = x.tone === 'ok'
    const app = site === 'bili' ? one(x.app) : null
    const label = site === 'bili' ? (app?.usable === true ? '重新绑定 B 站 App' : '绑定 B 站 App') : (signedIn ? '重新扫码登录' : '扫码登录抖音')
    const appLine = !app ? null
      : app.usable === true ? `B 站 App：已绑定${app.expiresAt ? '，' + fmtDayTime(app.expiresAt) + ' 到期' : ''}`
        : app.bound === true ? `B 站 App：${compact(app.broken) || '已到期'}，B 站读写先停了，重新绑定就好`
          : 'B 站 App：没绑定，B 站读写都用不了'
    return h('div', {},
      appLine ? h('p', { class: 'muted small' }, appLine) : null,
      h('div', { class: 'actions' },
      h('button', { type: 'button', class: 'btn', 'data-login-site': site === 'bili' ? 'biliapp' : site }, label),
      h('button', { type: 'button', class: 'btn btn-ghost', 'data-login-verify': site }, '检查登录状态'),
    ))
  }

  function renderInterests(state, opts) {
    const d = stateOfPage(state, 'interests')
    const src = one(d.sources)
    const sourceNames = [
      ['temporary', '临时话题'], ['persona', '人格专属'], ['owner', '主人自述'], ['base', '公开基础'], ['learned', '学得话题'],
    ]
    const topicList = list(d.topics)
    const sourceCard = section('当前话题与来源',
      topicList.length
        ? h('div', { class: 'chips' }, topicList.map((t) => h('span', { class: 'chip' }, compact(t))))
        : emptyLine('还没有话题。去左下「设置」→「自己刷视频」填几个，比如「猫」「做饭」。'),
      h('p', { class: 'muted small' }, `每 10 条里大约有 ${Math.round((Number(d.explorePercent) || 0) / 10)} 条用来试新话题。`),
      h('ul', { class: 'plain-list' }, sourceNames.map(([k, label]) => {
        const xs = list(src[k]).map(compact).filter(Boolean)
        return h('li', {}, `${label}（${xs.length}）：`, xs.length ? xs.join('、') : '（空）')
      })),
      list(d.explorePool).length && list(d.explorePool).length < topicList.length
        ? h('p', { class: 'muted small' }, '还没刷到过的话题：' + list(d.explorePool).map(compact).join('、'))
        : null,
    )
    const scores = list(d.scores)
    const scoreCard = section('话题分数（衰减后的近时分数）',
      scores.length
        ? kvTable(['话题', '分数'], scores.map((s) => h('tr', {}, h('td', {}, compact(s.topic)), h('td', {}, S(Number(s.score).toFixed ? Number(s.score).toFixed(2) : s.score)))))
        : emptyLine('还没攒出分数。大肥鱼多刷几轮、你在群里多聊几句，这里就会有了。'),
    )
    const plan = one(d.plan)
    const quiet = one(plan.quiet)
    const windows = list(plan.windows)
    const planCard = section('刷视频时间与免打扰',
      h('p', {}, '自动浏览：', h('span', { class: `tag ${plan.autoBrowse === true ? 'on' : 'off'}` }, plan.autoBrowse === true ? '已开启' : '默认关')),
      windows.length
        ? windows.map((w) => {
            const x = one(w)
            return h('div', { class: 'window-row' },
              h('strong', {}, compact(x.label || x.name)),
              h('span', { class: 'muted small' }, ` ${fmtClock(x.startAt)} 到 ${fmtClock(x.endAt)}`),
              h('span', { class: 'chips' }, list(x.sites).map((s) => h('span', { class: 'chip' }, `${compact(one(s).label || one(s).site)}${one(s).claimed === true ? '（已跑）' : ''}`))),
            )
          })
        : emptyLine('还没排出刷视频时间。先去「设置」→「常用」把「自己去刷视频」打开。'),
      h('p', { class: 'muted small' }, plan.nextAt ? `下一轮：${fmtDayTime(plan.nextAt)} 开始。` : '近期没有排上的时段。'),
      h('p', {}, '免打扰：', `${compact(quiet.start || '23:00')} 到次日 ${compact(quiet.end || '08:00')}`,
        h('span', { class: `tag ${quiet.active === true ? 'on' : 'off'}` }, quiet.active === true ? '免打扰中' : '不在免打扰时段')),
    )
    return [
      sourceCard,
      scoreCard,
      planCard,
      section('作息与浏览配置（只读）', configTable(d.config)),
    ]
  }

  function renderDm(state, opts) {
    const d = stateOfPage(state, 'dm')
    const sw = list(d.switches)
    const fb = one(d.fallback)
    const recent = list(d.recent)
    return [
      h('p', { class: 'note' }, compact(d.note) || '本页不显示私信原文。'),
      section('私信与降级开关',
        h('ul', { class: 'switch-list' }, sw.filter((it) => one(it).legacy !== true).map((it) => {
          const x = one(it)
          return h('li', { class: 'switch-item' },
            h('span', { class: 'switch-name' }, compact(x.label)),
            h('span', { class: `tag ${x.on === true ? 'on' : 'off'}` }, x.on === true ? '开' : '关'),
          )
        })),
      ),
      section('写操作做不到时的降级话术',
        h('p', {}, fb.enabled === false ? '降级话术：关（做不到时会如实告知，不重试）' : `降级话术：开 · 共 ${Number(fb.templateCount) || list(fb.templates).length} 条，随机挑一条用`),
        list(fb.templates).length
          ? fold(`看全部 ${list(fb.templates).length} 条话术`, h('ul', { class: 'plain-list template-list' }, list(fb.templates).map((t) => h('li', {}, compact(t)))))
          : emptyLine('还没有话术。想加几条去「设置」→「高级」。'),
        fb.note ? h('p', { class: 'muted small' }, compact(fb.note)) : null,
      ),
      section('入站通道（不展示原文）',
        h('ul', { class: 'plain-list' }, list(d.channels).map((c) => {
          const x = one(c)
          return h('li', {}, h('strong', {}, compact(x.label)), '：', compact(x.stateText))
        })),
        d.recentUnavailable === true
          ? emptyLine('记录服务还没准备好，过一会儿点右上角「刷新」再看。')
          : recent.length
            ? h('ul', { class: 'event-list' }, recent.map((e) => {
                const x = one(e)
                return h('li', { class: 'event-item' },
                  h('span', { class: 'muted small' }, fmtTime(x.at)),
                  h('span', { class: 'ev-code' }, EVENT_LABELS[compact(x.event)] || compact(x.event)),
                  x.code ? badge(x.code, 'warn') : null,
                  h('span', {}, ' ', compact(x.summary)),
                )
              }))
            : emptyLine('最近没人发私信，也没有做不到的事。'),
      ),
      section('相关配置（只读）', configTable(d.config)),
    ]
  }

  function renderUnderstand(state, opts) {
    const d = stateOfPage(state, 'understand')
    const depths = list(d.depths)
    const frames = list(d.frames)
    return [
      h('p', { class: 'note' }, compact(d.modelNote) || '看视频用的是 AuraBot 当前的模型，想换去 AuraBot 设置里换。'),
      section('当前档位与模型',
        h('p', {}, '看视频有多仔细：', badge(DEPTH_LABELS[compact(d.depth || 'normal')] || compact(d.depth), 'ok')),
        h('ul', { class: 'plain-list' }, depths.map((x) => h('li', {}, h('strong', {}, compact(x.label)), '：', compact(x.desc)))),
        h('ul', { class: 'plain-list' }, list(d.models).map((m) => {
          const x = one(m)
          return h('li', {}, h('strong', {}, compact(x.label)), '：', compact(x.value))
        })),
      ),
      section('抽帧与帧库',
        frames.length
          ? h('ul', { class: 'frame-list' }, groupFrames(frames).map((g) => {
              const x = one(g[0])
              const secs = g.map((f) => one(f).second).filter((s) => s !== null && s !== undefined).sort((a, b) => a - b)
              return h('li', {},
                h('span', { class: 'frame-title' }, compact(x.title) || '（无标题）'),
                h('span', { class: 'muted small' }, ` · ${compact(x.siteLabel || SITE_LABELS[compact(x.site)] || x.site)}`),
                h('span', { class: 'muted small' }, ` · ${g.length} 张` + (secs.length ? `（第 ${secs.map(S).join('、')} 秒）` : '')),
                g.some((f) => one(f).invalid === true) ? badge('有失效', 'warn') : null,
              )
            }))
          : emptyLine('还没截过画面。大肥鱼刷视频时截了图，这里就会有。'),
        d.framesNote ? h('p', { class: 'muted small' }, compact(d.framesNote)) : null,
      ),
      section('理解相关设置（只读，去「设置」页改）', configTable(d.config)),
    ]
  }

  function renderShores(state, opts) {
    const d = stateOfPage(state, 'shares')
    const owner = canApprove(state)
    const pending = list(d.pending)
    const recent = list(d.recent).filter((x) => compact(one(x).state) !== 'pending-owner')
    const quota = one(d.quota)
    const shareCard = (item, withActions) => {
      const x = one(item)
      const id = compact(x.id)
      const state = compact(x.state)
      const actions = []
      if (withActions && owner) {
        if (state === 'pending-owner') {
          actions.push(actBtn('同意分享', 'share.decide', { id, accept: 'true' }, `同意分享这条视频？确认后会进入投递，结果以平台回执为准。`))
          actions.push(actBtn('跳过', 'share.decide', { id, accept: 'false' }, '跳过这条分享草稿？'))
        } else if (state === 'approved') {
          actions.push(actBtn('确认投递', 'share.publish', { id }, '现在把这条分享投递到目标群？结果不明时不会重试。'))
        }
      }
      return h('div', { class: `share-item state-${state}`, 'data-id': id },
        h('div', { class: 'card-head' },
          h('strong', { class: 'share-title' }, compact(x.title) || '（无标题）'),
          badge(x.stateText, badgeTone(x.stateText)),
        ),
        h('p', { class: 'muted small' }, `${compact(x.siteLabel || SITE_LABELS[compact(x.site)] || x.site)} · ${compact(x.author) || '作者未知'} · ${fmtTime(x.createdAt)}`),
        h('p', {}, extLink(x.url, x.url)),
        x.reason ? h('p', {}, '理由：', compact(x.reason)) : null,
        list(x.deliveries).length
          ? h('p', { class: 'muted small' }, '最近投递：', list(x.deliveries).map((y) => `${compact(one(y).state)}${one(y).reason ? '（' + compact(one(y).reason) + '）' : ''}`).join('、'))
          : null,
        actions.length ? h('div', { class: 'actions' }, actions) : null,
      )
    }
    return [
      h('p', { class: 'note' }, compact(d.note) || '确认只代表同意投递；结果以平台回执为准。'),
      h('p', { class: 'quota-line' },
        list(d.config).length ? `今日分享额度：已用 ${Number(quota.used) || 0} / ${Number(quota.limit) || 0}（剩余 ${Number(quota.remaining) || 0}）` : '今日分享额度：暂无数据'),
      confirmHint(state),
      section('待主人确认 / 待投递', pending.length ? pending.map((x) => shareCard(x, true)) : emptyLine('现在没有要你点头的分享。大肥鱼刷到想发给群里的视频，会先放这儿等你。')),
      section('最近分享记录', recent.length ? recent.map((x) => shareCard(x, true)) : emptyLine('还没往群里分享过视频。')),
      section('分享配置（只读）', configTable(d.config)),
    ]
  }

  function renderSocial(state, opts) {
    const d = stateOfPage(state, 'social')
    const counts = one(d.counts)
    const follows = list(d.follows)
    const ints = list(d.interactions)
    const stat = h('div', { class: 'stat-grid' }, [
      ['follows', '关注'], ['likes', '点赞'], ['favorites', '收藏'], ['comments', '评论'], ['other', '其他互动'],
    ].map(([k, label]) => h('div', { class: 'stat-card static' },
      h('span', { class: 'stat-value' }, textOf(Number(counts[k]) || 0)),
      h('span', { class: 'stat-label' }, label),
    )))
    const row = (x) => h('li', { class: 'social-item' },
      badge(SITE_LABELS[compact(x.site)] || compact(x.site) || '未知站点', 'muted'),
      x.kind ? h('span', { class: 'chip' }, ACTION_LABELS[compact(x.kind)] || compact(x.kind)) : null,
      h('span', {}, ' ', compact(x.targetName) || '（无名字）'),
      x.targetId ? h('span', { class: 'muted small' }, ` · ${compact(x.targetId)}`) : null,
      h('span', { class: 'muted small' }, ` · ${fmtTime(x.at)}`),
      x.receiptId ? h('span', { class: 'muted small' }, ` · 回执 ${compact(x.receiptId)}`) : null,
    )
    // 动手记录：几点 · 哪个站 · 视频（可点）· 做了什么 · 为什么；失败的标出来
    const acts = list(d.actLog)
    const actRow = (item) => {
      const x = one(item)
      const did = list(x.actions).map((a0) => {
        const a = one(a0)
        let label = ACTION_LABELS[compact(a.action)] || compact(a.action)
        if ((a.action === 'comment' || a.action === 'replyComment') && x.comment) label += `「${compact(x.comment)}」`
        if (a.action === 'collectSticker' && x.sticker) label += `（${compact(x.sticker)}）`
        return a.ok === true ? h('span', { class: 'chip' }, label) : h('span', { class: 'chip fail' }, `${label} 没成（${compact(a.code) || '原因不明'}）`)
      })
      return h('li', { class: 'social-item act-item' },
        h('span', { class: 'muted small' }, fmtTime(x.at) + ' · '),
        badge(compact(x.siteLabel) || SITE_LABELS[compact(x.site)] || '未知站点', 'muted'),
        ' ', extLink(x.url, compact(x.title) || x.url),
        x.author ? h('span', { class: 'muted small' }, ` · ${compact(x.author)}`) : null,
        h('div', {}, did),
        x.replyTo ? h('p', { class: 'muted small' }, `${compact(one(x.replyTo).from) || '有人'}回我：「${compact(one(x.replyTo).text)}」`) : null,
        x.why ? h('p', { class: 'muted small' }, '为什么：' + compact(x.why)) : null,
      )
    }
    return [
      h('p', { class: 'note' }, compact(d.note) || '账本只记录拿到平台回执的互动。'),
      section('动手记录（自己点赞 / 评论 / 回评论，失败的也记）', acts.length ? h('ul', { class: 'social-list' }, acts.map(actRow)) : emptyLine('还没有动手记录。大肥鱼自己刷视频时点了赞、发了评论，都会按时间记在这里。')),
      stat,
      d.available === false
        ? emptyLine('关注记录还没准备好，过一会儿点右上角「刷新」再看。')
        : section('我关注的人', follows.length ? h('ul', { class: 'social-list' }, follows.map(row)) : emptyLine('还没有关注记录。打开设置「常用」里的「刷到喜欢的自己互动」后，大肥鱼关注的人会记在这里。')),
      d.available === false
        ? null
        : section('互动记录（点赞 / 收藏 / 评论 / 投币 / 弹幕）', ints.length ? h('ul', { class: 'social-list' }, ints.map(row)) : emptyLine('还没有互动记录。只有平台确认成功的点赞、收藏、评论才会记进来。')),
    ]
  }

  function renderJournal(state, opts) {
    const d = stateOfPage(state, 'journal')
    const filters = one(one(opts).filters)
    const current = ['all', 'live', 'legacy'].includes(filters.journalScope) ? filters.journalScope : 'all'
    const allEntries = list(d.entries)
    const scopes = one(d.scopes)
    const entries = allEntries.filter((e) => current === 'all' || compact(one(e).scope) === current)
    const filterBar = h('div', { class: 'filter-bar' }, [
      ['all', '全部'], ['live', '当前账号'], ['legacy', '旧网上冲浪记录'],
    ].map(([id, label]) => {
      const n = id === 'all' ? allEntries.length : Number(scopes[id]) || 0
      return h('button', {
        type: 'button', class: `filter-btn ${current === id ? 'active' : ''}`,
        'data-filter': 'journalScope', 'data-value': id, 'aria-pressed': current === id ? 'true' : 'false',
      }, `${label}（${n}）`)
    }))
    const entriesView = entries.length
      ? h('ul', { class: 'diary-list' }, entries.map((row) => {
          const x = one(row)
          return h('li', { class: `diary-item scope-${compact(x.scope || 'live')}` },
            h('div', { class: 'card-head' },
              h('strong', {}, compact(x.title) || '（无标题）'),
              badge(x.scopeLabel || DIARY_SCOPES[compact(x.scope)] || '当前账号', compact(x.scope) === 'legacy' ? 'muted' : 'ok'),
              x.invalid === true ? badge('已失效', 'warn') : null,
            ),
            h('p', { class: 'muted small' }, `${compact(x.siteLabel || SITE_LABELS[compact(x.site)] || x.site)} · ${compact(x.author) || '作者未知'} · ${fmtDayTime(x.at)}`),
            h('p', {}, extLink(x.url, x.url)),
            x.summary ? h('p', {}, compact(x.summary)) : null,
          )
        }))
      : emptyLine(current === 'legacy' ? '还没有导入的旧网上冲浪记录。' : current === 'live' ? '当前账号还没有日记。' : '还没有冲浪日记。大肥鱼按「兴趣作息」里的时段自己去刷视频，刷完一轮这里就会多几篇。')
    const mem = one(d.memory)
    const exps = list(mem.experiences)
    return [
      h('p', { class: 'note' }, compact(d.note) || '只展示公开见闻与主人共享摘要。'),
      section('冲浪日记（只读，可筛选）',
        h('p', { class: 'muted small' }, `共 ${Number(d.total) || allEntries.length} 条；旧网上冲浪记录只读展示，不参与当前账号的自动分享。`),
        filterBar,
        entriesView,
      ),
      section('共享给群友的摘要',
        compact(mem.sharedSummary) ? h('p', { class: 'summary-block' }, compact(mem.sharedSummary)) : emptyLine('还没写给群友看的摘要。'),
      ),
      section('最近记忆摘要',
        exps.length
          ? h('ul', { class: 'plain-list' }, exps.map((e) => {
              const x = one(e)
              return h('li', {}, h('strong', {}, compact(x.title) || '（无标题）'), h('span', { class: 'muted small' }, ` · ${fmtTime(x.at)}`),
                x.summary ? h('div', { class: 'muted small' }, compact(x.summary)) : null)
            }))
          : emptyLine('大肥鱼还没记住什么，多刷几轮就有了。'),
      ),
    ]
  }

  function renderPermissions(state, opts) {
    const d = stateOfPage(state, 'permissions')
    const owner = one(d.owner)
    const caps = list(d.capabilities)
    return [
      h('p', { class: 'note' }, compact(d.note) || '审批与私有记忆只给主人私聊 / 本地面板。'),
      section('绑定主人与授权群',
        h('p', {}, '绑定主人：', h('strong', {}, compact(owner.value) || '（未绑定）')),
        h('p', {}, '授权群：', list(d.groups).length ? list(d.groups).map(compact).join('、') : '（未配置）'),
        list(d.bindings).length
          ? h('ul', { class: 'plain-list' }, list(d.bindings).map((b) => {
              const x = one(b)
              return h('li', {}, `${compact(x.platform)} · ${compact(x.site)} · 账号 ${compact(x.userId) || '—'} · ${fmtDayTime(x.at)}${x.state ? ' · ' + compact(x.state) : ''}`)
            }))
          : emptyLine('还没有群友绑过自己的账号。'),
      ),
      section('群友能做什么',
        kvTable(['能力', '群友', '主人', '限额'], caps.map((c) => {
          const x = one(c)
          return h('tr', { class: 'caps-row' },
            h('td', {}, compact(x.label)),
            h('td', {}, x.member === true ? badge('可用', 'ok') : badge('不可', 'off')),
            h('td', {}, x.owner === true ? badge('可用', 'ok') : badge('不可', 'off')),
            h('td', {}, compact(x.quota)),
          )
        })),
      ),
      section('群里要几级才能用',
        kvTable(['用途', '最低等级'], list(d.ranks).map((r) => {
          const x = one(r)
          return h('tr', {}, h('td', {}, compact(x.label)), h('td', {}, textOf(x.value)))
        })),
      ),
      section('每日限额',
        kvTable(['项目', '次数'], list(d.quotas).map((r) => {
          const x = one(r)
          return h('tr', {}, h('td', {}, compact(x.label)), h('td', {}, textOf(x.value)))
        })),
      ),
      section('授权与写操作设置（只读）', configTable(d.config)),
    ]
  }

  function renderDiagnostics(state, opts) {
    const d = stateOfPage(state, 'diagnostics')
    const owner = canApprove(state)
    const recent = list(d.recent)
    const summary = d.summary ? one(d.summary) : null
    const notices = one(d.notices)
    const pauses = one(d.pauses)
    const warns = list(d.warnings)
    const pasuseBtns = owner
      ? h('div', { class: 'actions' }, ['bili', 'douyin'].map((site) => {
          const paused = pauses[site] === true
          return paused
            ? actBtn(`恢复${SITE_LABELS[site]}`, 'notify.resume', { site }, `恢复 ${SITE_LABELS[site]} 的自动整理/冲浪？确认后平台解除暂停标记。`)
            : actBtn(`先停一停${SITE_LABELS[site]}`, 'notify.pause', { site, reason: 'manual' }, `暂停 ${SITE_LABELS[site]}？暂停期间不再自动冲浪或投递，可随时恢复。`)
        }))
      : null
    const summaryView = summary
      ? section('诊断汇总',
          h('p', {}, `生成于 ${fmtDayTime(summary.generatedAt)} · 总事件 ${Number(summary.total) || 0}`),
          kvTable(['事件类型', '次数'], Object.keys(one(summary.byEvent)).map((k) => h('tr', {}, h('td', {}, EVENT_LABELS[compact(k)] || compact(k)), h('td', {}, textOf(one(summary.byEvent)[k]))))),
          Object.keys(one(summary.byCode)).length
            ? kvTable(['结果码', '次数'], Object.keys(one(summary.byCode)).map((k) => h('tr', {}, h('td', {}, compact(k)), h('td', {}, textOf(one(summary.byCode)[k])))))
            : null,
          list(summary.failures).length
            ? kvTable(['失败原因', '次数', '说明'], list(summary.failures).map((f) => h('tr', {}, h('td', {}, compact(one(f).code)), h('td', {}, textOf(one(f).count)), h('td', {}, compact(one(f).reason) || '—'))))
            : emptyLine('没有失败，挺好。'),
        )
      : section('诊断汇总', emptyLine('记录服务还没准备好，过一会儿点右上角「刷新」再看。'))
    const eventsTable = recent.length
      ? h('table', { class: 'tbl event-tbl' },
          h('thead', {}, h('tr', {}, ['时间', '事件', '结果码', '动作', '角色', '对象', '说明'].map((t) => h('th', {}, t)))),
          h('tbody', {}, recent.map((e) => {
            const x = one(e)
            return h('tr', {},
              h('td', {}, h('span', { class: 'muted small' }, fmtTime(x.at))),
              h('td', {}, EVENT_LABELS[compact(x.event)] || compact(x.event)),
              h('td', {}, compact(x.code) || '—'),
              h('td', {}, compact(x.action) || '—'),
              h('td', {}, compact(x.actor) || '—'),
              h('td', {}, compact(x.target) || '—'),
              h('td', {}, compact(x.message) || '—'),
            )
          })),
        )
      : emptyLine('还没有操作记录。大肥鱼做过事以后，这里会按时间排好。')
    const noticeLog = list(notices.log)
    const notifyCard = section('提醒与暂停',
      h('p', {}, `还没发给你的提醒：${Number(notices.pending) || 0} 条`),
      Object.keys(one(notices.paused)).length
        ? h('ul', { class: 'plain-list' }, Object.keys(one(notices.paused)).map((k) => {
            const x = one(one(notices.paused)[k])
            return h('li', {}, `${SITE_LABELS[k] || k}：暂停中，原因是${PAUSE_LABELS[compact(x.state)] || compact(x.state) || '未知'} · ${fmtTime(x.at)} 起`)
          }))
        : h('p', { class: 'muted small' }, '当前没有被暂停的平台。'),
      pasuseBtns,
      noticeLog.length
        ? h('ul', { class: 'event-list' }, noticeLog.map((l) => {
            const x = one(l)
            return h('li', {}, h('span', { class: 'muted small' }, fmtTime(x.at)), ' ', badge(SITE_LABELS[compact(x.site)] || compact(x.site) || '—', 'muted'), ' ', compact(x.text || x.event || x.state))
          }))
        : null,
      confirmHint(state),
    )
    const warningsCard = warns.length
      ? section('降级与未就绪服务', h('ul', { class: 'alert-list' }, warns.map((w) => {
          const x = one(w)
          return h('li', {}, `[${compact(x.page)}] ${compact(x.source)}：${compact(x.message)}`)
        })))
      : null
    return [
      h('p', { class: 'note' }, '这里记着大肥鱼最近做过的事和碰到的问题。账号凭据和私信原文不会出现在这里。'),
      summaryView,
      notifyCard,
      renderMigrate(state),
      section('最近操作记录', eventsTable),
      warningsCard,
    ]
  }

  /** 简版「迁移」区：只读状态 + 预演/迁移/回滚（后两者二次确认）。 */
  function renderMigrate(state) {
    const m = one(state.migrate)
    const has = one(state).migrate !== null && typeof one(state).migrate === 'object'
    const owner = canApprove(state)
    const status = []
    if (!has) {
      status.push(h('p', { class: 'muted small' }, '迁移服务尚未就绪，暂时不能预演或迁移。'))
    } else if (m.running === true) {
      status.push(h('p', {}, '正在预演旧数据…'))
    } else if (m.error) {
      status.push(h('p', { class: 'alert' }, `上次预演没有完成：${compact(one(m.error).message || one(m.error).code || '未知错误')}`))
    } else if (m.checked !== true) {
      status.push(h('p', { class: 'muted small' }, '还没看过有没有旧版网上冲浪数据。点下面的按钮看一眼，不会改任何文件。'))
    } else if (m.found !== true) {
      status.push(h('p', {}, compact(m.hint) || '没找到旧版网上冲浪数据，暂时不需要迁移。'))
    } else {
      const r = one(m.report)
      const j = one(r.journal)
      status.push(h('ul', { class: 'plain-list' }, [
        h('li', {}, `旧数据目录：${compact(r.surfDir || m.surfDir).split(/[\\/]/).filter(Boolean).slice(-2).join('/') || '（未知）'}`),
        h('li', {}, `账号日记：${Number(j.accounts) || 0} 个账号，历史 ${Number(j.history) || 0} 条`),
        h('li', {}, `帧图片：${Number(r.frames) || 0} 张`),
        h('li', {}, `浏览器资料：${list(r.profiles).length} 个`),
      ]))
      if (m.applied === true) status.push(h('p', { class: 'muted small' }, '这批旧数据已经迁移过，备份保留在 backups 目录。'))
    }
    const actions = owner
      ? h('div', { class: 'actions' },
          instantBtn('先看看有什么（不改文件）', 'migrate.dryrun'),
          sureBtn('开始迁移', 'migrate.apply', {}, '迁移会先把旧数据完整备份，再把账号日记、帧图片和浏览器资料搬过来。确认开始？'),
          sureBtn('撤销这次迁移', 'migrate.rollback', {}, '回滚会删除这次迁移新建的目标，并把被覆盖的目录从备份还原。确认回滚？'),
          h('p', { class: 'muted small' }, '迁移和撤销都会先问你一次；只是看看的那个不动任何文件。'))
      : confirmHint(state)
    return section('旧数据迁移', ...status, actions)
  }

  const RENDERERS = {
    overview: renderOverview, accounts: renderAccounts, interests: renderInterests, dm: renderDm,
    understand: renderUnderstand, shares: renderShores, social: renderSocial, journal: renderJournal,
    permissions: renderPermissions, diagnostics: renderDiagnostics,
  }

  function noticeBox(def, tone, message, extra) {
    return h('section', { class: `page notice-page tone-${tone}`, 'data-page': def ? def.id : 'unknown' },
      def ? h('h2', { class: 'page-title' }, def.title) : null,
      def && def.subtitle ? h('p', { class: 'page-sub' }, def.subtitle) : null,
      h('div', { class: 'notice-box' }, message, extra || null),
    )
  }

  function renderPage(pageId, state, opts) {
    const o = one(opts)
    const def = pageDef(pageId)
    if (!def) return noticeBox(null, 'warn', `未找到页面：${compact(pageId)}`)
    if (o.status === 'error') {
      return noticeBox(def, 'bad', `读取面板数据失败：${compact(o.error) || '未知错误'}`, h('p', { class: 'muted small' }, '等一会儿再刷新试试；一直不行的话，看看 AuraBot 控制台的日志。'))
    }
    if (o.status === 'loading' || !state || typeof state !== 'object') {
      return noticeBox(def, 'muted', '正在读取面板数据…')
    }
    const renderer = RENDERERS[pageId]
    if (typeof renderer !== 'function') return noticeBox(def, 'warn', '这一页暂时不可用。')
    let body
    try {
      body = renderer(state, o)
    } catch (error) {
      return noticeBox(def, 'bad', `这一页渲染失败：${compact(error && error.message ? error.message : error)}`)
    }
    if (!state[pageId] || typeof state[pageId] !== 'object') {
      return noticeBox(def, 'warn', '这一页还没有数据；可能是对应服务尚未就绪。')
    }
    return h('section', { class: 'page', 'data-page': pageId },
      h('h2', { class: 'page-title' }, def.title),
      h('p', { class: 'page-sub' }, def.subtitle),
      def.tip ? h('p', { class: 'page-tip' }, h('strong', {}, '怎么用'), def.tip) : null,
      body,
    )
  }

  function collectText(node) {
    const out = []
    const walk = (n) => {
      if (n === null || n === undefined) return
      if (typeof n === 'string') { out.push(n); return }
      if (isArray(n)) { for (const x of n) walk(x); return }
      if (typeof n === 'object') {
        if (n.tag === '#text') { out.push(textOf(n.text)); return }
        if (n.text !== undefined && !n.children) { out.push(textOf(n.text)); return }
        if (isArray(n.children)) { for (const c of n.children) walk(c); return }
        if (typeof n.children === 'string') { out.push(n.children); return }
      }
    }
    walk(node)
    return out.join(' ')
  }

  /** 收集所有 attrs（测试用：校验 href 只出现 http(s) 等） */
  function collectAttrs(node, out) {
    const acc = out || []
    const walk = (n) => {
      if (!n || typeof n !== 'object') return
      if (isArray(n)) { for (const x of n) walk(x); return }
      if (n.attrs) acc.push(n.attrs)
      if (isArray(n.children)) for (const c of n.children) walk(c)
    }
    walk(node)
    return acc
  }

  /** 虚拟节点里不应出现任何可注入 HTML 的字段（测试用）。 */
  function hasUnsafeHtmlField(node) {
    const banned = ['inner' + 'HTML', 'outer' + 'HTML']
    let found = false
    const walk = (n) => {
      if (found || !n) return
      if (isArray(n)) { for (const x of n) walk(x); return }
      if (typeof n === 'object') {
        for (const k of banned) if (Object.prototype.hasOwnProperty.call(n, k)) found = true
        if (isArray(n.children)) for (const c of n.children) walk(c)
      }
    }
    walk(node)
    return found
  }

  const C = {
    PAGES, SITE_LABELS, ACTION_LABELS, DIARY_SCOPES,
    renderPage, collectText, collectAttrs, hasUnsafeHtmlField, canApprove, pageDef,
    safeHref, fmtTime, fmtDayTime, fmtClock, badgeTone, valText,
  }
  root.FishPanelCore = C
  if (typeof module !== 'undefined' && module && module.exports !== undefined) module.exports = C
})(typeof globalThis !== 'undefined' ? globalThis : this)
