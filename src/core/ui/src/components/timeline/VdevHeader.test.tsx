import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { TimelinePanelHeader } from './TimelinePanelHeader';

const base = {
	dev: '/dev/sda',
	pool: 'pool2',
	model: 'Some Model',
	size: '4 TB',
	currentState: 'active' as const,
	asleepPct: 40,
	wakes: 3,
};

describe('TimelinePanelHeader vdev state (#209)', () => {
	it('says nothing for a healthy drive', () => {
		render(<TimelinePanelHeader {...base} vdevState="ONLINE" />);
		expect(screen.queryByTestId('vdev-pill')).toBeNull();
	});

	it('says nothing when there is no reading at all', () => {
		render(<TimelinePanelHeader {...base} />);
		expect(screen.queryByTestId('vdev-pill')).toBeNull();
	});

	// The raw string, not a friendlier synonym: FAULTED is what the user will
	// meet again in `zpool status`, in TrueNAS, and in every answer they find.
	it('shows the raw zpool state verbatim', () => {
		render(<TimelinePanelHeader {...base} vdevState="FAULTED" />);
		expect(screen.getByTestId('vdev-pill')).toHaveTextContent('FAULTED');
	});

	it('carries zpool’s reason in the tooltip', () => {
		render(<TimelinePanelHeader {...base} vdevState="FAULTED" vdevNote="too many errors" />);
		expect(screen.getByTestId('vdev-pill')).toHaveAttribute('title', 'zpool: FAULTED — too many errors');
	});

	it('still renders without a note', () => {
		render(<TimelinePanelHeader {...base} vdevState="DEGRADED" />);
		expect(screen.getByTestId('vdev-pill')).toHaveAttribute('title', 'zpool: DEGRADED');
	});

	// An unrecognised state must surface rather than be silently dropped.
	it('shows a state it does not recognise', () => {
		render(<TimelinePanelHeader {...base} vdevState="SPLIT" />);
		expect(screen.getByTestId('vdev-pill')).toHaveTextContent('SPLIT');
	});
});
