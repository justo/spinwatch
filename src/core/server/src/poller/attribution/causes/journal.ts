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

// Since 25.04 a SMART test is a cron job: cron logs only `cronjob.run <id>`, and
// the test itself shows up in middlewared's sudo record of the command (#228,
// probe testdata/journalctl/). The match spans both shell and argv forms.
const SMART_TEST = /\bcall["',\s]+disk\.smart_test["',\s]+(short|long|conveyance|offline)\b/i;
export const SMART_TEST_PROCESS = 'SMART test';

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
		firstUnix: number;
		lastUnix: number;
		pid: number | null;
		seenBeforeWake: boolean;
		reprDist: number;
		unit: string;
		message: string;
	};
	const byDaemon = new Map<string, Agg>();

	// Keyed by PID so the same sudo's pam lines join the test they belong to.
	const smartTests = new Map<number, string>();
	for (const e of entries) {
		const type = SMART_TEST.exec(e.message)?.[1];
		if (type && e.pid) smartTests.set(e.pid, type.toLowerCase());
	}

	for (const e of entries) {
		const name = smartTests.has(e.pid) ? SMART_TEST_PROCESS : daemonName(e);
		const ts = Math.floor(new Date(e.at).getTime() / 1000);
		const dist = Math.abs(ts - wakeUnix);
		const g = byDaemon.get(name);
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
			byDaemon.set(name, {
				firstUnix: ts,
				lastUnix: ts,
				pid: e.pid || null,
				seenBeforeWake: ts <= wakeUnix,
				reprDist: dist,
				unit: e.unit,
				message: e.message,
			});
		}
	}

	const attrs: WakeAttribution[] = [];
	for (const [name, g] of byDaemon) {
		const smartType = name === SMART_TEST_PROCESS && g.pid !== null ? smartTests.get(g.pid) : undefined;
		attrs.push({
			process_name: name,
			// What sudo ran, so schedules/match.ts finds the cron job by its command.
			...(smartType ? { raw_process_name: 'midclt' } : {}),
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
			detail: smartType ? `SMART ${smartType} test · ${g.unit}` : journalDetail(g.unit, g.message),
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
