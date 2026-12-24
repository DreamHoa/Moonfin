// Self-check of who draws an SRT track inside an Emby MKV:
//   node src/pages/Player/fileSubtitles.check.mjs
import assert from 'node:assert/strict'
import { finishFileSrt, probeFileSrt } from './fileSubtitles.js'

const make = () => [
  { index: 2, isFileSrt: false, isEmbeddedNative: false },
  { index: 3, isFileSrt: true, isEmbeddedNative: false },
  { index: 4, isFileSrt: true, isEmbeddedNative: false },
]
const native = (streams) => streams.map((x) => x.isEmbeddedNative)
const lines = { TrackEvents: [{ StartPositionTicks: 0, EndPositionTicks: 1, Text: 'x' }] }
let asked = 0

// A server that sends the track keeps it, and what it sent is handed on so nobody asks twice.
let streams = make()
let r = await probeFileSrt(streams[1], async () => (asked++, lines))
assert.equal(r.native, false)
assert.equal(await r.cues, lines)
assert.equal(asked, 1)
assert.deepEqual(native(streams), [false, false, false])

// Failure is local to the chosen track. Another language can still be fetched as a second subtitle.
for (const answer of [async () => null, async () => ({ TrackEvents: [] }), async () => { throw new Error('offline') }, () => { throw new Error('offline') }]) {
  streams = make()
  assert.deepEqual(await probeFileSrt(streams[1], answer), { native: true, cues: null })
  assert.deepEqual(native(streams), [false, false, false])
  assert.equal((await probeFileSrt(streams[2], () => lines)).native, false)
}

// A server still extracting holds the start only so long, and its answer is used when it comes.
streams = make()
let send
r = await probeFileSrt(streams[1], () => new Promise((resolve) => (send = resolve)), 5)
assert.equal(r.native, false)
send(lines)
assert.equal(await r.cues, lines)

// Passing the native fallback deadline doesn't discard a still-running extraction.
let slowSignal
r = await probeFileSrt(streams[1], (_, signal) => {
  slowSignal = signal
  return new Promise(resolve => { send = resolve })
}, 1, 500, 10)
assert.equal(await r.cues, null)
assert.equal(slowSignal.aborted, false)
send(lines)
assert.equal(await r.delivery, lines)
for (const [changed, delivered] of [[false, lines], [true, lines], [false, null]]) {
  const calls = []
  let current = true
  const pending = Promise.withResolvers()
  const result = finishFileSrt(pending.promise, () => current, () => calls.push('native'), () => calls.push('silence'))
  current = !changed
  pending.resolve(delivered)
  assert.equal(await result, changed ? null : delivered)
  assert.deepEqual(calls, !changed && delivered ? ['native', 'silence'] : ['native'])
}

let requestSignal
r = await probeFileSrt(streams[1], (_, signal) => {
  requestSignal = signal
  return new Promise(() => {})
}, 2, 15)
assert.equal(r.native, false)
assert.equal(await r.cues, null)
assert.ok(requestSignal.aborted)

// Any other track isn't asked for.
r = await probeFileSrt(streams[0], () => assert.fail('asked'))
assert.deepEqual(r, { native: false, cues: null })
assert.deepEqual(await probeFileSrt(null, () => assert.fail('asked')), { native: false, cues: null })
console.log('fileSubtitles ok')
