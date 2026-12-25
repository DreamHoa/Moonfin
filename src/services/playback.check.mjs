// Self-check for how playback.js names and releases a live stream, with the server APIs stubbed:
//   node --conditions=browser src/services/playback.check.mjs
// Jellyfin and Emby count viewers, so each open is released once: by the stop when the start named the
// stream, and by a close when it didn't.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'

const src = join(dirname(fileURLToPath(import.meta.url)), '..')
const STUBS = {
  'services/jellyfinApi.js': `const log = (globalThis.__log = [])
    const state = (globalThis.__state = { type: 'jellyfin', stream: 'a', plays: 0, failStop: false })
    const report = (kind) => async (data) => {
      log.push([kind, data.LiveStreamId ?? null])
      if (kind === 'stop' && state.failStop) throw new Error('offline')
    }
    export const api = {
      getPlaybackInfo: async (_id, body) => {
        state.profile = body.DeviceProfile
        return { PlaySessionId: 'p' + ++state.plays, MediaSources: [
          { Id: 'm', LiveStreamId: state.stream, SupportsDirectPlay: true, Container: state.container || 'ts', MediaStreams: state.streams || [], ...state.source }] }
      },
      reportPlaybackStart: report('start'),
      reportPlaybackProgress: report('progress'),
      reportPlaybackStopped: report('stop'),
      closeLiveStream: async (id) => { log.push(['close', id]) },
    }
    export const createApiForServer = () => api
    export const getServerType = () => state.type
    export const getServerUrl = () => 'http://server'
    export const getApiKey = () => 'key'
    export const getDeviceId = () => 'device'
    export const getTokenParam = () => 'ApiKey'
    export const getAuthHeader = () => ''
    export const getAuthHeaderFor = () => ''`,
  'services/deviceProfile.js': `export const getDeviceProfile = async () => ({})
    export const getDeviceCapabilities = async () => ({})`,
  'services/video.js': `export const getPlayMethod = (s) => s.DefaultAudioStreamIndex === 1 ? 'Transcode' : 'DirectPlay'
    export const getMimeType = () => 'video/mp2t'
    export const isAudioStreamPlayable = () => true
    export const isVideoAudioPlayable = (s) => s?.Codec !== 'truehd'
    export const canRenderEmbeddedPgsInBand = () => !!globalThis.__state.canReadPgs
    export const rendersSubtitleInHost = () => false`,
  'services/storage.js': `export const getFromStorage = async key => key === 'settings' ? globalThis.__state.settings : null`,
  'services/serverLogger.js': `export const serverLogger = { playback() {} }`,
  'services/systemVolume.js': `export const getVolumeState = async () => null
    export const lastVolumeState = () => null`,
  'services/shellBridge.js': `export const loadShellBridge = async () => null`,
  'services/linkBitrate.js': `export const linkBitrate = async () => null`,
  'services/secureFetch.js': `export const corsFreeFetch = async () => null`,
  'services/siloSession.js': `export const siloServerKey = (u) => u`,
  'services/siloPlayback.js': `export const siloEndedOnServer = () => new Error('ended')`,
  'platform.js': `export const isTizen = () => !!globalThis.__state.tizen`,
}
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('.') && !/\.(m?js|json)$/.test(spec)) spec += '.js'
    const url = spec.startsWith('.') ? new URL(spec, ctx.parentURL).href : ''
    if (url && STUBS[fileURLToPath(url).slice(src.length + 1).replaceAll('\\', '/')]) return { url, shortCircuit: true }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    const rel = url.startsWith('file:') ? fileURLToPath(url).slice(src.length + 1).replaceAll('\\', '/') : ''
    if (STUBS[rel]) return { format: 'module', shortCircuit: true, source: STUBS[rel] }
    return next(url, ctx)
  },
})

const beacons = []
Object.defineProperty(globalThis, 'navigator', {
  value: { sendBeacon: (url, body) => (beacons.push(body), true) },
  configurable: true,
})
const playback = await import('./playback.js')
const { __log: log, __state: state } = globalThis

const open = (stream = 'a', creds = {}) => {
  state.stream = stream
  return playback.getPlaybackInfo('channel', { isLiveTV: true, maxBitrate: 1000000, ...creds })
}
const taken = () => log.splice(0)

// Every report names the stream, and the stop is what releases it.
await open()
await playback.reportStart(0)
await playback.reportProgress(1)
await playback.reportStop(1)
assert.deepEqual(taken(), [['start', 'a'], ['progress', 'a'], ['stop', 'a']])

// A stream no start named is closed instead.
await open()
await playback.reportStop(0)
assert.deepEqual(taken(), [['stop', null], ['close', 'a']])

// The same channel opened again gives the old open back, and the new stop names the stream even when its
// own start never went out.
await open()
await playback.reportStart(0)
await open()
await playback.reportStop(0)
assert.deepEqual(taken(), [['start', 'a'], ['close', 'a'], ['stop', 'a']])

// Another stream has to be named by its own start.
await open()
await playback.reportStart(0)
await open('b')
await playback.reportStop(0)
assert.deepEqual(taken(), [['start', 'a'], ['close', 'a'], ['stop', null], ['close', 'b']])

// A beacon has already released the stream, so nothing after it names or closes it again.
await open()
await playback.reportStart(0)
assert.equal(playback.reportStopBeacon(5), true)
assert.equal(JSON.parse(await beacons[0].text()).LiveStreamId, 'a')
await playback.reportStart(0)
await playback.reportProgress(6)
await playback.reportStop(7)
assert.deepEqual(taken(), [['start', 'a'], ['start', null], ['progress', null], ['stop', null]])

// A stop that failed may still have reached the server, so there's no close after it.
await open()
await playback.reportStart(0)
state.failStop = true
const warn = console.warn
console.warn = () => {}
await playback.reportStop(1)
console.warn = warn
state.failStop = false
assert.deepEqual(taken(), [['start', 'a'], ['stop', 'a']])

// Emby is told the stream the same way.
state.type = 'emby'
await open()
await playback.reportStart(0)
await playback.reportProgress(1)
await playback.reportStop(1)
assert.deepEqual(taken(), [['start', 'a'], ['progress', 'a'], ['stop', 'a']])

// A channel's own server decides, whichever one is signed in.
state.type = 'plex'
const item = { Id: 'channel', Type: 'TvChannel', _serverUrl: 'http://other', _serverAccessToken: 't', _serverUserId: 'u', _serverType: 'jellyfin' }
await open('a', { item })
await playback.reportStart(0)
await playback.reportStop(1)
assert.deepEqual(taken(), [['start', 'a'], ['stop', 'a']])

// A fallback from AV1 the TV refused leaves out the AV1 only profile, so the server encodes the video
// instead of copying the AV1 into it again. Any other codec keeps it.
state.type = 'jellyfin'
const profile = { TranscodingProfiles: [{ Container: 'ts', VideoCodec: 'hevc,h264' }, { Container: 'mp4', VideoCodec: 'av1' }] }
const movie = (o) => playback.getPlaybackInfo('movie', { deviceProfile: profile, ...o })
const offered = () => state.profile.TranscodingProfiles.map((p) => p.VideoCodec)
state.streams = [{ Type: 'Video', Codec: 'av1' }]
await movie()
assert.deepEqual(offered(), ['hevc,h264', 'av1'])
await movie({ directRefused: true })
assert.deepEqual(offered(), ['hevc,h264'])
state.streams = [{ Type: 'Video', Codec: 'hevc' }]
await movie()
await movie({ directRefused: true })
assert.deepEqual(offered(), ['hevc,h264', 'av1'])

// A capable TV can fall back to the MKV track without losing the native index
// or the server's sidecar. External tracks never count toward the MKV ordinal.
await playback.reportStop(0)
state.type = 'emby'
state.container = 'mkv'
state.canReadPgs = true
state.streams = [
  { Type: 'Video', Index: 0, Codec: 'hevc' },
  { Type: 'Subtitle', Index: 1, Codec: 'srt', IsExternal: true },
  { Type: 'Subtitle', Index: 2, Codec: 'srt' },
  { Type: 'Subtitle', Index: 3, Codec: 'pgssub', DeliveryMethod: 'Embed' },
]
const direct = await movie()
const pgs = direct.subtitleStreams.find((x) => x.index === 3)
assert.equal(pgs.isEmbeddedNative, true)
assert.deepEqual(pgs.inBand, { streamUrl: direct.url, ordinal: 1 })
assert.equal(direct.subtitleStreams[1].isEmbeddedNative, false)
state.tizen = true
state.stream = null
// The PGS track is inside the file, but reserving it at open would disable
// the video relay and wait for a native selection before drawing any cues.
const filePgs = async (options) => (await movie(options)).subtitleStreams.find(x => x.index === 3)
const tizenFile = await movie()
// A late file plan must neither resurrect a stopped session nor replace the next one.
let current = true
const pending = movie({ isCurrent: () => current })
current = false
await playback.reportStop(0)
await pending
assert.equal(playback.getCurrentSession(), null)
const newer = await movie({ isCurrent: () => true })
await movie({ isCurrent: () => false })
assert.equal(playback.getCurrentSession().playSessionId, newer.playSessionId)
const first = tizenFile.subtitleStreams.find(x => x.index === 3)
assert.equal(first.isEmbeddedNative, false)
assert.equal(first.nativePgsFallback, true)
assert.deepEqual(first.inBand, {streamUrl: tizenFile.url, ordinal: 1})
assert.match(first.deliveryUrl, /Stream\.sup/)
state.streams[3].Codec = 'hdmv_pgs_subtitle'
assert.equal((await filePgs()).nativePgsFallback, true)
state.canReadPgs = false
assert.equal((await filePgs()).isEmbeddedNative, true)
state.canReadPgs = true
state.settings = {enablePgsRendering: false}
assert.equal((await filePgs()).isEmbeddedNative, true)
delete state.settings
assert.equal((await filePgs({isLiveTV: true})).isEmbeddedNative, true)
state.type = 'jellyfin'
assert.equal((await filePgs()).isEmbeddedNative, true)
state.type = 'emby'
state.streams[3].DeliveryMethod = 'Encode'
assert.equal((await filePgs()).isBurnIn, true)
assert.ok(!(await filePgs()).nativePgsFallback)
state.streams[3].DeliveryMethod = 'Embed'
state.streams[3].IsExternal = true
assert.equal((await filePgs()).inBand, null)
assert.ok(!(await filePgs()).nativePgsFallback)
delete state.streams[3].IsExternal
state.streams[2].DeliveryMethod = 'External'
const tizenSubs = (await movie()).subtitleStreams
assert.equal(tizenSubs[0].isEmbeddedNative, false)
// The server's cues come first even here, since AVPlay's have no offset and can't be the second subtitle.
assert.equal(tizenSubs[1].isEmbeddedNative, false)
assert.deepEqual(tizenSubs.map((x) => x.isFileSrt), [false, true, false])
state.source = { SupportsTranscoding: false, MediaStreams: [
  { Type: 'Video', Index: 0, Codec: 'hevc' },
  { Type: 'Subtitle', Index: 1, Codec: 'subrip', DeliveryMethod: 'Embed' },
  { Type: 'Subtitle', Index: 2, Codec: 'subrip', DeliveryMethod: 'Encode' },
  { Type: 'Subtitle', Index: 3, Codec: 'ass', DeliveryMethod: 'Embed' },
] }
const embedded = (await movie()).subtitleStreams
assert.deepEqual(embedded.map((x) => [x.isFileSrt, x.isEmbeddedNative]), [[true, false], [false, false], [false, false]])
// AVPlay never lists an ASS track, so waiting on it would end in plain words instead of libass.
assert.ok(embedded[2].isAss && embedded[2].fileText)
state.source = {
  DefaultAudioStreamIndex: 1, SupportsTranscoding: false, MediaStreams: [
    { Type: 'Video', Index: 0, Codec: 'hevc' },
    { Type: 'Audio', Index: 1, Language: 'eng', Codec: 'truehd', Channels: 8 },
    { Type: 'Audio', Index: 2, Language: 'eng', Codec: 'eac3', Channels: 6 },
  ],
}
const alt = await movie()
assert.equal(alt.playMethod, 'DirectPlay')
assert.equal(alt.selectedAudioStreamIndex, 2)
assert.equal(alt.defaultAudioStreamIndex, 1)
await assert.rejects(movie({ directRefused: true }), /No playback URL/)
delete state.source
state.tizen = false
assert.match(pgs.deliveryUrl, /Stream\.sup/)
state.canReadPgs = false
assert.equal((await movie()).subtitleStreams.find((x) => x.index === 3).inBand, null)
state.container = 'ts'

// Text subtitles come from the server's .js conversion. An Emby-compatible server that sends the file as
// it is, or can't convert at all, still gets its cues read from the SRT.
state.type = 'emby'
state.streams = []
await movie()
const SRT = '1\n00:00:40,416 --> 00:00:41,584\n<i>Hello</i>\n'
const cue = [{ StartPositionTicks: 404160000, EndPositionTicks: 415840000, Text: 'Hello' }]
const realFetch = globalThis.fetch
const served = (routes) => {
  const asked = []
  globalThis.fetch = async (url) => {
    const name = new URL(url).pathname.split('/').pop()
    asked.push(name)
    const body = routes[name]
    const status = typeof body === 'number' ? body : body == null ? 404 : 200
    return { ok: status === 200, status, text: async () => body, json: async () => JSON.parse(body) }
  }
  return asked
}
const subs = () => playback.fetchSubtitleData({ index: 3, isTextBased: true })
let asked = served({ 'Stream.js': JSON.stringify({ TrackEvents: cue }) })
assert.deepEqual((await subs()).TrackEvents, cue)
assert.deepEqual(asked, ['Stream.js'])
asked = served({ 'Stream.js': SRT })
assert.deepEqual((await subs()).TrackEvents, cue)
assert.deepEqual(asked, ['Stream.js'])
// Captured response format on BU8000: text/srt; charset=utf-8, with a UTF-16 BOM.
for (const bigEndian of [false, true]) {
  const data = Buffer.from('\uFEFF' + SRT.replace('Hello', '中文字幕'), 'utf16le')
  if (bigEndian) data.swap16()
  globalThis.fetch = async () => new Response(data, { headers: { 'Content-Type': 'text/srt; charset=utf-8' } })
  assert.deepEqual((await subs()).TrackEvents, [{ ...cue[0], Text: '中文字幕' }])
}
asked = served({ 'Stream.srt': SRT })
assert.deepEqual((await subs()).TrackEvents, cue)
assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
asked = served({ 'Stream.js': JSON.stringify({ Error: 'no' }), 'Stream.srt': SRT })
assert.deepEqual((await subs()).TrackEvents, cue)
assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
// An empty cue list from .js tries the file, and is kept when the file has no cues either.
asked = served({ 'Stream.js': JSON.stringify({ TrackEvents: [] }), 'Stream.srt': SRT })
assert.deepEqual((await subs()).TrackEvents, cue)
assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
asked = served({ 'Stream.js': JSON.stringify({ TrackEvents: [] }), 'Stream.srt': '' })
assert.deepEqual((await subs()).TrackEvents, [])
assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
// Nothing to show is a failure, so the player can say so or draw the track from the file.
const error = console.error
console.error = () => {}
try {
  served({})
  assert.equal(await subs(), null)
  served({ 'Stream.srt': '<html>error</html>' })
  assert.equal(await subs(), null)
  // A server that failed to extract the track isn't asked to do it again.
  asked = served({ 'Stream.js': 500, 'Stream.srt': SRT })
  assert.equal(await subs(), null)
  assert.deepEqual(asked, ['Stream.js'])
  // An external file needs no extraction when conversion fails.
  asked = served({ 'Stream.js': 500, 'Stream.srt': SRT })
  assert.deepEqual((await playback.fetchSubtitleData({ index: 3, isTextBased: true, isExternal: true })).TrackEvents, cue)
  assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
  // A proxy's 502 or a 501 for the .js conversion still leaves the file itself.
  asked = served({ 'Stream.js': 502, 'Stream.srt': SRT })
  assert.deepEqual((await subs()).TrackEvents, cue)
  assert.deepEqual(asked, ['Stream.js', 'Stream.srt'])
} finally {
  console.error = error
  globalThis.fetch = realFetch
}

console.log('playback.check: ok')
