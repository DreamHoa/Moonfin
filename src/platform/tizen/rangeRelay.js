import workerSource from './rangeWorker.js?raw'
import { seekReader } from './seekReader.js'

// Only opt in when the TV can provide a private local socket. Unsupported
// firmware, a failed bind or a slow worker should leave native playback alone.
// heard gets what the sped-up sound costs, now and then.
export async function startRangeRelay(source, size, failed, mode, speed, heard) {
  if (!window.tizentvwasm || !Number.isSafeInteger(size) || size <= 0 || !/^https?:\/\//i.test(source)) return null
  let worker, url, plan
  const reader = seekReader(source, size)
  try {
    const scripts = []
    if (speed) {
      const [{ speedPlan }, core, codec, stream, index] = await Promise.all([
        import('./speedPlan.js'), import('virtual:speedcore'),
        import('./speedCodec.js?raw'), import('./speedStream.js?raw'), reader.speedHeader(),
      ])
      plan = speedPlan(index.head, speed, index.cues)
      scripts.push(core.default, '\n', codec.default, '\n', stream.default, '\n')
    }
    url = URL.createObjectURL(new Blob([...scripts, workerSource], { type: 'text/javascript' }))
    worker = new Worker(url)
  } catch {
    reader.cancel()
    return null
  } finally {
    if (url) URL.revokeObjectURL(url)
  }
  return new Promise(resolve => {
    let ready = false, closed = false, armed
    // seekTo can block the network loader until AVPlay receives the first
    // bytes. Wait for the worker to own them before entering native code.
    async function seek(ms, jump) {
      // Never feed an unmodified prefix to the accelerated decoder. Reopen
      // at the mapped IDLE time instead.
      if (speed) return false
      const prefix = await reader.load(ms)
      if (!prefix || closed) return false
      try {
        const accepted = await new Promise(ok => {
          const deadline = setTimeout(() => ok(false), 500)
          armed = value => { clearTimeout(deadline); ok(value) }
          worker.postMessage({ prefix }, [prefix.bytes.buffer])
        })
        if (!accepted || closed) return false
        await jump(prefix.aim)
        return true
      } catch {
        return false
      } finally {
        armed = null
        if (!closed) worker.postMessage('clear')
      }
    }
    const close = () => {
      closed = true
      reader.cancel()
      armed?.(false)
      clearTimeout(timer)
      worker.onmessage = worker.onerror = null
      worker.postMessage(null)
      setTimeout(() => worker.terminate(), 250)
    }
    const error = () => {
      if (ready) return failed()
      close()
      resolve(null)
    }
    const timer = setTimeout(error, speed ? 7000 : 1500)
    worker.onerror = error
    worker.onmessage = ({ data }) => {
      if (data === 'armed') return armed?.(true)
      if (!data) return error()
      if (data.speed) return heard?.(data.speed)
      clearTimeout(timer)
      ready = true
      resolve({ url: data, close, seek, near: reader.near, speed: plan?.rate || 1 })
    }
    worker.postMessage({ source, size, mode, plan })
  })
}
