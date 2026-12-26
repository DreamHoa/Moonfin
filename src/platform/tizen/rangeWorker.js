// Classic worker. SocketsManager exists only in a Tizen worker. Serve a single
// capability URL on loopback. The upstream URL never appears in an HTTP reply.
const tv = self.tizentvwasm
const net = tv.SocketsManager
const flags = tv.SockFlags.SOCK_NONBLOCK
const block = 4 * 1024 * 1024
const server = net.create('af_inet', 'sock_stream', flags)
const pending = new Map()
const path = '/' + Array.from(crypto.getRandomValues(new Uint32Array(5))).join('-') + '.mkv'
let source, size, active, lanes
let prefix, deadline
let speedPlanData, speedCore

// A new GET may restart the encoder at a different cluster. Retain complete
// audio slots cut by a range or a short write, so a subsequent GET cannot
// splice bytes from two encodings of one Dolby packet. One worker serves
// just one file, track and rate. Never retain a view into a video buffer.
const splitAudio = new Map()
let splitBytes = 0
function rememberAudio(at, audio) {
  if (audio.length > 1024*1024 || splitAudio.has(at)) return
  while (splitAudio.size >= 8 || splitBytes + audio.length > 1024*1024) {
    const oldest = splitAudio.keys().next().value
    splitBytes -= splitAudio.get(oldest).length
    splitAudio.delete(oldest)
  }
  splitAudio.set(at, audio)
  splitBytes += audio.length
}

function closeSocket(id) {
  try { net.close(id) } catch {}
}
function stop() {
  if (!active) return
  active.controllers.forEach(controller => controller.abort())
  if (active.stream) active.stream.close()
  closeSocket(active.id)
  active = null
}
function shutdown() {
  stop()
  pending.forEach((_, id) => closeSocket(id))
  closeSocket(server)
  self.close()
}
function fail() {
  postMessage(null)
  shutdown()
}

// A dropped connection rejects at once, so give it a moment before each new try.
const retryDelays = [500, 1000]

// Keep each slot's credentials mode when refilling out of order. On BU8000
// the middle slot can then use a separate HTTP/2 connection in split mode.
async function download(job, lane, part, start, end) {
  // The pump may already have sent part of this range. Only retry bytes
  // that have never entered the queue, keeping the slot and its order.
  let next = start
  for (let attempt = 0; active === job; attempt++) {
    const controller = new AbortController()
    job.controllers.add(controller)
    const timeout = setTimeout(() => controller.abort(), 20000)
    try {
      const response = await fetch(source, {
        credentials: lanes[lane],
        headers: { Range: 'bytes=' + next + '-' + end }, cache: 'no-store', signal: controller.signal,
      })
      if (active !== job) return
      if (response.status >= 500 || response.status === 408) throw Error('temporary')
      if (response.status !== 206 || response.headers.get('Content-Range') !== 'bytes ' + next + '-' + end + '/' + size)
        return fail()
      const reader = response.body.getReader()
      while (active === job) {
        const { done, value } = await reader.read()
        if (active !== job) return
        if (done) break
        if (next + value.length > end + 1) return fail()
        part.queue.push(value)
        next += value.length
      }
      if (next !== end + 1) throw Error('short')
    } catch {
      controller.abort()
      if (active !== job) return
      // A connection lost after its last byte has still delivered the range.
      if (next <= end && attempt >= retryDelays.length) return fail()
    } finally {
      clearTimeout(timeout)
      job.controllers.delete(controller)
    }
    if (next > end) {
      part.complete = true
      job.busy[lane] = false
      return
    }
    await new Promise(resolve => setTimeout(resolve, retryDelays[attempt]))
  }
}

// Feed only ordered bytes into the parser. Limit CPU per tick so slow client
// sockets, cancellation and AVPlay's index probes are still serviced.
function transform(job) {
  const until = Date.now() + 10
  while (job.parts.length && job.queued < block && Date.now() <= until) {
    const part = job.parts[0]
    if (!part.queue.length) {
      if (!part.complete) return
      job.parts.shift()
      continue
    }
    const chunk = part.queue.shift()
    const bytes = chunk.subarray(0, 131072)
    if (chunk.length > bytes.length) part.queue.unshift(chunk.subarray(bytes.length))
    job.read += bytes.length
    job.stream.push(bytes, job.read === size)
    if (job.written > job.last) return
    if (job.read > job.end) {
      if (job.read === size) throw Error('short response')
      job.end = Math.min(size-1, job.end+block)
    }
  }
}

function pump(job) {
  // Bound the window to eight 4 MiB ranges even if the first one stalls.
  while (job.parts.length < 8 && job.next <= job.end) {
    const lane = job.busy.indexOf(false)
    if (lane < 0) break
    const part = { queue: [], complete: false }
    const end = Math.min(job.next + block - 1, job.end)
    job.parts.push(part)
    job.busy[lane] = true
    download(job, lane, part, job.next, end)
    job.next = end + 1
  }
  if (job.stream && job.written <= job.last) {
    try { transform(job) } catch { return fail() }
  }
  if (!net.poll([job.writable], 0)) return
  const parts = job.out || job.parts
  while (parts.length) {
    const part = parts[0]
    if (!part.queue.length) {
      if (!part.complete) return
      parts.shift()
      continue
    }
    const item = part.queue[0]
    const bytes = item.audio ? item.bytes : item
    let n
    try { n = net.send(job.id, bytes, tv.MsgFlags.MSG_NOSIGNAL) }
    catch (e) {
      // Tizen 6.5 reports EAGAIN in the exception text, including after poll.
      if (/\(11\)/.test(e.message)) return
      return stop()
    }
    if (n <= 0) return
    if (item.audio && (n < bytes.length || bytes.length < item.audio.length)) rememberAudio(item.at, item.audio)
    if (job.out) job.queued -= n
    if (n < bytes.length) {
      if (item.audio) item.bytes = bytes.subarray(n)
      else part.queue[0] = bytes.subarray(n)
      return
    }
    part.queue.shift()
  }
  if (job.stream ? job.written > job.last : job.next > job.end) stop()
}

function request(id, text) {
  const [method, target] = text.split(' ')
  const range = /^range:\s*bytes=(\d+)-(\d*)\s*$/im.exec(text)
  const start = range ? Number(range[1]) : 0
  const end = range && range[2] ? Math.min(Number(range[2]), size - 1) : size - 1
  if (target !== path || !['GET', 'HEAD'].includes(method) || (!range && /^range:/im.test(text)) || start > end)
    return closeSocket(id)
  const headers = ['HTTP/1.1 ' + (range ? '206 Partial Content' : '200 OK'), 'Accept-Ranges: bytes',
    'Content-Type: video/x-matroska', 'Content-Length: ' + (end - start + 1), 'Connection: close']
  if (range) headers.push('Content-Range: bytes ' + start + '-' + end + '/' + size)
  const bytes = new TextEncoder().encode(headers.join('\r\n') + '\r\n\r\n')
  if (method === 'HEAD') {
    try { net.send(id, bytes, 0) } finally { closeSocket(id) }
    return
  }
  // A different offset would require a network read while seekTo is
  // blocking it. Fail promptly so the player can reopen at the target.
  if (prefix && (prefix.start !== start || prefix.bytes.length > end - start + 1)) {
    try { net.send(id, new TextEncoder().encode('HTTP/1.1 503 Service Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'), 0) }
    finally { closeSocket(id) }
    return
  }
  // AVPlay replaces the body request when reading the index or seeking.
  stop()
  active = { id, next: start, end, busy: lanes.map(() => false), controllers: new Set(),
    writable: new tv.PollFd(id, tv.PollFlags.POLLOUT, 0), parts: [{ queue: [bytes], complete: true }] }
  if (speedPlanData) {
    const job = active
    // The complete, rewritten header is already in the plan. A header-only
    // probe needs neither a decoder nor another upstream read.
    if (end < speedPlanData.header.length) {
      job.parts.push({ queue: [speedPlanData.header.subarray(start,end+1)], complete: true })
      job.next = end+1
      return
    }
    // A probe can resume in the middle of an EBML element. Decode from
    // the preceding cluster and trim the reply to the original byte range.
    let from = 0
    for (const pos of speedPlanData.offsets) {
      if (pos > start) break
      from = pos
    }
    if (start-from > 64*1024*1024) return fail()
    job.out = job.parts
    job.queued = bytes.length
    job.parts = []
    job.last = end
    job.end = Math.min(size-1, end+block)
    job.read = job.written = job.next = from
    try {
      job.stream = speedStream(speedPlanData, from, speedCodec(speedCore, speedPlanData.eac3, stats => postMessage({ speed: stats }), speedPlanData.rate), (b, audio) => {
        const at = job.written
        const lo = Math.max(0,start-job.written), hi = Math.min(b.length,end+1-job.written)
        job.written += b.length
        if (hi <= lo) return
        job.queued += hi-lo
        let part = job.out[job.out.length-1]
        if (!part || part.queue.length >= 64) job.out.push(part = { queue: [], complete: true })
        if (audio) {
          const slot = splitAudio.get(at) || b
          if (slot.length !== b.length) throw Error('audio slot')
          part.queue.push({ at, audio: slot, bytes: slot.subarray(lo,hi) })
        } else part.queue.push(b.subarray(lo,hi))
      })
    } catch { return fail() }
  }
  if (prefix) {
    const queue = []
    for (let i = 0; i < prefix.bytes.length; i += 65536) queue.push(prefix.bytes.subarray(i, i + 65536))
    active.parts.push({ queue, complete: true })
    active.next += prefix.bytes.length
    // If even this cluster cannot satisfy the native read, don't wait
    // through three ten-second retries before falling back.
    const job = active
    clearTimeout(deadline)
    deadline = setTimeout(() => { if (active === job) stop() }, 1800)
  }
}

const input = new Uint8Array(8192)
const listener = new tv.PollFd(server, tv.PollFlags.POLLIN, 0)
function tick() {
  if (pending.size < 4 && net.poll([listener], 0)) {
    const id = net.accept4(server, flags)
    pending.set(id, { text: '', expires: Date.now() + 2500 })
  }
  for (const [id, p] of pending) {
    try {
      if (Date.now() > p.expires) throw Error()
      const count = net.recv(id, input, 0)
      if (count <= 0) throw Error()
      p.text += new TextDecoder().decode(input.subarray(0, count))
      if (p.text.length > input.length) throw Error()
      if (!p.text.includes('\r\n\r\n')) continue
      pending.delete(id)
      request(id, p.text)
    } catch (e) {
      if (/\(11\)/.test(e.message)) continue
      closeSocket(id)
      pending.delete(id)
    }
  }
  if (active) pump(active)
}
self.onmessage = async ({ data }) => {
  if (!data) return shutdown()
  if (data === 'clear') {
    clearTimeout(deadline)
    prefix = null
    return
  }
  if (data.prefix) {
    prefix = data.prefix
    postMessage('armed')
    return
  }
  if (source) return
  lanes = ['same-origin', data.mode === 'split' ? 'omit' : 'same-origin']
  if (data.mode !== 'two') lanes.push('same-origin')
  source = data.source
  size = data.size
  speedPlanData = data.plan
  if (speedPlanData) {
    try {
      speedCore = await make_speedcore()
    } catch { return fail() }
  }
  net.bind(server, new tv.NetAddress('af_inet', new Uint8Array([127, 0, 0, 1]), 0))
  const bound = net.getSockName(server)
  if (Array.from(bound.bytes).join('.') !== '127.0.0.1') return fail()
  net.listen(server, 3)
  setInterval(tick, 16)
  postMessage('http://127.0.0.1:' + bound.port + path)
}
