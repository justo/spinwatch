import { render, screen, waitFor } from '@testing-library/react';
import { vi, beforeEach, test, expect } from 'vitest';
import { AlertList } from './AlertList';
import { useStore } from '../store';
import type { Alert } from '../api';

// AlertList reads active alerts via a selector that returns a freshly-sorted
// array; it must be consumed with useShallow or zustand re-renders forever.
// These tests render the component, which throws "Maximum update depth exceeded"
// if that regression returns.

const getAlerts = vi.fn();
vi.mock('../api', () => ({ api: { getAlerts: () => getAlerts(), ackAlert: vi.fn() } }));

const mk = (o: Partial<Alert> & { id: number }): Alert => ({
	key: 'r:x',
	rule: 'r',
	severity: 'warn',
	title: 'title',
	detail: null,
	context: null,
	raised_at: Math.floor(Date.now() / 1000) - 60,
	updated_at: 0,
	acked_at: null,
	cleared_at: null,
	...o,
});

beforeEach(() => {
	useStore.getState().setAlerts([]);
	getAlerts.mockReset();
});

test('renders active alerts loaded from the API', async () => {
	getAlerts.mockResolvedValue({
		alerts: [
			mk({ id: 1, severity: 'critical', title: 'Pool monitoring stopped: backup' }),
			mk({ id: 2, severity: 'warn', title: 'tank-1 stopped sleeping after restart', detail: 'Has not slept since' }),
		],
		counts: { total: 2, unacked: 2 },
	});

	render(<AlertList />);

	await waitFor(() => expect(screen.getByText('Pool monitoring stopped: backup')).toBeInTheDocument());
	expect(screen.getByText('tank-1 stopped sleeping after restart')).toBeInTheDocument();
	expect(screen.getByText('Has not slept since')).toBeInTheDocument();
});

test('shows the empty state when there are no active alerts', async () => {
	getAlerts.mockResolvedValue({ alerts: [], counts: { total: 0, unacked: 0 } });
	render(<AlertList />);
	expect(screen.getByText('No active alerts')).toBeInTheDocument();
});

test('leaves inline alerts to their drive row', async () => {
	getAlerts.mockResolvedValue({
		alerts: [
			mk({ id: 1, title: 'Shown in the panel' }),
			mk({ id: 2, title: 'No standby while other pool members enter it', surface: 'inline', disk_id: 3 }),
		],
		counts: { total: 1, unacked: 1 },
	});
	render(<AlertList />);
	expect(await screen.findByText('Shown in the panel')).toBeTruthy();
	expect(screen.queryByText('No standby while other pool members enter it')).toBeNull();
});
