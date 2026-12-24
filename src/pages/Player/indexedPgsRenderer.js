// libpgs 0.8's main-thread renderer guesses the next frame from timestamps already
// parsed. With a progressive stream a future frame can still be on the network.
// The MKV index identifies the active composition even at the end of a long gap.
export const indexedPgsRenderer = (renderer, source, at) => {
  const impl = renderer.implementation
  const pgs = impl?.pgs
  let previous = at
  let disposed = false
  const indexed = Array.isArray(pgs?.displaySets) && Array.isArray(pgs.updateTimestamps) &&
    typeof pgs.cacheSubtitleAtIndex === 'function' && typeof impl.renderAtIndex === 'function'
  if (indexed) {
    // Caching an absent display set saves undefined even after it arrives.
    const cache = pgs.cacheSubtitleAtIndex.bind(pgs)
    pgs.cacheSubtitleAtIndex = (index) => {
      if (index >= 0 && index < pgs.displaySets.length) cache(index)
    }
    impl.previousTimestampIndex = -2
    // A queued animation frame from the previous track must not repaint the shared canvas.
    if (typeof impl.renderer?.draw === 'function') {
      const draw = impl.renderer.draw.bind(impl.renderer)
      impl.renderer.draw = (data) => { if (!disposed) draw(data) }
    }
  }

  return {
    needsRestart: (t) => source.needsRestart(t, previous),
    renderAtTimestamp(t) {
      if (disposed) return
      previous = t
      if (!indexed) return renderer.renderAtTimestamp(t)
      const pts = source.cueTimestampAt(t)
      impl.renderAtIndex(pts == null ? -1 : pgs.updateTimestamps.lastIndexOf(pts))
    },
    dispose() {
      disposed = true
      source.dispose()
      renderer.dispose()
    },
  }
}
