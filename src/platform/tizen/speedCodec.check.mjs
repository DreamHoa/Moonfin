// The sped-up sound on six real seconds, without a TV: same codec, channels, bitrate and
// header words as the source, on the selected playback times, with every picture byte kept.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { parseHeader, readElementHeader, readUint } from '../../utils/mkvPgsSource.js'
import { speedPlan } from './speedPlan.js'
import { seekReader } from './seekReader.js'
import { coreSource } from '../../../scripts/speedCodecs.mjs'

const text = name => readFileSync(new URL('./'+name+'.js', import.meta.url), 'utf8')
const { speedStream, speedCodec } = Function(text('speedStream')+text('speedCodec')+'\nreturn { speedStream, speedCodec }')()
const core = await Function('process', coreSource()+'return make_speedcore()')(undefined)
// Reject the silent 80 kbps case, 5.0 with an absent LFE, and short
// E-AC-3 frames before any data is written into the accelerated stream.
for (const rate of [1.25, 1.5, 2]) {
  const stereo = new Uint8Array(320)
  stereo.set([11,119,0,0,10,64,64])
  const five = new Uint8Array(1792)
  five.set([11,119,0,0,30,64,224])
  const short = Uint8Array.of(11,119,0,0,47,128,0,0)
  assert.throws(() => speedCodec(core,false,null,rate).open(stereo,false,0), /capacity/)
  assert.throws(() => speedCodec(core,false,null,rate).open(five,false,0), /layout/)
  assert.throws(() => speedCodec(core,true,null,rate).open(short,false,0), /frame/)
}
const join = list => new Uint8Array(Buffer.concat(list))

// Blocks as [track, ms, payload], in the scale the header names. FFmpeg writes no lacing.
function blocks(b, scale) {
  const list = []
  let at = parseHeader(b).segmentDataOffset, cluster = 0
  while (at < b.length) {
    const el = readElementHeader(b, at), body = at+el.headerLength, end = body+el.size
    if (el.id === 0x1f43b675) { at = body; continue }
    if (el.id === 0xe7) cluster = readUint(b, body, el.size)
    if (el.id === 0xa3 || el.id === 0xa0) {
      let p = body, q = end
      if (el.id === 0xa0) for (let i = body; i < end;) {
        const c = readElementHeader(b, i), from = i+c.headerLength
        if (c.id === 0xa1) { p = from; q = from+c.size }
        i = from+c.size
      }
      list.push([b[p]&127, (cluster+(((b[p+1]<<8 | b[p+2])<<16)>>16))*scale/1e6, b.subarray(p+4, q)])
    }
    at = end
  }
  assert.equal(at, b.length)
  return list
}
// A frame's length and the words that say how a TV should play it.
function words(b) {
  const bits = (at, n) => { let v = 0; for (let i = at; i < at+n; i++) v = v*2+(b[i>>3]>>(7-(i&7))&1); return v }
  assert.deepEqual([b[0],b[1]],[11,119])
  if (b[5] >> 3 > 10) {
    const compr = bits(50,1) ? bits(51,8) : null, at = compr == null ? 51 : 59
    return { size: 2*(bits(21,11)+1), channels: bits(36,4), dialnorm: bits(45,5), compr, mix: bits(at,1) ? bits(at+1,14) : null }
  }
  return { size: b.length, code: b[4], channels: bits(48,3)*2+bits(55,1), mix: bits(51,4), dialnorm: bits(56,5), compr: bits(61,1) ? bits(62,8) : null }
}

const source = new Uint8Array(readFileSync(new URL('../../../vendor/speedcore/test/dolby.mkv', import.meta.url)))
// Downmix levels no encoder picks by itself: centre -3 dB, surrounds off.
for (const b of blocks(source, 1e6)) if (b[0] === 2) b[2][6] = b[2][6] & 0xe1 | 2<<1
globalThis.fetch = async (_, { headers }) => {
  const [a, b] = headers.Range.slice(6).split('-').map(Number)
  return { status: 206, headers: { get: () => `bytes ${a}-${b}/${source.length}` }, arrayBuffer: async () => source.slice(a, b+1).buffer }
}
const index = await seekReader('x', source.length).speedHeader()
const picture = blocks(source, 1e6).filter(b => b[0] === 1)

const run = (plan, input, from = 0, step = 9973) => {
  const out = [], reports = []
  const s = speedStream(plan, from, speedCodec(core, plan.eac3, r => reports.push(r), plan.rate), b => out.push(b.slice()))
  for (let i = from; i < input.length; i += step) s.push(input.slice(i, i+step), i+step >= input.length)
  s.close()
  return { out: join(out), report: reports.pop() }
}
const sound = (out, track, scale = 666667) => blocks(out, scale).filter(b => b[0] === track).sort((a, b) => a[1]-b[1])

for (const [ordinal, codec, name] of [[0,'ac3','A_AC3'],[1,'eac3','A_EAC3']]) {
  for (const rate of [1.25, 1.5, 2]) {
    const scale = Math.round(1e6 / rate)
    const plan = speedPlan(index.head.slice(), { ordinal, count: 2, codec, rate }, index.cues)
    const { out, report } = run(plan, source), track = ordinal+2
    assert.equal(out.length, source.length)
    assert.equal(report.lost, 0)
    const parsed = parseHeader(out), before = parseHeader(source).tracks
    assert.equal(parsed.timestampScale, scale)
    assert.deepEqual(parsed.tracks.filter(t => t.type === 2).map(t => t.codec), [name])
    assert.equal(parsed.tracks.find(t => t.type === 2).language, before.find(t => t.number === track).language)

    const list = blocks(out, scale), seen = list.filter(b => b[0] === 1)
    assert.deepEqual([...new Set(list.map(b => b[0]))].sort(), [1,track])
    assert.equal(seen.length, picture.length)
    seen.forEach((b, i) => {
      assert.deepEqual(b[2], picture[i][2])
      assert.ok(Math.abs(b[1]-picture[i][1]/rate) < 0.01)
    })
    const made = sound(out, track, scale), old = blocks(source, 1e6).filter(b => b[0] === track)
    // 32 ms each, on one grid from the start of the film.
    assert.ok(Math.abs(made.length*32*rate-old.length*32) < 100, name+' '+made.length)
    made.forEach((b, i) => assert.ok(Math.abs(b[1]-made[0][1]-i*32) < 0.01))
    const { compr: _, ...expected } = words(old[0][2])
    for (const b of made) {
      const { compr: __, ...got } = words(b[2])
      assert.deepEqual(got, expected)
    }
    // The compression word follows the film: each one comes from the source frame near its time.
    made.slice(1,-1).forEach((b, i) => {
      const at = Math.round(b[1]*rate/32), near = old.slice(Math.max(0,at-2),at+3).map(o => words(o[2]).compr)
      assert.ok(near.includes(words(b[2]).compr), name+' compr '+i)
    })
    // AVPlay asks for ranges again. Reading from a cluster gives frames at the same bytes.
    const from = plan.offsets[2], part = run(plan, source, from).out, whole = out.subarray(from)
    assert.equal(part.length, whole.length)
    const heads = b => { const at = []; for (let i = 0; i+1 < b.length; i++) if (b[i] === 11 && b[i+1] === 119) at.push(i); return at }
    const a = new Set(heads(part)), all = heads(whole)
    assert.ok(all.filter(i => a.has(i)).length > all.length*0.95)
    assert.deepEqual(run(plan, source, 0, 331).out, out)
  }
}

// A fixed lace has just one block header, even with no padding. A pair can
// yield two output packets at 1.25x and 1.5x. They must not lose a bitrate
// step just to make room for a second header.
for (const rate of [1.25, 1.5, 2]) for (const ordinal of [0, 1]) {
  const codec = ordinal ? 'eac3' : 'ac3'
  const p = speedPlan(index.head.slice(), { ordinal, count: 2, codec, rate }, index.cues)
  const old = blocks(source, 1e6).filter(b => b[0] === p.selected).map(b => b[2])
  const size = old[0].length
  const parts = []
  let frames = 0
  for (const count of [2, 2, 3, 4, 5, 8, 12, 32, 64]) {
    const t = frames*32, len = 5+count*size
    const head = len < 16383 ? [64+(len>>8),len] : [32+(len>>16),len>>8,len]
    parts.push(Uint8Array.of(0xa3,...head,128+p.selected,t>>8,t,132,count-1), ...old.slice(frames,frames+count))
    frames += count
  }
  const offset = p.header.length, input = join([p.header,...parts])
  const { out, report } = run(p, input, offset, 331)
  assert.equal(report.lost, 0)
  assert.equal(report.bitrate, size*250)
  assert.equal(out.length, input.length-offset)
  let packets = 0
  for (let i=0; i<out.length;) {
    const h = readElementHeader(out,i), b = i+h.headerLength
    if (h.id === 0xa3) {
      assert.equal(out[b], 128+p.selected)
      assert.equal(out[b+1]*256+out[b+2], packets*32*rate)
      const laced = out[b+3] === 132, count = laced ? out[b+4]+1 : 1
      assert.equal(h.size, 4+Number(laced)+count*size)
      for (let k=0; k<count; k++) {
        const at = b+4+Number(laced)+k*size
        assert.equal(out[at]*256+out[at+1], 0x0b77)
      }
      packets += count
    } else assert.equal(h.id, 0xec)
    i = b+h.size
  }
  assert.equal(packets, Math.ceil(frames/rate))
}

const plan = speedPlan(index.head.slice(), { ordinal: 0, count: 2, codec: 'ac3', rate: 1.5 }, index.cues)
// One unreadable frame keeps its time but cannot disappear from diagnostics.
// A run of broken frames must stop the relay before it serves silent playback.
for (const rate of [1.25, 1.5, 2]) for (const ordinal of [0, 1]) {
  const codec = ordinal ? 'eac3' : 'ac3'
  const p = speedPlan(index.head.slice(), { ordinal, count: 2, codec, rate }, index.cues)
  const bad = source.slice(), frames = blocks(bad, 1e6).filter(b => b[0] === p.selected)
  frames[10][2].fill(0)
  const { out, report } = run(p, bad)
  assert.equal(report.lost, 1)
  assert.equal(sound(out, p.selected).length, sound(run(p, source).out, p.selected).length)
  const sent = []
  const c = speedCodec(core, p.eac3, x => sent.push(x), rate)
  try {
    const ok = frames[0][2], damaged = frames[10][2]
    c.open(ok, false, 0)
    c.write(ok)
    c.write(damaged)
    assert.equal(sent.at(-1).lost, 1)
    c.write(ok)
    c.write(damaged)
    c.write(damaged)
    assert.throws(() => c.write(damaged), /consecutive/)
    assert.equal(sent.at(-1).lost, 4)
  } finally { c.close() }
}
// A hole in the track: sound resumes on time, and nothing stale is played after it.
{
  const holed = source.slice(), audio = blocks(holed, 1e6).filter(b => b[0] === 2)
  const from = audio[40][1], to = audio[110][1]
  for (const b of audio.slice(40,110)) {
    // Track 9 is unknown, so the relay passes the block by.
    holed[b[2].byteOffset-4] = 0x89
  }
  const { out, report } = run(plan, holed), times = sound(out, 2).map(b => b[1]*1.5)
  assert.equal(report.lost, 0)
  assert.equal(times.filter(t => t > from+50 && t < to-50).length, 0)
  assert.ok(times.some(t => Math.abs(t-to) < 50))
  assert.equal(new Set(times.map(t => Math.round(t))).size, times.length)
}
console.log('speed codec ok')
