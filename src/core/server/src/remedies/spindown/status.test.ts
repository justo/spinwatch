import { describe, expect, test } from 'bun:test';
import type { RemedyState } from '@spinwatch/shared';
import { EMPTY_HISTORY, nextHistory } from '../history';
import { remedyTag } from '../tag';
import type { CronJobFact, InitScriptFact, RemedyFacts } from '../types';
import { LAPSE_GRACE_SECONDS, SMART_RECENT_SECONDS, spindownStatus } from './status';

const NOW = 1_800_000_000;
const TAG = `${remedyTag('truenas-spindown')} lets HDDs spin down (NAS-137887)`;

// Field for field the captured shapes (testdata/midclt/remedy-*.json), with our tag.
const init = (o: Partial<InitScriptFact> = {}): InitScriptFact => ({
	id: 1,
	type: 'COMMAND',
	command: '/bin/sh /mnt/fast/spinwatch/spindown.sh',
	when: 'POSTINIT',
	enabled: true,
	timeout: 60,
	comment: TAG,
	...o,
});
const cron = (o: Partial<CronJobFact> = {}): CronJobFact => ({
	id: 3,
	command: '/bin/sh /mnt/fast/spinwatch/spindown.sh',
	description: TAG,
	user: 'root',
	enabled: true,
	stdoutHidden: true,
	stderrHidden: true,
	schedule: { minute: '0', hour: '*', dom: '*', month: '*', dow: '*' },
	...o,
});

const facts = (o: Partial<RemedyFacts> = {}): RemedyFacts => ({
	now: NOW,
	drivetempLoaded: false,
	initScripts: [init()],
	cronJobs: [cron()],
	history: EMPTY_HISTORY,
	targeted: true,
	...o,
});
const state = (o: Partial<RemedyFacts> = {}) => spindownStatus(facts(o)).state;

const RECENT = { inEffectAt: NOW - 600, completeAt: NOW - 600, loadedSeenAt: NOW - 600 };
const OLD = {
	inEffectAt: NOW - LAPSE_GRACE_SECONDS - 60,
	completeAt: NOW - LAPSE_GRACE_SECONDS - 60,
	loadedSeenAt: NOW - LAPSE_GRACE_SECONDS - 60,
};

describe('spindownStatus: one case per row of the decision', () => {
	const cases: [string, Partial<RemedyFacts>, RemedyState][] = [
		['driver unreadable', { drivetempLoaded: null }, 'unknown'],
		['driver unreadable, even with both entries and history', { drivetempLoaded: null, history: OLD }, 'unknown'],
		['unloaded, both entries in place', {}, 'applied_by_hand'],
		['unloaded, entries unreadable', { initScripts: null, cronJobs: null }, 'applied_by_hand'],
		[
			'unloaded, unreadable entries on an untargeted release',
			{ initScripts: null, cronJobs: null, targeted: false },
			'unknown',
		],
		['unloaded, one unreadable list on an untargeted release', { initScripts: null, targeted: false }, 'unknown'],
		[
			'unloaded, unreadable entries but previously in effect',
			{ initScripts: null, cronJobs: null, targeted: false, history: OLD },
			'applied_by_hand',
		],
		['unloaded, no entries: recognised from its effect', { initScripts: [], cronJobs: [] }, 'applied_by_hand'],
		[
			'unloaded, no entries, on a release it does not target: not anyone’s doing',
			{ initScripts: [], cronJobs: [], targeted: false },
			'unknown',
		],
		[
			'unloaded, no entries, untargeted but it was in effect',
			{ initScripts: [], cronJobs: [], targeted: false, history: OLD },
			'applied_by_hand',
		],
		[
			'unloaded, both entries disabled: the same as none',
			{ initScripts: [init({ enabled: false })], cronJobs: [cron({ enabled: false })] },
			'applied_by_hand',
		],
		[
			'unloaded, a disabled and an intact copy of each: complete',
			{ initScripts: [init({ enabled: false }), init({ id: 2 })], cronJobs: [cron(), cron({ id: 4, enabled: false })] },
			'applied_by_hand',
		],
		['unloaded, only the init script', { cronJobs: [] }, 'partial'],
		['unloaded, only the cron job', { initScripts: [] }, 'partial'],
		['unloaded, cron job disabled', { cronJobs: [cron({ enabled: false })] }, 'partial'],
		['unloaded, init moved off Post Init', { initScripts: [init({ when: 'PREINIT' })] }, 'partial'],
		[
			'unloaded, cron job gone after it was complete: still in effect (an undo midway)',
			{ cronJobs: [], history: OLD },
			'partial',
		],
		[
			'unloaded, but SMART alert runs still reach drives (#404)',
			{ trace: { smartAlertOutsideWindowAt: NOW - 600 } },
			'partial',
		],
		[
			'unloaded, an old SMART alert run no longer counts',
			{ trace: { smartAlertOutsideWindowAt: NOW - SMART_RECENT_SECONDS - 1 } },
			'applied_by_hand',
		],
		['unloaded, a trace with nothing in it', { trace: { smartAlertOutsideWindowAt: null } }, 'applied_by_hand'],
		['loaded, nothing tagged', { drivetempLoaded: true, initScripts: [], cronJobs: [] }, 'not_applied'],
		[
			'loaded, nothing tagged, even after it was in effect: an undo',
			{ drivetempLoaded: true, initScripts: [], cronJobs: [], history: OLD },
			'not_applied',
		],
		['loaded, entries unreadable, never in effect', { drivetempLoaded: true, initScripts: null }, 'not_applied'],
		[
			'loaded, entries unreadable, was in effect: undo or lapse cannot be told apart',
			{ drivetempLoaded: true, initScripts: null, history: OLD },
			'unknown',
		],
		['loaded, both entries, never in effect: not run yet', { drivetempLoaded: true }, 'partial'],
		['loaded again within the grace, both entries', { drivetempLoaded: true, history: RECENT }, 'applied_by_hand'],
		['loaded again past the grace, both entries', { drivetempLoaded: true, history: OLD }, 'lapsed'],
		[
			'loaded again, first seen just now after a long gap: the grace starts here',
			{ drivetempLoaded: true, history: { ...OLD, loadedSeenAt: null } },
			'applied_by_hand',
		],
		[
			'loaded again, exactly at the grace',
			{ drivetempLoaded: true, history: { ...OLD, loadedSeenAt: NOW - LAPSE_GRACE_SECONDS } },
			'applied_by_hand',
		],
		[
			'loaded again, one second past the grace',
			{ drivetempLoaded: true, history: { ...OLD, loadedSeenAt: NOW - LAPSE_GRACE_SECONDS - 1 } },
			'lapsed',
		],
		[
			'complete once but never in effect, now loaded: not run yet, not a lapse',
			{ drivetempLoaded: true, history: { inEffectAt: null, completeAt: NOW - 60, loadedSeenAt: null } },
			'partial',
		],
		[
			'loaded again within the grace with an entry gone',
			{ drivetempLoaded: true, cronJobs: [], history: RECENT },
			'lapsed',
		],
		['loaded, one entry, never in effect', { drivetempLoaded: true, cronJobs: [] }, 'partial'],
		['SpinWatch-created entries intact', { managed: { initIds: [1], cronIds: [3] } }, 'applied_by_spinwatch'],
		[
			'a SpinWatch-created cron job disabled',
			{ managed: { initIds: [1], cronIds: [3] }, cronJobs: [cron({ enabled: false })] },
			'drifted',
		],
		[
			'a SpinWatch-created init script removed',
			{ managed: { initIds: [1], cronIds: [3] }, initScripts: [] },
			'drifted',
		],
		[
			'a SpinWatch-created entry whose tag was edited away',
			{ managed: { initIds: [1], cronIds: [3] }, initScripts: [init({ comment: 'my own script' })] },
			'drifted',
		],
		[
			'SpinWatch-created, entries unreadable, in effect',
			{ managed: { initIds: [1], cronIds: [3] }, initScripts: null, cronJobs: null },
			'applied_by_spinwatch',
		],
		[
			'SpinWatch-created, loaded past the grace',
			{ managed: { initIds: [1], cronIds: [3] }, drivetempLoaded: true, history: OLD },
			'lapsed',
		],
		[
			"someone else's entries are not ours",
			{ initScripts: [init({ comment: 'backup prep' })], cronJobs: [cron({ description: 'SpinWatch:other-remedy' })] },
			'applied_by_hand',
		],
	];
	for (const [name, f, want] of cases) {
		test(`${name} → ${want}`, () => expect(state(f)).toBe(want));
	}

	test('every state the page knows is reachable', () => {
		const reached = new Set(cases.map(([, , s]) => s));
		for (const s of [
			'not_applied',
			'applied_by_hand',
			'applied_by_spinwatch',
			'partial',
			'lapsed',
			'drifted',
			'unknown',
		] as RemedyState[]) {
			expect(reached.has(s)).toBe(true);
		}
	});
});

describe('spindownStatus: invariants over every combination of facts', () => {
	const drivers = [true, false, null] as const;
	const inits: (InitScriptFact[] | null)[] = [null, [], [init()], [init({ enabled: false })], [init({ comment: 'x' })]];
	const crons: (CronJobFact[] | null)[] = [null, [], [cron()], [cron({ enabled: false })]];
	const histories = [EMPTY_HISTORY, RECENT, OLD, { inEffectAt: null, completeAt: NOW - 60, loadedSeenAt: null }];
	const manageds = [undefined, { initIds: [1], cronIds: [3] }];
	const traces = [undefined, { smartAlertOutsideWindowAt: NOW - 60 }, { smartAlertOutsideWindowAt: null }];

	const all: RemedyFacts[] = [];
	for (const drivetempLoaded of drivers)
		for (const initScripts of inits)
			for (const cronJobs of crons)
				for (const history of histories)
					for (const managed of manageds)
						for (const trace of traces)
							for (const targeted of [true, false])
								all.push(facts({ drivetempLoaded, initScripts, cronJobs, history, managed, trace, targeted }));

	test(`covers ${all.length} combinations`, () => expect(all.length).toBe(3 * 5 * 4 * 4 * 2 * 3 * 2));

	test('an unreadable driver is always unknown, never a guess', () => {
		for (const f of all.filter(f => f.drivetempLoaded === null)) expect(spindownStatus(f).state).toBe('unknown');
	});

	test('nothing lapses that was never in effect or complete', () => {
		for (const f of all.filter(f => f.history.inEffectAt === null && f.history.completeAt === null)) {
			expect(spindownStatus(f).state).not.toBe('lapsed');
		}
	});

	test('only SpinWatch-created entries can be applied by SpinWatch or drift', () => {
		for (const f of all.filter(f => !f.managed)) {
			expect(['applied_by_spinwatch', 'drifted']).not.toContain(spindownStatus(f).state);
		}
	});

	test('a loaded driver is never called applied once past the grace', () => {
		for (const f of all.filter(f => f.drivetempLoaded === true && f.history.loadedSeenAt !== NOW - 600)) {
			expect(['applied_by_hand', 'applied_by_spinwatch']).not.toContain(spindownStatus(f).state);
		}
	});

	test('no tagged entries and a loaded driver is not applied, whatever came before (an undo)', () => {
		for (const f of all.filter(
			f => f.drivetempLoaded === true && f.initScripts?.length === 0 && f.cronJobs?.length === 0 && !f.managed,
		)) {
			expect(spindownStatus(f).state).toBe('not_applied');
		}
	});

	test('every verdict says what it saw', () => {
		for (const f of all) {
			const s = spindownStatus(f);
			expect(s.summary.length).toBeGreaterThan(10);
			expect(s.facts.map(x => x.label)).toEqual(['Temperature driver (drivetemp)', 'Init/Shutdown script', 'Cron job']);
		}
	});
});

describe('transitions through history', () => {
	// One pass of the recorder: status from the facts and the history so far.
	function run(steps: [number, Partial<RemedyFacts>][]): RemedyState[] {
		let history = EMPTY_HISTORY;
		return steps.map(([t, o]) => {
			const s = spindownStatus(facts({ ...o, now: t, history }));
			history = nextHistory(history, s, t);
			return s.state;
		});
	}

	test('set up, first run, then an update reloads the driver and it stays loaded: lapse, then fixed', () => {
		expect(
			run([
				[NOW, { drivetempLoaded: true }],
				[NOW + 3600, {}],
				[NOW + 7200, { drivetempLoaded: true }],
				[NOW + 7200 + LAPSE_GRACE_SECONDS + 1, { drivetempLoaded: true }],
				[NOW + 7200 + LAPSE_GRACE_SECONDS + 600, {}],
			]),
		).toEqual(['partial', 'applied_by_hand', 'applied_by_hand', 'lapsed', 'applied_by_hand']);
	});

	test('a reload the hourly run undoes inside the grace never lapses', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 600, { drivetempLoaded: true }],
				[NOW + 3000, { drivetempLoaded: true }],
				[NOW + 3600, {}],
			]),
		).toEqual(['applied_by_hand', 'applied_by_hand', 'applied_by_hand', 'applied_by_hand']);
	});

	test('the cron job is deleted while the driver stays unloaded: still in effect, but incomplete', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 3600, { cronJobs: [] }],
			]),
		).toEqual(['applied_by_hand', 'partial']);
	});

	test('undo in the order the steps give never reads as a lapse', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 60, { initScripts: [] }],
				[NOW + 120, { initScripts: [], cronJobs: [] }],
				[NOW + 180, { drivetempLoaded: true, initScripts: [], cronJobs: [] }],
			]),
		).toEqual(['applied_by_hand', 'partial', 'applied_by_hand', 'not_applied']);
	});

	test('a boot loads the driver and core was down for hours: the grace runs from the first sight', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 6 * 3600, { drivetempLoaded: true }],
				[NOW + 6 * 3600 + 1800, {}],
			]),
		).toEqual(['applied_by_hand', 'applied_by_hand', 'applied_by_hand']);
	});

	test('a reload that persists past the grace from its first sight lapses, and the clock resets once unloaded', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 600, { drivetempLoaded: true }],
				[NOW + 600 + LAPSE_GRACE_SECONDS + 1, { drivetempLoaded: true }],
				[NOW + 99_000, {}],
				[NOW + 99_600, { drivetempLoaded: true }],
			]),
		).toEqual(['applied_by_hand', 'applied_by_hand', 'lapsed', 'applied_by_hand', 'applied_by_hand']);
	});

	test('an unreadable driver restarts the reload grace without forgetting the remedy was in effect', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 30, { drivetempLoaded: true }],
				[NOW + 60, { drivetempLoaded: null }],
				[NOW + LAPSE_GRACE_SECONDS + 31, { drivetempLoaded: true }],
			]),
		).toEqual(['applied_by_hand', 'applied_by_hand', 'unknown', 'applied_by_hand']);
	});

	test('a full undo is not a lapse, and re-applying later starts clean', () => {
		expect(
			run([
				[NOW, {}],
				[NOW + 600, { initScripts: [], cronJobs: [] }],
				[NOW + 1200, { drivetempLoaded: true, initScripts: [], cronJobs: [] }],
				[NOW + 99_999, { drivetempLoaded: true }],
			]),
		).toEqual(['applied_by_hand', 'applied_by_hand', 'not_applied', 'partial']);
	});

	test('SpinWatch-created entries edited by hand drift, and drift clears when restored', () => {
		const managed = { initIds: [1], cronIds: [3] };
		expect(
			run([
				[NOW, { managed }],
				[NOW + 600, { managed, cronJobs: [cron({ enabled: false })] }],
				[NOW + 1200, { managed }],
			]),
		).toEqual(['applied_by_spinwatch', 'drifted', 'applied_by_spinwatch']);
	});
});
