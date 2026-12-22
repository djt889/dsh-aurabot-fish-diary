import assert from 'node:assert/strict'
import { test } from 'node:test'
import { Client } from '../lib/public-client.js'
import { Library } from '../lib/public-video.js'

const bvid = 'BV1234567890'
const detail = {
  bvid,
  aid: 123,
  cid: 5,
  title: '三月',
  owner: { name: '山' },
  pages: [
    { page: 1, cid: 5, part: '上', duration: 100 },
    { page: 2, cid: 8, part: '下', duration: 25 },
  ],
}
test('短链解析与字幕 CDN 不携带账号凭据，读取指定分 P 且只访问只读接口', async () => {
  const requests = []
  const fetcher = async (input, init) => {
    const url = new URL(input)
    requests.push({ url, init })
    const json = (data) => Response.json({ code: 0, data })
    switch (url.pathname) {
      case '/v':
        return new Response(null, {
          status: 302,
          headers: { Location: 'https://www.bilibili.com/video/' + bvid + '?p=2' },
        })
      case '/x/web-interface/view':
        return json(detail)
      case '/x/web-interface/nav':
        return json({
          isLogin: true,
          wbi_img: {
            img_url: 'https://i.hdslb.com/' + 'a'.repeat(32) + '.png',
            sub_url: 'https://i.hdslb.com/' + 'b'.repeat(32) + '.png',
          },
        })
      case '/x/player/wbi/v2':
        assert.equal(url.searchParams.get('cid'), '8')
        return json({
          subtitle: { subtitles: [{ lan: 'zh', subtitle_url: 'https://i.hdslb.com/sub' }] },
        })
      case '/sub':
        return Response.json({ body: [{ content: '山色' }] })
      case '/x/v2/reply/wbi/main':
        return json({ replies: [] })
      default:
        throw Error(url.pathname)
    }
  }
  const videos = new Library(new Client(() => 'SESSDATA=test-value', fetcher))
  const viewed = await videos.watch('https://b23.tv/v')
  assert.equal(viewed.part, 2)
  assert.equal(viewed.subtitle, '山色')
  assert.equal(
    requests.some((r) => r.init.method === 'POST'),
    false,
  )
  for (const { url, init } of requests)
    if (url.hostname !== 'api.bilibili.com') assert.equal(init.headers?.cookie, undefined)
})
