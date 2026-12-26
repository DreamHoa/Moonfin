import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'

const source = readFileSync(new URL('./speedAudio.js', import.meta.url), 'utf8')
const speedAudio = runInNewContext(source + '\n;speedAudio')

// Feed planar sample values at the decoder boundary and inspect the actual
// signed stereo integers handed to FDK. No encoded media is required.
function fixture(channels, rate) {
  const planes = new Float32Array(1536 * channels)
  const pcm = new Int16Array(2 + 2048)
  const decoder = {
    HEAPU8: new Uint8Array(64), HEAPF32: planes, _malloc: () => 1,
    _audio_eac3_create: () => 1, _audio_eac3_syncinfo: () => 8,
    _audio_eac3_decode: () => 1536, _audio_eac3_sample_rate: () => 48000,
    _audio_eac3_channels: () => channels, _audio_eac3_output: () => 0,
  }
  const frames = []
  let flushing = false, sent = 0
  const packet = [255,241,0,0,1,0,0,1]
  const encoder = {
    HEAP16: pcm, _ae_create: () => 1, _ae_frame_length: () => 1024,
    _ae_delay: () => 2048, _ae_input: () => 4,
    HEAPU8: Uint8Array.from([...packet,...packet]),
    _ae_output_len: () => flushing ? 16 : 8, _ae_output_ptr: () => 0, _ae_output_reset() {},
    _ae_encode: (_, n) => { assert.equal(n, 1024); frames.push(pcm.slice(2)); return 0 },
    _ae_flush: () => { flushing = true; return 0 },
  }
  const audio = speedAudio(decoder, encoder, rate)
  return {
    frames,
    write(fill) {
      fill(planes)
      audio.write(Uint8Array.of(11,119,0,0,0,0,0,0), () => sent++)
    },
    finish() {
      audio.finish(() => sent++)
      assert.equal(sent,frames.length)
    },
  }
}
function checkFrame(values, l, r) {
  const { write, frames } = fixture(values.length, 1.5)
  const fill = planes => values.forEach((v, i) => planes.fill(v, i*1536, (i+1)*1536))
  write(fill)
  write(fill)
  assert.ok(frames[0].every((v,i) => Math.abs(v / 32767 - (i%2 ? r : l)) < 0.00005))
}
checkFrame([0.25], 0.25, 0.25)
checkFrame([-0.2,0.3], -0.2, 0.3)
checkFrame([0,0,0.5,0,0,0,0,0], 0.175, 0.175)
checkFrame([0,0,0,1,0,0], 0, 0)
checkFrame([0,0,0.5,0,0,0], 0.175, 0.175)
checkFrame([0.5,-0.5,0,0,0,0], 0.225, -0.225)
checkFrame([0,0,0,0,-0.5,0.5], -0.1, 0.1)

// Strong passages must not change the level of following dialogue.
const surround = fixture(6, 1.5)
surround.write(x => x.fill(1))
for (let i = 0; i < 5; i++) surround.write(x => { x.fill(0); x.fill(0.5,3072,4608) })
assert.ok(surround.frames.at(-1).every(v => Math.abs(v/32767 - 0.175) < 0.00005))

// A pitched test tone must keep its frequency and stereo phase, even at
// non-integral ratios of Dolby to AAC frames.
for (const rate of [1.25, 1.5, 2]) {
  for (let n = 1; n <= 10; n++) {
    const { write, frames, finish } = fixture(2,rate)
    for (let i=0; i<n; i++) write(x => x.fill(0.25))
    finish()
    assert.equal(frames.length,Math.round(n*1.5/rate))
  }
  for (const hz of [100,440]) {
    const { write, frames } = fixture(2,rate)
    for (let n = 0; n < 125; n++) write(x => {
      for (let i = 0; i < 1536; i++) {
        x[i] = 0.5 * Math.sin(2*Math.PI*hz*(n*1536+i)/48000)
        x[i+1536] = -x[i]
      }
    })
    assert.ok(Math.abs(frames.length - 125*1.5/rate) < 2)
    let last = 0, crossings = 0
    for (const frame of frames) {
      for (let i = 0; i < frame.length; i += 2) {
        assert.equal(frame[i] + frame[i+1], 0)
        if (last <= 0 && frame[i] > 0) crossings++
        last = frame[i]
      }
    }
    const measured = crossings*48000/(frames.length*1024)
    assert.ok(Math.abs(measured - hz) < 1, rate + 'x: ' + measured + ' Hz')
  }
}
console.log('speed audio ok')
