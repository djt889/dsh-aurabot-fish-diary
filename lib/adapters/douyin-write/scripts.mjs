/**
 * 抖音写适配的页面内脚本（归属：adapters/douyin-write，W12）。
 *
 * 所有脚本都是「字符串表达式」，交给受管页面的 page.evaluate(script) 执行并 await 返回的 Promise。
 * 每个脚本头部两行是离线假页面用来分派的标记：
 *   /*fish-write:<op>* /  +  /*args:<base64 JSON>* /
 * 页面脚本只做 DOM 事实采集、点击、输入与 fetch/XHR 响应抄收；成功/失败判定全在 Node 侧
 * （见 lib/adapters/douyin-write.mjs 与 classify.mjs），方便离线逐条测试。
 *
 * 不读取 cookie / localStorage / 指纹；不绕过验证码；不做任何反检测。
 */

function b64(obj) {
  return Buffer.from(JSON.stringify(obj ?? {}), 'utf8').toString('base64')
}

function script(op, arg, body) {
  return `/*fish-write:${op}*/\n/*args:${b64(arg)}*/\n${body}`
}

export const SCRIPT_OPS = Object.freeze([
  'snapshot', 'click', 'arm', 'await', 'click-await', 'insert', 'read-editor', 'clear-editor',
  'mark-send', 'mark-reply', 'notices',
])

/* ───────────────────────── 快照（只读） ───────────────────────── */

export function buildSnapshotScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('snapshot', arg, String.raw`(function(){
var A = ${A};
var SELS = A.selectors || {};
function visible(el){
  if (!el) return false;
  try {
    var r = el.getBoundingClientRect();
    if (!r || r.width <= 0 || r.height <= 0) return false;
    var s = window.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  } catch (e) { return false; }
}
function textOf(el){
  if (!el) return '';
  var t = el.innerText;
  if (t === undefined || t === null) t = el.textContent;
  return String(t || '').replace(/\u00a0/g, ' ').trim();
}
function all(sel, root){
  try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); } catch (e) { return []; }
}
function pick(root, list){
  list = list || [];
  for (var i = 0; i < list.length; i++) {
    var els = all(list[i], root);
    for (var j = 0; j < els.length; j++) {
      if (visible(els[j])) return { el: els[j], selector: list[i] };
    }
  }
  return null;
}
var out = {
  url: String(location.href),
  title: String(document.title || ''),
  guard: { captcha: false, sms: false, risk: false, rate: false, login: false, restricted: false, signedIn: false },
  video: { scope: false, ids: [] },
  like: { found: false, state: null, selector: null },
  collect: { found: false, state: null, selector: null },
  comment: { iconFound: false, iconSelector: null, editorFound: false, editorSelector: null, editorText: '', editorEmpty: false, listFound: false },
  user: { secUid: null, followBtn: { found: false, selector: null, state: null, text: '' } }
};
var body = '';
try { body = String((document.body && document.body.innerText) || ''); } catch (e) {}
var front = body.slice(0, 6000);
var title = out.title;
var path = String(location.pathname || '');
var g = out.guard;

// 1) 大尺寸验证容器（研究建议的阈值：可见且 >200×150）
try {
  (SELS.captcha || []).forEach(function(sel){
    all(sel).forEach(function(el){
      var r = el.getBoundingClientRect();
      if (visible(el) && r.width > 200 && r.height >= 150) g.captcha = true;
    });
  });
} catch (e) {}

// 2) 文本信号：只用强短语，避免把视频文案里的普通「验证」当验证码
if (/接收短信验证码|获取验证码|请输入验证码/.test(front)) g.sms = true;
if (/滑块验证|请完成(安全)?验证|安全验证|拖动滑块|拖拽滑块|请通过验证|请进行安全验证/.test(front)) g.captcha = true;
if (/访问频繁|操作过频|操作频繁|请求过于频繁|稍后再试/.test(front)) g.rate = true;
if (/当前网络存在风险|当前网络环境异常|当前网络.{0,8}访问受限|账号存在.{0,6}风险|账号异常|网络请求异常/.test(front)) g.risk = true;
if (/安全限制|访问受限|禁止访问|Access Denied/i.test(title)) g.restricted = true;
if (/验证码中间页|安全验证|访问验证|验证中心/.test(title)) g.captcha = true;

// 3) 路由信号
if (/^\/(verify|captcha)(\/|$)/.test(path)) g.captcha = true;
if (/^\/(login|passport)(\/|$)/.test(path)) g.login = true;

// 4) 登录提示（对齐网上冲浪 sites.ts 的账号态识别）
if (/登录后查看|登录后浏览|登录后搜索|请先登录|登录后即可浏览|扫码登录/.test(front)) g.login = true;
try {
  if (all('.login-container, .login-modal, #login-pannel, .website-login__qr-box, .web-login-scan-code__content').some(visible)) g.login = true;
} catch (e) {}
if (all(SELS.profile || []).some(visible)) g.signedIn = true;

// 5) 当前视频作用域：只认 data-e2e-vid 与目标一致的可见 active video
//    2026-12-28 实号：/video/<id> 独立页改版，没有 feed-active-video 了，换成唯一的 [data-e2e="video-detail"]；
//    地址就是目标视频、页面上只有这一个详情容器时，把它当作用域（scopeKind=detail）。
var scopes = all('[data-e2e="feed-active-video"]');
var targetScope = null;
scopes.forEach(function(s){
  var id = s.getAttribute('data-e2e-vid') || s.getAttribute('data-vid') || s.getAttribute('data-aweme-id') || '';
  if (id) out.video.ids.push(id);
  if (A.awemeId && id === A.awemeId && visible(s) && !targetScope) targetScope = s;
});
if (targetScope) { out.video.scope = true; out.video.scopeKind = 'feed'; out.video.scopeSelector = '[data-e2e="feed-active-video"][data-e2e-vid="' + A.awemeId + '"]'; }
if (!targetScope && A.awemeId) {
  var href = String(location.href || '');
  var onTarget = new RegExp('/(?:video|note)/' + A.awemeId + '(?:$|[/?#])').test(path) || new RegExp('[?&]modal_id=' + A.awemeId + '(?:&|#|$)').test(href);
  var details = all('[data-e2e="video-detail"]');
  if (onTarget && scopes.length === 0 && details.length === 1 && visible(details[0])) {
    targetScope = details[0];
    out.video.scope = true; out.video.scopeKind = 'detail'; out.video.scopeSelector = '[data-e2e="video-detail"]';
    out.video.ids.push(A.awemeId);
  }
}
var scopeRoot = targetScope || document;
// 作用域里的按钮：优先可见的；沉浸模式下互动区整块 display:none，按钮还在但 0×0，作用域里唯一的那个也认，标 hidden，交给页面内点击
function pickScoped(root, list){
  var v = pick(root, list);
  if (v) return v;
  if (!targetScope) return null;
  for (var i = 0; i < (list || []).length; i++) {
    var els = all(list[i], root);
    if (els.length === 1) return { el: els[0], selector: list[i], hidden: true };
  }
  return null;
}

// 6) 点赞：class 含 digged 且不含 no-digged（旧模块判据）+ aria/data 态兜底
//    2026-12-28 实号：class 全是哈希，状态在 data-e2e-state="video-player-no-digged" / "...-digged"
var dig = pickScoped(scopeRoot, SELS.like);
if (dig) {
  out.like.found = true; out.like.selector = dig.selector; out.like.hidden = dig.hidden === true;
  var cls = String(dig.el.getAttribute('class') || '');
  var aria = dig.el.getAttribute('aria-pressed');
  var dst = String(dig.el.getAttribute('data-e2e-state') || dig.el.getAttribute('data-state') || '').toLowerCase();
  if (/(^|-)(no|not|un)-?digg/.test(dst)) out.like.state = 'no';
  else if (/digg/.test(dst)) out.like.state = 'yes';
  else if ((/digged/i.test(cls) && !/no-?digged|not-?digged|un-?digged/i.test(cls)) || aria === 'true' || /^(active|selected|on|liked|digged)$/.test(dst)) out.like.state = 'yes';
  else if (/no-?digged|not-?digged|un-?digged/i.test(cls) || aria === 'false' || /^(default|normal|off|no|not-digged)$/.test(dst)) out.like.state = 'no';
}

// 7) 收藏：已收藏 / collected / aria-pressed / data 态；只有明确的「未收藏」证据才允许点
//    2026-12-28 实号：data-e2e-state="video-player-no-collect" / 收藏后不含 no-
var col = pickScoped(scopeRoot, SELS.collect);
if (col) {
  out.collect.found = true; out.collect.selector = col.selector; out.collect.hidden = col.hidden === true;
  var ccls = String(col.el.getAttribute('class') || '');
  var ctext = textOf(col.el) + ' ' + String(col.el.getAttribute('aria-label') || '');
  var caria = col.el.getAttribute('aria-pressed');
  var cst = String(col.el.getAttribute('data-e2e-state') || col.el.getAttribute('data-state') || '').toLowerCase();
  if (/(^|-)(no|not|un)-?collect/.test(cst)) out.collect.state = 'no';
  else if (/collect/.test(cst)) out.collect.state = 'yes';
  else if (/已收藏/.test(ctext) || (/collected/i.test(ccls) && !/not-?collected|un-?collected/i.test(ccls)) || caria === 'true' || /^(active|selected|on|collected)$/.test(cst)) out.collect.state = 'yes';
  else if (caria === 'false' || /not-?collected|un-?collected|no-?collect/i.test(ccls) || /^(default|normal|off|no)$/.test(cst) || /collect/i.test(ccls)) out.collect.state = 'no';
}

// 8) 评论区
var icon = pick(document, SELS.commentIcon);
if (icon) { out.comment.iconFound = true; out.comment.iconSelector = icon.selector; }
// 2026-12-25 实号：编辑器要点过输入区才挂出来，没挂出来时先报输入区在不在
var box = pick(document, SELS.commentContainer);
if (box) { out.comment.containerFound = true; out.comment.containerSelector = box.selector; }
var ed = pick(document, SELS.commentEditor);
if (ed) {
  var et = textOf(ed.el);
  out.comment.editorFound = true;
  out.comment.editorSelector = ed.selector;
  out.comment.editorText = et.slice(0, 2000);
  out.comment.editorEmpty = et === '';
}
out.comment.listFound = all(SELS.commentList || []).some(visible);

// 9) 用户主页与关注按钮（文案：已关注/相互关注/互相关注=已关注；关注/回关=未关注）
if (A.secUid) {
  var um = path.match(/\/user\/([^/?#]+)/);
  out.user.secUid = um ? decodeURIComponent(um[1]) : null;
  var fb = pick(document, SELS.followBtn);
  if (fb) {
    var ft = textOf(fb.el).replace(/\s+/g, '');
    out.user.followBtn = { found: true, selector: fb.selector, state: null, text: ft.slice(0, 24) };
    var fdt = String(fb.el.getAttribute('data-e2e-state') || fb.el.getAttribute('data-state') || '').toLowerCase();
    if (/已关注|相互关注|互相关注/.test(ft) || /^(active|selected|on|followed)$/.test(fdt)) out.user.followBtn.state = 'yes';
    else if (/关注|回关/.test(ft) || /^(default|normal|off)$/.test(fdt)) out.user.followBtn.state = 'no';
  }
}
return out;
})()`)
}

/* ───────────────────────── 普通点击（打开评论区/回复入口/聚焦） ───────────────────────── */

export function buildClickScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('click', arg, String.raw`(function(){
var A = ${A};
function visible(el){
  try { var r = el.getBoundingClientRect(); return !!r && r.width > 0 && r.height > 0 && window.getComputedStyle(el).visibility !== 'hidden'; } catch (e) { return false; }
}
var el = null;
try { el = document.querySelector(A.selector); } catch (e) {}
if (!el) return { clicked: false, reason: 'element-not-found' };
if (!visible(el)) return { clicked: false, reason: 'not-visible' };
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
try { el.click(); } catch (e) { return { clicked: false, reason: 'click-threw' }; }
return { clicked: true };
})()`)
}

/* ───────────────────────── 响应抄收器（fetch + XHR） ───────────────────────── */

const RECORDER_SRC = String.raw`
function __fishWEnsure() {
  var w = window;
  if (w.__fishW && w.__fishW.installed) return w.__fishW;
  var rec = w.__fishW = w.__fishW || { installed: false, responses: [], confirmClicked: false };
  rec.responses = [];
  try {
    var origFetch = w.fetch;
    rec.origFetch = origFetch;
    rec.origXHR = w.XMLHttpRequest;
    if (typeof origFetch === 'function') {
      w.fetch = function(input, init) {
        var url = '';
        try { url = typeof input === 'string' ? input : (input && input.url) || String(input || ''); } catch (e) {}
        var method = '';
        try { method = (init && init.method) || (input && input.method) || 'GET'; } catch (e) {}
        var reqBody = '';
        try { if (init && typeof init.body === 'string') reqBody = init.body.slice(0, 200000); } catch (e) {}
        var p = origFetch.apply(this, arguments);
        try {
          p.then(function(res) {
            try {
              var hdrs = {};
              if (res.headers && typeof res.headers.forEach === 'function') { res.headers.forEach(function(v, k) { hdrs[String(k).toLowerCase()] = String(v); }); }
              res.clone().text().then(function(t) {
                rec.responses.push({ url: url, method: String(method).toUpperCase(), status: res.status, headers: hdrs, bodyText: String(t || '').slice(0, 200000), reqBody: reqBody, via: 'fetch' });
              }).catch(function(){});
            } catch (e) {}
          }).catch(function(){});
        } catch (e) {}
        return p;
      };
    }
    if (typeof rec.origXHR === 'function') {
      var XO = rec.origXHR;
      function WrappedXHR() {
        var xhr = new XO();
        var info = { url: '', method: 'GET', reqBody: '' };
        var open = xhr.open;
        var send = xhr.send;
        xhr.open = function(m, u) { try { info.url = String(u); info.method = String(m || 'GET').toUpperCase(); } catch (e) {} return open.apply(xhr, arguments); };
        xhr.send = function(body) {
          try { if (typeof body === 'string') info.reqBody = body.slice(0, 200000); } catch (e) {}
          try {
            xhr.addEventListener('loadend', function() {
              try {
                var text = '';
                if (xhr.responseType === 'json') text = JSON.stringify(xhr.response);
                else if (typeof xhr.responseText === 'string') text = xhr.responseText;
                var hdrs = {};
                var raw = '';
                try { raw = xhr.getAllResponseHeaders() || ''; } catch (e) {}
                raw.trim().split(/[\r\n]+/).forEach(function(line) {
                  var i = line.indexOf(':');
                  if (i > 0) hdrs[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
                });
                rec.responses.push({ url: info.url, method: info.method, status: xhr.status, headers: hdrs, bodyText: String(text || '').slice(0, 200000), reqBody: info.reqBody, via: 'xhr' });
              } catch (e) {}
            });
          } catch (e) {}
          return send.apply(xhr, arguments);
        };
        return xhr;
      }
      WrappedXHR.prototype = XO.prototype;
      w.XMLHttpRequest = WrappedXHR;
    }
    rec.installed = true;
  } catch (e) { rec.installed = false; }
  return rec;
}
function __fishWRestore(rec) {
  try { if (rec && rec.origFetch) window.fetch = rec.origFetch; if (rec && rec.origXHR) window.XMLHttpRequest = rec.origXHR; } catch (e) {}
  if (rec) rec.installed = false;
}
function __fishWMatch(res, cfg) {
  if (!res) return false;
  var url = String(res.url || '');
  var ends = cfg.endpoints || [];
  var hit = false;
  for (var i = 0; i < ends.length; i++) { if (url.indexOf(ends[i]) !== -1) { hit = true; break; } }
  if (!hit) return false;
  if (cfg.methods && cfg.methods.length) {
    var okm = false;
    for (var j = 0; j < cfg.methods.length; j++) { if (String(res.method || '').toUpperCase() === String(cfg.methods[j]).toUpperCase()) okm = true; }
    if (!okm) return false;
  }
  return true;
}
function __fishWConfirm(cfg, rec) {
  var labels = cfg.confirmTexts || [];
  if (!labels.length || rec.confirmClicked) return false;
  var nodes = [];
  try { nodes = Array.prototype.slice.call(document.querySelectorAll('[role="dialog"] button, [role="dialog"] [role="button"], [class*="modal"] button, [class*="Modal"] button, [class*="dialog"] button, [class*="confirm"] button, button')); } catch (e) {}
  for (var i = 0; i < nodes.length; i++) {
    var el = nodes[i];
    var r = el.getBoundingClientRect ? el.getBoundingClientRect() : null;
    if (!r || r.width <= 0 || r.height <= 0) continue;
    var t = String(el.innerText || el.textContent || '').replace(/\s+/g, '');
    if (labels.indexOf(t) !== -1) {
      try { el.click(); rec.confirmClicked = true; return true; } catch (e) {}
    }
  }
  return false;
}
function __fishWAwait(cfg, rec) {
  return new Promise(function(resolve) {
    var deadline = Date.now() + (cfg.timeoutMs || 12000);
    function scan() {
      for (var i = 0; i < rec.responses.length; i++) {
        if (__fishWMatch(rec.responses[i], cfg)) { var r = rec.responses.splice(i, 1)[0]; return r; }
      }
      return null;
    }
    function finish(out) { __fishWRestore(rec); resolve(out); }
    var hit = scan();
    if (hit) return finish({ got: true, response: hit });
    var confirmAt = 0;
    var timer = setInterval(function() {
      var found = scan();
      if (found) { clearInterval(timer); return finish({ got: true, response: found }); }
      if (__fishWConfirm(cfg, rec)) { confirmAt = Date.now(); deadline = Math.max(deadline, confirmAt + (cfg.confirmTimeoutMs || 6000)); }
      if (Date.now() >= deadline) {
        clearInterval(timer);
        var last = scan();
        if (last) return finish({ got: true, response: last });
        return finish({ got: false, timeout: true });
      }
    }, 80);
  });
}
`

export function buildArmScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('arm', arg, String.raw`(function(){${RECORDER_SRC}
var cfg = ${A};
var rec = __fishWEnsure();
rec.responses = [];
rec.confirmClicked = false;
return { armed: rec.installed === true };
})()`)
}

export function buildAwaitScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('await', arg, String.raw`(function(){${RECORDER_SRC}
var cfg = ${A};
var rec = __fishWEnsure();
return __fishWAwait(cfg, rec);
})()`)
}

export function buildClickAwaitScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('click-await', arg, String.raw`(function(){${RECORDER_SRC}
var A = ${A};
var el = null;
// scope：只在目标视频作用域里找按钮（2026-12-28 沉浸模式下按钮隐藏，走页面内点击时防止点到别处）
try { var root = A.scope ? document.querySelector(A.scope) : document; el = root ? root.querySelector(A.selector) : null; } catch (e) {}
if (!el) return Promise.resolve({ clicked: false, got: false, reason: 'element-not-found' });
var rec = __fishWEnsure();
rec.responses = [];
rec.confirmClicked = false;
try { el.scrollIntoView({ block: 'center', inline: 'center' }); } catch (e) {}
try { el.click(); } catch (e) { __fishWRestore(rec); return Promise.resolve({ clicked: false, got: false, reason: 'click-threw' }); }
return __fishWAwait(A, rec).then(function(r){ r.clicked = true; return r; });
})()`)
}

/* ───────────────────────── 评论输入框：读 / 清 / 插入 ───────────────────────── */

export function buildReadEditorScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('read-editor', arg, String.raw`(function(){
var A = ${A};
var el = null;
try { el = document.querySelector(A.selector); } catch (e) {}
if (!el) return { found: false, text: '' };
var t = el.innerText; if (t === undefined || t === null) t = el.textContent;
var out = { found: true, text: String(t || '').replace(/\u00a0/g, ' ').trim().slice(0, 2000) };
// 真 @ 选中后是 span.douyin_mention_word（2026-12-25 实号）
if (A.detail) out.mentions = Array.prototype.slice.call(el.querySelectorAll('.douyin_mention_word')).map(function(s){ return String(s.innerText || s.textContent || '').trim(); });
// 回复状态时输入区上方挂着「回复@某人: 原话」
if (A.detail) {
  // 只在输入区附近找，评论列表里的字不算
  var near = el.closest('.comment-input-inner-container') || el;
  for (var u = 0; u < 4 && near.parentElement; u++) near = near.parentElement;
  var tag = Array.prototype.slice.call(near.querySelectorAll('span,div,p')).filter(function(e){
    if (e.children.length) return false;
    var r = e.getBoundingClientRect();
    return r.width > 2 && r.height > 2 && /^回复@/.test(String(e.innerText || '').trim());
  })[0];
  out.replyTo = tag ? String(tag.innerText).trim().slice(0, 80) : '';
}
return out;
})()`)
}

export function buildClearEditorScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('clear-editor', arg, String.raw`(function(){
var A = ${A};
var el = null;
try { el = document.querySelector(A.selector); } catch (e) {}
if (!el) return { cleared: false, text: '', reason: 'editor-not-found' };
function read(){ var t = el.innerText; if (t === undefined || t === null) t = el.textContent; return String(t || '').trim(); }
try { el.focus(); } catch (e) {}
try {
  var range = document.createRange();
  range.selectNodeContents(el);
  var sel = window.getSelection();
  sel.removeAllRanges();
  sel.addRange(range);
  document.execCommand('delete', false);
} catch (e) {}
if (read() !== '') {
  try { el.textContent = ''; } catch (e) {}
  try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); } catch (e) {}
}
var now = read();
return { cleared: now === '', text: now.slice(0, 2000) };
})()`)
}

export function buildInsertScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('insert', arg, String.raw`(function(){
var A = ${A};
var el = null;
try { el = document.querySelector(A.selector); } catch (e) {}
if (!el) return { found: false, textNow: '', matched: false, reason: 'editor-not-found' };
function norm(s){ return String(s === undefined || s === null ? '' : s).replace(/\r\n/g, '\n').replace(/\u00a0/g, ' ').trim(); }
function read(){ var t = el.innerText; if (t === undefined || t === null) t = el.textContent; return norm(t); }
var want = norm(A.text);
try { el.focus(); } catch (e) {}
// 清掉输入框里上次残留的半句话（只清同一个输入框，且只在非空时）
if (read() !== '') {
  try {
    var range = document.createRange();
    range.selectNodeContents(el);
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
    document.execCommand('delete', false);
  } catch (e) {}
  if (read() !== '') {
    try { el.textContent = ''; } catch (e) {}
    try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'deleteContentBackward' })); } catch (e) {}
  }
}
if (A.mode === 'clear') { var cnow = read(); return { found: true, textNow: cnow.slice(0, 2000), matched: cnow === '' }; }
// 只打一次：execCommand('insertText') 能触发 Draft.js 的 beforeinput/input
var ok = false;
try { ok = document.execCommand('insertText', false, A.text); } catch (e) { ok = false; }
if (read() !== want) {
  // 兜底（可能对 Draft.js 无效；后面会按 read() 校验，对不上就不发）
  try {
    el.textContent = A.text;
    try { el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: A.text })); } catch (e) {}
  } catch (e) {}
}
var now = read();
return { found: true, textNow: now.slice(0, 2000), matched: now === want, via: ok ? 'execCommand' : 'fallback' };
})()`)
}

/* ───────────────────────── 发送按钮 / 楼中楼回复入口 打标 ───────────────────────── */

export function buildMarkSendScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('mark-send', arg, String.raw`(function(){
var SELS = ${A}.selectors || {};
function visible(el){
  if (!el) return false;
  try { var r = el.getBoundingClientRect(); if (!r || r.width <= 0 || r.height <= 0) return false; var s = window.getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden'; } catch (e) { return false; }
}
function all(sel, root){ try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); } catch (e) { return []; } }
try { document.querySelectorAll('[data-fish-w="send"]').forEach(function(e){ e.removeAttribute('data-fish-w'); }); } catch (e) {}
// 1) 评论输入容器（旧模块的 .comment-input-inner-container）
var container = null;
(SELS.commentContainer || []).some(function(sel){ container = all(sel).filter(visible)[0] || null; return !!container; });
if (!container) {
  // 兜底：从可见编辑器往上找 3 层容器
  var ed = null;
  (SELS.commentEditor || []).some(function(sel){ ed = all(sel).filter(visible)[0] || null; return !!ed; });
  if (ed) container = ed.closest('.comment-input-inner-container') || ed.parentElement;
}
if (!container) return { found: false, reason: 'container-not-found' };
// 2) 从容器往上 3 层（旧模块：再往上 3 层找带 svg、宽>10 的最右 span）
var root = container;
for (var i = 0; i < 3 && root.parentElement; i++) root = root.parentElement;
// 2a) 明确的「发送」文字按钮
var textBtn = null;
all('button, [role="button"], span, div', root).forEach(function(el){
  if (el === container || container.contains(el)) return;
  if (!visible(el)) return;
  var t = String(el.innerText || '').replace(/\s+/g, '');
  if (t === '发送') textBtn = el;
});
if (textBtn) {
  textBtn.setAttribute('data-fish-w', 'send');
  return { found: true, selector: '[data-fish-w="send"]', via: 'text' };
}
// 2b) 没有文字按钮时的图标按钮：带 svg、宽>10 的最右 span
var spans = all('span', root).filter(function(el){ return visible(el) && el.querySelector('svg') && el.getBoundingClientRect().width > 10; });
if (!spans.length) return { found: false, reason: 'send-button-not-found' };
spans.sort(function(a, b){ return b.getBoundingClientRect().right - a.getBoundingClientRect().right; });
spans[0].setAttribute('data-fish-w', 'send');
return { found: true, selector: '[data-fish-w="send"]', via: 'svg-rightmost' };
})()`)
}

export function buildMarkReplyScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('mark-reply', arg, String.raw`(function(){
var A = ${A};
var cid = String(A.commentId || '');
var step = A.step || 'comment';
function visible(el){
  if (!el) return false;
  try { var r = el.getBoundingClientRect(); if (!r || r.width <= 0 || r.height <= 0) return false; var s = window.getComputedStyle(el); return s.display !== 'none' && s.visibility !== 'hidden'; } catch (e) { return false; }
}
function all(sel, root){ try { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); } catch (e) { return []; } }
function textOf(el){ return String((el && (el.innerText || el.textContent)) || '').replace(/\u00a0/g, ' ').trim(); }
// 页面是 React：评论编号、通知编号只在组件属性里，往上翻几层 fiber 找
function up(el, depth, fn){
  var k = Object.keys(el).filter(function(x){ return x.indexOf('__reactFiber$') === 0; })[0];
  for (var f = k ? el[k] : null, j = 0; f && j < depth; f = f.return, j++) { var r = fn(f.memoizedProps || {}); if (r) return r; }
  return null;
}
function mark(el, name){
  try { document.querySelectorAll('[data-fish-w="' + name + '"]').forEach(function(e){ e.removeAttribute('data-fish-w'); }); } catch (e) {}
  el.setAttribute('data-fish-w', name);
  return { found: true, selector: '[data-fish-w="' + name + '"]' };
}
if (step === 'entry') {
  // 个人页顶上的「通知」（2026-12-25 实号是个 P）
  var en = all('div,span,a,p,button').filter(function(e){ return textOf(e) === '通知' && visible(e); });
  return en.length ? mark(en[en.length - 1], 'notice') : { found: false, reason: 'notice-entry-not-found' };
}
if (step === 'row') {
  var nid = String(A.nid || '');
  var rows = all('div');
  for (var r = 0; r < rows.length; r++) {
    if (!visible(rows[r])) continue;
    var hit = up(rows[r], 3, function(p){
      for (var key in p) {
        var v = p[key];
        if (!v || typeof v !== 'object') continue;
        if (nid && String(v.nid_str || '') === nid) return true;
        if (cid && v.comment && v.comment.comment && String(v.comment.comment.cid) === cid) return true;
      }
      return null;
    });
    if (hit) return mark(rows[r], 'notice-row');
  }
  return { found: false, reason: 'notice-not-found' };
}
if (step === 'at') {
  // 输入「@名字」后弹出的候选框，每行第一行字是昵称；只认一字不差的
  var name = String(A.name || '');
  var boxEl = all('.atBox-inner-container').filter(visible)[0];
  if (!boxEl) return { found: false, reason: 'at-box-missing' };
  var cands = Array.prototype.slice.call(boxEl.children).filter(visible);
  for (var c = 0; c < cands.length; c++) {
    if (textOf(cands[c]).split('\n')[0].trim() === name) return mark(cands[c], 'at');
  }
  return { found: false, reason: 'at-user-not-found', names: cands.slice(0, 6).map(function(e){ return textOf(e).split('\n')[0].slice(0, 30); }) };
}
try { document.querySelectorAll('[data-fish-w="reply"]').forEach(function(e){ e.removeAttribute('data-fish-w'); }); } catch (e) {}
var ATTRS = ['data-comment-id', 'data-cid', 'data-id', 'data-e2e-comment-id'];
var item = null;
var divs = all('div');
for (var d = 0; d < divs.length && !item; d++) {
  var info = up(divs[d], 4, function(p){ return p.commentInfo && typeof p.commentInfo === 'object' ? p.commentInfo : null; });
  if (info && String(info.cid) === cid) item = divs[d];
}
var items = item ? [] : all('[data-e2e="comment-item"]');
for (var i = 0; i < items.length && !item; i++) {
  var it = items[i];
  if (ATTRS.some(function(a){ return it.getAttribute(a) === cid; })) { item = it; break; }
  var ds = all('[data-comment-id], [data-cid], [data-id]', it);
  if (ds.some(function(d){ return ATTRS.some(function(a){ return d.getAttribute(a) === cid; }); })) item = it;
}
if (!item) return { found: false, reason: 'comment-not-found' };
var trig = null;
var anchor = all('[data-e2e="comment-reply"]', item).filter(visible)[0] || null;
if (anchor) trig = anchor;
if (!trig) {
  trig = all('button, span, div, a', item).filter(function(el){
    if (!visible(el)) return false;
    var t = String(el.innerText || '').trim();
    return (t === '回复' || t === '回复TA') && el.children.length === 0;
  })[0] || null;
}
if (!trig) return { found: false, reason: 'reply-trigger-not-found' };
trig.setAttribute('data-fish-w', 'reply');
return { found: true, selector: '[data-fish-w="reply"]' };
})()`)
}

/* ───────────────────────── @ 通知只读拉取（C15） ───────────────────────── */

export function buildNoticesScript(arg) {
  const A = JSON.stringify(arg ?? {})
  return script('notices', arg, String.raw`(function(){
var A = ${A};
if (location.origin.indexOf('douyin.com') === -1) return Promise.resolve({ status: 0, error: 'not-douyin-origin', bodyText: '' });
return fetch(A.url, { method: 'GET', credentials: 'include', headers: { accept: 'application/json' } }).then(function(r){
  return r.text().then(function(t){ return { status: r.status, headers: {}, bodyText: String(t || '').slice(0, 200000) }; });
}).catch(function(e){ return { status: 0, error: String((e && e.message) || e), bodyText: '' }; });
})()`)
}
