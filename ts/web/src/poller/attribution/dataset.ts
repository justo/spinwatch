// Path → ZFS dataset resolution.
//
// The probe exposes a mountpoint→dataset table on /health (gathered from
// `zfs mount -j`). Mapping an event's file path to its dataset is a longest-
// prefix match: /mnt/tank/media/a.mkv under {/mnt/tank: tank, /mnt/tank/media:
// tank/media} resolves to tank/media. Kept web-side per the minimal-probe design.

export function resolveDataset(path: string, mountTable?: Record<string, string>): string | null {
  if (!mountTable) return null
  let best: string | null = null
  let bestLen = -1
  for (const [mountpoint, dataset] of Object.entries(mountTable)) {
    const prefix = mountpoint.endsWith('/') ? mountpoint : mountpoint + '/'
    if ((path === mountpoint || path.startsWith(prefix)) && mountpoint.length > bestLen) {
      best = dataset
      bestLen = mountpoint.length
    }
  }
  return best
}
