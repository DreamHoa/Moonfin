import { ID, parseHeader, parseCues, readElementHeader } from '../../utils/mkvPgsSource.js'

const block = 4 * 1024 * 1024

// The BU8000 seeks to the first indexed video cluster following the
// requested millisecond, even on a backward seek. Aim just before the
// closest cue so a long GOP won't send playback to the next scene.
export function closestCue(cues, ms) {
  const after = cues.findIndex(c => c.ms >= ms)
  if (after < 1) return null
  const a = cues[after - 1], b = cues[after]
  const cue = ms - a.ms <= b.ms - ms ? a : b
  return cue.ms > 1000 && Math.abs(ms - cue.ms) <= 2000 ? cue : null
}

export function seekReader(source, size) {
  let index, pending
  async function read(start, length, signal) {
    const end = Math.min(size, start + length) - 1
    if (!Number.isSafeInteger(start) || start < 0 || start > end) throw Error('range')
    const r = await fetch(source, { headers: { Range: 'bytes=' + start + '-' + end }, cache: 'no-store', signal })
    if (r.status !== 206 || r.headers.get('Content-Range') !== 'bytes ' + start + '-' + end + '/' + size)
      throw Error('range response')
    const bytes = new Uint8Array(await r.arrayBuffer())
    if (bytes.length !== end - start + 1) throw Error('range length')
    return bytes
  }
  async function loadIndex(signal, head) {
    const h = parseHeader(head || await read(0, 262144, signal))
    const video = h.tracks.find(t => t.type === 1)
    if (!video || !h.cuesOffset) return []
    const start = h.segmentDataOffset + h.cuesOffset
    let data = await read(start, 65536, signal)
    const c = readElementHeader(data, 0)
    if (!c || c.id !== ID.Cues || c.unknownSize || c.size + c.headerLength > block) return []
    if (data.length < c.size + c.headerLength) data = await read(start, c.headerLength + c.size, signal)
    return parseCues(data, c.headerLength, c.size, video.number).map(p => ({
      ms: Math.round(p.time * h.timestampScale / 1000000), start: h.segmentDataOffset + p.clusterPosition,
    }))
  }
  return {
    cancel() { pending?.abort() },
    // The keyframe closest to ms out of the index already read, null when none is close.
    near: ms => (index && closestCue(index, ms)?.ms) ?? null,
    async speedHeader() {
      const controller = pending = new AbortController()
      const timer = setTimeout(() => controller.abort(), 9000)
      try {
        const head = await read(0, 524288, controller.signal)
        index = await loadIndex(controller.signal, head)
        return { head, cues: index }
      } finally {
        clearTimeout(timer)
        pending = null
      }
    },
    async load(ms) {
      const controller = pending = new AbortController()
      const timer = setTimeout(() => controller.abort(), 3000)
      try {
        if (!index) index = await loadIndex(controller.signal)
        const cue = closestCue(index, ms)
        if (!cue) return null
        const bytes = await read(cue.start, block, controller.signal)
        return { start: cue.start, bytes, aim: cue.ms - 1 }
      } catch {
        controller.abort()
        return null
      } finally {
        clearTimeout(timer)
        pending = null
      }
    },
  }
}
