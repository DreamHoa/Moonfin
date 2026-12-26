// One playback interface over the platforms' video paths. webOS, Fire TV and Xbox play through the
// shared <video> element under the transparent canvas, natively or through hls.js. Tizen plays
// through AVPlay, which draws on a hardware plane under the page. Both report time in seconds, on
// the title's timeline: a Silo remux opened mid-title counts from where it starts.
import { getPlatform, isVega } from '../platform.js'
import {
  initVideo,
  getSharedVideoElement,
  cleanupVideoElement,
  initPlayerPlatform,
  keepScreenOn,
  chooseHostReader,
  setDisplayWindow,
  waitForDecoderRelease,
  resumesAfterFirstFrame,
  showHostSubtitle as hostSubtitle,
  isAudioStreamPlayable,
} from '../services/video.js'
import { getCurrentSession } from '../services/playback.js'
import serverLogger from '../services/serverLogger.js'
import { journal } from './playbackJournal.js'
import { slowDirectPlay } from './slowDirectPlay.js'
import { getVolumeState, setMuted as setSystemMuted } from '../services/systemVolume.js'
import { getZoomDisplayRect, matchDecodedOrientation } from '../pages/Player/aspectRatioUtils.js'
import { createHls } from '../pages/Player/hlsSetup.js'
import { copyBufferSeconds } from '../pages/Player/copyBuffer.js'
import { copyReaches } from '../pages/Player/copySeek.js'
import { bufferedAheadSeconds } from '../utils/syncStarve.js'
import { matchAudioTrack } from '../pages/Player/webosTrackUtils.js'
import { panelRect, zoomWindow } from '../pages/Player/zoomWindow.js'
import { avplaySubtitleText } from '../utils/subtitleText.js'
import { isPlexUrl } from '../utils/plexUrls.js'
import { describeAvplayTracks, describeSubtitleStream } from '../pages/Player/playbackLog.js'

const listeners = {}
const emit = (name, data) => (listeners[name] || []).forEach((fn) => fn(data))

export const on = (name, fn) => {
  ;(listeners[name] = listeners[name] || []).push(fn)
  return () => {
    listeners[name] = (listeners[name] || []).filter((f) => f !== fn)
  }
}

// A start that shows nothing for this long is an error, and the fallbacks take it from there.
const START_TIMEOUT_MS = 120000
// AVPlay says PLAYING as soon as play is issued, so a position that moved is the proof, with this
// as the backstop for a stream whose position sits still.
const SETTLE_MS = 2000
const RESUME_CHECK_MS = 5000
const MUST_APPLY_LIST_MS = 3000
const AVPLAY_SCREEN = { width: 1920, height: 1080 }

let mode = null
let video = null
let hls = null
let hlsStarted = () => true
// What the playback stats overlay reads: stalls since the title started, and the bytes hls.js has
// loaded. A fragment's stats.loaded grows as its bytes arrive, so the count moves while it loads.
let rebuffers = 0
let playedSinceSeek = false
let loadedBytes = 0
let loadingFrags = []
let tz = null
let tzTracks = null
let avPaused = false
let relay = null
let relaySeeking = false
const closeRelay = () => {
  relaySeeking = false
  relay?.close()
  relay = null
}
let recording = null
const finishRecording = () => {
  recording?.stop()
  recording = null
}
let avTime = 0
// A token, not a time: a viewer can seek to the very same position while resume is pending.
let startSeek = null
let avDuration = 0
let ended = false
// Each open counts up, so a listener or timer left from the last stream does nothing.
let gen = 0
let suspension = 0
// The open stream: where it starts in the title, whether its seeks go back to Silo, the title's length.
let line = { offset: 0, viaServer: false, runTime: 0, isLive: false, url: '' }
let moved = false
let lastTick = null
let resumeAt = 0
let timedOut = false
let lastError = null
let pendingAudio = null
let screenOn = false
let zoom = { mode: 'fit', aspect: null }
let timers = []
// A stream opened for a group that hasn't started yet: it loads and stops on its first frame until
// play(). Tizen keeps what play has to do once it comes.
let holding = false
let heldPlay = null
// A viewer's paused reopen that AVPlay can't take a play or pause for yet.
let pausedOpening = false
let serverSeekFn = null
let lastOpts = null
// webOS's own player sometimes answers a seek in a transcode by putting its clock on the stream's
// end and stopping there, more often right after a pause. A seek's target is kept for a while, and
// a stream that lands on its end instead opens again at the target, as a resume opens it. It's
// looked for on a timer too, since the stalled element can go on without a time update until the
// next key.
const SEEK_WATCH_MS = 15000
let seekWatch = null
const landedOnEnd = (t) => {
  const d = video.duration
  return !!seekWatch && Date.now() < seekWatch.until && d > 0 && isFinite(d) && t >= d - 1 && seekWatch.to - line.offset < d - 10
}
const reopenAtTarget = () => {
  const to = seekWatch.to
  seekWatch = null
  open({ ...lastOpts, startSeconds: to, startDelayMs: 0, hold: false, pausedReload: false }).catch(() => {})
}
const watchEnd = () => {
  if (!seekWatch || mode !== 'video' || !video) return
  if (landedOnEnd(video.currentTime)) return reopenAtTarget()
  if (Date.now() < seekWatch.until) later(watchEnd, 500)
  else seekWatch = null
}

const isTizen = () => getPlatform() === 'tizen'
const later = (fn, ms) => {
  const id = setTimeout(fn, ms)
  timers.push(id)
  return id
}
const clearTimers = () => {
  timers.forEach((id) => clearTimeout(id))
  timers = []
}
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

const screen = (onNow) => {
  if (onNow === screenOn) return
  screenOn = onNow
  keepScreenOn(onNow)
}
const playing = () => {
  screen(true)
  emit('playing')
}
const paused = () => {
  screen(false)
  emit('paused')
}

const layerApp = () => {
  const app = document.getElementById('app')
  if (app) {
    app.style.position = 'absolute'
    app.style.left = '0'
    app.style.top = '0'
    app.style.zIndex = '1'
  }
}

// The video element sits under the canvas, which only shows it where its pixels are clear.
const mountVideo = () => {
  video = getSharedVideoElement()
  if (!video.parentNode) document.body.insertBefore(video, document.body.firstChild)
  video.style.zIndex = '0'
  layerApp()
  return video
}

let subCanvas = null

// The canvas ASS and PGS tracks draw on. It shares the video's layer and comes after it in the
// page, so it paints over the video and under the app. AVPlay draws below the whole page.
export const subtitleCanvas = () => {
  if (!subCanvas) {
    subCanvas = document.createElement('canvas')
    const st = subCanvas.style
    st.position = 'absolute'
    st.left = '0'
    st.top = '0'
    st.width = '100%'
    st.height = '100%'
    st.zIndex = '0'
    st.pointerEvents = 'none'
  }
  if (!subCanvas.parentNode) {
    const after = video && video.parentNode === document.body ? video.nextSibling : document.body.firstChild
    document.body.insertBefore(subCanvas, after)
  }
  layerApp()
  placeSubtitleCanvas()
  return subCanvas
}

const removeSubtitleCanvas = () => {
  if (subCanvas && subCanvas.parentNode) subCanvas.parentNode.removeChild(subCanvas)
}

// The picture's box on the page for each zoom mode, from the declared aspect when the stream has one.
let contentRect = null
const videoRects = () => {
  const sw = window.innerWidth || 1920
  const sh = window.innerHeight || 1080
  const decoded = video && video.videoWidth && video.videoHeight ? video.videoWidth / video.videoHeight : null
  const target = (zoom.aspect > 0 ? matchDecodedOrientation(zoom.aspect, decoded) : decoded) || sw / sh
  const wFull = Math.round(sh * target)
  const hFull = Math.round(sw / target)
  const wide = target >= sw / sh
  const fit = wide ? { x: 0, y: Math.round((sh - hFull) / 2), w: sw, h: hFull } : { x: Math.round((sw - wFull) / 2), y: 0, w: wFull, h: sh }
  const fill = wide ? { x: -Math.round((wFull - sw) / 2), y: 0, w: wFull, h: sh } : { x: 0, y: -Math.round((hFull - sh) / 2), w: sw, h: hFull }
  return { sw, sh, fit, fill, decoded }
}

// ASS and PGS lines belong to the picture, so their canvas covers it in every zoom mode (#235).
const placeSubtitleCanvas = () => {
  if (!subCanvas || mode !== 'video' || !contentRect) return
  const st = subCanvas.style
  st.left = `${contentRect.x}px`
  st.top = `${contentRect.y}px`
  st.width = `${contentRect.w}px`
  st.height = `${contentRect.h}px`
}

const applyVideoGeometry = () => {
  if (mode !== 'video' || !video) return
  const r = videoRects()
  const box = zoom.mode === 'stretch' ? { x: 0, y: 0, w: r.sw, h: r.sh } : zoom.mode === 'fill' ? r.fill : r.fit
  const st = video.style
  st.position = 'absolute'
  st.objectFit = 'fill'
  st.transform = 'none'
  st.width = `${box.w}px`
  st.height = `${box.h}px`
  st.left = `${box.x}px`
  st.top = `${box.y}px`
  contentRect = zoom.mode === 'fill' ? r.fill : r.fit
  placeSubtitleCanvas()
  emit('geometry', contentRect)
  // webOS 3 to 5 draw Stretch only when the TV is told the window, and the Xbox console player
  // takes its box from the element. Every other host ignores this.
  setDisplayWindow({
    ...zoomWindow({
      screen: panelRect(window),
      zoom: zoom.mode,
      declared: zoom.aspect,
      decoded: r.decoded,
      videoWidth: video.videoWidth,
      videoHeight: video.videoHeight,
    }),
    video,
  })
}

const onResize = () => (mode === 'video' ? applyVideoGeometry() : null)

const videoTime = () => (video ? video.currentTime + line.offset : 0)
const videoDuration = () => {
  if (line.viaServer && line.runTime > 0) return line.runTime
  const d = video && video.duration
  return d && isFinite(d) ? d + line.offset : 0
}

const playsNatively = (stream) => {
  const session = getCurrentSession()
  return isAudioStreamPlayable({ Codec: stream.codec }, (session && session.capabilities) || {})
}

const enableAudioTrack = (index, streams) => {
  const list = video && video.audioTracks
  if (!list || list.length < 2) return -1
  const at = matchAudioTrack(list, streams, index, playsNatively)
  if (at >= 0) for (let i = 0; i < list.length; i++) list[i].enabled = i === at
  return at
}

// The first time updates of a stream: the resume lands if #t= didn't take it there, and the picked
// audio track goes on once the TV lists its tracks, or the server is asked for a stream with only
// that track in it.
const firstTimes = () => {
  if (startTimer) {
    clearTimeout(startTimer)
    startTimer = null
    timedOut = false
  }
  if (resumeAt > 0) {
    const at = Math.max(0, resumeAt - line.offset)
    if (video.currentTime < at * 0.5) video.currentTime = at
    resumeAt = 0
  }
  const p = pendingAudio
  if (!p) return
  const list = video.audioTracks
  if (list && list.length > 1) {
    const at = enableAudioTrack(p.streamIndex, p.audioStreams)
    if (at >= 0) serverLogger.playback('Audio: initial track set', { jellyfinIndex: p.streamIndex, matchIndex: at, nativeTracks: list.length })
    else if (!p.afterReload) emit('audioMismatch', p.streamIndex)
    pendingAudio = null
  } else if (p.mustApply && (!list || list.length <= 1)) {
    // Silo sent the original file for a pick it trusted the player with (mustApply), so a TV that lists no tracks, or
    // one that isn't the pick, has the server send the track instead of playing the file's default. A list can still
    // fill after playback starts (the Xbox host sends its tracks later), so an empty or unmatched one gets a few seconds.
    const at = list && list.length === 1 ? matchAudioTrack(list, p.audioStreams, p.streamIndex, playsNatively) : -1
    if (at === 0) list[0].enabled = true
    else if (list) {
      if (p.listUntil == null) p.listUntil = Date.now() + MUST_APPLY_LIST_MS
      if (Date.now() < p.listUntil) return
    }
    if (at !== 0 && !p.afterReload) emit('audioMismatch', p.streamIndex)
    pendingAudio = null
  } else if (!list || list.length > 0) pendingAudio = null
}

let startTimer = null
const videoEvents = {
  timeupdate: () => {
    const holding = resumeAt > 0
    firstTimes()
    // Until a resume lands the element reads the file's start, which mustn't go out as the position.
    if (holding) return
    const t = video.currentTime
    if (landedOnEnd(t)) return reopenAtTarget()
    if (lastTick != null && t !== lastTick) moved = true
    lastTick = t
    emit('time', t + line.offset)
  },
  playing: () => {
    playedSinceSeek = true
    playing()
  },
  pause: () => paused(),
  seeking: () => (playedSinceSeek = false),
  waiting: () => {
    // The first load and a seek wait too, and a seek made while paused waits again as it plays, so a
    // stall only counts once it has played since the open or the last seek.
    if (playedSinceSeek && !video.seeking) rebuffers++
    emit('buffering', true)
  },
  canplay: () => emit('buffering', false),
  ended: () => {
    if (landedOnEnd(video.currentTime)) return reopenAtTarget()
    ended = true
    emit('ended')
  },
  error: () => {
    const e = video.error
    lastError = { code: e ? e.code : null, message: (e && e.message) || '' }
    emit('error', { ...lastError, kind: 'media' })
  },
  loadedmetadata: () => {
    emit('duration', videoDuration())
    applyVideoGeometry()
    // hls.js holds the start until its fragments are in, and a group holds it until it plays.
    if (holding || (hls && !hlsStarted())) return
    const p = video.play()
    if (p && p.catch) p.catch(() => {})
  },
}

const bindVideo = () => Object.keys(videoEvents).forEach((n) => video.addEventListener(n, videoEvents[n]))
const unbindVideo = () => video && Object.keys(videoEvents).forEach((n) => video.removeEventListener(n, videoEvents[n]))

const destroyHls = () => {
  if (hls) {
    hls.destroy()
    hls = null
  }
  loadingFrags = []
}

const openVideo = async (o) => {
  const mine = gen
  destroyHls()
  if (o.startDelayMs > 0) {
    await wait(o.startDelayMs)
    if (mine !== gen) return
  }
  mountVideo()
  unbindVideo()
  bindVideo()
  video.autoplay = !holding
  video.muted = false
  video.defaultMuted = false
  video.volume = 1
  video.removeAttribute('muted')
  video.playbackRate = 1
  const url = o.url
  const source = o.mediaSource || {}
  const isHls = o.mimeType === 'application/x-mpegURL' || url.indexOf('.m3u8') >= 0
  const startAt = !o.isLive && o.startSeconds > 0 ? o.startSeconds : 0
  const streamStart = Math.max(0, startAt - line.offset)
  resumeAt = startAt
  // Where a seek made before the first frame never lands, the file opens at its start and the
  // resume waits for that frame.
  const afterFrame = startAt > 0 && !isHls && resumesAfterFirstFrame(source)
  const src = startAt > 0 && !afterFrame ? `${url}#t=${streamStart}` : url
  // The Fire TV WebView's own HLS player keeps what it has played, so a high bitrate remux or a live channel runs the
  // stick out of memory. hls.js can't read a Plex stream there though. A Silo copy grows as it's
  // copied, and webOS's own player takes it for live and can't start or seek it.
  const nativeHlsOk = !o.forceHlsJs && !(isVega() && !isPlexUrl(url)) && !!video.canPlayType('application/x-mpegURL').replace(/no/, '')
  const growingCopy = isHls && !!source.SiloDelivery && line.viaServer
  while (video.firstChild) video.removeChild(video.firstChild)
  video.removeAttribute('src')
  video.load()
  const Hls = isHls && (!nativeHlsOk || growingCopy) ? (await import('hls.js')).default : null
  if (mine !== gen) return
  if (Hls && Hls.isSupported()) {
    const made = createHls(
      Hls,
      video,
      {
        url,
        isLive: !!o.isLive,
        vega: isVega(),
        copyBuffer: growingCopy ? copyBufferSeconds(source.Bitrate) : null,
        // hls.js takes its start from here, not a #t= in the address.
        startPosition: streamStart,
        hold: () => holding,
      },
      (details) => {
        if (mine !== gen) return
        lastError = { code: null, message: details }
        emit('error', { ...lastError, kind: 'hls' })
      }
    )
    hls = made.hls
    hlsStarted = made.started
    // A retry replaces the fragment's stats, so a failed load is counted before it.
    hls.on(Hls.Events.ERROR, countLoaded)
    hls.on(Hls.Events.FRAG_LOADING, (_event, data) => {
      countLoaded()
      // A retry loads the same fragment again with fresh stats, so its old entry goes first.
      loadingFrags = loadingFrags.filter((entry) => entry.frag !== data.frag)
      loadingFrags.push({ frag: data.frag, counted: 0 })
    })
  } else {
    // The Xbox console player opens the stream as the src is set, in Dolby Vision or with
    // passthrough when the session calls for it. Every other element ignores this.
    chooseHostReader(video, getCurrentSession())
    video.src = src
    if (o.mimeType) video.type = o.mimeType
    video.load()
  }
  if (afterFrame) {
    video.addEventListener(
      'loadeddata',
      () => {
        if (mine === gen && resumeAt > 0) video.currentTime = streamStart
      },
      { once: true }
    )
  }
  startTimer = later(() => {
    startTimer = null
    if (mine !== gen) return
    const expected = startAt > 0 ? streamStart : 0
    const stuck = expected > 0 ? video.currentTime < expected * 0.5 && (video.readyState < 3 || video.paused) : video.currentTime === 0 && (video.readyState < 3 || video.paused)
    if (!stuck) return
    timedOut = true
    lastError = { code: video.error ? video.error.code : null, message: 'timeout' }
    emit('error', { ...lastError, kind: 'timeout' })
  }, START_TIMEOUT_MS)
  if (holding) {
    // A set joining a paused group would sit on a black screen until play, and a seek to where it
    // already is makes it draw the frame. Not on a transcode, where a seek restarts the stream.
    video.addEventListener(
      'loadeddata',
      () => {
        if (mine !== gen || !holding) return
        if (o.playMethod !== 'Transcode') video.currentTime = video.currentTime
        emit('held')
      },
      { once: true }
    )
  } else if (!hls) {
    const p = video.play()
    if (p && p.catch) p.catch(() => {})
  }
}

let avReady = false
let avPlayIssuedAt = 0
let avSeekAt = 0
let avLastMs = null
let pausedError = null
let nativeCues = false
let nativeSub = null
let restoreTextOnPlay = false
let pendingTracks = null
let cueTimer = null

const avStreamMs = (titleMs) => Math.round(Math.max(0, titleMs - line.offset * 1000) / (line.rate || 1))
export const playbackRate = () => mode === 'avplay' && relay ? line.rate : 1

// AVPlay shapes its letterbox from the decoded frame, so anamorphic rips come out squeezed. Fit
// hands it a box of the shape the stream declares instead. The rect goes after the method, which
// is what makes the scaler pick up a change mid playback.
const applyAvDisplay = () => {
  if (!tz) return
  if (zoom.mode === 'fit' && zoom.aspect) {
    tz.avplaySetDisplayMethod('PLAYER_DISPLAY_MODE_FULL_SCREEN')
    tz.setDisplayWindow(getZoomDisplayRect(AVPLAY_SCREEN, zoom.aspect, 'fit'))
    return
  }
  tz.avplaySetDisplayMethod(zoom.mode === 'stretch' ? 'PLAYER_DISPLAY_MODE_FULL_SCREEN' : zoom.mode === 'fill' ? 'PLAYER_DISPLAY_MODE_CROPPED_FULL' : 'PLAYER_DISPLAY_MODE_LETTER_BOX')
  tz.setDisplayWindow({ x: 0, y: 0, width: 1920, height: 1080 })
}

// An embedded track picked by its stream index. Text arrives through onsubtitlechange and draws
// on the page, PGS draws on AVPlay's own plane. The silent flag is flipped once so the cue engine
// starts delivering, and has to end unsilenced or no cue arrives at all.
const applyNativeSubtitle = (stream, streams, trackInfo) => {
  const at = tzTracks.mapJellyfinTrackToTizen(trackInfo || tz.avplayGetTracks(), streams, 'TEXT', stream.index)
  if (at == null) return false
  tz.avplaySelectTrack('TEXT', at)
  tz.avplaySetSilentSubtitle(true)
  tz.avplaySetSilentSubtitle(false)
  nativeCues = !stream.isImageBased
  nativeSub = { stream, streams }
  return true
}

// Firmware drops the selection after a buffer flush and ignores ones made early, and both recover
// by putting it on again.
const reassertNativeSubtitle = () => {
  if (!nativeSub) return
  try {
    applyNativeSubtitle(nativeSub.stream, nativeSub.streams)
  } catch (e) {
    // the next seek or pass tries again
  }
}

// The picked audio and subtitle tracks, which only take while playing (text also paused) and
// against a track list that can be short right after play, so this retries from several events
// until they land or 5 s after play.
const applyPendingTracks = () => {
  const p = pendingTracks
  if (!p || (p.audioApplied && p.subApplied)) return
  const state = tz.avplayGetState()
  if (state !== 'PLAYING' && state !== 'PAUSED') return
  const expired = p.deadline != null && Date.now() > p.deadline
  const info = tz.avplayGetTracks()
  if (!p.audioApplied && state === 'PLAYING') {
    try {
      const at = tzTracks.mapJellyfinTrackToTizen(info, p.audioStreams, 'AUDIO', p.audioIndex)
      if (at != null) {
        const now = (tz.avplayGetCurrentTracks().find((t) => t.type === 'AUDIO') || {}).index
        if (now !== at) tz.avplaySelectTrack('AUDIO', at)
        p.audioApplied = true
        serverLogger.playback('Audio: initial track set', { jellyfinIndex: p.audioIndex, tizenIndex: at, playingIndex: now, switched: now !== at })
      } else if (expired && p.audioMustApply) {
        // Silo sent the original file for a pick it trusted the player with, so the server sends the track rather
        // than AVPlay guessing at its own numbering.
        p.audioApplied = true
        emit('audioMismatch', p.audioIndex)
      } else if (expired) {
        // AVPlay's own pick is silence when the set can't decode it, so the stream index is tried,
        // but only when AVPlay listed that index itself.
        const direct = (info || []).some((t) => t.type === 'AUDIO' && t.index === p.audioIndex)
        serverLogger.error(serverLogger.LOG_CATEGORIES.PLAYBACK, 'Audio: no matching AVPlay track', {
          jellyfinIndex: p.audioIndex,
          usedDirectIndex: direct,
          requestedCodec: ((p.audioStreams || []).find((s) => s.index === p.audioIndex) || {}).codec,
          avplayAudioTracks: describeAvplayTracks(info, 'AUDIO'),
        })
        if (direct) {
          try {
            tz.avplaySelectTrack('AUDIO', p.audioIndex)
          } catch (e) {
            // nothing more to try
          }
        }
        p.audioApplied = true
      }
    } catch (e) {
      if (expired && !p.audioApplied) {
        p.audioApplied = true
        if (p.audioMustApply) emit('audioMismatch', p.audioIndex)
      }
    }
  }
  if (!p.subApplied && p.subStream) {
    let ok = false
    try {
      ok = applyNativeSubtitle(p.subStream, p.subtitleStreams, info)
    } catch (e) {
      ok = false
    }
    if (ok) p.subApplied = true
    else if (expired) {
      p.subApplied = true
      serverLogger.error(serverLogger.LOG_CATEGORIES.PLAYBACK, 'Subtitle: no matching AVPlay TEXT track for embedded stream', {
        stream: describeSubtitleStream(p.subStream),
        avplayTextTracks: describeAvplayTracks(info, 'TEXT'),
      })
      emit('subFallback', p.subStream)
    }
  }
}

// AVPlay can report both a connection error and completion for the same open.
// The first terminal event owns the outcome, even before the next open starts.
const avActive = (mine) => mine === gen && !lastError && !ended
const avError = (type) => {
  if (lastError || ended) return
  lastError = { code: null, message: String(type || ''), type: String(type || '') }
  emit('error', { ...lastError, kind: 'avplay', relay: !!relay })
}

// AVPlay can freeze on a direct stream the set can't keep up with and never report it, so time that sits still this
// long while playing goes to the player as a stall.
const STALL_MS = 20000
const watchStall = (mine, embyFile, bufferedSince, detectSlow, noTranscode) => {
  let at = avTime
  let since = Date.now()
  // The clock last moved somewhere between the check before `since` and `since` itself, and AVPlay
  // starts to buffer right after that, so a rebuffer counts from the earlier check.
  let movedFrom = since
  let sampled = since
  let seek = avSeekAt
  let advanced = false
  let polling = false
  const id = setInterval(() => {
    if (!avActive(mine)) return clearInterval(id)
    const now = Date.now()
    // A suspended JS thread gives us no evidence about the player during the gap.
    const gap = embyFile && (now - sampled > 3000 || now < sampled)
    const previous = sampled
    sampled = now
    const inactive = avPaused || tz.avplayIsSeeking() || seek !== avSeekAt || document.hidden ||
      tz.avplayGetState() !== 'PLAYING'
    const blocked = inactive || gap
    seek = avSeekAt
    if (embyFile) recording?.sample(tz, inactive)
    if (detectSlow && detectSlow(now, Math.round(avTime * 1000),
      blocked || !advanced || polling || now - avSeekAt < 3000, tz)) {
      emit('slowDirect', avTime)
      if (mine !== gen) return
    }
    if (blocked || avTime !== at) {
      if (!blocked && avTime > at) advanced = true
      polling = false
      at = avTime
      since = now
      movedFrom = blocked ? now : previous
      return
    }
    const waitedMs = now - since
    if (embyFile && (polling || waitedMs >= 3000)) {
      // AVPlay can stop delivering time callbacks. Only fall back if its own clock
      // also stopped. Never substitute zero for a failed read or roll back a seek.
      const ms = tz.avplayClockMs() * line.rate
      if (ms != null && ms / 1000 > at) {
        // The clock runs a little past the last callback before a stall. That first step isn't new
        // progress, so the buffering reported since the callback still counts.
        if (polling) movedFrom = previous
        else serverLogger.playback('Playback: AVPlay clock advanced without a time callback', { waitedMs })
        polling = true
        advanced = true
        since = now
        at = avTime = ms / 1000
        emit('time', avTime)
        return
      }
    }
    const retryDirect = !!relay || (embyFile && advanced && (noTranscode || bufferedSince(movedFrom)))
    const grace = line.rate > 1 && !advanced ? 35000 : 15000
    if (waitedMs < (retryDirect ? grace : STALL_MS)) return
    clearInterval(id)
    lastError = { code: null, message: 'stalled' }
    recording?.event('stall', waitedMs)
    emit('error', { ...lastError, kind: 'stall', ...(retryDirect ? { retryDirect: true } : {}) })
  }, 1000)
  timers.push(id)
}

// A start seek lands on a keyframe, which can be this far ahead of the position asked for.
const RESUME_NEAR_MS = 15000
const openAvplay = async (o) => {
  const mine = gen
  tz = tz || (await import('../platform/tizen/video.js'))
  tzTracks = tzTracks || (await import('../pages/Player/tizenTrackUtils.js'))
  await tz.initTizenAPI()
  if (mine !== gen) return
  tz.cleanupAVPlay()
  avReady = false
  const url = o.url
  const source = o.mediaSource || {}
  const isHls = url.indexOf('.m3u8') >= 0
  const isTranscode = o.playMethod === 'Transcode'
  const embyFile = o.serverType === 'emby' && o.playMethod === 'DirectPlay' && !isHls && !o.isLive && !o.hold &&
    !line.viaServer && !line.offset && (source.MediaStreams || []).some((stream) => stream.Type === 'Video')
  // Opening against a playlist the server hasn't written yet errors out the whole pipeline.
  if (isTranscode && isHls) {
    await tz.waitForHlsManifest(url)
    if (mine !== gen) return
  }
  const vs = (source.MediaStreams || []).find((s) => s.Type === 'Video') || {}
  // Embedded subtitles need a seek after play, which can block a local server.
  let rejectRelay
  if (embyFile && o.rangeSeek && ['three', 'split', 'two'].includes(o.rangeMode) &&
      (!o.nativeSub || o.speed) && !source.LiveStreamId && /^mkv$/i.test(source.Container)) {
    const failed = () => {
      if (!avActive(mine)) return
      if (rejectRelay) rejectRelay(new Error('Local read failed'))
      else avError('PLAYER_ERROR_CONNECTION_FAILED')
    }
    // Tenths of real time and packets lost to decode or capacity errors. The log is
    // short, so only the first figure and clearly worse ones go in.
    let slowest = Infinity, missed = 0
    const heard = ({ timesRealtime, lost }) => {
      if (!avActive(mine)) return
      if (Number.isFinite(timesRealtime) && timesRealtime < slowest * 0.8)
        recording?.event('speedRealtime', (slowest = timesRealtime) * 10)
      if (lost > missed) recording?.event('speedLost', (missed = lost))
    }
    const local = await import('../platform/tizen/rangeRelay.js')
      .then(({ startRangeRelay }) => startRangeRelay(url, source.Size, failed, o.rangeMode, o.speed, heard)).catch(() => null)
    if (mine !== gen) return local?.close()
    relay = local
  }
  line.rangeSeek = relay ? o.rangeSeek : null
  if (relay?.speed > 1) {
    line.rate = relay.speed
    // Only the selected track remains in the accelerated file.
    if (pendingTracks) pendingTracks.audioApplied = true
  } else if (o.speed && o.nativeSub && relay) throw Error('Speed unavailable')
  recording = journal?.start(embyFile, source.Bitrate, (o.startSeconds || 0) * 1000, vs)
  if (relay) {
    recording?.event('parallel', o.rangeMode === 'two' ? 2 : 3)
    if (o.rangeMode === 'split') recording?.event('splitRequested')
  }
  tz.avplayOpen(relay?.url || url)
  avTime = o.startSeconds || 0
  avSeekAt = 0
  applyAvDisplay()
  const buffering = tz.avplaySetBufferingParams({
    bitrate: line.rate > 1 ? Math.ceil(source.Bitrate * line.rate) : source.Bitrate,
    ...(line.rate > 1 ? { initialSeconds: 5, resumeSeconds: 4 } : embyFile ? { initialSeconds: 10, resumeSeconds: 8 } : {}),
  })
  serverLogger.playback('Playback: opening the stream', { playMethod: o.playMethod, hls: isHls, buffering })
  // AVPlay turns some transcode endpoints away with the system User-Agent.
  // shortcut: the wrapper swallows its own errors, so a USERAGENT retry for old firmware can't run
  // here. Give the wrapper a return value if an old set turns out to need it.
  tz.avplaySetStreamingProperty('USER_AGENT', 'JellyfinTizenClient')
  const srcW = vs.Width || 0
  const srcH = vs.Height || 0
  // Deprecated from Tizen 5, where FIXED_MAX_RESOLUTION carries the cap instead.
  if (isTranscode && (srcW > 1920 || (source.Bitrate || 0) > 20000000) && tz.getTizenVersion() < 5) {
    tz.avplaySetStreamingProperty('SET_MODE_4K', 'TRUE')
  }
  if (o.isLive || isHls) {
    // ADAPTIVE_INFO takes only these keys, and unknown ones break playback on older firmware.
    const caps = (getCurrentSession() || {}).capabilities || {}
    const pw = caps.screenWidth || 3840
    const ph = caps.screenHeight || 2160
    tz.avplaySetStreamingProperty(
      'ADAPTIVE_INFO',
      `FIXED_MAX_RESOLUTION=${srcW > 0 ? Math.min(srcW, pw) : pw}x${srcH > 0 ? Math.min(srcH, ph) : ph}|STARTBITRATE=HIGHEST|SKIPBITRATE=LOWEST`
    )
  }
  // The start goes in while IDLE, where it's taken reliably. A fresh HLS transcode refuses seeks
  // until playback moves, and a pending native subtitle needs play from zero or its cue parser stays
  // stuck at the start, so those seek after play instead.
  let deferredMs = null
  let postPlayMs = 0
  let resumeSeek = null
  // Set when AVPlay turns the IDLE seek down after taking it, until its clock shows where it really plays.
  let idleRefused = false
  if (!o.isLive && o.startSeconds > 0) {
    const ms = Math.floor(o.startSeconds * 1000)
    const onRefused = () => {
      // A newer open or seek has its own answer, and a group sets its own position.
      if (!avActive(mine) || avSeekAt || o.hold || isTranscode) return
      idleRefused = true
      postPlayMs = ms
      startSeek = resumeSeek = { recover: recoverResume }
    }
    if (isTranscode && isHls) deferredMs = ms
    else if ((o.nativeSub && line.rate === 1) || !tz.avplaySeekIdle(avStreamMs(ms), onRefused)) {
      if (relay) throw new Error('Local IDLE seek unavailable')
      postPlayMs = ms
    }
  }
  // Keeps the known resume position, never the clock near the start of the file. False once another
  // stream took over.
  const keepResume = () => {
    if (!avActive(mine)) return false
    const to = postPlayMs / 1000
    if (avTime !== to) {
      avTime = to
      emit('time', to)
    }
    return avActive(mine)
  }
  // Resolves true when the file is open at the resume position and still the current stream.
  const reopenAtResume = async (changes) => {
    const recovery = {}
    try {
      await open({ ...o, ...changes, startSeconds: postPlayMs / 1000, slowRetry: false, pausedReload: avPaused }, recovery)
    } catch {
      if (recovery.gen === gen) avError('PLAYER_ERROR_SEEK_FAILED')
      return false
    }
    return avActive(recovery.gen)
  }
  const recoverResume = async () => {
    // A viewer seek can supersede a still-pending resume, and neither may land.
    if (!keepResume()) return
    if (!o.nativeSub) return avError('PLAYER_ERROR_SEEK_FAILED')
    const sub = o.nativeSub.stream
    serverLogger.playback('Playback: the start seek failed, opening at the position without the native subtitle', { positionMs: postPlayMs })
    if (await reopenAtResume({ nativeSub: null })) emit('subFallback', sub)
  }
  const seekToResume = () => {
    recording?.event('seek', postPlayMs)
    avSeekAt = Date.now()
    tz.avplaySeek(avStreamMs(postPlayMs)).then(
      () => {
        if (mine === gen && startSeek === resumeSeek) startSeek = null
      },
      () => {
        // A seek by the viewer meanwhile has its own answer to wait for.
        if (mine === gen && startSeek === resumeSeek) resumeSeek.recover()
      }
    )
  }
  // The file plays from its start after a refused IDLE seek.
  const retryResume = () => {
    if (startSeek !== resumeSeek || !keepResume()) return
    if (!relay) return seekToResume()
    // Seeking the local stream while it plays can block the reads it waits for, so the original address takes over.
    recording?.event('parallelFallback')
    emit('relayFallback')
    reopenAtResume({ rangeSeek: null })
  }
  // Some firmware reports position zero synchronously from prepare or play.
  if (postPlayMs > 0 && !o.hold) resumeSeek = { recover: recoverResume }
  startSeek = resumeSeek
  let playIssued = false
  let latch
  const filled = new Promise((resolve) => (latch = resolve))
  const runDeferred = () => {
    if (!playIssued || deferredMs == null || mine !== gen) return
    const ms = deferredMs
    deferredMs = null
    avSeekAt = Date.now()
    tz.avplaySeek(avStreamMs(ms)).catch(() => {})
  }
  let lastTrackTry = 0
  let bufferingSince = 0
  let lastRebuffer = 0
  let bufferingAtMs = 0
  tz.avplaySetListener({
    onbufferingstart: () => {
      if (!avActive(mine)) return
      recording?.event('buffer')
      bufferingSince = Date.now()
      if (playIssued && !tz.avplayIsSeeking() && bufferingSince - avSeekAt >= 3000) lastRebuffer = bufferingSince
      bufferingAtMs = Math.round(avTime * 1000)
      emit('buffering', true)
    },
    onbufferingprogress: (percent) => {
      if (avActive(mine)) recording?.progress(percent)
    },
    onbufferingcomplete: () => {
      if (!avActive(mine)) return
      recording?.event('filled')
      if (bufferingSince) {
        const context = { positionMs: bufferingAtMs, waitedMs: Date.now() - bufferingSince, bandwidth: tz.avplayGetBandwidth() }
        if (!playIssued) serverLogger.playback('Playback: first buffer filled', context)
        else if (bufferingSince - avSeekAt < 3000) serverLogger.playback('Playback: buffered after a seek', context)
        else serverLogger.warn(serverLogger.LOG_CATEGORIES.PLAYBACK, 'Playback: stalled to buffer', context)
        bufferingSince = 0
      }
      emit('buffering', false)
      latch()
      runDeferred()
      applyPendingTracks()
    },
    oncurrentplaytime: (ms) => {
      if (!avActive(mine)) return
      pausedError = null
      const streamMs = Number(ms)
      if (ms == null || !Number.isFinite(streamMs) || streamMs < 0) return
      recording?.time(streamMs)
      // The refusal alone doesn't say where AVPlay plays from. Zero can still be its report from before play.
      if (idleRefused && playIssued && streamMs > 0) {
        idleRefused = false
        if (startSeek === resumeSeek) {
          const target = avStreamMs(postPlayMs)
          if (streamMs >= Math.max(target - RESUME_NEAR_MS, target / 2)) startSeek = null
          else later(retryResume, 0)
        }
      }
      // Until the start's own seek lands, AVPlay reports the file's first moments. The player would take
      // those for the viewer's place, and a reopen or a progress report would lose it.
      if (!startSeek) avTime = streamMs * line.rate / 1000 + line.offset
      if (!moved && tz.avplayGetState() === 'PLAYING') {
        const advanced = avLastMs != null && streamMs > avLastMs
        avLastMs = streamMs
        if (advanced || Date.now() - avPlayIssuedAt > SETTLE_MS) settle()
      }
      if (!startSeek) emit('time', avTime)
      const now = Date.now()
      if (now - lastTrackTry >= 500) {
        lastTrackTry = now
        applyPendingTracks()
      }
    },
    onstreamcompleted: () => {
      if (!avActive(mine) || !playIssued || pausedError || relaySeeking) return
      recording?.event('completed')
      ended = true
      emit('ended')
    },
    onerror: (type) => {
      if (!avActive(mine)) return
      // The seek callback owns recovery while the local read is armed.
      if (relaySeeking) return
      if (rejectRelay) return rejectRelay(new Error('Local prepare failed'))
      recording?.event('error', type)
      // The platform throws spurious errors after sitting in pause, so those wait for the resume.
      if (avPaused || tz.avplayGetState() === 'PAUSED') {
        pausedError = type
        return
      }
      avError(type)
    },
    onevent: (type) => {
      if (avActive(mine)) recording?.event('native', type)
    },
    onsubtitlechange: (dur, text, type) => {
      if (!avActive(mine) || !nativeCues || type === 1 || type === '1') return
      clearTimeout(cueTimer)
      emit('cue', avplaySubtitleText(text))
      if (text && dur > 0) cueTimer = setTimeout(() => emit('cue', ''), parseInt(dur, 10))
    },
    ondrmevent: () => {},
  })
  let prepTimer
  const prepAt = Date.now()
  try {
    const timeout = new Promise((_, reject) => {
      if (relay) rejectRelay = reject
      prepTimer = setTimeout(() => reject(new Error('Stream preparation timed out')), START_TIMEOUT_MS)
    })
    await Promise.race([tz.avplayPrepare(), timeout])
  } finally {
    rejectRelay = null
    clearTimeout(prepTimer)
  }
  if (!avActive(mine)) return
  avReady = true
  // Some firmware resets the display during prepare.
  applyAvDisplay()
  const durMs = tz.avplayGetDuration() || 0
  serverLogger.playback('Playback: stream prepared', { waitedMs: Date.now() - prepAt, durationMs: durMs })
  // A Silo copy's playlist lists only what Silo has made so far, so the title's runtime stands.
  avDuration = line.viaServer && line.runTime > 1 ? line.runTime : durMs > 0 ? durMs * line.rate / 1000 + line.offset : 0
  emit('duration', avDuration)
  // A network stream opens on a moving picture when play waits for the first buffer fill, capped
  // since the event isn't guaranteed.
  if (isTranscode || isHls) await Promise.race([filled, wait(3000)])
  if (o.startDelayMs > 0) await wait(o.startDelayMs)
  if (!avActive(mine)) return
  const start = () => {
    playIssued = true
    moved = false
    avLastMs = null
    avPlayIssuedAt = Date.now()
    recording?.event('play')
    tz.avplayPlay()
    avPaused = false
    screen(true)
    serverLogger.playback('Playback: play issued', { state: tz.avplayGetState() })
    if (!o.isLive && !isTranscode && !line.viaServer) {
      const detectSlow = embyFile && o.recoverSlow && source.Bitrate > 0 ? slowDirectPlay(source.Bitrate) : null
      const noTranscode = source.SupportsTranscoding === false && !source.TranscodingUrl
      watchStall(mine, embyFile, (since) => lastRebuffer > 0 && (lastRebuffer === bufferingSince || lastRebuffer >= since), detectSlow, noTranscode)
    }
    later(() => {
      if (avActive(mine) && !moved && tz.avplayGetState() === 'PLAYING') settle()
    }, SETTLE_MS + 500)
    // A set can take the play and never start, which would leave the spinner up for good.
    later(() => {
      if (!avActive(mine) || moved) return
      lastError = { code: null, message: `never started, AVPlay ${tz.avplayGetState()}` }
      recording?.event('startFailed')
      emit('error', { ...lastError, kind: 'start' })
    }, STALL_MS)
    if (pendingTracks) pendingTracks.deadline = Date.now() + 5000
    if (deferredMs != null) later(runDeferred, 1500)
    if (resumeSeek && startSeek === resumeSeek && !idleRefused) seekToResume()
    applyPendingTracks()
    // One more pass, since some firmware drops selections made this early.
    later(() => {
      if (!avActive(mine)) return
      reassertNativeSubtitle()
      applyPendingTracks()
    }, 4000)
  }
  if (postPlayMs > 0 && o.hold) tz.avplaySeek(avStreamMs(postPlayMs)).catch(() => {})
  pausedOpening = false
  // Play pressed while the file was opening leaves nothing to hold.
  if (o.hold || (o.pausedReload && holding)) {
    // The group's position is the group's call, so the resume that would race its seek is dropped.
    if (o.hold) deferredMs = null
    avPaused = true
    heldPlay = start
    // READY can sit on an earlier keyframe indefinitely without a time callback.
    // Only a completed IDLE seek has a frame here; a post-play seek is still pending.
    if (o.hold) emit('held')
    else {
      const frameMs = startSeek || deferredMs != null ? null : tz.avplayClockMs()
      emit('held', frameMs > 0 ? frameMs * line.rate / 1000 + line.offset : avTime)
    }
    return
  }
  start()
}

const settle = () => {
  if (moved) return
  moved = true
  playing()
}

// opts: url, mimeType, playMethod, mediaSource, startSeconds, isLive, runTimeSeconds, startDelayMs,
// forceHlsJs (the H.264 fallback), audio ({ streamIndex, audioStreams, afterReload, mustApply }: a pick to put
// on in the player), nativeSub ({ stream, streams }: Tizen's embedded track), hold (load and wait on
// the first frame for group play), pausedReload (wait for play on a viewer's paused reopen).
export const open = async (opts, recovery) => {
  if (opts.slowRetry) recording?.event('slowReopen')
  const reopeningRelay = !!relay && !!opts.rangeSeek
  closeRelay()
  finishRecording()
  const mine = ++gen
  // A relay prepare failure continues the same resume on a new generation.
  if (recovery) recovery.gen = mine
  clearTimers()
  dropPlayOnSeeked()
  lastOpts = opts
  seekWatch = null
  holding = !!(opts.hold || opts.pausedReload)
  pausedOpening = !!opts.pausedReload && !opts.hold
  heldPlay = null
  ended = false
  moved = false
  playedSinceSeek = false
  lastTick = null
  timedOut = false
  lastError = null
  pausedError = null
  resumeAt = 0
  startSeek = null
  // The timer that ends AVPlay's own line goes with the old stream, so the line has to go too.
  if (nativeCues) emit('cue', '')
  nativeCues = false
  nativeSub = null
  restoreTextOnPlay = false
  clearTimeout(cueTimer)
  const source = opts.mediaSource || {}
  line = {
    rate: 1,
    rangeSeek: reopeningRelay ? opts.rangeSeek : null,
    offset: (source.SiloTimelineOffsetTicks || 0) / 10000000,
    viaServer: source.SiloSeeksThroughServer === true,
    runTime: opts.runTimeSeconds || 0,
    isLive: !!opts.isLive,
    url: opts.url,
  }
  await initVideo()
  try {
    await initPlayerPlatform()
  } catch (e) {
    // Luna setup is best effort
  }
  if (mine !== gen) return
  screen(true)
  window.removeEventListener('resize', onResize)
  if (isTizen()) {
    mode = 'avplay'
    // The caller only passes audio for direct play, the one stream with every track in it.
    const a = opts.audio
    const sub = opts.nativeSub
    pendingTracks =
      a || sub
        ? {
            audioIndex: a ? a.streamIndex : null,
            audioApplied: !a,
            audioMustApply: !!(a && a.mustApply && !a.afterReload),
            audioStreams: (a && a.audioStreams) || [],
            subStream: sub ? sub.stream : null,
            subApplied: !sub,
            subtitleStreams: (sub && sub.streams) || [],
            deadline: null,
          }
        : null
    try {
      await openAvplay(opts)
    } catch (err) {
      if (mine === gen) {
        if (relay) {
          recording?.event('parallelFallback')
          emit('relayFallback')
          return open({ ...opts, rangeSeek: null, speed: null, pausedReload: !!opts.pausedReload && holding }, recovery)
        }
        pausedOpening = false
        recording?.event('startFailed')
        finishRecording()
      }
      throw err
    }
    if (mine !== gen) return
    tz.avplaySetPostSeekHook(reassertNativeSubtitle)
    // Nothing drawn natively, so the firmware mustn't turn the first embedded track on by itself. A track the
    // viewer put on while the stream opened stays.
    if (!opts.nativeSub && !nativeSub) silenceNativeSubtitles()
  } else {
    mode = 'video'
    pendingAudio = opts.audio || null
    // webOS 4's decoder pool is small and a just closed stream may still hold one.
    await waitForDecoderRelease()
    if (mine !== gen) return
    window.addEventListener('resize', onResize)
    await openVideo(opts)
  }
}

// A play asked for while the element is still seeking waits for the seek to land. webOS's own
// player told to play mid-seek jumps a transcode to its end, and a held scrub's commit and Unpause
// Rewind both seek and then play.
let playOnSeeked = null
const dropPlayOnSeeked = () => {
  if (!playOnSeeked) return
  playOnSeeked.v.removeEventListener('seeked', playOnSeeked.go)
  clearTimeout(playOnSeeked.timer)
  playOnSeeked = null
}
const playVideo = () => {
  dropPlayOnSeeked()
  const v = video
  const mine = gen
  const go = () => {
    dropPlayOnSeeked()
    if (mine !== gen || v !== video) return
    const p = v.play()
    if (p && p.catch) p.catch(() => {})
  }
  if (!v.seeking) return go()
  playOnSeeked = { v, go, timer: setTimeout(go, SEEK_LAND_TIMEOUT_MS) }
  v.addEventListener('seeked', go)
}

export const play = () => {
  holding = false
  if (mode === 'avplay' && heldPlay) {
    const start = heldPlay
    heldPlay = null
    start()
    return
  }
  if (mode === 'avplay' && pausedOpening) {
    avPaused = false
    return
  }
  if (mode === 'avplay') {
    tz.avplayPlay()
    if (restoreTextOnPlay) {
      restoreTextOnPlay = false
      reassertNativeSubtitle()
    }
    recording?.event('resume')
    avPaused = false
    playing()
    // An error swallowed during the pause can mean a dead pipeline, so it surfaces if this doesn't move.
    if (pausedError) {
      const mine = gen
      later(() => {
        if (mine === gen && pausedError && tz.avplayGetState() !== 'PLAYING') {
          const type = pausedError
          pausedError = null
          avError(type)
        }
      }, RESUME_CHECK_MS)
    }
  } else if (video) playVideo()
}

export const pause = () => {
  if (mode === 'avplay') {
    if (pausedOpening) {
      holding = true
      avPaused = true
      return
    }
    // AVPlay throws PLAYER_ERROR_INVALID_STATE on a pause before it plays, so OK while it's still
    // loading does nothing.
    if (tz.avplayGetState() !== 'PLAYING') return
    tz.avplayPause()
    recording?.event('pause')
    avPaused = true
    paused()
  } else if (video) {
    dropPlayOnSeeked()
    video.pause()
  }
}

export const isPaused = () => (mode === 'avplay' ? avPaused : !video || (video.paused && !playOnSeeked))

export const toggle = () => (isPaused() ? play() : pause())

export const currentTime = () => (mode === 'avplay' ? avTime : videoTime())

export const duration = () => (mode === 'avplay' ? avDuration : videoDuration())

// Whether the open stream's time has moved, which is what makes a later failure a lost stream
// rather than one the set can't play.
export const hasMoved = () => moved

export const startTimedOut = () => timedOut

export const readyState = () => (mode === 'video' && video ? video.readyState : 0)
export const elementPaused = () => (mode === 'video' && video ? video.paused : false)
export const usesAvplay = () => mode === 'avplay'

// Whether the open stream's seeks go back to Silo, and whether its copy already lists a title
// position, which a seek there reaches without a reload.
export const seeksThroughServer = () => !!line.viaServer
export const copyHolds = (seconds) => {
  if (!line.viaServer || mode !== 'video' || !hls) return false
  const level = hls.levels && hls.levels[Math.max(0, hls.currentLevel)]
  return copyReaches(level && level.details, seconds - line.offset)
}
// Seconds the <video> element has buffered past the playhead.
export const bufferedAhead = () => (mode === 'video' && video ? bufferedAheadSeconds(video.buffered, video.currentTime) : 0)

// A live stream's rewindable range in seconds on the player's clock, or null: the element's
// seekable range, or AVPlay's GET_LIVE_DURATION for live HLS.
export const liveRange = () => {
  if (mode === 'avplay') {
    const r = tz && tz.avplayGetLiveRange()
    return r ? { start: r.start / 1000 + line.offset, end: r.end / 1000 + line.offset } : null
  }
  if (!video || !video.seekable || !video.seekable.length) return null
  try {
    return { start: video.seekable.start(0) + line.offset, end: video.seekable.end(video.seekable.length - 1) + line.offset }
  } catch (e) {
    return null
  }
}

// The web player's dropped frame count, null where there is none.
export const droppedFrames = () =>
  mode === 'video' && video && typeof video.getVideoPlaybackQuality === 'function' ? video.getVideoPlaybackQuality().droppedVideoFrames : null

const countLoaded = () => {
  loadingFrags = loadingFrags.filter((entry) => {
    const stats = entry.frag.stats || {}
    const loaded = stats.loaded || 0
    loadedBytes += Math.max(0, loaded - entry.counted)
    entry.counted = loaded
    return !(stats.loading && stats.loading.end > 0) && !stats.aborted
  })
}
export const resetPlaybackStats = () => {
  rebuffers = 0
}
// What the playback stats overlay shows, or null on AVPlay, which reports none of it. The device's
// own player says what it has buffered but not what it downloads or how far it will buffer, so
// `bytes` and `bufferCeiling` are null without hls.js.
export const playbackStats = () => {
  if (mode !== 'video' || !video) return null
  let bufferCeiling = null
  if (hls) {
    countLoaded()
    bufferCeiling = Math.round(hls.maxBufferLength)
  }
  return { bufferAhead: bufferedAhead(), bufferCeiling, bytes: hls ? loadedBytes : null, rebuffers }
}
// The picture's box on the page, which the ASS renderer sizes itself to. Null on Tizen.
export const subtitleRect = () => (mode === 'video' ? contentRect : null)

// Seeks in title time. A Silo stream that can't reach the spot itself asks the player to have Silo
// reopen it there ('serverSeek').
// Resolves once the seek has landed, which a group waits on before it reports Ready.
const SEEK_LAND_TIMEOUT_MS = 10000
const viaServer = (to) => {
  emit('serverSeek', to)
  return serverSeekFn ? serverSeekFn(to) : undefined
}
// Called by the player's serialized range seek. Only fall back to a new
// open if this stream is still current and the indexed seek didn't work.
export const seekInRelay = async (to) => {
  if (!relay || avPaused) return false
  const current = relay
  try {
    const ok = await current.seek(Math.round(to * 1000), (aim) => {
      relaySeeking = true
      avSeekAt = Date.now()
      recording?.event('seek', aim)
      return tz.avplaySeek(aim)
    })
    return ok || current !== relay
  } finally {
    if (current === relay) relaySeeking = false
  }
}
// Where a sped up file reopens for a seek. An IDLE seek plays from the keyframe before its target, up to a
// whole GOP early, which can put a skip forward back where it started. So a keyframe just after the
// target is taken instead, as a seek at 1x does. The margin covers the rounding of the new time scale.
const KEYFRAME_MARGIN_MS = 20
export const reopenTarget = (seconds) => {
  const ms = relay && line.rate > 1 ? relay.near?.(Math.round(seconds * 1000)) : null
  return ms != null && ms > seconds * 1000 ? (ms + KEYFRAME_MARGIN_MS) / 1000 : seconds
}
export const seek = async (seconds) => {
  const to = Math.max(0, seconds)
  if (mode === 'avplay') {
    avTime = to
    if (line.rangeSeek) return line.rangeSeek(to)
    if (line.viaServer) return viaServer(to)
    const at = (avSeekAt = Date.now())
    recording?.event('seek', to * 1000)
    const mine = gen
    const ownSeek = startSeek && { ...startSeek }
    startSeek = ownSeek
    try {
      await tz.avplaySeek(avStreamMs(to * 1000))
    } catch (err) {
      if (!ownSeek) throw err
      if (mine === gen && startSeek === ownSeek) await ownSeek.recover()
      return
    }
    if (mine === gen && startSeek === ownSeek) startSeek = null
    // AVPlay reports no time while paused, so the subtitles hear where the frame is from here.
    if (mine === gen && avPaused && avSeekAt === at) {
      const frameMs = tz.avplayClockMs()
      emit('frame', frameMs > 0 ? frameMs * line.rate / 1000 + line.offset : to)
    }
  } else if (video) {
    if (line.viaServer && !copyHolds(to)) return viaServer(to)
    const v = video
    const mine = gen
    if (!hls && !line.isLive) {
      if (!seekWatch) later(watchEnd, 500)
      seekWatch = { to, until: Date.now() + SEEK_WATCH_MS }
    }
    await new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer)
        v.removeEventListener('seeked', done)
        resolve()
      }
      const timer = setTimeout(done, SEEK_LAND_TIMEOUT_MS)
      v.addEventListener('seeked', done)
      v.currentTime = Math.max(0, to - line.offset)
      if (mine !== gen) done()
    })
  }
}

// Who reopens a Silo stream at a title position, resolving once it plays there. 'serverSeek' is
// heard too.
export const setServerSeek = (fn) => {
  serverSeekFn = fn
}

export const hasEnded = () => ended

// How far the <video> element has buffered past a position, in seconds, for the seek bar's buffered
// part. AVPlay reports no ranges.
export const bufferedEnd = (at) => {
  if (mode !== 'video' || !video || !video.buffered) return 0
  const local = at - line.offset
  let end = local
  try {
    for (let i = 0; i < video.buffered.length; i++) {
      const s = video.buffered.start(i)
      const e = video.buffered.end(i)
      end = Math.max(end, e)
      if (local >= s && local <= e + 0.1) break
    }
  } catch (e) {
    return 0
  }
  return end + line.offset
}

// The Zoom setting's fit, fill and stretch from the stream's declared aspect: the element's box on
// the <video> path, and AVPlay's display method. Kept for every stream that opens after.
export const setZoom = (mode0, aspect) => {
  zoom = { mode: mode0 || 'fit', aspect: aspect || null }
  if (mode === 'avplay') applyAvDisplay()
  else applyVideoGeometry()
}

// Switches the audio to a stream index in the player itself, without the server. True when it took.
// The caller checks the play method and whether the set decodes the track.
export const switchAudio = (index, streams) => {
  if (mode === 'avplay') {
    if (!avReady) return false
    const at = tzTracks.mapJellyfinTrackToTizen(tz.avplayGetTracks(), streams, 'AUDIO', index)
    if (at == null) return false
    tz.avplaySelectTrack('AUDIO', at)
    return true
  }
  return enableAudioTrack(index, streams) >= 0
}

// Tizen: an embedded track AVPlay reads out of the file itself. False when it can't be matched.
export const selectNativeSubtitle = (stream, streams) => {
  if (mode !== 'avplay' || !avReady) return false
  clearTimeout(cueTimer)
  emit('cue', '')
  try {
    return applyNativeSubtitle(stream, streams)
  } catch {
    // A rejected manual pick must reach the same text/bitmap fallback as startup.
    return false
  }
}

// Tizen: no track drawn by AVPlay.
export const silenceNativeSubtitles = () => {
  if (pendingTracks) pendingTracks.subApplied = true
  nativeCues = false
  nativeSub = null
  clearTimeout(cueTimer)
  if (mode === 'avplay' && tz) tz.avplaySetSilentSubtitle(true)
}

export const nativeSubtitleOn = () => !!nativeSub

// Xbox: a DVD or DVB track the console player draws itself, by stream index, -1 for none.
export const showHostSubtitle = (index) => mode === 'video' && !!video && hostSubtitle(video, index)

// Tizen pauses and lets go of the decoder while the app is away. What comes back says how to pick it
// up again: whether it was playing, and whether AVPlay suspended.
export const suspend = () => {
  if (mode !== 'avplay' || !tz) return null
  recording?.event('suspend')
  suspension++
  const state = tz.avplayGetState()
  // The firmware can pause first. Only a pause requested here should survive Home.
  const active = avReady && moved && !ended && !lastError
  const released = active && (state === 'IDLE' || state === 'NONE')
  const wasPlaying = state === 'PLAYING' || (active && !avPaused && (state === 'PAUSED' || released))
  if (wasPlaying) {
    if (state === 'PLAYING') tz.avplayPause()
    avPaused = true
    paused()
  }
  const positionMs = avStreamMs(avTime * 1000)
  const speed = line.rate > 1
  // Only the original Emby file is still usable after a stop. A local relay is torn down
  // below and a transcode or live stream needs another server plan.
  const resumeDirect = !!(active && nativeCues && !relay && !speed && !line.isLive &&
    lastOpts?.serverType === 'emby' && lastOpts.playMethod === 'DirectPlay' &&
    !lastOpts.mediaSource?.LiveStreamId && /^mkv$/i.test(lastOpts.mediaSource?.Container))
  const suspended = avReady && !!line.url && tz.avplaySuspend()
  if (suspended) {
    closeRelay()
    line.rangeSeek = null
  }
  return { url: line.url, positionMs, wasPlaying, suspended, released, resumeDirect, ...(speed ? { speed } : {}) }
}

export const restore = async (s) => {
  if (mode !== 'avplay' || !tz || !s || !s.suspended || s.speed) return false
  const mine = gen
  const background = suspension
  const ok = await tz.avplayRestore(s.url, s.positionMs)
  if (mine !== gen || background !== suspension || mode !== 'avplay' || document.hidden) return null
  if (!ok) return false
  if (s.wasPlaying) {
    // A successful restore callback doesn't guarantee a playable decoder or a surviving TEXT track.
    try {
      if (tz.avplayGetState() !== 'PLAYING') tz.avplayPlay()
      if (tz.avplayGetState() !== 'PLAYING') return false
      if (nativeSub && !applyNativeSubtitle(nativeSub.stream, nativeSub.streams)) return false
    } catch {
      return false
    }
    recording?.event('resume')
    pausedError = null
    avPaused = false
    playing()
  } else if (s.resumeDirect) {
    // A viewer pause survives Home. TEXT can only be selected after leaving READY.
    const state = tz.avplayGetState()
    if (state === 'PLAYING') {
      try {
        tz.avplayPause()
      } catch {
        return false
      }
    } else if (state !== 'READY' && state !== 'PAUSED') return false
    restoreTextOnPlay = true
  }
  return true
}

// The system's own transport controls, which on Fire TV is how Alexa and the shell's media keys
// reach the player. handlers holds play, pause, seekforward, seekbackward and stop. Gives back the
// undo.
const MEDIA_ACTIONS = ['play', 'pause', 'seekforward', 'seekbackward', 'stop']
const mediaSession = () => (typeof navigator !== 'undefined' && navigator.mediaSession) || null
const setAction = (session, action, fn) => {
  try {
    session.setActionHandler(action, fn || null)
  } catch (e) {
    // an action this browser doesn't know
  }
}
export const setMediaSession = (meta, handlers) => {
  const session = mediaSession()
  if (!session) return () => {}
  if (meta && meta.title && typeof window.MediaMetadata === 'function') {
    session.metadata = new window.MediaMetadata({ title: meta.title, artist: meta.artist || '', artwork: meta.artwork ? [{ src: meta.artwork }] : [] })
  }
  MEDIA_ACTIONS.forEach((a) => setAction(session, a, handlers[a]))
  return () => {
    session.metadata = null
    session.playbackState = 'none'
    MEDIA_ACTIONS.forEach((a) => setAction(session, a, null))
  }
}
export const setMediaPlaybackState = (pausedNow) => {
  const session = mediaSession()
  if (session) session.playbackState = pausedNow ? 'paused' : 'playing'
}

// A slideshow video that starts without sound. AVPlay has no mute of its own, so there the TV is
// muted until the video is done, unless it was muted already.
let mutedTv = false
const unmuteTv = () => {
  if (!mutedTv) return
  mutedTv = false
  setSystemMuted(false)
}
export const setMuted = (onNow) => {
  if (mode === 'video' && video) {
    video.muted = !!onNow
    return
  }
  if (mode !== 'avplay') return
  if (!onNow) return unmuteTv()
  getVolumeState()
    .then((st) => {
      if (!st || st.muted || mode !== 'avplay') return
      return setSystemMuted(true).then((ok) => {
        mutedTv = !!ok
        if (mutedTv) window.addEventListener('pagehide', unmuteTv)
      })
    })
    .catch(() => {})
}

// Lets go of the stream at once, as an app exit needs.
export const release = () => {
  pausedOpening = false
  closeRelay()
  finishRecording()
  gen++
  clearTimers()
  if (mode === 'avplay' && tz) tz.cleanupAVPlay()
}

export const stop = async () => {
  pausedOpening = false
  closeRelay()
  finishRecording()
  gen++
  clearTimers()
  dropPlayOnSeeked()
  seekWatch = null
  clearTimeout(cueTimer)
  startTimer = null
  pendingAudio = null
  pendingTracks = null
  nativeCues = false
  nativeSub = null
  unmuteTv()
  screen(false)
  removeSubtitleCanvas()
  window.removeEventListener('resize', onResize)
  if (mode === 'avplay' && tz) {
    tz.avplaySetPostSeekHook(null)
    tz.cleanupAVPlay()
    avReady = false
  } else if (video) {
    unbindVideo()
    destroyHls()
    await cleanupVideoElement(video)
  }
  mode = null
}
