import type { RemedyId, RemedyState } from '@spinwatch/shared';
import { taggedRemedy } from '../tag';
import type { CronJobFact, InitScriptFact, RemedyFacts, RemedyStatus } from '../types';

// UNVALIDATED(#439): that the hourly run unloads a reloaded driver within the hour,
// timed from when the reload is first seen. Too short raises false lapse alerts; too long misses real ones.
export const LAPSE_GRACE_SECONDS = 75 * 60;
// How recent a SMART alert run outside the weekly window must be to count (#404).
export const SMART_RECENT_SECONDS = 2 * 3600;

const ID: RemedyId = 'truenas-spindown';

type Completeness = 'complete' | 'incomplete' | 'none' | 'unknown';

const initIntact = (e: InitScriptFact) => e.enabled && e.when === 'POSTINIT';
const cronIntact = (e: CronJobFact) => e.enabled;

function count<T>(list: T[] | null, intact: (e: T) => boolean): string {
	if (list === null) return 'could not be read';
	if (list.length === 0) return 'none';
	const ok = list.filter(intact).length;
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

	// Disabled entries do nothing, so only intact ones count: both disabled is the same as none.
	const completeness: Completeness =
		init === null || cron === null
			? 'unknown'
			: init.some(initIntact) && cron.some(cronIntact)
				? 'complete'
				: !init.some(initIntact) && !cron.some(cronIntact)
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
		if (!f.targeted && !wasInEffect && (completeness === 'none' || completeness === 'unknown')) {
			return done(
				'unknown',
				'The temperature driver is not loaded, but this NAS does not run a release this was verified on, so its absence may not be anyone’s doing.',
				null,
			);
		}
		if (smartUnblocked) {
			return done(
				'partial',
				'The temperature driver is unloaded, but SMART alert checks still reach the drives outside the weekly window.',
				true,
			);
		}
		// Still in effect while the driver stays unloaded: an entry gone mid-undo is not a lapse.
		if (completeness === 'incomplete') {
			return done(
				'partial',
				wasComplete
					? 'Still in effect, but one of its two entries was removed or disabled: the SMART alert block stops renewing, or the driver comes back at the next boot.'
					: 'The temperature driver is unloaded, but only one of the two entries is in place.',
				true,
			);
		}
		if (completeness === 'none') {
			return done(
				applied,
				'The drivetemp driver is unloaded. SpinWatch has not verified the full workaround or whether this persists after a reboot.',
				true,
			);
		}
		return done(
			applied,
			completeness === 'unknown'
				? 'The drivetemp driver is unloaded. SpinWatch could not read the TrueNAS entries, so it has not verified the full workaround or whether this persists after a reboot.'
				: 'The drivetemp driver is unloaded, and both tagged entries are in place. SpinWatch has not verified that SMART alert checks are blocked.',
			true,
		);
	}

	if (completeness === 'none') {
		return done('not_applied', 'Not applied: the temperature driver is loaded and no tagged entry exists.', false);
	}
	// Timed from the first sight of the reload, so a gap in observation (the NAS off,
	// core down, a boot before Post Init ran) is never read as an hour already gone.
	const reloadedAt = f.history.loadedSeenAt ?? f.now;
	if (wasInEffect && f.now - reloadedAt <= LAPSE_GRACE_SECONDS && completeness === 'complete') {
		return done(
			applied,
			`The temperature driver is loaded again (seen ${minutes(f.now - reloadedAt)} ago); the next hourly run should unload it.`,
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
