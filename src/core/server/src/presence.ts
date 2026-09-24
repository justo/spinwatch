// One definition of "the probe can still see this disk", shared by the alert
// that reports a disappearance and the API that has to stop drawing one (#286).
export const MISSED_INTERVALS = 5;
export const MIN_GRACE_SECONDS = 150;

// Stamps older than this count as absent. Seconds, matching disks.last_seen_at.
export function absenceCutoff(pollIntervalSeconds: number, now: number): number {
	return now - Math.max(MISSED_INTERVALS * pollIntervalSeconds, MIN_GRACE_SECONDS);
}

// A null cutoff means we are in no position to call anything absent — see
// probeIsRecordingAt. Never observed at all is not present either: no report
// stands behind it.
export function isPresent(lastSeenAt: number | null | undefined, cutoff: number | null): boolean {
	if (cutoff === null) return true;
	return lastSeenAt != null && lastSeenAt >= cutoff;
}

type ConfigMap = Record<string, string | undefined>;

// Probe-level grace, distinct from a disk's: shorter, because this asks whether
// the probe answered at all.
const PROBE_MISSED_INTERVALS = 3;
const PROBE_MIN_GRACE_SECONDS = 90;

export function probeContactIsFreshAt(config: ConfigMap, now: number): boolean {
	const last = parseInt(config.probe_last_contact ?? '', 10);
	if (!Number.isFinite(last)) return false;
	const interval = parseIntOr(config.poll_interval_seconds, 30);
	return now - last < Math.max(PROBE_MISSED_INTERVALS * interval, PROBE_MIN_GRACE_SECONDS);
}

// Whether the probe is both reachable and able to do its job. While it is not,
// every stamp ages at once, so absence says nothing about any individual drive
// — that story belongs to probe_unreachable and probe_incompatible.
export function probeIsRecordingAt(config: ConfigMap, now: number): boolean {
	if (!probeContactIsFreshAt(config, now)) return false;
	// Absent means no verdict (a probe predating #33), which is not a failure.
	if (config.probe_compat_ok === '0') return false;
	// Up and passing, but pool membership not read yet: nothing is recorded (#231).
	return config.probe_discovery_pending !== '1';
}

// The cutoff to judge disks by, or null while the probe is not recording.
export function diskAbsenceCutoff(config: ConfigMap, now: number): number | null {
	if (!probeIsRecordingAt(config, now)) return null;
	return absenceCutoff(parseIntOr(config.poll_interval_seconds, 30), now);
}

export function parseIntOr(v: string | undefined, fallback: number): number {
	const n = parseInt(v ?? '', 10);
	return Number.isFinite(n) && n > 0 ? n : fallback;
}
