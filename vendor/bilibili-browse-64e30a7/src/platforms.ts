export const sites = {
  抖音: ['https://www.douyin.com/', /^\/video\/\d+$/],
  小红书: [
    'https://www.xiaohongshu.com/explore',
    /^\/(?:explore|discovery\/item)\/[a-f0-9]{16,}$/i,
  ],
  小黑盒: ['https://www.xiaoheihe.cn/app/bbs/home', /^\/(?:app\/)?bbs\/link\/[\w-]+$/],
  红果短剧: ['https://hongguoduanju.com/rank/hot-drama', /^\/player\/[\w-]+$/],
} as const

export type Site = keyof typeof sites
export const subscriptions = ['B站', ...Object.keys(sites)] as const

export function activeSubscriptions(input: unknown) {
  return subscriptions.filter((s) => (Array.isArray(input) ? input.includes(s) : s === 'B站'))
}
