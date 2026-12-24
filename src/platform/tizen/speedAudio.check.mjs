import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./speedAudio.js', import.meta.url), 'utf8')
const speedAudio = runInNewContext(source + '\n;speedAudio')

// Feed planar sample values at the decoder boundary and inspect the actual
// signed stereo integers handed to FDK. No encoded media is required.
function fixture(channels) {
  const planes = new Float32Array(1536 * channels)
  const pcm = new Int16Array(2 + 2048)
  const decoder = {
    HEAPU8: new Uint8Array(64), HEAPF32: planes, _malloc: () => 1,
    _audio_eac3_create: () => 1, _audio_eac3_syncinfo: () => 8,
    _audio_eac3_decode: () => 1536, _audio_eac3_sample_rate: () => 48000,
    _audio_eac3_channels: () => channels, _audio_eac3_output: () => 0,
  }
  const encoder = {
    HEAP16: pcm, _ae_create: () => 1, _ae_frame_length: () => 1024,
    _ae_delay: () => 2048, _ae_input: () => 4, _ae_output_len: () => 0,
    _ae_encode: (_, n) => { assert.equal(n, 1024); return 0 },
  }
  const audio = speedAudio(decoder, encoder)
  return (values, edit) => {
    assert.equal(values.length, channels)
    values.forEach((v, i) => planes.fill(v, i*1536, (i+1)*1536))
    if (edit) edit(planes)
    audio.write(Uint8Array.of(11,119,0,0,0,0,0,0), assert.fail)
    return Array.from(pcm.subarray(2), v => v / 32767)
  }
}
function checkFrame(values, l, r) {
  const out = fixture(values.length)(values)
  assert.ok(out.every((v,i) => Math.abs(v - (i%2 ? r : l)) < 0.00005),
    'expected ' + [l,r] + ', got ' + out.slice(0,2))
}
checkFrame([0.25], 0.25, 0.25)
checkFrame([-0.2,0.3], -0.2, 0.3)
checkFrame([0,0,0.5,0,0,0,0,0], 0.175, 0.175)
checkFrame([0,0,0,1,0,0], 0, 0)
checkFrame([0,0,0.5,0,0,0], 0.35, 0.35)
checkFrame([0.5,-0.5,0,0,0,0], 0.45, -0.45)
checkFrame([0,0,0,0,-0.5,0.5], -0.2, 0.2)

// One loud side must attenuate both equally, including across the splice.
const write = fixture(6)
const quiet = [0,0,0.25,0,0,0]
write(quiet)
const loud = write([1,0,1,0,1,0])
assert.ok(loud.every(v => Math.abs(v) <= 0.89))
assert.ok(loud[2046] > 0.889)
assert.ok(Math.abs(loud[2047]/loud[2046] - 0.35) < 0.0001)
const next = write(quiet)
assert.equal(next[0], loud[2046])
assert.ok(next[2046] > 0.175*0.445 && next[2046] < 0.175)
let level = next[2046]
for (let i = 0; i < 48; i++) {
  const frame = write(quiet)
  assert.ok(frame[2046] >= level && frame[2046] <= 0.175)
  level = frame[2046]
}
assert.ok(level > 0.1745)
assert.ok(write([-1,-1,-1,-1,-1,-1]).every(v => Math.abs(v) <= 0.89))

// A single peak at the very start of the saved tail reappears next frame.
const splice = fixture(6)
const silence = [0,0,0,0,0,0]
const before = splice(silence, planes => {
  for (const ch of [1,2,5]) planes[ch*1536+1024] = -1
})
assert.ok(before.every(v => v === 0))
const after = splice(silence)
assert.ok(after[1] < -0.889 && after[1] >= -0.89)
assert.ok(Math.abs(after[0]/after[1] - 0.35) < 0.0001)
assert.ok(after.slice(2).every(v => v === 0))
console.log('speed audio levels ok')
