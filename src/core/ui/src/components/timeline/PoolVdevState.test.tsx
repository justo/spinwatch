import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import type { Disk } from '../../api';
import { GENERIC_PROFILE } from '../../test/profileFixture';
import { PoolTimelinePanel } from './PoolTimelinePanel';

const disk = (over: Partial<Disk> = {}): Disk =>
	({
		id: 1,
		device: '/dev/sda',
		label: 'tank-1',
		pool: 'tank',
		model: 'Some Model',
		serial: 'S-A',
		spec_id: null,
		current_raw_state: 'ACTIVE',
		current_tier: 'spinning',
		last_state_change: null,
		wake_count_today: 0,
		wake_count_7d: 0,
		profile: GENERIC_PROFILE,
		...over,
	}) as Disk;

const base = { pool: 'tank', group: 'g', now: Date.now(), defaultOpen: true };

describe('pool-level vdev state (#209)', () => {
	it('says nothing about a healthy pool', () => {
		render(<PoolTimelinePanel {...base} drives={[disk()]} health="ONLINE" />);
		expect(screen.queryByTestId('pool-vdev-pill')).toBeNull();
	});

	it('says nothing when the probe has no reading', () => {
		render(<PoolTimelinePanel {...base} drives={[disk()]} />);
		expect(screen.queryByTestId('pool-vdev-pill')).toBeNull();
	});

	// The pool's own state line, not a rollup of its members: a pool rebuilding
	// after a fault reads ONLINE at every leaf while the pool is DEGRADED.
	it('labels a degraded pool from its own state, with every member ONLINE', () => {
		render(
			<PoolTimelinePanel
				{...base}
				drives={[disk({ vdev_state: 'ONLINE' }), disk({ id: 2, serial: 'S-B', vdev_state: 'ONLINE' })]}
				health="DEGRADED"
			/>,
		);
		expect(screen.getByTestId('pool-vdev-pill')).toHaveTextContent('DEGRADED');
	});

	it('carries zpool’s status paragraph in the tooltip', () => {
		render(
			<PoolTimelinePanel {...base} drives={[disk()]} health="DEGRADED" statusText="One or more devices are faulted." />,
		);
		expect(screen.getByTestId('pool-vdev-pill')).toHaveAttribute(
			'title',
			'zpool: DEGRADED — One or more devices are faulted.',
		);
	});

	// The Unknown bucket is not a pool. There is no pool-level state to report,
	// and claiming one would state a relationship that does not exist.
	it('reports nothing for the non-pool bucket', () => {
		render(<PoolTimelinePanel {...base} drives={[disk()]} health="DEGRADED" isPool={false} />);
		expect(screen.queryByTestId('pool-vdev-pill')).toBeNull();
	});

	// A faulted member must still stand out inside a degraded pool — if drives
	// inherited the pool state, every row would go red and the one that actually
	// failed would stop being findable.
	it('grades members from their own leaf state, not the pool rollup', () => {
		render(
			<PoolTimelinePanel
				{...base}
				drives={[
					disk({ vdev_state: 'FAULTED', vdev_note: 'too many errors', vdev_read: 86, vdev_cksum: 23 }),
					disk({ id: 2, serial: 'S-B', label: 'tank-2', vdev_state: 'ONLINE' }),
				]}
				health="DEGRADED"
			/>,
		);
		const pills = screen.getAllByTestId('pool-drive-vdev');
		expect(pills).toHaveLength(1);
		expect(pills[0]).toHaveTextContent('FAULTED');
		expect(pills[0]).toHaveAttribute('title', 'zpool: FAULTED — too many errors — read 86 · write 0 · cksum 23');
	});
});
