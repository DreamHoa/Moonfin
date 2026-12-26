// Classic worker, shared by the live relay and the local byte-stream tests.
// Parse just enough EBML to locate audio blocks. Video payloads pass through,
// including when an upstream range starts or ends in the middle of a frame.
// Times keep their source values. The header's TimestampScale sets the playback rate.
function speedStream(plan, offset, codec, emit) {
  const output = [], pending = [], spill = []
  let carry = new Uint8Array(0), skip = 0, queued = 0
  let header = offset === 0 ? plan.header.length : 0
  let cluster = 0
  // The output grid: packet n belongs at source time n * period, wherever reading began.
  let clock = null, claimed = 0, made = 0
  // The last hole in the source track. Nothing is written for the silence inside it.
  let hole = [0,0]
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
  function uint(b, at, end) {
    let n = 0
    for (; at < end; at++) n = n*256 + b[at]
    return n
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
      const slot = output.shift()
      queued -= slot.bytes.length
      // Only the selected audio gets re-encoded. Its slot has its own buffer.
      emit(slot.bytes, slot.end != null)
    }
  }
  // A group of equal, consecutive Dolby packets can share one SimpleBlock.
  // Never join across a gap, cluster boundary or a block that forbids lacing.
  function pack(slot, item) {
    const group = slot.group
    if (!group || !group.length || group.length >= 64) return false
    const first = group[0], n = group.length+1, size = first.data.length
    const len = 5+n*size
    let width = len < 16383 ? 2 : 3
    if (1+width+len > slot.bytes.length) return false
    if (item.data.length !== size || item.time !== first.time+group.length*codec.period) return false
    if (!slot.packed && !group.every((x,i) => x.data.length === size && x.time === first.time+i*codec.period)) return false
    if (slot.bytes.length === 2+width+len) width++
    group.push(item)
    slot.packed = width
    slot.used = 1+width+len
    return true
  }
  function writeGroup(slot) {
    const b = slot.bytes, group = slot.group, width = slot.packed
    let len = slot.used-1-width
    b[0] = 0xa3
    for (let i=width; i>0; i--) { b[i] = len; len >>= 8 }
    b[1] |= 128 >> (width-1)
    const t = group[0].time-slot.cluster
    b.set([128+plan.selected,t>>8,t,132,group.length-1],1+width)
    let at = 6+width
    for (const item of group) { b.set(item.data,at); at += item.data.length }
  }
  function put(slot, item) {
    const len = item.data.length+4, wide = len > 16382 ? 1 : 0
    const size = 3+wide+len
    if (slot.packed || slot.used+size > slot.bytes.length) return pack(slot,item)
    const t = item.time-slot.cluster
    if (t > 32767 || t < -32768) throw Error('audio time')
    slot.last = slot.used
    slot.bytes.set([0xa3, ...(wide ? [32+(len>>16),len>>8,len] : [64+(len>>8),len]), 128+plan.selected,t>>8,t,128],slot.used)
    slot.bytes.set(item.data,slot.used+7+wide)
    slot.used += size
    if (slot.group) slot.group.push(item)
    return true
  }
  function seal() {
    while (pending.length && pending[0].end <= made) {
      const slot = pending.shift(), b = slot.bytes
      if (slot.packed) writeGroup(slot)
      if (b.length-slot.used === 1) {
        // One spare byte cannot hold a Void. Spend it on a longer size field.
        const p = slot.last, len = slot.used-p-3
        if (p == null || b[p+1] < 64) throw Error('slot')
        b.copyWithin(p+4,p+3,slot.used)
        b.set([32,len>>8,len],p+1)
        slot.used++
      }
      pad(b,slot.used)
      slot.wait = false
    }
    release()
  }
  function drain(final) {
    let data
    while ((!final || made < claimed) && (data = codec.read(final))) {
      const item = { data, time: made*codec.period }
      const silent = item.time >= hole[0] && item.time+codec.period <= hole[1]
      // A packet that has outgrown its own place moves to the next one with room.
      if (!silent && !pending.some(slot => slot.end > made && put(slot,item))) {
        spill.push(item)
        // Do not keep serving a silent stream when no packet fits.
        if (spill.length > 16) { codec.lost(); throw Error('audio overflow') }
      }
      made++
      seal()
    }
  }
  function audio(b, block, n) {
    const track = vint(b,block.body,false)
    const p = track.next, flags = b[p+2]
    if (!plan.audio.includes(track.value)) return false
    const dest = new Uint8Array(n)
    if (track.value !== plan.selected) {
      pad(dest,0)
      queue(dest,false)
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
    const slot = queue(dest,true)
    if (count > 1) slot.group = []
    slot.cluster = cluster
    slot.time = cluster + (((b[p]<<8 | b[p+1]) << 16) >> 16)
    slot.used = 0
    let opened = clock != null
    if (opened) {
      // The codec counts samples. Follow the file when it jumps.
      const jump = slot.time-clock
      if (jump > 10000) throw Error('audio jump')
      if (jump > 25) { hole = [clock,slot.time]; codec.silence(jump); clock = slot.time }
      if (jump < -25) at = block.end
    }
    for (let i=0; i<count && at < block.end; i++) {
      const end = i === count-1 ? block.end : at+sizes[i]
      if (!Number.isInteger(end) || end-at < 2 || end > block.end) throw Error('lace size')
      const packet = b.subarray(at,end)
      if (!opened) {
        clock = slot.time
        claimed = made = Math.max(0,Math.ceil((clock-0.6)/codec.period))
        codec.open(packet,count > 1,Math.max(0,Math.round((claimed*codec.period-clock)*48)))
        opened = true
      }
      clock += codec.write(packet)
      while (claimed*codec.period < clock-0.6) claimed++
      at = end
    }
    slot.end = claimed
    for (let i=0; i<spill.length;) {
      if (put(slot,spill[i])) spill.splice(i,1)
      else i++
    }
    drain(false)
    seal()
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
        queue(plan.header.subarray(plan.header.length-header, plan.header.length-header+n),false)
        i += n; header -= n
      } else if (skip) {
        const n = Math.min(skip,b.length-i)
        queue(b.subarray(i,i+n),false)
        i += n; skip -= n
      } else {
        const rest = b.subarray(i)
        if (rest.length < 24 && !final) break
        if (final && rest.length < 2) { queue(rest,false); i=b.length; break }
        const el = element(rest,0)
        if (el.id === 0x1f43b675) skip = el.body
        else if (el.id === 0xe7) {
          if (rest.length < el.end) break
          cluster = uint(rest,el.body,el.end)
          skip = el.end
        } else if (el.id === 0xbf) {
          if (el.end !== 6) throw Error('CRC')
          queue(new Uint8Array([236,132,0,0,0,0]),false)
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
      drain(true)
      if (spill.length || pending.length || carry.length || skip || header) throw Error('incomplete stream')
    }
  }
  return { push, close: () => codec.close() }
}
