/**
 * W8（browse / interests / schedule）离线夹具：全部本地、零网络、零真实数据目录。
 * 仅测试用；业务代码不 import 本文件。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PlatformError } from '../../../lib/core/errors.mjs'

export function tempStorePath() {
  const dir = mkdtempSync(join(tmpdir(), 'fish-w8-'))
  return { dir, file: join(dir, 'fish.json'), cleanup: () => rmSync(dir, { recursive: true, force: true }) }
}

/** 记录每次调用的假函数：fn.calls 为参数数组列表；impl 可覆盖返回值/抛错。 */
export function spy(impl) {
  const calls = []
  const fn = async (...args) => {
    calls.push(args)
    return impl ? impl(...args) : undefined
  }
  fn.calls = calls
  return fn
}

/** 合法 10 位 bvid：BV + 1W8XX + 5 位序号。 */
export function bvid(n) {
  return `BV1W8XX${String(n).padStart(5, '0')}`
}

export function biliCandidate(n, extra = {}) {
  return {
    bvid: bvid(n),
    title: `B站视频${n}`,
    author: `UP主${n}`,
    views: 20000 + n,
    published: Date.parse('2026-12-10T04:00:00Z'),
    public: true,
    ...extra,
  }
}

export function douyinCandidate(n, extra = {}) {
  return {
    videoId: `70000000000${String(n).padStart(2, '0')}`,
    title: `抖音视频${n}`,
    author: `作者${n}`,
    public: true,
    ...extra,
  }
}

export function platformError(kind, message = '平台受阻') {
  return new PlatformError(kind, message, { sent: true })
}

/** 假 B 站只读适配：按搜索词查表返回候选；记录调用。 */
export function fakeBiliRead({ byTerm = {}, hot = [], details = {}, publicFn = null } = {}) {
  // 记录候选标题/作者，默认详情按 bvid 回填（真实适配器详情会带完整字段）
  const registry = {}
  for (const rows of Object.values(byTerm)) {
    if (Array.isArray(rows)) for (const row of rows) if (row && row.bvid) registry[row.bvid] = row
  }
  for (const row of hot) if (row && row.bvid) registry[row.bvid] = row
  const search = spy(async (term) => (typeof byTerm[term] === 'function' ? byTerm[term](term) : byTerm[term] || []))
  const hotFn = spy(async () => hot)
  const videoDetail = spy(async (ref) => {
    const id = ref && (ref.bvid || ref.videoId)
    if (Object.hasOwn(details, id)) {
      const hit = details[id]
      if (typeof hit === 'function') return hit(ref)
      return hit
    }
    // 默认详情：标题/作者/简介沿用候选真实字段（适配器真实实现会回传完整详情）
    const hit = String(id || '').match(/BV[0-9A-Za-z]{10}/)
    const bv = hit ? hit[0] : String(id || '')
    const cand = registry[bv] || {}
    return {
      bvid: bv,
      title: cand.title || 'B站详情标题',
      author: cand.author || 'UP',
      desc: `关于${bv}的公开简介`,
      public: cand.public !== false,
    }
  })
  const resolveInput = spy(async (url) => ({ site: 'bili', bvid: (/BV[0-9A-Za-z]{10}/.exec(String(url)) || [])[0] || '', part: 1, url: String(url), kind: 'video' }))
  const isPublic = spy(async (info) => {
    if (typeof publicFn === 'function') return publicFn(info)
    const raw = info && info.raw && typeof info.raw === 'object' ? info.raw : info
    return Boolean(raw && raw.public === true)
  })
  return { search, hot: hotFn, videoDetail, resolveInput, isPublic }
}

export function fakeDouyinRead({ byTerm = {}, details = {}, searchError = null } = {}) {
  const search = spy(async (term) => {
    if (searchError) throw typeof searchError === 'function' ? searchError(term) : searchError
    return typeof byTerm[term] === 'function' ? byTerm[term](term) : byTerm[term] || []
  })
  const videoDetail = spy(async (ref) => {
    const id = ref && ref.videoId
    if (id && Object.hasOwn(details, id)) return details[id]
    return { videoId: id, url: ref && ref.url, title: `抖音视频`, author: '作者', desc: '抖音公开页简介', public: true }
  })
  return { search, videoDetail }
}
