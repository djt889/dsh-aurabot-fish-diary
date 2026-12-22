/**
 * 核心工具：北京时间口径、稳定键、原子 JSON、错误对象、事件总线。
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { beijingDay, createClock, parseHHMM } from '../lib/core/clock.mjs'
import { stableKey, shortKey, newId } from '../lib/core/ids.mjs'
import { readJson, writeJsonAtomic } from '../lib/core/jsonfile.mjs'
import { FishError, PlatformError, notImplemented, ERROR_CODES, messageOf } from '../lib/core/errors.mjs'
import { createBus, EVENTS } from '../lib/core/bus.mjs'
import { tempDir } from './helpers/fakes.mjs'

test('北京时间：UTC 16:30 属于北京次日；HH:MM 解析', () => {
  assert.equal(beijingDay(Date.UTC(2026, 11, 18, 15, 59)), '2026-12-18')
  assert.equal(beijingDay(Date.UTC(2026, 11, 18, 16, 0)), '2026-12-19')
  assert.equal(createClock(() => Date.UTC(2026, 11, 19, 3, 15)).minuteOfDay(), 11 * 60 + 15)
  assert.equal(parseHHMM('11:15'), 675)
  assert.equal(parseHHMM('16:45'), 1005)
  assert.equal(parseHHMM('24:00'), null)
  assert.equal(parseHHMM('9:00'), null)
})

test('稳定键：同参同值、不同参不同值；短键 24 位', () => {
  assert.equal(stableKey('a', 1), stableKey('a', 1))
  assert.notEqual(stableKey('a', 1), stableKey('a', 2))
  assert.equal(shortKey('bili', 'BV1xx'), shortKey('bili', 'BV1xx'))
  assert.match(shortKey('bili', 'BV1xx'), /^[a-f0-9]{24}$/)
  assert.match(newId('req'), /^req_[a-f0-9]{32}$/)
})

test('JSON 原子写与读取：坏文件不覆盖，由调用方处理', () => {
  const dir = tempDir()
  const file = join(dir, 'sub', 'x.json')
  assert.deepEqual(readJson(file, { empty: true }), { empty: true })
  writeJsonAtomic(file, { a: 1 })
  assert.deepEqual(readJson(file), { a: 1 })
  writeFileSync(file, '{broken')
  assert.throws(() => readJson(file), SyntaxError)
  assert.equal(readFileSync(file, 'utf8'), '{broken')
})

test('错误对象：NOT_IMPLEMENTED 可判定；PlatformError.sent 三态', () => {
  const error = notImplemented('x.y')
  assert.equal(error.code, ERROR_CODES.NOT_IMPLEMENTED)
  assert.equal(error.message, '尚未实现：x.y')
  assert.ok(error instanceof FishError)
  assert.equal(new PlatformError('verify', '需要验证', { sent: true }).sent, true)
  assert.equal(new PlatformError('unsupported', '不支持').kind, 'unsupported')
  assert.equal(messageOf(error), '尚未实现：x.y')
})

test('事件总线：单处理器异常不影响其它处理器', () => {
  const errors = []
  const bus = createBus({ onError: (error, event) => errors.push([event, error.message]) })
  let hits = 0
  const off = bus.on('job.done', () => { hits++ })
  bus.on('job.done', () => { throw new Error('boom') })
  assert.equal(bus.emit('job.done', {}), 2)
  assert.equal(hits, 1)
  assert.deepEqual(errors, [['job.done', 'boom']])
  off()
  assert.equal(bus.emit('job.done', {}), 1)
  assert.ok(EVENTS.includes('job.approved') && EVENTS.includes('account.blocked'))
})
