import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'
import { coreSource } from '../../../scripts/speedCodecs.mjs'
import { seekReader } from './seekReader.js'
import { speedPlan } from './speedPlan.js'

const source = readFileSync(new URL('./rangeWorker.js', import.meta.url), 'utf8')
const block = 4 * 1024 * 1024
const size = 10 * block
function setup(mode = 'two', speed) {
  const calls = [], messages = [], output = [], deadlines = [], waits = []
  let incoming, pump, addr, writable = true
  const net = {
    create: () => 1, bind: (_, a) => { addr = a }, getSockName: () => addr, listen() {}, close() {},
    poll: ([p]) => p.id === 1 ? !!incoming : writable, accept4: () => 2,
    recv(_, bytes) { bytes.set(incoming); const length = incoming.length; incoming = null; return length },
    send(_, bytes) {
      const length = Math.min(65536, bytes.length, speed?.remaining ?? Infinity)
      if (speed?.remaining != null) speed.remaining -= length
      if (!length) return 0
      output.push(Buffer.from(bytes.subarray(0, length)))
      return length
    },
  }
  const self = { close() {}, tizentvwasm: {
    SocketsManager: net, SockFlags: {}, PollFlags: {}, MsgFlags: {},
    PollFd: class { constructor(id) { this.id = id } },
    NetAddress: class { constructor(_, bytes) { this.bytes = bytes; this.port = 1234 } },
  } }
  runInNewContext(source, {
    self, TextEncoder, TextDecoder, crypto, AbortController, clearTimeout,
    setTimeout(fn, ms) {
      if (ms === 500 || ms === 1000) waits.push({ fn, ms })
      else if (ms === 20000) deadlines.push(fn)
      else return setTimeout(fn, ms)
    },
    setInterval: fn => { pump = fn }, postMessage: m => messages.push(m),
    fetch: (_, { headers, signal, credentials }) => new Promise((resolve, reject) => {
      const [start, end] = headers.Range.slice(6).split('-').map(Number)
      signal.addEventListener('abort', () => reject(Error('cancel')))
      calls.push({ start, end, signal, credentials, drop: () => reject(TypeError('Failed to fetch')), reply: (status = 206, range = 'bytes ' + start + '-' + end + '/' + size, delta = 0) =>
        resolve(new Response(new Uint8Array(end - start + 1 + delta).fill(start / block + 1),
          { status, headers: { 'Content-Range': range } })) })
    }),
    ...speed?.globals,
  })
  const ready = self.onmessage({ data: { source: 'https://example.invalid/file', size: speed?.size ?? size, mode, plan: speed?.plan } })
  function get(range, target = new URL(messages[0]).pathname) {
    incoming = new TextEncoder().encode('GET ' + target + ' HTTP/1.1\r\nRange: bytes=' + range + '\r\n\r\n')
    pump()
  }
  // Runs the retry that is due, after checking how long it was told to wait.
  async function retry(ms) {
    assert.deepEqual(waits.map(x => x.ms), [ms])
    waits.shift().fn()
    await tick()
  }
  return { ready, calls, output, messages, get, pump: () => pump(), deadlines, waits, retry, blockWrites: () => { writable = false },
    post: data => self.onmessage({ data }), close: () => self.onmessage({ data: null }) }
}
// Different encoder starting points give different bytes even when the audio
// is on the same time grid. One range response must finish the other's packet.
{
  const media = new Uint8Array(readFileSync(new URL('../../../vendor/speedcore/test/dolby.mkv', import.meta.url)))
  const core = await Function('process', coreSource()+'return make_speedcore()')(undefined)
  const raw = name => readFileSync(new URL('./'+name+'.js', import.meta.url), 'utf8')
  const codecs = Function(raw('speedStream')+raw('speedCodec')+'\nreturn { speedStream, speedCodec }')()
  let reads = 0
  async function fetch(_, { headers }) {
    reads++
    const [a,b] = headers.Range.slice(6).split('-').map(Number)
    return new Response(media.slice(a,b+1), { status: 206, headers: { 'Content-Range': 'bytes '+a+'-'+b+'/'+media.length } })
  }
  const nativeFetch = globalThis.fetch
  globalThis.fetch = fetch
  const index = await seekReader('local', media.length).speedHeader().finally(() => { globalThis.fetch = nativeFetch })
  for (const [ordinal,codec] of [[0,'ac3'],[1,'eac3']]) for (const rate of [1.25,1.5,2]) {
    const plan = speedPlan(index.head.slice(), { ordinal, count: 2, codec, rate }, index.cues)
    const speed = { size: media.length, plan, globals: { ...codecs, fetch, make_speedcore: async () => core } }
    const w = setup('three', speed)
    await w.ready
    async function read(start, end) {
      w.output.length = 0
      w.get(start+'-'+end)
      for (let i=0; i<200; i++) {
        await tick()
        w.pump()
        assert.ok(!w.messages.includes(null))
        if (w.output.slice(1).reduce((n,b) => n+b.length,0) >= end-start+1) break
      }
      const body = Buffer.concat(w.output.slice(1))
      assert.equal(body.length,end-start+1)
      return body
    }
    const all = await read(0, media.length-1)
    const at = all.indexOf(Buffer.from([11,119]),plan.offsets[2])
    assert.ok(at > 0)
    const cut = at+311
    const front = await read(0,cut-1)
    const tail = await read(cut,cut+29)
    assert.ok(tail.equals(all.subarray(cut,cut+30)), codec+' '+rate+' split packet')
    const before = reads
    assert.ok((await read(0,31)).equals(all.subarray(0,32)))
    assert.equal(reads,before,'header probe needs no upstream range')
    const back = await read(cut+23,cut+400)
    assert.ok(Buffer.concat([front,tail,back.subarray(7)]).equals(all.subarray(0,cut+401)))
    // A replacement GET after a short socket write is also a split, even
    // though the original range was open ended. Use a different slot.
    const next = all.indexOf(Buffer.from([11,119]),at+3000)
    assert.ok(next > at)
    w.output.length = 0
    w.get('0-')
    speed.remaining = next+200
    for (let i=0; i<200 && speed.remaining; i++) { await tick(); w.pump() }
    assert.equal(speed.remaining,0)
    delete speed.remaining
    assert.ok(Buffer.concat(w.output.slice(1)).equals(all.subarray(0,next+200)))
    assert.ok((await read(next+200,next+400)).equals(all.subarray(next+200,next+401)))
    w.close()
  }
}
{
  const w = setup()
  w.post({ prefix: { start: 10, bytes: new Uint8Array(131072).fill(73) } })
  assert.equal(w.messages.at(-1), 'armed')
  w.get('11-')
  assert.match(w.output.shift().toString(), /503/)
  assert.equal(w.calls.length, 0)
  w.get('10-')
  assert.match(w.output.shift().toString(), /206/)
  assert.equal(w.calls[0].start, 131082, 'continue immediately after the prepared bytes')
  assert.deepEqual(Buffer.concat(w.output), Buffer.alloc(131072, 73), 'sends before any fetch resolves')
  w.post('clear')
  w.get('999-')
  assert.equal(w.calls[2].start, 999)
  w.close()
}
{
  const w = setup()
  w.get('0-', '/wrong')
  assert.equal(w.calls.length, 0)
  w.get('0-' + (block + 1))
  assert.deepEqual(w.calls.map(c => [c.start, c.end]), [[0, block - 1], [block, block + 1]])
  w.calls[1].reply()
  await tick()
  w.pump()
  assert.equal(w.output.length, 1, 'only headers until the first bytes arrive')
  w.calls[0].reply()
  await tick()
  for (let i = 0; i < 70; i++) w.pump()
  assert.match(w.output[0].toString(), /206 Partial Content/)
  const body = Buffer.concat(w.output.slice(1))
  assert.equal(body.length, block + 2)
  assert.equal(body[block - 1], 1)
  assert.equal(body[block], 2)
  w.close()
}
for (const mode of ['three', 'split', 'two']) {
  const w = setup(mode)
  w.get('0-')
  const expected = ['same-origin', mode === 'split' ? 'omit' : 'same-origin']
  if (mode !== 'two') expected.push('same-origin')
  assert.deepEqual(w.calls.map(c => c.credentials), expected)
  const pending = w.calls.slice()
  w.blockWrites()
  // Hold the first range and refill the remaining slots in completion order.
  for (let i = 0; i < 8; i++) {
    const lane = 1 + i % (expected.length - 1)
    const count = w.calls.length
    pending[lane].reply()
    await tick()
    w.pump()
    if (count === 8) {
      pending.splice(lane, 1) // completed without a refill
      break
    }
    assert.equal(w.calls.length, count + 1)
    pending[lane] = w.calls.at(-1)
    assert.equal(pending[lane].start, count * block)
    assert.equal(pending[lane].credentials, expected[lane])
  }
  assert.equal(w.calls.length, 8, 'backpressure limits queued media to 32 MiB')
  w.get('19-')
  assert.ok(pending.every(c => c.signal.aborted), 'seek cancels every outstanding lane')
  assert.deepEqual(w.calls.slice(8).map(c => c.credentials), expected)
  w.close()
  assert.ok(w.calls.at(-1).signal.aborted)
}
{
  const w = setup('split')
  w.get('0-' + (block + 9))
  w.calls[1].reply(503)
  await tick()
  assert.equal(w.calls.length, 2, 'waits before asking again')
  await w.retry(500)
  assert.equal(w.calls.length, 3)
  assert.equal(w.calls[2].start, block)
  assert.equal(w.calls[2].credentials, 'omit')
  assert.ok(!w.calls[0].signal.aborted)
  w.calls[2].reply()
  w.calls[0].reply()
  await tick()
  for (let i = 0; i < 70; i++) w.pump()
  assert.deepEqual(Buffer.concat(w.output.slice(1)), Buffer.concat([Buffer.alloc(block, 1), Buffer.alloc(10, 2)]))
  w.close()
}
{
  const w = setup()
  w.get('0-9')
  w.calls[0].reply(206, undefined, -3)
  await tick()
  w.pump()
  assert.equal(w.output[1].length, 7)
  await w.retry(500)
  assert.deepEqual([w.calls[1].start, w.calls[1].end], [7, 9])
  w.calls[1].reply()
  await tick()
  w.pump()
  assert.equal(Buffer.concat(w.output.slice(1)).length, 10)
  w.close()
}
{
  const w = setup()
  w.get('0-9')
  // A dropped connection rejects at once. Two spaced retries outlast a second without a network.
  w.calls[0].drop()
  await tick()
  await w.retry(500)
  w.calls[1].drop()
  await tick()
  await w.retry(1000)
  assert.notEqual(w.messages.at(-1), null)
  w.calls[2].reply(503)
  await tick()
  assert.equal(w.calls.length, 3)
  assert.deepEqual(w.waits, [])
  assert.equal(w.messages.at(-1), null, 'the third failure ends the relay')
}
{
  // A seek during the wait drops the old range for good.
  const w = setup()
  w.get('0-9')
  w.calls[0].drop()
  await tick()
  w.get('5-9')
  await w.retry(500)
  assert.deepEqual(w.calls.map(c => c.start), [0, 5])
  assert.notEqual(w.messages.at(-1), null)
  w.close()
}
{
  const w = setup('three')
  w.get('0-')
  w.deadlines[1]()
  await tick()
  await w.retry(500)
  assert.deepEqual(w.calls.map(c => c.signal.aborted), [false, true, false, false])
  assert.equal(w.calls[3].start, block)
  w.get('17-')
  await tick()
  assert.ok(w.calls[3].signal.aborted)
  assert.equal(w.calls.length, 7, 'cancelled jobs cannot retry')
  w.close()
}
for (const args of [[200], [403], [206, 'bytes 0-9/10'], [206, undefined, 1]]) {
  const w = setup()
  w.get('0-9')
  w.calls[0].reply(...args)
  await tick()
  assert.equal(w.messages.at(-1), null, 'invalid range terminates relay')
  assert.deepEqual(w.waits, [], 'without asking again')
  assert.equal(w.output.length, 1)
}
