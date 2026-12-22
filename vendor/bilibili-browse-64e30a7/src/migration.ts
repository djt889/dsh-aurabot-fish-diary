import { createHash } from 'node:crypto'
import {
  constants,
  copyFileSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { join } from 'node:path'
import { Journal } from './journal.js'

export type Account = { platform: string; selfId: string }
export type Legacy = {
  files(): Iterable<{ name: string; bytes: Uint8Array }>
  settings(): Record<string, unknown>
}
export const accountKey = (a: Account) =>
  createHash('sha256')
    .update(JSON.stringify([a.platform, a.selfId]))
    .digest('hex')
function copyOnce(src: string, dst: string) {
  try {
    copyFileSync(src, dst, constants.COPYFILE_EXCL)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
  }
}

export function archiveLegacy(legacy: Legacy, dest: string) {
  mkdirSync(dest, { recursive: true })
  for (const { name, bytes } of legacy.files()) {
    if (name !== 'journal.json' && !/^[a-f0-9]{32}\.jpg(?:\.json)?$/.test(name)) continue
    const target = join(dest, name)
    if (existsSync(target)) continue
    writeFileSync(target + '.tmp', bytes)
    renameSync(target + '.tmp', target)
  }
}
export function adoptFrames(archive: string, directory: string, bvids: Set<string>) {
  if (!bvids.size) return
  for (const f of readdirSync(archive)) {
    if (!/^[a-f0-9]{32}\.jpg\.json$/.test(f)) continue
    const metadata = JSON.parse(readFileSync(join(archive, f), 'utf8'))
    if (!bvids.has(metadata.bvid) || !existsSync(join(archive, f.slice(0, -5)))) continue
    copyOnce(join(archive, f.slice(0, -5)), join(directory, f.slice(0, -5)))
    copyOnce(join(archive, f), join(directory, f))
  }
}
export function adoptLegacy(
  journal: Journal,
  old: Journal,
  account: Account,
  keywords: string[],
  archive: string,
  frameDir: string,
) {
  if (journal.data.migrated) return
  const deliveries = old.data.deliveries.filter(
    (d) => d.selfId === account.selfId && d.target.platform === account.platform,
  )
  const sources = new Set<string>()
  for (const delivery of deliveries) {
    const bvid = delivery.video?.bvid || /^BV 号：(BV[\da-zA-Z]{10})$/m.exec(delivery.source)?.[1]
    if (bvid) sources.add(bvid)
  }
  const history = old.data.history.filter((item) => sources.has(item.bvid))
  const watched = new Set(journal.data.history.map((item) => item.bvid + '/' + item.part))
  journal.data.history.push(...history.filter((item) => !watched.has(item.bvid + '/' + item.part)))
  journal.data.legacySeen = [...new Set(old.data.history.map((item) => item.bvid))]
  journal.data.deliveries.push(...deliveries)
  journal.data.pending.push(
    ...old
      .pending()
      .filter((p) => p.target.platform === account.platform && p.selfId === account.selfId),
  )
  if (!journal.data.interests) journal.data.interests = keywords
  if (!journal.data.lastRun) journal.data.lastRun = old.data.lastRun
  if (!journal.data.day) {
    journal.data.day = old.data.day
    journal.data.counts = { ...old.data.counts }
  }
  adoptFrames(archive, frameDir, sources)
  journal.data.migrated = true
  journal.save()
}
