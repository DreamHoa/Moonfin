// Classic worker. Turns the packets of one 48 kHz Dolby track into packets of the same
// codec at the selected speed: AC-3 stays AC-3, E-AC-3 stays E-AC-3, with the supported channels, bounded bitrate
// and loudness words. eac3 is the track's codec. open() reads the first packet, write() takes one packet and returns
// the source milliseconds in it, read() hands back finished packets in order.
function speedCodec(core, eac3, report, speed) {
  if (![1.25, 1.5, 2].includes(speed)) throw Error('rate')
  const ready = []
  const stats = { sourceMs: 0, workMs: 0, slowestMs: 0, bitrate: 0, lost: 0 }
  let input = 0, sent = 0, consecutive = 0

  // Every new packet has to fit the place of an old one, and lasts 32 ms like it.
  function rate(room, channels) {
    if (eac3) return Math.min(Math.floor(room/2)*500, channels === 6 ? 1024000 : 448000)
    const table = [96,112,128,160,192,224,256,320,384,448,512,576,640]
    const kbps = table.filter(r => r*4 <= room).pop()
    if (!kbps) throw Error('audio capacity')
    return 1000*kbps
  }
  function drain(final) {
    for (;;) {
      const n = core._sc_read(final ? 1 : 0)
      if (n < 0) throw Error('encode '+n)
      if (!n) return
      const p = core._sc_packet()
      ready.push(core.HEAPU8.slice(p,p+n))
      if (final) return
    }
  }
  function tell(force) {
    // AVPlay's index probes are too short to say anything.
    if (!report || stats.sourceMs < 3000 || (!force && stats.sourceMs-sent < 15000)) return
    sent = stats.sourceMs
    report({ bitrate: stats.bitrate, lost: stats.lost, slowestMs: Math.round(stats.slowestMs),
      // Above 1 the TV keeps up with playback.
      timesRealtime: Math.round(stats.sourceMs/speed/Math.max(1,stats.workMs)*10)/10 })
  }
  // A failed relay posts its failure before close(). Report lost audio now,
  // even during the first three seconds, without rating a short index probe.
  function lost() {
    stats.lost++
    if (report) report({ lost: stats.lost })
  }
  return {
    // A Dolby frame plays for 32 ms. The MKV grid is in source time.
    period: 32 * speed,
    open(packet, laced, start) {
      if (packet.length < 8 || packet[0] !== 11 || packet[1] !== 119) throw Error('sync')
      const plus = packet[5] >> 3 > 10
      const mode = plus ? packet[4] >> 1 & 7 : packet[6] >> 5
      // The core encodes mono, stereo or 5.1. Reject short E-AC-3 frames
      // and other layouts before emitting packets with the wrong track header.
      if (plus !== eac3 || (plus && (packet[4] >> 4) !== 3)) throw Error('audio frame')
      if (![1,2,7].includes(mode)) throw Error('audio layout')
      const lfe = plus ? packet[4] & 1 : (packet[6] >> (mode === 7 ? 0 : mode === 2 ? 2 : 4)) & 1
      if (!!lfe !== (mode === 7)) throw Error('audio layout')
      const channels = mode === 7 ? 6 : mode
      // speedStream can reuse a fixed lace when individual headers do not fit.
      stats.bitrate = rate(packet.length,channels)
      if (!input) input = core._malloc(65536)
      core._sc_rate(speed)
      const n = core._sc_open(eac3 ? 1 : 0, channels, stats.bitrate, start)
      if (n !== 1536) throw Error('open '+n)
    },
    write(packet) {
      if (packet.length > 65536) throw Error('packet')
      const from = performance.now()
      core.HEAPU8.set(packet,input)
      let n = core._sc_write(input,packet.length)
      if (n < 0) {
        lost()
        if (!stats.sourceMs) throw Error('decode '+n)
        // Preserve timing for isolated damage. At 48 kHz three consecutive
        // failures mean 96 ms of missing source audio. Let the player reopen
        // the original instead of encoding silence for the rest of the film.
        if (++consecutive >= 3) throw Error('consecutive audio decode failures')
        core._sc_silence(1536)
        n = 1536
      } else consecutive = 0
      // Shorter packets could never hold a new frame.
      if (n < 1536) throw Error('decode '+n)
      drain(false)
      const took = performance.now()-from
      stats.workMs += took
      stats.slowestMs = Math.max(stats.slowestMs,took)
      stats.sourceMs += n/48
      tell(false)
      return n/48
    },
    silence(ms) {
      for (let left = Math.round(ms*48); left > 0; left -= 1536) {
        core._sc_silence(Math.min(1536,left))
        drain(false)
      }
    },
    read(final) {
      if (!ready.length && final && input) drain(true)
      return ready.shift()
    },
    lost,
    close() {
      tell(true)
      if (input) { core._sc_close(); core._free(input) }
      input = 0
    },
  }
}
