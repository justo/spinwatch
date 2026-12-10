import { describe, expect, test } from 'vitest';
import { fireEvent, render, screen, within } from '@testing-library/react';
import { ChangeComparisonView } from './ChangeComparisonView';
import { improvementComparison } from './fixtures';
import { asleepTrend, markerOnPool, pct, perDay, span, wakeTrend, windowCopy } from './format';

const DAY = 86_400;

describe('format', () => {
	test('figures', () => {
		expect(pct(0.925)).toBe('93%');
		expect(pct(null)).toBe('—');
		expect(perDay(3.33)).toBe('3.3');
		expect(perDay(12.4)).toBe('12');
		expect(perDay(0)).toBe('0');
		expect(span(3 * DAY)).toBe('3 days');
		expect(span(DAY)).toBe('1 day');
		expect(span(6 * 3600)).toBe('6 hours');
		expect(span(90)).toBe('2 min');
	});

	test('trends: more asleep and fewer wakes is better, small moves are the same', () => {
		const c = improvementComparison().subjects[0]!;
		expect(asleepTrend(c.before, c.after)).toBe('better');
		expect(wakeTrend(c.before, c.after)).toBe('better');
		expect(asleepTrend(c.after, c.before)).toBe('worse');
		expect(wakeTrend(c.before, { ...c.before, wakes_per_day: 11.5 })).toBe('same');
		expect(asleepTrend(c.before, { ...c.after, asleep_share: null })).toBe('unknown');
	});

	test('the window copy says what capped it', () => {
		const c = improvementComparison();
		expect(windowCopy(c)).toBe('3 days either side, capped by a neighbouring change');
		expect(windowCopy({ ...c, window_seconds: 7 * DAY, limited_by: ['default'] })).toBe('7 days either side');
		expect(windowCopy({ ...c, window_seconds: 0, limited_by: ['data'] })).toMatch(/No data from before/);
	});

	test('a marker belongs on its pool, its drives’ pool and every pool for a system change', () => {
		const m = improvementComparison().marker;
		expect(markerOnPool(m, 'backup', [])).toBe(true);
		expect(markerOnPool(m, 'tank', [1])).toBe(false);
		expect(markerOnPool({ ...m, scope: { type: 'system' } }, 'tank', [])).toBe(true);
		expect(markerOnPool({ ...m, scope: { type: 'drive', disk_id: 1, pool: null } }, 'tank', [1])).toBe(true);
	});
});

describe('ChangeComparisonView', () => {
	test('Observed names a span once when both sides match, and as before → after when not', () => {
		const c = improvementComparison();
		const s = c.subjects[0]!;
		const same = { ...s, before: { ...s.before, covered_seconds: DAY }, after: { ...s.after, covered_seconds: DAY } };
		const { unmount } = render(<ChangeComparisonView comparison={{ ...c, subjects: [same] }} />);
		expect(document.querySelector('[data-col="observed"]')).toHaveTextContent(/^1 day each side/);
		unmount();
		const differ = { ...same, after: { ...same.after, covered_seconds: DAY / 4 } };
		render(<ChangeComparisonView comparison={{ ...c, subjects: [differ] }} />);
		expect(document.querySelector('[data-col="observed"]')).toHaveTextContent(/^1 day→to6 hours/);
	});

	test('shows before → after for the pool and each drive, with the gap called out', () => {
		render(<ChangeComparisonView comparison={improvementComparison()} />);
		expect(screen.getByText('Stopped drive temperature polling')).toBeInTheDocument();
		expect(screen.getByText('marked by the operator')).toBeInTheDocument();
		expect(screen.getByText(/gaps are left out, not counted as awake/)).toBeInTheDocument();

		const pool = document.querySelector('[data-subject="backup"]') as HTMLElement;
		const asleep = within(pool.querySelector('[data-col="asleep"]') as HTMLElement);
		expect(asleep.getByText('29%')).toBeInTheDocument();
		expect(asleep.getByText('92%')).toBeInTheDocument();
		expect(pool.querySelector('[data-col="asleep"] [data-trend]')).toHaveAttribute('data-trend', 'better');
		expect(pool.querySelector('[data-col="wakes"]')).toHaveTextContent('12→to3.3');
		expect(pool.querySelector('[data-col="observed"]')).toHaveTextContent('10 hours unobserved, left out');
		expect(screen.queryByRole('note')).not.toBeInTheDocument();
	});

	test('the causes table follows the selected row', () => {
		render(<ChangeComparisonView comparison={improvementComparison()} />);
		expect(screen.getByRole('table', { name: 'Wake causes for backup' })).toHaveTextContent('restic');
		expect(screen.getByText('No cause recorded')).toBeInTheDocument();
		fireEvent.click(screen.getByRole('button', { name: 'backup-1' }));
		const causes = screen.getByRole('table', { name: 'Wake causes for backup-1' });
		expect(causes).not.toHaveTextContent('restic');
		expect(screen.getByRole('button', { name: 'backup-1' })).toHaveAttribute('aria-pressed', 'true');
	});

	test('shows wake and sleep figures while the cause comparison is unavailable', () => {
		render(<ChangeComparisonView comparison={{ ...improvementComparison(), capture_changed: true }} />);
		expect(screen.getByRole('columnheader', { name: 'Wakes / day' })).toBeInTheDocument();
		expect(screen.getByText(/activity capture changed during this window/i)).toBeInTheDocument();
		expect(screen.queryByRole('table', { name: 'Wake causes for backup' })).not.toBeInTheDocument();
	});

	test('a cause attribution could have hidden on one side shows no zero there', () => {
		const c = improvementComparison();
		const s = c.subjects[0]!;
		const causes = [{ process: 'writer', source: 'txg_writer', before: null, after: 3 }];
		render(<ChangeComparisonView comparison={{ ...c, subjects: [{ ...s, causes }] }} />);
		const row = screen.getByRole('row', { name: /writer/ });
		expect(
			within(row).getByTitle('None named here, but attribution on this side could have hidden it'),
		).toHaveTextContent('—');
		expect(within(row).getByText('3')).toBeInTheDocument();
		expect(screen.getByText(/attribution there could have hidden this cause/)).toBeInTheDocument();
	});

	test('a short comparison warns, and an empty one says why', () => {
		const c = improvementComparison();
		const { rerender } = render(
			<ChangeComparisonView comparison={{ ...c, short: true, window_seconds: 6 * 3600, limited_by: ['now'] }} />,
		);
		expect(screen.getByRole('note')).toHaveTextContent(/Less than a day either side/);
		expect(screen.getByText(/6 hours either side, capped by the time since the change/)).toBeInTheDocument();
		rerender(
			<ChangeComparisonView
				comparison={{ ...c, window_seconds: 0, limited_by: ['data'], subjects: [], coverage: 'none' }}
			/>,
		);
		expect(screen.getByText(/No data from before this change/)).toBeInTheDocument();
		expect(screen.queryByRole('table')).not.toBeInTheDocument();
	});
});
