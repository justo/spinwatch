import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import Events from './Events';
import { useStore } from '../store';
import { api } from '../api';
import type { WakeEvent, WakeAttribution } from '../api';

function event(p: Partial<WakeEvent> = {}): WakeEvent {
	return {
		id: 1,
		pool: 'tank',
		woken_at: 1_770_000_000,
		disks: [{ disk_id: 1, device: '/dev/sda', label: 'tank-1' }],
		waker_pid: 100,
		waker_process: 'middlewared',
		container_id: null,
		container_name: null,
		container_image: null,
		compose_project: null,
		compose_service: null,
		attribution_source: 'file',
		attribution_confidence: 'high',
		identity_id: 42,
		...p,
	};
}

function attribution(p: Partial<WakeAttribution> = {}): WakeAttribution {
	return {
		id: 10,
		process_name: 'middlewared',
		pid: 100,
		container_id: null,
		container_name: null,
		container_image: null,
		compose_project: null,
		compose_service: null,
		pool: 'tank',
		source: 'file',
		read_count: 1,
		write_count: 0,
		first_event_at: 1_770_000_000,
		last_event_at: 1_770_000_001,
		confidence: 'high',
		raw_process_name: 'asyncio_loop',
		enrichment_source: 'knowledge-base',
		dataset: 'tank/apps',
		detail: null,
		score: 1,
		is_primary: true,
		identity_id: 42,
		...p,
	};
}

function show() {
	render(
		<MemoryRouter>
			<Events />
		</MemoryRouter>,
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().closeIdentity();
});

describe('Events', () => {
	test('the waker name links to that process page', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42');
	});

	test('following the link does not also collapse the row', async () => {
		// The row toggles its attributions on click; the link sits inside it, so
		// the two interactions have to stay separate.
		vi.spyOn(api, 'getEvents').mockResolvedValue([event()]);
		const attrs = vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(attrs).not.toHaveBeenCalled();
	});

	test('an identity-less ZFS wake links to that cause page (#210)', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([
			event({ waker_process: 'ZFS scrub', attribution_source: 'zfs', identity_id: null }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'ZFS scrub' })).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
	});

	test('a file wake with no identity leaves the name as plain text', async () => {
		// Recorded before identities existed (#78): there is nothing to open.
		vi.spyOn(api, 'getEvents').mockResolvedValue([
			event({ waker_process: 'smbd', attribution_source: 'file', identity_id: null }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test('an attribution row links to its own process page', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ waker_process: 'smbd', identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'rclone', identity_id: 77 }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		await waitFor(() => expect(screen.getByText('rclone')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'rclone' })).toHaveAttribute('href', '/processes/77');
	});

	test('a wake that could not choose names the causes it tied with, each linked (#299)', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([
			event({
				waker_process: 'ZFS scrub',
				attribution_source: 'zfs',
				identity_id: null,
				waker_ties: [
					{ process_name: 'ZFS txg sync', source: 'txg', identity_id: null },
					{ process_name: 'jellyfin', source: 'file', identity_id: 9 },
				],
			}),
		]);
		show();

		const line = await screen.findByTestId('tied-line');
		expect(line).toHaveTextContent('or ZFS txg sync');
		expect(line).toHaveTextContent(', jellyfin');
		expect(screen.getByRole('link', { name: 'ZFS txg sync' })).toHaveAttribute(
			'href',
			'/processes/txg:ZFS%20txg%20sync',
		);
		expect(screen.getByRole('link', { name: 'jellyfin' })).toHaveAttribute('href', '/processes/9');
	});

	test('a wake with no ties, or from a server that sends none, shows no tie line', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ id: 1, waker_ties: [] }), event({ id: 2 })]);
		show();

		await waitFor(() => expect(screen.getAllByText('middlewared')).toHaveLength(2));
		expect(screen.queryByTestId('tied-line')).not.toBeInTheDocument();
	});

	test('the expanded rows say which tie with the primary and which is its flush', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ waker_process: 'smbd', identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'smbd', write_count: 2 }),
			attribution({ id: 12, process_name: 'cron', source: 'journal', is_primary: false, relation: 'tie' }),
			attribution({ id: 13, process_name: 'ZFS txg sync', source: 'txg', is_primary: false, relation: 'flush' }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		expect(await screen.findByTestId('relation-tie')).toHaveTextContent('As likely as the primary');
		expect(screen.getByTestId('relation-flush')).toHaveTextContent('Committed the writes above');
		expect(screen.getAllByTestId(/^relation-/)).toHaveLength(2);
	});

	test('a wake started by a scheduled task names the task (#236)', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([
			event({
				waker_process: 'ZFS scrub',
				attribution_source: 'zfs',
				identity_id: null,
				scheduled: { kind: 'scrub', task_id: 1, name: 'Scrub of tank', schedule: 'Sundays 00:00', fired_at: 0 },
			}),
			event({ id: 2, waker_process: 'smbd' }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		const lines = screen.getAllByTestId('scheduled-line');
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent('Scrub of tank· Sundays 00:00');
	});

	test('a wake with smbd attributions shows the SMB clients sampled at it once (#183)', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ id: 7, waker_process: 'smbd', identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ process_name: 'smbd', raw_process_name: 'smbd[192.0.2.' }),
			attribution({ id: 11, process_name: 'rclone', raw_process_name: 'rclone', is_primary: false }),
			attribution({ id: 12, process_name: 'smbd[198.51.10', raw_process_name: null, is_primary: false }),
		]);
		const smb = vi.spyOn(api, 'getEventSmb').mockResolvedValue({
			sampled: true,
			sampled_at: 1_770_000_001,
			error: null,
			sessions: [
				{
					session_id: '1',
					username: 'alice',
					machine: 'laptop1',
					addresses: ['ipv4:192.0.2.50:1'],
					ips: ['192.0.2.50'],
				},
			],
		});
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		await waitFor(() => expect(screen.getByTestId('smb-session')).toHaveTextContent('192.0.2.50 · alice · laptop1'));
		expect(screen.getAllByTestId('smb-clients')).toHaveLength(1);
		expect(smb).toHaveBeenCalledTimes(1);
		expect(smb).toHaveBeenCalledWith(7, expect.anything());
	});

	test('a wake with no smbd attribution never asks for SMB clients', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		const smb = vi.spyOn(api, 'getEventSmb');
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		await waitFor(() => expect(screen.getByText('← asyncio_loop')).toBeInTheDocument());
		expect(screen.queryByTestId('smb-clients')).not.toBeInTheDocument();
		expect(smb).not.toHaveBeenCalled();
	});

	test('the enrichment hint stays a hint rather than growing', async () => {
		// The miniature version of what the process page does properly (#171) — it
		// points there instead of accumulating fields of its own.
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		await waitFor(() => expect(screen.getByText('← asyncio_loop')).toBeInTheDocument());
	});
});

describe('Events (#528)', () => {
	test('a row expands from the keyboard', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event()]);
		const attrs = vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		const row = (await screen.findByText('middlewared')).closest('tr')!;
		row.focus();
		await userEvent.keyboard('{Enter}');
		expect(attrs).toHaveBeenCalledWith(1);
		expect(row).toHaveAttribute('aria-expanded', 'true');
	});

	test('a live wake is replaced by the full row', async () => {
		const get = vi.spyOn(api, 'getEvents').mockResolvedValue([]);
		show();
		await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

		get.mockResolvedValue([event({ id: 2, waker_process: 'rclone', identity_id: 7 })]);
		act(() => useStore.getState().setLatestWakeEvent(event({ id: 2, waker_process: 'rclone', identity_id: null })));
		expect(await screen.findByRole('link', { name: 'rclone' })).toHaveAttribute('href', '/processes/7');
		expect(get).toHaveBeenCalledTimes(2);
	});
});

describe('Events load failure (#528)', () => {
	test('says the load failed rather than that there are no wakes, and retries', async () => {
		const get = vi.spyOn(api, 'getEvents').mockRejectedValueOnce(new Error('GET /api/events: 502'));
		get.mockResolvedValueOnce([event()]);
		show();
		expect(await screen.findByRole('alert')).toHaveTextContent('GET /api/events: 502');
		expect(screen.queryByText('No wake events recorded yet.')).toBeNull();
		await userEvent.click(screen.getByRole('button', { name: /retry/ }));
		expect(await screen.findByText('middlewared')).toBeInTheDocument();
	});
});
