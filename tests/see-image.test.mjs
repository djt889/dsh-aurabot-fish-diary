/** 私信表情/图片识图（lib/responder/see-image.mjs）离线测试：假 fetch + 假 ask，不联网。 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createSeeImage } from '../lib/responder/see-image.mjs'

const ctx = { root: { config: { model: { visionRoute: { chat: 'vision-x' } } } } }
const URL = 'https://p3.douyinpic.com/s.gif'
function fakeFetch({ type = 'image/gif', bytes = 10, ok = true } = {}) {
  const calls = []
  const fn = async (url, init) => {
    calls.push([url, init?.headers])
    return { ok, headers: { get: () => type }, arrayBuffer: async () => new Uint8Array(bytes).buffer }
  }
  return { fn, calls }
}

test('seeImage：开了截图看画面且配了识图模型才下载并识图；图片 base64 交给识图模型', async () => {
  const asked = []
  const f = fakeFetch()
  const see = createSeeImage({ config: { vision: true }, ctx, fetch: f.fn, ask: async (a) => { asked.push(a); return ' 一只猫\n在比心 ' } })
  assert.equal(await see({ type: 'sticker', url: URL }), '一只猫 在比心')
  assert.equal(asked[0].model, 'vision-x')
  assert.deepEqual(asked[0].images, [{ data: Buffer.alloc(10).toString('base64'), mediaType: 'image/gif' }])
  assert.ok(asked[0].text.includes('表情包'))
})

test('seeImage：开关关/没识图模型/非 https/不是图片/太大/下载失败 → 空串，不调模型', async () => {
  let asked = 0
  const ask = async () => { asked++; return 'x' }
  assert.equal(await createSeeImage({ config: {}, ctx, fetch: fakeFetch().fn, ask })({ url: URL }), '')
  assert.equal(await createSeeImage({ config: { vision: true }, ctx: {}, fetch: fakeFetch().fn, ask })({ url: URL }), '')
  const f = fakeFetch()
  assert.equal(await createSeeImage({ config: { vision: true }, ctx, fetch: f.fn, ask })({ url: 'http://x.test/a.png' }), '')
  assert.equal(f.calls.length, 0)
  assert.equal(await createSeeImage({ config: { vision: true }, ctx, fetch: fakeFetch({ type: 'text/html' }).fn, ask })({ url: URL }), '')
  assert.equal(await createSeeImage({ config: { vision: true }, ctx, fetch: fakeFetch({ bytes: 4 * 1024 * 1024 }).fn, ask })({ url: URL }), '')
  assert.equal(await createSeeImage({ config: { vision: true }, ctx, fetch: fakeFetch({ ok: false }).fn, ask })({ url: URL }), '')
  assert.equal(asked, 0)
})
