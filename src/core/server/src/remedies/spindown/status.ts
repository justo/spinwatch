import type { RemedyState } from '@spinwatch/shared';
import { taggedRemedy } from '../tag';
import type { CronJobFact, InitScriptFact, RemedyFacts, RemedyStatus } from '../types';

// The hourly run puts a reloaded driver back within the hour; a quarter on top
// covers the run itself and one poll. Past it, an unload that stopped is a lapse.
export const LAPSE_GRACE_SECONDS = 75 * 60;
// How recent a SMART alert run outside the weekly window must be to count (#404).
export const SMART_RECENT_SECONDS = 2 * 3600;

const ID = 'truenas-spindown';

type Completeness = 'complete' | 'incomplete' | 'none' | 'unknown';

const initIntact = (e: InitScriptFact) => e.enabled && e.when === 'POSTINIT';
const cronIntact = (e: CronJobFact) => e.enabled;

function count(list: { enabled: boolean }[] | null, intact: (e: never) => boolean): string {
	if (list === null) return 'could not be read';
	if (list.length === 0) return 'none';
	const ok = list.filter(e => intact(e as never)).length;
	return ok === list.length ? `${ok} in place` : `${ok} in place, ${list.length - ok} disabled or changed`;
}

const minutes = (s: number) => `${Math.max(1, Math.round(s / 60))} min`;

export function spindownStatus(f: RemedyFacts): RemedyStatus {
	const init = f.initScripts?.filter(e => taggedRemedy(e.comment) === ID) ?? null;
	const cron = f.cronJobs?.filter(e => taggedRemedy(e.description) === ID) ?? null;
	const facts = [
		{
			label: 'Temperature driver (drivetemp)',
			value: f.drivetempLoaded === null ? 'could not be read' : f.drivetempLoaded ? 'loaded' : 'not loaded',
		},
		{ label: 'Init/Shutdown script', value: count(init, initIntact) },
		{ label: 'Cron job', value: count(cron, cronIntact) },
	];

	const completeness: Completeness =
		init === null || cron === null
			? 'unknown'
			: init.some(initIntact) && cron.some(cronIntact)
				? 'complete'
				: init.length + cron.length === 0
					? 'none'
					: 'incomplete';
	const complete = completeness === 'complete';
	const managed = f.managed ?? { initIds: [], cronIds: [] };
	const isManaged = managed.initIds.length + managed.cronIds.length > 0;
	const applied: RemedyState = isManaged ? 'applied_by_spinwatch' : 'applied_by_hand';
	const done = (state: RemedyState, summary: string, inEffect: boolean | null): RemedyStatus => ({
		state,
		summary,
		facts,
		inEffect,
		complete,
	});

	if (f.drivetempLoaded === null) {
		return done(
			'unknown',
			'SpinWatch cannot read whether the temperature driver is loaded, so it cannot tell whether this is in effect.',
			null,
		);
	}

	if (isManaged && init !== null && cron !== null) {
		const missing =
			managed.initIds.some(id => !init.some(e => e.id === id && initIntact(e))) ||
			managed.cronIds.some(id => !cron.some(e => e.id === id && cronIntact(e)));
		if (missing) {
			return done(
				'drifted',
				'An entry SpinWatch created was edited, disabled or removed in TrueNAS.',
				!f.drivetempLoaded,
			);
		}
	}

	const smartAt = f.trace?.smartAlertOutsideWindowAt ?? null;
	const smartUnblocked = smartAt !== null && f.now - smartAt <= SMART_RECENT_SECONDS;
	const wasInEffect = f.history.inEffectAt !== null;
	const wasComplete = f.history.completeAt !== null;

	if (!f.drivetempLoaded) {
		if (smartUnblocked) {
			return done(
				'partial',
				'The temperature driver is unloaded, but SMART alert checks still reach the drives outside the weekly window.',
				true,
			);
		}
		if (completeness === 'incomplete') {
			return wasComplete
				? done(
						'lapsed',
						'One of its two entries was removed or disabled, so the SMART alert block stops renewing or the driver comes back at the next boot.',
						true,
					)
				: done('partial', 'The temperature driver is unloaded, but only one of the two entries is in place.', true);
		}
		if (completeness === 'none') {
			return done(
				applied,
				'In effect: the temperature driver is not loaded. No tagged entry keeps it so, so it may come back at the next boot.',
				true,
			);
		}
		return done(
			applied,
			completeness === 'unknown'
				? 'In effect: the temperature driver is not loaded. SpinWatch could not read the TrueNAS entries.'
				: 'In effect: the temperature driver is not loaded, and both entries are in place.',
			true,
		);
	}

	if (completeness === 'none') {
		return done('not_applied', 'Not applied: the temperature driver is loaded and no tagged entry exists.', false);
	}
	const since = f.history.inEffectAt;
	if (since !== null && f.now - since <= LAPSE_GRACE_SECONDS && completeness === 'complete') {
		return done(
			applied,
			`The temperature driver is loaded again (unloaded ${minutes(f.now - since)} ago); the next hourly run should unload it.`,
			false,
		);
	}
	if (completeness === 'unknown') {
		return wasInEffect
			? done(
					'unknown',
					'It was in effect and the temperature driver is loaded again. SpinWatch could not read the TrueNAS entries, so it cannot tell an undo from a lapse.',
					false,
				)
			: done('not_applied', 'Not applied: the temperature driver is loaded.', false);
	}
	if (wasInEffect) {
		return done(
			'lapsed',
			completeness === 'complete'
				? 'It was in effect, but the temperature driver has been loaded again for over an hour although both entries are in place. Check `journalctl -t spindown`.'
				: 'It was in effect, but the temperature driver is loaded again and one of its two entries was removed or disabled.',
			false,
		);
	}
	return done(
		'partial',
		'Its entries exist but the temperature driver is still loaded: they have not run yet, or the unload keeps failing.',
		false,
	);
}
