import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { IdentityPanel } from './IdentityPanel';
import { useStore } from '../store';
import { api } from '../api';
import type { DatasetAttachment, IdentityDetail, Identity } from '../api';
import { fmtDatetime } from '../hooks/useTimeFormat';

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

	describe('dataset attachments', () => {
		const attachment = (p: Partial<DatasetAttachment> = {}): DatasetAttachment => ({
			dataset: 'tank/media',
			path: '/mnt/tank/media',
			type: 'SMB Share',
			service: 'cifs',
			names: ['Media'],
			first_seen_at: 1_770_000_000,
			last_seen_at: 1_770_003_600,
			retired_at: null,
			...p,
		});

		test('names the configured thing, not just the program', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [attachment()] }));
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText('Media')).toBeInTheDocument());
			expect(screen.getByText('SMB Share')).toBeInTheDocument();
			expect(screen.getByText('tank/media')).toBeInTheDocument();
			expect(screen.getByText(/not inferred from activity/)).toBeInTheDocument();
		});

		test('reads before the knowledge-base recognition', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [attachment()] }));
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText('Media')).toBeInTheDocument());
			const order = screen.getByTestId('identity-panel').textContent ?? '';
			expect(order.indexOf('Media')).toBeLessThan(order.indexOf('TrueNAS middleware'));
		});

		test('marks a retired attachment as history rather than current config', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({ attachments: [attachment({ names: ['Films'] }), attachment({ retired_at: 1_770_003_600 })] }),
			);
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText('Films')).toBeInTheDocument());
			expect(screen.getByText(/no longer configured/)).toBeInTheDocument();
		});

		// retired_at is when core gave up on it, which a mass retire stamps on every
		// row at once; last_seen_at is the answer to "last seen".
		test('the retired label dates the last sweep that saw it, not the retirement', async () => {
			const lastSeen = 1_770_003_600;
			vi.spyOn(api, 'getIdentity').mockResolvedValue(
				detail({ attachments: [attachment({ last_seen_at: lastSeen, retired_at: lastSeen + 86_400 })] }),
			);
			render(<IdentityPanel />);
			open();

			const label = await screen.findByText(/no longer configured/);
			expect(label.textContent).toContain(fmtDatetime(lastSeen, false));
		});

		// The ordinary case, so an empty section would be noise on most panels.
		test('the section is absent when nothing is configured', async () => {
			vi.spyOn(api, 'getIdentity').mockResolvedValue(detail({ attachments: [] }));
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
			expect(screen.queryByText(/CONFIGURED ON THIS SYSTEM/i)).not.toBeInTheDocument();
		});

		// A server predating #235 omits the field entirely.
		test('an absent field is not a crash', async () => {
			const d = detail();
			delete (d as Partial<IdentityDetail>).attachments;
			vi.spyOn(api, 'getIdentity').mockResolvedValue(d);
			render(<IdentityPanel />);
			open();

			await waitFor(() => expect(screen.getByText('TrueNAS middleware')).toBeInTheDocument());
		});
	});
});
