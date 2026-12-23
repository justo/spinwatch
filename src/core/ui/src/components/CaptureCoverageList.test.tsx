import { describe, expect, test } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { CaptureCoverage, CaptureStatus, PoolCaptureCoverage, StreamCoverage } from '@spinwatch/shared';
import { CaptureCoverageList, captureSummary, poolCaptureState } from './CaptureCoverageList';

const on: StreamCoverage = { covered: true, gap_seconds: 0 };
const off: StreamCoverage = { covered: false, gap_seconds: 0 };

function pool(name: string, streams: Partial<PoolCaptureCoverage['streams']> = {}): PoolCaptureCoverage {
	return { pool: name, streams: { activity: on, reads: on, writers: on, ...streams } };
}

function coverage(overrides: Partial<CaptureCoverage> = {}): CaptureCoverage {
	return {
		status: { state: 'active', verdict: 'ok', missing_hooks: [], writer_tracing: 'on' },
		recording: true,
		window_seconds: 86_400,
		pools: [pool('tank')],
		...overrides,
	};
}

describe('captureSummary', () => {
	test('tells starting, eBPF, limited hooks and unavailable apart', () => {
		expect(captureSummary(null)).toEqual({ tone: 'neutral', label: 'Not reported' });
		expect(captureSummary({ state: 'starting', missing_hooks: [] })).toEqual({ tone: 'neutral', label: 'Starting' });
		expect(captureSummary({ state: 'active', verdict: 'ok', missing_hooks: [] }).label).toBe('eBPF');
		expect(captureSummary({ state: 'active', verdict: 'partial', missing_hooks: ['mmap_write'] }).label).toBe(
			'eBPF · limited hooks',
		);
		expect(captureSummary({ state: 'unavailable', verdict: 'failed', missing_hooks: [] })).toEqual({
			tone: 'alert',
			label: 'Unavailable',
		});
	});
});

describe('poolCaptureState', () => {
	const status: CaptureStatus = { state: 'active', verdict: 'ok', missing_hooks: [], writer_tracing: 'on' };

	test('is covered only when every expected stream is covered with no gaps', () => {
		expect(poolCaptureState(pool('tank'), status).badge).toEqual({ tone: 'ok', label: 'Covered' });
		expect(poolCaptureState(pool('tank', { reads: { covered: true, gap_seconds: 60 } }), status).badge.label).toBe(
			'Recent gaps',
		);
		expect(poolCaptureState(pool('tank', { reads: off }), status).badge.label).toBe('Partly covered');
		expect(poolCaptureState(pool('tank', { activity: off, reads: off, writers: off }), status).badge.label).toBe(
			'Not covered',
		);
	});

	test('waiting for the first drain after startup is neutral', () => {
		const starting = { covered: false, gap_seconds: 0, starting: true } as const;
		const state = poolCaptureState(pool('tank', { activity: starting, reads: starting }), {
			...status,
			writer_tracing: 'off',
		});
		expect(state.badge).toEqual({ tone: 'neutral', label: 'Starting' });
		expect(state.gaps).toEqual([]);
	});

	test('confirmed prior loss is still visible while the next drain is starting', () => {
		const state = poolCaptureState(
			pool('tank', { reads: { covered: false, starting: true, gap_seconds: 60 } }),
			status,
		);
		expect(state.badge.label).toBe('Recent gaps');
		expect(state.gaps.map(g => g.stream)).toEqual(['reads']);
	});

	test('does not count writers against a pool while enhanced tracing is off', () => {
		const state = poolCaptureState(pool('tank', { writers: off }), { ...status, writer_tracing: 'off' });
		expect(state.badge.label).toBe('Covered');
		expect(state.streams.find(s => s.stream === 'writers')?.state.label).toBe('Off');
	});

	test('keeps confirmed writer loss visible while tracing is off', () => {
		const state = poolCaptureState(pool('tank', { writers: { covered: false, gap_seconds: 7_200 } }), {
			...status,
			writer_tracing: 'off',
		});
		expect(state.badge.label).toBe('Recent gaps');
		expect(state.gaps.map(g => g.stream)).toEqual(['writers']);
	});

	test('claims nothing while the probe is not reporting', () => {
		const state = poolCaptureState(pool('tank', { activity: off, reads: off, writers: off }), null);
		expect(state.badge).toEqual({ tone: 'neutral', label: 'Unknown' });
		expect(state.streams.map(s => [s.state.label, s.state.tone])).toEqual([
			['Unknown', 'neutral'],
			['Unknown', 'neutral'],
			['Unknown', 'neutral'],
		]);
	});
});

describe('CaptureCoverageList', () => {
	test('shows each pool with its streams and the gap time behind a warning', () => {
		render(
			<CaptureCoverageList
				coverage={coverage({
					pools: [pool('tank', { reads: { covered: true, gap_seconds: 120 } }), pool('pool2', { activity: off })],
				})}
			/>,
		);
		expect(screen.getByText('tank')).toBeInTheDocument();
		expect(screen.getByText('pool2')).toBeInTheDocument();
		expect(screen.getByText('Recent gaps')).toBeInTheDocument();
		expect(screen.getByText('Partly covered')).toBeInTheDocument();
		expect(screen.getByText(/Capture loss in the last 24h:\s*reads 2m/)).toBeInTheDocument();
	});

	test('names hooks that did not attach', () => {
		render(
			<CaptureCoverageList
				coverage={coverage({
					status: {
						state: 'active',
						verdict: 'partial',
						missing_hooks: ['mmap_write', 'symlink'],
						writer_tracing: 'on',
					},
				})}
			/>,
		);
		expect(screen.getByText(/Some kernel hooks did not attach \(mmap_write, symlink\)/)).toBeInTheDocument();
	});

	test('explains unavailable capture with its reason and what is still recorded', () => {
		render(
			<CaptureCoverageList
				coverage={coverage({
					status: {
						state: 'unavailable',
						verdict: 'failed',
						reason: 'attach: example failure',
						missing_hooks: ['mmap_write'],
					},
					pools: [pool('tank', { activity: off, reads: off, writers: off })],
				})}
				osVersion="TrueNAS 25.10.7"
			/>,
		);
		expect(screen.getByText(/eBPF capture is unavailable: attach: example failure\./)).toBeInTheDocument();
		expect(
			screen.getByText(/power states still are\. If this doesn't clear, fix the cause and restart SpinWatch\./),
		).toBeInTheDocument();
		expect(screen.getByText('Unavailable', { selector: '.sw-badge' })).toBeInTheDocument();
		expect(screen.getAllByText('Not captured')).toHaveLength(3);
	});

	test('claims no coverage while capture is starting', () => {
		render(
			<CaptureCoverageList
				coverage={coverage({
					status: { state: 'starting', missing_hooks: [] },
					pools: [pool('tank', { activity: off, reads: off, writers: off })],
				})}
			/>,
		);
		expect(screen.getByText('Starting', { selector: '.sw-badge' })).toBeInTheDocument();
		expect(screen.queryByText('Not covered')).toBeNull();
	});

	test.each([null, { state: 'starting', missing_hooks: [] }] as const)(
		'shows prior confirmed loss while waiting for capture status %j',
		status => {
			render(
				<CaptureCoverageList
					coverage={coverage({
						status: status && { ...status, missing_hooks: [] },
						pools: [pool('tank', { activity: off, reads: { covered: false, gap_seconds: 120 }, writers: off })],
					})}
				/>,
			);
			expect(screen.getByText(status ? 'Starting' : 'Unknown', { selector: '.sw-badge' })).toBeInTheDocument();
			expect(screen.getByText(/Capture loss in the last 24h:\s*reads 2m/)).toBeInTheDocument();
		},
	);

	test('says coverage is not recorded while continuous attribution is off', () => {
		render(<CaptureCoverageList coverage={coverage({ recording: false })} />);
		expect(screen.getByText(/Continuous attribution is off/)).toBeInTheDocument();
		expect(screen.queryByText('tank')).not.toBeInTheDocument();
	});
});

describe('CaptureCoverageList zvols', () => {
	const note = /SpinWatch can't see zvol I\/O/;

	test('notes a pool with zvols and only that pool', () => {
		render(
			<CaptureCoverageList coverage={coverage({ pools: [{ ...pool('tank'), has_zvols: true }, pool('pool2')] })} />,
		);
		expect(screen.getAllByText(note)).toHaveLength(1);
		expect(screen.getByText(note).closest('.sw-compat__row')?.textContent).toContain('tank');
	});

	test('says nothing for a pool without zvols', () => {
		render(<CaptureCoverageList coverage={coverage()} />);
		expect(screen.queryByText(note)).toBeNull();
	});
});
