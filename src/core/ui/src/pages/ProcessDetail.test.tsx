import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Routes, Route } from 'react-router';
import ProcessDetail, { ProcessGroupDetail } from './ProcessDetail';
import { api } from '../api';
import type {
	CauseDetail,
	DatasetAttachment,
	Identity,
	IdentityDetail,
	IdentityEvent,
	ProcessGroupDetail as GroupDetail,
	ProcessGroupMember,
} from '../api';

function identity(p: Partial<Identity> = {}): Identity {
	return {
		id: 1,
		identity_hash: 'abc',
		raw_process: 'asyncio_loop',
		process: 'middlewared',
		command_line: '/usr/bin/python3 /usr/local/bin/middlewared',
		parent_process: 'init',
		container_id: '',
		container_name: '',
		container_image: '',
		compose_project: '',
		compose_service: '',
		cgroup_path: '/system.slice/middlewared.service',
		runtime: '',
		user_id: 0,
		sample_path: '/mnt/tank/apps',
		known_cause: 'truenas-middlewared',
		kb_fingerprint: 'fp1',
		first_seen: 1_770_000_000,
		last_seen: 1_770_003_600,
		...p,
	};
}

function detail(p: Partial<IdentityDetail> = {}): IdentityDetail {
	return {
		identity: identity(),
		program: {
			id: 'truenas-middlewared',
			label: 'TrueNAS middleware',
			category: 'poller',
			expected: true,
			advice: 'Polls dataset statistics on a timer. This is normal.',
			docs_url: null,
			sources: [],
		},
		stale_cause: null,
		audit: [],
		activity: {
			sessions: 12,
			wakes: 3,
			reads: 100,
			writes: 4,
			pools: ['tank'],
			firstActivityAt: 1_770_000_000,
			lastActivityAt: 1_770_003_600,
		},
		...p,
	};
}

function event(p: Partial<IdentityEvent> = {}): IdentityEvent {
	return {
		id: 5,
		pool: 'tank',
		dataset: 'tank/apps',
		startedAt: 1_770_000_000,
		endedAt: 1_770_000_600,
		activeSeconds: 240,
		readCount: 18,
		writeCount: 2,
		wokeDisk: false,
		identityId: 1,
		...p,
	};
}

function cause(p: Partial<CauseDetail> = {}): CauseDetail {
	return {
		source: 'zfs',
		name: 'ZFS scrub',
		kind: 'maintenance',
		operation: 'scrub',
		activity: {
			events: 4,
			wakes: 2,
			pools: ['tank'],
			firstActivityAt: 1_770_000_000,
			lastActivityAt: 1_770_003_600,
		},
		events: [
			{
				id: 1,
				pool: 'tank',
				startedAt: 1_770_000_000,
				endedAt: 1_770_003_600,
				wokeDisk: true,
				confidence: null,
				detail: null,
			},
		],
		...p,
	};
}

function show(path = '/processes/1') {
	render(
		<MemoryRouter initialEntries={[path]}>
			<Routes>
				<Route path="/processes/:id" element={<ProcessDetail />} />
				<Route path="/processes/name/:name" element={<ProcessGroupDetail />} />
			</Routes>
		</MemoryRouter>,
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(api, 'getIdentityEvents').mockResolvedValue([]);
});

describe('ProcessDetail', () => {
	test('leads with the process and its lifetime totals', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		expect(screen.getByText('across all retained history')).toBeInTheDocument();
		expect(screen.getByText('12')).toBeInTheDocument();
		expect(screen.getByText('events')).toBeInTheDocument();
	});

	test('renders the raw facts, including the full command line', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();

		await waitFor(() => expect(screen.getByText('/usr/bin/python3 /usr/local/bin/middlewared')).toBeInTheDocument());
		expect(screen.getByText('/mnt/tank/apps')).toBeInTheDocument();
		expect(screen.getByText('init')).toBeInTheDocument();
	});

	test('an unrecognised process still renders its facts', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(
			detail({
				identity: identity({ known_cause: null, process: 'mystery', raw_process: 'mystery' }),
				program: null,
			}),
		);
		show();

		await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
		expect(screen.getByText('/usr/bin/python3 /usr/local/bin/middlewared')).toBeInTheDocument();
	});

	test('shows the launching unit, with the full cgroup path on hover (#176)', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();

		const unit = await screen.findByText('middlewared.service');
		expect(unit).toHaveAttribute('title', '/system.slice/middlewared.service');
	});

	test('a kernel thread in the root cgroup shows no unit', async () => {
		// The root cgroup is the absence of a unit, not the name of one.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(
			detail({ identity: identity({ process: 'nfsd', raw_process: 'nfsd', cgroup_path: '/' }), program: null }),
		);
		show();

		await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
		expect(screen.queryByTitle('/')).not.toBeInTheDocument();
	});

	test('a cause the registry no longer defines says so', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ program: null, stale_cause: 'removed-program' }));
		show();

		await waitFor(() => expect(screen.getByText(/no longer defines/)).toBeInTheDocument());
		expect(screen.getByText('removed-program')).toBeInTheDocument();
	});

	test('an empty audit trail reads as "never changed", not as missing data', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ audit: [] }));
		show();

		await waitFor(() => expect(screen.getByText(/same verdict since it was first seen/)).toBeInTheDocument());
	});

	test('renders the re-attribution trail with its runner-up candidates', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(
			detail({
				audit: [
					{
						at: 1_770_000_500,
						kb_fingerprint: 'fp2',
						old_cause: null,
						new_cause: 'truenas-middlewared',
						matched_signature: 'cgroup-anchor',
						candidates: [
							{ id: 'truenas-middlewared', specificity: 3 },
							{ id: 'generic-python', specificity: 1 },
						],
						rows_affected: 412,
						trigger: 'boot',
					},
				],
			}),
		);
		show();

		await waitFor(() => expect(screen.getByText('unrecognised')).toBeInTheDocument());
		expect(screen.getByText(/signature cgroup-anchor/)).toBeInTheDocument();
		expect(screen.getByText(/412 rows/)).toBeInTheDocument();
		expect(screen.getByText(/generic-python \(1\)/)).toBeInTheDocument();
	});

	test('lists the events behind the totals, newest first, marking the wakes', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		vi.spyOn(api, 'getIdentityEvents').mockResolvedValue([
			event({ id: 6, startedAt: 1_770_003_000, endedAt: 1_770_003_600, wokeDisk: true }),
			event({ id: 5 }),
		]);
		show();

		await waitFor(() => expect(screen.getByTestId('event-strip')).toBeInTheDocument());
		expect(screen.getAllByRole('row')).toHaveLength(3); // header + two events
		expect(screen.getByText('WOKE')).toBeInTheDocument();
	});

	test('an event still running is not given an end it does not have', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		vi.spyOn(api, 'getIdentityEvents').mockResolvedValue([event({ endedAt: null })]);
		show();

		await waitFor(() => expect(screen.getByText('running')).toBeInTheDocument());
	});

	test('no events is a stated absence, not an empty table', async () => {
		// Continuous attribution can be switched off, so this is a real state.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();

		await waitFor(() => expect(screen.getByText(/No events recorded/)).toBeInTheDocument());
		expect(screen.queryByTestId('event-strip')).not.toBeInTheDocument();
	});

	test('links to the other processes sharing its name (#573)', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ group_size: 4 }));
		show();

		await waitFor(() => expect(screen.getByTestId('identity-sibling-note')).toBeInTheDocument());
		expect(screen.getByTestId('identity-sibling-note')).toHaveTextContent('One of 4 processes named middlewared');
		expect(screen.getByRole('link', { name: 'See them together' })).toHaveAttribute(
			'href',
			'/processes/name/middlewared',
		);
	});

	test('says nothing about siblings when it is the only one', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ group_size: 1 }));
		show();

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		expect(screen.queryByTestId('identity-sibling-note')).not.toBeInTheDocument();
	});

	test('a failed load says so rather than spinning forever', async () => {
		vi.spyOn(api, 'getIdentity').mockRejectedValue(new Error('offline'));
		show();

		await waitFor(() => expect(screen.getByText(/Could not load this process/)).toBeInTheDocument());
	});

	test('carries what this machine has configured against the dataset (#235)', async () => {
		const attachment: DatasetAttachment = {
			dataset: 'tank/shared',
			path: '/mnt/tank/shared',
			type: 'SMB Share',
			service: 'cifs',
			names: ['Shared'],
			first_seen_at: 1_770_000_000,
			last_seen_at: 1_770_003_600,
			retired_at: null,
		};
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [attachment] }));
		show();

		await waitFor(() => expect(screen.getByText('Shared')).toBeInTheDocument());
		expect(screen.getByText('SMB Share')).toBeInTheDocument();
	});

	test('says nothing where nothing is configured, rather than an empty card', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [] }));
		show();

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		expect(screen.queryByText(/CONFIGURED ON THIS SYSTEM/i)).not.toBeInTheDocument();
	});

	test('a maintenance cause renders the other template, explained rather than described', async () => {
		const spy = vi.spyOn(api, 'getCause').mockResolvedValue(cause());
		show('/processes/zfs:ZFS%20scrub');

		await waitFor(() => expect(screen.getByTestId('cause-stats')).toBeInTheDocument());
		expect(spy).toHaveBeenCalledWith('zfs', 'ZFS scrub');
		expect(screen.getByText(/runs inside the kernel/)).toBeInTheDocument();
		expect(screen.getByText('events recorded')).toBeInTheDocument();
		expect(screen.getByText('WOKE')).toBeInTheDocument();
		expect(screen.queryByText('COMMAND LINE')).not.toBeInTheDocument();
		expect(screen.queryByText(/same verdict since it was first seen/)).not.toBeInTheDocument();
	});

	test('a cause carrying guidance renders it the way a recognised process does (#182)', async () => {
		vi.spyOn(api, 'getCause').mockResolvedValue(
			cause({
				guidance: {
					id: 'zfs-scrub',
					label: 'ZFS scrub',
					category: 'system',
					expected: true,
					advice: 'A scrub reads every allocated block.',
					docs_url: null,
					sources: ['https://github.com/truenas/zfs/blob/TS-25.10.7/man/man8/zpool-scrub.8#L44'],
				},
			}),
		);
		show('/processes/zfs:ZFS%20scrub');

		await waitFor(() => expect(screen.getByText('GUIDANCE')).toBeInTheDocument());
		expect(screen.getByText('A scrub reads every allocated block.')).toBeInTheDocument();
		expect(screen.getByText('EXPECTED')).toBeInTheDocument();
		expect(screen.getByText(/source/)).toHaveAttribute('href', expect.stringContaining('TS-25.10.7'));
	});

	test('a cause without guidance has no guidance card', async () => {
		vi.spyOn(api, 'getCause').mockResolvedValue(cause({ guidance: null }));
		show('/processes/zfs:ZFS%20scrub');

		await waitFor(() => expect(screen.getByTestId('cause-stats')).toBeInTheDocument());
		expect(screen.queryByText('GUIDANCE')).not.toBeInTheDocument();
	});

	test('an attribution-backed cause says its events are wake windows, not runs', async () => {
		// Nothing watches it between wakes, so "runs" would overstate this.
		vi.spyOn(api, 'getCause').mockResolvedValue(
			cause({
				source: 'journal',
				name: 'zed',
				kind: 'attribution',
				operation: null,
				events: [
					{
						id: 3,
						pool: 'tank',
						startedAt: 1_770_000_000,
						endedAt: 1_770_000_030,
						wokeDisk: true,
						confidence: 'medium',
						detail: 'zed.service · scrub_start',
					},
				],
			}),
		);
		show('/processes/journal:zed');

		await waitFor(() => expect(screen.getByText(/^4 events/)).toBeInTheDocument());
		expect(screen.getByText(/window of a wake this was blamed for/)).toBeInTheDocument();
		expect(screen.getByText('zed.service · scrub_start')).toBeInTheDocument();
		expect(screen.getByText('medium')).toBeInTheDocument();
	});

	test('a cause the install has never seen says so rather than showing zeroes', async () => {
		vi.spyOn(api, 'getCause').mockRejectedValue(new Error('404'));
		show('/processes/txg:ZFS%20txg%20sync');

		await waitFor(() => expect(screen.getByText(/Could not load this cause/)).toBeInTheDocument());
	});

	test('an id that names neither a process nor a cause is refused', async () => {
		show('/processes/nonsense');
		await waitFor(() => expect(screen.getByText(/Could not load this detail/)).toBeInTheDocument());
	});
});

function member(p: Partial<ProcessGroupMember>): ProcessGroupMember {
	return {
		id: 1,
		process: 'smbd',
		raw_process: 'smbd[192.0.2.1]',
		command_line: 'client [192.0.2.1]',
		user_id: 1000,
		cgroup_path: '',
		container_name: '',
		compose_project: '',
		compose_service: '',
		first_seen: 1_770_000_000,
		last_seen: 1_770_000_000,
		wakes: 1,
		sessions: 2,
		reads: 3,
		writes: 4,
		pools: ['tank'],
		program: null,
		...p,
	};
}

function group(p: Partial<GroupDetail> = {}): GroupDetail {
	return {
		name: 'smbd',
		activity: detail().activity,
		attachments: [],
		programs: [],
		stale_causes: [],
		members: [member({ id: 1 }), member({ id: 2, raw_process: 'smbd[192.0.2.2]', command_line: 'client [192.0.2.2]' })],
		...p,
	};
}

describe('ProcessGroupDetail (#573)', () => {
	test('aggregates the name and lists each process, linking to its own page', async () => {
		vi.spyOn(api, 'getProcessGroup').mockResolvedValue(group());
		vi.spyOn(api, 'getProcessGroupEvents').mockResolvedValue([]);
		show('/processes/name/smbd');

		await waitFor(() => expect(screen.getByText('client [192.0.2.2]')).toBeInTheDocument());
		expect(screen.getByRole('link', { name: 'smbd[192.0.2.1]' })).toHaveAttribute('href', '/processes/1');
		expect(screen.getByRole('link', { name: 'smbd[192.0.2.2]' })).toHaveAttribute('href', '/processes/2');
		expect(screen.getByText('2 under this name')).toBeInTheDocument();
	});

	test('a name with one process is that process page', async () => {
		vi.spyOn(api, 'getProcessGroup').mockResolvedValue(group({ members: [member({ id: 1 })] }));
		vi.spyOn(api, 'getProcessGroupEvents').mockResolvedValue([]);
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show('/processes/name/middlewared');

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
	});
});
