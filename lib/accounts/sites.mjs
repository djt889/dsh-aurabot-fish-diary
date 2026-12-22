/**
 * 受管浏览器站点元数据、站外拦截与页面态识别（归属：accounts，W1；A02/E08）。
 *
 * 移植自 vendor/bilibili-browse-64e30a7/src/sites.ts（CC BY-NC-SA 4.0，
 * commit 64e30a7f01c837be8959f5a122e0c0543796ec05，作者 shangxueink）。
 * 改动：
 *   - 去掉 TS 类型声明，错误改用 FishError/PlatformError（站外访问 code=PLATFORM_UNSUPPORTED）；
 *   - 站点元数据与选择器逐字保留；inspect/prepareLogin 逻辑不变；
 *   - 新增 BROWSER_SITE_NAMES/isSite/站点显示名等小助手，供 accounts/browser 复用。
 * 只做只读识别，不保存 cookie、不写盘。
 */
import { ERROR_CODES, FishError, PlatformError } from '../core/errors.mjs'

/** 四个站点元数据：home 用于同源校验，profile 是「已登录」的页面选择器。 */
export const sites = Object.freeze({
  抖音: Object.freeze({
    home: 'https://www.douyin.com/',
    // 2026-12 实测：新版首页顶栏登录后才有头像（a[href*="/user/self"] 内的 img / live-avatar），
    // 未登录时同一位置只有「登录」按钮、self 链接里没有 img。旧选择器只在用户主页存在，首页永远判成未登录。
    profile: '#douyin-header a[href*="/user/self"] img, #douyin-header [data-e2e="live-avatar"], [data-e2e="user-info"] a[href*="/user/"], [data-e2e="user-avatar"]',
  }),
  小红书: Object.freeze({
    home: 'https://www.xiaohongshu.com/explore',
    profile: '.user.side-bar-component a[href*="/user/profile/"], .side-bar a[href*="/user/profile/"]',
  }),
  小黑盒: Object.freeze({
    home: 'https://www.xiaoheihe.cn/app/bbs/home',
    profile: 'nav .nav-actions [class*="avatar"], nav .nav-actions a[href*="/user/"]',
  }),
  红果短剧: Object.freeze({
    home: 'https://hongguoduanju.com/rank/hot-drama',
    profile: 'header [class*="avatar"]',
  }),
})

/** 已知浏览器站点中文名（保持上游顺序）。 */
export const platforms = Object.freeze(Object.keys(sites))

/** 与本项目账号站点键的对应：bili/douyin → 中文站点名（仅抖音有浏览器会话）。 */
export const SITE_TO_BROWSER_NAMES = Object.freeze({
  douyin: '抖音',
  抖音: '抖音',
  小红书: '小红书',
  小黑盒: '小黑盒',
  红果短剧: '红果短剧',
})

export const OFF_ORIGIN_MESSAGE = '已停止访问站外页面'

/** @param {unknown} value @returns {string} value 本身（已知中文站点名） */
export function assertSite(value) {
  if (typeof value !== 'string' || !Object.hasOwn(sites, value)) {
    throw new FishError(ERROR_CODES.INVALID_INPUT, '未知信息平台')
  }
  return value
}

/** @param {unknown} value @returns {boolean} */
export function isSite(value) {
  return typeof value === 'string' && Object.hasOwn(sites, value)
}

/**
 * 只允许访问站点 home 同源、https、无端口、无用户名/密码的地址。
 * 不合规抛 PlatformError('unsupported')，文案含「站外」。
 * @param {string} site 中文站点名
 * @param {string} url
 */
export function checkOrigin(site, url) {
  assertSite(site)
  let page
  try {
    page = new URL(String(url ?? ''))
  } catch {
    throw new PlatformError('unsupported', OFF_ORIGIN_MESSAGE)
  }
  let home
  try {
    home = new URL(sites[site].home)
  } catch {
    throw new PlatformError('unsupported', OFF_ORIGIN_MESSAGE)
  }
  if (page.origin !== home.origin || page.username || page.password) {
    throw new PlatformError('unsupported', OFF_ORIGIN_MESSAGE)
  }
  return page
}

/**
 * 读当前页面态：'restricted' | 'verify' | 'signedIn' | 'login' | 'unknown' | 'public'。
 * 先做同源校验（页面跑出站外直接抛），再在页面内查标题/正文/登录框/头像。
 * @param {string} site 中文站点名
 * @param {any} page puppeteer 页面或等价假页面
 */
export async function inspect(site, page) {
  checkOrigin(site, page.url())
  return page.evaluate((profile) => {
    const visible = (el) => !(el && typeof el.getClientRects === 'function') ? false : !!el.getClientRects().length
    const front = (document.body && document.body.innerText ? document.body.innerText.trim().slice(0, 400) : '') || ''
    const title = document.title || ''
    if (
      /安全限制|访问受限|禁止访问|Access Denied/i.test(title) ||
      /当前网络存在风险|当前网络环境异常|当前网络.*访问受限/.test(front)
    ) {
      return 'restricted'
    }
    if (
      /验证码中间页|安全验证|访问验证|验证中心/.test(title) ||
      /请完成.{0,8}验证|拖动滑块|请通过验证|请进行安全验证/.test(front) ||
      visible(document.querySelector('iframe[src*="captcha"],#captcha_container,[id*="captcha-verify"]'))
    ) {
      return 'verify'
    }
    if (visible(document.querySelector(profile))) return 'signedIn'
    if (
      /登录后查看|登录后浏览|登录后搜索|请先登录|登录后即可浏览/.test(front) ||
      visible(
        document.querySelector(
          '.login-container, .login-modal, #login-pannel, .website-login__qr-box, .web-login-scan-code__content',
        ),
      )
    ) {
      return 'login'
    }
    if (!front) return 'unknown'
    return 'public'
  }, sites[site].profile)
}

/**
 * 登录入口：若尚未登录，点一次页面上的「登录/立即登录」按钮，返回期望进入的态。
 * verify/restricted/signedIn 原样返回；其它情况点登录后返回 'login'。
 * @param {string} site 中文站点名
 * @param {any} page
 */
export async function prepareLogin(site, page) {
  const state = await inspect(site, page)
  if (state === 'verify' || state === 'restricted' || state === 'signedIn') return state
  if (state !== 'login') {
    await page.evaluate(() => {
      const el = Array.from(
        document.querySelectorAll('button, a, [role="button"], .login-btn, span'),
      ).find((n) => n.getClientRects().length && /^(立即)?登录$/.test(n.innerText ? n.innerText.trim() : ''))
      if (el && typeof el.click === 'function') el.click()
    })
  }
  return 'login'
}
