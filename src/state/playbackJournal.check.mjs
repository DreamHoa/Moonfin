import assert from 'node:assert/strict'
import { createJournal } from './playbackJournal.js'

const map = new Map([['unrelated', 'keep']])
let writes = 0
const storage = () => ({
  getItem: (k) => map.get(k) ?? null,
  setItem(k, v) { writes++; map.set(k, v) },
  removeItem: (k) => map.delete(k),
})
let now = 0
let pos = 0
let reads = 0
const tz = {
  avplayClockMs: () => { reads++; return pos },
  avplayGetBandwidth: () => '38000000',
  avplayGetCurrentTracks: () => [{ type: 'AUDIO', index: 2, extra_info: 'private' }],
}
const log = createJournal(storage, () => now)
log.lifecycle('launch')
let stream = log.start(true, 32800000, 0, {Width: 3840, ColorTransfer: 'smpte2084', Codec: 'private', Path: 'private'})
stream.event('play')
const step = (delta = 1000, interval = 1000, callback = true) => {
  now += interval
  pos += delta
  if (callback) stream.time(pos)
  stream.sample(tz, false)
}
const latest = () => log.read().sessions[0]
const flags = () => latest().windows.flatMap((w) => w.flags)
for (let i = 0; i < 11; i++) step(0)
for (let i = 0; i < 184; i++) step(i % 2 ? 990 : 1010)
assert.deepEqual(flags(), [])
assert.equal(latest().video.width, 3840)
assert.equal(latest().video.transfer, 'smpte2084')
assert.equal(latest().video.codec, null)
assert.ok(writes < 12)
assert.ok(latest().tail.some((r) => r.audio === 2 && r.bandwidth === 38000000))
for (let i = 0; i < 9; i++) step(i === 8 ? 312 : 313)
for (let i = 0; i < 18; i++) step()
assert.ok(flags().includes('slow'))
assert.ok(latest().windows[0].rows.length >= 25)
stream.event('seek', 60000)
const before = reads
now += 40000
stream.sample(tz, true)
assert.equal(reads, before)
step(60000)
for (let i = 0; i < 10; i++) step()
stream.event('pause')
now += 50000
stream.event('resume')
step(50000)
for (let i = 0; i < 30; i++) step()
assert.deepEqual(flags(), ['slow'])
for (const delta of [602, 352, 480, 896, 2368, 1302]) step(delta)
for (let i = 0; i < 6; i++) step()
assert.ok(flags().includes('catchup'))
step(0, 5000)
for (let i = 0; i < 7; i++) step(1000, 1000, false)
stream.event('buffer')
stream.progress(41)
for (let i = 0; i < 7; i++) step(0)
stream.event('error', 'private')
stream.stop()
for (const f of ['gap', 'freeze', 'callback', 'error']) assert.ok(flags().includes(f), f)
assert.equal(latest().tail.at(-1).buffer, 41)
assert.equal(latest().tail.length, 24)
assert.equal([...map.values()].join('').includes('private'), false)
assert.deepEqual(createJournal(storage).read(), log.read())
const old = stream
for (let i = 0; i < 10; i++) {
  stream = log.start(true, null, 0)
  for (let j = 0; j < 180; j++) step(j % 2 ? 2500 : 1000)
  stream.stop()
}
old.stop()
assert.equal(log.read().sessions.length, 8)
assert.equal(latest().windows.length, 4)
assert.equal(latest().seq, 11)
stream = log.start(true, null, 0)
now += 1000
stream.sample({ avplayClockMs() { throw Error() } }, false)
stream.stop()
assert.equal(latest().tail[0].native, null)
assert.equal(latest().tail[0].audio, null)
log.setEnabled(false)
assert.equal(createJournal(storage).start(true, 1, 0), null)
log.clear()
assert.equal(log.read().sessions.length, 0)
assert.equal(log.read().enabled, false)
assert.equal(map.get('unrelated'), 'keep')
log.setEnabled(true)
stream = log.start(false, 1, 0)
step()
stream.stop()
assert.equal(latest().samples, 0)
const unavailable = createJournal(() => { throw Error() })
assert.equal(unavailable.start(true, 1, 0), null)
assert.equal(unavailable.read().failed, true)
console.log('playbackJournal checks passed')
