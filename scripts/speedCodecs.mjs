import { readFileSync } from 'node:fs'
import { transformSync } from '@babel/core'
import presetEnv from '@babel/preset-env'

// The Dolby module built by vendor/speedcore/build.sh, for a classic worker: Tizen has
// no module loader there. Keep the embedded binary away from the transpiler.
export function coreSource() {
  const raw = readFileSync(new URL('../vendor/speedcore/speedcore.js', import.meta.url), 'utf8')
  const glue = raw.replace(/if\s*\(typeof exports[\s\S]*$/, '')
  const at = glue.lastIndexOf('data:application/octet-stream;base64,'), end = glue.indexOf(glue[at-1], at)
  if (at < 0 || end < at) throw Error('Unexpected speedcore module')
  const code = transformSync(glue.slice(0,at) + '__SPEEDCORE__' + glue.slice(end), {
    presets: [[presetEnv, { targets: 'chrome 76', modules: false }]], configFile: false, babelrc: false, compact: true,
  }).code
  if (code.split('__SPEEDCORE__').length !== 2) throw Error('Unexpected speedcore module')
  return code.replace('__SPEEDCORE__', () => glue.slice(at,end)) + '\n'
}

const wanted = () => process.env.PLATFORM === 'tizen' && process.env.MOONFIN_FLAVOR === 'test'
export const speedCodecs = {
  name: 'tizen-speedcore',
  resolveId(id) { if (id === 'virtual:speedcore') return '\0speedcore' },
  load(id) {
    if (id === '\0speedcore') return 'export default ' + JSON.stringify(wanted() ? coreSource() : '')
  },
  generateBundle() {
    if (!wanted()) return
    const source = readFileSync(new URL('../vendor/speedcore/LICENSE.md', import.meta.url), 'utf8')
    this.emitFile({ type: 'asset', fileName: 'licenses/speed-audio.txt', source })
  },
}
