// Classic worker. Turns the packets of one 48 kHz Dolby track into packets of the same
// codec at 1.5x: AC-3 stays AC-3, E-AC-3 stays E-AC-3, with the source's channels, bitrate
// and loudness words. eac3 is the track's codec. open() reads the first packet, write() takes one packet and returns
// the source milliseconds in it, read() hands back finished packets in order.
function speedCodec(core, eac3, report) {
  const ready = []
  const stats = { sourceMs: 0, workMs: 0, slowestMs: 0, bitrate: 0, lost: 0 }
  let input = 0, sent = 0

  // Every new packet has to fit the place of an old one, and lasts 32 ms like it.
  function rate(room, channels) {
    if (eac3) return Math.min(Math.floor(room/2)*500, channels === 6 ? 1024000 : 448000)
    const table = [96,112,128,160,192,224,256,320,384,448,512,576,640]
    return 1000*(table.filter(r => r*4 <= room).pop() || 96)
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
      // Above 1 the TV keeps up with 1.5x playback.
      timesRealtime: Math.round(stats.sourceMs/1.5/Math.max(1,stats.workMs)*10)/10 })
  }
  return {
    // Source time one new packet covers: 32 ms at 1.5x.
    period: 48,
    open(packet, laced, start) {
      if (packet.length < 8 || packet[0] !== 11 || packet[1] !== 119) throw Error('sync')
      const plus = packet[5] >> 3 > 10
      const mode = plus ? packet[4] >> 1 & 7 : packet[6] >> 5
      const lfe = plus && packet[4] & 1
      const channels = mode > 2 || lfe ? 6 : mode === 1 ? 1 : 2
      stats.bitrate = rate(laced ? packet.length-8 : packet.length,channels)
      if (!input) input = core._malloc(65536)
      const n = core._sc_open(eac3 ? 1 : 0, channels, stats.bitrate, start)
      if (n !== 1536) throw Error('open '+n)
    },
    write(packet) {
      if (packet.length > 65536) throw Error('packet')
      const from = performance.now()
      core.HEAPU8.set(packet,input)
      let n = core._sc_write(input,packet.length)
      if (n < 0 && stats.sourceMs) {
        core._sc_silence(1536)
        n = 1536
      }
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
    lost() { stats.lost++ },
    close() {
      tell(true)
      if (input) { core._sc_close(); core._free(input) }
      input = 0
    },
  }
}
