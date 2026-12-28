/**
 * 鱼游记 · 主人面板页面挂载与受控动作（归属：panel，W14；D04）。
 *
 * 只使用 document.createElement / textContent / appendChild / setAttribute /
 * addEventListener 把 core.js 的虚拟节点树挂到页面；平台文本永远作为文本节点插入。
 * 不访问任何外部域名：数据来自同源 ./boot.js（宿主注入）或 ./mock.js（离线演示）。
 *
 * 动作按钮只渲染在主人面板（core.canApprove）；点击后先弹页内二次确认，
 * 确认后 POST 到 apiBase/actions/...，由 lib/panel 路由转给对应服务方法。
 */
(function () {
  'use strict'
  var core = globalThis.FishPanelCore
  var doc = globalThis.document
  if (!core || !doc) return

  var ACTION_PATHS = {
    'job.approve': '/actions/jobs/approve',
    'job.reject': '/actions/jobs/reject',
    'share.decide': '/actions/shares/decide',
    'share.publish': '/actions/shares/publish',
    'notify.pause': '/actions/notify/pause',
    'notify.resume': '/actions/notify/resume',
    'migrate.dryrun': '/actions/migrate/dryrun',
    'migrate.apply': '/actions/migrate/apply',
    'migrate.rollback': '/actions/migrate/rollback',
  }
  var ALLOWED_ATTRS = { 'class': 1, 'id': 1, 'href': 1, 'target': 1, 'rel': 1, 'title': 1, 'type': 1, 'role': 1, 'tabindex': 1, 'aria-label': 1, 'aria-pressed': 1, 'aria-hidden': 1, 'data-page': 1, 'data-goto': 1, 'data-action': 1, 'data-confirm': 1, 'data-filter': 1, 'data-value': 1, 'data-id': 1, 'data-site': 1, 'data-accept': 1, 'data-reason': 1, 'data-role': 1 }

  // ── 跟随 AuraBot 控制台配色 ────────────────────────────────────────────
  // 控制台把插件页放在 iframe 里，URL 带 ?mode=light|dark，加载完还会 postMessage
  // {type:'aurabot:theme', mode, colors:{canvas,panel,...}}。这里只认这一种消息，
  // 只把「看起来像颜色」的字符串写进 :root 的同名 CSS 变量，别的一律不理。
  var THEME_TOKENS = {
    canvas: '--canvas', panel: '--panel', surface: '--surface', sunk: '--sunk',
    ink: '--ink', sub: '--sub', dim: '--dim',
    acc: '--acc', accFill: '--acc-fill', accInk: '--acc-ink', accWash: '--acc-wash', eye: '--eye',
    ok: '--ok', okBg: '--ok-bg', warn: '--warn', warnBg: '--warn-bg',
    err: '--err', errBg: '--err-bg', off: '--off', offBg: '--off-bg',
  }
  // 只放行 #rgb / #rrggbb(aa) / rgb() / rgba() / hsl() / hsla() / oklch() 这类纯颜色写法，
  // 挡掉 url(...)、var(...)、分号、花括号这些能撑开样式表的东西。
  var COLOR_RE = /^(#[0-9a-f]{3,8}|(rgb|rgba|hsl|hsla|oklch|oklab|lab|lch|color)\([0-9a-z%.,\/ +-]{1,80}\))$/i

  function applyMode(mode) {
    var root = doc.documentElement
    if (!root) return
    if (mode === 'dark' || mode === 'light') root.setAttribute('data-mode', mode)
  }

  function applyColors(colors) {
    var root = doc.documentElement
    if (!root || !root.style || !colors || typeof colors !== 'object') return
    for (var key in THEME_TOKENS) {
      if (!Object.prototype.hasOwnProperty.call(colors, key)) continue
      var v = colors[key]
      if (typeof v !== 'string') continue
      v = v.trim()
      if (!COLOR_RE.test(v)) continue
      root.style.setProperty(THEME_TOKENS[key], v)
    }
  }

  /** 来源判断：同源的消息直接收；跨源时只认当前页的父窗口（控制台 iframe 宿主）。 */
  function trustedThemeSource(event) {
    if (!event) return false
    if (event.origin === globalThis.location.origin) return true
    var parent = null
    try { parent = globalThis.parent } catch (e) { parent = null }
    return Boolean(parent && parent !== globalThis && event.source === parent)
  }

  function onThemeMessage(event) {
    var data = event && event.data
    if (!data || typeof data !== 'object' || data.type !== 'aurabot:theme') return
    if (!trustedThemeSource(event)) return
    applyMode(typeof data.mode === 'string' ? data.mode : '')
    applyColors(data.colors)
  }

  function initTheme() {
    // 没带 mode 时用 CSS 里的系统深浅色兜底
    var m = /[?&]mode=(dark|light)(?:[&#]|$)/.exec(String(globalThis.location && globalThis.location.href || ''))
    if (m) applyMode(m[1])
    if (typeof globalThis.addEventListener === 'function') globalThis.addEventListener('message', onThemeMessage)
  }

  var ui = {
    page: '',
    status: 'loading',
    error: '',
    state: null,
    filters: { journalScope: 'all' },
    pending: null,
    busy: false,
    message: null,
    mode: 'mock',
    apiBase: '',
    // 扫码 / 窗口登录：{ site, ticket, state, message, qr } ；只在内存，不落盘
    login: null,
  }

  function boot() {
    var injected = globalThis.__FISH_BOOT__
    if (injected && injected.state && typeof injected.state === 'object') {
      ui.mode = 'live'
      ui.state = injected.state
      ui.status = 'ready'
      ui.apiBase = typeof injected.apiBase === 'string' ? injected.apiBase : ''
      if (injected.apiBase === undefined) ui.mode = 'mock'
    } else if (injected && injected.mode === 'error') {
      ui.mode = 'live'
      ui.status = 'error'
      ui.error = String(injected.message || '读取失败')
    } else if (globalThis.__FISH_MOCK__ && typeof globalThis.__FISH_MOCK__ === 'object') {
      ui.mode = 'mock'
      ui.state = globalThis.__FISH_MOCK__
      ui.status = 'ready'
    } else {
      ui.mode = 'mock'
      ui.status = 'error'
      ui.error = '没有可用的面板数据（既没有宿主注入，也没有演示数据）'
    }
    var hash = String(globalThis.location && globalThis.location.hash || '').replace(/^#\/?/, '')
    ui.page = core.pageDef(hash) ? hash : 'overview'
  }

  function el(tag, attrs, text) {
    var node = doc.createElement(tag)
    if (attrs) for (var k in attrs) if (Object.prototype.hasOwnProperty.call(attrs, k) && attrs[k] !== null && attrs[k] !== undefined) node.setAttribute(k, String(attrs[k]))
    if (text !== undefined && text !== null) node.textContent = String(text)
    return node
  }

  function clear(node) {
    while (node.firstChild) node.removeChild(node.firstChild)
  }

  function isVNode(n) { return n && typeof n === 'object' && typeof n.tag === 'string' }

  function toDom(node) {
    if (node === null || node === undefined || node === false || node === true) return doc.createTextNode('')
    if (typeof node === 'string' || typeof node === 'number') return doc.createTextNode(String(node))
    if (Array.isArray(node)) {
      var frag = doc.createDocumentFragment()
      for (var i = 0; i < node.length; i++) frag.appendChild(toDom(node[i]))
      return frag
    }
    if (!isVNode(node)) return doc.createTextNode('')
    if (node.tag === '#text') return doc.createTextNode(node.text === undefined || node.text === null ? '' : String(node.text))
    var tag = /^[a-z][a-z0-9-]*$/i.test(node.tag) ? node.tag : 'div'
    var elNode = doc.createElement(tag)
    var attrs = node.attrs || {}
    for (var name in attrs) {
      if (!Object.prototype.hasOwnProperty.call(attrs, name)) continue
      var value = attrs[name]
      if (value === null || value === undefined || value === false) continue
      var lower = name.toLowerCase()
      if (!ALLOWED_ATTRS[lower] && lower.indexOf('data-') !== 0) continue
      if (lower === 'href') {
        var safe = core.safeHref(value)
        if (!safe) continue
        value = safe
      }
      elNode.setAttribute(lower, String(value))
    }
    var children = node.children || []
    for (var j = 0; j < children.length; j++) {
      var child = children[j]
      if (child === null || child === undefined || child === false || child === true) continue
      elNode.appendChild(toDom(child))
    }
    return elNode
  }

  function renderNav() {
    var nav = doc.getElementById('nav')
    if (!nav) return
    clear(nav)
    var pages = core.PAGES
    for (var i = 0; i < pages.length; i++) {
      var p = pages[i]
      var active = p.id === ui.page
      var btn = el('button', {
        type: 'button', class: 'nav-item' + (active ? ' active' : ''), 'data-page': p.id,
        'aria-pressed': active ? 'true' : 'false',
      })
      btn.appendChild(el('span', { class: 'nav-index' }, String(i + 1)))
      btn.appendChild(el('span', { class: 'nav-label' }, p.title))
      nav.appendChild(btn)
    }
    // v1.2：设置项由宿主 schema 表单渲染，这里放一个直达入口，和面板放在一起。
    var set = el('button', { type: 'button', class: 'nav-item nav-settings', 'data-open-settings': '1', title: '打开 AuraBot 里鱼游记的设置页' })
    set.appendChild(el('span', { class: 'nav-index' }, '⚙'))
    set.appendChild(el('span', { class: 'nav-label' }, '设置'))
    nav.appendChild(set)
  }

  var SETTINGS_TAB = 'ext:djt889/fish-diary'

  /** 让外层 AuraBot 控制台切到鱼游记设置页：同源时走宿主自己的 popstate 路由（不刷新），否则整页跳转。 */
  function openSettings() {
    var top = null
    try { top = globalThis.parent && globalThis.parent !== globalThis ? globalThis.parent : null } catch (e) { top = null }
    try {
      if (top && top.history && top.location) {
        var url = new URL(top.location.href)
        url.searchParams.set('aurabotTab', SETTINGS_TAB)
        var prev = top.history.state && top.history.state.aurabotRoute
        var index = (prev && typeof prev.index === 'number' ? prev.index : 0) + 1
        var st = Object.assign({}, top.history.state || {}, { aurabotRoute: { index: index } })
        top.history.pushState(st, '', url.href)
        top.dispatchEvent(new top.PopStateEvent('popstate', { state: st }))
        return
      }
    } catch (e) { /* 跨源或宿主改版：退回整页跳转 */ }
    try {
      var target = top || globalThis
      var u = new URL(target.location.href)
      if (!top) u = new URL('/', u)
      u.searchParams.set('aurabotTab', SETTINGS_TAB)
      target.location.href = u.href
    } catch (e) { /* 忽略 */ }
  }

  function renderBanner() {
    var badge = doc.getElementById('mode-badge')
    if (badge) {
      if (ui.mode === 'live') {
        badge.setAttribute('data-mode', 'live')
        badge.textContent = '实时数据 · ' + core.fmtDayTime(ui.state && ui.state.generatedAt)
      } else {
        badge.setAttribute('data-mode', 'mock')
        badge.textContent = '演示数据（假数据，仅供离线预览）'
      }
    }
    var banner = doc.getElementById('banner')
    if (!banner) return
    var msg = ui.message
    if (!msg) { banner.hidden = true; banner.textContent = ''; return }
    banner.hidden = false
    banner.setAttribute('data-tone', msg.tone || 'ok')
    banner.textContent = msg.text || ''
  }

  function renderToast() {
    var toast = doc.getElementById('toast')
    if (!toast) return
    if (!ui.message) { toast.hidden = true; toast.textContent = ''; return }
    toast.hidden = false
    toast.setAttribute('data-tone', ui.message.tone || 'ok')
    toast.textContent = ui.message.text || ''
  }

  function renderConfirm() {
    var app = doc.getElementById('app')
    if (!app) return
    var old = doc.getElementById('confirm-box')
    if (old && old.parentNode) old.parentNode.removeChild(old)
    if (!ui.pending) return
    var box = el('div', { id: 'confirm-box', class: 'confirm-box', role: 'alertdialog', 'aria-label': '二次确认' })
    box.appendChild(el('p', { class: 'confirm-text' }, ui.pending.confirm || '确认执行这个操作？'))
    box.appendChild(el('p', { class: 'muted small' }, '写操作只在平台回执后算成功；结果不明时不会自动重试。'))
    var row = el('div', { class: 'actions' })
    var okBtn = el('button', { type: 'button', class: 'btn btn-danger', 'data-confirm-ok': 'true' }, ui.busy ? '提交中…' : '确认')
    if (ui.busy) okBtn.setAttribute('disabled', 'disabled')
    var cancelBtn = el('button', { type: 'button', class: 'btn btn-ghost', 'data-confirm-cancel': 'true' }, '取消')
    row.appendChild(okBtn)
    row.appendChild(cancelBtn)
    box.appendChild(row)
    app.insertBefore(box, app.firstChild)
  }

  function render() {
    renderNav()
    renderBanner()
    renderToast()
    var app = doc.getElementById('app')
    if (!app) return
    clear(app)
    var page = core.renderPage(ui.page, ui.state, { status: ui.status, error: ui.error, filters: ui.filters })
    app.appendChild(toDom(page))
    renderConfirm()
    renderLogin()
    var active = doc.querySelector ? doc.querySelector('.nav-item.active') : null
    if (active && typeof active.focus === 'function') active.focus()
  }

  // ── 登录弹层：B 站显示二维码并轮询；抖音打开本机登录窗口后轮询登录状态 ─────────────
  var loginTimer = null

  function renderLogin() {
    var app = doc.getElementById('app')
    if (!app) return
    var old = doc.getElementById('login-box')
    if (old && old.parentNode) old.parentNode.removeChild(old)
    var lg = ui.login
    if (!lg) return
    var label = lg.site === 'douyin' ? '抖音' : lg.site === 'biliapp' ? 'B 站 App ' : 'B 站'
    var box = el('div', { id: 'login-box', class: 'confirm-box login-box', role: 'dialog', 'aria-label': label + '登录' })
    box.appendChild(el('p', { class: 'confirm-text' }, label + '登录'))
    if (lg.qr && /^data:image\/png;base64,/.test(lg.qr)) {
      var img = el('img', { class: 'login-qr', alt: label + '登录二维码', width: '240', height: '240' })
      img.setAttribute('src', lg.qr)
      box.appendChild(img)
    } else if (lg.state === 'pending') {
      box.appendChild(el('p', { class: 'muted small' }, '正在生成二维码…'))
    }
    box.appendChild(el('p', { class: 'small' }, lg.message || ''))
    if (lg.site === 'douyin' && lg.state === 'pending') {
      box.appendChild(el('p', { class: 'muted small' }, '用抖音 App 首页左上角的扫一扫扫码；二维码过期会自动换新的。登好后这里会自动更新。'))
    }
    var row = el('div', { class: 'actions' })
    var done = lg.state === 'done' || lg.state === 'ok' || lg.state === 'error' || lg.state === 'cancelled'
    if (done) row.appendChild(el('button', { type: 'button', class: 'btn', 'data-login-close': 'true' }, '关闭'))
    else row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost', 'data-login-cancel': 'true' }, '取消登录'))
    if (lg.site === 'douyin' && !done) row.appendChild(el('button', { type: 'button', class: 'btn btn-ghost', 'data-login-show': 'douyin' }, '在电脑上打开窗口'))
    if (lg.state === 'error') row.appendChild(el('button', { type: 'button', class: 'btn', 'data-login-site': lg.site }, '重新打开'))
    box.appendChild(row)
    app.insertBefore(box, app.firstChild)
  }

  function loginPost(path, body) {
    var base = sameOriginPath(ui.apiBase)
    var panelToken = (globalThis.__FISH_BOOT__ && typeof globalThis.__FISH_BOOT__.token === 'string') ? globalThis.__FISH_BOOT__.token : ''
    return globalThis.fetch(base + path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-fish-panel-token': panelToken },
      body: JSON.stringify(body || {}),
    }).then(function (res) { return res.json().catch(function () { return { ok: false, message: 'HTTP ' + res.status } }) })
  }

  function stopLoginTimer() { if (loginTimer) { clearTimeout(loginTimer); loginTimer = null } }

  function applyLogin(site, data) {
    var state = String(data && data.state || (data && data.ok === false ? 'error' : 'pending'))
    ui.login = {
      site: site,
      ticket: String(data && data.loginId || (ui.login && ui.login.ticket) || ''),
      state: state,
      message: String(data && (data.message || data.code) || ''),
      qr: data && typeof data.qr === 'string' ? data.qr : (state === 'pending' && ui.login ? ui.login.qr : ''),
    }
  }

  function pollLogin() {
    stopLoginTimer()
    var lg = ui.login
    if (!lg || lg.state !== 'pending' || !lg.ticket) return
    loginTimer = setTimeout(function () {
      loginTimer = null
      var cur = ui.login
      if (!cur || cur.ticket !== lg.ticket) return
      loginPost('/actions/login/check', { loginId: cur.ticket })
        .then(function (data) {
          if (!ui.login || ui.login.ticket !== lg.ticket) return
          applyLogin(cur.site, data)
          if (ui.login.state === 'done' || ui.login.state === 'ok') { fetchStateQuiet(); return }
          render()
          pollLogin()
        })
        .catch(function () { if (ui.login && ui.login.ticket === lg.ticket) pollLogin() })
    }, 2000)
  }

  function startLogin(site) {
    stopLoginTimer()
    if (site !== 'bili' && site !== 'douyin' && site !== 'biliapp') return
    if (ui.mode !== 'live' || !sameOriginPath(ui.apiBase) || typeof globalThis.fetch !== 'function') {
      setMessage('info', '演示数据：登录按钮不会真的打开登录。接入宿主面板后才可用。')
      render()
      return
    }
    ui.login = { site: site, ticket: '', state: 'pending', message: '正在打开登录…', qr: '' }
    render()
    loginPost('/actions/login/open', { site: site })
      .then(function (data) {
        if (!ui.login || ui.login.site !== site) return
        applyLogin(site, data)
        if (ui.login.state === 'ok' || ui.login.state === 'done') fetchStateQuiet()
        else render()
        pollLogin()
      })
      .catch(function (error) {
        ui.login = { site: site, ticket: '', state: 'error', message: '打开登录失败：' + String(error && error.message ? error.message : error), qr: '' }
        render()
      })
  }

  function cancelLogin() {
    stopLoginTimer()
    var lg = ui.login
    ui.login = null
    render()
    if (lg && lg.ticket && ui.mode === 'live') loginPost('/actions/login/cancel', { loginId: lg.ticket }).catch(function () {})
  }

  /** v1.1：抖音要人工验证时，把屏幕外的登录窗口挪回电脑桌面。 */
  function showLoginWindow(site) {
    if (ui.mode !== 'live') return
    loginPost('/actions/login/show', { site: site })
      .then(function (data) {
        setMessage(data && data.ok ? 'info' : 'bad', data && data.ok ? '已在运行鱼游记的电脑上把抖音窗口挪到前面。' : '没打开：' + String((data && (data.message || data.code)) || '窗口已关闭'))
        render()
      })
      .catch(function () { setMessage('bad', '没打开窗口，请稍后再试。'); render() })
  }

  /** v1.1：账号卡片上的「检查登录状态」：真去平台问一次，不只看本地记录。 */
  function verifyLogin(site, btn) {
    if (ui.mode !== 'live') return
    if (btn) { btn.disabled = true; btn.textContent = '检查中…' }
    loginPost('/actions/login/verify', { site: site })
      .then(function (data) {
        var label = site === 'douyin' ? '抖音' : 'B 站'
        var tone = data && data.state === 'ok' ? 'ok' : data && data.state === 'unknown' ? 'info' : 'bad'
        setMessage(tone, label + '：' + String((data && (data.message || data.code)) || '没查到结果'))
        return fetchStateQuiet()
      })
      .catch(function (error) { setMessage('bad', '检查失败：' + String(error && error.message ? error.message : error)); render() })
  }

  function setMessage(tone, text) {
    ui.message = text ? { tone: tone, text: text } : null
  }

  function sameOriginPath(path) {
    if (typeof path !== 'string' || !path) return ''
    if (/^[a-z][a-z0-9+.-]*:/i.test(path) || path.indexOf('//') === 0) return ''
    return path
  }

  function refresh() {
    if (ui.mode !== 'live' || !ui.apiBase) { setMessage('info', '演示数据不会重新读取；接入宿主后点刷新会重新拉取脱敏状态。'); render(); return }
    var url = sameOriginPath(ui.apiBase + '/state')
    if (!url || typeof globalThis.fetch !== 'function') return
    ui.status = 'loading'
    render()
    globalThis.fetch(url, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (res) { if (!res.ok) throw new Error('HTTP ' + res.status); return res.json() })
      .then(function (data) {
        if (!data || data.ok !== true) throw new Error((data && data.message) || '返回数据无效')
        ui.state = data
        ui.status = 'ready'
        ui.error = ''
        setMessage('ok', '已刷新：' + core.fmtDayTime(data.generatedAt))
        render()
      })
      .catch(function (error) {
        ui.status = 'error'
        ui.error = String(error && error.message ? error.message : error)
        render()
      })
  }

  function payloadOf(button) {
    var out = {}
    var keys = ['id', 'site', 'accept', 'reason']
    for (var i = 0; i < keys.length; i++) {
      var v = button.getAttribute('data-' + keys[i])
      if (v === null || v === undefined) continue
      if (keys[i] === 'accept') out.accept = v === 'true'
      else if (v !== '') out[keys[i]] = v
    }
    if (button.getAttribute('data-sure') === 'true') out.confirm = true
    return out
  }

  function submitPending() {
    if (!ui.pending || ui.busy) return
    var path = ACTION_PATHS[ui.pending.action]
    var base = sameOriginPath(ui.apiBase)
    if (ui.mode !== 'live' || !path || !base || typeof globalThis.fetch !== 'function') {
      ui.pending = null
      setMessage('info', '演示数据：这个按钮不会真的提交。接入宿主面板后才会调用对应服务。')
      render()
      return
    }
    ui.busy = true
    render()
    // H2：写动作必须带面板实例令牌（由 boot.js 写入 __FISH_BOOT__.token；同源同页，不落盘）
    var panelToken = (globalThis.__FISH_BOOT__ && typeof globalThis.__FISH_BOOT__.token === 'string') ? globalThis.__FISH_BOOT__.token : ''
    globalThis.fetch(base + path, {
      method: 'POST', credentials: 'same-origin',
      headers: { 'content-type': 'application/json', accept: 'application/json', 'x-fish-panel-token': panelToken },
      body: JSON.stringify(ui.pending.payload || {}),
    })
      .then(function (res) { return res.json().catch(function () { return { ok: false, message: 'HTTP ' + res.status } }) })
      .then(function (data) {
        ui.busy = false
        ui.pending = null
        if (data && data.ok === true) setMessage('ok', '已完成：' + describeResult(ui.pendingActionLabel, data))
        else setMessage('bad', '没有完成：' + String((data && (data.message || data.code)) || '未知原因'))
        return fetchStateQuiet()
      })
      .catch(function (error) {
        ui.busy = false
        ui.pending = null
        setMessage('bad', '没有完成：' + String(error && error.message ? error.message : error))
        render()
      })
  }

  function describeResult(label, data) {
    var parts = [label || data.kind || '操作']
    if (data.applied === true) parts.push('已迁移')
    if (data.restored === true) parts.push('已回滚')
    if (data.found === true) parts.push('找到旧数据')
    if (data.target) parts.push('目标 ' + data.target)
    if (data.state) parts.push('状态 ' + data.state)
    if (data.site) parts.push(data.site)
    if (data.delivered !== undefined) parts.push('送达 ' + data.delivered + ' 个目标')
    if (data.reason) parts.push('（' + data.reason + '）')
    return parts.join(' · ')
  }

  function fetchStateQuiet() {
    var url = sameOriginPath(ui.apiBase + '/state')
    if (ui.mode !== 'live' || !url || typeof globalThis.fetch !== 'function') { render(); return Promise.resolve() }
    return globalThis.fetch(url, { method: 'GET', credentials: 'same-origin', headers: { accept: 'application/json' } })
      .then(function (res) { return res.ok ? res.json() : null })
      .then(function (data) { if (data && data.ok === true) { ui.state = data; ui.status = 'ready'; ui.error = '' } render() })
      .catch(function () { render() })
  }

  function go(pageId) {
    if (!core.pageDef(pageId)) return
    ui.page = pageId
    ui.pending = null
    if (globalThis.location && typeof globalThis.location.hash === 'string') {
      try { globalThis.location.hash = '#/' + pageId } catch (e) { /* file:// 下忽略 */ }
    }
    render()
  }

  function onClick(event) {
    var target = event && event.target
    if (!target || typeof target.closest !== 'function') return
    // 只认左侧导航按钮：页面容器 <section data-page> 也带这个属性，用宽选择器会把页内所有按钮当成「切页」吞掉。
    var navBtn = target.closest('button.nav-item[data-page]')
    if (navBtn) { go(navBtn.getAttribute('data-page')); return }
    if (target.closest('[data-open-settings]')) { openSettings(); return }
    var gotoBtn = target.closest('[data-goto]')
    if (gotoBtn) { go(gotoBtn.getAttribute('data-goto')); return }
    var filterBtn = target.closest('[data-filter]')
    if (filterBtn) {
      var key = filterBtn.getAttribute('data-filter')
      var value = filterBtn.getAttribute('data-value') || ''
      if (key === 'journalScope') ui.filters.journalScope = value
      render()
      return
    }
    if (target.closest('[data-confirm-cancel]')) { ui.pending = null; render(); return }
    if (target.closest('[data-confirm-ok]')) { submitPending(); return }
    var loginBtn = target.closest('[data-login-site]')
    if (loginBtn) { startLogin(loginBtn.getAttribute('data-login-site')); return }
    var showBtn = target.closest('[data-login-show]')
    if (showBtn) { showLoginWindow(showBtn.getAttribute('data-login-show')); return }
    var verifyBtn = target.closest('[data-login-verify]')
    if (verifyBtn) { verifyLogin(verifyBtn.getAttribute('data-login-verify'), verifyBtn); return }
    if (target.closest('[data-login-cancel]')) { cancelLogin(); return }
    if (target.closest('[data-login-close]')) { stopLoginTimer(); ui.login = null; fetchStateQuiet(); return }
    var actionBtn = target.closest('[data-action]')
    if (actionBtn) {
      var action = actionBtn.getAttribute('data-action')
      if (!ACTION_PATHS[action]) return
      var confirmAttr = actionBtn.getAttribute('data-confirm')
      ui.pending = { action: action, payload: payloadOf(actionBtn), confirm: confirmAttr === null ? '' : (confirmAttr || '确认执行这个操作？') }
      ui.pendingActionLabel = actionBtn.textContent || action
      // 只读/即时动作（如迁移预演）不带 data-confirm，直接执行，不弹确认框。
      if (confirmAttr === null) { submitPending(); return }
      render()
    }
  }

  function start() {
    initTheme()
    boot()
    doc.addEventListener('click', onClick)
    var refreshBtn = doc.getElementById('refresh-btn')
    if (refreshBtn) refreshBtn.addEventListener('click', refresh)
    globalThis.addEventListener('hashchange', function () {
      var hash = String(globalThis.location && globalThis.location.hash || '').replace(/^#\/?/, '')
      if (core.pageDef(hash) && hash !== ui.page) { ui.page = hash; ui.pending = null; render() }
    })
    render()
  }

  if (doc.readyState === 'loading') doc.addEventListener('DOMContentLoaded', start)
  else start()

  globalThis.FishPanelApp = {
    ui: ui, go: go, refresh: refresh, submitPending: submitPending, toDom: toDom, payloadOf: payloadOf,
    onThemeMessage: onThemeMessage, applyColors: applyColors, THEME_TOKENS: THEME_TOKENS,
  }
})()
