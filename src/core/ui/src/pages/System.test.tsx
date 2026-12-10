import { describe, test, expect, vi, afterEach } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import System from './System';
import { api } from '../api';

afterEach(() => {
	vi.restoreAllMocks();
});

function stubApi(
	compat: Awaited<ReturnType<typeof api.getProbeCompat>>,
	pool_access?: Awaited<ReturnType<typeof api.getDaemonStatus>>['pool_access'],
	monitoring: Awaited<ReturnType<typeof api.getPoolMonitoring>> = [],
	sensor_failures?: Awaited<ReturnType<typeof api.getDaemonStatus>>['sensor_failures'],
) {
	vi.spyOn(api, 'getPoolMonitoring').mockResolvedValue(monitoring);
	vi.spyOn(api, 'getSystemInfo').mockResolvedValue({
		hostname: 'nas-01',
		os_version: 'TrueNAS SCALE 24.10',
		app_version: '0.0.1',
		app_commit: 'abc1234',
	});
	vi.spyOn(api, 'getDaemonStatus').mockResolvedValue({
		online: true,
		last_seen_at: 1_700_000_000,
		seconds_ago: 4,
		fatrace_paths: ['/mnt/tank'],
		pool_access,
		sensor_failures,
	});
	vi.spyOn(api, 'getProbeCompat').mockResolvedValue(compat);
	vi.spyOn(api, 'getCaptureCoverage').mockResolvedValue({
		status: { backend: 'ebpf', verdict: 'ok', missing_hooks: [], writer_tracing: 'off' },
		recording: true,
		window_seconds: 86_400,
		pools: [],
	});
	vi.spyOn(api, 'getConfig').mockResolvedValue({ poll_interval_seconds: '45', ping_interval_seconds: '5' });
}

describe('System poll loop', () => {
	test('shows the configured poll and ping intervals', async () => {
		stubApi({ ok: true, checks: [] });
		render(<System />);
		expect(await screen.findByText('45s · ping 5s')).toBeInTheDocument();
	});
});

describe('System page', () => {
	test('shows stopped and recovered probe sensors with their latest error', async () => {
		const failure = { failures: 2, last_error_at: 1_700_000_000 };
		stubApi(
			{ ok: true, checks: [] },
			undefined,
			[],
			[
				{ ...failure, name: 'fanotify', last_error: 'example read failed', running: false },
				{ ...failure, name: 'txg', last_error: 'example temporary error', running: true },
			],
		);
		render(<System />);

		expect(await screen.findByText('fanotify')).toBeInTheDocument();
		expect(screen.getByText('Stopped')).toBeInTheDocument();
		expect(screen.getByText('example read failed')).toBeInTheDocument();
		expect(screen.getByText('txg')).toBeInTheDocument();
		expect(screen.getByText('Recovered')).toBeInTheDocument();
	});

	test.each([
		[[], 'No sensor failures reported.'],
		[undefined, 'Sensor status unavailable.'],
	])('shows the status of an empty or missing report', async (report, message) => {
		stubApi({ ok: true, checks: [] }, undefined, [], report);
		render(<System />);
		expect(await screen.findByText(message)).toBeInTheDocument();
	});

	test('lists every pool with what SpinWatch was given', async () => {
		stubApi({ ok: true, checks: [] }, [
			{
				pool: 'boot-pool',
				status: 'unavailable',
				unwatched: [{ dataset: 'boot-pool/ROOT', mountpoint: '/', grantable: false }],
			},
			{
				pool: 'pool2',
				status: 'not_added',
				unwatched: [{ dataset: 'pool2', mountpoint: '/mnt/pool2', grantable: true }],
			},
			{
				pool: 'tank',
				status: 'partial',
				unwatched: [
					{ dataset: 'tank/new', mountpoint: '/mnt/tank/new', grantable: true },
					{ dataset: 'tank/.system', mountpoint: '/var/db/system', grantable: false },
					{ dataset: 'tank/.system/nfs', mountpoint: '/var/db/system/nfs', grantable: false },
				],
			},
		]);
		render(<System />);

		await waitFor(() => expect(screen.getByText('2 need attention')).toBeTruthy());
		expect(screen.getByText('Not added')).toBeTruthy();
		expect(screen.getByText(/Add \/mnt\/pool2 to SpinWatch's storage/)).toBeTruthy();
		expect(screen.getByText('Partly watched')).toBeTruthy();
		expect(screen.getByText('tank/new')).toBeTruthy();
		expect(screen.getByText('+1 inside')).toBeTruthy();
		expect(screen.queryByText('tank/.system/nfs')).toBeNull();
		expect(screen.getByText('Cannot be watched')).toBeTruthy();
		expect(screen.queryByText('boot-pool/ROOT')).toBeNull();
	});

	test('does not call an unmonitored pool watched', async () => {
		stubApi(
			{ ok: true, checks: [] },
			[
				{ pool: 'flash', status: 'watched', unwatched: [] },
				{ pool: 'pool2', status: 'not_added', unwatched: [] },
				{ pool: 'tank', status: 'watched', unwatched: [] },
			],
			[
				{ pool: 'flash', state: 'flash_only', drives: 0, health: 'ONLINE', access: 'watched' },
				{ pool: 'pool2', state: 'disabled', drives: 2, health: 'ONLINE', access: 'not_added' },
				{ pool: 'tank', state: 'monitored', drives: 2, health: 'ONLINE', access: 'watched' },
			],
		);
		render(<System />);

		await waitFor(() => expect(screen.getAllByText('Not monitored')).toHaveLength(2));
		expect(screen.getByText(/SSD pools are never monitored/)).toBeTruthy();
		expect(screen.getByText(/switched off for this pool/)).toBeTruthy();
		expect(screen.getAllByText('Watched')).toHaveLength(1);
		expect(screen.getByText('All watched')).toBeTruthy();
	});

	test('says so when the probe has not reported pool access', async () => {
		stubApi({ ok: true, checks: [] });
		render(<System />);
		await waitFor(() => expect(screen.getByText(/Waiting for the probe to report which pools/)).toBeTruthy());
	});

	test('shows host identity and poll-loop state', async () => {
		stubApi({ ok: true, checks: [] });
		render(<System />);

		await waitFor(() => expect(screen.getByText('nas-01')).toBeTruthy());
		expect(screen.getByText('TrueNAS SCALE 24.10')).toBeTruthy();
		expect(screen.getByText('Running')).toBeTruthy();
		expect(screen.getByText('4s ago')).toBeTruthy();
	});

	// The System page is where you check what you're actually running, so a
	// healthy report must still list every check with its version — unlike the
	// crisis view, which collapses them.
	test('expands passing checks with their versions', async () => {
		stubApi({
			ok: true,
			checks: [
				{ name: 'zfs', required: '>=2.3.0', found: '2.3.2', status: 'ok', detail: '' },
				{ name: 'hdparm', required: 'present', found: '9.65', status: 'ok', detail: '' },
			],
		});
		render(<System />);

		await waitFor(() => expect(screen.getByText('Compatible')).toBeTruthy());
		expect(screen.getByText('2.3.2')).toBeTruthy();
		expect(screen.getByText('9.65')).toBeTruthy();
	});

	test('a warn-only report reads as degraded, not broken', async () => {
		stubApi({
			ok: true,
			checks: [
				{ name: 'zfs', required: '>=2.3.0', found: '2.3.2', status: 'ok', detail: '' },
				{
					name: 'journalctl',
					required: 'present',
					found: '',
					status: 'warn',
					detail: 'the host does not provide journalctl',
				},
			],
		});
		render(<System />);

		await waitFor(() => expect(screen.getByText('Degraded')).toBeTruthy());
		expect(screen.getByText(/does not provide journalctl/)).toBeTruthy();
	});

	test('a failing report is flagged and explained', async () => {
		stubApi({
			ok: false,
			checks: [{ name: 'zfs', required: '>=2.3.0', found: '2.2.2', status: 'fail', detail: 'upgrade the host zfs' }],
		});
		render(<System />);

		await waitFor(() => expect(screen.getByText('Incompatible')).toBeTruthy());
		expect(screen.getByText(/Recording is stopped/)).toBeTruthy();
		expect(screen.getByText('Must fix (1)')).toBeTruthy();
	});

	// No verdict must not look like a failure — it is the normal state for an
	// older probe, and for the first seconds after boot.
	test('no verdict is explained rather than shown as broken', async () => {
		stubApi({ ok: null, checks: [] });
		render(<System />);

		await waitFor(() => expect(screen.getByText('No report yet')).toBeTruthy());
		expect(screen.getByText(/Not reported yet/)).toBeTruthy();
		expect(screen.queryByText('Incompatible')).toBeNull();
	});
});

test('shows a failed host read and retries it', async () => {
	stubApi({ ok: true, checks: [] });
	vi.mocked(api.getSystemInfo).mockRejectedValueOnce(new Error('offline'));
	render(<System />);
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load host information');
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('nas-01')).toBeInTheDocument();
});

describe('System capture', () => {
	test('shows the capture backend on its card', async () => {
		stubApi({ ok: true, checks: [] });
		render(<System />);
		expect(await screen.findByText('Capture')).toBeInTheDocument();
		expect(await screen.findByText('eBPF')).toBeInTheDocument();
	});
});
