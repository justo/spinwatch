// Platter I/O per drive from GET /api/platter-io (#402). A step with no entry was
// not sampled, which is not the same as a step whose drive did nothing.
export type PlatterIoStep = {
	at: number; // unix seconds, start of the step
	reads: number;
	writes: number;
	sectors_read: number; // 512-byte units, as the kernel counts them
	sectors_written: number;
	measured: number; // buckets in the step read across; zero I/O over these is provably idle
	reset: number; // buckets whose counters went backwards — not measured
};

export type PlatterIoSeries = {
	disk_id: number;
	steps: PlatterIoStep[];
};

export type PlatterIoResponse = {
	bucket_seconds: number; // recording resolution
	step_seconds: number; // a multiple of bucket_seconds, chosen for the visible span
	recorded_to: number | null; // unix seconds the newest recorded bucket ends, any drive
	disks: PlatterIoSeries[];
};

// The recorder trails the clock by a bucket, its settle delay and a poll; a gap
// that young is pending, not missing. Older, it is a recorder that stopped.
export const PENDING_MS = 5 * 60_000;
