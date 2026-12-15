// Journal cause classifier.
//
// Turns the probe's host-daemon journal entries into wake attributions. Some
// wakes never touch a watched mountpoint as a userspace file op — a SMART test
// run by cron, TrueNAS middleware disk polling (middlewared), ZFS event daemon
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
import { matcher, programById } from '../knowledge/registry';
import { toMatchInput } from '../knowledge/types';

export { SMART_TEST_PROCESS };

export const SMART_TEST_GUIDANCE_ID = 'smart-test';

// How far apart cron's `cronjob.run` line and the sudo it led to may be.
const CRON_RUN_LINK_SECONDS = 60;

// Only an accepted sudo invocation is evidence. Diagnostics and environment
// strings can also contain copies of the command.
function smartInvocation(entry: JournalEntry, devices?: string[]): string | null {
	if (entry.comm !== 'sudo' || !entry.message.startsWith('@cee:')) return null;
	try {
		const argv: unknown = JSON.parse(entry.message.slice(5)).sudo?.accept?.runargv;
		if (!Array.isArray(argv) || !argv.every(v => typeof v === 'string')) return null;
		const command = argv.join(' ');
		if (!/^(?:(?:\/\S+\/)?(?:ba)?sh\s+-c\s+)?(?:\/\S+\/)?midclt\s+call\s+disk\.smart_test\b/i.test(command))
			return null;
		const type = smartTestType(command);
		if (!type || !devices?.length) return type;
		const list = command.match(/\bdisk\.smart_test\s+\w+\s+['"]?(\[[^\]]*\])/i)?.[1];
		if (!list) return null;
		const targets: unknown = JSON.parse(list);
		const normalize = (v: string) => v.replace(/^(?:\/dev\/|\{serial\})/, '');
		const members = new Set(devices.map(normalize));
		return Array.isArray(targets) &&
			targets.some(v => typeof v === 'string' && (v === '*' || members.has(normalize(v))))
			? type
			: null;
	} catch {
		return null;
	}
}

// buildJournalAttributions collapses entries by daemon into one attribution
// each, spanning that daemon's first..last log time in the window. A daemon seen
// before the wake is a candidate cause (medium); one seen only after is a likely
// responder to the spin-up (low).
export function buildJournalAttributions(
	entries: JournalEntry[],
	wakeAt: Date,
	pool: string | null,
	devices?: string[],
): WakeAttribution[] {
	// Null-tolerant: a probe that predates the nil-slice fix answers `null` here.
	if (!entries || entries.length === 0) return [];
	const wakeUnix = Math.floor(wakeAt.getTime() / 1000);

	// reprDist/unit/message track the log line nearest the wake — the most likely
	// explanation — so the UI can show a real journal line, not just the daemon.
	type Agg = {
		name: string;
		raw: string | null;
		firstUnix: number;
		lastUnix: number;
		pid: number | null;
		seenBeforeWake: boolean;
		reprDist: number;
		unit: string;
		message: string;
	};
	const byDaemon = new Map<string, Agg>();

	const msOf = (e: JournalEntry) => new Date(e.at).getTime();
	const unixOf = (e: JournalEntry) => Math.floor(msOf(e) / 1000);

	// Each test keyed by its sudo's PID, so its pam lines join it and two tests
	// in one window stay two.
	const smartTests = new Map<number, { type: string; unit: string; at: number }>();
	for (const e of entries) {
		const type = smartInvocation(e, devices);
		if (type && e.pid && !smartTests.has(e.pid)) smartTests.set(e.pid, { type, unit: e.unit, at: msOf(e) });
	}
	// The cron run that started a test is the test too, not a rival cause. cron
	// logs the CMD from a child, so the session it opened just before is joined.
	const runs: { pid: number; session: number | null; at: number }[] = [];
	let session: number | null = null;
	for (const e of entries) {
		if (e.comm === 'cron' && /pam_unix\(cron:session\): session opened/.test(e.message)) session = e.pid;
		if (e.pid && /\bcronjob\.run\b/.test(e.message)) runs.push({ pid: e.pid, session, at: msOf(e) });
	}
	// Every middleware cron job runs as `cronjob.run`, so a test claims one run:
	// another job firing the same minute stays a cause of its own.
	const runOwner = new Map<number, number>();
	const claimed = new Set<(typeof runs)[number]>();
	for (const [pid, t] of smartTests) {
		let best: (typeof runs)[number] | null = null;
		for (const r of runs) {
			const gap = Math.abs(t.at - r.at);
			if (claimed.has(r) || gap > CRON_RUN_LINK_SECONDS * 1000) continue;
			if (best === null || gap < Math.abs(t.at - best.at)) best = r;
		}
		if (best === null) continue;
		claimed.add(best);
		runOwner.set(best.pid, pid);
		if (best.session) runOwner.set(best.session, pid);
	}

	for (const e of entries) {
		const owner = smartTests.has(e.pid) ? e.pid : runOwner.get(e.pid);
		const known = owner === undefined ? recognise(e) : null;
		const key = known ? known.name : `smart:${owner}`;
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
				name: known ? known.name : SMART_TEST_PROCESS,
				raw: known?.raw ?? null,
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
		// The surrounding cron and PAM lines can straddle the wake.
		const at = test ? Math.floor(test.at / 1000) : null;
		const before = test ? test.at <= wakeAt.getTime() : g.seenBeforeWake;
		attrs.push({
			process_name: g.name,
			// What sudo ran, so schedules/match.ts finds the cron job by its command
			// and test type.
			...(test ? { raw_process_name: `disk.smart_test ${test.type}` } : {}),
			...(g.raw ? { raw_process_name: g.raw, enrichment_source: 'knowledge' } : {}),
			pid: g.pid,
			container_id: null,
			container_name: null,
			pool,
			source: 'journal',
			read_count: 0,
			write_count: 0,
			first_event_at: at ?? g.firstUnix,
			last_event_at: at ?? g.lastUnix,
			confidence: before ? 'medium' : 'low',
			detail: test
				? [`SMART ${test.type.toLowerCase()} test`, test.unit].filter(Boolean).join(' · ')
				: journalDetail(g.unit, g.message),
		});
	}
	// A SMART test leads the wake's context: it is the more specific cause.
	return [
		...attrs.filter(a => a.process_name === SMART_TEST_PROCESS),
		...attrs.filter(a => a.process_name !== SMART_TEST_PROCESS),
	];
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

// recognise names a daemon the way the file pipeline does (#180): on 25.x
// middlewared logs as `asyncio_loop`, which only its unit identifies. The unit
// stands in for the cgroup, assuming no `Slice=` as knowledge/AGENTS.md does.
function recognise(e: JournalEntry): { name: string; raw: string | null } {
	const name = daemonName(e);
	if (!e.comm) return { name, raw: null };
	const cgroupPath = e.unit.endsWith('.service') ? `/system.slice/${e.unit}` : '';
	const match = matcher.match(toMatchInput({ process: e.comm, rawProcess: e.comm, cgroupPath }));
	const displayName = match ? programById(match.programId)?.displayName : undefined;
	return displayName && displayName !== e.comm ? { name: displayName, raw: e.comm } : { name, raw: null };
}
