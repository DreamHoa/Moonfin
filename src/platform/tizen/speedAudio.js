// Loaded in the private relay worker. One 48 kHz Dolby sync frame (1536
// samples) becomes exactly one AAC-LC frame (1024 samples). Never accumulate
// fractional sample or timestamp error. Keep the search common to both ears.
function speedAudio(dec, enc) {
  const d = dec._audio_eac3_create()
  const e = enc._ae_create(48000, 2, 128000, 2, 0)
  const input = dec._malloc(16384)
  if (!d || !e || !input || enc._ae_frame_length(e) !== 1024 || enc._ae_delay(e) !== 2048) throw Error('codec')
  const left = new Float32Array(1536), right = new Float32Array(1536)
  const tailL = new Float32Array(288), tailR = new Float32Array(288)
  let first = true, priming = 2, waiting = 0

  // The 5.1 matrix reserves headroom for fully correlated channels. Restore
  // center dialogue to 0.70 per side, backing off both sides together on peaks.
  const maxMixGain = 2, peakLimit = 0.89
  let mixGain = maxMixGain
  function levelSurround(peak) {
    // Limit before the existing 6 ms crossfade, including its saved tail.
    // Allow about 1 dB of PCM headroom and release over ~160 ms at 48 kHz.
    const target = peak * maxMixGain > peakLimit ? peakLimit / peak : maxMixGain
    mixGain = target < mixGain ? target : mixGain + (target - mixGain) / 8
    for (let j = 0; j < 1536; j++) {
      left[j] *= mixGain
      right[j] *= mixGain
    }
  }

  // Waveform similarity overlap-add, a fixed 32 ms analysis hop and a
  // 21.33 ms synthesis hop. Search for the best splice in the next 4.7 ms.
  function overlap() {
    const k = enc._ae_input(e, 1024) >>> 1
    if (!k) throw Error('allocation')
    const out = enc.HEAP16
    let start = 0, best = -Infinity
    if (!first) {
      for (let s = 0; s <= 224; s++) {
        let cross = 0, energy = 1e-12
        for (let j = 0; j < 288; j += 6) {
          const l = left[s+j], r = right[s+j]
          cross += l * tailL[j] + r * tailR[j]
          energy += l*l + r*r
        }
        const score = cross / Math.sqrt(energy)
        if (score > best) { best = score; start = s }
      }
    }
    for (let j = 0; j < 1024; j++) {
      const w = first || j >= 288 ? 1 : j / 288
      const l = w === 1 ? left[start+j] : left[start+j]*w + tailL[j]*(1-w)
      const r = w === 1 ? right[start+j] : right[start+j]*w + tailR[j]*(1-w)
      out[k+2*j] = Math.min(32767,Math.max(-32767,l*32767))
      out[k+2*j+1] = Math.min(32767,Math.max(-32767,r*32767))
    }
    tailL.set(left.subarray(start+1024, start+1312))
    tailR.set(right.subarray(start+1024, start+1312))
    first = false
  }
  function drain(send) {
    const n = enc._ae_output_len(e)
    if (!n) return
    const p = enc._ae_output_ptr(e), b = enc.HEAPU8
    for (let i = p; i < p+n;) {
      const len = (b[i+3] & 3) * 2048 + b[i+4] * 8 + (b[i+5] >> 5)
      if (b[i] !== 255 || (b[i+1] & 241) !== 241 || len < 8 || i+len > p+n) throw Error('ADTS')
      if (priming) priming--
      else if (waiting > 0) { send(b.slice(i+7, i+len)); waiting-- }
      i += len
    }
    enc._ae_output_reset(e)
  }
  return {
    write(packet, send) {
      if (packet.length > 16384 || packet[0] !== 11 || packet[1] !== 119) throw Error('sync')
      dec.HEAPU8.set(packet, input)
      const len = dec._audio_eac3_syncinfo(input, packet.length)
      if (len < 8 || len > packet.length || dec._audio_eac3_decode(d, input, len) !== 1536 ||
          dec._audio_eac3_sample_rate(d) !== 48000) throw Error('Dolby frame')
      const count = dec._audio_eac3_channels(d), p = dec._audio_eac3_output(d) >>> 2
      const x = dec.HEAPF32
      if (![1,2,6,8].includes(count)) throw Error('layout')
      let peak = 0
      for (let j = 0; j < 1536; j++) {
        const i = p+j
        if (count < 3) {
          left[j] = x[i]
          right[j] = x[count === 1 ? i : i+1536]
        } else {
          const c = x[i+3072]*0.35
          left[j] = c + x[i]*0.45 + x[i+6144]*0.2 + (count === 8 ? x[i+9216]*0.15 : 0)
          right[j] = c + x[i+1536]*0.45 + x[i+7680]*0.2 + (count === 8 ? x[i+10752]*0.15 : 0)
          if (count === 6) peak = Math.max(peak, Math.abs(left[j]), Math.abs(right[j]))
        }
      }
      if (count === 6) levelSurround(peak)
      waiting++
      overlap()
      if (enc._ae_encode(e, 1024) < 0) throw Error('AAC')
      drain(send)
    },
    finish(send) {
      if (!first && enc._ae_flush(e) < 0) throw Error('flush')
      drain(send)
    },
    close() { dec._free(input); dec._audio_eac3_destroy(d); enc._ae_destroy(e) },
  }
}
