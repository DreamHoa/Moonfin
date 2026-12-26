import { ID, parseHeader, readElementHeader, readUint } from '../../utils/mkvPgsSource.js'

// All offsets in this plan refer to the original file, including after a seek.
// Keep only the selected audio TrackEntry. Do not move video, subtitles,
// SeekHead, Cues or any Cluster. TimestampScale also applies to block durations.
function fillVoid(bytes, start, end) {
  const n = end - start
  if (!n) return
  if (n < 2 || n > 0xfffff) throw Error('padding')
  bytes.fill(0, start, end)
  bytes[start] = 0xec
  if (n < 129) bytes[start+1] = 128 + n - 2
  else bytes.set([0x10, (n-5) >> 16, (n-5) >> 8, n-5], start+1)
}

function children(bytes, start, end, visit) {
  for (let i = start; i < end;) {
    const h = readElementHeader(bytes, i)
    if (!h || h.unknownSize) throw Error('header')
    const body = i + h.headerLength, next = body + h.size
    if (next > end || next <= i) throw Error('truncated')
    if (h.id === 0xbf) fillVoid(bytes, i, next)
    else visit(h.id, i, body, next)
    i = next
  }
}

function store(bytes, start, end, n) {
  for (let i = end-1; i >= start; i--) {
    bytes[i] = n % 256
    n = Math.floor(n / 256)
  }
  if (n) throw Error('width')
}

export function speedPlan(bytes, choice, cues) {
  const { rate } = choice
  if (![1.25, 1.5, 2].includes(rate)) throw Error('rate')
  const tickNs = Math.round(1000000 / rate)
  const h = parseHeader(bytes)
  const tracks = h.tracks.filter(t => t.type === 2)
  const selected = tracks[choice.ordinal]
  const normalize = c => c.toLowerCase().replace(/[^a-z0-9]/g, '')
  if (!selected || tracks.length !== choice.count || selected.number > 126 ||
      !['A_AC3','A_EAC3'].includes(selected.codec) || normalize(selected.codec.slice(2)) !== choice.codec ||
      selected.unsupportedEncoding || selected.compressionAlgorithm != null ||
      h.timestampScale !== 1000000 || !h.segmentDataOffset) throw Error('unsupported tracks')
  const audio = tracks.map(t => t.number)
  let pos = h.segmentDataOffset, scale = false, replaced = false
  for (;;) {
    const el = readElementHeader(bytes, pos)
    if (!el || el.unknownSize) throw Error('segment')
    const body = pos + el.headerLength, end = body + el.size
    if (el.id === 0x1f43b675 || end > bytes.length) break
    if (el.id === ID.Info) {
      let spare
      children(bytes, body, end, (id, at, p, q) => {
        // A default scale may be implicit. Reuse an optional field in the
        // private copy rather than growing the segment or shifting any index.
        if ([0xec,0x4461,0x7ba9].includes(id) && q-at >= 9) spare = [at,q]
        if (id === ID.TimestampScale) {
          store(bytes, p, q, tickNs)
          scale = true
        }
      })
      if (!scale && spare) {
        const [at,q] = spare
        bytes.set([0x2a,0xd7,0xb1,0x83],at)
        store(bytes,at+4,at+7,tickNs)
        fillVoid(bytes,at+7,q)
        scale = true
      }
    }
    if (el.id === ID.Tracks) {
      children(bytes, body, end, (id, at, p, q) => {
        if (id !== ID.TrackEntry) return
        let num, duration, shape
        children(bytes, p, q, (field, _, a, b) => {
          if (field === ID.TrackNumber) num = readUint(bytes, a, b-a)
          if (field === 0xe1) shape = [a,b]
          if (field === 0x23e383) duration = [a,b]
        })
        const t = h.tracks.find(x => x.number === num)
        if (!t) throw Error('track number')
        if (t.type !== 2) {
          if (duration && t.type === 1) {
            const [a,b] = duration
            const frameNs = Math.round(readUint(bytes,a,b-a) / rate)
            if (frameNs && frameNs < 16660000) throw Error('fps')
            store(bytes,a,b,frameNs)
          }
          return
        }
        if (num !== selected.number) return fillVoid(bytes,at,q)
        // The new sound has the same codec, so the entry already describes it.
        // Only a 7.1 track becomes 5.1.
        if (shape) children(bytes, shape[0], shape[1], (field, _, a, b) => {
          if (field === 0x9f && readUint(bytes,a,b-a) > 6) store(bytes,a,b,6)
        })
        replaced = true
      })
    }
    pos = end
  }
  if (!scale || !replaced) throw Error('missing metadata')
  const offsets = cues.map(c => c.start).filter(n => Number.isSafeInteger(n) && n >= pos)
  if (h.cuesOffset && h.segmentDataOffset + h.cuesOffset > pos) offsets.push(h.segmentDataOffset + h.cuesOffset)
  offsets.push(pos)
  return { rate, header: bytes.slice(0,pos), audio, selected: selected.number, eac3: selected.codec === 'A_EAC3', offsets: offsets.sort((a,b) => a-b) }
}
