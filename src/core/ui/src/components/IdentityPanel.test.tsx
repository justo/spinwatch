import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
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

function open(id = 1, siblingCount?: number) {
	useStore.getState().openIdentity(id, siblingCount ? { siblingCount } : undefined);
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
	useStore.getState().closeIdentity();
});

describe('IdentityPanel', () => {
	test('is closed until an identity is selected', () => {
		render(<IdentityPanel />);
		expect(screen.getByTestId('identity-panel')).not.toHaveClass('is-open');
		expect(screen.getByTestId('identity-panel')).toHaveAttribute('aria-hidden', 'true');
	});

	test('is a non-modal dialog — the page beside it stays live', () => {
		// On a desktop this is a side sheet with no scrim and an interactive page
		// next to it, so claiming aria-modal would misdescribe it to a screen
		// reader. That is also why there is no focus trap.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();
		expect(screen.getByTestId('identity-panel')).not.toHaveAttribute('aria-modal');
	});

	test('takes focus on open and hands it back on close', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(
			<>
				<button type="button" data-testid="opener">
					open
				</button>
				<IdentityPanel />
			</>,
		);
		const opener = screen.getByTestId('opener');
		opener.focus();

		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveFocus());

		await userEvent.keyboard('{Escape}');
		await waitFor(() => expect(opener).toHaveFocus());
	});

	test('opens and renders label, category, expected and advice', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		expect(screen.getByTestId('identity-panel')).toHaveClass('is-open');
		expect(screen.getByText('Polling daemon')).toBeInTheDocument();
		expect(screen.getByText('EXPECTED')).toBeInTheDocument();
		expect(screen.getByText(/Polls dataset statistics/)).toBeInTheDocument();
	});

	test('renders the raw facts, including the full command line', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText('/usr/bin/python3 /usr/local/bin/middlewared')).toBeInTheDocument());
		expect(screen.getByText('/mnt/tank/apps')).toBeInTheDocument();
		expect(screen.getByText('init')).toBeInTheDocument();
	});

	test('shows the captured comm as a subtitle only when the KB renamed the identity', async () => {
		// The facts list always carries the comm; the header subtitle is the glance,
		// so it appears only when the name the user sees is not the captured one.
		const spy = vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();
		await waitFor(() => expect(screen.getByTestId('identity-comm')).toHaveTextContent('asyncio_loop'));

		// Same name on both sides — "smbd (smbd)" helps nobody.
		spy.mockResolvedValue(detail({ identity: identity({ id: 2, raw_process: 'smbd', process: 'smbd' }) }));
		open(2);
		await waitFor(() => expect(screen.queryByTestId('identity-comm')).not.toBeInTheDocument());
	});

	test('an unrecognised identity still renders its facts', async () => {
		// The case where the user most needs the raw facts — there is nothing else
		// to go on.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(
			detail({
				identity: identity({ known_cause: null, process: 'mystery', raw_process: 'mystery' }),
				program: null,
			}),
		);
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
		expect(screen.getByText('/usr/bin/python3 /usr/local/bin/middlewared')).toBeInTheDocument();
	});

	describe('the launching unit (#176)', () => {
		test('is shown as the unit name, with the full cgroup path on hover', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
			render(<IdentityPanel />);
			open();

			const unit = await screen.findByText('middlewared.service');
			expect(unit).toHaveAttribute('title', '/system.slice/middlewared.service');
		});

		test('is shown even when nothing was recognised — that is when it matters most', async () => {
			// A stranger in a daemon's process tree: the KB deliberately does not
			// claim it (see the middlewared entry), so the unit is the only lead
			// the user has. "Unrecognised, but middlewared.service started it" is
			// a place to look; a bare unknown comm is a dead end.
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({
					identity: identity({
						known_cause: null,
						process: 'ffmpeg',
						raw_process: 'ffmpeg',
						command_line: '',
						cgroup_path: '/system.slice/middlewared.service',
					}),
					program: null,
				}),
			);
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
			expect(screen.getByText('middlewared.service')).toBeInTheDocument();
		});

		test('falls back to the placeholder when the probe could not read it', async () => {
			// An older probe, or a process gone before /proc could be read. The
			// field must not render a stray slash or an empty cell.
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({ identity: identity({ cgroup_path: '' }), program: null }),
			);
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
			expect(screen.queryByText('middlewared.service')).not.toBeInTheDocument();
		});

		test('a kernel thread in the root cgroup shows no unit', async () => {
			// nfsd and friends are kernel threads: they live in the root cgroup,
			// which is the absence of a unit rather than the name of one.
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({
					identity: identity({ process: 'nfsd', raw_process: 'nfsd', cgroup_path: '/' }),
					program: null,
				}),
			);
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText(/Not recognised/)).toBeInTheDocument());
			expect(screen.queryByTitle('/')).not.toBeInTheDocument();
		});
	});

	test('a cause the registry no longer defines says so', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ program: null, stale_cause: 'removed-program' }));
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText(/no longer defines/)).toBeInTheDocument());
		expect(screen.getByText('removed-program')).toBeInTheDocument();
	});

	test('an empty audit trail reads as "never changed", not as missing data', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ audit: [] }));
		render(<IdentityPanel />);
		open();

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
						matched_signature: 1,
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
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText('unrecognised')).toBeInTheDocument());
		expect(screen.getByText(/signature #1/)).toBeInTheDocument();
		expect(screen.getByText(/412 rows/)).toBeInTheDocument();
		expect(screen.getByText(/generic-python \(1\)/)).toBeInTheDocument();
	});

	test('qualifies itself when the click covered several identities', async () => {
		// A Wake Causes row groups by process *name*, which several identities can
		// share; presenting one command line as the whole story would mislead.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open(1, 4);

		await waitFor(() => expect(screen.getByTestId('identity-sibling-note')).toBeInTheDocument());
		expect(screen.getByTestId('identity-sibling-note')).toHaveTextContent('busiest of 4 identities');
	});

	test('does not qualify itself for an identity-grained click', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		expect(screen.queryByTestId('identity-sibling-note')).not.toBeInTheDocument();
	});

	test('the close control dismisses it', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveClass('is-open'));

		await userEvent.click(screen.getByLabelText('Close'));
		expect(screen.getByTestId('identity-panel')).not.toHaveClass('is-open');
		expect(useStore.getState().selectedDetail).toBeNull();
	});

	test('Escape dismisses it', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();
		await waitFor(() => expect(screen.getByTestId('identity-panel')).toHaveClass('is-open'));

		await userEvent.keyboard('{Escape}');
		await waitFor(() => expect(useStore.getState().selectedDetail).toBeNull());
	});

	test('a failed load says so rather than spinning forever', async () => {
		vi.spyOn(api, 'getIdentity').mockRejectedValue(new Error('offline'));
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText(/Could not load this process/)).toBeInTheDocument());
	});

	test('selecting a different identity refetches', async () => {
		const spy = vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open(1);
		await waitFor(() => expect(spy).toHaveBeenCalledWith(1));

		spy.mockResolvedValue(detail({ identity: identity({ id: 2, process: 'smbd', raw_process: 'smbd' }) }));
		open(2);
		await waitFor(() => expect(spy).toHaveBeenCalledWith(2));
	});

	test('a bar click opens on that run, not on the lifetime totals', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar(span({ readCount: 18, writeCount: 2 }));

		await waitFor(() => expect(screen.getByTestId('event-stats')).toBeInTheDocument());
		expect(screen.getByText('18')).toBeInTheDocument();
		// The all-time figure is context on the run's box, not the headline.
		expect(screen.getByText('of 100 all-time')).toBeInTheDocument();
		expect(screen.queryByText('across all retained history')).not.toBeInTheDocument();
	});

	test('the all-time link switches views, and back', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar();
		await waitFor(() => expect(screen.getByTestId('show-all-time')).toBeInTheDocument());

		await userEvent.click(screen.getByTestId('show-all-time'));
		expect(screen.getByText('across all retained history')).toBeInTheDocument();
		expect(screen.queryByTestId('event-stats')).not.toBeInTheDocument();

		await userEvent.click(screen.getByTestId('show-event'));
		expect(screen.getByTestId('event-stats')).toBeInTheDocument();
	});

	test('an opener with no run — an Events row, a deep link — still opens on all-time', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		open();

		await waitFor(() => expect(screen.getByText('across all retained history')).toBeInTheDocument());
		expect(screen.queryByTestId('event-stats')).not.toBeInTheDocument();
		expect(screen.queryByTestId('show-event')).not.toBeInTheDocument();
	});

	test('re-opening from a bar returns to the run view', async () => {
		// The view is a property of the open, not sticky state carried between them.
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar();
		await waitFor(() => expect(screen.getByTestId('show-all-time')).toBeInTheDocument());
		await userEvent.click(screen.getByTestId('show-all-time'));

		openBar(span({ readCount: 5 }));
		await waitFor(() => expect(screen.getByTestId('event-stats')).toBeInTheDocument());
	});

	test('a still-running bar says so instead of inventing an end', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar(span({ endedAt: null, wokeDisk: true }));

		await waitFor(() => expect(screen.getByText('still running')).toBeInTheDocument());
		expect(screen.getByTestId('event-woke')).toBeInTheDocument();
	});

	test('a clustered bar says how many runs it covers', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar(span({ count: 3 }));

		await waitFor(() => expect(screen.getByText(/THIS BAR · 3 RUNS/)).toBeInTheDocument());
		expect(screen.getByText(/these figures cover all 3/)).toBeInTheDocument();
	});

	test('the header says which scale the figures are on', async () => {
		vi.spyOn(api, 'getIdentity').mockResolvedValue(detail());
		render(<IdentityPanel />);
		openBar();
		await waitFor(() => expect(screen.getByTestId('detail-scope')).toHaveTextContent('THIS RUN'));

		await userEvent.click(screen.getByTestId('show-all-time'));
		expect(screen.getByTestId('detail-scope')).toHaveTextContent('ALL TIME');
	});

	test('a maintenance span has no scale to choose, so it carries no label', async () => {
		render(<IdentityPanel />);
		useStore.getState().openMaintenance({
			pool: 'tank',
			operation: 'scrub',
			startedAt: 1_770_000_000_000,
			endedAt: 1_770_003_600_000,
			wokeDisk: false,
		});
		await waitFor(() => expect(screen.getByTestId('maintenance-note')).toBeInTheDocument());
		expect(screen.queryByTestId('detail-scope')).not.toBeInTheDocument();
	});
});
