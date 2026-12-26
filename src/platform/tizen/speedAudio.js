// Classic relay worker. A Dolby packet supplies 1536 samples per channel.
// Advance on the original timeline by an integer hop for each AAC frame.
function speedAudio(dec, enc, rate) {
  const hop = 1024 * rate
  const fade = 384, search = 576
  const needed = Math.max(hop, 1024 + fade + search)
  const d = dec._audio_eac3_create()
  const e = enc._ae_create(48000, 2, 128000, 2, 0)
  const input = dec._malloc(16384)
  if (!d || !e || !input || enc._ae_frame_length(e) !== 1024 || enc._ae_delay(e) !== 2048) throw Error('codec')
  const left = new Float32Array(needed + 1536), right = new Float32Array(needed + 1536)
  const tailL = new Float32Array(fade), tailR = new Float32Array(fade)
  let available = 0
  let first = true, priming = 2, waiting = 0

  // WSOLA: search 12 ms for a common splice across both ears. Refine the
  // best coarse match at sample precision. Never feed the offset into hop.
  function overlap(send) {
    const k = enc._ae_input(e, 1024) >>> 1
    if (!k) throw Error('allocation')
    const out = enc.HEAP16
    let start = 0, best = -Infinity
    if (!first) {
      const limit = Math.min(search, Math.max(0, available - 1024))
      for (const step of [4,1]) {
        const lo = step === 4 ? 0 : Math.max(0,start-3)
        const hi = step === 4 ? limit : Math.min(limit,start+3)
        for (let s = lo; s <= hi; s += step) {
          let cross = 0, energy = 1e-12
          for (let j = 0; j < fade; j += 4) {
            const l = left[s+j], r = right[s+j]
            cross += l * tailL[j] + r * tailR[j]
            energy += l*l + r*r
          }
          const score = cross / Math.sqrt(energy)
          if (score > best) { best = score; start = s }
        }
      }
    }
    for (let j = 0; j < 1024; j++) {
      const w = first || j >= fade ? 1 : j / fade
      const l = w === 1 ? left[start+j] : left[start+j]*w + tailL[j]*(1-w)
      const r = w === 1 ? right[start+j] : right[start+j]*w + tailR[j]*(1-w)
      out[k+2*j] = Math.min(32767,Math.max(-32767,l*32767))
      out[k+2*j+1] = Math.min(32767,Math.max(-32767,r*32767))
    }
    tailL.set(left.subarray(start+1024, start+1024+fade))
    tailR.set(right.subarray(start+1024, start+1024+fade))
    first = false
    left.copyWithin(0,hop,available)
    right.copyWithin(0,hop,available)
    available = Math.max(0, available-hop)
    waiting++
    if (enc._ae_encode(e, 1024) < 0) throw Error('AAC')
    drain(send)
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
      // Keep the downmix matrix fixed. No gain compensation or automatic leveling.
      for (let j = 0; j < 1536; j++) {
        const i = p+j, at = available+j
        if (count < 3) {
          left[at] = x[i]
          right[at] = x[count === 1 ? i : i+1536]
        } else {
          const c = x[i+3072]*0.35
          left[at] = c + x[i]*0.45 + x[i+6144]*0.2 + (count === 8 ? x[i+9216]*0.15 : 0)
          right[at] = c + x[i+1536]*0.45 + x[i+7680]*0.2 + (count === 8 ? x[i+10752]*0.15 : 0)
        }
      }
      available += 1536
      while (available >= needed) overlap(send)
    },
    finish(send) {
      // Round only once at EOF, to the nearest complete AAC frame.
      while (available >= hop/2) {
        left.fill(0,available)
        right.fill(0,available)
        overlap(send)
      }
      if (!first && enc._ae_flush(e) < 0) throw Error('flush')
      drain(send)
      if (waiting) throw Error('incomplete AAC')
    },
    close() { dec._free(input); dec._audio_eac3_destroy(d); enc._ae_destroy(e) },
  }
}
