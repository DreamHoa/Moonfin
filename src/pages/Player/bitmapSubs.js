// ASS tracks (libass-wasm) and PGS tracks (libpgs) drawn on the DOM canvas between the video and
// the app. Both run in canvas mode and follow the player's clock, so webOS and Tizen draw them the
// same way. One track at a time.
import {
  supportsAssRenderer,
  initAssCanvasRenderer,
  disposeAssRenderer,
  assTimelineEvents,
  setAssTime,
  setAssFontScale,
  setAssScript,
  fetchScript,
  isAssScript,
  clearAssCanvas,
} from '../../utils/assRenderer.js'
import { initPgsCanvasRenderer, disposePgsRenderer } from '../../utils/pgsRenderer.js'
import { waitForAssReady } from '../../utils/assRendererReady.js'
import { createInBandPgsSource } from '../../utils/mkvPgsSource.js'
import { createInBandTextSource } from '../../utils/mkvTextSource.js'
import { needsEastAsianFont, scriptNeedsEastAsianFont } from '../../utils/subtitleText.js'
import { createSupWindowRenderer } from './supWindow.js'
import { indexedPgsRenderer } from './indexedPgsRenderer.js'
import * as playback from '../../services/playback.js'
import { subtitleCanvas, subtitleRect, on as onEngine } from '../../state/videoEngine.js'

let ass = null
let pgs = null
let preparingPgs = null
let gen = 0
// The active MKV reader and the font URLs kept alive for the renderer.
let assFile = null
let fontUrls = []
const releaseFonts = () => {
  fontUrls.forEach((url) => URL.revokeObjectURL(url))
  fontUrls = []
}
const useFileFonts = (fonts) => {
  fontUrls = fonts.map((font) => URL.createObjectURL(new Blob([font.bytes])))
  return fontUrls
}
// While paused nothing calls tick, so a picture still loading is drawn from here.
let still = false
let redraw = null
const STILL_REDRAW_MS = 250
const STILL_REDRAWS = 80
const stopRedraw = () => {
  clearInterval(redraw)
  redraw = null
}

export const canDrawAss = () => supportsAssRenderer()

const reset = () => {
  gen++
  if (preparingPgs) preparingPgs.dispose()
  preparingPgs = null
  if (assFile) assFile.dispose()
  assFile = null
  if (ass) disposeAssRenderer(ass)
  releaseFonts()
  if (pgs) disposePgsRenderer(pgs)
  if (ass || pgs) clearAssCanvas(subtitleCanvas())
  ass = null
  pgs = null
  pgsStream = null
}

export const stop = () => {
  stopRedraw()
  reset()
}

// How long the server gets before the track is read out of the file instead.
const SERVER_ASS_MS = 10000
const FONTS_MS = 10000

const useAss = (r, fontScale) => {
  ass = r
  setAssFontScale(r, fontScale)
  fitAss(subtitleRect())
}

// The server may supply the complete script without listing the MKV's attached fonts.
const readFileFonts = async (fileText) => {
  const source = createInBandTextSource({ streamUrl: fileText.streamUrl, gentle: true, fontsOnly: true })
  assFile = source
  try {
    if (!(await source.ready) || assFile !== source) return []
    return await source.readFonts(FONTS_MS)
  } finally {
    if (assFile === source) {
      source.dispose()
      assFile = null
    }
  }
}

// The track's own header and the lines near the playhead out of the MKV, for a server that has no
// script to give. The renderer is handed the script again as more lines come in.
const startAssFromFile = async (stream, fontScale, onError, mine) => {
  const lines = []
  // Without a font of its own, a Chinese, Japanese or Korean track reads better as the app's plain text.
  const boxes = (events) => !fontUrls.length && events.some((event) => needsEastAsianFont(event.Text))
  const source = createInBandTextSource({
    streamUrl: stream.fileText.streamUrl,
    subtitleOrdinal: stream.fileText.ordinal,
    language: stream.fileText.language,
    ass: true,
    gentle: true,
    getTime: () => clock,
    onEvents: (events) => {
      if (assFile !== source) return
      lines.push(...events)
      if (!ass) return
      if (boxes(events)) onError(new Error('no font for this track'))
      else setAssScript(ass, source.script(lines))
    },
  })
  assFile = source
  if (!(await source.ready) || !source.isAss) {
    source.dispose()
    if (assFile === source) assFile = null
    return false
  }
  if (mine !== gen) return false
  const fonts = await source.readFonts(FONTS_MS)
  if (mine !== gen) return false
  const draw = async (urls) => {
    const sent = lines.length
    const r = await initAssCanvasRenderer(subtitleCanvas(), null, urls, (err) => {
      if (mine !== gen || (ass && ass !== r)) return
      // A font the engine can't take shouldn't cost the lines.
      if (!urls.length) return onError(err)
      ass = null
      releaseFonts()
      draw([]).then((ok) => {
        if (!ok && mine === gen) onError(err)
      })
    }, source.script(lines))
    if (mine !== gen || boxes(lines)) {
      disposeAssRenderer(r)
      return false
    }
    if (!r) return false
    useAss(r, fontScale)
    // Batches received during initialization may be the last ones for a while.
    if (lines.length !== sent) setAssScript(r, source.script(lines))
    return true
  }
  const drawn = await draw(useFileFonts(fonts))
  // The plain text reads the file itself.
  if (!drawn && assFile === source) {
    source.dispose()
    assFile = null
    releaseFonts()
  }
  return drawn
}

// Resolves true once the track draws. A newer start or a stop in between throws this one away.
// at is the player's clock in seconds, where reading a track out of the file starts.
export const startAss = async (stream, fontScale, onError, at = 0) => {
  reset()
  const mine = gen
  const url = playback.getAssSubtitleUrl(stream)
  if (!url) return false
  clock = Math.max(0, at)
  let fromFile = false
  const failed = async (err) => {
    if (mine !== gen) return
    if (fromFile || !stream.fileText) return onError(err)
    fromFile = true
    ass = null
    if (!(await startAssFromFile(stream, fontScale, onError, mine)) && mine === gen) onError(err)
  }
  let script = null
  if (stream.fileText) {
    const asked = fetchScript(url)
    script = await Promise.race([asked, new Promise((resolve) => setTimeout(resolve, SERVER_ASS_MS, null))])
    if (mine !== gen) return false
    if (!isAssScript(script)) {
      fromFile = true
      if (await startAssFromFile(stream, fontScale, onError, mine)) return true
      // A server that's only slow is still the last chance.
      if (mine === gen) script = await asked
      if (mine !== gen || !isAssScript(script)) return false
    }
  }
  let urls = playback.getAssFontsUrl(stream)
  if (!urls.length && scriptNeedsEastAsianFont(script)) {
    const fonts = await readFileFonts(stream.fileText)
    if (mine !== gen || !fonts.length) return false
    urls = useFileFonts(fonts)
    fromFile = true
  }
  const r = await initAssCanvasRenderer(subtitleCanvas(), url, urls, failed, script)
  if (mine !== gen) {
    disposeAssRenderer(r)
    return false
  }
  if (r) useAss(r, fontScale)
  else releaseFonts()
  return !!r
}

// The canvas covers the picture on the <video> path, so the renderer draws at its size.
const fitAss = (rect) => {
  if (ass && rect && ass.resize) ass.resize(Math.max(1, rect.w), Math.max(1, rect.h))
}
onEngine('geometry', fitAss)

// libpgs reads a subtitle by url, so the in-band bytes reach it through a fetch that answers one url nobody else
// asks for, for as long as its constructor fetches (pgsRenderer.js does the same for its video mode).
let inBandCount = 0
const answerFetch = (url, readable) => {
  const original = globalThis.fetch
  globalThis.fetch = (input, init) =>
    (typeof input === 'string' ? input : input && input.url) === url
      ? Promise.resolve(new Response(readable, { headers: { 'Content-Type': 'application/octet-stream' } }))
      : original(input, init)
  return () => (globalThis.fetch = original)
}

// An embedded PGS track read out of the file near the playhead, so the server never has to read the whole file
// to extract it. Drawn on the canvas at the player's clock.
let clock = 0
// Each negotiated track owns its index. Rewinding creates a fresh decoder and cursor.
const inBandIndexes = new WeakMap()
const startInBandPgs = async (canvas, stream, at) => {
  if (!inBandIndexes.has(stream.inBand)) inBandIndexes.set(stream.inBand, {})
  const source = createInBandPgsSource({
    streamUrl: stream.inBand.streamUrl,
    subtitleOrdinal: stream.inBand.ordinal,
    getTime: () => clock,
    startTime: at,
    indexCache: inBandIndexes.get(stream.inBand),
  })
  if (!source) return null
  preparingPgs = source
  try {
    if (!(await source.ready)) {
      source.dispose()
      return null
    }
    const { PgsRenderer } = await import('libpgs')
    if (preparingPgs !== source) return null
    const url = `moonfin-inband-pgs://${++inBandCount}`
    const restore = answerFetch(url, source.readable)
    let r
    try {
      r = new PgsRenderer({ canvas, subUrl: url, mode: 'mainThread' })
    } finally {
      restore()
    }
    return indexedPgsRenderer(r, source, at)
  } catch (e) {
    source.dispose()
    return null
  } finally {
    if (preparingPgs === source) preparingPgs = null
  }
}

let pgsStream = null

// at is the player's clock in seconds, where an in-band track starts reading.
export const startPgs = async (stream, at = 0, tryNative = null) => {
  reset()
  const mine = gen
  clock = Math.max(0, at)
  let r = stream.inBand ? await startInBandPgs(subtitleCanvas(), stream, clock) : null
  // A failed MKV read may still have a usable native track. Never switch the
  // TV back to a track that was stopped while its index was loading.
  if (!r && mine === gen && tryNative && tryNative()) return true
  // The server's extracted file stands in when the container can't be read here, a window at a time
  // where the server answers ranges.
  if (!r && mine === gen && stream.deliveryUrl) {
    const { PgsRenderer } = await import('libpgs')
    if (mine === gen) r = await createSupWindowRenderer({ url: stream.deliveryUrl, canvas: subtitleCanvas(), PgsRenderer, at: clock })
  }
  if (!r && mine === gen && stream.deliveryUrl) r = await initPgsCanvasRenderer(subtitleCanvas(), stream)
  if (mine !== gen) {
    disposePgsRenderer(r)
    return false
  }
  pgs = r
  pgsStream = r ? { stream, tryNative } : null
  return !!r
}

const draw = (seconds) => {
  clock = Math.max(0, seconds)
  if (ass) setAssTime(ass, seconds)
  else if (pgs) {
    if (pgs.needsRestart && pgs.needsRestart(clock)) {
      const { stream, tryNative } = pgsStream
      startPgs(stream, clock, tryNative)
      return
    }
    pgs.renderAtTimestamp(clock)
  }
}

export const tick = (seconds) => {
  stopRedraw()
  draw(seconds)
  if (!still || ass || !(pgs || preparingPgs)) return
  let left = STILL_REDRAWS
  redraw = setInterval(() => {
    if (!still || !left--) stopRedraw()
    else if (pgs) draw(seconds)
  }, STILL_REDRAW_MS)
}

// Playing lets the ASS worker run its own clock between ticks, so animated lines move smoothly.
export const setPaused = (paused, seconds) => {
  still = paused
  if (!paused) stopRedraw()
  if (ass && ass.setIsPaused) ass.setIsPaused(paused, Math.max(0, seconds))
}

// The ASS track's lines, for the offset strip's timeline.
export const assEvents = () => (ass ? assTimelineEvents(ass) : null)

// Resolves once the ASS track has read its script and fonts, or after ms, or once keepWaiting() says no.
export const ready = (ms, keepWaiting) => (ass ? waitForAssReady(ass, ms, keepWaiting) : Promise.resolve(false))

export const setFontScale = (scale) => {
  if (ass) setAssFontScale(ass, scale)
}
