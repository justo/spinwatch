import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { TimelineBar, TimelineMaintenanceEvent, TimelineProcessEvent } from '@spinwatch/shared';
import { layoutProcessBars, processLaneCount } from './lib/processLayout';
import { maintenanceFromDatum, identityFromDatum } from './lib/processSelection';
import { makeScale } from './lib/timeWindow';
import { IdentityPanel } from '../IdentityPanel';
import { useStore } from '../../store';

const T = 1_700_000_000_000;
const WINDOW = { start: T, end: T + 3_600_000 };
const scale = makeScale(WINDOW, 1000);

const maint = (over: Partial<TimelineMaintenanceEvent> = {}): TimelineMaintenanceEvent => ({
	kind: 'maintenance',
	id: 1,
	pool: 'pool2',
	operation: 'resilver',
	startedAt: T + 100_000,
	endedAt: T + 2_000_000,
	open: false,
	...over,
});

const proc = (over: Partial<TimelineProcessEvent> = {}): TimelineProcessEvent =>
	({
		id: 10,
		pool: 'pool2',
		process: 'smbd',
		rawProcess: null,
		knownCause: null,
		identityId: 7,
		containerName: null,
		containerImage: null,
		composeProject: null,
		composeService: null,
		dataset: null,
		startedAt: T + 100_000,
		endedAt: T + 2_000_000,
		activeSeconds: 60,
		readSeconds: 1,
		writeSeconds: 1,
		open: false,
		...over,
	}) as TimelineProcessEvent;

describe('maintenance on the process track (#210)', () => {
	it('pins maintenance above the process lanes', () => {
		const bars: TimelineBar[] = [maint(), proc()];
		const { bars: laid } = layoutProcessBars(bars, WINDOW, scale, T + 3_000_000);
		const m = laid.find(b => (b.items[0] as TimelineMaintenanceEvent).kind === 'maintenance')!;
		const p = laid.find(b => (b.items[0] as TimelineMaintenanceEvent).kind !== 'maintenance')!;
		expect(m.lane).toBe(0);
		expect(p.lane).toBeGreaterThan(0);
	});

	// A six-hour scrub must not eat one of the five process lanes for the whole
	// window — that is the period the process detail matters most.
	it('does not spend a process lane on maintenance', () => {
		const procs = Array.from({ length: 3 }, (_, i) => proc({ id: 100 + i, identityId: 100 + i }));
		const withoutMaint = processLaneCount(procs, T + 3_000_000);
		const withMaint = processLaneCount([maint(), ...procs], T + 3_000_000);
		expect(withMaint).toBe(withoutMaint + 1);
	});

	// maintenance_spans and io_sessions autoincrement independently, so the two
	// tables hand out the same ids — and both feed this one track. Colliding keys
	// let React reuse one bar's DOM node for the other.
	it('keys a span and a session apart when they share an id', () => {
		const bars: TimelineBar[] = [maint({ id: 3 }), proc({ id: 3 })];
		const { bars: laid } = layoutProcessBars(bars, WINDOW, scale, T + 3_000_000);
		expect(laid).toHaveLength(2);
		expect(new Set(laid.map(b => b.key)).size).toBe(2);
	});

	// A pool whose only activity is a scrub is the case this feature exists for.
	// An empty process set must not still bill a lane it puts nothing in.
	it('does not reserve a process lane when there are no processes', () => {
		expect(processLaneCount([maint()], T + 3_000_000)).toBe(1);
		expect(processLaneCount([], T + 3_000_000)).toBe(1);
	});

	// wokeDisk rides the common TimelineBarBase, so the layout carries it for a
	// maintenance bar exactly as it does for a session — which is what lets one
	// rim colour mean one thing across both.
	it('carries woke through the layout for a maintenance bar', () => {
		const { bars } = layoutProcessBars([maint({ wokeDisk: true })], WINDOW, scale, T + 3_000_000);
		expect(bars[0]!.woke).toBe(true);
	});

	it('leaves layout unchanged when there is no maintenance', () => {
		const procs = [proc()];
		expect(processLaneCount(procs, T + 3_000_000)).toBe(1);
		expect(layoutProcessBars(procs, WINDOW, scale, T + 3_000_000).bars[0]!.lane).toBe(0);
	});
});

describe('maintenance selection', () => {
	it('resolves a maintenance bar to its span', () => {
		expect(maintenanceFromDatum(maint())?.operation).toBe('resilver');
	});

	// It has no identity, so the identity path must decline it rather than
	// opening an empty process panel.
	it('is not mistaken for an identity', () => {
		expect(identityFromDatum(maint())).toBeNull();
	});

	it('declines a cluster that mixes maintenance with processes', () => {
		expect(maintenanceFromDatum([maint(), proc()])).toBeNull();
	});

	it('still resolves process bars normally', () => {
		expect(identityFromDatum(proc())).toBe(7);
		expect(maintenanceFromDatum(proc())).toBeNull();
	});
});

describe('the detail panel renders a maintenance layout', () => {
	it('shows the operation and pool instead of process facts', async () => {
		useStore.getState().openMaintenance({
			pool: 'pool2',
			operation: 'resilver',
			startedAt: T,
			endedAt: T + 3_600_000,
			wokeDisk: false,
		});
		render(
			<MemoryRouter>
				<IdentityPanel />
			</MemoryRouter>,
		);
		expect(await screen.findByTestId('maintenance-note')).toBeInTheDocument();
		expect(screen.getByTestId('identity-panel')).toHaveTextContent('resilver');
		expect(screen.getByTestId('identity-panel')).toHaveTextContent('pool2');
		// Recognition is a process concept; there is nothing to recognise here.
		expect(screen.queryByText(/Not recognised/i)).toBeNull();
		useStore.getState().closeIdentity();
	});

	// The one attribution a maintenance run can carry, and the reason the shared
	// lane holds together: it says the same thing the bar's orange rim does.
	it('says when the run is what spun the pool up', async () => {
		useStore.getState().openMaintenance({
			pool: 'pool2',
			operation: 'resilver',
			startedAt: T,
			endedAt: T + 3_600_000,
			wokeDisk: true,
		});
		render(
			<MemoryRouter>
				<IdentityPanel />
			</MemoryRouter>,
		);
		expect(await screen.findByTestId('maintenance-woke')).toBeInTheDocument();
		useStore.getState().closeIdentity();
	});

	it('says so plainly when it did not', async () => {
		useStore.getState().openMaintenance({
			pool: 'pool2',
			operation: 'scrub',
			startedAt: T,
			endedAt: T + 60_000,
			wokeDisk: false,
		});
		render(
			<MemoryRouter>
				<IdentityPanel />
			</MemoryRouter>,
		);
		expect(await screen.findByTestId('maintenance-note')).toBeInTheDocument();
		expect(screen.queryByTestId('maintenance-woke')).toBeNull();
		useStore.getState().closeIdentity();
	});

	it('marks an unfinished run as still running', async () => {
		useStore
			.getState()
			.openMaintenance({ pool: 'pool2', operation: 'scrub', startedAt: T, endedAt: null, wokeDisk: false });
		render(
			<MemoryRouter>
				<IdentityPanel />
			</MemoryRouter>,
		);
		expect(await screen.findByText(/still running/i)).toBeInTheDocument();
		useStore.getState().closeIdentity();
	});

	// A run is one event of an operation that has a history of its own (#210).
	it('links on to everything collected about the operation', async () => {
		useStore
			.getState()
			.openMaintenance({ pool: 'pool2', operation: 'scrub', startedAt: T, endedAt: T + 60_000, wokeDisk: false });
		render(
			<MemoryRouter>
				<IdentityPanel />
			</MemoryRouter>,
		);
		expect(await screen.findByTestId('detail-name-link')).toHaveAttribute('href', '/processes/zfs:ZFS%20scrub');
		useStore.getState().closeIdentity();
	});
});
