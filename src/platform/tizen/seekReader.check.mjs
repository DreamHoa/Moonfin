import assert from 'node:assert/strict'
import { ID } from '../../utils/mkvPgsSource.js'
import { seekReader } from './seekReader.js'

const tag = id => [...Buffer.from(id.toString(16), 'hex')]
const element = (id, body) => [...tag(id), 128 + body.length, ...body]
const cue = (time, offset) => element(ID.CuePoint, [
  ...element(ID.CueTime, [time >> 8, time & 255]),
  ...element(ID.CueTrackPositions, [
    ...element(ID.CueTrack, [1]),
    ...element(ID.CueClusterPosition, [offset >> 8, offset & 255]),
  ]),
])
const segment = [
  ...element(ID.SeekHead, element(ID.Seek, [
    ...element(ID.SeekID, tag(ID.Cues)), ...element(ID.SeekPosition, [64]),
  ])),
  ...element(ID.Tracks, element(ID.TrackEntry, [
    ...element(ID.TrackNumber, [1]), ...element(ID.TrackType, [1]),
  ])),
]
const block = 4 * 1024 * 1024
const file = new Uint8Array(block + 350)
file.set(element(ID.Segment, [...segment, ...Array(64 - segment.length).fill(0),
  ...element(ID.Cues, [...cue(10000, 200), ...cue(12000, 300), ...cue(22000, 400)])]))
const calls = []
const original = globalThis.fetch
try {
  globalThis.fetch = async (_, { headers }) => {
    const [start, end] = headers.Range.slice(6).split('-').map(Number)
    calls.push(start)
    return new Response(file.slice(start, end + 1), {
      status: 206, headers: { 'Content-Range': 'bytes ' + start + '-' + end + '/' + file.length },
    })
  }
  const reader = seekReader('test', file.length)
  assert.equal(reader.near(11970), null, 'nothing read yet')
  const first = await reader.load(11970)
  assert.equal(reader.near(11970), 12000)
  assert.equal(reader.near(16500), null)
  assert.equal(first.aim, 11999)
  assert.equal(first.start, 305)
  assert.equal(first.bytes.length, block)
  assert.equal((await reader.load(12020)).aim, 11999, 'avoid overshooting a long GOP')
  assert.equal((await reader.load(22000)).bytes.length, block - 55, 'clamp to EOF')
  for (const ms of [0, 16500, 23000]) assert.equal(await reader.load(ms), null)
  assert.deepEqual(calls, [0, 69, 305, 305, 405], 'reuse the index and skip unsafe targets')
  globalThis.fetch = async () => new Response('', { status: 200 })
  assert.equal(await reader.load(11970), null)
  globalThis.fetch = (_, { signal }) => new Promise((_, reject) => signal.addEventListener('abort', reject))
  const pending = reader.load(11970)
  reader.cancel()
  assert.equal(await pending, null)
} finally {
  globalThis.fetch = original
}
