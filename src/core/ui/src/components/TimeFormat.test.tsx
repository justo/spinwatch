import { fireEvent, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { TimeFormatProvider, useTimeFormat } from '../hooks/useTimeFormat';
import { LogViewer } from './LogViewer';
import { TopBar } from './ui/TopBar';

function Toggle() {
	const { setHour12 } = useTimeFormat();
	return <button onClick={() => setHour12(false)}>24 hour</button>;
}

describe('time format', () => {
	afterEach(() => {
		localStorage.clear();
		vi.useRealTimers();
	});

	test('updates log timestamps and the local clock when the setting changes', () => {
		const date = new Date(2026, 8, 23, 23, 54, 48);
		vi.useFakeTimers();
		vi.setSystemTime(date);
		const { container } = render(
			<TimeFormatProvider>
				<MemoryRouter>
					<TopBar />
					<Toggle />
					<LogViewer
						entries={[{ time: date.getTime(), source: 'core', level: 'INFO', msg: 'example' }]}
						filter="ALL"
						source="BOTH"
						search=""
						paused={false}
						onFilterChange={() => {}}
						onSourceChange={() => {}}
						onSearchChange={() => {}}
						onTogglePause={() => {}}
						onClear={() => {}}
					/>
				</MemoryRouter>
			</TimeFormatProvider>,
		);
		const timestamp = container.querySelector('.prb-log-ts');
		const clock = container.querySelector('.sw-clock');
		expect(timestamp?.textContent).toMatch(/Sep 23, 11:54:48\s*PM/i);
		expect(clock?.textContent).toMatch(/11:54:48\s*PM · 2026-09-23/i);
		fireEvent.click(screen.getByText('example'));
		const localTime = screen.getByText('local time').nextElementSibling;
		expect(screen.getByText(date.toISOString())).toBeInTheDocument();
		expect(localTime?.textContent).toMatch(/11:54:48\.000\s*PM/i);
		fireEvent.click(screen.getByText('24 hour'));
		expect(timestamp?.textContent).toContain('Sep 23, 23:54:48');
		expect(clock?.textContent).toContain('23:54:48 · 2026-09-23');
		expect(screen.getByText(date.toISOString())).toBeInTheDocument();
		expect(localTime?.textContent).toMatch(/23:54:48\.000/);
	});
});
