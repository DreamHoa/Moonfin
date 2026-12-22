import assert from 'node:assert/strict'
import { createInBandPgsSource } from './mkvPgsSource.js'

const open = () => createInBandPgsSource({ streamUrl: 'http://s/v.mkv', subtitleOrdinal: 0, getTime: () => 0 })
const original = globalThis.fetch
const timer = globalThis.setTimeout
try {
  let calls = 0
  let discarded = false
  globalThis.fetch = async (_, options) => {
    calls++
    assert.equal(options.cache, 'no-store')
    assert.equal(options.headers.Range, 'bytes=0-65535')
    return { status: 200, body: { cancel: async () => { discarded = true } } }
  }
  const whole = open()
  await assert.rejects(whole.ready, /not honored: 200/)
  assert.equal(calls, 1)
  assert.ok(discarded)
  whole.dispose()

  const signals = []
  globalThis.fetch = async (_, { signal }) => {
    signals.push(signal)
    return { status: 206, arrayBuffer: () => new Promise(() => {}) }
  }
  // Resolve neither the body nor the abort. The deadline must cover both.
  globalThis.setTimeout = (fn, ms) => timer(fn, ms === 8000 ? 5 : 0)
  const hung = open()
  await assert.rejects(hung.ready, /timed out/)
  assert.equal(signals.length, 3)
  assert.ok(signals.every((signal) => signal.aborted))
  hung.dispose()
  globalThis.setTimeout = timer
  const abandoned = open()
  await Promise.resolve()
  abandoned.dispose()
  await assert.rejects(abandoned.ready, /disposed/)
  assert.equal(signals.length, 4)
  assert.ok(signals.at(-1).aborted)
} finally {
  globalThis.setTimeout = timer
  globalThis.fetch = original
}
console.log('mkvPgsSource ok')
