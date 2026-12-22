import { describe, test, expect, vi, beforeEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { IdentityPanel } from './IdentityPanel';
import { useStore } from '../store';
import { api } from '../api';
import type { IdentityDetail, Identity } from '../api';
import type { SessionSpan } from './timeline/lib/processSelection';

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

// The panel links to the process page, so it needs a router even in isolation.
function show() {
	render(
		<MemoryRouter>
			<IdentityPanel />
		</MemoryRouter>,
	);
}

function open(id = 1) {
	useStore.getState().openIdentity(id);
}

function span(p: Partial<SessionSpan> = {}): SessionSpan {
	return {
		count: 1,
		startedAt: 1_770_000_000_000,
		endedAt: 1_770_000_600_000,
		open: false,
		activeSeconds: 240,
		countUnit: 'calls',
		readsCounted: true,
		readCount: 18,
		writeCount: 2,
		commitCount: 0,
		missCount: 0,
		wokeDisk: false,
		pool: 'tank',
		dataset: 'tank/apps',
		...p,
	};
}

function openBar(session = span(), id = 1) {
	useStore.getState().openIdentity(id, { session });
}

beforeEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({ guidance: null });
	useStore.getState().closeIdentity();
});

describe('IdentityPanel', () => {
	test('is closed until an identity is selected', () => {
		show();
		expect(screen.getByTestId('identity-panel')).not.toHaveClass('is-open');
		expect(screen.getByTestId('identity-panel')).toHaveAttribute('aria-hidden', 'true');
	});

	test('is a non-modal dialog — the page beside it stays live', () => {
		// On a desktop this is a side sheet with no scrim and an interactive page
		// next to it, so claiming aria-modal would misdescribe it to a screen
		// reader. That is also why there is no focus trap.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		open();
		expect(screen.getByTestId('identity-panel')).not.toHaveAttribute('aria-modal');
	});

	test('takes focus on open and hands it back on close', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(
			<MemoryRouter>
				<button type="button" data-testid="opener">
					open
				</button>
				<IdentityPanel />
			</MemoryRouter>,
		);
		const opener = screen.getByTestId('opener');
		opener.focus();

		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveFocus());

		await userEvent.keyboard('{Escape}');
		await waitFor(() => expect(opener).toHaveFocus());
	});

	test('leads with the event that was clicked', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ readCount: 18, writeCount: 2 }));

		await waitFor(() => expect(screen.getByTestId('event-stats')).toBeInTheDocument());
		expect(screen.getByText('18')).toBeInTheDocument();
		expect(screen.getByTestId('detail-scope')).toHaveTextContent('EVENT');
	});

	test('labels a cluster’s activity as cumulative rather than elapsed active time', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ count: 2, dataset: null, activeSeconds: 18 }));

		await waitFor(() => expect(screen.getByText('cumulative active')).toBeInTheDocument());
		expect(screen.getByTestId('event-stats')).toHaveTextContent('18s');
		expect(screen.getByText(/simultaneous activity on different datasets counts once per dataset/)).toBeInTheDocument();
	});

	test("carries none of the cumulative history — that is the page's job", async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar();

		await waitFor(() => expect(screen.getByTestId('event-stats')).toBeInTheDocument());
		expect(screen.queryByText('across all retained history')).not.toBeInTheDocument();
		expect(screen.queryByText(/same verdict since it was first seen/)).not.toBeInTheDocument();
		expect(screen.queryByText('/mnt/tank/apps')).not.toBeInTheDocument();
	});

	test('the name is the link to the full history', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar();

		await waitFor(() => expect(screen.getByTestId('detail-name-link')).toHaveTextContent('middlewared'));
		expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/1');
	});

	test('the name is inert until the identity it would link to has loaded', async () => {
		// The page is keyed on the identity, so a link offered before the fetch
		// lands would point nowhere.
		vi.spyOn(api, 'getIdentity').mockRejectedValue(new Error('offline'));
		show();
		openBar();

		await waitFor(() => expect(screen.getByText(/Could not load this process/)).toBeInTheDocument());
		expect(screen.queryByTestId('detail-name-link')).not.toBeInTheDocument();
	});

	test('links to the process page for everything else', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar();

		await waitFor(() => expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/1'));
		expect(screen.queryByTestId('open-process-page')).not.toBeInTheDocument();
	});

	test('renders the recognition verdict and the command line', async () => {
		// What the panel keeps of the process itself: what we think it is, and the
		// one field that proves why it is called that.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar();

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		expect(screen.getByText('Polling daemon')).toBeInTheDocument();
		expect(screen.getByText('EXPECTED')).toBeInTheDocument();
		expect(screen.getByText(/Polls dataset statistics/)).toBeInTheDocument();
		expect(screen.getByText('/usr/bin/python3 /usr/local/bin/middlewared')).toBeInTheDocument();
	});

	test('shows the captured comm as a subtitle only when the KB renamed the identity', async () => {
		// The page always carries the comm; the header subtitle is the glance, so
		// it appears only when the name the user sees is not the captured one.
		const spy = vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		open();
		await waitFor(() => expect(screen.getByTestId('identity-comm')).toHaveTextContent('asyncio_loop'));

		// Same name on both sides — "smbd (smbd)" helps nobody.
		spy.mockResolvedValue(detail({ identity: identity({ id: 2, raw_process: 'smbd', process: 'smbd' }) }));
		open(2);
		await waitFor(() => expect(screen.queryByTestId('identity-comm')).not.toBeInTheDocument());
	});

	test('the selected reader keeps the recorded replication run', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				wokeDisk: true,
				scheduled: {
					kind: 'replication',
					taskId: 1,
					name: 'Nightly copy',
					schedule: 'Daily 05:00',
					firedAt: 0,
					running: true,
				},
			}),
		);
		expect(await screen.findByTestId('cause-scheduled')).toHaveTextContent('During TrueNAS Replication · Nightly copy');
	});

	test('an open event shows its last activity, not an end or a running clock', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ open: true, wokeDisk: true }));

		expect(await screen.findByText('last activity')).toBeInTheDocument();
		expect(screen.getByTestId('event-stats')).toHaveTextContent('10mduration');
		expect(screen.queryByText(/still running|ended|elapsed/)).toBeNull();
		expect(screen.getByTestId('event-woke')).toBeInTheDocument();
	});

	test('explains two different runs of one identity using their own power observations', async () => {
		const get = vi
			.spyOn(api, 'getIdentity')
			.mockResolvedValueOnce(detail({ session_power: { id: 10, state: 'already_awake' } }))
			.mockResolvedValueOnce(detail({ session_power: { id: 11, state: 'no_disk_reads' } }))
			.mockResolvedValueOnce(detail());
		show();
		openBar(span({ sessionId: 10 }));
		expect(await screen.findByTestId('event-woke')).toHaveTextContent(/^No$/);
		expect(screen.getByTestId('event-reason')).toHaveTextContent('The drives were already awake.');
		expect(get).toHaveBeenCalledWith(1, 10);
		openBar(span({ sessionId: 11, writeCount: 0 }));
		expect(await screen.findByText(/The drives stayed asleep/)).toBeVisible();
		expect(screen.getByTestId('event-woke')).toHaveTextContent(/^No$/);
		expect(screen.getByText(/No disk reads or ZFS cache/)).toBeVisible();
		expect(get).toHaveBeenCalledWith(1, 11);
		openBar(span({ sessionId: 12 }));
		await waitFor(() => expect(get).toHaveBeenCalledWith(1, 12));
		expect(await screen.findByText('No wake attributed to this activity.')).toBeVisible();
		expect(screen.queryByText(/No disk reads or ZFS cache/)).toBeNull();
	});

	test.each([{ count: 2 }, { open: true }])(
		'never explains a whole cluster or an open run from one session %o',
		async over => {
			const get = vi
				.spyOn(api, 'getIdentity')
				.mockResolvedValue(detail({ session_power: { id: 10, state: 'no_disk_reads' } }));
			show();
			openBar(span({ sessionId: 10, ...over }));
			expect(await screen.findByTestId('event-woke')).toHaveTextContent('open' in over ? 'Resolving…' : 'No');
			await waitFor(() => expect(get).toHaveBeenCalledWith(1));
			expect(screen.queryByText(/No disk reads or ZFS cache/)).toBeNull();
		},
	);

	test('several processes under one name show the bar’s figures, what they are, and a link to them all', async () => {
		const get = vi.spyOn(api, 'getIdentity');
		const { program, activity } = detail();
		const group = vi
			.spyOn(api, 'getProcessGroup')
			.mockResolvedValue({ name: 'smbd', activity, programs: [program!], stale_causes: [], members: [] });
		show();
		act(() => useStore.getState().openGroup({ name: 'smbd', session: span({ count: 14 }) }));
		expect(screen.getByText('14 EVENTS')).toBeVisible();
		expect(await screen.findByTestId('guidance')).toHaveTextContent('Polls dataset statistics on a timer.');
		expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/name/smbd');
		expect(group).toHaveBeenCalledWith('smbd');
		expect(get).not.toHaveBeenCalled();
	});

	test('several processes under one name still show their figures, unlinked, when the name cannot be read', async () => {
		vi.spyOn(api, 'getProcessGroup').mockRejectedValue(new Error('offline'));
		show();
		await act(async () => useStore.getState().openGroup({ name: 'smbd', session: span({ count: 14 }) }));
		expect(screen.getByText('14 EVENTS')).toBeVisible();
		expect(screen.queryByText('RECOGNITION')).toBeNull();
		expect(screen.queryByTestId('detail-name-link')).toBeNull();
	});

	test('a merged bar gives the reason without a line per wake', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		const wakeEvidence = [41, 42].map(txg => ({
			via: 'write',
			detail: `Verified writer in TXG ${txg}`,
			confidence: 'high',
			likely: false,
		}));
		openBar(span({ count: 2, wokeDisk: true, wakeEvidence }));
		expect(await screen.findByTestId('event-reason')).toHaveTextContent('ZFS flushed this process’s writes.');
		expect(screen.queryByText(/Verified writer/)).toBeNull();
	});

	test('a verified writer bar names the flush that carried its write to the disk', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				wokeDisk: true,
				wakeEvidence: [{ via: 'write', detail: 'Verified writer in TXG 41', confidence: 'high', likely: false }],
			}),
		);

		await waitFor(() =>
			expect(screen.getByTestId('event-reason')).toHaveTextContent('ZFS flushed this process’s writes.'),
		);
		expect(screen.getByText(/Verified writer in TXG 41/)).toBeVisible();
	});

	test('a writer identified by timing shows the wake and when the write happened', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				wokeDisk: true,
				wakeEvidence: [
					{
						via: 'write',
						detail: 'Wrote to tank/share before TXG 41 flushed',
						confidence: 'medium',
						likely: true,
					},
				],
			}),
		);

		await waitFor(() =>
			expect(screen.getByTestId('event-reason')).toHaveTextContent('The write matched the timing of a ZFS flush.'),
		);
		expect(screen.getByText(/Wrote to tank\/share before TXG 41 flushed/)).toBeVisible();
	});

	test('a mixed bar keeps both write observations', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				wokeDisk: true,
				wakeEvidence: [
					{ via: 'write', detail: 'Verified writer in TXG 41', confidence: 'high', likely: false },
					{ via: 'write', detail: 'Wrote before TXG 42', confidence: 'low', likely: true },
				],
			}),
		);
		expect(await screen.findByTestId('event-woke')).toHaveTextContent(/^Yes$/);
		expect(screen.getByTestId('event-reason')).toHaveTextContent('ZFS flushed this process’s writes.');
		expect(screen.getByText(/Verified writer in TXG 41/)).toBeVisible();
		expect(screen.getByText(/Wrote before TXG 42/)).toBeVisible();
	});

	test('TXG commits are shown apart from write calls, and only when there are some', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ writeCount: 10, commitCount: 2 }));

		await waitFor(() => expect(screen.getByTestId('event-stats')).toHaveTextContent('10write calls'));
		expect(screen.getByTestId('event-stats')).toHaveTextContent('2TXG commits');
	});

	test('one read wake shows both call counts alongside the physical miss', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				countUnit: 'calls',
				readCount: 7,
				writeCount: 3,
				missCount: 1,
				wokeDisk: true,
				wakeEvidence: [{ via: 'read', confidence: 'high', detail: null, likely: false }],
			}),
		);

		const stats = () => screen.getByTestId('event-stats');
		await waitFor(() => expect(stats()).toHaveTextContent('7read calls'));
		expect(stats()).toHaveTextContent('3write calls');
		expect(stats()).not.toHaveTextContent('read miss');
		expect(screen.getByTestId('event-woke')).toHaveTextContent(/^Yes$/);
		expect(screen.getByTestId('event-reason')).toHaveTextContent('A read missed the ZFS cache (ARC).');
		expect(screen.getByText('woke disk').parentElement?.nextElementSibling).toBe(
			screen.getByText('reason').parentElement,
		);
		expect(screen.getByText('THIS EVENT')).toBeVisible();
		expect(stats()).not.toHaveTextContent('events');
	});

	test('a likely writer shows its write calls and no read count, since it never counted reads', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ countUnit: 'calls', readsCounted: false, readCount: 0, writeCount: 4 }));

		const stats = () => screen.getByTestId('event-stats');
		await waitFor(() => expect(stats()).toHaveTextContent('4write calls'));
		expect(stats()).not.toHaveTextContent('read calls');
	});

	test('a read-miss wake shows its misses and no logical reads or writes', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(
			span({
				countUnit: null,
				readsCounted: false,
				readCount: 0,
				writeCount: 0,
				missCount: 4,
				wokeDisk: true,
				wakeEvidence: [{ via: 'read', detail: null, confidence: 'high', likely: false }],
			}),
		);

		const stats = () => screen.getByTestId('event-stats');
		expect(await screen.findByText('ARC misses')).toBeVisible();
		expect(screen.getByText('4')).toBeVisible();
		expect(stats()).not.toHaveTextContent('misses');
		expect(stats()).not.toHaveTextContent(/read calls|write/);
	});

	test('a container known only by id shows the id, the one fact that names it', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(
			detail({ identity: identity({ container_id: 'fictional0samba1234' }) }),
		);
		show();
		open();

		await waitFor(() => expect(screen.getByText('fictional0sa')).toBeInTheDocument());
	});

	test('a clustered bar says how many events it covers', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ count: 3 }));

		await waitFor(() => expect(screen.getByText(/^3 EVENTS/)).toBeInTheDocument());
		expect(screen.getByText(/these figures cover all 3/)).toBeInTheDocument();
	});

	test('a maintenance run is labelled an event too — it has a page behind it', async () => {
		show();
		useStore.getState().openMaintenance({
			pool: 'tank',
			operation: 'scrub',
			startedAt: 1_770_000_000_000,
			endedAt: 1_770_003_600_000,
			wokeDisk: false,
		});
		await waitFor(() => expect(screen.getByTestId('maintenance-note')).toBeInTheDocument());
		expect(screen.getByTestId('detail-scope')).toHaveTextContent('EVENT');
		expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
	});

	test('a txg flush opens with what the bar knows and links to its cause page', async () => {
		const getIdentity = vi.spyOn(api, 'getIdentity');
		show();
		useStore.getState().openCause({
			source: 'txg',
			name: 'ZFS txg sync',
			pool: 'tank',
			count: 1,
			startedAt: 1_770_000_000_000,
			endedAt: 1_770_000_000_000,
			detail: 'txg 9 · 4 KiB flushed',
			confidence: 'high',
		});
		await waitFor(() => expect(screen.getByTestId('cause-note')).toBeInTheDocument());
		expect(screen.getByTestId('identity-panel')).toHaveTextContent('txg 9 · 4 KiB flushed');
		expect(screen.getByTestId('cause-woke')).toBeInTheDocument();
		expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/txg:ZFS%20txg%20sync');
		expect(screen.getByTestId('detail-name-link')).toHaveTextContent('ZFS txg sync');
		expect(getIdentity).not.toHaveBeenCalled();
	});

	test('a possible cause is identified as possible and uses its cause guidance', async () => {
		const guidance = {
			id: 'smart-test',
			label: 'SMART test',
			category: 'system',
			expected: true,
			advice: 'Review the scheduled SMART test.',
			docs_url: null,
			sources: [],
		};
		const getGuidance = vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({ guidance });
		show();
		useStore.getState().openCause({
			source: 'journal',
			name: 'SMART test',
			pool: 'tank',
			count: 1,
			startedAt: 1_770_000_000_000,
			endedAt: 1_770_000_000_000,
			detail: null,
			confidence: 'low',
			possibleCause: {
				source: 'journal',
				name: 'SMART test',
				detail: 'SMART long test · cron job',
				confidence: 'low',
			},
		});
		await waitFor(() => expect(screen.getByTestId('guidance')).toBeInTheDocument());
		expect(screen.getByTestId('detail-name-link')).toHaveAttribute('href', '/processes/journal:SMART%20test');
		expect(screen.getByTestId('identity-panel')).toHaveTextContent('activitySMART test');
		expect(screen.getByTestId('identity-panel')).toHaveTextContent('basisSMART long test · cron job');
		expect(screen.getByTestId('identity-panel')).not.toHaveTextContent(/confidence|strength|possible cause/i);
		expect(getGuidance).toHaveBeenCalledWith('journal', 'SMART test');
	});

	describe('guidance for a process-less cause (#182)', () => {
		const scrubGuidance = {
			id: 'zfs-scrub',
			label: 'ZFS scrub',
			category: 'system',
			expected: true,
			advice: 'A scrub reads every allocated block in the pool.',
			docs_url: null,
			sources: [],
		};
		const scheduled = {
			kind: 'scrub',
			taskId: 1,
			name: 'Scrub of tank',
			schedule: 'Sundays 00:00, threshold 35 days',
			firedAt: 1_770_000_000_000,
		};

		test('renders beneath the schedule match that names the run', async () => {
			const spy = vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({ guidance: scrubGuidance });
			show();
			useStore.getState().openMaintenance({
				pool: 'tank',
				operation: 'scrub',
				startedAt: 1_770_000_000_000,
				endedAt: 1_770_003_600_000,
				wokeDisk: true,
				scheduled,
			});
			await waitFor(() => expect(screen.getByTestId('guidance')).toBeInTheDocument());
			expect(spy).toHaveBeenCalledWith('zfs', 'ZFS scrub');
			const line = screen.getByTestId('cause-scheduled');
			expect(line).toHaveTextContent('Scrub of tank');
			expect(line).toHaveTextContent('Sundays 00:00, threshold 35 days');
			// Platform name first, generic meaning after.
			expect(line.compareDocumentPosition(screen.getByTestId('guidance'))).toBe(Node.DOCUMENT_POSITION_FOLLOWING);
			expect(screen.getByText(scrubGuidance.advice)).toBeInTheDocument();
		});

		test('an unscheduled txg flush gets guidance with no platform line', async () => {
			vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({
				guidance: { ...scrubGuidance, id: 'zfs-txg-sync', label: 'ZFS txg sync', advice: 'A flush.' },
			});
			show();
			useStore.getState().openCause({
				source: 'txg',
				name: 'ZFS txg sync',
				pool: 'tank',
				count: 1,
				startedAt: 1_770_000_000_000,
				endedAt: 1_770_000_000_000,
				detail: null,
				confidence: 'high',
			});
			await waitFor(() => expect(screen.getByText('A flush.')).toBeInTheDocument());
			expect(screen.queryByTestId('cause-scheduled')).not.toBeInTheDocument();
		});

		test('a cause with no guidance and no schedule renders no section', async () => {
			vi.spyOn(api, 'getCauseGuidance').mockResolvedValue({ guidance: null });
			show();
			useStore.getState().openCause({
				source: 'journal',
				name: 'zed',
				pool: 'tank',
				count: 1,
				startedAt: 1_770_000_000_000,
				endedAt: 1_770_000_000_000,
				detail: null,
				confidence: 'medium',
			});
			await waitFor(() => expect(screen.getByTestId('cause-note')).toBeInTheDocument());
			expect(screen.queryByText('GUIDANCE')).not.toBeInTheDocument();
		});
	});

	test('the close control dismisses it', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveClass('is-open'));

		await userEvent.click(screen.getByLabelText('Close'));
		expect(screen.getByTestId('identity-panel')).not.toHaveClass('is-open');
		expect(useStore.getState().selectedDetail).toBeNull();
	});

	test('Escape dismisses it', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveClass('is-open'));

		await userEvent.keyboard('{Escape}');
		await waitFor(() => expect(useStore.getState().selectedDetail).toBeNull());
	});

	test('a failed load says so rather than spinning forever', async () => {
		vi.spyOn(api, 'getIdentity').mockRejectedValue(new Error('offline'));
		show();
		open();

		await waitFor(() => expect(screen.getByText(/Could not load this process/)).toBeInTheDocument());
	});

	test('selecting a different identity refetches', async () => {
		const spy = vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		open(1);
		await waitFor(() => expect(spy).toHaveBeenCalledWith(1));

		spy.mockResolvedValue(detail({ identity: identity({ id: 2, process: 'smbd', raw_process: 'smbd' }) }));
		open(2);
		await waitFor(() => expect(spy).toHaveBeenCalledWith(2));
	});

	test('omits the recognition section when nothing is recognised', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ program: null }));
		show();
		open();

		await waitFor(() => expect(screen.getByText('FACTS')).toBeInTheDocument());
		expect(screen.queryByText('RECOGNITION')).toBeNull();
		expect(screen.queryByText(/Not recognised/)).toBeNull();
	});
});
