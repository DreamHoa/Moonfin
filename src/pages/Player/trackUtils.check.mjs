// Self-check for webosTrackUtils.js and tizenTrackUtils.js: node src/pages/Player/trackUtils.check.mjs
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const src = join(dirname(fileURLToPath(import.meta.url)), '../..')
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@moonfin/app/src/')) spec = pathToFileURL(join(src, spec.slice('@moonfin/app/src/'.length))).href
    if ((spec.startsWith('.') || spec.startsWith('file:')) && !/\.(m?js|json)$/.test(spec)) spec += '.js'
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url.endsWith('/platform/tizen/deviceProfile.js')) return { format: 'module', shortCircuit: true, source: 'export const detectTizenVersion = () => 8' }
    if (url.endsWith('/services/serverLogger.js')) return { format: 'module', shortCircuit: true, source: 'export default { playback: () => {} }' }
    return next(url, ctx)
  },
})
const { matchAudioTrack } = await import('./webosTrackUtils.js')
const { mapJellyfinTrackToTizen } = await import('./tizenTrackUtils.js')

const yes = () => true
const streams = [
  { index: 1, language: 'eng', codec: 'aac' },
  { index: 2, language: 'jpn', codec: 'aac' },
]
assert.equal(matchAudioTrack([{ language: 'en' }, { language: 'ja' }], streams, 2, yes), 1, 'two-letter codes match three')
// An unlabeled track isn't a match for every language.
assert.equal(matchAudioTrack([{ language: '' }, { language: 'jpn' }], streams, 2, yes), 1)
assert.equal(matchAudioTrack([{ language: '' }, { language: '' }], streams, 2, yes), 1, 'falls back to the position')
// LG leaves out what it can't play, and only playable streams pair then.
const withTruehd = [{ index: 1, language: 'eng', codec: 'truehd' }].concat(streams.map((x) => ({ ...x, index: x.index + 1 })))
const playable = (x) => x.codec !== 'truehd'
assert.equal(matchAudioTrack([{ language: 'eng' }, { language: 'jpn' }], withTruehd, 3, playable), 1)
assert.equal(matchAudioTrack([{ language: 'eng' }, { language: 'jpn' }], withTruehd, 1, playable), -1, 'an unplayable pick goes to the server')
assert.equal(matchAudioTrack([{}, {}, {}], streams, 2, yes), -1, 'lists that differ go to the server')

// AVPlay leaves out DTS and TrueHD, and PGS and DVD from its TEXT list.
const tracks = [
  { type: 'VIDEO', index: 0 },
  { type: 'AUDIO', index: 1 },
  { type: 'AUDIO', index: 2 },
  { type: 'TEXT', index: 3 },
]
const audio = [
  { index: 1, codec: 'dts' },
  { index: 2, codec: 'aac' },
  { index: 3, codec: 'ac3' },
]
assert.equal(mapJellyfinTrackToTizen(tracks, audio, 'AUDIO', 3), 2)
assert.equal(mapJellyfinTrackToTizen(tracks, audio, 'AUDIO', 2), 1)
assert.equal(mapJellyfinTrackToTizen(tracks, audio, 'AUDIO', 1), null)
const text = [
  { index: 5, codec: 'pgssub' },
  { index: 6, codec: 'subrip' },
]
assert.equal(mapJellyfinTrackToTizen(tracks, text, 'TEXT', 6), 3)
assert.equal(mapJellyfinTrackToTizen([], text, 'TEXT', 6), null)
const mixed = [
  { index: 7, codec: 'srt', isExternal: true },
  { index: 8, codec: 'ass', deliveryMethod: 'External', isEmbeddedNative: false },
  { index: 9, codec: 'subrip', isEmbeddedNative: true },
]
const two = [...tracks, { type: 'TEXT', index: 5 }]
assert.equal(mapJellyfinTrackToTizen(two, mixed, 'TEXT', 9), 5)
assert.equal(mapJellyfinTrackToTizen(two, mixed, 'TEXT', 7), null)
assert.equal(mapJellyfinTrackToTizen(tracks, mixed, 'TEXT', 8), null)
const plain = [{ type: 'TEXT', index: 2, extra_info: JSON.stringify({ fourCC: 'text/plain' }) }]
const bu8000 = [{ index: 2, codec: 'ass' }, { index: 3, codec: 'subrip' }, { index: 4, codec: 'ass' }]
assert.equal(mapJellyfinTrackToTizen(plain, bu8000, 'TEXT', 3), 2)
assert.equal(mapJellyfinTrackToTizen(plain, bu8000, 'TEXT', 2), null)
assert.equal(mapJellyfinTrackToTizen(plain, [...bu8000, { index: 5, codec: 'srt' }], 'TEXT', 3), null)
assert.equal(mapJellyfinTrackToTizen([{ ...plain[0], extra_info: '{' }], bu8000, 'TEXT', 3), null)
// Named tracks tell which formats AVPlay left out. With ASS hidden and PGS listed, SRT must not land on the PGS track.
const listed = (...names) => names.map((fourCC, i) => ({ type: 'TEXT', index: 20 + i, extra_info: JSON.stringify({ fourCC }) }))
const subs = (...codecs) => codecs.map((codec, i) => ({ index: 3 + i, codec }))
assert.equal(mapJellyfinTrackToTizen(listed('text/plain', 'other'), subs('ass', 'subrip', 'pgssub'), 'TEXT', 4), 20)
assert.equal(mapJellyfinTrackToTizen(listed('text/plain', 'other', 'other'), subs('ass', 'ass', 'subrip', 'pgssub', 'pgssub'), 'TEXT', 5), 20)
// A second PGS track or the ASS one could be what's listed, so that pick is left to the app.
assert.equal(mapJellyfinTrackToTizen(listed('text/plain', 'other'), subs('subrip', 'ass', 'pgssub'), 'TEXT', 5), null)
for (const name of ['PGS', 'other', undefined]) {
  assert.equal(mapJellyfinTrackToTizen(listed(name), subs('ass', 'pgssub'), 'TEXT', 3), null)
}
assert.equal(mapJellyfinTrackToTizen(listed('PGS'), subs('ass', 'pgssub'), 'TEXT', 4), 20)
assert.equal(mapJellyfinTrackToTizen(listed('text/x-ass'), subs('ass', 'pgssub'), 'TEXT', 3), 20)
// For every order of these three formats, a missing ASS or bitmap can make
// the index ambiguous. An answer must always identify the requested stream.
for (let length = 1; length <= 5; length++) {
  for (let n = 0; n < 3 ** length; n++) {
    const file = subs(...Array.from({ length }, (_, i) => ['ass', 'subrip', 'pgssub'][Math.floor(n / 3 ** i) % 3]))
    for (const hidden of [[], ['ass'], ['pgssub'], ['ass', 'pgssub']]) {
      const visible = file.filter(s => !hidden.includes(s.codec))
      for (const names of [false, true]) {
        const available = listed(...visible.map(s => names ? (s.codec === 'subrip' ? 'text/plain' : 'other') : undefined))
        for (const target of file) {
          const match = mapJellyfinTrackToTizen(available, file, 'TEXT', target.index)
          if (match != null) assert.equal(visible[match - 20], target)
        }
      }
    }
  }
}
// Missing metadata is not proof of a bitmap. Both remaining SRT tracks still match by position.
assert.equal(mapJellyfinTrackToTizen(listed('text/plain', undefined), subs('subrip', 'srt'), 'TEXT', 4), 21)
// Exactly 30 tracks listed isn't proof that the list was cut short. Counting the hidden PGS put every SRT three off.
const many = subs(...Array(3).fill('pgssub'), ...Array(30).fill('subrip'))
const thirty = listed(...Array(30).fill('text/plain'))
assert.equal(mapJellyfinTrackToTizen(thirty, many, 'TEXT', 6), 20)
assert.equal(mapJellyfinTrackToTizen(thirty, many, 'TEXT', 35), 49)
assert.equal(mapJellyfinTrackToTizen(thirty, many, 'TEXT', 3), null)
// Without names both readings fit, and they disagree.
assert.equal(mapJellyfinTrackToTizen(thirty.map(({ extra_info, ...t }) => t), many, 'TEXT', 8), null)
console.log('trackUtils ok')
