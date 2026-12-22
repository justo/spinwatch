import { describe, expect, test } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import type { CaptureDrainSummary } from '@spinwatch/shared';
import { CaptureHealthPanel } from './CaptureHealthPanel';
import type { CaptureHealth } from '../../hooks/useCaptureHealth';
import { dropLog, drainStats, perSecond, streamFill } from './captureHealth';

const T0 = Date.UTC(2026, 11, 10, 12, 0, 0);

function summary(i: number, over: Partial<CaptureDrainSummary> = {}): CaptureDrainSummary {
	return {
		seq: 1_000 + i,
		at_ms: T0 + i * 1_000,
		duration_us: 800 + i * 10,
		hook_calls: { read: 50, spa_sync: i % 5 === 0 ? 1 : 0 },
		streams: {
			activity: { rows: 20 + i, capacity: 16384 },
			txg_syncs: { rows: 1, capacity: 1024 },
		},
		drops: {},
		writers: { state: 'on', unverified: i === 1 ? 2 : 0, settled_ms: T0 + i * 1_000 - 250 },
		feed: { next_seq: 5_000 + i * 20, dropped: 0, waiting: (i % 10) * 20 },
		...over,
	};
}

function health(over: Partial<CaptureHealth> = {}): CaptureHealth {
	const summaries = Array.from({ length: 30 }, (_, i) => summary(i));
	summaries[12] = summary(12, { drops: { activity_full: 4 } });
	summaries[20] = summary(20, {
		streams: {
			activity: { rows: 15_000, capacity: 16384, error: 'swap deferred' },
			txg_syncs: { rows: 1, capacity: 1024 },
		},
	});
	return {
		state: 'active',
		reason: null,
		hooks: [
			{ hook: 'read', state: 'attached' },
			{ hook: 'mmap_write', state: 'missing' },
			{ hook: 'tx_commit', state: 'off' },
			{ hook: 'spa_sync', state: 'attached' },
		],
		summaries,
		core: { drained_at_ms: T0 + 25_000, cursor: 5_480, rows: 120, lag: 100 },
		...over,
	};
}

const card = (title: string) => screen.getByText(title, { selector: '.eyebrow' }).closest('section')!;

describe('capture health figures', () => {
	test('rates, drains, fill and drops come from the summaries', () => {
		const h = health();
		expect(perSecond(h.summaries, s => s.hook_calls.read ?? 0)).toBe(50);
		expect(perSecond(h.summaries.slice(0, 1), () => 1)).toBeNull();
		const stats = drainStats([summary(0), summary(1), summary(4)])!;
		expect(stats).toMatchObject({ perMinute: 3, lastMs: 0.84, maxMs: 0.84, late: 1 });
		const [activity] = streamFill(h.summaries);
		expect(activity).toMatchObject({ stream: 'activity', rows: 49, peak: 15_000, peakAt: T0 + 20_000, errors: 1 });
		expect(dropLog(h.summaries)).toEqual({
			totals: [['activity_full', 4]],
			recent: [{ at_ms: T0 + 12_000, reason: 'activity_full', count: 4 }],
		});
	});
});

describe('CaptureHealthPanel', () => {
	test('renders every section from live summaries', () => {
		render(<CaptureHealthPanel health={health()} connection="open" />);
		expect(screen.getByText('eBPF · limited hooks')).toBeTruthy();

		const hooks = card('Hooks');
		expect(within(hooks).getByText('1 missing')).toBeTruthy();
		const mmap = within(hooks).getByText('mmap_write').closest('tr')!;
		expect(within(mmap).getByText('Missing')).toBeTruthy();
		expect(within(mmap).getByText('27.0+')).toBeTruthy();
		expect(within(within(hooks).getByText('read').closest('tr')!).queryByText(/\+$/)).toBeNull();
		const enhanced = within(hooks).getByText('Enhanced tracing').closest('tbody')!;
		expect(within(enhanced).getByText('tx_commit')).toBeTruthy();
		expect(within(enhanced).queryByText('read')).toBeNull();
		const read = within(hooks).getByText('read').closest('tr')!;
		expect(within(read).getByText('50')).toBeTruthy();
		expect(within(read).getByRole('img', { name: 'read calls per drain' })).toBeTruthy();
		expect(within(hooks).getByText('tx_commit').closest('tr')!.className).toContain('sw-ebpf__row--muted');

		const drains = card('Drains');
		expect(within(drains).getByText('30')).toBeTruthy();
		expect(within(drains).getAllByText('1.09 ms')).toHaveLength(2);
		expect(within(drains).getByText('0.95 ms')).toBeTruthy();

		const fill = card('Stream fill');
		expect(within(fill).getByText('49 / 16,384')).toBeTruthy();
		expect(within(fill).getByText(/1 error: swap deferred/)).toBeTruthy();

		const drops = card('Drops');
		expect(within(drops).getByText('4 in window')).toBeTruthy();
		expect(within(drops).getByText('×4')).toBeTruthy();

		const backlog = card('Probe → core');
		expect(within(backlog).getByText('180')).toBeTruthy();
		expect(within(backlog).getByText('100')).toBeTruthy();

		const writers = card('Writer tracing');
		expect(within(writers).getByText('On')).toBeTruthy();
		expect(within(writers).getByText('Unverified rows (10 min)').nextElementSibling?.textContent).toBe('2');
		expect(within(writers).getByText('250 ms')).toBeTruthy();
	});

	test('shows a missing mmap_write hook as unsupported on TrueNAS 25', () => {
		const capture = health({ reason: 'not counted on this kernel: mmap_write' });
		render(<CaptureHealthPanel health={capture} connection="open" osVersion="TrueNAS SCALE 25.10.7" />);

		expect(screen.getByText('eBPF')).toHaveClass('sw-badge--ok');
		expect(screen.queryByText('eBPF · limited hooks')).toBeNull();
		expect(screen.queryByText(/not counted on this kernel/)).toBeNull();
		expect(screen.queryByText('1 missing')).toBeNull();

		const mmap = screen.getByText('mmap_write').closest('tr')!;
		expect(mmap).toHaveClass('sw-ebpf__row--muted');
		expect(within(mmap).getByText('Unsupported')).toHaveClass('sw-badge--neutral');
		expect(within(mmap).getByText('27.0+')).toHaveClass('sw-badge--neutral');
		expect(within(mmap).queryByText('Missing')).toBeNull();
	});

	test.each(['TrueNAS 27.0.0-RC.1', null, 'TrueNAS nightly', 'ExampleOS 25.10'])(
		'warns about missing mmap_write on %s when support cannot be ruled out',
		osVersion => {
			const capture = health({ reason: 'not counted on this kernel: mmap_write' });
			render(<CaptureHealthPanel health={capture} connection="open" osVersion={osVersion} />);

			expect(screen.getByText('eBPF · limited hooks')).toHaveClass('sw-badge--warn');
			expect(screen.getByText('not counted on this kernel: mmap_write')).toBeInTheDocument();
			expect(screen.getByText('1 missing')).toBeInTheDocument();
			expect(within(screen.getByText('mmap_write').closest('tr')!).getByText('Missing')).toHaveClass('sw-badge--alert');
		},
	);

	test('warns about the other missing hooks on TrueNAS 25', () => {
		const capture = health({
			hooks: [...health().hooks, { hook: 'symlink', state: 'missing' }],
			reason: 'not counted on this kernel: mmap_write, symlink',
		});
		render(<CaptureHealthPanel health={capture} connection="open" osVersion="TrueNAS-SCALE-25.10.7" />);

		expect(screen.getByText('eBPF · limited hooks')).toHaveClass('sw-badge--warn');
		expect(screen.getByText('not counted on this kernel: symlink')).toBeInTheDocument();
		expect(screen.getByText('1 missing')).toBeInTheDocument();
		expect(within(screen.getByText('symlink').closest('tr')!).getByText('Missing')).toHaveClass('sw-badge--alert');
		expect(within(screen.getByText('mmap_write').closest('tr')!).getByText('Unsupported')).toHaveClass(
			'sw-badge--neutral',
		);
	});

	test('keeps an attached mmap_write hook visible as active on an older release', () => {
		const capture = health({ hooks: [{ hook: 'mmap_write', state: 'attached' }] });
		render(<CaptureHealthPanel health={capture} connection="open" osVersion="TrueNAS 25.10.7" />);

		expect(screen.getByText('eBPF')).toHaveClass('sw-badge--ok');
		const mmap = screen.getByText('mmap_write').closest('tr')!;
		expect(mmap).not.toHaveClass('sw-ebpf__row--muted');
		expect(within(mmap).queryByText('Unsupported')).toBeNull();
	});

	test('says when there is nothing to worry about yet', () => {
		const quiet = health({
			summaries: [summary(0), summary(1)],
			core: { drained_at_ms: null, cursor: null, rows: null, lag: null },
		});
		render(<CaptureHealthPanel health={quiet} connection="open" />);
		expect(within(card('Drops')).getByText(/No events dropped/)).toBeTruthy();
		expect(within(card('Probe → core')).getByText('never')).toBeTruthy();
	});

	test('shows an explicit state when the stream drops or the probe cannot answer', () => {
		const { rerender } = render(<CaptureHealthPanel health={health()} connection="disconnected" />);
		expect(screen.getByText('Disconnected')).toBeTruthy();
		expect(screen.getByText(/Live updates stopped/)).toBeTruthy();

		rerender(<CaptureHealthPanel health={null} connection="connecting" />);
		expect(screen.getByText('Connecting')).toBeTruthy();
		expect(screen.getByText('No drains yet')).toBeTruthy();

		rerender(
			<CaptureHealthPanel
				health={health({ state: 'unreachable', reason: 'probe /io/health: connect ECONNREFUSED', hooks: [] })}
				connection="open"
			/>,
		);
		expect(screen.getByText('Probe unreachable')).toBeTruthy();
		expect(screen.getByText(/ECONNREFUSED/)).toBeTruthy();

		rerender(
			<CaptureHealthPanel
				health={{ ...health(), state: 'unreachable', reason: 'probe down', summaries: [] }}
				connection="open"
			/>,
		);
		expect(screen.queryByText('Hooks', { selector: '.eyebrow' })).toBeNull();

		rerender(
			<CaptureHealthPanel
				health={health({ state: 'unavailable', reason: 'probe preflight failed' })}
				connection="open"
				osVersion="TrueNAS 25.10.7"
			/>,
		);
		expect(screen.getByText('Unavailable')).toBeTruthy();
		expect(
			screen.getByText(/probe preflight failed\. Wake causes.*restart SpinWatch\..*before capture stopped/),
		).toBeTruthy();
		const held = [within(card('Hooks')).getByText('Unsupported'), within(card('Writer tracing')).getByText('On')];
		for (const badge of held) expect(badge.className).toContain('sw-badge--neutral');

		rerender(<CaptureHealthPanel health={health({ state: 'starting', summaries: [] })} connection="open" />);
		expect(screen.getByText('Starting')).toBeTruthy();

		const attached = health().hooks.filter(h => h.state !== 'missing');
		rerender(<CaptureHealthPanel health={health({ hooks: attached })} connection="open" />);
		expect(screen.getByText('eBPF')).toBeTruthy();
	});
});
