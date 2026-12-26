import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { playbackRates, speedBitrateWarning, speedChoice } from '../../pages/Player/speedChoice.js'
import { parseHeader, readElementHeader } from '../../utils/mkvPgsSource.js'
import { speedPlan } from './speedPlan.js'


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
// Only use the selected internal track to check the 1.25x bitrate floor.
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

for (const rate of [1.25,1.5,2]) {
  for (const BitRate of [80000,1280000]) {
    audio.BitRate = BitRate
    assert.equal(speedChoice(info,4,rate),null)
    assert.ok(speedBitrateWarning(info,4,rate))
  }
  audio.BitRate = 384000
  audio.Channels = 5
  assert.equal(speedChoice(info,4,rate),null)
  audio.Channels = 6
  assert.equal(speedChoice(info,4,rate).rate,rate)
}
assert.equal(speedBitrateWarning(info,4,1),'')

const elem = (id, bytes) => [...Buffer.from(id.toString(16), 'hex'),128+bytes.length,...bytes]
const entry = (n, codec) => elem(0xae, [
  ...elem(0xd7,[n]), ...elem(0xe1,elem(0x9f,[8])), ...elem(0x83,[2]), ...elem(0x86,Buffer.from(codec)), ...elem(0xec,Array(20).fill(0)),
])
const header = [...elem(0x1549a966,elem(0x2ad7b1,[15,66,64])),
  ...elem(0x1654ae6b,[...entry(2,'A_TRUEHD'),...entry(4,'A_EAC3')])]
const data = Uint8Array.from(elem(0x18538067,[...header,...elem(0x1f43b675,[])]))
assert.throws(() => speedPlan(data.slice(),{ ...choice, codec:'ac3' },[]))
const plan = speedPlan(data.slice(), choice, [])
const parsed = parseHeader(plan.header)
assert.equal(parsed.timestampScale,666667)
assert.deepEqual(parsed.tracks.map(t => [t.number,t.codec]),[[4,'A_EAC3']])
assert.equal(plan.eac3,true)
// The decoder keeps 5.1 of a 7.1 track.
assert.ok(Buffer.from(plan.header).includes(Buffer.from([0x9f,0x81,6])))
assert.ok(!Buffer.from(plan.header).includes(Buffer.from([0x9f,0x81,8])))

const raw = name => readFileSync(new URL('./'+name+'.js',import.meta.url),'utf8')
const { speedStream } = runInNewContext(raw('speedStream')+'\n;({speedStream})')
const video = elem(0xa3,[129,0,0,128,...Array(24).fill(3)])
// Three 32 ms frames in one laced block, at 2 s, become two frames at 1.5x.
const block = elem(0xa3,[132,0,16,132,2,...Array(48).fill(7)])
const cluster = Uint8Array.from(elem(0x1f43b675,[...elem(0xe7,[7,192]),...video,...block,...video]))
for (const n of [1,7,23,31,128]) {
  const output = [], ready = []
  let taken = 0
  const stream = speedStream(plan,plan.header.length,{
    period: 48,
    open(packet,laced,start) { assert.deepEqual([packet.length,laced,start],[16,true,768]) },
    write(bytes) { assert.equal(bytes.length,16); if (++taken !== 2) ready.push(Uint8Array.of(9,8,taken)); return 32 },
    read: () => ready.shift(), silence: assert.fail, lost: assert.fail,
  }, b=>output.push(b))
  for (let i=0;i<cluster.length;i+=n) stream.push(cluster.subarray(i,i+n),i+n>=cluster.length)
  const out = Buffer.concat(output)
  assert.equal(out.length,cluster.length)
  assert.deepEqual([...out.slice(-video.length)],video)
  let at = 5+4+video.length
  // Cluster 1984 ms. The grid of 48 ms puts them at 2016 and 2064.
  for (const [ms,mark] of [[32,1],[80,3]]) {
    const h = readElementHeader(out,at)
    assert.equal(h.id,0xa3)
    assert.deepEqual([...out.slice(at+h.headerLength,at+h.headerLength+h.size)],[132,0,ms,128,9,8,mark])
    at += h.headerLength+h.size
  }
  assert.equal(readElementHeader(out,at).id,0xec)
}
console.log('speed ok')
