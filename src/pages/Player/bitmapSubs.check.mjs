import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Exercise the real start/stop generation guard with a delayed MKV index.
const stubs = {
  'videoEngine.js': 'export const on = () => {}, subtitleRect = () => null, subtitleCanvas = () => null',
  'playback.js': 'export const getAssSubtitleUrl = () => "s.ass", getAssFontsUrl = () => globalThis.fontUrls',
  'mkvPgsSource.js': 'export const createInBandPgsSource = () => globalThis.source',
  'supWindow.js': 'export const createSupWindowRenderer = async () => { globalThis.calls.push("server"); return globalThis.sup || {} }',
  'mkvTextSource.js': 'export const createInBandTextSource = (o) => globalThis.textSource(o)',
  'assRenderer.js': `export const supportsAssRenderer = () => true, disposeAssRenderer = (r) => calls.push(['gone', r?.id]),
    assTimelineEvents = () => null, setAssTime = () => {}, setAssFontScale = () => {}, clearAssCanvas = () => {},
    fetchScript = (url) => globalThis.script(url), isAssScript = (s) => /^good/.test(s),
    setAssScript = (r, s) => calls.push(['more', r.id, s]),
    initAssCanvasRenderer = async (canvas, url, fonts, onError, script) => {
      const r = { id: ++globalThis.made, onError }
      globalThis.last = r
      calls.push(['draw', r.id, url, fonts.length, script])
      globalThis.duringInit?.()
      return r
    }`,
  libpgs: 'export class PgsRenderer {}',
}
registerHooks({
  resolve(spec, ctx, next) {
    const key = spec.split('/').pop()
    if (ctx.parentURL?.endsWith('/bitmapSubs.js') && Object.hasOwn(stubs, key)) {
      return { url: 'data:text/javascript,' + encodeURIComponent(stubs[key]), shortCircuit: true }
    }
    return next(spec, ctx)
  },
})
const { startPgs, startAss, setPaused, stop, tick } = await import('./bitmapSubs.js')
const track = { inBand: {}, deliveryUrl: 'fallback.sup' }
const calls = globalThis.calls = []
globalThis.fontUrls = ['f']
const native = () => { calls.push('native'); return true }

globalThis.source = { ready: Promise.resolve(false), dispose() {} }
assert.equal(await startPgs(track, 10, native), true)
assert.deepEqual(calls.splice(0), ['native'])
assert.equal(await startPgs(track, 10, () => { calls.push('rejected'); return false }), true)
assert.deepEqual(calls.splice(0), ['rejected', 'server'])
stop()

const pending = Promise.withResolvers()
globalThis.source = { ready: pending.promise, dispose() {} }
const loading = startPgs(track, 10, native)
stop()
pending.resolve(false)
assert.equal(await loading, false)
assert.deepEqual(calls, [])

// ASS: the server's script first, then the file's own, with its fonts and then without.
const wait = (ms) => new Promise((r) => setTimeout(r, ms))
globalThis.made = 0
const ass = { fileText: { streamUrl: 'v.mkv', ordinal: 0 } }
const errors = []
const start = (stream = ass) => startAss(stream, 1, (e) => errors.push(e), 50)
let feed, sources = 0
globalThis.textSource = ({ onEvents, getTime }) => {
  sources++
  assert.equal(getTime(), 50, 'reading starts at the playhead')
  feed = onEvents
  return { ready: Promise.resolve(true), isAss: true, readFonts: async () => [{ bytes: new Uint8Array(3) }], script: (l) => 'file' + l.length, dispose() {} }
}
globalThis.script = async () => 'good'
assert.equal(await start(), true)
assert.deepEqual(calls.splice(0), [['draw', 1, 's.ass', 1, 'good']])
assert.equal(sources, 0)
// The engine stops on a font the server can't send, so the file takes over.
last.onError('font')
await wait(5)
assert.deepEqual(calls.splice(0), [['draw', 2, null, 1, 'file0']])
feed([{}, {}])
assert.deepEqual(calls.splice(0), [['more', 2, 'file2']])
last.onError('font')
await wait(5)
assert.deepEqual(calls.splice(0), [['draw', 3, null, 0, 'file2']])
assert.deepEqual(errors, [])
last.onError('engine')
assert.deepEqual(errors.splice(0), ['engine'])
for (const answer of [null, '', '<html>']) {
  globalThis.script = async () => answer
  assert.equal(await start(), true)
  assert.equal(calls.at(-1)[4], 'file0')
}
// Nothing to read in the file either.
globalThis.textSource = () => ({ ready: Promise.resolve(false), dispose() {} })
calls.length = 0
assert.equal(await start(), false)
assert.equal(calls.filter((c) => c[0] === 'draw').length, 0)
// Other players keep handing the address to the engine.
assert.equal(await start({}), true)
assert.deepEqual(calls.at(-1), ['draw', globalThis.made, 's.ass', 1, null])
// The packed font has no Chinese, so without a font from the file those lines go back to plain text.
let bytes = []
globalThis.textSource = ({ onEvents }) => {
  feed = onEvents
  return { ready: Promise.resolve(true), isAss: true, readFonts: async () => bytes, script: (l) => 'file' + l.length, dispose() {} }
}
globalThis.script = async () => null
assert.equal(await start(), true)
calls.length = 0
feed([{ Text: 'Yes' }])
assert.deepEqual([calls.splice(0).length, errors.length], [1, 0])
feed([{ Text: '\u597d\u7684' }])
assert.deepEqual([calls.splice(0).length, errors.splice(0).length], [0, 1])
// Lines already there when the engine is up say so at once, and the reader is closed.
const chinese = globalThis.textSource
globalThis.textSource = (o) => {
  setTimeout(() => o.onEvents([{ Text: '\u597d' }]))
  return { ...chinese(o), ready: wait(20).then(() => true), dispose() { calls.push('closed') } }
}
calls.length = 0
assert.equal(await start(), false)
assert.ok(calls.includes('closed'))
globalThis.textSource = chinese
bytes = [{ bytes: new Uint8Array(3) }]
assert.equal(await start(), true)
calls.length = 0
feed([{ Text: '\u597d\u7684' }])
assert.deepEqual([calls[0][0], errors.length], ['more', 0])
// The server's script is held to the same, by its words and not its style names.
const server = (style, text) => 'good\nDialogue: 0,0:00:01.00,0:00:02.00,' + style + ',,0,0,0,,' + text
globalThis.fontUrls = []
let fontReads = 0, closed = 0
globalThis.textSource = (options) => {
  assert.equal(options.fontsOnly, true)
  fontReads++
  return { ...chinese(options), dispose() { closed++ } }
}
for (const script of [server('黑体', 'Yes'), server('Default', '{\\fn黑体}Yes, sir')]) {
  globalThis.script = async () => script
  assert.equal(await start(), true, 'a Chinese font name is not dialogue')
  assert.deepEqual(calls.at(-1), ['draw', made, 's.ass', 0, script])
}
assert.equal(fontReads, 0)
const chineseScript = server('Default', '{\\fnArial}Yes, 好')
globalThis.script = async () => chineseScript
assert.equal(await start(), true, 'use the MKV fonts with the complete server script')
assert.deepEqual(calls.at(-1), ['draw', made, 's.ass', 1, chineseScript])
assert.deepEqual([fontReads, closed], [1, 1])
last.onError('unusable font')
assert.deepEqual(errors.splice(0), ['unusable font'], 'no second attempt with the same attachments')
bytes = []
assert.equal(await start(), false, 'no font in either place')
assert.deepEqual([fontReads, closed], [2, 2])
globalThis.fontUrls = ['f']
assert.equal(await start(), true)
assert.equal(fontReads, 2, 'server fonts avoid an extra MKV read')
// Stop while waiting for attachments. The old track must not start a renderer.
const reading = Promise.withResolvers(), fonts = Promise.withResolvers()
globalThis.fontUrls = []
globalThis.textSource = (options) => ({
  ...chinese(options), readFonts() { reading.resolve(); return fonts.promise }, dispose() { closed++ },
})
const previous = made
const waiting = start()
await reading.promise
stop()
fonts.resolve([{ bytes: new Uint8Array(3) }])
assert.equal(await waiting, false)
assert.deepEqual([made, closed], [previous, 3])
globalThis.textSource = () => ({ ready: Promise.resolve(false), dispose() { closed++ } })
assert.equal(await start(), false, 'unreadable MKV falls back to plain text')
assert.deepEqual([made, closed], [previous, 4])
// There may not be another batch to trigger a refresh after the renderer starts.
globalThis.script = async () => null
globalThis.textSource = chinese
globalThis.duringInit = () => {
  feed([{ Text: 'First' }])
  feed([{ Text: 'Second' }])
}
calls.length = 0
assert.equal(await start(), true)
delete globalThis.duringInit
assert.deepEqual(calls.splice(0), [['draw', made, null, 0, 'file0'], ['more', made, 'file2']])
feed([{ Text: 'Third' }])
assert.deepEqual(calls.splice(0), [['more', made, 'file3']])
// Left while the file is being read.
const slow = Promise.withResolvers()
globalThis.textSource = () => ({ ready: slow.promise, isAss: true, readFonts: async () => [], script: () => '', dispose() { calls.push('closed') } })
calls.length = 0
const left = start()
await wait(5)
stop()
slow.resolve(true)
assert.equal(await left, false)
assert.ok(calls.includes('closed') && !calls.some((c) => c[0] === 'draw'))

// While paused no time comes, so a picture that arrives late is drawn without a tick.
globalThis.source = { ready: Promise.resolve(false), dispose() {} }
let drawn = []
globalThis.sup = { renderAtTimestamp: (t) => drawn.push(t) }
await startPgs(track, 10)
setPaused(true, 10)
tick(40)
await wait(600)
assert.ok(drawn.length >= 3 && drawn.every((t) => t === 40), 'drawn again at the same place')
setPaused(false, 40)
drawn = []
await wait(300)
assert.deepEqual(drawn, [])
tick(41)
await wait(300)
assert.deepEqual(drawn, [41], 'playing, only the clock draws')
stop()
console.log('bitmapSubs ok')
