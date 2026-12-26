// node scripts/patch-renderer.check.mjs
// Every patch in patch-renderer.mjs is in node_modules, and the patched text layout cuts and clamps
// as CSS does.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { dirname, join } from 'node:path'

const here = dirname(fileURLToPath(import.meta.url))
const run = spawnSync(process.execPath, [join(here, 'patch-renderer.mjs')], { env: { ...process.env, PATCH_CHECK: '1' }, encoding: 'utf8' })
assert.equal(run.status, 0, run.stderr)

const root = process.env.PATCH_ROOT || join(here, '..')
const { wrapText, truncateLineEnd } = await import(pathToFileURL(join(root, 'node_modules/@solidtv/renderer/dist/src/core/text-rendering/TextLayoutEngine.js')).href)
// Every character 10 wide, the ellipsis too, and the "r," pair kerned 3 narrower.
const measure = (text) => text.length * 10 - 3 * (text.split('r,').length - 1)
const lines = (text, maxWidth, maxLines) => wrapText(measure, text, 'f', maxWidth, 0, '…', 'break-word', maxLines)[0].map((l) => l[0])

// The last line cuts at the character that fits, not the word.
assert.deepEqual(lines('Batman and Harley Quinn', 200, 1), ['Batman and Harley Q…'])
// A single line keeps a space it cut after, a clamped last line drops it.
assert.deepEqual(lines('cccccccc dd', 100, 1), ['cccccccc …'])
assert.deepEqual(lines('aaaa bbbb cccccccc dd', 100, 2), ['aaaa bbbb', 'cccccccc…'])
// A cut character takes its kerning with it: "power" is 50 wide here, so with the ellipsis it
// overflows 58 and loses its r.
assert.equal(truncateLineEnd(measure, 'f', 0, 'power,x', measure('power,x'), '', 58, '…', 10)[0], 'powe…')

// Canvas text measures each character (or pair) once per font, lays out as it did, and starts over when a face loads.
const canvasFonts = await import(pathToFileURL(join(root, 'node_modules/@solidtv/renderer/dist/src/core/text-rendering/CanvasFontHandler.js')).href)
let measured = 0
const ctx = { font: '', measureText: (t) => (measured++, { width: [...t].reduce((w, c) => w + (c.charCodeAt(0) > 255 ? 20 : 9 + (c.charCodeAt(0) % 5)), 0) + (ctx.font === 'big' ? 7 : 0) }) }
canvasFonts.init(ctx, ctx)
const useFont = (f) => {
  ctx.font = f
  canvasFonts.measuresFor(f)
}
const overview = '主角在一次意外之后离开家乡，沿途遇到了各种各样的人，也逐渐明白了自己真正想要的东西。'.repeat(6) + ' 2026 Power, Harley Quinn'
const wrapped = (measureWith, spacing) => wrapText(measureWith, overview, 'f', 300, spacing, '…', 'break-word', 4)
for (const spacing of [0, 2]) {
  const plainMeasure = (t) => (spacing ? [...t].reduce((w, c) => w + ctx.measureText(c).width + spacing, 0) : ctx.measureText(t).width)
  useFont(`small${spacing}`)
  const want = wrapped(plainMeasure, spacing)
  measured = 0
  assert.deepEqual(wrapped(canvasFonts.measureText, spacing), want)
  const first = measured
  measured = 0
  assert.deepEqual(wrapped(canvasFonts.measureText, spacing), want)
  assert.ok(measured < 12 && measured < first, `${measured} of ${first} measured again`)
}
useFont('big')
const inBig = canvasFonts.measureText('中', 'f', 0)
useFont('small0')
assert.notEqual(canvasFonts.measureText('中', 'f', 0), inBig)
canvasFonts.forgetWidths()
measured = 0
canvasFonts.measureText('中', 'f', 0)
assert.equal(measured, 1)

// A quad clear of the box around every waiting text is answered without checking each one, and the
// answer is the one checking each would give. Coordinates on a 10px grid land on shared edges often.
const { WebGlRenderer } = await import(pathToFileURL(join(root, 'node_modules/@solidtv/renderer/dist/src/core/renderers/webgl/WebGlRenderer.js')).href)
const { noteText, coversText } = WebGlRenderer.prototype
let seed = 7
const rand = (n) => {
  seed = (seed * 1103515245 + 12345) % 2147483648
  return seed % n
}
const grid = (n) => rand(n) * 10
const bound = (x, y, w, h) => ({ x1: x, y1: y, x2: x + w, y2: y + h })
const plain = {}
const gl = { pendingText: [], pendingTextLen: 0, pendingX1: 0, pendingY1: 0, pendingX2: 0, pendingY2: 0, stage: { defShaderNode: plain } }
for (let round = 0; round < 400; round++) {
  gl.pendingTextLen = 0
  for (let k = 1 + rand(6); k > 0; k--) noteText.call(gl, { renderBound: bound(grid(192), grid(108), grid(40), grid(6)), textProps: { fontSize: 20 * (1 + rand(3)) } })
  for (let q = 0; q < 60; q++) {
    const shader = rand(3) === 0 ? { shaderKey: 'shadow' } : rand(2) ? plain : { shaderKey: 'rounded' }
    const b = bound(grid(220) - 140, grid(130) - 110, grid(60), grid(40))
    const g = shader.shaderKey === 'shadow' ? 128 : 0
    const a = gl.pendingText
    let each = false
    for (let i = 0; i < gl.pendingTextLen; i += 4) {
      if (b.x1 - g < a[i + 2] && b.x2 + g > a[i] && b.y1 - g < a[i + 3] && b.y2 + g > a[i + 1]) each = true
    }
    assert.equal(coversText.call(gl, { renderBound: b, props: { shader } }), each)
  }
}

// A view drawn without a size follows its parent when the parent grows, and a flex child doesn't.
const { ElementNode } = await import(pathToFileURL(join(root, 'node_modules/@solidtv/solid/dist/src/core/elementNode.js')).href)
const box = new ElementNode('view')
const filled = new ElementNode('view')
const flexed = new ElementNode('view')
filled.rendered = flexed.rendered = true
filled._calcHeight = flexed._calcHeight = filled._calcWidth = true
filled.y = 10
flexed.display = 'flex'
flexed.h = 50
box.children.push(filled, flexed)
box.h = 2000
box.w = 1526
assert.equal(filled.h, 1990)
assert.equal(filled.w, 1526)
assert.equal(flexed.h, 50)

// Shader props share one set of accessors per shader type, and each node still reads and writes its
// own values, through a prop's resolve or set where it has one.
const { CoreShaderNode } = await import(pathToFileURL(join(root, 'node_modules/@solidtv/renderer/dist/src/core/renderers/CoreShaderNode.js')).href)
let renders = 0
const shaderType = { props: { radius: { default: 0, resolve: (v) => v * 2 }, color: 0, spread: { default: 1, set: (v, p) => { p.spread = v + 1 } } } }
const stage = { requestRender: () => renders++ }
const a = new CoreShaderNode('k', shaderType, stage, { radius: 0, color: 0, spread: 1 })
const b = new CoreShaderNode('k', shaderType, stage, { radius: 4, color: 9, spread: 1, extra: 3 })
a.props.radius = 5
a.props.color = 7
a.props.spread = 2
assert.deepEqual([a.resolvedProps.radius, a.resolvedProps.color, a.resolvedProps.spread], [10, 7, 3])
assert.deepEqual([b.props.radius, b.props.color, b.props.extra], [4, 9, 3])
assert.equal(Object.getPrototypeOf(a.props), Object.getPrototypeOf(b.props))
assert.equal(renders, 3)
let flagged = 0
b.update = () => {}
b.node = { setUpdateType: () => flagged++ }
b.props.extra = 8
assert.equal(b.resolvedProps.extra, 8)
assert.equal(flagged, 1)

// Text in a font launch skipped asks for its atlas and takes SDF. A font with no atlas takes canvas.
const { Stage } = await import(pathToFileURL(join(root, 'node_modules/@solidtv/renderer/dist/src/core/Stage.js')).href)
const registered = {}
const asked = []
const fakeStage = {
  fontHandlers: { sdf: { canRenderFont: (p) => registered[p.fontFamily] === true } },
  textRenderers: { sdf: 'sdf', canvas: 'canvas' },
  hasCanvasEngine: true,
  loadFontOnDemand: (family) => {
    asked.push(family)
    if (family === 'lazy') registered[family] = true
  },
}
assert.equal(Stage.prototype.resolveTextRenderer.call(fakeStage, { fontFamily: 'lazy' }), 'sdf')
assert.equal(Stage.prototype.resolveTextRenderer.call(fakeStage, { fontFamily: 'lazy' }), 'sdf')
assert.equal(Stage.prototype.resolveTextRenderer.call(fakeStage, { fontFamily: 'lazy-web' }), 'canvas')
assert.deepEqual(asked, ['lazy', 'lazy-web'])

// Every atlas stores its kerning as the renderer's table, with Roboto's "AV" kerned.
const { readdirSync, readFileSync } = await import('node:fs')
const fonts = join(here, '../public/fonts')
for (const f of readdirSync(fonts).filter((n) => n.endsWith('.msdf.json'))) {
  const data = JSON.parse(readFileSync(join(fonts, f), 'utf8'))
  assert.equal(data.kernings, undefined, f)
  for (const set of Object.values(data.kerningTable)) assert.equal(typeof data.kerningSets[set], 'object', f)
}
const roboto = JSON.parse(readFileSync(join(fonts, 'Roboto-Regular.msdf.json'), 'utf8'))
assert.ok(roboto.kerningSets[roboto.kerningTable[86]][65] < 0)
console.log('patch-renderer ok')
