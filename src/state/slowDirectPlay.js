// A starved AVPlay can advance by ~250 ms per second, without a buffering event,
// then race through the missing time. Confirm a second slow interval on the native
// clock and two low bandwidth readings before asking the player for a fresh open.
export const slowDirectPlay = (bitrate) => {
  let points = []
  let suspect = null
  let sent = false
  const reset = () => {
    points = []
    suspect = null
  }
  const slow = (delta, elapsed) => delta > 0 && delta < elapsed * 0.55
  return (now, position, blocked, tz) => {
    if (sent) return false
    const last = points[points.length - 1]
    if (blocked || !Number.isFinite(position) || position <= 0) {
      reset()
      return false
    }
    if (last && (now - last.t < 500 || now - last.t > 2000 || position < last.ms || position - last.ms > 2000)) reset()
    points.push({ t: now, ms: position })
    while (points.length > 1 && now - points[1].t >= 5500) points.shift()
    const first = points[0]
    if (now - first.t < 5500 || !slow(position - first.ms, now - first.t) || position - last.ms >= 800) {
      suspect = null
      return false
    }
    if (suspect && now - suspect.t < 5500) return false
    const native = tz.avplayClockMs()
    const bandwidth = Number(tz.avplayGetBandwidth())
    const previous = suspect
    suspect = null
    if (!Number.isFinite(native) || Math.abs(native - position) > 900 ||
        !(bandwidth > 0 && bandwidth < bitrate * 0.9)) return false
    suspect = { t: now, ms: native }
    if (!previous || !slow(native - previous.ms, now - previous.t)) return false
    sent = true
    return true
  }
}
