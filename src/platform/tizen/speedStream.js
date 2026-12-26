// Classic worker, shared by the live relay and the local byte-stream tests.
// Parse just enough EBML to locate audio blocks. Video payloads pass through,
// including when an upstream range starts or ends in the middle of a frame.
function speedStream(plan, offset, codec, emit) {
  const output = [], pending = []
  const hop = 1024 * plan.rate
  let samples = 0
  let carry = new Uint8Array(0), skip = 0, queued = 0
  let header = offset === 0 ? plan.header.length : 0
  function vint(b, at, id) {
    const first = b[at]
    if (!first) throw Error('invalid vint')
    let n = 1, bit = 128
    while (!(first & bit)) { n++; bit >>= 1 }
    if (n > 8 || at+n > b.length) throw Error('vint width')
    let value = id ? first : first-bit
    for (let i = 1; i < n; i++) value = value*256 + b[at+i]
    if (!Number.isSafeInteger(value) || (!id && value === 2 ** (7*n)-1)) throw Error('unknown length')
    return { value, next: at+n }
  }
  function element(b, at) {
    const id = vint(b,at,true), len = vint(b,id.next,false)
    return { id:id.value, body:len.next, end:len.next+len.value }
  }
  function pad(b, i) {
    const n = b.length-i
    if (!n) return
    if (n < 2 || n > 0xfffffff) throw Error('slot')
    b[i] = 0xec
    if (n <= 128) b[i+1] = 128+n-2
    else b.set([16,(n-5)>>16,(n-5)>>8,n-5],i+1)
  }
  function queue(bytes, wait) {
    queued += bytes.length
    if (queued > 16*1024*1024) throw Error('audio gap')
    const slot = { bytes, wait }
    output.push(slot)
    if (wait) pending.push(slot)
    return slot
  }
  function release() {
    while (output.length && !output[0].wait) {
      const b = output.shift().bytes
      queued -= b.length
      emit(b)
    }
  }
  function seal(slot) {
    slot.wait = 0
    pad(slot.bytes,slot.used)
    pending.shift()
    release()
  }
  function packet(aac) {
    let slot = pending[0]
    if (!slot) throw Error('extra frame')
    // At 1.25x, two variable-size AAC packets can exceed a single Dolby
    // block. Borrow the next block without changing the presentation time.
    // Keep interleaving bounded and fail closed when there is no room.
    if (slot.used + 7 + aac.length > slot.bytes.length && plan.rate === 1.25 && slot.used && pending[1]) {
      const next = pending[1]
      next.wait += slot.wait
      next.delta -= slot.wait * hop
      if (next.delta < -3 * hop) throw Error('audio backlog')
      seal(slot)
      slot = next
    }
    // One tick was 48 samples before TimestampScale changed. Round absolute
    // offsets, not AAC frame intervals, and retain signed cluster timecodes.
    const t = slot.time + Math.round(slot.delta / 48), p = slot.used, len = aac.length+4
    if (t < -32768 || t > 32767 || p+3+len > slot.bytes.length || len > 16382) throw Error('audio overflow')
    // Void needs at least two bytes. Absorb a lone byte in the size field.
    const wide = p+4+len === slot.bytes.length
    const size = wide ? [32,len>>8,len] : [64+(len>>8),len]
    slot.bytes.set([0xa3,...size,128+plan.selected,t>>8,t,128],p)
    slot.bytes.set(aac,p+5+size.length)
    slot.used += 1+size.length+len
    slot.delta += hop
    if (--slot.wait === 0) seal(slot)
  }
  function audio(b, block, n) {
    const track = vint(b,block.body,false)
    const p = track.next, flags = b[p+2]
    if (!plan.audio.includes(track.value)) return false
    const dest = new Uint8Array(n)
    if (track.value !== plan.selected) {
      pad(dest,0)
      queue(dest,0)
      return true
    }
    const lace = flags & 6
    let at = p+3
    const count = lace ? 1+b[at++] : 1
    const sizes = []
    if (!count || count > 64 || block.end > n) throw Error('lace count')
    for (let i=0; i<count-1; i++) {
      let len = 0
      if (lace === 4) len = (block.end-at)/count
      if (lace === 2) {
        while (b[at] === 255) { len += 255; at++ }
        len += b[at++]
      }
      if (lace === 6) {
        const v = vint(b,at,false)
        len = v.value + (i ? sizes[i-1] - (2 ** (7*(v.next-at)-1) - 1) : 0)
        at = v.next
      }
      sizes.push(len)
    }
    // Five Dolby frames give six AAC frames at 1.25x, four give three
    // at 2x. Account across laces and clusters, independent of codec delay.
    const first = Math.round(samples / hop)
    const delta = first * hop - samples
    samples += count * 1536
    const frames = Math.round(samples / hop) - first
    const slot = queue(dest,frames)
    if (!frames) pad(dest,0)
    slot.time = ((b[p]<<8 | b[p+1]) << 16) >> 16
    slot.delta = delta
    slot.used = 0
    for (let i=0; i<count; i++) {
      const end = i === count-1 ? block.end : at+sizes[i]
      if (!Number.isInteger(end) || end-at < 8 || end > block.end) throw Error('lace size')
      codec.write(b.subarray(at,end),packet)
      at = end
    }
    return true
  }
  function push(data, final) {
    let b = data
    if (carry.length) {
      b = new Uint8Array(carry.length+data.length)
      b.set(carry); b.set(data,carry.length)
      carry = new Uint8Array(0)
    }
    let i=0
    while (i < b.length) {
      if (header) {
        const n = Math.min(header,b.length-i)
        queue(plan.header.subarray(plan.header.length-header, plan.header.length-header+n),0)
        i += n; header -= n
      } else if (skip) {
        const n = Math.min(skip,b.length-i)
        queue(b.subarray(i,i+n),0)
        i += n; skip -= n
      } else {
        const rest = b.subarray(i)
        if (rest.length < 24 && !final) break
        if (final && rest.length < 2) { queue(rest,0); i=b.length; break }
        const el = element(rest,0)
        if (el.id === 0x1f43b675) skip = el.body
        else if (el.id === 0xbf) {
          if (el.end !== 6) throw Error('CRC')
          queue(new Uint8Array([236,132,0,0,0,0]),0)
          i += 6
        } else if (el.id === 0xa3 || el.id === 0xa0) {
          let block = el
          if (el.id === 0xa0) {
            if (el.end > 16*1024*1024) throw Error('block group')
            if (rest.length < el.end) break
            for (let j=el.body; j<el.end;) {
              block = element(rest,j)
              if (block.end > el.end) throw Error('group length')
              if (block.id === 0xa1) break
              j = block.end
            }
            if (block.id !== 0xa1) throw Error('missing block')
          }
          if (plan.audio.includes(vint(rest,block.body,false).value)) {
            if (el.end > 1024*1024) throw Error('audio length')
            if (rest.length < el.end) break
            audio(rest,block,el.end)
            i += el.end
          } else skip = el.end
        } else skip = el.end
      }
      release()
    }
    if (i < b.length) carry = b.slice(i)
    if (final) {
      codec.finish(packet)
      release()
      if (pending.length || carry.length || skip || header) throw Error('incomplete stream')
    }
  }
  return { push, close: () => codec.close() }
}
