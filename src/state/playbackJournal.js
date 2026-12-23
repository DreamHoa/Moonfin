// Device-local, separate from serverLogger and settings sync. Only the SolidTV widget opts in.
export const hasPlaybackJournal = process.env.MOONFIN_PLAYBACK_LOG === '1'
const prefix = 'moonfin_playbackJournal_v1_'
const slots = 8
const limit = 48000
const append = (list, value, max) => {
  list.push(value)
  if (list.length > max) list.shift()
}
const number = (n) => Number.isFinite(n) && n >= 0 ? Math.round(n) : null
const choice = (value, allowed) => allowed.includes(value) ? value : null
// Never retain a source or track object. Some contain paths, titles and authenticated URLs.
const videoFacts = (v) => ({
  width: number(v.Width), height: number(v.Height), milliFps: number(v.AverageFrameRate * 1000),
  codec: choice(v.Codec, ['hevc', 'h264', 'av1', 'vp9', 'mpeg2video']),
  range: choice(v.VideoRange, ['SDR', 'HDR', 'HDR 10', 'HDR10', 'Dolby Vision', 'HLG']),
  transfer: choice(v.ColorTransfer, ['smpte2084', 'arib-std-b67', 'bt709']),
  primaries: choice(v.ColorPrimaries, ['bt2020', 'bt709']),
  matrix: choice(v.ColorSpace, ['bt2020nc', 'bt2020c', 'bt709']),
  pixel: choice(v.PixelFormat, ['yuv420p10le', 'yuv420p', 'p010le']),
})
const safe = (read) => {
  try { return read() } catch { return null }
}
const nativeCodes = [
  'PLAYER_ERROR_NONE', 'PLAYER_ERROR_INVALID_STATE', 'PLAYER_ERROR_INVALID_OPERATION',
  'PLAYER_ERROR_INVALID_PARAMETER', 'PLAYER_ERROR_CONNECTION_FAILED', 'PLAYER_ERROR_SEEK_FAILED',
  'PLAYER_ERROR_NOT_SUPPORTED_FILE', 'PLAYER_ERROR_NOT_SUPPORTED_FORMAT', 'PLAYER_ERROR_INVALID_URI',
  'PLAYER_ERROR_NO_SUCH_FILE', 'PLAYER_ERROR_GENEREIC', 'PLAYER_ERROR_RESOURCE_LIMIT',
  'PLAYER_ERROR_NOT_SUPPORTED_AUDIO_CODEC', 'PLAYER_ERROR_NOT_SUPPORTED_VIDEO_CODEC',
  'PLAYER_ERROR_NOT_SUPPORTED_RESOLUTION', 'PLAYER_ERROR_OUT_OF_MEMORY',
  'PLAYER_MSG_BITRATE_CHANGE', 'PLAYER_MSG_RESOLUTION_CHANGED', 'PLAYER_MSG_HTTP_RESPONSE_STATUS_CODE',
  'PLAYER_MSG_STREAMING_EVENT', 'PLAYER_MSG_RENDERING_START', 'PLAYER_MSG_NETWORK_DISCONNECTED',
]

export function createJournal(storage, now = () => performance.now()) {
  let failed = false
  let active = null
  const access = (fn) => {
    try { return fn(storage()) } catch { failed = true; return null }
  }
  const load = (key) => safe(() => JSON.parse(access((s) => s.getItem(prefix + key))))
  const save = (key, value) => access((s) => {
    const json = JSON.stringify(value)
    if (json.length > limit) throw new Error('Playback journal size limit')
    s.setItem(prefix + key, json)
    return true
  })
  const enabled = () => load('enabled') !== false && !failed
  const lifecycle = (kind) => {
    if (!enabled()) return
    const entries = load('app')
    const list = Array.isArray(entries) ? entries : []
    append(list, [Date.now(), kind], 24)
    save('app', list)
    if (active) active.event(kind)
  }
  const read = () => {
    const sessions = []
    for (let i = 0; i < slots; i++) {
      const entry = load(i)
      if (entry && Number.isFinite(entry.seq) && Array.isArray(entry.windows) && Array.isArray(entry.events) && Array.isArray(entry.tail)) sessions.push(entry)
    }
    const app = load('app')
    return { enabled: enabled(), failed, app: Array.isArray(app) ? app : [], sessions: sessions.sort((a, b) => b.seq - a.seq) }
  }
  const clear = () => {
    active = null
    failed = false
    access((s) => {
      for (let i = 0; i < slots; i++) s.removeItem(prefix + i)
      for (const key of ['app', 'seq']) s.removeItem(prefix + key)
    })
  }
  const setEnabled = (on) => {
    if (!on) active = null
    failed = false
    save('enabled', !!on)
  }
  const start = (detailed, bitrate, requestedMs, video = {}) => {
    if (!enabled()) return null
    const seq = (number(load('seq')) || 0) + 1
    if (!save('seq', seq)) return null
    const origin = now()
    const elapsed = () => Math.round(now() - origin)
    const data = {
      seq, started: Date.now(), detailed, bitrate: number(bitrate), requestedMs: number(requestedMs),
      video: videoFacts(video),
      events: [], windows: [], tail: [], samples: 0, elapsed: 0, ended: false,
    }
    let saved = -Infinity
    let callback = null
    let callbackAt = null
    let buffer = null
    let cooldown = 0
    let lastPoll = -Infinity
    let previous = null
    let moving = false
    let history = []
    let capture = null
    let landing = true
    const flush = () => {
      if (active !== session || failed) return
      saved = data.elapsed = elapsed()
      save(seq % slots, data)
    }
    const reset = () => {
      previous = null
      moving = false
      history = []
      cooldown = elapsed() + 2500
    }
    const mark = (kind, t) => {
      if (!capture || t - capture.at > 15000) {
        capture = { at: t, flags: [], rows: data.tail.slice(-12) }
        append(data.windows, capture, 4)
      }
      if (!capture.flags.includes(kind)) capture.flags.push(kind)
      if (t - saved >= 5000) flush()
    }
    const event = (kind, value) => {
      if (active !== session || failed) return
      const t = elapsed()
      if (kind === 'buffer') buffer = 0
      if (kind === 'filled') buffer = null
      if (['play', 'pause', 'resume', 'seek', 'hidden', 'visible', 'suspend'].includes(kind)) reset()
      if (kind === 'seek') {
        callback = callbackAt = null
        landing = true
      }
      const code = nativeCodes.includes(value) ? value : number(value)
      append(data.events, [t, kind, code], 48)
      if (kind === 'error' || kind === 'stall' || kind === 'startFailed') mark(kind, t)
      if (kind === 'hidden' || kind === 'suspend' || (kind === 'error' && t - saved >= 1000)) flush()
    }
    const sample = (tz, blocked) => {
      if (active !== session || failed || !detailed) return
      const t = elapsed()
      if (blocked) {
        reset()
        return
      }
      const native = number(safe(() => tz.avplayClockMs()))
      if (landing && native != null && buffer == null && t >= cooldown) {
        event('sampleAfterStartOrSeek', native)
        landing = false
      }
      const dt = previous ? t - previous.t : null
      const row = { t, dt, native, callback, age: callbackAt == null ? null : t - callbackAt, buffer }
      if (t - lastPoll >= 5000) {
        lastPoll = t
        const bandwidth = safe(() => tz.avplayGetBandwidth())
        row.bandwidth = typeof bandwidth === 'string' && /^\d+$/.test(bandwidth) ? number(Number(bandwidth)) : number(bandwidth)
        row.audio = number(safe(() => tz.avplayGetCurrentTracks().find((track) => track.type === 'AUDIO').index))
      }
      data.samples++
      append(data.tail, row, 24)
      if (capture && t - capture.at <= 15000) append(capture.rows, row, 30)
      if (dt != null && (dt > 3000 || dt <= 0)) {
        mark('gap', t)
        history = []
      } else if (t >= cooldown && native != null && moving) {
        const first = history[0]
        if (first && t - first.t >= 2800) {
          const delta = native - first.native
          if (delta === 0) mark('freeze', t)
          else if (delta > 0 && delta < 0.7 * (t - first.t)) mark('slow', t)
          if (row.age >= 3000 && delta > 0) mark('callback', t)
        }
        if (previous && previous.native != null && dt >= 500 && native - previous.native > dt * 1.5) mark('catchup', t)
        append(history, row, 4)
      } else {
        history = []
      }
      if (previous && previous.native != null && native > previous.native) moving = true
      previous = t < cooldown ? null : row
      if (t - saved >= (capture && t - capture.at <= 20000 ? 5000 : 30000)) flush()
    }
    const session = {
      event, sample,
      time(ms) { callback = number(ms); callbackAt = elapsed() },
      progress(percent) { buffer = number(percent) },
      stop() {
        if (active !== session) return
        data.ended = true
        flush()
        active = null
      },
    }
    active = session
    flush()
    return session
  }
  return { start, read, lifecycle, clear, setEnabled }
}

export const journal = hasPlaybackJournal ? createJournal(() => localStorage) : null
