// ZFS txg causes: data flushes and metadata-only syncs, as eBPF names them (./ebpf.ts).

export const TXG_ATTRIBUTION_LABEL = 'ZFS txg sync';
export const TXG_GUIDANCE_ID = 'zfs-txg-sync';
// ndirty 0 records a write without dirty bytes in the initial txg accounting (#542).
export const TXG_METADATA_LABEL = 'ZFS metadata sync';
export const TXG_METADATA_GUIDANCE_ID = 'zfs-metadata-sync';

// txgDetail summarizes the flush for display: the latest txg number, total bytes
// written across the window's syncs, and the sync count when more than one.
export function txgDetail(latestTxg: number, totalWritten: number, count: number): string {
	const base = `txg ${latestTxg} · ${humanBytes(totalWritten)} flushed`;
	return count > 1 ? `${base} (${count} syncs)` : base;
}

function humanBytes(n: number): string {
	if (n < 1024) return `${n} B`;
	const units = ['KiB', 'MiB', 'GiB', 'TiB'];
	let v = n / 1024;
	let i = 0;
	while (v >= 1024 && i < units.length - 1) {
		v /= 1024;
		i++;
	}
	return `${v.toFixed(v >= 10 ? 0 : 1)} ${units[i]}`;
}
