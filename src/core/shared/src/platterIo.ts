// Completed platter I/O per drive across a timeline window (#402), from
// GET /api/platter-io. Recorded continuously from /proc/diskstats in one-minute
// buckets and served summed into `step_seconds` steps. A step with no entry was
// not sampled, which is not the same as a step whose drive did nothing.
export type PlatterIoStep = {
	at: number; // unix seconds, start of the step
	reads: number;
	writes: number;
	sectors_read: number; // 512-byte units, as the kernel counts them
	sectors_written: number;
	// Buckets in the step whose counters were read across it. Zero I/O with
	// `measured > 0` is a drive provably idle; one with only `reset` buckets is
	// not known either way.
	measured: number;
	reset: number; // buckets whose counters went backwards — a reboot or a reused name
};

export type PlatterIoSeries = {
	disk_id: number;
	steps: PlatterIoStep[];
};

export type PlatterIoResponse = {
	bucket_seconds: number; // recording resolution
	step_seconds: number; // a multiple of bucket_seconds, chosen for the window's width
	disks: PlatterIoSeries[];
};
