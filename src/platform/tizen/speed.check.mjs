import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { playbackRates, speedBitrateWarning, speedChoice } from '../../pages/Player/speedChoice.js'
import { parseHeader, readElementHeader } from '../../utils/mkvPgsSource.js'
import { speedPlan } from './speedPlan.js'
import { codecSource } from '../../../scripts/speedCodecs.mjs'

const source = { Size: 10e6, Container: 'mkv', MediaStreams: [
  { Type: 'Video', RealFrameRate: 23.976 }, { Type: 'Audio', Index: 1, Codec: 'truehd' },
  { Type: 'Audio', Index: 4, Codec: 'E-AC-3', SampleRate: 48000 },
] }
const info = { mediaSource: source, playMethod: 'DirectPlay' }
assert.deepEqual(playbackRates,[1,1.25,1.5,2])
const choice = speedChoice(info, 4, 1.5)
assert.deepEqual(choice, { ordinal: 1, count: 2, codec: 'eac3', rate: 1.5 })
assert.equal(speedChoice(info,1,1.25),null)
assert.equal(speedChoice({ ...info, playMethod: 'Transcode' },4,2),null)
assert.equal(speedChoice(info,4,1.75),null)
// Only a known low bitrate on the selected internal track rules out 1.25x.
const audio = source.MediaStreams[2]
for (const codec of ['AC3', 'E-AC-3']) {
  audio.Codec = codec
  for (const bits of [96000, 128000, '160000', 191999]) {
    audio.BitRate = bits
    assert.equal(speedChoice(info,4,1.25),null)
    for (const rate of [1.5,2]) assert.equal(speedChoice(info,4,rate).rate,rate)
  }
  for (const bits of [192000, 384000, 0, null, undefined, 'unknown']) {
    audio.BitRate = bits
    assert.equal(speedChoice(info,4,1.25).rate,1.25)
  }
}
delete audio.BitRate
const multi = { ...info, mediaSource: { ...source, Bitrate: 12e6, MediaStreams: [
  source.MediaStreams[0], { ...audio, Index: 1, BitRate: 128000 },
  { ...audio, Index: 2, BitRate: 96000, IsExternal: true }, { ...audio, BitRate: 192000 },
] } }
assert.equal(speedChoice(multi,1,1.25),null)
assert.match(speedBitrateWarning(multi,1,1.25), /192 kbps/)
assert.equal(speedBitrateWarning(multi,1,1.5),'')
assert.equal(speedBitrateWarning(multi,4,1.25),'')
assert.equal(speedChoice(multi,4,1.25).ordinal,1)
for (const rate of [1.25,1.5,2]) {
  source.MediaStreams[0].RealFrameRate = 60/rate
  assert.equal(speedChoice(info,4,rate).rate,rate)
  source.MediaStreams[0].RealFrameRate++
  assert.equal(speedChoice(info,4,rate),null)
}

Object.assign(source.MediaStreams[0],{ Codec: 'h264', Width: 3840, RealFrameRate: 23.976 })
assert.equal(speedChoice(info,4,1.25).rate,1.25)
assert.equal(speedChoice(info,4,2),null)
source.MediaStreams[0].Codec = 'hevc'
assert.equal(speedChoice(info,4,2).rate,2)

const elem = (id, bytes) => [...Buffer.from(id.toString(16), 'hex'),128+bytes.length,...bytes]
const entry = (n, codec) => elem(0xae, [
  ...elem(0xd7,[n]), ...elem(0x83,[2]), ...elem(0x86,Buffer.from(codec)), ...elem(0xec,Array(20).fill(0)),
])
const tracks = elem(0x1654ae6b,[...entry(2,'A_TRUEHD'),...entry(4,'A_EAC3')])
const header = [...elem(0x1549a966,elem(0x2ad7b1,[15,66,64])),...tracks]
const data = Uint8Array.from(elem(0x18538067,[...header,...elem(0x1f43b675,[])]))
assert.throws(() => speedPlan(data.slice(),{ ...choice, codec:'ac3' },[]))
const plan = speedPlan(data.slice(), choice, [])
const parsed = parseHeader(plan.header)
assert.equal(parsed.timestampScale,666667)
assert.deepEqual(parsed.tracks.map(t => [t.number,t.codec]),[[4,'A_AAC']])

const raw = name => readFileSync(new URL('./'+name+'.js',import.meta.url),'utf8')
const { speedStream, speedAudio } = runInNewContext(raw('speedStream')+'\n'+raw('speedAudio')+'\n;({speedStream,speedAudio})')
const modules = Function(codecSource('eac3') + codecSource('aac') + 'return Promise.all([make_eac3(),make_aac()])')()
for (const rate of [1.25,1.5,2]) speedAudio(...await modules, rate).close()
const video = elem(0xa3,[129,0,0,128,...Array(24).fill(3)])
const block = elem(0xa3,[132,0,0,132,1,...Array(48).fill(7)])
const cluster = Uint8Array.from(elem(0x1f43b675,[...video,...block,...video]))
for (const n of [1,7,23,31,128]) {
  const output = []
  const stream = speedStream(plan,plan.header.length,{
    write(bytes,send) { assert.equal(bytes.length,24); send(Uint8Array.of(9,8,7)) },
    finish() {},
  }, b=>output.push(b))
  for (let i=0;i<cluster.length;i+=n) stream.push(cluster.subarray(i,i+n),i+n>=cluster.length)
  const out = Buffer.concat(output)
  assert.equal(out.length,cluster.length)
  assert.deepEqual([...out.slice(-video.length)],video)
  let at = 5+video.length
  for (const ms of [0,32]) {
    const h = readElementHeader(out,at)
    assert.equal(h.id,0xa3)
    assert.deepEqual([...out.slice(at+h.headerLength,at+h.headerLength+h.size)],[132,0,ms,128,9,8,7])
    at += h.headerLength+h.size
  }
  assert.equal(readElementHeader(out,at).id,0xec)
}
// Delayed packets, laces and signed timecodes across cluster boundaries.
// Uneven output frame counts must not move any video bytes or accumulate drift.
for (const rate of [1.25,1.5,2]) {
  const plan = speedPlan(data.slice(),{ ...choice, rate },[])
  assert.equal(parseHeader(plan.header).timestampScale,Math.round(1e6/rate))
  const implicit = Uint8Array.from(elem(0x18538067,[
    ...elem(0x1549a966,elem(0x4461,Array(8).fill(0))),
    ...tracks,...elem(0x1f43b675,[]),
  ]))
  assert.equal(parseHeader(speedPlan(implicit,{ ...choice, rate },[]).header).timestampScale,Math.round(1e6/rate))
  let inputs = 0, sent = 0
  const output = []
  function flush(send, count) {
    while (sent < count) send(Uint8Array.of(++sent,8,7))
  }
  const stream = speedStream(plan,plan.header.length,{
    write(bytes,send) { flush(send,Math.round(++inputs*1.5/rate)-2) },
    finish(send) { flush(send,Math.round(inputs*1.5/rate)) },
  }, b => output.push(b))
  const single = elem(0xa3,[132,0,0,128,...Array(24).fill(7)])
  let read = 0, frames = 0
  const blocks = Array.from({ length: 100 }, (_,i) => i%7 ? single : block)
  for (const b of blocks) stream.push(Uint8Array.from(elem(0x1f43b675,[...b,...video])),false)
  stream.push(new Uint8Array(),true)
  const out = Buffer.concat(output)
  let pos = 0
  for (const b of blocks) {
    pos += 5
    const end = pos+b.length
    while (pos < end) {
      const h = readElementHeader(out,pos)
      assert.ok(h.id === 0xa3 || h.id === 0xec)
      if (h.id === 0xa3) {
        const body = pos+h.headerLength
        const tick = out.readInt16BE(body+1) + read*32
        assert.equal(tick,Math.round(frames*1024*rate/48))
        assert.equal(out[body+4],++frames)
      }
      pos += h.headerLength+h.size
    }
    read += b === single ? 1 : 2
    assert.equal(pos,end)
    assert.deepEqual([...out.slice(pos,pos+video.length)],video)
    pos += video.length
  }
  assert.equal(frames,Math.round(read*1.5/rate))
  assert.equal(out.length,pos)
}
// The third 30-byte slot can't fit both packets. The fourth carries the
// surplus with its original timestamp and consumes a one-byte remainder.
{
  const output = []
  const stream = speedStream({ ...plan,rate:1.25 },plan.header.length,{
    write() {},
    finish(send) {
      for (const n of [3,3,9,8,7,3]) send(new Uint8Array(n))
    },
  }, b=>output.push(b))
  for (let i=0;i<5;i++) stream.push(Uint8Array.from(elem(0xa3,[132,0,i*32,128,...Array(24).fill(7)])),false)
  stream.push(new Uint8Array(),true)
  const bytes = Buffer.concat(output)
  assert.equal(bytes.length,150)
  const times = []
  for (let i=0; i<bytes.length;) {
    const h = readElementHeader(bytes,i)
    if (h.id === 0xa3) times.push(bytes.readInt16BE(i+h.headerLength+1))
    i += h.headerLength+h.size
  }
  assert.deepEqual(times,[0,27,53,80,107,133])
}
console.log('speed ok')
