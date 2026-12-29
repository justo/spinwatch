import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor, within } from '@testing-library/react';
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
		attribution_source: 'disk_read',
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
		source: 'disk_read',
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

type EventsPage = Awaited<ReturnType<typeof api.getEventsPage>>;

// What the server answers: a cursor only when the page is full, as a short page is the last.
function pg(events: WakeEvent[], nextCursor?: string | null): EventsPage {
	const last = events[events.length - 1];
	return {
		events,
		nextCursor:
			nextCursor !== undefined ? nextCursor : last && events.length >= 100 ? `${last.woken_at}:${last.id}` : null,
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
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event()]));
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'middlewared' })).toHaveAttribute('href', '/processes/42');
	});

	test('following the link does not also collapse the row', async () => {
		// The row toggles its attributions on click; the link sits inside it, so
		// the two interactions have to stay separate.
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event()]));
		const attrs = vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(attrs).not.toHaveBeenCalled();
	});

	test('an identity-less ZFS wake links to that cause page (#210)', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ waker_process: 'ZFS scrub', attribution_source: 'zfs', identity_id: null })]),
		);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'ZFS scrub' })).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
	});

	test('leads with observed SMART activity and links to its guidance', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({
					attribution_source: null,
					waker_process: null,
					attribution_status: 'unresolved',
					possible_cause: {
						source: 'journal',
						name: 'SMART test',
						detail: 'SMART long test · cron job',
						confidence: 'medium',
					},
				}),
			]),
		);
		show();

		const possible = await screen.findByTestId('possible-cause');
		expect(possible).toHaveTextContent('SMART test');
		expect(possible).toHaveTextContent('SMART long test · cron job');
		expect(screen.queryByText(/cause unresolved|possible cause|confidence/i)).toBeNull();
		expect(within(possible).getByRole('link', { name: 'SMART test' })).toHaveAttribute(
			'href',
			'/processes/journal:SMART%20test',
		);
	});

	test('a schedule match stays distinct from an observed operation', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({
					waker_process: 'ZFS txg sync',
					attribution_source: 'txg',
					identity_id: null,
					possible_cause: {
						source: 'zfs',
						name: 'ZFS snapshot',
						schedule_only: true,
						confidence: 'low',
						detail: 'Backup was due 3s before wake',
					},
				}),
			]),
		);
		show();
		expect(await screen.findByText('Scheduled · ZFS snapshot')).toBeVisible();
		expect(screen.queryByRole('link', { name: 'ZFS snapshot' })).toBeNull();
		expect(screen.getByRole('link', { name: 'ZFS txg sync' })).toBeVisible();
	});

	test('activity that follows the wake is marked as context', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event()]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({
				process_name: 'SMART test',
				source: 'journal',
				is_primary: false,
				confidence: 'low',
				first_event_at: 1_770_000_001,
			}),
		]);
		show();
		await userEvent.click(await screen.findByText('tank-1'));
		expect(await screen.findByText('First seen after wake')).toBeVisible();
	});

	test('a process wake with no identity leaves the name as plain text', async () => {
		// There is nothing to open.
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ waker_process: 'smbd', attribution_source: 'disk_read', identity_id: null })]),
		);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test('renders eBPF disk misses and unavailable or unresolved causes', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({ id: 1, waker_process: 'reader', attribution_source: 'disk_read', identity_id: 20 }),
				event({ id: 2, waker_process: null, attribution_source: null, attribution_status: 'unavailable' }),
				event({ id: 3, waker_process: null, attribution_source: null, attribution_status: 'unresolved' }),
			]),
		);
		show();

		expect(await screen.findByText('READER')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'reader' })).toHaveAttribute('href', '/processes/20');
		expect(screen.getByText('Attribution unavailable')).toBeInTheDocument();
		expect(screen.getByText('Cause unresolved')).toBeInTheDocument();
	});

	test('corrects a loaded wake even outside the refreshed first page', async () => {
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(
				pg([event({ waker_process: 'ZFS txg sync', attribution_source: 'txg', identity_id: null })]),
			)
			.mockResolvedValue(pg([event({ id: 2 })]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([]);
		show();
		await screen.findByText('ZFS txg sync');
		act(() =>
			useStore
				.getState()
				.setLatestWakeEvent(
					event({ attribution_updated: true, waker_process: 'late-writer', attribution_source: 'txg_writer' }),
				),
		);
		await screen.findByText('middlewared');
		expect(screen.getByRole('link', { name: 'late-writer' })).toHaveAttribute('href', '/processes/42');
		expect(screen.queryByText('ZFS txg sync')).not.toBeInTheDocument();
	});

	test('applies corrections to two older wakes that arrive together', async () => {
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg([event({ id: 1, waker_process: 'old' }), event({ id: 2 })]))
			.mockResolvedValue(pg([event({ id: 3 })]));
		show();
		await screen.findByText('old');
		act(() => {
			for (const id of [1, 2]) {
				useStore.getState().setLatestWakeEvent(event({ id, waker_process: `writer-${id}`, attribution_updated: true }));
			}
		});
		expect(await screen.findByText('writer-1')).toBeInTheDocument();
		expect(screen.getByText('writer-2')).toBeInTheDocument();
		expect(screen.queryByText('old')).not.toBeInTheDocument();
	});

	test('refreshes expanded attribution rows when a late cause lands', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ waker_process: null, attribution_source: null, attribution_status: 'unavailable' })]),
		);
		vi.spyOn(api, 'getEventAttributions')
			.mockResolvedValueOnce([attribution({ id: 11, process_name: 'ZFS scrub', source: 'zfs' })])
			.mockResolvedValueOnce([attribution({ id: 12, process_name: 'late-reader', source: 'disk_read' })]);
		show();

		await userEvent.click(await screen.findByText('Attribution unavailable'));
		expect(await screen.findByText('ZFS scrub')).toBeInTheDocument();
		act(() =>
			useStore.getState().setLatestWakeEvent(event({ attribution_updated: true, attribution_status: 'confirmed' })),
		);
		expect(await screen.findByText('late-reader')).toBeInTheDocument();
		expect(screen.queryByText('ZFS scrub')).not.toBeInTheDocument();
	});

	test('an older answer for a corrected wake does not replace the newer one', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ waker_process: null, attribution_source: null, attribution_status: 'unavailable' })]),
		);
		const answers: ((rows: ReturnType<typeof attribution>[]) => void)[] = [];
		vi.spyOn(api, 'getEventAttributions').mockImplementation(() => new Promise(resolve => answers.push(resolve)));
		show();

		await userEvent.click(await screen.findByText('Attribution unavailable'));
		for (let n = 0; n < 2; n++) act(() => useStore.getState().setLatestWakeEvent(event({ attribution_updated: true })));
		await act(async () => answers[2]!([attribution({ id: 12, process_name: 'late-reader' })]));
		await act(async () => answers[1]!([attribution({ id: 11, process_name: 'stale-reader' })]));
		expect(screen.getByText('late-reader')).toBeInTheDocument();
		expect(screen.queryByText('stale-reader')).not.toBeInTheDocument();
	});

	test('each cause names what its count counts', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ waker_process: 'smbd', identity_id: null })]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'cron', source: 'journal', read_count: 2, write_count: 1 }),
			attribution({ id: 12, process_name: 'plex', source: 'disk_read', read_count: 3, identity_id: 43 }),
			attribution({
				id: 13,
				process_name: 'rclone',
				source: 'txg_candidate',
				read_count: 0,
				write_count: 1,
				identity_id: 44,
			}),
		]);
		show();

		await userEvent.click(await screen.findByText('smbd'));

		expect(await screen.findByText('2r · 1w')).toHaveAttribute('title', expect.stringMatching(/^Reads and writes/));
		expect(screen.getByText('3 read misses')).toBeInTheDocument();
		expect(screen.getByText('1 write call')).toBeInTheDocument();
		expect(screen.getByRole('columnheader', { name: 'Details' })).toBeInTheDocument();
	});

	test('an attribution row links to its own process page', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ waker_process: 'smbd', identity_id: null })]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'rclone', identity_id: 77 }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		await waitFor(() => expect(screen.getByText('rclone')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'rclone' })).toHaveAttribute('href', '/processes/77');
	});

	test.each(['txg_candidate', 'txg_writer'] as const)(
		'a shared %s wake links the other writers as contributors',
		async source => {
			vi.spyOn(api, 'getEventsPage').mockResolvedValue(
				pg([
					event({
						waker_process: 'smbd',
						attribution_source: source,
						identity_id: null,
						waker_ties: [{ process_name: 'restic', source, identity_id: 9 }],
					}),
				]),
			);
			vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
				attribution({ process_name: 'smbd', source }),
				attribution({ id: 11, process_name: 'restic', source, is_primary: false, relation: 'tie' }),
			]);
			show();
			const line = await screen.findByTestId('tied-line');
			expect(line).toHaveTextContent('Also wrote · restic');
			expect(within(line).getByRole('link', { name: 'restic' })).toHaveAttribute('href', '/processes/9');
			await userEvent.click(screen.getByText('smbd'));
			expect(await screen.findByTestId('relation-tie')).toHaveTextContent('Also wrote');
		},
	);

	test('a wake that could not choose names the causes it tied with, each linked (#299)', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({
					waker_process: 'ZFS scrub',
					attribution_source: 'zfs',
					identity_id: null,
					waker_ties: [
						{ process_name: 'ZFS txg sync', source: 'txg', identity_id: null },
						{ process_name: 'jellyfin', source: 'disk_read', identity_id: 9 },
					],
				}),
			]),
		);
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
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ id: 1, waker_ties: [] }), event({ id: 2 })]));
		show();

		await waitFor(() => expect(screen.getAllByText('middlewared')).toHaveLength(2));
		expect(screen.queryByTestId('tied-line')).not.toBeInTheDocument();
	});

	test('the expanded rows say which tie with the primary and which is its flush', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ waker_process: 'smbd', identity_id: null })]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'smbd', write_count: 2 }),
			attribution({ id: 12, process_name: 'cron', source: 'journal', is_primary: false, relation: 'tie' }),
			attribution({ id: 13, process_name: 'ZFS txg sync', source: 'txg', is_primary: false, relation: 'flush' }),
		]);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		expect(await screen.findByTestId('relation-tie')).toHaveTextContent('Also active at wake');
		expect(screen.getByTestId('relation-flush')).toHaveTextContent('ZFS flushed the pool');
		expect(screen.getAllByTestId(/^relation-/)).toHaveLength(2);
	});

	test('a recorded replication run explains timing while preserving the observed flush', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({
					waker_process: 'ZFS metadata sync',
					attribution_source: 'txg',
					identity_id: null,
					scheduled: {
						kind: 'replication',
						task_id: 1,
						name: 'Nightly copy',
						schedule: 'Daily 05:00',
						fired_at: 0,
						running: true,
					},
				}),
			]),
		);
		show();
		expect(await screen.findByTestId('scheduled-line')).toHaveTextContent('During TrueNAS Replication · Nightly copy');
		expect(screen.getByText('ZFS metadata sync')).toBeInTheDocument();
	});

	test('a wake started by a scheduled task names the task (#236)', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([
				event({
					waker_process: 'ZFS scrub',
					attribution_source: 'zfs',
					identity_id: null,
					scheduled: { kind: 'scrub', task_id: 1, name: 'Scrub of tank', schedule: 'Sundays 00:00', fired_at: 0 },
				}),
				event({ id: 2, waker_process: 'smbd' }),
			]),
		);
		show();

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		const lines = screen.getAllByTestId('scheduled-line');
		expect(lines).toHaveLength(1);
		expect(lines[0]).toHaveTextContent('Scrub of tank· Sundays 00:00');
	});

	test('a wake with smbd attributions shows the SMB clients sampled at it once (#183)', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ id: 7, waker_process: 'smbd', identity_id: null })]));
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

	test('a verified Samba writer opens its process and keeps the SMB sample as connection context', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ id: 8, waker_process: 'smbd', attribution_source: 'txg_writer', identity_id: 51 })]),
		);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({
				id: 20,
				process_name: 'smbd',
				raw_process_name: 'smbd',
				source: 'txg_writer',
				container_id: '',
				container_name: '',
				read_count: 0,
				write_count: 2,
				detail: 'Verified writer in TXG 41',
				identity_id: 51,
			}),
			attribution({
				id: 21,
				process_name: 'ZFS txg sync',
				raw_process_name: null,
				source: 'txg',
				relation: 'flush',
				is_primary: false,
				detail: 'txg 41 · 4 KiB flushed',
				identity_id: null,
			}),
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

		await waitFor(() => expect(screen.getByRole('link', { name: 'smbd' })).toHaveAttribute('href', '/processes/51'));
		expect(screen.getByText('WRITER')).toHaveAttribute(
			'title',
			'This process wrote to the ZFS flush that woke the disk. Others may have too.',
		);
		await userEvent.click(screen.getByText('tank-1'));

		await waitFor(() => expect(screen.getByTestId('smb-session')).toHaveTextContent('192.0.2.50 · alice · laptop1'));
		expect(screen.getByTestId('smb-clients')).toHaveTextContent('SMB connection context');
		expect(smb).toHaveBeenCalledWith(8, expect.anything());
		expect(screen.getByText('2 commits')).toBeInTheDocument();
		expect(screen.queryByText('2w')).toBeNull();
		expect(screen.getAllByRole('link', { name: 'smbd' }).map(l => l.getAttribute('href'))).toEqual([
			'/processes/51',
			'/processes/51',
		]);
		expect(screen.getByRole('link', { name: 'ZFS txg sync' })).toHaveAttribute(
			'href',
			'/processes/txg:ZFS%20txg%20sync',
		);
		expect(screen.getByTestId('relation-flush')).toBeInTheDocument();
	});

	test('a Samba writer identified by timing shows the write calls and SMB sample without a confidence grade', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ id: 9, waker_process: 'smbd', attribution_source: 'txg_candidate', identity_id: 51 })]),
		);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({
				id: 30,
				process_name: 'smbd',
				raw_process_name: 'smbd',
				source: 'txg_candidate',
				container_id: '',
				container_name: '',
				read_count: 0,
				write_count: 2,
				confidence: 'low',
				detail: 'Wrote to tank/share before TXG 41 flushed · membership not verified',
				identity_id: 51,
			}),
			attribution({
				id: 31,
				process_name: 'ZFS txg sync',
				raw_process_name: null,
				source: 'txg',
				relation: 'flush',
				is_primary: false,
				detail: 'txg 41 · 4 KiB flushed · writer capture incomplete',
				identity_id: null,
			}),
		]);
		vi.spyOn(api, 'getEventSmb').mockResolvedValue({
			sampled: true,
			sampled_at: 1_770_000_001,
			error: null,
			sessions: [],
		});
		show();

		await waitFor(() => expect(screen.getByRole('link', { name: 'smbd' })).toHaveAttribute('href', '/processes/51'));
		expect(screen.getByText('WRITER')).toBeInTheDocument();
		expect(screen.queryByText(/confidence/i)).toBeNull();
		await userEvent.click(screen.getByText('tank-1'));

		await waitFor(() => expect(screen.getByTestId('smb-clients')).toBeInTheDocument());
		expect(screen.getByTestId('smb-clients')).not.toHaveTextContent('SMB connection context');
		expect(screen.getByText('2 write calls')).toBeInTheDocument();
		expect(screen.queryByText('2 commits')).toBeNull();
		expect(screen.getByTestId('relation-flush')).toHaveTextContent('ZFS flushed the pool');
		expect(screen.getByText('Wrote to tank/share before TXG 41 flushed')).toBeVisible();
		expect(screen.queryByText(/not verified|writer capture incomplete|confidence|^low$/i)).toBeNull();
		expect(screen.getAllByText('WRITER')).toHaveLength(2);
	});

	test('a live verified-writer row with no identity yet is plain text, not a cause link', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(
			pg([event({ waker_process: 'smbd', attribution_source: 'txg_writer', identity_id: null })]),
		);
		show();

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		expect(screen.queryByRole('link', { name: 'smbd' })).not.toBeInTheDocument();
	});

	test('a wake with no smbd attribution never asks for SMB clients', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ identity_id: null })]));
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
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ identity_id: null })]));
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		await waitFor(() => expect(screen.getByText('← asyncio_loop')).toBeInTheDocument());
	});
});

describe('Events (#528)', () => {
	test('a row expands from the keyboard', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event()]));
		const attrs = vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		show();

		const row = (await screen.findByText('middlewared')).closest('tr')!;
		row.focus();
		await userEvent.keyboard('{Enter}');
		expect(attrs).toHaveBeenCalledWith(1);
		expect(row).toHaveAttribute('aria-expanded', 'true');
	});

	test('a live wake is replaced by the full row', async () => {
		const get = vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([]));
		show();
		await waitFor(() => expect(get).toHaveBeenCalledTimes(1));

		get.mockResolvedValue(pg([event({ id: 2, waker_process: 'rclone', identity_id: 7 })]));
		act(() => useStore.getState().setLatestWakeEvent(event({ id: 2, waker_process: 'rclone', identity_id: null })));
		expect(await screen.findByRole('link', { name: 'rclone' })).toHaveAttribute('href', '/processes/7');
		expect(get).toHaveBeenCalledTimes(2);
	});
});

describe('Events load failure (#528)', () => {
	test('says the load failed rather than that there are no wakes, and retries', async () => {
		const get = vi.spyOn(api, 'getEventsPage').mockRejectedValueOnce(new Error('GET /api/events: 502'));
		get.mockResolvedValueOnce(pg([event()]));
		show();
		expect(await screen.findByRole('alert')).toHaveTextContent('GET /api/events: 502');
		expect(screen.queryByText('No wake events recorded yet.')).toBeNull();
		await userEvent.click(screen.getByRole('button', { name: /retry/i }));
		expect(await screen.findByText('middlewared')).toBeInTheDocument();
	});

	test('a failed attribution read says so, keeps the row and retries', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event({ waker_process: 'smbd', identity_id: null })]));
		const attrs = vi.spyOn(api, 'getEventAttributions').mockRejectedValueOnce(new Error('offline'));
		attrs.mockResolvedValue([attribution()]);
		show();
		await userEvent.click(await screen.findByText('smbd'));
		expect(await screen.findByText('Could not load event attributions.')).toHaveAttribute('role', 'alert');
		expect(screen.getByText('smbd')).toBeInTheDocument();
		await userEvent.click(screen.getByRole('button', { name: 'Retry' }));
		await waitFor(() => expect(screen.queryByText('Could not load event attributions.')).toBeNull());
		expect(attrs).toHaveBeenCalledTimes(2);
	});
});

describe('Events paging and pool filter (#630)', () => {
	const PAGE = 100;
	const wakes = (n: number, from: number, p: Partial<WakeEvent> = {}) =>
		Array.from({ length: n }, (_, i) =>
			event({ id: from - i, woken_at: 1_770_000_000 + from - i, waker_process: `proc-${from - i}`, ...p }),
		);

	test('Load more asks for the page after the last row and appends it', async () => {
		const first = wakes(PAGE, 250);
		const get = vi
			.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg(first))
			.mockResolvedValueOnce(pg(wakes(30, 150)));
		show();

		await screen.findByText('proc-250');
		expect(screen.getByText('100+ events')).toBeInTheDocument();
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));

		await screen.findByText('proc-121');
		expect(get).toHaveBeenLastCalledWith({ limit: PAGE, before: '1770000151:151' });
		expect(screen.getByText('130 events')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
	});

	test.each([
		['newer', 251],
		['backdated', 5],
	] as const)('a %s live wake between pages preserves the history boundary', async (_description, timestamp) => {
		const history = wakes(125, 250);
		const live = event({ id: 251, woken_at: 1_770_000_000 + timestamp, waker_process: 'live-waker' });
		const rows = [...history];
		const get = vi.spyOn(api, 'getEventsPage').mockImplementation(async params => {
			const [time, id] = params?.before?.split(':').map(Number) ?? [];
			const after = rows.filter(
				row => !params?.before || row.woken_at < time || (row.woken_at === time && row.id < id),
			);
			const events = after.slice(0, PAGE);
			const last = events[events.length - 1];
			return pg(events, after.length > PAGE && last ? `${last.woken_at}:${last.id}` : null);
		});
		show();
		await screen.findByText('100+ events');
		rows.push(live);
		rows.sort((a, b) => b.woken_at - a.woken_at || b.id - a.id);
		await act(async () => useStore.getState().setLatestWakeEvent(live));
		expect(get).toHaveBeenCalledTimes(2);
		expect(screen.getByText('101+ events')).toBeInTheDocument();
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		expect(get).toHaveBeenLastCalledWith({ limit: PAGE, before: '1770000151:151' });
		expect(await screen.findByText('126 events')).toBeInTheDocument();
		expect(screen.getAllByRole('link', { name: /^(live-waker|proc-\d+)$/ }).map(link => link.textContent)).toEqual(
			rows.map(row => row.waker_process),
		);
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
	});

	test.each(['resolves', 'rejects'])('ignores an old Load more that %s after a pool switch', async outcome => {
		let resolve!: (page: EventsPage) => void;
		let reject!: (error: Error) => void;
		const pending = new Promise<EventsPage>((ok, fail) => {
			resolve = ok;
			reject = fail;
		});
		const first = wakes(PAGE, 250);
		first[0].pool = 'pool2';
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg(first))
			.mockReturnValueOnce(pending)
			.mockResolvedValueOnce(pg([first[0]]));
		show();
		await screen.findByText('100+ events');
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		await userEvent.click(screen.getByRole('radio', { name: 'pool2' }));
		await screen.findByText('1 events');
		await act(async () => {
			if (outcome === 'resolves') resolve(pg(wakes(10, 150)));
			else reject(new Error('old page failed'));
		});
		expect(screen.queryByRole('alert')).toBeNull();
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
		expect(screen.getByText('1 events')).toBeInTheDocument();
		expect(screen.queryByText('proc-150')).toBeNull();
	});

	test('switching back to All discards the older All request', async () => {
		const first = wakes(PAGE, 250);
		first[0].pool = 'pool2';
		let resolve!: (page: EventsPage) => void;
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg(first))
			.mockReturnValueOnce(
				new Promise<EventsPage>(ok => {
					resolve = ok;
				}),
			)
			.mockResolvedValueOnce(pg([first[0]]))
			.mockResolvedValueOnce(pg(wakes(PAGE, 450)));
		show();
		await screen.findByText('100+ events');
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		await userEvent.click(screen.getByRole('radio', { name: 'pool2' }));
		await screen.findByText('1 events');
		await userEvent.click(screen.getByRole('radio', { name: 'All' }));
		await screen.findByText('proc-450');
		await act(async () => resolve(pg(wakes(20, 150))));
		expect(screen.queryByText('proc-150')).toBeNull();
		expect(screen.getByText('100+ events')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
	});

	test('a full page without a cursor offers no Load more and no "+"', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg(wakes(PAGE, 250), null));
		show();

		await screen.findByText('proc-250');
		expect(screen.getByText('100 events')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
	});

	test('the last page is the one the server sends no cursor with', async () => {
		const get = vi
			.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg(wakes(PAGE, 250), '1770000151:151'))
			.mockResolvedValueOnce(pg(wakes(PAGE, 150), null));
		show();

		await screen.findByText('proc-250');
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		await screen.findByText('proc-51');
		expect(get).toHaveBeenLastCalledWith({ limit: PAGE, before: '1770000151:151' });
		expect(screen.getByText('200 events')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
	});

	test('a short first page offers no Load more', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg(wakes(3, 10)));
		show();
		await screen.findByText('proc-10');
		expect(screen.queryByRole('button', { name: 'Load more' })).toBeNull();
	});

	test('a failed Load more says so and keeps the rows and the button', async () => {
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg(wakes(PAGE, 250)))
			.mockRejectedValueOnce(new Error('GET /api/events: 502'));
		show();

		await screen.findByText('proc-250');
		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		expect(await screen.findByRole('alert')).toHaveTextContent('GET /api/events: 502');
		expect(screen.getByText('proc-250')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Load more' })).toBeEnabled();
	});

	test('the pool filter refetches from the server and pages within it', async () => {
		const get = vi
			.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(
				pg([
					event({ id: 3, pool: 'tank', waker_process: 'in-tank' }),
					event({ id: 2, pool: 'pool2', waker_process: 'in-pool2' }),
				]),
			)
			.mockResolvedValueOnce(pg(wakes(PAGE, 500, { pool: 'pool2' })))
			.mockResolvedValueOnce(pg(wakes(5, 300, { pool: 'pool2' })));
		show();

		await screen.findByText('in-tank');
		const group = screen.getByRole('radiogroup', { name: 'Filter by pool' });
		expect(group).toBeInTheDocument();
		await userEvent.click(screen.getByRole('radio', { name: 'pool2' }));

		await screen.findByText('proc-500');
		expect(get).toHaveBeenLastCalledWith({ limit: PAGE, pool: 'pool2' });
		expect(screen.queryByText('in-tank')).toBeNull();
		expect(screen.getByRole('radio', { name: 'pool2' })).toHaveAttribute('aria-checked', 'true');
		// The other pool stays a choice while one is filtered.
		expect(screen.getByRole('radio', { name: 'tank' })).toBeInTheDocument();

		await userEvent.click(screen.getByRole('button', { name: 'Load more' }));
		await screen.findByText('proc-300');
		expect(get).toHaveBeenLastCalledWith({ limit: PAGE, before: '1770000401:401', pool: 'pool2' });

		get.mockResolvedValueOnce(pg([]));
		await userEvent.click(screen.getByRole('radio', { name: 'All' }));
		await waitFor(() => expect(get).toHaveBeenLastCalledWith({ limit: PAGE }));
	});

	test('an empty filtered pool keeps the filter and names the pool', async () => {
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg([event({ id: 3, pool: 'tank' }), event({ id: 2, pool: 'pool2', waker_process: 'x' })]))
			.mockResolvedValueOnce(pg([]));
		show();

		await screen.findByText('x');
		await userEvent.click(screen.getByRole('radio', { name: 'pool2' }));
		expect(await screen.findByText('No wake events recorded for pool2.')).toBeInTheDocument();
		expect(screen.getByRole('radiogroup', { name: 'Filter by pool' })).toBeInTheDocument();
	});

	test('a live wake from another pool is not added to a filtered list', async () => {
		vi.spyOn(api, 'getEventsPage')
			.mockResolvedValueOnce(pg([event({ id: 3, pool: 'tank' }), event({ id: 2, pool: 'pool2', waker_process: 'x' })]))
			.mockResolvedValueOnce(pg([event({ id: 2, pool: 'pool2', waker_process: 'x' })]));
		show();

		await screen.findByText('x');
		await userEvent.click(screen.getByRole('radio', { name: 'pool2' }));
		await waitFor(() => expect(screen.getByText('1 events')).toBeInTheDocument());
		act(() => useStore.getState().setLatestWakeEvent(event({ id: 9, pool: 'tank', waker_process: 'elsewhere' })));
		expect(screen.queryByText('elsewhere')).toBeNull();
	});

	test('a single pool shows no filter', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event()]));
		show();
		await screen.findByText('middlewared');
		expect(screen.queryByRole('radiogroup', { name: 'Filter by pool' })).toBeNull();
	});
});

describe('Events time range', () => {
	const at = (path: string) =>
		render(
			<MemoryRouter initialEntries={[path]}>
				<Events />
			</MemoryRouter>,
		);
	const now = () => Math.floor(Date.now() / 1000);
	const arrives = (e: WakeEvent) => act(() => useStore.setState({ latestWakeEvent: e }));

	test('a preset replaces the list, keeps the pool, and pages within the same window', async () => {
		const full = Array.from({ length: 100 }, (_, i) => event({ id: 500 - i, woken_at: now() - i, pool: 'pool2' }));
		const get = vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([event(), event({ id: 2, pool: 'pool2' })]));
		at('/events');
		await userEvent.click(await screen.findByRole('radio', { name: 'pool2' }));
		get.mockResolvedValue(pg(full));
		await userEvent.click(screen.getByRole('radio', { name: 'Last 24 h' }));
		await userEvent.click(await screen.findByRole('button', { name: 'Load more' }));

		const [first, more] = get.mock.calls.slice(-2).map(c => c[0]!);
		for (const asked of [first!, more!]) {
			expect(asked.pool).toBe('pool2');
			expect(Math.abs(now() - 86_400 - asked.from!)).toBeLessThan(5);
			expect(asked).not.toHaveProperty('to');
		}
		expect(more!.before).toBe(`${full[99]!.woken_at}:${full[99]!.id}`);
	});

	test('a past range ends before its last day does and ignores wakes arriving now', async () => {
		const get = vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([]));
		at('/events?from=2025-06-04&to=2025-06-05');
		expect(await screen.findByText('No wake events in this range.')).toBeInTheDocument();
		expect(get).toHaveBeenCalledWith(
			expect.objectContaining({ from: +new Date(2025, 5, 4) / 1000, to: +new Date(2025, 5, 5) / 1000 - 1 }),
		);
		arrives(event({ id: 900, woken_at: now() }));
		expect(get).toHaveBeenCalledTimes(1);
		expect(screen.getByText('No wake events in this range.')).toBeInTheDocument();
	});

	test('a pool only older wakes name stays in the filter when the range drops them', async () => {
		const get = vi
			.spyOn(api, 'getEventsPage')
			.mockResolvedValue(pg([event({ pool: 'tank' }), event({ id: 2, pool: 'exported' })]));
		at('/events');
		await screen.findByRole('radio', { name: 'exported' });
		get.mockResolvedValue(pg([]));
		await userEvent.click(screen.getByRole('radio', { name: 'Last 24 h' }));
		await screen.findByText('No wake events in this range.');
		expect(screen.getByRole('radio', { name: 'exported' })).toBeInTheDocument();
	});

	test('a rolling range still takes new wakes', async () => {
		vi.spyOn(api, 'getEventsPage').mockResolvedValue(pg([]));
		at('/events?range=24h');
		await screen.findByText('No wake events in this range.');
		arrives(event({ id: 901, woken_at: now(), waker_process: 'restic' }));
		expect(await screen.findByText('restic')).toBeInTheDocument();
	});
});
