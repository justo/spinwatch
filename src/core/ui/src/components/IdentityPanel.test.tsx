import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import { IdentityPanel } from './IdentityPanel';
import { useStore } from '../store';
import { api } from '../api';
import { fmtDatetime } from '../hooks/useTimeFormat';
import type { DatasetAttachment, IdentityDetail, Identity } from '../api';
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
		activeSeconds: 240,
		readCount: 18,
		writeCount: 2,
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

	test('a still-running event says so instead of inventing an end', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ endedAt: null, wokeDisk: true }));

		await waitFor(() => expect(screen.getByText('still running')).toBeInTheDocument());
		expect(screen.getByTestId('event-woke')).toBeInTheDocument();
	});

	test('a clustered bar says how many events it covers', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		show();
		openBar(span({ count: 3 }));

		await waitFor(() => expect(screen.getByText(/THIS BAR · 3 EVENTS/)).toBeInTheDocument());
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

	// #235: what the KB cannot know — the shares and tasks this machine has
	// configured against the dataset the process touched.
	describe('dataset attachments', () => {
		const attachment = (p: Partial<DatasetAttachment> = {}): DatasetAttachment => ({
			dataset: 'tank/shared',
			path: '/mnt/tank/shared',
			type: 'SMB Share',
			service: 'cifs',
			names: ['Shared'],
			first_seen_at: 1_770_000_000,
			last_seen_at: 1_770_003_600,
			retired_at: null,
			...p,
		});

		test('names the configured thing, not just the program', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [attachment()] }));
			show();
			open();

			await waitFor(() => expect(screen.getByText('Shared')).toBeInTheDocument());
			expect(screen.getByText('SMB Share')).toBeInTheDocument();
			expect(screen.getByText('tank/shared')).toBeInTheDocument();
			expect(screen.getByText(/not inferred from activity/i)).toBeInTheDocument();
		});

		test('reads before the knowledge-base recognition', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [attachment()] }));
			show();
			open();

			await waitFor(() => expect(screen.getByText('Shared')).toBeInTheDocument());
			const order = screen.getByTestId('identity-panel').textContent ?? '';
			expect(order.indexOf('Shared')).toBeLessThan(order.indexOf('TrueNAS middleware'));
		});

		test('marks a retired attachment as history rather than current config', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({ attachments: [attachment({ names: ['Projects'] }), attachment({ retired_at: 1_770_003_600 })] }),
			);
			show();
			open();

			await waitFor(() => expect(screen.getByText('Projects')).toBeInTheDocument());
			expect(screen.getByText(/no longer configured/)).toBeInTheDocument();
		});

		// retired_at is when core gave up on it, which a mass retire stamps on every
		// row at once; last_seen_at is the answer to "last seen".
		test('the retired label dates the last sweep that saw it, not the retirement', async () => {
			const lastSeen = 1_770_003_600;
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({ attachments: [attachment({ last_seen_at: lastSeen, retired_at: lastSeen + 86_400 })] }),
			);
			show();
			open();

			const label = await screen.findByText(/no longer configured/);
			expect(label.textContent).toContain(fmtDatetime(lastSeen, true));
		});

		// The ordinary case, so an empty section would be noise on most panels.
		test('the section is absent when nothing is configured', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [] }));
			show();
			openBar();

			await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
			expect(screen.queryByText(/ALSO ON THESE DATASETS/i)).not.toBeInTheDocument();
		});

		// A server predating #235 omits the field entirely.
		test('an absent field is not a crash', async () => {
			const d = detail();
			delete (d as Partial<IdentityDetail>).attachments;
			vi.spyOn(api, 'getIdentity').mockResolvedValue(d);
			show();
			openBar();

			await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		});
	});
});
