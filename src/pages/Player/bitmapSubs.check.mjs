import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'

// Exercise the real start/stop generation guard with a delayed MKV index.
const stubs = {
  'videoEngine.js': 'export const on = () => {}, subtitleRect = () => null, subtitleCanvas = () => null',
  'playback.js': 'export const getAssSubtitleUrl = () => null',
  'mkvPgsSource.js': 'export const createInBandPgsSource = () => globalThis.source',
  'supWindow.js': 'export const createSupWindowRenderer = async () => { globalThis.calls.push("server"); return {} }',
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
const { startPgs, stop } = await import('./bitmapSubs.js')
const track = { inBand: {}, deliveryUrl: 'fallback.sup' }
const calls = globalThis.calls = []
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
console.log('bitmapSubs ok')
