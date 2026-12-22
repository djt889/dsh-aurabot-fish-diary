import { createHash } from 'node:crypto'
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Ctx } from 'aurabot'
import { mediaUrl, type Client } from './client.js'
import type { Evidence } from './journal.js'
import type { Watched } from './video.js'
interface Shot extends Evidence {
  md5: string
  bvid: string
  title: string
  author?: string
  part?: number
  desc?: string
  comments?: string[]
  at: number
  second: number
  preview?: boolean
  path: string
  public: boolean
}
export function frames(ctx: Ctx, client: Client, accountKey: string) {
  const directory = ctx.dataDir('frames-' + accountKey)
  mkdirSync(directory, { recursive: true })
  const list = (): Shot[] =>
    readdirSync(directory)
      .filter((n) => /^[a-f0-9]{32}\.jpg\.json$/.test(n))
      .flatMap((n) => {
        const path = join(directory, n.slice(0, -5))
        if (!existsSync(path)) return []
        try {
          return [
            { ...JSON.parse(readFileSync(path + '.json', 'utf8')), md5: n.slice(0, 32), path },
          ]
        } catch {
          return []
        }
      })
      .sort((a, b) => b.at - a.at)
  async function capture(v: Watched, share: boolean) {
    const ffmpeg = ctx.ffmpeg
    if (!ctx.config.vision || !ctx.config.shotLibrary || !ffmpeg?.path()) return []
    const temp = mkdtempSync(join(tmpdir(), 'aurabot-bili-'))
    const count = Math.min(6, Math.max(1, Number(ctx.config.visionFrames) || 1))
    const seconds = Array.from({ length: count }, (_, i) =>
      Math.max(0, Math.floor(((i + 0.5) * v.duration) / count)),
    )
    const selected: Shot[] = []
    const extract = async (input: string[], second: number, preview = false) => {
      const { stdout } = await ffmpeg.run(
        [
          '-nostdin',
          '-hide_banner',
          '-loglevel',
          'error',
          '-protocol_whitelist',
          'file,pipe',
          ...input,
          '-frames:v',
          '1',
          '-c:v',
          'mjpeg',
          '-f',
          'image2pipe',
          'pipe:1',
        ],
        { timeoutMs: 15000 },
      )
      if (!stdout.byteLength || stdout.byteLength > 2 * 1024 * 1024) return
      const md5 = createHash('md5').update(stdout).digest('hex')
      const path = join(directory, md5 + '.jpg')
      const shot = {
        md5,
        path,
        bvid: v.bvid,
        title: v.title,
        author: v.author,
        part: v.part,
        desc: v.desc,
        comments: v.comments,
        subtitle: v.subtitle?.slice(0, 600),
        at: v.at,
        second,
        preview,
        public: share,
      }
      writeFileSync(path, stdout)
      writeFileSync(path + '.json', JSON.stringify(shot))
      selected.push(shot)
    }

    async function captureVideo() {
      const result = await client.get<{
        dash?: { video?: { bandwidth: number; baseUrl?: string; base_url?: string }[] }
        durl?: { url: string }[]
      }>('/x/player/wbi/playurl', { bvid: v.bvid, cid: v.cid, qn: 32, fnval: 16 }, true)
      const stream = result.dash?.video?.sort((a, b) => a.bandwidth - b.bandwidth)[0]
      const url = mediaUrl(stream?.baseUrl || stream?.base_url || result.durl?.[0]?.url)
      if (!url) return
      const path = join(temp, 'video.mp4')
      writeFileSync(path, await ctx.media.download(url, 48 * 1024 * 1024))
      for (const second of seconds)
        await extract(
          ['-f', 'mov', '-ss', String(second), '-i', path, '-vf', 'scale=512:-2'],
          second,
        )
    }

    async function capturePreviews() {
      const data = await client.get<{
        img_x_len: number
        img_y_len: number
        img_x_size: number
        img_y_size: number
        index: number[]
        image: string[]
      }>('/x/player/videoshot', { bvid: v.bvid, cid: v.cid, index: 1 })
      const { img_x_len: columns, img_y_len: rows, img_x_size: width, img_y_size: height } = data
      if (
        ![columns, rows, width, height].every(
          (value) => Number.isSafeInteger(value) && value > 0,
        ) ||
        columns * rows * width * height > 36_000_000 ||
        !Array.isArray(data.image) ||
        !Array.isArray(data.index)
      )
        return

      const times = data.index.slice(1)
      if (
        !times.length ||
        times.some((t, i) => !Number.isFinite(t) || t < 0 || (i > 0 && t < times[i - 1]))
      )
        return
      const sheets = new Map<number, string>()
      const cells = new Set(
        seconds.map((second) => {
          const next = times.findIndex((t) => t > second)
          return next < 0 ? times.length - 1 : next - 1
        }),
      )
      for (const cell of cells) {
        if (cell < 0) continue
        const sheet = Math.floor(cell / (columns * rows))
        const url = mediaUrl(data.image[sheet])
        if (!url) continue
        let path = sheets.get(sheet)
        if (!path) {
          const bytes = await ctx.media.download(url, 8 * 1024 * 1024)
          if (bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[2] !== 0xff) continue
          path = join(temp, 'preview-' + sheet + '.jpg')
          writeFileSync(path, bytes)
          sheets.set(sheet, path)
        }
        const x = (cell % columns) * width,
          y = (Math.floor(cell / columns) % rows) * height
        await extract(
          [
            '-max_pixels',
            '36000000',
            '-f',
            'mjpeg',
            '-i',
            path,
            '-vf',
            'crop=' + [width, height, x, y].join(':'),
          ],
          times[cell],
          true,
        )
      }
    }
    try {
      try {
        await captureVideo()
      } catch (error) {
        ctx.logger.debug('原视频抽帧失败', String(error))
      }
      if (!selected.length && ctx.scope.isActive) await capturePreviews()
    } finally {
      rmSync(temp, { recursive: true, force: true })
    }
    for (const shot of list().slice(Math.max(0, Number(ctx.config.shotLibrary)))) {
      rmSync(shot.path, { force: true })
      rmSync(shot.path + '.json', { force: true })
    }
    return selected
  }
  async function describe(shots: Shot[]) {
    const available = shots.filter(
      (s) => existsSync(s.path) && statSync(s.path).size <= 2 * 1024 * 1024,
    )
    if (!available.length) return ''
    const descriptors = available.map(({ second, preview }) => ({ second, preview }))
    const summary = String(
      (await ctx.ask({
        system:
          '只描述截图中可见的场景、文字与动作。按给定时间点区分各帧。无法辨认游戏时说明不确定。',
        text:
          '按顺序描述画面。来源和时间：' +
          available
            .map((s) => (s.preview ? '进度条预览帧' : '视频截帧') + ' ' + s.second + ' 秒')
            .join('、'),
        images: available.map((s) => ({
          data: readFileSync(s.path).toString('base64'),
          mediaType: 'image/jpeg',
        })),
        maxTokens: 500,
      })) || '',
    ).slice(0, 800)
    for (const shot of available) {
      Object.assign(shot, { visual: summary, frames: descriptors })
      writeFileSync(shot.path + '.json', JSON.stringify(shot))
    }
    return summary
  }
  return { list, capture, describe }
}
