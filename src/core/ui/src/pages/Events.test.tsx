import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Events from './Events';
import { useStore } from '../store';
import { api } from '../api';
import type { WakeEvent, WakeAttribution } from '../api';

function event(p: Partial<WakeEvent> = {}): WakeEvent {
	return {
		id: 1,
		pool: 'tank',
		woken_at: 1_770_000_000,
		disks: [{ disk_id: 1, device: '/dev/sda', label: 'tank-1' }],
		waker_pid: 100,
		waker_process: 'middlewared',
		container_id: null,
		container_name: null,
		container_image: null,
		compose_project: null,
		compose_service: null,
		attribution_source: 'file',
		attribution_confidence: 'high',
		identity_id: 42,
		...p,
	};
}

function attribution(p: Partial<WakeAttribution> = {}): WakeAttribution {
	return {
		id: 10,
		process_name: 'middlewared',
		pid: 100,
		container_id: null,
		container_name: null,
		container_image: null,
		compose_project: null,
		compose_service: null,
		pool: 'tank',
		source: 'file',
		read_count: 1,
		write_count: 0,
		first_event_at: 1_770_000_000,
		last_event_at: 1_770_000_001,
		confidence: 'high',
		raw_process_name: 'asyncio_loop',
		enrichment_source: 'knowledge-base',
		dataset: 'tank/apps',
		detail: null,
		score: 1,
		is_primary: true,
		identity_id: 42,
		...p,
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
	useStore.getState().closeIdentity();
});

describe('Events', () => {
	test('the waker name opens the detail panel', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event()]);
		render(<Events />);

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(useStore.getState().selectedDetail).toEqual({ kind: 'identity', id: 42, siblingCount: 1 });
	});

	test('opening the panel does not also collapse the row', async () => {
		// The row toggles its attributions on click; the panel control sits inside
		// it, so the two interactions have to stay separate.
		vi.spyOn(api, 'getEvents').mockResolvedValue([event()]);
		const attrs = vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		render(<Events />);

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		expect(attrs).not.toHaveBeenCalled();
	});

	test('an identity-less wake leaves the name as plain text', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([
			event({ waker_process: 'ZFS scrub', attribution_source: 'zfs', identity_id: null }),
		]);
		render(<Events />);

		await waitFor(() => expect(screen.getByText('ZFS scrub')).toBeInTheDocument());
		expect(screen.queryByRole('button', { name: 'ZFS scrub' })).not.toBeInTheDocument();
	});

	test('an attribution row opens the panel for its own identity', async () => {
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ waker_process: 'smbd', identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([
			attribution({ id: 11, process_name: 'rclone', identity_id: 77 }),
		]);
		render(<Events />);

		await waitFor(() => expect(screen.getByText('smbd')).toBeInTheDocument());
		await userEvent.click(screen.getByText('smbd'));

		await waitFor(() => expect(screen.getByText('rclone')).toBeInTheDocument());
		await userEvent.click(screen.getByText('rclone'));

		expect(useStore.getState().selectedDetail).toEqual({ kind: 'identity', id: 77, siblingCount: 1 });
	});

	test('the enrichment hint stays a hint rather than growing', async () => {
		// The miniature version of what the panel now does properly (#171) — it
		// points at the panel instead of accumulating fields of its own.
		vi.spyOn(api, 'getEvents').mockResolvedValue([event({ identity_id: null })]);
		vi.spyOn(api, 'getEventAttributions').mockResolvedValue([attribution()]);
		render(<Events />);

		await waitFor(() => expect(screen.getByText('middlewared')).toBeInTheDocument());
		await userEvent.click(screen.getByText('middlewared'));

		await waitFor(() => expect(screen.getByText('← asyncio_loop')).toBeInTheDocument());
	});
});
