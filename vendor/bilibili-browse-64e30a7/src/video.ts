import { link as biliLink } from './public-video.js'
export const watchLink = (v: Parameters<typeof biliLink>[0] & { url?: string }) =>
  v.url || biliLink(v)
export const link = (v: Parameters<typeof watchLink>[0] & { site?: string }) =>
  !v.site && /^BV[\da-zA-Z]{10}$/.test(v.bvid)
    ? 'https://www.bilibili.com/blackboard/webplayer/mbplayer.html?bvid=' +
      v.bvid +
      '&p=' +
      (Number.isSafeInteger(v.part) && Number(v.part) > 0 ? v.part : 1) +
      '&autoplay=true'
    : watchLink(v)
export * from './public-video.js'
