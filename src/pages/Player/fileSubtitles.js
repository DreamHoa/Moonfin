// Which side draws an SRT track inside an Emby MKV on Tizen. The server's cues come first, since only
// they follow the subtitle offset, can be the second subtitle, and let playback open at the resume
// point. Some Emby servers list the track as extractable and then answer 404, and AVPlay has to draw
// it from the file instead. That's best known before the stream opens, because AVPlay may only start
// its cues when the track goes on as play begins.
const PROBE_MS = 3000
const DELIVERY_MS = 10000

const hasCues = (data) => Array.isArray(data?.TrackEvents) && data.TrackEvents.length > 0

// Resolves native (AVPlay draws it) and cues, the request already on its way, for the player to use
// instead of asking again. A server that is still working after the wait keeps the track.
export const probeFileSrt = async (stream, fetchCues, waitMs = PROBE_MS, deliveryMs = DELIVERY_MS) => {
  if (!stream?.isFileSrt) return { native: false, cues: null }
  // A slow extraction can finish after play starts. A hung one must still reach the
  // normal drawFromFile fallback, even on a TV that ignores AbortController.
  const controller = typeof AbortController === 'function' ? new AbortController() : null
  let deadline
  const expired = new Promise((resolve) => {
    deadline = setTimeout(() => {
      resolve(null)
      controller?.abort()
    }, deliveryMs)
  })
  const request = Promise.resolve().then(() => fetchCues(stream, controller?.signal)).catch(() => null)
  const cues = Promise.race([request, expired]).then((data) => {
    clearTimeout(deadline)
    return data
  })
  let timer
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve('late'), waitMs)))
  const answer = await Promise.race([cues, late])
  clearTimeout(timer)
  if (answer === 'late' || hasCues(answer)) return { native: false, cues }
  // One track can fail while another is extractable, including a secondary track.
  return { native: true, cues: null }
}
