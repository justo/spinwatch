// Journal cause classifier.
//
// Turns the probe's host-daemon journal entries into wake attributions. Some
// wakes never touch a watched mountpoint as a userspace file op — SMART polling
// (smartd), TrueNAS middleware disk polling (middlewared), ZFS event daemon
// notices (zed), SMB browsing (smbd) — yet they spin a parked drive up. journald
// is where those leave a trace.
//
// This evidence is circumstantial (a log line near the wake, not proof the
// daemon touched the disk), so a pre-wake entry is classified 'medium', never
// 'high'. The #51 provenance stages refine cross-source ranking; until then a
// journal cause becomes a wake's primary only when no stronger file/zfs/txg
// cause precedes it.
//
// Sibling of ./zfs and ./txg — a non-file cause is a file here plus a call in
// the poll loop, with no change to the file-event pipeline.

import type { JournalEntry } from '../../probe-client';
import type { WakeAttribution } from '../../../db';
import { SMART_TEST_PROCESS, smartTestType } from '../../../schedules/smartTest';

export { SMART_TEST_PROCESS };

// How far apart cron's `cronjob.run` line and the sudo it led to may be.
const CRON_RUN_LINK_SECONDS = 60;

// buildJournalAttributions collapses entries by daemon into one attribution
// each, spanning that daemon's first..last log time in the window. A daemon seen
// before the wake is a candidate cause (medium); one seen only after is a likely
// responder to the spin-up (low).
export function buildJournalAttributions(
	entries: JournalEntry[],
	wakeAt: Date,
	pool: string | null,
): WakeAttribution[] {
	// Null-tolerant: a probe that predates the nil-slice fix answers `null` here.
	if (!entries || entries.length === 0) return [];
	const wakeUnix = Math.floor(wakeAt.getTime() / 1000);

	// reprDist/unit/message track the log line nearest the wake — the most likely
	// explanation — so the UI can show a real journal line, not just the daemon.
	type Agg = {
		name: string;
		firstUnix: number;
		lastUnix: number;
		pid: number | null;
		seenBeforeWake: boolean;
		reprDist: number;
		unit: string;
		message: string;
	};
	const byDaemon = new Map<string, Agg>();

	const unixOf = (e: JournalEntry) => Math.floor(new Date(e.at).getTime() / 1000);

	// Each test keyed by its sudo's PID, so its pam lines join it and two tests
	// in one window stay two.
	const smartTests = new Map<number, { type: string; unit: string; at: number }>();
	for (const e of entries) {
		const type = smartTestType(e.message);
		if (type && e.pid && !smartTests.has(e.pid)) smartTests.set(e.pid, { type, unit: e.unit, at: unixOf(e) });
	}
	// The cron run that started a test is the test too, not a rival cause. cron
	// logs the CMD from a child, so the session it opened just before is joined.
	const runOwner = new Map<number, number>();
	let session: number | null = null;
	for (const e of entries) {
		if (e.comm === 'cron' && /pam_unix\(cron:session\): session opened/.test(e.message)) session = e.pid;
		if (!e.pid || !/\bcronjob\.run\b/.test(e.message)) continue;
		const at = unixOf(e);
		let best: number | null = null;
		for (const [pid, t] of smartTests) {
			const gap = Math.abs(t.at - at);
			if (gap <= CRON_RUN_LINK_SECONDS && (best === null || gap < Math.abs(smartTests.get(best)!.at - at))) best = pid;
		}
		if (best === null) continue;
		runOwner.set(e.pid, best);
		if (session) runOwner.set(session, best);
	}

	for (const e of entries) {
		const owner = smartTests.has(e.pid) ? e.pid : runOwner.get(e.pid);
		const key = owner !== undefined ? `smart:${owner}` : daemonName(e);
		const ts = unixOf(e);
		const dist = Math.abs(ts - wakeUnix);
		const g = byDaemon.get(key);
		if (g) {
			if (ts < g.firstUnix) g.firstUnix = ts;
			if (ts > g.lastUnix) g.lastUnix = ts;
			if (ts <= wakeUnix) g.seenBeforeWake = true;
			if (g.pid === null && e.pid) g.pid = e.pid;
			if (dist < g.reprDist) {
				g.reprDist = dist;
				g.unit = e.unit;
				g.message = e.message;
			}
		} else {
			byDaemon.set(key, {
				name: owner !== undefined ? SMART_TEST_PROCESS : key,
				firstUnix: ts,
				lastUnix: ts,
				pid: owner ?? (e.pid || null),
				seenBeforeWake: ts <= wakeUnix,
				reprDist: dist,
				unit: e.unit,
				message: e.message,
			});
		}
	}

	const attrs: WakeAttribution[] = [];
	for (const g of byDaemon.values()) {
		const test = g.name === SMART_TEST_PROCESS && g.pid !== null ? smartTests.get(g.pid) : undefined;
		attrs.push({
			process_name: g.name,
			// What sudo ran, so schedules/match.ts finds the cron job by its command
			// and test type. The score wins a same-second tie with other daemons.
			...(test ? { raw_process_name: `disk.smart_test ${test.type}`, score: 1 } : {}),
			pid: g.pid,
			container_id: null,
			container_name: null,
			pool,
			source: 'journal',
			read_count: 0,
			write_count: 0,
			first_event_at: g.firstUnix,
			last_event_at: g.lastUnix,
			confidence: g.seenBeforeWake ? 'medium' : 'low',
			detail: test
				? [`SMART ${test.type.toLowerCase()} test`, test.unit].filter(Boolean).join(' · ')
				: journalDetail(g.unit, g.message),
		});
	}
	return attrs;
}

// journalDetail renders the representative line: "<unit> · <message>", dropping
// either part when absent and truncating long messages for the UI.
function journalDetail(unit: string, message: string): string | null {
	const msg = message.length > 120 ? message.slice(0, 117) + '…' : message;
	if (unit && msg) return `${unit} · ${msg}`;
	return unit || msg || null;
}

// daemonName labels the attribution by the most human-meaningful identifier the
// entry carries: the process comm, else the systemd unit without its .service
// suffix.
function daemonName(e: JournalEntry): string {
	if (e.comm) return e.comm;
	if (e.unit) return e.unit.replace(/\.service$/, '');
	return 'unknown';
}
