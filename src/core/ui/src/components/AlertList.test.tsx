import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { vi, beforeEach, describe, test, expect } from 'vitest';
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

const withRouter = (ui: React.ReactElement) => render(<MemoryRouter>{ui}</MemoryRouter>);
const timerReset = (o: Partial<Alert> = {}) =>
	mk({
		id: 9,
		rule: 'timer_reset',
		key: 'timer_reset:disk:5',
		title: 'Possible idle timer resets on tank-1',
		detail: 'Spinning for at least 9h with no platter I/O. HDD Standby is set to 30 min.',
		disk_id: 5,
		...o,
	});

describe('timer_reset alert links', () => {
	test('links the drive’s Sleep inspection row, and no patch without remedy context', async () => {
		getAlerts.mockResolvedValue({ alerts: [timerReset()], counts: { total: 1, unacked: 1 } });
		withRouter(<AlertList />);
		const link = await screen.findByRole('link', { name: 'Sleep inspection' });
		expect(link).toHaveAttribute('href', '/inspection#disk-5-timer_reset');
		expect(screen.queryByRole('link', { name: 'Spin-down patch' })).toBeNull();
	});

	test('links the patch card when the alert carries the remedy', async () => {
		getAlerts.mockResolvedValue({
			alerts: [timerReset({ context: { remedy: 'truenas-spindown' } })],
			counts: { total: 1, unacked: 1 },
		});
		withRouter(<AlertList />);
		expect(await screen.findByRole('link', { name: 'Spin-down patch' })).toHaveAttribute(
			'href',
			'/changes#truenas-spindown',
		);
		expect(screen.getByRole('link', { name: 'Sleep inspection' })).toBeInTheDocument();
	});

	test('each drive’s alert links its own row', async () => {
		getAlerts.mockResolvedValue({
			alerts: [timerReset(), timerReset({ id: 10, key: 'timer_reset:disk:6', disk_id: 6 })],
			counts: { total: 2, unacked: 2 },
		});
		withRouter(<AlertList />);
		await screen.findAllByRole('link', { name: 'Sleep inspection' });
		expect(screen.getAllByRole('link', { name: 'Sleep inspection' }).map(l => l.getAttribute('href'))).toEqual([
			'/inspection#disk-5-timer_reset',
			'/inspection#disk-6-timer_reset',
		]);
	});

	test('no links for other rules, or when the alert names no drive', async () => {
		getAlerts.mockResolvedValue({
			alerts: [
				mk({ id: 1, title: 'other', detail: 'x', context: { remedy: 'truenas-spindown' }, disk_id: 5 }),
				timerReset({ id: 2, disk_id: null, title: 'no drive' }),
			],
			counts: { total: 2, unacked: 2 },
		});
		withRouter(<AlertList />);
		await screen.findByText('no drive');
		expect(screen.queryByRole('link')).toBeNull();
	});

	test('a timer_reset alert with no detail renders without links and without crashing', async () => {
		getAlerts.mockResolvedValue({ alerts: [timerReset({ detail: null })], counts: { total: 1, unacked: 1 } });
		withRouter(<AlertList />);
		await screen.findByText('Possible idle timer resets on tank-1');
		expect(screen.queryByRole('link')).toBeNull();
	});
});
