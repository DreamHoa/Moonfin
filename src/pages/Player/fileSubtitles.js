// Which side draws an SRT track inside an Emby MKV on Tizen. The server's cues come first, since only
// they follow the subtitle offset, can be the second subtitle, and let playback open at the resume
// point. Some Emby servers list the track as extractable and then answer 404, and AVPlay has to draw
// it from the file instead. That's best known before the stream opens, because AVPlay may only start
// its cues when the track goes on as play begins.
const PROBE_MS = 3000

const hasCues = (data) => Array.isArray(data?.TrackEvents) && data.TrackEvents.length > 0

// Resolves native (AVPlay draws it) and cues, the request already on its way, for the player to use
// instead of asking again. A server that is still working after the wait keeps the track.
export const probeFileSrt = async (stream, streams, fetchCues, waitMs = PROBE_MS) => {
  if (!stream?.isFileSrt) return { native: false, cues: null }
  const cues = Promise.resolve(fetchCues(stream)).catch(() => null)
  let timer
  const late = new Promise((resolve) => (timer = setTimeout(() => resolve('late'), waitMs)))
  const answer = await Promise.race([cues, late])
  clearTimeout(timer)
  if (answer === 'late' || hasCues(answer)) return { native: false, cues }
  // The same server won't send this file's other SRT tracks either.
  for (const x of [stream, ...(streams || [])]) if (x.isFileSrt) x.isEmbeddedNative = true
  return { native: true, cues: null }
}
