/**
 * 抖音只读适配的端点、选择器与页面脚本（归属：adapters/douyin-read，W6）。
 *
 * 来源与证据等级（详见 docs/worklog/W06.md）：
 * - 接口路径与公共参数：项目内部抖音网页端调研笔记 §3（未随仓库发布）
 *   （旧 AuraBot 抖音模块 site.mjs 的 BASE、xia28 dsh-douyin-scroll lib/douyin.mjs 的页面内 fetch 写法）；
 *   全部为参考项目作者自述，未经本机实号复验。
 * - DOM 选择器：调研文档 §3.5「DOM 选择器表（2026-10 快照，失效前兜底）」，优先 data-e2e。
 * - 状态探针：改编自 vendor/bilibili-browse-64e30a7/src/sites.ts inspect/VERIFY 与旧模块 VERIFY_PROBE，
 *   补充「弹层需可见且够大」的判定，避免隐藏模板误报。
 */

/** 页面内同源 fetch 的公共查询参数（会过时；接口失败自动降级 DOM）。 */
export const BASE_PARAMS = Object.freeze({
  device_platform: 'webapp',
  aid: '6383',
  channel: 'channel_pc_web',
  pc_client_type: '1',
  version_code: '290100',
  version_name: '29.1.0',
  cookie_enabled: 'true',
  platform: 'PC',
  downlink: '10',
})

/** 只读接口路径白名单（都是 /aweme/v1/web/ 下的 GET；url 只由这里拼出）。 */
export const API = Object.freeze({
  search: '/aweme/v1/web/search/item/',
  detail: '/aweme/v1/web/aweme/detail/',
  comments: '/aweme/v1/web/comment/list/',
  commentReplies: '/aweme/v1/web/comment/list/reply/',
  profileOther: '/aweme/v1/web/user/profile/other/',
  profileSelf: '/aweme/v1/web/user/profile/self/',
  userPosts: '/aweme/v1/web/aweme/post/',
  followingList: '/aweme/v1/web/user/following/list/',
  followingFeed: '/aweme/v1/web/follow/feed/',
  // 弹幕（2026-12-24 匿名验证）：一次最多回 32 秒的弹幕，要按段往后翻
  danmaku: '/aweme/v1/web/danmaku/get_v2/',
})

/** 接口里的业务码：这些说明没登录（旧模块 NOT_LOGIN）。 */
export const NOT_LOGIN_CODES = Object.freeze([8, 2190008])
/** 关注列表「对方设置了隐私」的业务码（yunsur api_relation 注释）。 */
export const PRIVACY_CODE = 2096

/** DOM 兜底选择器（data-e2e 优先，语义 class 片段次之）。 */
export const SEL = Object.freeze({
  // 搜索页
  searchCard: '.search-result-card, [data-e2e="search-result-card"]',
  searchVideoAnchor: 'a[href*="/video/"]',
  searchUserAnchor: 'a[href*="/user/"]',
  // 详情页
  detailDesc: '[data-e2e="video-desc"], [data-e2e="detail-video-desc"]',
  detailAuthor: '[data-e2e="user-info"] a[href*="/user/"], [data-e2e="detail-video-author"] a[href*="/user/"]',
  userInfo: '[data-e2e="user-info"]',
  video: 'video',
  // 评论
  commentItem: '[data-e2e="comment-item"]',
  commentText: '[data-e2e="comment-level-1"], [data-e2e="comment-content"]',
  userAnchor: 'a[href*="/user/"]',
  // 个人主页
  userAvatar: '[data-e2e="user-avatar"]',
  userSignature: '[data-e2e="user-signature"], [data-e2e="user-info-signature"]',
  userLikeTab: '[data-e2e="user-tab-like"]',
})

/**
 * 页面状态探针：返回 'verify' | 'restricted' | 'login' | 'rate_limit' | 'signedIn' | 'public' | 'unknown'。
 * 前四种都是「被挡住」，读到后不读内容、抛 PlatformError 并通知 onBlocked。
 */
export const STATE_PROBE = `/*douyin:state*/ (() => {
  try {
    const href = String(location.href || '');
    const title = String(document.title || '');
    const body = document.body;
    const text = String((body && body.innerText) || '').slice(0, 20000);
    const shown = (el) => {
      try {
        const r = el.getBoundingClientRect();
        if (!(r.width > 0 && r.height > 0)) return false;
        const s = getComputedStyle(el);
        return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity === '' ? 1 : s.opacity) > 0.05;
      } catch (e) { return false; }
    };
    const big = (el) => { try { const r = el.getBoundingClientRect(); return r.width > 200 && r.height > 150 && shown(el); } catch (e) { return false; } };

    const captchaNodes = Array.from(document.querySelectorAll('#captcha_container, .captcha_verify_container, [id^="captcha_container"], [class*="captcha_verify"], iframe[src*="verifycenter"], iframe[src*="captcha"]'));
    if (/(verifycenter|captcha|\\/verify\\b)/i.test(href) || /验证码中间页|安全验证|验证中心|滑块验证|访问验证/.test(title) || captchaNodes.some(big)) return 'verify';

    if (/当前网络存在风险|当前网络环境异常|当前网络.*访问受限|访问受限|安全限制/.test(title + '\\n' + text.slice(0, 2000))) return 'restricted';

    if (/\\/passport\\/|\\/login\\b/.test(href) || /扫码登录|验证码登录|密码登录|登录后即可搜索|登录后查看|请先登录/.test(text.slice(0, 6000))) return 'login';
    const loginBox = document.querySelector('.login-container, .login-mask, #login-pannel, .website-login__qr-box, [class*="login-modal"], [class*="login_panel"]');
    if (loginBox && big(loginBox)) return 'login';

    if (/访问频繁|操作频繁|操作过频|请求过于频繁|请稍后再试|too many requests/i.test(text.slice(0, 4000))) return 'rate_limit';

    if (document.querySelector('[data-e2e="user-info"] a[href*="/user/"], [data-e2e="user-avatar"]')) return 'signedIn';
    if (!String(text || '').trim() && !String(title || '').trim()) return 'unknown';
    return 'public';
  } catch (e) { return 'unknown'; }
})()`

/** 取当前页面完整 HTML（DOM 兜底解析在 Node 里做，见 parse.mjs）。 */
export const HTML_PROBE = '/*douyin:html*/ document.documentElement.outerHTML'

/** 取页面当前主视频的时长/就绪情况（抽帧用）。 */
export const FRAME_INFO_SCRIPT = `/*douyin:frame-info*/ (() => {
  try {
    const videos = Array.from(document.querySelectorAll('video'));
    const pick = videos.find((v) => { try { const r = v.getBoundingClientRect(); return r.width > 120 && r.height > 100; } catch (e) { return false; } }) || videos[0] || null;
    if (!pick) return { ok: false, reason: 'no-video' };
    const d = Number(pick.duration);
    return { ok: true, duration: Number.isFinite(d) && d > 0 ? d : null, ready: pick.readyState >= 2, currentTime: Number.isFinite(Number(pick.currentTime)) ? Number(pick.currentTime) : 0 };
  } catch (e) { return { ok: false, reason: 'probe-failed' }; }
})()`

/** 把页面主视频定位到目标秒并等它 seek 完成（抽帧用；最多等约 3 秒，不无限挂起）。 */
export function frameSeekScript(targetSecond) {
  return `/*douyin:frame-seek*/ (async () => {
    try {
      const videos = Array.from(document.querySelectorAll('video'));
      const v = videos.find((x) => { try { const r = x.getBoundingClientRect(); return r.width > 120 && r.height > 100; } catch (e) { return false; } }) || videos[0];
      if (!v) return { ok: false, reason: 'no-video' };
      const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
      if (v.readyState < 2) {
        try { if (v.paused) v.play().catch(() => {}); } catch (e) {}
        for (let i = 0; i < 24 && v.readyState < 2; i++) await sleep(250);
      }
      if (v.readyState < 2) return { ok: false, reason: 'video-not-ready' };
      const duration = Number(v.duration);
      const target = ${JSON.stringify(Number(targetSecond) || 0)};
      let current = Number(v.currentTime) || 0;
      if (Number.isFinite(duration) && duration > 0) {
        const t = Math.min(Math.max(0, target), Math.max(0, duration - 0.05));
        if (Math.abs(current - t) > 0.12) {
          try { if (v.pause) v.pause(); } catch (e) {}
          await new Promise((resolve) => {
            let done = false;
            const finish = () => { if (done) return; done = true; try { v.removeEventListener('seeked', finish); } catch (e) {} resolve(); };
            try { v.addEventListener('seeked', finish); } catch (e) {}
            setTimeout(finish, 2500);
            try { v.currentTime = t; } catch (e) { finish(); }
          });
          current = Number(v.currentTime) || t;
        } else current = t;
      }
      // 抖音暂停时会在画面正中盖一个播放图标，videoFrame 的遮挡检查会因此拒绝截图（v14 实测）；
      // seek 完恢复播放让图标消失，截图时刻只比目标秒晚零点几秒。
      try { if (v.paused) await v.play().catch(() => {}); } catch (e) {}
      await sleep(340);
      return { ok: true, currentTime: Number.isFinite(current) ? current : 0, duration: Number.isFinite(duration) && duration > 0 ? duration : null };
    } catch (e) { return { ok: false, reason: 'seek-failed' }; }
  })()`
}

/** 取页面当前主视频的非 blob 直链（拿不到就 null；音频直链兜底用）。 */
export const VIDEO_SRC_SCRIPT = `/*douyin:video-src*/ (() => {
  try {
    const videos = Array.from(document.querySelectorAll('video'));
    const pick = videos.find((v) => { try { const r = v.getBoundingClientRect(); return r.width > 120 && r.height > 100; } catch (e) { return false; } }) || videos[0] || null;
    if (!pick) return { ok: false, reason: 'no-video' };
    const srcs = [pick.currentSrc, pick.src, ...Array.from(pick.querySelectorAll('source')).map((s) => s.src)].filter((x) => typeof x === 'string' && /^https?:\\/\\//i.test(x));
    return { ok: true, src: srcs[0] || null };
  } catch (e) { return { ok: false, reason: 'probe-failed' }; }
})()`
