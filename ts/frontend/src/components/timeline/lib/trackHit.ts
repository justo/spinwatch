// Cursor-Y → track id. The panel stacks each track row in the scroll layer with a
// `data-track-id` attribute; given a pointer offset within the layer we find the
// row whose [offsetTop, offsetTop+offsetHeight) band contains it. Pure over a
// minimal box shape so it unit-tests without real layout (jsdom reports 0 offsets).
export interface TrackBox {
  offsetTop: number
  offsetHeight: number
  getAttribute(name: string): string | null
}

export function pickTrackByOffset(children: ArrayLike<TrackBox>, y: number): string | null {
  for (let i = 0; i < children.length; i++) {
    const el = children[i]
    if (y >= el.offsetTop && y < el.offsetTop + el.offsetHeight) {
      return el.getAttribute('data-track-id')
    }
  }
  return null
}
