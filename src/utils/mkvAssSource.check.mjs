// Self-check for reading ASS out of a Matroska file: the script rebuilt from the track's header and
// blocks, compressed or not, the lines already up at the playhead, close blocks sharing a request,
// and the attached fonts.
//   node --conditions=browser src/utils/mkvAssSource.check.mjs
import assert from 'node:assert/strict'
import { register } from 'node:module'
import { zlibSync } from 'fflate'

register(
  'data:text/javascript,' +
    encodeURIComponent(`export async function resolve(spec, ctx, next) {
  if (spec.startsWith('.') && !/\\.m?js$/.test(spec)) return next(spec + '.js', ctx)
  return next(spec, ctx)
}`)
)
const { assDialogue, assScript, createInBandTextSource } = await import('./mkvTextSource.js')
const { parseSubtitleText } = await import('./subtitleText.js')

const bytes = (...parts) => Uint8Array.from(parts.flatMap((p) => (typeof p === 'number' ? [p] : typeof p === 'string' ? [...new TextEncoder().encode(p)] : [...p])))
const num = (n, width) => Array.from({ length: width }, (_, i) => Math.floor(n / 256 ** (width - 1 - i)) & 255)
const el = (id, ...body) => {
  const data = bytes(...body)
  const ids = []
  for (let n = id; n; n = Math.floor(n / 256)) ids.unshift(n & 255)
  return bytes(ids, 0x08, num(data.length, 4), data)
}

const HEADER = '[Script Info]\r\nScriptType: v4.00+\r\n\r\n[V4+ Styles]\r\nFormat: Name, Fontsize\r\nStyle: Default,64\r\n\r\n[Events]\r\nFormat: Start, End, Text\r\n'
// ms, length, what the block holds. The sign goes up long before the playhead and stays.
const LINES = [
  [1000, 1000, '0,0,Default,,0,0,0,,early'],
  [100000, 25000, '1,5,Default,,0,0,0,,{\\pos(1,2)}sign, with a comma'],
  [118000, 2000, '3,0,Default,,0,0,0,,second'],
  [118000, 2000, '2,0,Default,,0,0,0,,first'],
  [400000, 2000, '4,0,Default,,0,0,0,,far'],
]
const FONT = Uint8Array.from({ length: 5000 }, (_, i) => i & 255)

const build = (zlib, codec = 'S_TEXT/ASS', indexCues = true, padding = 0) => {
  const pack = (text) => (zlib ? zlibSync(bytes(text)) : bytes(text))
  const encodings = zlib ? el(0x6d80, el(0x6240, el(0x5032, 1), el(0x5033, 0), el(0x5034, el(0x4254, 0)))) : []
  const tracks = el(0x1654ae6b,
    el(0xae, el(0xd7, 1), el(0x83, 17), el(0x86, 'S_TEXT/UTF8')),
    el(0xae, el(0xd7, 2), el(0x83, 17), el(0x86, codec), el(0x22b59c, 'chi'), el(0x63a2, HEADER), encodings))
  const info = el(0x1549a966, el(0x2ad7b1, num(1000000, 3)))
  const clusters = [], cues = []
  const seekSize = el(0x114d9b74, ...[1, 2].map(() => el(0x4dbb, el(0x53ab, num(0, 4)), el(0x53ac, num(0, 4))))).length
  let at = seekSize + info.length + tracks.length
  for (const time of [...new Set(LINES.map((l) => l[0]))]) {
    let body = el(0xe7, num(time, 4))
    const own = LINES.filter((l) => l[0] === time)
    for (const [ms, dur, text] of own) {
      cues.push(el(0xbb, el(0xb3, num(ms, 4)), el(0xb7, el(0xf7, 2), el(0xf1, num(at, 4)), el(0xf0, num(body.length, 4)))))
      body = bytes(body, el(0xa0, el(0xa1, 0x82, 0, 0, 0, pack(text)), el(0x9b, num(dur, 4))))
    }
    const cluster = el(0x1f43b675, body)
    clusters.push(cluster)
    at += cluster.length
  }
  const files = el(0x1941a469,
    el(0x61a7, el(0x466e, 'cover.jpg'), el(0x4660, 'image/jpeg'), el(0x465c, new Uint8Array(3000 + padding))),
    el(0x61a7, el(0x466e, 'a.ttf'), el(0x4660, 'application/octet-stream'), el(0x465c, FONT)))
  const seek = (id, pos) => el(0x4dbb, el(0x53ab, num(id, 4)), el(0x53ac, num(pos, 4)))
  const index = seek(indexCues ? 0x1c53bb6b : 0x1654ae6b, indexCues ? at + files.length : seekSize + info.length)
  return bytes(el(0x1a45dfa3, 0), el(0x18538067, el(0x114d9b74, seek(0x1941a469, at), index), info, tracks, ...clusters, files, el(0x1c53bb6b, ...cues)))
}

let file, asked, strict, exposeSize
globalThis.fetch = async (url, { headers, cache }) => {
  const [, a, z] = /bytes=(\d+)-(\d+)/.exec(headers.Range).map(Number)
  asked.push([a, z, cache])
  // On the TV even a 206 can fail while reading the body if the range goes past EOF.
  if (strict && z >= file.length) return { status: 206, arrayBuffer: async () => { throw Error('past EOF') } }
  if (exposeSize) return new Response(file.slice(a, z + 1), { status: 206, headers: { 'Content-Range': `bytes ${a}-${z}/${file.length}` } })
  return new Response(file.slice(a, z + 1), { status: 206 })
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms))

strict = true
for (const codec of ['S_TEXT/ASS', 'S_TEXT/UTF8']) {
  for (exposeSize of [true, false]) {
    file = build(false, codec, true, 70000)
    asked = []
    const got = []
    const source = createInBandTextSource({ streamUrl: 'x', subtitleOrdinal: 1, ass: true, gentle: true, getTime: () => 119, onEvents: (e) => got.push(...e) })
    assert.equal(await source.ready, true, 'read the trailing cue index without overshooting EOF')
    await wait(30)
    source.dispose()
    assert.ok(asked.every(([a, z]) => a <= z && z < file.length))
    assert.ok(asked.some(([, z]) => z === file.length - 1), 'include the last byte')
    // ASS includes earlier overlapping lines, SRT starts at the last cue before 119s.
    assert.equal(got.length, codec === 'S_TEXT/ASS' ? 4 : 1)
  }
}
strict = false

for (const zlib of [false, true]) {
  file = build(zlib)
  asked = []
  const got = []
  const source = createInBandTextSource({ streamUrl: 'x', subtitleOrdinal: 1, language: 'zho', ass: true, gentle: true, getTime: () => 119, onEvents: (e) => got.push(...e) })
  assert.equal(await source.ready, true)
  assert.equal(source.isAss, true)
  await wait(30)
  assert.deepEqual(got.map((e) => e.Text).sort(), ['early', 'first', 'second', 'sign, with a comma'], 'lines near the playhead, and the sign still up')
  const script = source.script(got)
  assert.equal(script.match(/\[Events\]/g).length, 1, 'the header\'s own events section is replaced')
  assert.ok(!script.includes('Format: Start, End, Text'))
  assert.ok(script.includes('Dialogue: 5,0:01:40.00,0:02:05.00,Default,,0,0,0,,{\\pos(1,2)}sign, with a comma'))
  assert.ok(script.indexOf('first') < script.indexOf('second'), 'lines keep the order they were written in')
  assert.deepEqual(parseSubtitleText(script).map((e) => e.StartPositionTicks / 1e7), [1, 100, 118, 118])
  assert.ok(asked.every((r) => r[2] === 'no-store'))
  const blocks = asked.length
  await wait(600)
  assert.equal(asked.length, blocks, 'nothing is asked for twice')
  assert.equal(blocks, 9, 'head, index header and body, three cluster heads and three block reads')
  const fonts = await source.readFonts(1000)
  assert.deepEqual(fonts.map((f) => f.name), ['a.ttf'])
  assert.deepEqual(fonts[0].bytes, FONT)
  assert.deepEqual(await source.readFonts(1000, 100), [], 'fonts over the limit are left out')
  source.dispose()
}

// A complete server script needs only the attachments, even without a subtitle cue index.
for (const indexed of [false, true]) {
  file = build(false, 'S_TEXT/ASS', indexed)
  asked = []
  const source = createInBandTextSource({ streamUrl: 'x', gentle: true, fontsOnly: true })
  assert.equal(await source.ready, true)
  assert.equal(asked.length, 1, 'only the file header before reading attachments')
  assert.deepEqual(await source.readFonts(1000), [{ name: 'a.ttf', bytes: FONT }])
  assert.ok(asked.every((r) => r[2] === 'no-store'))
  source.dispose()
}

// Without the option an ASS track is still refused, as webOS always did.
file = build(false)
asked = []
const plain = createInBandTextSource({ streamUrl: 'x', subtitleOrdinal: 1, getTime: () => 0, onEvents() {} })
assert.equal(await plain.ready, false)
file = build(false, 'S_VOBSUB')
assert.equal(await createInBandTextSource({ streamUrl: 'x', subtitleOrdinal: 1, ass: true, getTime: () => 0, onEvents() {} }).ready, false)

assert.equal(assDialogue('1,0,Default', 0, 1), null)
assert.equal(assDialogue('0,0,D,,0,0,0,,a\r\nb', 3661230, 3662000).dialogue, 'Dialogue: 0,1:01:01.23,1:01:02.00,D,,0,0,0,,a\\Nb')
assert.ok(assScript('[Script Info]\n\n[Events]\nFormat: x\nDialogue: old\n[Fonts]\nkeep', []).includes('[Fonts]\nkeep'))
assert.ok(!assScript('[Script Info]\n\n[Events]\nFormat: x\nDialogue: old\n[Fonts]\nkeep', []).includes('old'))
console.log('mkvAssSource ok')
