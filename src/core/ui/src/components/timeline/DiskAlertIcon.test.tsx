import { render, screen } from '@testing-library/react';
import { beforeEach, expect, test } from 'vitest';
import type { Alert } from '../../api';
import { useStore } from '../../store';
import { DiskAlertIcon } from './DiskAlertIcon';

const mk = (o: Partial<Alert> & { id: number }): Alert => ({
	key: `r:${o.id}`,
	rule: 'r',
	severity: 'warn',
	title: 'No standby while other pool members enter it',
	detail:
		'No standby in 48h; other pool members entered standby 6 and 7 times. Set to Always On; other pool members 30 min.',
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
		'No standby while other pool members enter it\nNo standby in 48h; other pool members entered standby 6 and 7 times. Set to Always On; other pool members 30 min.',
	);
});

test('renders nothing for another drive, or for a global alert about this one', () => {
	useStore.getState().setAlerts([mk({ id: 1, disk_id: 4 }), mk({ id: 2, surface: 'global' })]);
	render(<DiskAlertIcon diskId={3} />);
	expect(screen.queryByTestId('disk-alert-icon')).toBeNull();
});
