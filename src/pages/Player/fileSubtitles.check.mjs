// Self-check of who draws an SRT track inside an Emby MKV:
//   node src/pages/Player/fileSubtitles.check.mjs
import assert from 'node:assert/strict'
import { probeFileSrt } from './fileSubtitles.js'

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
let r = await probeFileSrt(streams[1], streams, async () => (asked++, lines))
assert.equal(r.native, false)
assert.equal(await r.cues, lines)
assert.equal(asked, 1)
assert.deepEqual(native(streams), [false, false, false])

// One that answers 404, sends no lines or can't be reached leaves this file's SRT tracks to AVPlay.
for (const answer of [async () => null, async () => ({ TrackEvents: [] }), async () => { throw new Error('offline') }]) {
  streams = make()
  assert.deepEqual(await probeFileSrt(streams[1], streams, answer), { native: true, cues: null })
  assert.deepEqual(native(streams), [false, true, true])
}

// A server still extracting holds the start only so long, and its answer is used when it comes.
streams = make()
let send
r = await probeFileSrt(streams[1], streams, () => new Promise((resolve) => (send = resolve)), 5)
assert.equal(r.native, false)
send(lines)
assert.equal(await r.cues, lines)

// Any other track isn't asked for.
r = await probeFileSrt(streams[0], streams, () => assert.fail('asked'))
assert.deepEqual(r, { native: false, cues: null })
assert.deepEqual(await probeFileSrt(null, streams, () => assert.fail('asked')), { native: false, cues: null })
console.log('fileSubtitles ok')
