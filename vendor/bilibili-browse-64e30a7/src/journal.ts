import { readFileSync, writeFileSync, renameSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import type { Target } from 'aurabot'
import { link, watchLink, type Video } from './video.js'

export type Quota = 'browse' | 'share'
export interface Evidence {
  personaId?: string
  personaName?: string
  topic?: string
  site?: string
  url?: string
  visual?: string
  subtitle?: string
  frames?: { second: number; preview?: boolean }[]
}
export interface VideoSource extends Evidence {
  bvid: string
  title: string
  author?: string
  desc?: string
  comments?: string[]
  part?: number
  second?: number
  preview?: boolean
}
export interface Entry extends Video, Evidence {
  comments?: string[]
  public?: boolean
  part: number
  at: number
  thought: string
}
export interface Pending {
  selfId?: string
  id: string
  item: Entry
  target: Target
  expires: number
}
interface Delivery {
  video?: VideoSource & { url: string }
  target: Target
  selfId: string
  messageIds: string[]
  source: string
  at: number
}

const sameAccountRoom = (a: Target, b: Target) =>
  a.platform === b.platform && a.botId === b.botId && a.type === b.type && a.id === b.id

function deliveryIds(receipt: unknown, sent: (receipt: unknown) => boolean): string[] {
  if (Array.isArray(receipt)) return receipt.flatMap((item) => deliveryIds(item, sent))
  if (!sent(receipt)) return []
  if (typeof receipt === 'object' && receipt !== null) {
    const row = receipt as { id?: unknown; message_id?: unknown }
    return deliveryIds(row.id ?? row.message_id, sent)
  }
  return typeof receipt === 'string' || typeof receipt === 'number' ? [String(receipt)] : []
}

export type Destination = {
  id: string
  type: Target['type']
  binding: string
  mode: 'one' | 'all'
}
interface JournalData {
  destinations?: Record<string, Destination[]>
  loginNotices?: Record<string, number>
  interests?: string[]
  account?: { platform: string; selfId: string }
  migrated?: boolean
  legacySeen?: string[]
  deliveries: Delivery[]
  history: Entry[]
  pending: Pending[]
  day: string
  counts: Partial<Record<Quota, number>>
  lastRun: number
}
export class Journal {
  readonly data: JournalData
  constructor(private readonly file: string) {
    const empty: JournalData = {
      history: [],
      pending: [],
      deliveries: [],
      day: '',
      counts: {},
      lastRun: 0,
    }
    try {
      this.data = { ...empty, ...JSON.parse(readFileSync(file, 'utf8')) }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
      this.data = empty
    }
  }
  save() {
    const tmp = this.file + '.' + randomUUID() + '.tmp'
    writeFileSync(tmp, JSON.stringify(this.data))
    renameSync(tmp, this.file)
  }
  take(key: Quota, limit: number) {
    const day = new Date(Date.now() + 8 * 3600000).toISOString().slice(0, 10)
    if (this.data.day !== day) {
      this.data.day = day
      this.data.counts = {}
    }
    const count = this.data.counts[key] || 0
    if (!(count < limit)) return false
    this.data.counts[key] = count + 1
    this.save()
    return true
  }
  remember(item: Entry) {
    this.data.history = [
      item,
      ...this.data.history.filter((v) => v.bvid !== item.bvid || v.part !== item.part),
    ].slice(0, 200)
    this.save()
  }
  recordDelivery(
    target: Target,
    selfId: string,
    receipt: unknown,
    video: VideoSource,
    sent: (value: unknown) => boolean,
  ) {
    const messageIds = [...new Set(deliveryIds(receipt, sent))]
    if (!selfId || !sent(receipt)) return
    const comments = video.comments
      ?.filter(Boolean)
      .slice(0, 3)
      .map((line) => line.slice(0, 160))
    const visual = video.visual?.slice(0, 800)
    const subtitle = video.subtitle?.slice(0, 600)
    const frames = video.frames?.slice(0, 6).map(({ second, preview }) => ({ second, preview }))
    const source = [
      '视频标题：' + video.title.slice(0, 160),
      video.site ? '平台：' + video.site : 'BV 号：' + video.bvid,
      video.author && 'UP 主：' + video.author.slice(0, 100),
      '视频链接：' + link(video),
      video.second != null &&
        (video.preview ? '进度条预览帧：' : '截帧时间：') + video.second + ' 秒',
      '视频简介：' + (video.desc?.slice(0, 400) || '未提供'),
      frames?.length &&
        '画面取样：' +
          frames.map((f) => `${f.second} 秒（${f.preview ? '进度条预览' : '原片'}）`).join('、'),
      '画面解读：' + (visual || '未取得'),
      '字幕节选：' + (subtitle || '未取得'),
      ...(comments?.length
        ? comments.map((line, index) => '精选评论 ' + (index + 1) + '：' + line)
        : ['精选评论：未取得']),
      '辨认游戏或画面须有可核实的标题、字幕或画面证据，证据不足时说明无法确定。',
    ]
      .filter(Boolean)
      .join('\n')
    this.data.deliveries.unshift({
      target: { ...target },
      selfId,
      messageIds,
      source,
      video: {
        bvid: video.bvid,
        site: video.site,
        title: video.title,
        author: video.author,
        part: video.part,
        second: video.second,
        preview: video.preview,
        desc: video.desc?.slice(0, 800),
        comments,
        visual,
        subtitle,
        frames,
        url: link(video),
      },
      at: Date.now(),
    })
    this.data.deliveries = this.data.deliveries.slice(0, 500)
    this.save()
  }
  recent(target: Target, selfId: string) {
    return this.data.deliveries
      .filter((row) => row.selfId === selfId && sameAccountRoom(row.target, target))
      .slice(0, 5)
      .map((row) => ({ at: row.at, ...row.video, source: row.source }))
  }
  hasShared(target: Target, selfId: string, item: Entry) {
    return this.data.deliveries.some(
      (row) =>
        row.selfId === selfId &&
        sameAccountRoom(row.target, target) &&
        (row.video
          ? [link(item), watchLink(item)].includes(row.video.url)
          : [link(item), watchLink(item)].some(url => row.source.split('\n').includes('视频链接：' + url))),
    )
  }
  quoteSource(target: Target, selfId: string, messageId: string) {
    const row = this.data.deliveries.find(
      (row) =>
        row.selfId === selfId &&
        sameAccountRoom(row.target, target) &&
        row.messageIds.includes(messageId),
    )
    return row && { text: row.source, at: row.at }
  }
  pending() {
    const list = this.data.pending.filter((p) => p.expires > Date.now())
    if (list.length !== this.data.pending.length) {
      this.data.pending = list
      this.save()
    }
    return [...list]
  }
  remove(id: string) {
    this.data.pending = this.data.pending.filter((p) => p.id !== id)
    this.save()
  }
}
