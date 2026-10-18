import { render, screen } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import type { Alert } from '../../api';
import { useStore } from '../../store';
import { DiskAlertIcon } from './DiskAlertIcon';

const mk = (o: Partial<Alert> & { id: number }): Alert => ({
	key: `r:${o.id}`,
	rule: 'r',
	severity: 'warn',
	title: 'Not sleeping like its pool-mates',
	detail: 'No standby in 48h; pool-mates slept 6 and 7 times. Set to Always On, pool-mates 30 min.',
	context: null,
	surface: 'inline',
	disk_id: 3,
	raised_at: 0,
	updated_at: 0,
	acked_at: null,
	cleared_at: null,
	...o,
});

beforeEach(() => useStore.getState().setAlerts([]));

test('carries the inline alert for its drive in the tooltip', () => {
	useStore.getState().setAlerts([mk({ id: 1 })]);
	render(<DiskAlertIcon diskId={3} />);
	const icon = screen.getByTestId('disk-alert-icon');
	expect(icon.getAttribute('title')).toBe(
		'Not sleeping like its pool-mates\nNo standby in 48h; pool-mates slept 6 and 7 times. Set to Always On, pool-mates 30 min.',
	);
});

test('renders nothing for another drive, or for a global alert about this one', () => {
	useStore.getState().setAlerts([mk({ id: 1, disk_id: 4 }), mk({ id: 2, surface: 'global' })]);
	render(<DiskAlertIcon diskId={3} />);
	expect(screen.queryByTestId('disk-alert-icon')).toBeNull();
});
