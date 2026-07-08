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
	id: 0,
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
			mk({ id: 2, severity: 'warn', title: 'tank-1 has not slept in 6 days', detail: 'No sleep transitions observed' }),
		],
		counts: { total: 2, unacked: 2 },
	});

	render(<AlertList />);

	await waitFor(() => expect(screen.getByText('Pool monitoring stopped: backup')).toBeInTheDocument());
	expect(screen.getByText('tank-1 has not slept in 6 days')).toBeInTheDocument();
	expect(screen.getByText('No sleep transitions observed')).toBeInTheDocument();
});

test('shows the empty state when there are no active alerts', async () => {
	getAlerts.mockResolvedValue({ alerts: [], counts: { total: 0, unacked: 0 } });
	render(<AlertList />);
	expect(screen.getByText('No active alerts')).toBeInTheDocument();
});
