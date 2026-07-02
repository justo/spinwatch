// The shared −24h … NOW scale that sits under a 24h timeline bar. Used by both
// the dashboard's DriveStatePanel and the Timeline page's per-drive cards.
export function TimeAxis({ inset = 0 }: { inset?: number }) {
  return (
    <div className="ds-axis" style={inset ? { paddingLeft: inset } : undefined}>
      <span>−24h</span>
      <span>−18h</span>
      <span>−12h</span>
      <span>−6h</span>
      <span>NOW</span>
    </div>
  )
}
