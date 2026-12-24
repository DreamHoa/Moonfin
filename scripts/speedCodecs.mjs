import { readFileSync } from 'node:fs'
import { transformSync, parseSync } from '@babel/core'
import presetEnv from '@babel/preset-env'

// The upstream single-file modules embed binary as JS string literals. Keep
// those bytes away from the legacy minifier, and run the glue in a classic
// worker (no module loader or external requests on Tizen).
export function codecSource(name) {
  const pkg = name === 'aac' ? 'encode-aac-fdk/src/fdk' : 'decode-eac3/src/eac3'
  const path = new URL('../node_modules/@audio/' + pkg + '.wasm.js', import.meta.url)
  const raw = readFileSync(path, 'utf8')
  const marker = 'function findWasmBinary(){return binaryDecode('
  const start = raw.indexOf(marker) + marker.length
  const end = raw.lastIndexOf("')}", raw.indexOf('function getBinarySync',start)) + 1
  if (start < marker.length || end <= start) throw Error('Unexpected audio module')
  const tree = parseSync('(' + raw.slice(start,end) + ')', { configFile: false, babelrc: false })
  const value = tree.program.body[0]?.expression.value
  if (!value) throw Error('Invalid audio module')
  const bytes = Buffer.from(value,'latin1')
  if (!WebAssembly.validate(bytes)) throw Error('Invalid audio binary')
  const source = raw.slice(0,start) + "atob('" + bytes.toString('base64') + "')" + raw.slice(end)
  const glue = source.replace('import.meta.url', "''").replace(/export default (\w+);/, 'return $1')
  const code = transformSync('(function(){' + glue + '})()', {
    presets: [[presetEnv, { targets: 'chrome 76', modules: false }]],
    configFile: false, babelrc: false, compact: true,
  }).code
  return 'const make_' + name + '=' + code + '\n'
}

export const speedCodecs = {
  name: 'tizen-speed-audio',
  resolveId(id) { if (id === 'virtual:speed-codecs') return '\0speed-codecs' },
  load(id) {
    if (id !== '\0speed-codecs') return
    if (process.env.PLATFORM !== 'tizen' || process.env.MOONFIN_FLAVOR !== 'test') return "export default ''"
    return 'export default ' + JSON.stringify(codecSource('eac3') + codecSource('aac'))
  },
  generateBundle() {
    if (process.env.PLATFORM !== 'tizen' || process.env.MOONFIN_FLAVOR !== 'test') return
    const files = ['decode-eac3/LICENSE', 'decode-eac3/LICENSE.ffmpeg',
      'encode-aac-fdk/LICENSE', 'encode-aac-fdk/LICENSE.fdk-aac']
    const source = files.map(f => f + '\n' + readFileSync(new URL('../node_modules/@audio/' + f, import.meta.url), 'utf8')).join('\n\n')
    this.emitFile({ type: 'asset', fileName: 'licenses/speed-audio.txt', source })
  },
}
