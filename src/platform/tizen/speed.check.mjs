import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { speedChoice } from '../../pages/Player/speedChoice.js'
import { parseHeader, readElementHeader } from '../../utils/mkvPgsSource.js'
import { speedPlan } from './speedPlan.js'
import { codecSource } from '../../../scripts/speedCodecs.mjs'

const source = { Size: 10e6, Container: 'mkv', MediaStreams: [
  { Type: 'Video', RealFrameRate: 23.976 }, { Type: 'Audio', Index: 1, Codec: 'truehd' },
  { Type: 'Audio', Index: 4, Codec: 'E-AC-3', SampleRate: 48000 },
] }
const info = { mediaSource: source, playMethod: 'DirectPlay' }
const choice = speedChoice(info, 4)
assert.deepEqual(choice, { ordinal: 1, count: 2, codec: 'eac3' })
assert.equal(speedChoice(info,1),null)
assert.equal(speedChoice({ ...info, playMethod: 'Transcode' },4),null)
source.MediaStreams[0].RealFrameRate = 60
assert.equal(speedChoice(info,4),null)

const elem = (id, bytes) => [...Buffer.from(id.toString(16), 'hex'),128+bytes.length,...bytes]
const entry = (n, codec) => elem(0xae, [
  ...elem(0xd7,[n]), ...elem(0x83,[2]), ...elem(0x86,Buffer.from(codec)), ...elem(0xec,Array(20).fill(0)),
])
const header = [...elem(0x1549a966,elem(0x2ad7b1,[15,66,64])),
  ...elem(0x1654ae6b,[...entry(2,'A_TRUEHD'),...entry(4,'A_EAC3')])]
const data = Uint8Array.from(elem(0x18538067,[...header,...elem(0x1f43b675,[])]))
assert.throws(() => speedPlan(data.slice(),{ ...choice, codec:'ac3' },[]))
const plan = speedPlan(data.slice(), choice, [])
const parsed = parseHeader(plan.header)
assert.equal(parsed.timestampScale,666667)
assert.deepEqual(parsed.tracks.map(t => [t.number,t.codec]),[[4,'A_AAC']])

const raw = name => readFileSync(new URL('./'+name+'.js',import.meta.url),'utf8')
const { speedStream, speedAudio } = runInNewContext(raw('speedStream')+'\n'+raw('speedAudio')+'\n;({speedStream,speedAudio})')
const modules = Function(codecSource('eac3') + codecSource('aac') + 'return Promise.all([make_eac3(),make_aac()])')()
speedAudio(...await modules).close()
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
console.log('speed ok')
