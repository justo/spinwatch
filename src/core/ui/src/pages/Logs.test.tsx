import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import Logs from './Logs';

// Mock the API so we can assert exactly what the page asks the server for.
const { getLogs } = vi.hoisted(() => ({ getLogs: vi.fn() }));
vi.mock('../api', () => ({
	api: { getLogs, logsDownloadUrl: (s?: string) => `/api/logs/download${s ? `?source=${s}` : ''}` },
}));

beforeEach(() => {
	getLogs.mockReset();
	getLogs.mockResolvedValue({ entries: [], has_more: false });
});

describe('Logs fetch wiring', () => {
	test('live tail (ALL, no search) fetches the 2k window with no level/search', async () => {
		render(<Logs />);
		await waitFor(() => expect(getLogs).toHaveBeenCalled());
		expect(getLogs.mock.calls[0]![0]).toEqual({ limit: 2000 });
	});

	test('selecting a level chip drives a server-side level query', async () => {
		render(<Logs />);
		await waitFor(() => expect(getLogs).toHaveBeenCalled());

		fireEvent.click(screen.getByText('WARN'));
		await waitFor(() => expect(getLogs).toHaveBeenCalledWith({ limit: 2000, level: 'WARN' }));
	});

	test('typing in search drives a debounced server-side search query', async () => {
		render(<Logs />);
		await waitFor(() => expect(getLogs).toHaveBeenCalled());

		fireEvent.change(screen.getByPlaceholderText('filter messages…'), {
			target: { value: 'smartctl' },
		});
		await waitFor(() => expect(getLogs).toHaveBeenCalledWith({ limit: 2000, search: 'smartctl' }));
	});

	test('level and search combine into one query', async () => {
		render(<Logs />);
		await waitFor(() => expect(getLogs).toHaveBeenCalled());

		fireEvent.click(screen.getByText('ERROR'));
		fireEvent.change(screen.getByPlaceholderText('filter messages…'), {
			target: { value: '/dev/sdb' },
		});
		await waitFor(() => expect(getLogs).toHaveBeenCalledWith({ limit: 2000, level: 'ERROR', search: '/dev/sdb' }));
	});

	test('a source chip narrows the server query and the download to that service', async () => {
		render(<Logs />);
		await waitFor(() => expect(getLogs).toHaveBeenCalled());

		fireEvent.click(screen.getByRole('button', { name: 'CORE' }));
		await waitFor(() => expect(getLogs).toHaveBeenCalledWith({ limit: 2000, source: 'core' }));
		expect(screen.getByText(/download/).closest('a')).toHaveAttribute('href', '/api/logs/download?source=core');

		fireEvent.click(screen.getByRole('button', { name: 'BOTH' }));
		await waitFor(() => expect(getLogs).toHaveBeenLastCalledWith({ limit: 2000 }));
		expect(screen.getByText(/download/).closest('a')).toHaveAttribute('href', '/api/logs/download');
	});
});

describe('Logs rendering', () => {
	test('tags each line with the service that wrote it, oldest at the top', async () => {
		getLogs.mockResolvedValue({
			entries: [
				{ time: 2_000, level: 'WARN', msg: 'probe /pools failed', source: 'core' },
				{ time: 1_000, level: 'INFO', msg: 'probe listening', source: 'probe' },
			],
			has_more: false,
			next_cursor: null,
		});
		const { container } = render(<Logs />);
		await screen.findByText('probe /pools failed');

		const rows = [...container.querySelectorAll('.prb-log-entry')];
		expect(rows.map(r => r.querySelector('.prb-log-src')?.textContent)).toEqual(['probe', 'core']);
		expect(rows[1]!.querySelector('.prb-log-src')).toHaveClass('prb-log-src--core');
	});
});

describe('clear (#528)', () => {
	const line = (time: number, msg: string) => ({ time, level: 'INFO', msg, source: 'core' as const });

	test('stays cleared when the next poll returns the same lines', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			getLogs.mockResolvedValue({ entries: [line(2, 'second'), line(1, 'first')], has_more: false });
			render(<Logs />);
			await screen.findByText('first');

			fireEvent.click(screen.getByText('clear'));
			expect(screen.queryByText('first')).toBeNull();

			getLogs.mockResolvedValue({ entries: [line(3, 'third'), line(2, 'second'), line(1, 'first')], has_more: false });
			await vi.advanceTimersByTimeAsync(10_000);
			await screen.findByText('third');
			expect(screen.queryByText('first')).toBeNull();
			expect(screen.queryByText('second')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('clear and a new query (#528)', () => {
	test('a filter chosen after clear shows its whole history', async () => {
		const old = { time: 1, level: 'ERROR', msg: 'old failure', source: 'core' as const };
		getLogs.mockResolvedValue({ entries: [old], has_more: false });
		render(<Logs />);
		await screen.findByText('old failure');
		fireEvent.click(screen.getByText('clear'));
		expect(screen.queryByText('old failure')).toBeNull();

		fireEvent.click(screen.getByText('ERROR'));
		expect(await screen.findByText('old failure')).toBeInTheDocument();
	});
});

describe('clear by identity (#528)', () => {
	test('a line from the same millisecond arriving later still shows', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		try {
			const a = { time: 5, level: 'INFO', msg: 'burst a', source: 'core' as const };
			const b = { time: 5, level: 'INFO', msg: 'burst b', source: 'core' as const };
			getLogs.mockResolvedValue({ entries: [a], has_more: false });
			render(<Logs />);
			await screen.findByText('burst a');
			fireEvent.click(screen.getByText('clear'));

			getLogs.mockResolvedValue({ entries: [b, a], has_more: false });
			await vi.advanceTimersByTimeAsync(10_000);
			expect(await screen.findByText('burst b')).toBeInTheDocument();
			expect(screen.queryByText('burst a')).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe('clear pressed before a new query answers (#528)', () => {
	test('still hides those lines when the new query returns them', async () => {
		const old = { time: 1, level: 'WARN', msg: 'seen already', source: 'core' as const };
		getLogs.mockResolvedValue({ entries: [old], has_more: false });
		render(<Logs />);
		await screen.findByText('seen already');

		let answer!: (v: unknown) => void;
		getLogs.mockReturnValueOnce(new Promise(r => (answer = r)));
		fireEvent.click(screen.getByRole('button', { name: 'WARN' }));
		fireEvent.click(screen.getByText('clear'));
		answer({ entries: [old], has_more: false });
		await waitFor(() => expect(getLogs).toHaveBeenCalledWith({ limit: 2000, level: 'WARN' }));
		await new Promise(r => setTimeout(r, 0));
		expect(screen.queryByText('seen already')).toBeNull();
	});
});

test('a rejected log read shows retry and recovers', async () => {
	getLogs.mockRejectedValueOnce(new Error('offline'));
	getLogs.mockResolvedValue({
		entries: [{ time: 2000, level: 'INFO', msg: 'log recovered', source: 'core' }],
		has_more: false,
	});
	render(<Logs />);
	expect(await screen.findByRole('alert')).toHaveTextContent('Failed to load logs');
	expect(screen.queryByText('log recovered')).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('log recovered')).toBeInTheDocument();
});
