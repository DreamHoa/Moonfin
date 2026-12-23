import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { setImmediate as tick } from 'node:timers/promises'

const source = readFileSync(new URL('./rangeWorker.js', import.meta.url), 'utf8')
const block = 4 * 1024 * 1024
const size = 10 * block
function setup(mode = 'two') {
  const calls = [], messages = [], output = []
  let incoming, pump, addr, writable = true
  const net = {
    create: () => 1, bind: (_, a) => { addr = a }, getSockName: () => addr, listen() {}, close() {},
    poll: ([p]) => p.id === 1 ? !!incoming : writable, accept4: () => 2,
    recv(_, bytes) { bytes.set(incoming); const length = incoming.length; incoming = null; return length },
    send(_, bytes) {
      const length = Math.min(65536, bytes.length)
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
    self, TextEncoder, TextDecoder, crypto, AbortController, setTimeout, clearTimeout,
    setInterval: fn => { pump = fn }, postMessage: m => messages.push(m),
    fetch: (_, { headers, signal, credentials }) => new Promise((resolve, reject) => {
      const [start, end] = headers.Range.slice(6).split('-').map(Number)
      signal.addEventListener('abort', () => reject(Error('cancel')))
      calls.push({ start, end, signal, credentials, reply: (status = 206, range = 'bytes ' + start + '-' + end + '/' + size, delta = 0) =>
        resolve(new Response(new Uint8Array(end - start + 1 + delta).fill(start / block + 1),
          { status, headers: { 'Content-Range': range } })) })
    }),
  })
  self.onmessage({ data: { source: 'https://example.invalid/file', size, mode } })
  const path = new URL(messages[0]).pathname
  function get(range, target = path) {
    incoming = new TextEncoder().encode('GET ' + target + ' HTTP/1.1\r\nRange: bytes=' + range + '\r\n\r\n')
    pump()
  }
  return { calls, output, messages, get, pump, blockWrites: () => { writable = false },
    post: data => self.onmessage({ data }), close: () => self.onmessage({ data: null }) }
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
    if (count === 8) break
    assert.equal(w.calls.length, count + 1)
    pending[lane] = w.calls.at(-1)
    assert.equal(pending[lane].start, count * block)
    assert.equal(pending[lane].credentials, expected[lane])
  }
  assert.equal(w.calls.length, 8, 'backpressure limits queued media to 32 MiB')
  w.get('19-')
  assert.ok(w.calls.slice(0, 8).every(c => c.signal.aborted))
  assert.deepEqual(w.calls.slice(8).map(c => c.credentials), expected)
  w.close()
  assert.ok(w.calls.at(-1).signal.aborted)
}
for (const args of [[200], [206, 'bytes 0-9/10'], [206, undefined, -1]]) {
  const w = setup()
  w.get('0-9')
  w.calls[0].reply(...args)
  await tick()
  assert.equal(w.messages.at(-1), null, 'invalid range terminates relay')
  assert.equal(w.output.length, 1)
}
