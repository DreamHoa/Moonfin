// Self-check for videoEngine.js with the hosts faked: Samsung's AVPlay object behind the real Tizen
// wrapper, and a <video> element with webOS's audioTracks. The services it calls are stubs that
// record what they were asked.
//   node --conditions=browser src/state/videoEngine.check.mjs
import assert from 'node:assert/strict'
import { closestCue } from '../platform/tizen/seekReader.js'
import { registerHooks } from 'node:module'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const src = join(dirname(fileURLToPath(import.meta.url)), '..')
const STUBS = {
  'platform/tizen/rangeRelay.js': `export const startRangeRelay = (...args) => globalThis.__relay(...args)`,
  'platform.js': `export const getPlatform = () => globalThis.__platform
    export const isVega = () => !!globalThis.__vega`,
  'services/video.js': `const log = (globalThis.__svc = [])
    export const initVideo = async () => {}
    export const initPlayerPlatform = async () => false
    export const getSharedVideoElement = () => globalThis.__video
    export const cleanupVideoElement = async (v) => { log.push(['cleanup']) }
    export const keepScreenOn = (on) => log.push(['screen', on])
    export const chooseHostReader = () => {}
    export const setDisplayWindow = (rect) => log.push(['window', rect])
    export const waitForDecoderRelease = async () => log.push(['decoder'])
    export const resumesAfterFirstFrame = () => !!globalThis.__afterFrame
    export const showHostSubtitle = (video, index) => (log.push(['host', index]), true)
    export const isAudioStreamPlayable = (stream) => stream.Codec !== 'truehd'`,
  'services/playback.js': `export const getCurrentSession = () => ({ capabilities: { screenWidth: 3840, screenHeight: 2160 } })`,
  'services/systemVolume.js': `export const getVolumeState = async () => null
    export const setMuted = async () => true`,
  'platform/tizen/deviceProfile.js': `export const detectTizenVersion = () => globalThis.__tizenVersion || 8`,
  'services/serverLogger.js': `const logged = (message) => (globalThis.__logged ||= []).push(message)
    export default { LOG_CATEGORIES: {}, playback: logged, warn: (category, message) => logged(message), error: (category, message) => logged(message) }`,
}
registerHooks({
  resolve(spec, ctx, next) {
    if (spec.startsWith('@moonfin/app/src/')) spec = pathToFileURL(join(src, spec.slice('@moonfin/app/src/'.length))).href
    if ((spec.startsWith('.') || spec.startsWith('file:')) && !/\.(m?js|json)$/.test(spec)) spec += '.js'
    if (spec === 'hls.js') return { url: 'stub:hls', shortCircuit: true }
    return next(spec, ctx)
  },
  load(url, ctx, next) {
    if (url === 'stub:hls') return { format: 'module', shortCircuit: true, source: 'export default { isSupported: () => false }' }
    const rel = url.startsWith('file:') ? fileURLToPath(url).slice(src.length + 1).replaceAll('\\', '/') : ''
    if (STUBS[rel]) return { format: 'module', shortCircuit: true, source: STUBS[rel] }
    return next(url, ctx)
  },
})

const wait = (ms) => new Promise((r) => setTimeout(r, ms))

// A page with no DOM to speak of: the engine only places nodes and sets styles.
const node = () => ({ style: {}, parentNode: null, firstChild: null })
globalThis.window = globalThis
globalThis.innerWidth = 1920
globalThis.innerHeight = 1080
globalThis.devicePixelRatio = 2
globalThis.screen = { width: 3840, height: 2160 }
globalThis.addEventListener = () => {}
globalThis.removeEventListener = () => {}
globalThis.document = {
  getElementById: () => null,
  createElement: () => node(),
  body: { firstChild: null, insertBefore: (n) => (n.parentNode = globalThis.document.body) },
}
Object.defineProperty(globalThis, 'navigator', { value: { userAgent: 'Mozilla/5.0 (SMART-TV; Linux; Tizen 8.0)' }, configurable: true })
globalThis.tizen = {}
globalThis.fetch = async () => ({ ok: true, text: async () => '#EXTM3U\n' })

// Samsung's AVPlay as the wrapper drives it: a state machine and a log of calls.
const makeAvplay = ({ failPrepare = false, tracks, current } = {}) => {
  const calls = []
  let state = 'NONE'
  let listener = null
  const av = {
    calls,
    get listener() {
      return listener
    },
    setState: (s) => (state = s),
    open: (u) => {
      calls.push(['open', u])
      state = 'IDLE'
    },
    getState: () => state,
    setDisplayMethod: (m) => calls.push(['method', m]),
    setDisplayRect: (x, y, w, h) => calls.push(['rect', x, y, w, h]),
    setBufferingParam: () => {},
    setTimeoutForBuffering: () => {},
    setStreamingProperty: (k, v) => calls.push(['prop', k, v]),
    seekTo: (ms, ok) => {
      calls.push(['seek', ms, state])
      ok && setTimeout(ok, 0)
    },
    setListener: (l) => (listener = l),
    prepareAsync: (ok, fail) => {
      calls.push(['prepare'])
      setTimeout(() => {
        if (failPrepare) return fail(new Error('PLAYER_ERROR_NOT_SUPPORTED_FILE'))
        state = 'READY'
        ok()
      }, 0)
    },
    play: () => {
      calls.push(['play'])
      state = 'PLAYING'
    },
    pause: () => {
      calls.push(['pause'])
      state = 'PAUSED'
    },
    stop: () => {
      calls.push(['stop'])
      state = 'IDLE'
    },
    close: () => {
      calls.push(['close'])
      state = 'NONE'
    },
    suspend: () => calls.push(['suspend']),
    getDuration: () => 5400000,
    getCurrentTime: () => 0,
    getTotalTrackInfo: () => tracks || [],
    getCurrentStreamInfo: () => current || [],
    setSelectTrack: (type, i) => calls.push(['select', type, i]),
    setSilentSubtitle: (on) => calls.push(['silent', on]),
  }
  return av
}

const engine = await import('./videoEngine.js')
const events = []
for (const name of ['playing', 'paused', 'time', 'ended', 'error', 'cue', 'subFallback', 'audioMismatch', 'serverSeek', 'duration', 'held', 'frame', 'slowDirect', 'relayFallback']) {
  engine.on(name, (d) => events.push([name, d]))
}
const named = (n) => events.filter((e) => e[0] === n)

// Tizen: direct play with a picked audio track and an embedded text subtitle.
globalThis.__platform = 'tizen'
{
  let starts = 0, closes = 0, target, failRead
  const opts = { url: 'https://example.invalid/file', serverType: 'emby', playMethod: 'DirectPlay',
    mediaSource: { Container: 'mkv', Size: 80000000, MediaStreams: [{ Type: 'Video' }] },
    rangeMode: 'three', rangeSeek: at => { target = at } }
  const modes = []
  globalThis.__relay = (_url, _size, failed, mode) => {
    failRead = failed
    modes.push(mode)
    starts++
    return { url: 'http://127.0.0.1:12345/local', close: () => closes++,
      seek: async (ms, jump) => {
        if (ms < 2000) return false
        await jump(ms - 1)
        return true
      } }
  }
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  for (const changes of [{ rangeMode: 'native' }, { rangeMode: 'unknown' }, { rangeSeek: null },
    { isLive: true }, { hold: true }, { serverType: 'jellyfin' },
    { playMethod: 'DirectStream' }, { nativeSub: { stream: {}, streams: [] } },
    { mediaSource: { ...opts.mediaSource, Container: 'mp4' } }]) {
    await engine.open({ ...opts, ...changes })
    assert.equal(av.calls.filter(c => c[0] === 'open').at(-1)[1], opts.url)
    await engine.stop()
  }
  assert.equal(starts, 0)
  await engine.open(opts)
  assert.equal(av.calls.filter(c => c[0] === 'open').at(-1)[1], 'http://127.0.0.1:12345/local')
  await engine.seek(120)
  assert.equal(target, 120)
  assert.ok(!av.calls.some(c => c[0] === 'seek' && c[1] === 120000))
  assert.equal(await engine.seekInRelay(120), true)
  assert.ok(av.calls.some(c => c[0] === 'seek' && c[1] === 119999))
  assert.equal(await engine.seekInRelay(1), false)
  // BU8000 reports completion just after a connection error, while recovery is still pending.
  const old = av.listener
  old.oncurrentplaytime(1945184)
  old.onerror('PLAYER_ERROR_CONNECTION_FAILED')
  old.onstreamcompleted()
  failRead()
  old.oncurrentplaytime(0)
  assert.equal(named('ended').length, 0, 'a failed stream cannot also finish the item')
  assert.equal(engine.hasEnded(), false)
  assert.equal(named('error').length, 1, 'the worker and AVPlay share one failure')
  assert.equal(engine.currentTime(), 1945.184)
  await engine.stop()
  assert.equal(closes, 1)
  const prepare = av.prepareAsync
  av.prepareAsync = (_, fail) => { av.prepareAsync = prepare; fail(Error('unsupported')) }
  await engine.open(opts)
  assert.equal(av.calls.filter(c => c[0] === 'open').at(-1)[1], opts.url)
  assert.equal(starts, 2)
  assert.equal(closes, 2)
  await engine.stop()
  for (const rangeMode of ['split', 'two']) {
    await engine.open({ ...opts, rangeMode })
    await engine.stop()
  }
  assert.deepEqual(modes, ['three', 'three', 'split', 'two'])
  const originalRelay = globalThis.__relay
  globalThis.__relay = (url, size, fail, mode, speed) => ({
    url: 'http://127.0.0.1:12345/speed', speed: speed.rate, close() {},
    near: ms => closestCue([320391, 330620, 335651, 345887].map(ms => ({ ms })), ms)?.ms ?? null,
  })
  for (const rate of [1.25, 1.5, 2]) {
    await engine.open({ ...opts, startSeconds: 90, speed: { ordinal: 0, rate } })
    assert.equal(engine.playbackRate(), rate)
    assert.equal(engine.duration(), 5400 * rate)
    assert.deepEqual(av.calls.filter(c => c[0] === 'seek').at(-1), ['seek', 90000 / rate, 'IDLE'])
    av.listener.oncurrentplaytime(90000 / rate + 2000)
    assert.equal(engine.currentTime(), 90 + 2 * rate, 'subtitle and progress clock remain in title seconds')
    // From the TV: +10 s from the keyframe at 335.651 played from 335.651 again, with the next one at 345.887.
    const to = engine.reopenTarget(345.651)
    assert.equal(engine.reopenTarget(338.384), 338.384, 'the keyframe before is where AVPlay goes anyway')
    assert.equal(engine.reopenTarget(341), 341, 'no keyframe close enough')
    await engine.open({ ...opts, startSeconds: to, speed: { ordinal: 0, rate } })
    const sent = av.calls.filter(c => c[0] === 'seek').at(-1)[1]
    // The file's own clock runs on whole nanoseconds per tick.
    assert.ok(sent >= 345887 * Math.round(1000000 / rate) / 1000000, 'at or after the keyframe in the sped up file')
    assert.ok(sent * rate < 345887 + 42, 'and not past the frame after it')
    await engine.stop()
  }
  globalThis.__relay = originalRelay
  const buffers = []
  av.setBufferingParam = (_, unit, seconds) => buffers.push(seconds)
  av.calls.length = 0
  av.getCurrentTime = () => 56199
  const ticks = named('time').length
  await engine.open({ ...opts, startSeconds: 60, pausedReload: true })
  assert.equal(engine.playbackRate(), 1)
  assert.equal(engine.duration(), 5400)
  assert.equal(named('held').at(-1)[1], 56.199, 'paused subtitles follow the prepared frame')
  assert.equal(named('time').length, ticks, 'preparing a frame does not advance playback')
  old.onstreamcompleted()
  av.listener.onstreamcompleted()
  assert.equal(engine.hasEnded(), false)
  assert.deepEqual(buffers, [10, 8])
  assert.equal(modes.at(-1), 'three')
  assert.equal(av.calls[0][1], 'http://127.0.0.1:12345/local')
  assert.ok(engine.isPaused())
  assert.ok(!av.calls.some(c => c[0] === 'play'))
  engine.play()
  assert.ok(!engine.isPaused())
  av.listener.onstreamcompleted()
  av.listener.onstreamcompleted()
  av.listener.onerror('PLAYER_ERROR_CONNECTION_FAILED')
  assert.equal(named('ended').length, 1)
  assert.equal(named('error').length, 1)
  await engine.stop()
  av.getCurrentTime = () => 0
  await engine.open({ ...opts, startSeconds: 60, pausedReload: true })
  assert.equal(named('held').at(-1)[1], 60, 'an unready clock should not show subtitles from the start')
  failRead()
  av.listener.onerror('PLAYER_ERROR_CONNECTION_FAILED')
  av.listener.onstreamcompleted()
  assert.equal(named('error').length, 2)
  assert.equal(named('error').at(-1)[1].relay, true)
  assert.equal(named('ended').length, 1)
  await engine.stop()
  const beforeExit = closes
  let finish
  const waiting = new Promise(resolve => { globalThis.__relay = () => new Promise(done => { finish = done; resolve() }) })
  const opening = engine.open(opts)
  await waiting
  engine.release()
  finish({ close: () => closes++ })
  await opening
  assert.equal(closes, beforeExit + 1, 'late worker released after exit')
  await engine.stop()
  delete globalThis.__relay
  events.length = 0
}
{
  const tracks = [
    { type: 'VIDEO', index: 0 },
    { type: 'AUDIO', index: 1 },
    { type: 'AUDIO', index: 2 },
    { type: 'TEXT', index: 3 },
    { type: 'TEXT', index: 4 },
  ]
  const av = makeAvplay({ tracks, current: [{ type: 'AUDIO', index: 1 }] })
  globalThis.webapis = { avplay: av }
  const { canRenderEmbeddedPgsInBand } = await import('../platform/tizen/video.js')
  assert.equal(canRenderEmbeddedPgsInBand(), true)
  const stream = globalThis.ReadableStream
  try {
    globalThis.ReadableStream = undefined
    assert.equal(canRenderEmbeddedPgsInBand(), false)
  } finally {
    globalThis.ReadableStream = stream
  }
  const audioStreams = [
    { index: 1, codec: 'aac' },
    { index: 2, codec: 'ac3' },
  ]
  const subs = [
    { index: 3, isEmbeddedNative: true, isTextBased: true },
    { index: 4, isEmbeddedNative: true, isTextBased: true },
  ]
  engine.setZoom('fit', 2.4)
  await engine.open({
    url: 'http://s/v.mkv',
    playMethod: 'DirectPlay',
    mediaSource: { Bitrate: 8000000, MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] },
    startSeconds: 60,
    audio: { streamIndex: 2, audioStreams },
    nativeSub: { stream: subs[1], streams: subs },
  })
  const kinds = av.calls.map((c) => c[0])
  assert.deepEqual(kinds.slice(0, 4), ['open', 'method', 'rect', 'prop'], 'open, display, then the user agent')
  assert.deepEqual(av.calls[1], ['method', 'PLAYER_DISPLAY_MODE_FULL_SCREEN'], 'fit with a declared aspect gets a shaped box')
  assert.deepEqual(av.calls[2], ['rect', 0, 140, 1920, 800])
  assert.deepEqual(av.calls[3], ['prop', 'USER_AGENT', 'JellyfinTizenClient'])
  assert.equal(av.calls.some((c) => c[0] === 'prop' && c[1] === 'ADAPTIVE_INFO'), false, 'no adaptive info for a file')
  assert.equal(av.calls.filter((c) => c[0] === 'method').length, 2, 'the display goes on again after prepare')
  assert.ok(kinds.indexOf('prepare') < kinds.indexOf('play'))
  // A pending native subtitle starts from zero, so the resume goes after play rather than in IDLE.
  const seek = av.calls.find((c) => c[0] === 'seek')
  assert.deepEqual(seek, ['seek', 60000, 'PLAYING'])
  // The tracks go on once it plays: audio by AVPlay's own index, then the text track with the silent flag flipped.
  assert.deepEqual(
    av.calls.filter((c) => c[0] === 'select' || c[0] === 'silent'),
    [
      ['select', 'AUDIO', 2],
      ['select', 'TEXT', 4],
      ['silent', true],
      ['silent', false],
    ]
  )
  assert.equal(engine.nativeSubtitleOn(), true)
  assert.equal(named('playing').length, 0, 'playing waits for the time to move')
  // AVPlay's lines come through onsubtitlechange, cleaned, and go when their duration is up.
  av.listener.onsubtitlechange(30, 'Hello<br>there\r\u0000', 0)
  assert.deepEqual(named('cue').at(-1), ['cue', 'Hello\nthere'])
  av.listener.onsubtitlechange(0, 'ignored', 1)
  assert.equal(named('cue').length, 1, 'type 1 is not text')
  await wait(50)
  assert.deepEqual(named('cue').at(-1), ['cue', ''])
  // Time moving is what says it plays.
  av.listener.oncurrentplaytime(60000)
  av.listener.oncurrentplaytime(60500)
  assert.equal(named('playing').length, 1)
  assert.equal(engine.hasMoved(), true)
  assert.equal(engine.currentTime(), 60.5)
  // A seek's flush drops the native selection, and the post-seek hook puts it back.
  av.calls.length = 0
  await engine.seek(120)
  await wait(10)
  assert.deepEqual(av.calls.filter((c) => c[0] === 'select'), [['select', 'TEXT', 4]])
  // Audio switches in AVPlay, by its own index.
  av.calls.length = 0
  assert.equal(engine.switchAudio(1, audioStreams), true)
  assert.deepEqual(av.calls, [['select', 'AUDIO', 1]])
  // Errors while paused wait for the resume.
  engine.pause()
  av.listener.onerror('PLAYER_ERROR_CONNECTION_FAILED')
  av.listener.onstreamcompleted()
  assert.equal(engine.hasEnded(), false)
  assert.equal(named('error').length, 0)
  // The app going away suspends AVPlay.
  engine.play()
  const sus = engine.suspend()
  assert.equal(sus.wasPlaying, true)
  assert.equal(sus.suspended, true)
  assert.ok(av.calls.some((c) => c[0] === 'suspend'))
  // Nothing drawn natively: the firmware is kept from turning a track on by itself.
  engine.silenceNativeSubtitles()
  assert.deepEqual(av.calls.at(-1), ['silent', true])
  // AVPlay reports none of the playback stats.
  assert.equal(engine.playbackStats(), null)
  await engine.stop()
}

// Home can pause AVPlay before visibilitychange. It must not turn that into a viewer pause.
{
  const av = makeAvplay({ tracks: [{ type: 'TEXT', index: 3 }] })
  globalThis.webapis = { avplay: av }
  const stream = { index: 3, isEmbeddedNative: true, isTextBased: true }
  const opts = {
    url: 'http://s/v.mkv', serverType: 'emby', playMethod: 'DirectPlay',
    mediaSource: { Container: 'mkv', MediaStreams: [{ Type: 'Video' }] },
    nativeSub: { stream, streams: [stream] },
  }
  const start = async () => {
    await engine.open(opts)
    av.listener.oncurrentplaytime(627000)
    av.listener.oncurrentplaytime(628000)
  }
  await start()
  av.setState('PAUSED')
  av.calls.length = 0
  const home = engine.suspend()
  assert.equal(home.wasPlaying, true, 'a system pause should resume')
  assert.equal(home.resumeDirect, true)
  assert.equal(home.positionMs, 628000)
  assert.ok(!av.calls.some(([kind]) => kind === 'pause'))
  let manualPrepare
  av.restoreAsync = (url, ms, prepare, ok) => { manualPrepare = prepare; av.setState('READY'); ok() }
  assert.equal(await engine.restore(home), true)
  assert.equal(manualPrepare, false, 'the firmware must prepare the restored player')
  assert.equal(av.getState(), 'PLAYING')
  assert.equal(engine.isPaused(), false)
  assert.ok(av.calls.some(([kind, type]) => kind === 'select' && type === 'TEXT'))
  assert.ok(!av.calls.some(([kind]) => kind === 'open'))

  engine.pause()
  const paused = engine.suspend()
  assert.equal(paused.wasPlaying, false, 'a viewer pause should stay paused')
  assert.equal(paused.resumeDirect, true)
  av.calls.length = 0
  assert.equal(await engine.restore(paused), true)
  assert.equal(engine.isPaused(), true)
  assert.equal(av.getState(), 'READY')
  engine.play()
  assert.equal(av.getState(), 'PLAYING')
  assert.ok(av.calls.some(([kind, type]) => kind === 'select' && type === 'TEXT'))
  assert.ok(!av.calls.some(([kind]) => kind === 'open'))
  // Home again while the first restore is still under way.
  for (const state of ['IDLE', 'READY']) {
    await start()
    let late
    av.restoreAsync = (url, ms, prepare, ok) => { late = ok }
    const first = engine.restore(engine.suspend())
    av.setState(state)
    const again = engine.suspend()
    assert.equal(again.wasPlaying, true, 'the pause was made by Home, not by the viewer')
    late()
    assert.equal(await first, null)
    // Back at last: it plays, and a pause by the viewer counts again after that.
    engine.play()
    av.listener.oncurrentplaytime(629000)
    engine.pause()
    assert.equal(engine.suspend().wasPlaying, false)
  }
  await start()
  const failed = engine.suspend()
  av.restoreAsync = (url, ms, prepare, ok, fail) => fail()
  assert.equal(await engine.restore(failed), false, 'let the page reopen when restore fails')
  await start()
  const rejected = engine.suspend()
  av.restoreAsync = (url, ms, prepare, ok) => { av.setState('READY'); ok() }
  const play = av.play
  av.play = () => { throw Error('decoder lost') }
  assert.equal(await engine.restore(rejected), false)
  assert.equal(engine.isPaused(), true, 'do not report playback on a rejected play')
  av.play = play
  await start()
  av.setState('IDLE')
  const lost = engine.suspend()
  assert.equal(lost.released, true)
  assert.equal(lost.wasPlaying, true)
  assert.equal(lost.suspended, false)
  await start()
  let finish
  av.restoreAsync = (url, ms, prepare, ok) => { finish = ok }
  const restoring = engine.restore(engine.suspend())
  await engine.stop()
  finish()
  assert.equal(await restoring, null, 'a late restore belongs to the retired stream')
  assert.equal(av.getState(), 'NONE')
  events.length = 0
}

// Tizen: a 4K HLS transcode on Tizen 4, resumed.
{
  globalThis.__tizenVersion = 4
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  events.length = 0
  engine.setZoom('fill', null)
  const opening = engine.open({
    url: 'http://s/master.m3u8',
    playMethod: 'Transcode',
    mediaSource: { Bitrate: 40000000, MediaStreams: [{ Type: 'Video', Width: 3840, Height: 2160 }] },
    startSeconds: 30,
  })
  await wait(20)
  // Play waits for the first buffer fill (3 s at most).
  assert.equal(av.calls.some((c) => c[0] === 'play'), false)
  av.listener.onbufferingcomplete()
  await opening
  assert.deepEqual(av.calls[1], ['method', 'PLAYER_DISPLAY_MODE_CROPPED_FULL'])
  assert.deepEqual(av.calls[2], ['rect', 0, 0, 1920, 1080])
  assert.ok(av.calls.some((c) => c[0] === 'prop' && c[1] === 'SET_MODE_4K' && c[2] === 'TRUE'))
  assert.ok(av.calls.some((c) => c[0] === 'prop' && c[1] === 'ADAPTIVE_INFO' && c[2] === 'FIXED_MAX_RESOLUTION=3840x2160|STARTBITRATE=HIGHEST|SKIPBITRATE=LOWEST'))
  // A fresh HLS transcode refuses seeks before it moves, so the resume waits 1.5 s after play.
  assert.equal(av.calls.some((c) => c[0] === 'seek'), false)
  await wait(1600)
  assert.deepEqual(av.calls.find((c) => c[0] === 'seek'), ['seek', 30000, 'PLAYING'])
  // Nothing native: silenced.
  assert.ok(av.calls.some((c) => c[0] === 'silent' && c[1] === true))
  await engine.stop()
  globalThis.__tizenVersion = 8
}

// Tizen: an embedded subtitle the viewer puts on while the stream waits for its first buffer stays on.
{
  const tracks = [
    { type: 'VIDEO', index: 0 },
    { type: 'TEXT', index: 1 },
  ]
  const av = makeAvplay({ tracks })
  globalThis.webapis = { avplay: av }
  const subs = [{ index: 3, isEmbeddedNative: true, isTextBased: true }]
  const opening = engine.open({
    url: 'http://s/master.m3u8',
    playMethod: 'Transcode',
    mediaSource: { Bitrate: 8000000, MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] },
  })
  await wait(20)
  assert.equal(engine.selectNativeSubtitle(subs[0], subs), true)
  av.listener.onbufferingcomplete()
  await opening
  assert.deepEqual(av.calls.filter((c) => c[0] === 'silent').at(-1), ['silent', false], 'not silenced after the open')
  assert.equal(engine.nativeSubtitleOn(), true)
  await engine.stop()
}

// Tizen: a stream AVPlay refuses at prepare rejects the open.
{
  globalThis.webapis = { avplay: makeAvplay({ failPrepare: true }) }
  await assert.rejects(engine.open({ url: 'http://s/v.avi', playMethod: 'DirectPlay', mediaSource: {} }))
  await engine.stop()
}

// Tizen: a Silo remux opened mid-title is on the title's timeline, and its seeks go back to Silo.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  events.length = 0
  await engine.open({
    url: 'http://silo/s.mp4',
    playMethod: 'DirectStream',
    mediaSource: { SiloTimelineOffsetTicks: 6000000000, SiloSeeksThroughServer: true, MediaStreams: [] },
    startSeconds: 700,
    runTimeSeconds: 5000,
  })
  assert.equal(engine.duration(), 5000, 'the title runtime stands')
  av.listener.oncurrentplaytime(100000)
  assert.equal(engine.currentTime(), 700)
  await engine.seek(900)
  assert.deepEqual(named('serverSeek').at(-1), ['serverSeek', 900])
  await engine.stop()
}

// Tizen: a start held for the group loads, says so, and plays only when told.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', mediaSource: {}, startSeconds: 30, hold: true })
  assert.equal(av.calls.some((c) => c[0] === 'play'), false, 'held')
  assert.equal(named('held').length, 1)
  assert.equal(named('held')[0][1], undefined, 'the group still owns its start position')
  assert.equal(engine.isPaused(), true)
  engine.play()
  assert.deepEqual(av.calls.filter((c) => c[0] === 'play'), [['play']])
  // Live HLS reports its rewindable range.
  av.getStreamingProperty = (k) => (k === 'GET_LIVE_DURATION' ? '1000|601000' : '')
  assert.deepEqual(engine.liveRange(), { start: 1, end: 601 })
  await engine.stop()
}

// Tizen: a seek AVPlay never answers is given up on after 10 s, so the seek and the pause queued behind it still go out.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', mediaSource: {} })
  globalThis.__logged = []
  const answering = av.seekTo
  av.seekTo = (ms) => av.calls.push(['seek', ms, 'unanswered'])
  const realSet = globalThis.setTimeout
  let giveUp = null
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 10000 ? (giveUp = fn) : realSet(fn, ms, ...rest))
  const first = engine.seek(620)
  globalThis.setTimeout = realSet
  av.seekTo = answering
  const next = engine.seek(660)
  engine.pause()
  const seeks = () => av.calls.filter((c) => c[0] === 'seek').map((c) => c[1])
  assert.deepEqual(seeks(), [620000], 'the next seek waits its turn')
  assert.equal(av.calls.some((c) => c[0] === 'pause'), false, 'so does the pause')
  assert.equal(typeof giveUp, 'function', 'the seek has a give-up timer')
  giveUp()
  await assert.rejects(first)
  await next
  assert.deepEqual(seeks(), [620000, 660000])
  assert.ok(av.calls.some((c) => c[0] === 'pause'))
  assert.deepEqual(globalThis.__logged, ['Playback: AVPlay never answered a seek'])
  await engine.stop()
}

// Tizen: a direct stream whose time sits still for 20 s while it plays is reported as a stall. Time moving or a pause
// starts the count over, and a live stream isn't watched.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  const realInterval = globalThis.setInterval
  const realNow = Date.now
  let tick = null
  globalThis.setInterval = (fn, ms) => (ms === 1000 ? ((tick = fn), 0) : realInterval(fn, ms))
  await engine.open({ url: 'http://s/live.ts', playMethod: 'DirectStream', mediaSource: {}, isLive: true })
  assert.equal(tick, null)
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', mediaSource: {} })
  globalThis.setInterval = realInterval
  const errors = named('error').length
  const after = (ms) => {
    Date.now = () => realNow() + ms
    tick()
  }
  av.listener.oncurrentplaytime(5000)
  after(0)
  after(19000)
  av.listener.oncurrentplaytime(5500)
  after(19000)
  after(38000)
  engine.pause()
  after(60000)
  engine.play()
  after(79000)
  assert.equal(named('error').length, errors)
  after(80000)
  Date.now = realNow
  assert.deepEqual(named('error').slice(errors), [['error', { code: null, message: 'stalled', kind: 'stall' }]])
  await engine.stop()
}

// A delayed callback alone must not replace a healthy Emby file with a transcode.
// A buffering timeout can signal complete without delivering another frame.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  const settings = []
  av.setBufferingParam = (option, unit, seconds) => settings.push(seconds)
  const realInterval = globalThis.setInterval
  const realNow = Date.now
  let now = realNow()
  let tick
  let nativeMs = 5000
  let reads = 0
  av.getCurrentTime = () => {
    reads++
    return nativeMs
  }
  const step = (seconds) => {
    for (let i = 0; i < seconds; i++) {
      now += 1000
      tick()
    }
  }
  const errors = named('error').length
  const opts = { url: 'http://s/v.mkv', playMethod: 'DirectPlay', mediaSource: { MediaStreams: [{ Type: 'Video' }] } }
  try {
    globalThis.setInterval = (fn, ms) => (ms === 1000 ? ((tick = fn), 0) : realInterval(fn, ms))
    Date.now = () => now
    await engine.open(opts)
    await engine.open({ ...opts, serverType: 'emby' })
    assert.deepEqual(settings, [6, 4, 10, 8])
    av.listener.oncurrentplaytime(5000)
    step(1)
    step(2)
    assert.equal(reads, 0)
    for (let i = 0; i < 30; i++) {
      nativeMs += 1000
      step(1)
    }
    assert.equal(engine.currentTime(), 35)
    assert.deepEqual(named('time').at(-1), ['time', 35])
    nativeMs = 0
    step(3)
    assert.equal(engine.currentTime(), 35)
    now += 60000
    step(1)
    assert.equal(named('error').length, errors, 'an unsampled gap is not a freeze')
    av.listener.onbufferingstart()
    step(8)
    av.listener.onbufferingcomplete()
    step(6)
    assert.equal(named('error').length, errors)
    step(1)
    assert.deepEqual(named('error').at(-1), ['error', { code: null, message: 'stalled', kind: 'stall', retryDirect: true }])

    await engine.open({ ...opts, serverType: 'emby' })
    assert.equal(engine.currentTime(), 0, 'a new title never inherits the previous time')
    av.listener.onbufferingstart()
    step(19)
    assert.equal(named('error').length, errors + 1)
    step(1)
    assert.deepEqual(named('error').at(-1), ['error', { code: null, message: 'stalled', kind: 'stall' }], 'startup still uses the original fallback')

    await engine.open({ ...opts, serverType: 'emby' })
    let land
    av.seekTo = (ms, ok) => (land = ok)
    const seek = engine.seek(62)
    const before = reads
    step(24)
    assert.equal(reads, before, 'no synchronous clock read while a seek is in flight')
    land()
    await seek
    step(19)
    assert.equal(named('error').length, errors + 2)
    av.listener.oncurrentplaytime(63000)
    step(1)
    step(20)
    assert.deepEqual(named('error').slice(errors + 2), [['error', { code: null, message: 'stalled', kind: 'stall' }]])
    // AVPlay starts to buffer just after its last time callback, between two checks, and reports the
    // buffer complete on its 8 s timeout with nothing delivered. The reopen has to survive that wherever
    // the checks fall.
    for (let phase = 0; phase < 1000; phase += 100) {
      const before = named('error').length
      nativeMs = 5000
      await engine.open({ ...opts, serverType: 'emby' })
      const from = now
      let failedAt = 0
      for (let t = 0; t <= 40000 && !failedAt; t += 100) {
        now = from + t
        if (t <= 10000 && t % 500 === 0) av.listener.oncurrentplaytime((nativeMs = 5000 + t))
        if (t === 10100) av.listener.onbufferingstart()
        if (t === 18100) av.listener.onbufferingcomplete()
        if (t % 1000 === phase) tick()
        if (named('error').length > before) failedAt = t
      }
      assert.equal(named('error').at(-1)[1].retryDirect, true, `reopened with the checks at ${phase} ms`)
      assert.ok(failedAt >= 25000 && failedAt <= 26000, `after 15 s, not ${failedAt}`)
      events.pop()
    }
    // A stopped picture leaves AVPlay's clock a little past the last callback. Reading that first step isn't
    // progress, so the buffering before it still leads to a reopen and not to a transcode.
    for (let phase = 0; phase < 1000; phase += 100) {
      const before = named('error').length
      nativeMs = 5000
      await engine.open({ ...opts, serverType: 'emby' })
      const from = now
      let failedAt = 0
      for (let t = 0; t <= 60000 && !failedAt; t += 100) {
        now = from + t
        if (t <= 10000) nativeMs = 5000 + t
        if (t <= 10000 && t % 500 === 200) av.listener.oncurrentplaytime(nativeMs)
        if (t === 10100) av.listener.onbufferingstart()
        if (t === 18100) av.listener.onbufferingcomplete()
        if (t % 1000 === phase) tick()
        if (named('error').length > before) failedAt = t
      }
      assert.equal(named('error').at(-1)[1].retryDirect, true, `reopened past the clock's last step with the checks at ${phase} ms`)
      assert.ok(failedAt <= 30000, `soon after 15 s, not ${failedAt}`)
      events.pop()
    }
    nativeMs = 63000
    const direct = { ...opts, serverType: 'emby', recoverSlow: true, mediaSource: { ...opts.mediaSource, Bitrate: 32000000 } }
    av.getStreamingProperty = () => '15800000'
    const runSlow = (count) => {
      for (let i = 0; i < count; i++) {
        nativeMs += 256
        av.listener.oncurrentplaytime(nativeMs)
        step(1)
      }
    }
    for (const variant of [{recoverSlow: false}, {serverType: 'jellyfin'}]) {
      await engine.open({ ...direct, ...variant })
      runSlow(30)
    }
    assert.equal(named('slowDirect').length, 0)
    await engine.open(direct)
    runSlow(9)
    engine.pause()
    step(2)
    engine.play()
    runSlow(9)
    assert.equal(named('slowDirect').length, 0)
    runSlow(30)
    assert.equal(named('slowDirect').length, 1)
    assert.equal(named('error').length, errors + 3, 'sustained slow progress is not a fatal error')

    // Only an explicit lack of transcoding replaces the unbuffered freeze policy.
    for (const TranscodingUrl of [undefined, '/transcode']) {
      await engine.open({ ...direct, mediaSource: { ...direct.mediaSource, SupportsTranscoding: false, TranscodingUrl } })
      const count = named('error').length
      av.listener.oncurrentplaytime(nativeMs)
      step(1)
      step(14)
      assert.equal(named('error').length, count)
      step(1)
      assert.equal(named('error').length, count + (TranscodingUrl ? 0 : 1))
      if (!TranscodingUrl) assert.equal(named('error').at(-1)[1].retryDirect, true)
    }
  } finally {
    Date.now = realNow
    globalThis.setInterval = realInterval
    await engine.stop()
  }
}

// Tizen: play and pause while a paused reopen still loads, where a paused seek landed, and AVPlay's own line
// when its stream goes.
{
  const tracks = [{ type: 'TEXT', index: 2 }]
  const sub = { index: 3, codec: 'subrip', isTextBased: true }
  const opts = { url: 'http://s/v.mkv', playMethod: 'DirectPlay', serverType: 'emby', startSeconds: 60,
    mediaSource: { MediaStreams: [{ Type: 'Video' }] } }
  const av = makeAvplay({ tracks })
  av.play = () => {
    if (av.getState() === 'IDLE') throw new Error('InvalidStateError')
    av.calls.push(['play'])
    av.setState('PLAYING')
  }
  let clock = 0
  av.getCurrentTime = () => clock
  globalThis.webapis = { avplay: av }
  events.length = 0
  const plays = () => av.calls.filter((c) => c[0] === 'play').length
  await engine.open({ ...opts, nativeSub: { stream: sub, streams: [sub] } })
  engine.pause()
  av.listener.onsubtitlechange('3000', 'line', 0)
  assert.deepEqual(named('cue').at(-1), ['cue', 'line'])
  av.calls.length = 0
  let opening = engine.open({ ...opts, pausedReload: true })
  assert.deepEqual(named('cue').at(-1), ['cue', ''], 'the old stream\'s line goes with it')
  await wait(0)
  engine.play()
  assert.equal(engine.isPaused(), false)
  const held = named('held').length
  await opening
  assert.equal(plays(), 1, 'a play pressed while the file opens is kept')
  assert.equal(named('held').length, held)
  assert.equal(av.getState(), 'PLAYING')

  engine.pause()
  av.calls.length = 0
  opening = engine.open({ ...opts, pausedReload: true })
  await wait(0)
  engine.play()
  engine.pause()
  assert.equal(engine.isPaused(), true)
  await opening
  assert.equal(plays(), 0, 'the last of the two presses counts')
  assert.equal(named('held').length, held + 1)
  engine.play()
  assert.equal(plays(), 1)

  // The original address taking over from a failed local read keeps the press as well.
  engine.pause()
  av.calls.length = 0
  globalThis.__relay = () => ({ url: 'http://127.0.0.1:12345/local', close() {} })
  const prepare = av.prepareAsync
  av.prepareAsync = (ok, no) => {
    av.prepareAsync = prepare
    setTimeout(() => {
      engine.play()
      no(new Error('PLAYER_ERROR_CONNECTION_FAILED'))
    }, 0)
  }
  await engine.open({ ...opts, mediaSource: { ...opts.mediaSource, Container: 'mkv', Size: 9 }, pausedReload: true, rangeMode: 'three', rangeSeek() {} })
  delete globalThis.__relay
  assert.deepEqual(av.calls.filter((c) => c[0] === 'open').map((c) => c[1]), ['http://127.0.0.1:12345/local', opts.url])
  assert.equal(plays(), 1)

  await engine.seek(90)
  assert.equal(named('frame').length, 0, 'time callbacks carry on by themselves while playing')
  engine.pause()
  clock = 118500
  await engine.seek(120)
  assert.deepEqual(named('frame'), [['frame', 118.5]])
  await engine.stop()
  events.length = 0
}

// Tizen: an embedded subtitle needs play before the seek to the resume point. Until that lands, the file's first
// moments aren't the viewer's position.
{
  const tracks = [{ type: 'TEXT', index: 2 }]
  const sub = { index: 3, codec: 'subrip', isTextBased: true }
  const opts = { url: 'http://s/v.mkv', playMethod: 'DirectPlay', startSeconds: 3600, nativeSub: { stream: sub, streams: [sub] },
    mediaSource: { MediaStreams: [{ Type: 'Video' }] } }
  const av = makeAvplay({ tracks })
  globalThis.webapis = { avplay: av }
  let answer
  const play = av.play
  let idlePosition = 0
  av.play = () => {
    play()
    av.listener.oncurrentplaytime(idlePosition)
    idlePosition = 0
  }
  av.seekTo = (ms, ok, fail) => {
    av.calls.push(['seek', ms, av.getState()])
    if (av.getState() === 'IDLE') idlePosition = ms
    answer = { ok, fail }
  }
  events.length = 0
  await engine.open(opts)
  av.listener.oncurrentplaytime(0)
  av.listener.oncurrentplaytime(400)
  assert.equal(engine.currentTime(), 3600)
  assert.deepEqual(named('time'), [])
  assert.equal(named('playing').length, 1, 'the picture still counts as started')
  answer.ok()
  await wait(0)
  av.listener.oncurrentplaytime(3600200)
  assert.deepEqual(named('time'), [['time', 3600.2]])

  // The viewer's own seek takes over from the start's.
  events.length = 0
  await engine.open(opts)
  const first = answer
  const own = engine.seek(1200)
  first.ok()
  await wait(0)
  av.listener.oncurrentplaytime(3600000)
  assert.equal(engine.currentTime(), 1200)
  answer.ok()
  await own
  av.listener.oncurrentplaytime(1200500)
  assert.equal(engine.currentTime(), 1200.5)

  // Even a repeat of the original target owns its answer. A stale failure must not reopen it.
  await engine.open(opts)
  const stale = answer
  av.calls.length = 0
  const repeat = engine.seek(3600)
  stale.fail(new Error('superseded'))
  await wait(0)
  av.listener.oncurrentplaytime(100)
  assert.equal(engine.currentTime(), 3600)
  assert.ok(!av.calls.some((c) => c[0] === 'open'))
  answer.ok()
  await repeat

  // A seek that fails opens the file at the position, and the player puts the subtitle on again.
  events.length = 0
  await engine.open(opts)
  av.calls.length = 0
  av.listener.oncurrentplaytime(300)
  answer.fail(new Error('PLAYER_ERROR_SEEK_FAILED'))
  await wait(20)
  const order = av.calls.filter((c) => ['open', 'seek', 'play'].includes(c[0])).map((c) => c[0] + (c[0] === 'seek' ? ` ${c[1]} ${c[2]}` : ''))
  assert.deepEqual(order, ['open', 'seek 3600000 IDLE', 'play'])
  assert.deepEqual(named('subFallback'), [['subFallback', sub]])
  assert.equal(engine.currentTime(), 3600)
  assert.equal(named('error').length, 0)

  // Both seeks fail. Don't publish the opening seconds over the last resume point.
  events.length = 0
  await engine.open(opts)
  const manual = engine.seek(1200)
  answer.fail(Error('resume failed'))
  await wait(0)
  answer.fail(Error('manual failed'))
  await manual
  assert.equal(engine.currentTime(), 3600)
  assert.ok(named('time').every(([, t]) => t === 3600))
  assert.deepEqual(named('subFallback'), [['subFallback', sub]])

  // The relay can fail during the recovery open. The final native attempt
  // still owes the player one notification, unless a newer open took over.
  const prepare = av.prepareAsync
  globalThis.__relay = () => ({ url: 'http://127.0.0.1:12345/local', close() {} })
  for (const fails of [false, true]) {
    events.length = 0
    await engine.open({ ...opts, serverType: 'emby', rangeMode: 'three', rangeSeek() {},
      mediaSource: { ...opts.mediaSource, Container: 'mkv' } })
    av.prepareAsync = (_, fail) => {
      if (!fails) av.prepareAsync = prepare
      fail(Error('prepare failed'))
    }
    answer.fail(Error('resume failed'))
    await wait(25)
    assert.equal(named('subFallback').length, fails ? 0 : 1)
    assert.equal(named('error').length, fails ? 1 : 0)
    av.prepareAsync = prepare
  }
  delete globalThis.__relay

  // Left meanwhile, nothing opens again.
  await engine.open(opts)
  av.calls.length = 0
  const late = answer
  await engine.stop()
  late.fail(new Error('late'))
  await wait(20)
  assert.ok(!av.calls.some((c) => c[0] === 'open'))
  events.length = 0
}

// Tizen: AVPlay can take the IDLE seek and turn it down later. The file then plays from its start, which must not
// become the viewer's place.
{
  const sub = { index: 3, codec: 'subrip', isTextBased: true }
  const opts = { url: 'http://s/v.mkv', serverType: 'emby', playMethod: 'DirectPlay', startSeconds: 3600,
    mediaSource: { Container: 'mkv', Size: 80000000, MediaStreams: [{ Type: 'Video' }] } }
  const av = makeAvplay({ tracks: [{ type: 'TEXT', index: 2 }] })
  globalThis.webapis = { avplay: av }
  let idle, answer
  av.seekTo = (ms, ok, fail) => {
    av.calls.push(['seek', ms, av.getState()])
    if (av.getState() === 'IDLE') idle = fail
    else answer = { ok, fail }
  }
  const at = (ms) => av.listener.oncurrentplaytime(ms)
  const seeks = () => av.calls.filter((c) => c[0] === 'seek').map((c) => `${c[1]} ${c[2]}`)
  const begin = async (more) => {
    events.length = av.calls.length = 0
    await engine.open({ ...opts, ...more })
  }
  const refuse = () => idle(Error('PLAYER_ERROR_SEEK_FAILED'))

  // Turned down before the clock moves, or after the first seconds were already reported.
  for (const late of [false, true]) {
    await begin()
    if (late) at(5000)
    refuse()
    at(0)
    at(5500)
    await wait(5)
    assert.deepEqual(seeks(), ['3600000 IDLE', '3600000 PLAYING'])
    at(6000)
    assert.equal(engine.currentTime(), 3600)
    assert.deepEqual(named('time').at(-1), late ? ['time', 3600] : undefined)
    answer.ok()
    await wait(0)
    at(3600500)
    assert.equal(engine.currentTime(), 3600.5)
    assert.equal(named('error').length, 0)
  }

  // A refusal reported for a seek that landed all the same, on a keyframe further ahead.
  await begin()
  refuse()
  at(3592000)
  await wait(5)
  assert.deepEqual(seeks(), ['3600000 IDLE'])
  assert.equal(engine.currentTime(), 3592)

  // The second seek fails too: the player hears of it with the resume point intact.
  await begin()
  refuse()
  at(5000)
  await wait(5)
  answer.fail(Error('PLAYER_ERROR_SEEK_FAILED'))
  await wait(5)
  at(8000)
  assert.equal(engine.currentTime(), 3600)
  assert.equal(named('error').length, 1)

  // The reopen without the native subtitle gets the same care, and still puts the subtitle back.
  await begin({ nativeSub: { stream: sub, streams: [sub] } })
  answer.fail(Error('PLAYER_ERROR_SEEK_FAILED'))
  await wait(20)
  refuse()
  at(5000)
  await wait(5)
  assert.deepEqual(seeks(), ['3600000 PLAYING', '3600000 IDLE', '3600000 PLAYING'])
  answer.ok()
  await wait(0)
  at(3600000)
  assert.equal(engine.currentTime(), 3600)
  assert.deepEqual(named('subFallback'), [['subFallback', sub]])

  // Held for a paused viewer, the check waits for play.
  await begin({ pausedReload: true })
  refuse()
  at(0)
  assert.ok(engine.isPaused())
  engine.play()
  at(400)
  await wait(5)
  assert.deepEqual(seeks(), ['3600000 IDLE', '3600000 PLAYING'])
  answer.ok()
  await wait(0)

  // The viewer's own seek wins over a refusal that comes later.
  await begin()
  const own = engine.seek(1200)
  answer.ok()
  await own
  refuse()
  at(1200500)
  await wait(5)
  assert.equal(engine.currentTime(), 1200.5)
  assert.deepEqual(seeks(), ['3600000 IDLE', '1200000 PLAYING'])

  // Seeking the local stream while it plays can block, so the original address opens at the position.
  globalThis.__relay = () => ({ url: 'http://127.0.0.1:12345/local', close() {} })
  // If a terminal event wins before the queued retry, the retry must not open another stream.
  for (const finish of ['onerror', 'onstreamcompleted']) {
    await begin({ rangeMode: 'three', rangeSeek() {} })
    refuse()
    at(5000)
    av.listener[finish]('PLAYER_ERROR_CONNECTION_FAILED')
    await wait(20)
    assert.equal(named('relayFallback').length, 0, finish)
    assert.equal(av.calls.filter(c => c[0] === 'open').length, 1)
  }
  await begin({ rangeMode: 'three', rangeSeek() {} })
  refuse()
  at(5000)
  await wait(20)
  delete globalThis.__relay
  assert.deepEqual(av.calls.filter((c) => c[0] === 'open').map((c) => c[1]), ['http://127.0.0.1:12345/local', opts.url])
  assert.deepEqual(seeks(), ['3600000 IDLE', '3600000 IDLE'])
  assert.equal(named('relayFallback').length, 1)
  assert.equal(engine.currentTime(), 3600)
  assert.equal(named('error').length, 0)

  // Left meanwhile, a late refusal does nothing.
  await begin()
  await engine.stop()
  refuse()
  await wait(5)
  assert.deepEqual(seeks(), ['3600000 IDLE'])
  events.length = 0
}

// Tizen: a buffer fill is reported as the first one, one after a seek, or a stall.
{
  const av = makeAvplay()
  globalThis.webapis = { avplay: av }
  globalThis.__logged = []
  const opening = engine.open({ url: 'http://s/master.m3u8', playMethod: 'DirectStream', mediaSource: {} })
  await wait(20)
  av.listener.onbufferingstart()
  av.listener.onbufferingcomplete()
  await opening
  await engine.seek(60)
  av.listener.onbufferingstart()
  av.listener.onbufferingcomplete()
  const realNow = Date.now
  Date.now = () => realNow() + 5000
  av.listener.onbufferingstart()
  av.listener.onbufferingcomplete()
  Date.now = realNow
  assert.deepEqual(globalThis.__logged, [
    'Playback: opening the stream',
    'Playback: stream prepared',
    'Playback: first buffer filled',
    'Playback: play issued',
    'Playback: buffered after a seek',
    'Playback: stalled to buffer',
  ])
  await engine.stop()
}

// Tizen: a play AVPlay takes but never starts on is an error after 20 s. One that starts isn't.
for (const starts of [false, true]) {
  const av = makeAvplay()
  if (!starts) av.play = () => av.calls.push(['play'])
  globalThis.webapis = { avplay: av }
  const realSet = globalThis.setTimeout
  let deadline = null
  globalThis.setTimeout = (fn, ms, ...rest) => (ms === 20000 ? ((deadline = fn), 0) : realSet(fn, ms, ...rest))
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', mediaSource: {} })
  globalThis.setTimeout = realSet
  const errors = named('error').length
  if (starts) {
    av.listener.oncurrentplaytime(0)
    av.listener.oncurrentplaytime(500)
  }
  deadline()
  assert.deepEqual(named('error').slice(errors), starts ? [] : [['error', { code: null, message: 'never started, AVPlay READY', kind: 'start' }]])
  await engine.stop()
}

// Tizen: a mustApply pick AVPlay hasn't paired by its 5 s deadline has the server send it, without guessing at AVPlay's
// own numbering. Any other pick keeps the old guess.
for (const mustApply of [true, false]) {
  // Three file tracks against AVPlay's two: the pick (stream 3) can't be paired, but AVPlay lists an index 3 of its own.
  const av = makeAvplay({ tracks: [{ type: 'VIDEO', index: 0 }, { type: 'AUDIO', index: 1 }, { type: 'AUDIO', index: 3 }], current: [{ type: 'AUDIO', index: 1 }] })
  globalThis.webapis = { avplay: av }
  events.length = 0
  await engine.open({
    url: 'http://s/v.mkv',
    playMethod: 'DirectPlay',
    mediaSource: { MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] },
    audio: { streamIndex: 3, audioStreams: [{ index: 1, codec: 'opus', isDefault: true }, { index: 2, codec: 'opus' }, { index: 3, codec: 'opus' }], mustApply },
  })
  await wait(10)
  const realNow = Date.now
  Date.now = () => realNow() + 6000
  try {
    av.listener.onbufferingcomplete()
  } finally {
    Date.now = realNow
  }
  assert.deepEqual(named('audioMismatch'), mustApply ? [['audioMismatch', 3]] : [])
  assert.deepEqual(av.calls.filter((c) => c[0] === 'select' && c[1] === 'AUDIO'), mustApply ? [] : [['select', 'AUDIO', 3]])
  await engine.stop()
}
// Tizen: a selection AVPlay keeps refusing counts as unapplied at the deadline too, so a mustApply pick goes to the server.
for (const mustApply of [true, false]) {
  const av = makeAvplay({ tracks: [{ type: 'VIDEO', index: 0 }, { type: 'AUDIO', index: 1 }, { type: 'AUDIO', index: 2 }], current: [{ type: 'AUDIO', index: 1 }] })
  av.setSelectTrack = () => { throw new Error('PLAYER_ERROR_INVALID_OPERATION') }
  globalThis.webapis = { avplay: av }
  events.length = 0
  await engine.open({
    url: 'http://s/v.mkv',
    playMethod: 'DirectPlay',
    mediaSource: { MediaStreams: [{ Type: 'Video', Width: 1920, Height: 1080 }] },
    audio: { streamIndex: 2, audioStreams: [{ index: 1, codec: 'opus', isDefault: true }, { index: 2, codec: 'opus' }], mustApply },
  })
  await wait(10)
  const realNow = Date.now
  Date.now = () => realNow() + 6000
  try {
    av.listener.onbufferingcomplete()
  } finally {
    Date.now = realNow
  }
  assert.deepEqual(named('audioMismatch'), mustApply ? [['audioMismatch', 2]] : [])
  await engine.stop()
}
// webOS: the <video> path.
globalThis.__platform = 'webos'
const makeVideo = (audioTracks) => {
  const listeners = {}
  const v = {
    style: {},
    parentNode: null,
    firstChild: null,
    currentTime: 0,
    duration: 3600,
    readyState: 4,
    paused: false,
    videoWidth: 1920,
    videoHeight: 1080,
    audioTracks,
    attrs: {},
    canPlayType: () => 'maybe',
    addEventListener: (n, fn) => (listeners[n] = (listeners[n] || []).concat(fn)),
    removeEventListener: (n, fn) => (listeners[n] = (listeners[n] || []).filter((f) => f !== fn)),
    removeAttribute: () => {},
    load: () => {},
    play: () => Promise.resolve(),
    pause: () => {},
    fire: (n) => (listeners[n] || []).slice().forEach((fn) => fn({ currentTarget: v })),
  }
  return v
}
{
  // The TV lists its tracks, and the picked Japanese one goes on at the first time update.
  const tracks = [
    { language: 'eng', enabled: true },
    { language: 'jpn', enabled: false },
  ]
  const v = makeVideo(tracks)
  globalThis.__video = v
  events.length = 0
  globalThis.__svc.length = 0
  await engine.open({
    url: 'http://s/v.mkv',
    playMethod: 'DirectPlay',
    mimeType: 'video/x-matroska',
    startSeconds: 100,
    audio: {
      streamIndex: 2,
      audioStreams: [
        { index: 1, language: 'eng', codec: 'aac' },
        { index: 2, language: 'jpn', codec: 'aac' },
      ],
    },
  })
  assert.equal(v.src, 'http://s/v.mkv#t=100')
  assert.ok(globalThis.__svc.some((c) => c[0] === 'decoder'), 'waits for the last decoder')
  // A set that ignored #t= is put there on the first time update, which isn't reported as the position.
  v.fire('timeupdate')
  assert.equal(v.currentTime, 100)
  assert.equal(named('time').length, 0)
  assert.deepEqual(
    tracks.map((t) => t.enabled),
    [false, true]
  )
  v.fire('timeupdate')
  v.currentTime = 100.5
  v.fire('timeupdate')
  assert.deepEqual(named('time').at(-1), ['time', 100.5])
  assert.equal(engine.hasMoved(), true)
  // Audio switches through audioTracks.
  assert.equal(
    engine.switchAudio(1, [
      { index: 1, language: 'eng', codec: 'aac' },
      { index: 2, language: 'jpn', codec: 'aac' },
    ]),
    true
  )
  assert.deepEqual(
    tracks.map((t) => t.enabled),
    [true, false]
  )
  // Stretch tells the TV the window, in the panel's pixels.
  globalThis.__svc.length = 0
  engine.setZoom('stretch', 16 / 9)
  const win = globalThis.__svc.find((c) => c[0] === 'window')[1]
  assert.equal(win.mode, 'stretch')
  assert.deepEqual([win.destX, win.destY, win.destWidth, win.destHeight], [0, 0, 3840, 2160])
  assert.equal(win.video, v)
  assert.deepEqual([v.style.width, v.style.height], ['1920px', '1080px'])
  // The Xbox console player's own subtitle.
  assert.equal(engine.showHostSubtitle(5), true)
  assert.deepEqual(globalThis.__svc.at(-1), ['host', 5])
  // A media error carries its code.
  v.error = { code: 3, message: 'DECODER_ERROR_NOT_SUPPORTED' }
  v.fire('error')
  assert.deepEqual(named('error').at(-1), ['error', { code: 3, message: 'DECODER_ERROR_NOT_SUPPORTED', kind: 'media' }])
  await engine.stop()
}
{
  // A list that can't be matched has the server send the track instead.
  const v = makeVideo([{ language: 'eng' }, { language: 'eng' }, { language: 'eng' }])
  globalThis.__video = v
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', audio: { streamIndex: 2, audioStreams: [{ index: 1, codec: 'aac' }, { index: 2, codec: 'aac' }] } })
  v.fire('timeupdate')
  assert.deepEqual(named('audioMismatch'), [['audioMismatch', 2]])
  await engine.stop()
}
// Silo sent the original file for a pick it trusted the player with (mustApply): a TV that lists no tracks, or one that
// isn't the pick, has the server send it. Any other pick keeps what the TV plays, as before.
const twoAac = [{ index: 1, language: 'jpn', codec: 'aac', isDefault: true }, { index: 2, language: 'eng', codec: 'aac' }]
for (const [tracks, mustApply, afterReload, mismatch] of [
  [undefined, true, false, true],
  [[{ language: 'jpn', enabled: true }], true, false, true],
  [undefined, false, false, false],
  [[{ language: 'jpn', enabled: true }], false, false, false],
  [undefined, true, true, false],
  [[], true, false, true],
]) {
  const v = makeVideo(tracks)
  globalThis.__video = v
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', audio: { streamIndex: 2, audioStreams: twoAac, mustApply, afterReload } })
  v.fire('timeupdate')
  if (tracks && mustApply) {
    // A listed but short list may still fill, so the server is asked only once it has had its few seconds.
    assert.deepEqual(named('audioMismatch'), [], JSON.stringify({ tracks, early: true }))
    const realNow = Date.now
    Date.now = () => realNow() + 3001
    try { v.fire('timeupdate') } finally { Date.now = realNow }
  }
  assert.deepEqual(named('audioMismatch'), mismatch ? [['audioMismatch', 2]] : [], JSON.stringify({ tracks, mustApply, afterReload }))
  await engine.stop()
}
{
  // A list that fills during the wait is paired as usual, with no server ask.
  const v = makeVideo([{ language: 'jpn', enabled: true }])
  globalThis.__video = v
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', audio: { streamIndex: 2, audioStreams: twoAac, mustApply: true } })
  v.fire('timeupdate')
  v.audioTracks.push({ language: 'eng', enabled: false })
  v.fire('timeupdate')
  assert.deepEqual(named('audioMismatch'), [])
  assert.equal(v.audioTracks[1].enabled, true)
  await engine.stop()
}
{
  // One listed track that is the pick (the TV left out a track it can't play) is put on.
  const v = makeVideo([{ language: 'eng', enabled: false }])
  globalThis.__video = v
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', audio: { streamIndex: 2, audioStreams: [{ index: 1, language: 'jpn', codec: 'truehd', isDefault: true }, { index: 2, language: 'eng', codec: 'aac' }], mustApply: true } })
  v.fire('timeupdate')
  assert.deepEqual(named('audioMismatch'), [])
  assert.equal(v.audioTracks[0].enabled, true)
  await engine.stop()
}
{
  // Where a seek before the first frame never lands, the file opens at its start and the resume waits for the frame.
  globalThis.__afterFrame = true
  const v = makeVideo()
  globalThis.__video = v
  await engine.open({ url: 'http://s/hevc.mp4', playMethod: 'DirectPlay', startSeconds: 50 })
  assert.equal(v.src, 'http://s/hevc.mp4')
  v.fire('loadeddata')
  assert.equal(v.currentTime, 50)
  globalThis.__afterFrame = false
  await engine.stop()
}
{
  // The playback stats: a stall once it plays is a rebuffer, but the first load and a seek, up to when it
  // plays again, aren't. The device's own player reports no bytes or buffer limit.
  const v = makeVideo()
  v.buffered = { length: 1, start: () => 0, end: () => 42 }
  globalThis.__video = v
  engine.resetPlaybackStats()
  await engine.open({ url: 'http://s/v.mp4', playMethod: 'DirectPlay' })
  v.fire('waiting')
  assert.equal(engine.playbackStats().rebuffers, 0)
  v.fire('playing')
  v.seeking = true
  v.currentTime = 12
  v.fire('seeking')
  v.fire('waiting')
  v.seeking = false
  v.fire('waiting')
  assert.equal(engine.playbackStats().rebuffers, 0)
  v.fire('playing')
  v.fire('waiting')
  assert.deepEqual(engine.playbackStats(), { bufferAhead: 30, bufferCeiling: null, bytes: null, rebuffers: 1 })
  engine.resetPlaybackStats()
  assert.equal(engine.playbackStats().rebuffers, 0)
  await engine.stop()
}
{
  // A held start loads without playing, draws its frame by seeking in place, and says so.
  const v = makeVideo()
  let plays = 0
  v.play = () => {
    plays++
    return Promise.resolve()
  }
  globalThis.__video = v
  events.length = 0
  await engine.open({ url: 'http://s/v.mkv', playMethod: 'DirectPlay', hold: true })
  assert.equal(plays, 0)
  assert.equal(v.autoplay, false)
  v.fire('loadedmetadata')
  assert.equal(plays, 0, 'loadedmetadata leaves a held start alone')
  v.currentTime = 12
  v.fire('loadeddata')
  assert.equal(named('held').length, 1)
  engine.play()
  assert.equal(plays, 1)
  // A seek resolves once it lands.
  let landed = false
  const seeking = engine.seek(40).then(() => (landed = true))
  await wait(5)
  assert.equal(v.currentTime, 40)
  assert.equal(landed, false)
  v.fire('seeked')
  await seeking
  assert.equal(landed, true)
  // The seekable range, and the dropped frame count.
  v.seekable = { length: 1, start: () => 5, end: () => 905 }
  assert.deepEqual(engine.liveRange(), { start: 5, end: 905 })
  v.getVideoPlaybackQuality = () => ({ droppedVideoFrames: 7 })
  assert.equal(engine.droppedFrames(), 7)
  await engine.stop()
}
{
  // Play during a seek waits for it to land (webOS's own player jumps a transcode to its end
  // otherwise), a pause meanwhile drops it, and the wait counts as playing.
  const v = makeVideo()
  let plays = 0
  v.play = () => {
    plays++
    return Promise.resolve()
  }
  globalThis.__video = v
  await engine.open({ url: 'http://s/master.m3u8', playMethod: 'Transcode', startSeconds: 4496 })
  plays = 0
  v.paused = true
  v.seeking = true
  engine.seek(4470)
  engine.play()
  assert.equal(plays, 0, 'no play mid-seek')
  assert.equal(engine.isPaused(), false)
  v.seeking = false
  v.fire('seeked')
  assert.equal(plays, 1, 'plays once the seek lands')
  v.seeking = true
  engine.play()
  engine.pause()
  v.seeking = false
  v.fire('seeked')
  assert.equal(plays, 1, 'a pause drops the waiting play')
  assert.equal(engine.isPaused(), true)
  await engine.stop()
}
{
  // A seek the element answers by jumping to its end opens the stream again at the target, and a
  // seek near the end that ends is left alone.
  const v = makeVideo()
  v.duration = 10709
  globalThis.__video = v
  await engine.open({ url: 'http://s/master.m3u8', mimeType: 'application/x-mpegURL', playMethod: 'Transcode', startSeconds: 4496 })
  assert.equal(v.src, 'http://s/master.m3u8#t=4496')
  v.fire('timeupdate')
  events.length = 0
  engine.seek(4470)
  v.currentTime = 10709
  v.fire('timeupdate')
  await wait(5)
  assert.equal(v.src, 'http://s/master.m3u8#t=4470', 'opened again at the target')
  assert.equal(named('time').length, 0, 'the end never goes out as the position')
  v.currentTime = 4470
  v.fire('timeupdate')
  // The stalled element may send no time update at all, so the end is looked for on a timer too.
  engine.seek(4440)
  v.currentTime = 10709
  await wait(700)
  assert.equal(v.src, 'http://s/master.m3u8#t=4440', 'found on the timer')
  v.currentTime = 4440
  v.fire('timeupdate')
  engine.seek(10705)
  v.currentTime = 10709
  v.fire('ended')
  assert.equal(engine.hasEnded(), true)
  await engine.stop()
}
console.log('videoEngine ok')
process.exit(0)
