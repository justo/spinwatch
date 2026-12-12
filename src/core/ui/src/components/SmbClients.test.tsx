import { describe, test, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import type { WakeSmbClients, WakeSmbSession } from '@spinwatch/shared';
import { api } from '../api';
import { SAMPLE_RETRIES, SAMPLE_RETRY_MS, SmbClients, isSmbdAttribution } from './SmbClients';

const NOW = 1_770_000_000;

function session(p: Partial<WakeSmbSession> = {}): WakeSmbSession {
	return {
		session_id: '1',
		username: 'alice',
		machine: 'laptop1',
		addresses: ['ipv4:192.0.2.50:49702'],
		ips: ['192.0.2.50'],
		...p,
	};
}

function clients(p: Partial<WakeSmbClients> = {}): WakeSmbClients {
	return { sampled: true, sampled_at: NOW, error: null, sessions: [], ...p };
}

const UNSAMPLED = clients({ sampled: false, sampled_at: null });

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(Date, 'now').mockReturnValue(NOW * 1000);
});

afterEach(() => {
	vi.useRealTimers();
});

describe('isSmbdAttribution', () => {
	const a = (process_name: string, raw_process_name: string | null = null, source = 'disk_read' as const) => ({
		process_name,
		raw_process_name,
		source,
		container_id: null,
		container_name: null,
	});

	test('the collapsed identity and pre-collapse per-client comms', () => {
		expect(isSmbdAttribution(a('smbd'))).toBe(true);
		expect(isSmbdAttribution(a('smbd[192.0.2.'))).toBe(true);
		expect(isSmbdAttribution(a('smbd', 'smbd[192.0.2.'))).toBe(true);
	});

	test('a verified Samba writer in the flush that woke the pool, stored with empty container fields', () => {
		expect(isSmbdAttribution({ ...a('smbd'), source: 'txg_writer' })).toBe(true);
		expect(isSmbdAttribution({ ...a('smbd'), source: 'txg_writer', container_id: '', container_name: '' })).toBe(true);
	});

	test('not a lookalike or a cause with no process', () => {
		expect(isSmbdAttribution(a('smbdiagnose'))).toBe(false);
		expect(isSmbdAttribution(a('nfsd'))).toBe(false);
		expect(isSmbdAttribution({ ...a('smbd'), source: 'journal' })).toBe(false);
		expect(isSmbdAttribution({ ...a('smbd'), source: 'txg' })).toBe(false);
	});

	test('not a containerised smbd, whose clients the host sample cannot see', () => {
		expect(isSmbdAttribution({ ...a('smbd'), container_id: 'abc123', container_name: 'samba-server' })).toBe(false);
	});
});

describe('SmbClients', () => {
	test('lists each client by address, user and machine name', async () => {
		vi.spyOn(api, 'getEventSmb').mockResolvedValue(
			clients({
				sessions: [
					session(),
					session({
						session_id: '2',
						username: '',
						machine: '198.51.100.7',
						addresses: ['ipv4:198.51.100.7:50311'],
						ips: ['198.51.100.7'],
					}),
				],
			}),
		);
		render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		const rows = await screen.findAllByTestId('smb-session');
		expect(rows.map(r => r.textContent)).toEqual(['192.0.2.50 · alice · laptop1', '198.51.100.7']);
	});

	test('client-supplied names render as text, never markup', async () => {
		vi.spyOn(api, 'getEventSmb').mockResolvedValue(
			clients({ sessions: [session({ username: '<img src=x onerror=alert(1)>' })] }),
		);
		const { container } = render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		await screen.findByText(/<img src=x/);
		expect(container.querySelector('img')).toBeNull();
	});

	test('a sample with no sessions says nobody was connected', async () => {
		vi.spyOn(api, 'getEventSmb').mockResolvedValue(clients());
		render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		await waitFor(() => expect(screen.getByTestId('smb-clients-status')).toHaveTextContent('none connected'));
	});

	test('a failed sample reads as unknown, not as nobody connected', async () => {
		vi.spyOn(api, 'getEventSmb').mockResolvedValue(clients({ sampled: false, error: 'probe: 503 smbstatus failed' }));
		render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		const status = await screen.findByTestId('smb-clients-status');
		expect(status).toHaveTextContent('sampling failed');
		expect(status).toHaveAttribute('title', 'probe: 503 smbstatus failed');
	});

	test('an old wake with no sample is final and is not re-fetched', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const get = vi.spyOn(api, 'getEventSmb').mockResolvedValue(UNSAMPLED);
		render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		await act(async () => {});
		expect(screen.getByTestId('smb-clients-status')).toHaveTextContent(/· not sampled$/);
		await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS * 3));
		expect(get).toHaveBeenCalledTimes(1);
	});

	test('a just-detected wake waits for its sample to attach', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const get = vi
			.spyOn(api, 'getEventSmb')
			.mockResolvedValueOnce(UNSAMPLED)
			.mockResolvedValueOnce(clients({ sessions: [session()] }));
		render(<SmbClients eventId={1} wokenAt={NOW - 2} />);

		await act(async () => {});
		expect(screen.getByTestId('smb-clients-status')).toHaveTextContent('not sampled yet');
		await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS));
		expect(get).toHaveBeenCalledTimes(2);
		expect(screen.getByTestId('smb-session')).toHaveTextContent('192.0.2.50 · alice · laptop1');
	});

	test('a failed retry keeps waiting rather than giving up', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const get = vi
			.spyOn(api, 'getEventSmb')
			.mockResolvedValueOnce(UNSAMPLED)
			.mockRejectedValueOnce(new Error('GET /api/events/1/smb: 502'))
			.mockResolvedValueOnce(clients({ sessions: [session()] }));
		render(<SmbClients eventId={1} wokenAt={NOW - 2} />);

		await act(async () => {});
		await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS));
		expect(screen.getByTestId('smb-clients-status')).toHaveTextContent('not sampled yet');
		await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS));
		expect(get).toHaveBeenCalledTimes(3);
		expect(screen.getByTestId('smb-session')).toHaveTextContent('192.0.2.50 · alice · laptop1');
	});

	test('polling stops after the retry budget even if the clocks disagree', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const get = vi.spyOn(api, 'getEventSmb').mockResolvedValue(UNSAMPLED);
		// A woken_at ahead of the browser clock: the age test alone would never expire.
		render(<SmbClients eventId={1} wokenAt={NOW + 3600} />);

		for (let i = 0; i <= SAMPLE_RETRIES + 2; i++) {
			await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS));
		}
		expect(get).toHaveBeenCalledTimes(SAMPLE_RETRIES + 1);
		expect(screen.getByTestId('smb-clients-status')).toHaveTextContent(/· not sampled$/);
	});

	test('unmounting cancels a pending retry', async () => {
		vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
		const get = vi.spyOn(api, 'getEventSmb').mockResolvedValue(UNSAMPLED);
		const { unmount } = render(<SmbClients eventId={1} wokenAt={NOW - 2} />);

		await act(async () => {});
		unmount();
		await act(async () => vi.advanceTimersByTime(SAMPLE_RETRY_MS * 3));
		expect(get).toHaveBeenCalledTimes(1);
	});

	test('a request that fails says so', async () => {
		vi.spyOn(api, 'getEventSmb').mockRejectedValue(new Error('GET /api/events/1/smb: 500'));
		render(<SmbClients eventId={1} wokenAt={NOW - 3600} />);

		await waitFor(() => expect(screen.getByTestId('smb-clients-status')).toHaveTextContent('could not load'));
	});
});
