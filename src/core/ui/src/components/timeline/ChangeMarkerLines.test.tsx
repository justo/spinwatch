import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { ChangeMarker } from '@spinwatch/shared';
import { ChangeMarkerLines, groupLines } from './ChangeMarkerLines';

const T = 1_780_000_000;
const W = { start: T * 1000, end: (T + 24 * 3600) * 1000 };
const m = (id: number, at: number, label = `change ${id}`): ChangeMarker => ({
	id,
	at,
	kind: 'operator',
	source: 'operator',
	scope: { type: 'system' },
	label,
	detail: null,
	created_at: at,
});

describe('ChangeMarkerLines', () => {
	test('one line per change in the window; changes a few pixels apart share one', () => {
		const lines = groupLines(
			[m(1, T + 12 * 3600), m(2, T + 12 * 3600 + 60), m(3, T + 18 * 3600), m(4, T - 60)],
			W,
			960,
		);
		expect(lines.map(l => [Math.round(l.x), l.markers.map(x => x.id)])).toEqual([
			[480, [1, 2]],
			[720, [3]],
		]);
	});

	test('each flag links to its before/after', () => {
		render(
			<MemoryRouter>
				<ChangeMarkerLines
					markers={[m(1, T + 6 * 3600, 'Moved a dataset'), m(2, T + 6 * 3600 + 30)]}
					window={W}
					width={960}
				/>
			</MemoryRouter>,
		);
		const flag = screen.getByRole('link', { name: 'Before and after: Moved a dataset' });
		expect(flag).toHaveAttribute('href', '/markers/1');
		expect(flag).toHaveTextContent('2 changes');
		expect(screen.getAllByTestId('change-marker')).toHaveLength(1);
	});
});
