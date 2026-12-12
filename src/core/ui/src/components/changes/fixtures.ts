import type { ChangeComparison, ComparisonSide } from '@spinwatch/shared';

const DAY = 86_400;
export const FIXTURE_AT = 1_780_000_000;

const side = (from: number, p: Partial<ComparisonSide>): ComparisonSide => ({
	from,
	to: from + 3 * DAY,
	covered_seconds: 3 * DAY,
	known_seconds: 3 * DAY,
	asleep_share: null,
	wakes: 0,
	wakes_per_day: null,
	unattributed: 0,
	...p,
});

// A clear improvement on a one-drive pool, capped at 3 days by a neighbouring change,
// with ~10h of the "before" window unobserved. Shared by tests and the preview gallery.
export function improvementComparison(): ChangeComparison {
	const before = side(FIXTURE_AT - 3 * DAY, {
		covered_seconds: 3 * DAY - 10 * 3600,
		known_seconds: 3 * DAY - 10 * 3600,
		asleep_share: 0.29,
		wakes: 31,
		wakes_per_day: 11.9,
		unattributed: 1,
	});
	const after = side(FIXTURE_AT, { asleep_share: 0.92, wakes: 10, wakes_per_day: 3.3 });
	const causes = [
		{ process: 'middlewared', source: 'disk_read', before: 21, after: 0 },
		{ process: 'netdata', source: 'disk_read', before: 9, after: 1 },
		{ process: 'smbd', source: 'txg_writer', before: 0, after: 6 },
		{ process: 'restic', source: 'disk_read', before: 0, after: 3 },
	];
	return {
		marker: {
			id: 2,
			at: FIXTURE_AT,
			kind: 'operator',
			source: 'operator',
			scope: { type: 'pool', pool: 'backup' },
			label: 'Stopped drive temperature polling',
			detail: null,
			created_at: FIXTURE_AT,
		},
		window_seconds: 3 * DAY,
		requested_seconds: 7 * DAY,
		limited_by: ['marker'],
		short: false,
		coverage: 'power_poll',
		subjects: [
			{ kind: 'pool', pool: 'backup', disk_id: null, name: 'backup', before, after, causes },
			{
				kind: 'drive',
				pool: 'backup',
				disk_id: 4,
				name: 'backup-1',
				before,
				after: { ...after, asleep_share: 0.93 },
				causes: causes.slice(0, 2),
			},
		],
	};
}
