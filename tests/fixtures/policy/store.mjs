/**
 * W3 离线测试的临时 store 入口：W2 的 openStore 已合并，这里直接复用真实实现，
 * 只负责把文件落点固定到临时目录（tests/helpers/fakes.mjs 的 tempDir），
 * 不读写任何真实用户数据目录。模块代码只依赖 store 接口，不 import 本文件。
 */
import { join } from 'node:path'
import { openStore } from '../../../lib/store/index.mjs'
import { tempDir } from '../../helpers/fakes.mjs'

/**
 * @param {{ clock: { now: () => number }, file?: string | null }} opts
 */
export function openTempStore(opts = {}) {
  return openStore({ clock: opts.clock, file: opts.file ?? null })
}

/** 新建一个落在临时目录里的 store 文件路径。 */
export function tempStoreFile(prefix = 'fish-w3-') {
  return join(tempDir(prefix), 'fish.json')
}
