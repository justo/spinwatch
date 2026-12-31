import { it, expect } from 'vitest';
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

it('shows the power state without a ZFS label or tooltip', () => {
	render(<TimelinePanelHeader {...base} vdevState="FAULTED" />);
	expect(screen.getByText('active')).toBeInTheDocument();
	expect(screen.queryByText(/FAULTED/)).toBeNull();
	expect(screen.queryByTitle(/FAULTED/)).toBeNull();
});
