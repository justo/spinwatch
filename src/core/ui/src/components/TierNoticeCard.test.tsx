import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { TierNoticeCard } from './TierNoticeCard';
import { api } from '../api';
import type { TierNotice } from '../api';

const notice: TierNotice = {
	since: 0,
	empty: false,
	disks: [
		{
			diskId: 1,
			label: null,
			device: 'sda',
			model: 'FOOBAR1000',
			changes: [{ rawState: 'STANDBY_Y', from: 'sleep', to: 'low_power', readings: 1204 }],
		},
		{
			diskId: 2,
			label: 'bay 2',
			device: 'sdb',
			model: 'FOOBAR1000',
			changes: [{ rawState: 'STANDBY_Y', from: 'sleep', to: 'low_power', readings: 1 }],
		},
	],
};

beforeEach(() => {
	vi.restoreAllMocks();
});

describe('TierNoticeCard', () => {
	test.each([
		['nothing moved', { since: 0, empty: true, disks: [] }],
		['an array', []],
		['null', null],
		['a disk without changes', { disks: [{ diskId: 1 }] }],
	])('renders nothing for %s', async (_what, body) => {
		vi.spyOn(api, 'getTierNotice').mockResolvedValue(body as unknown as TierNotice);
		const { container } = render(<TierNoticeCard />);
		await waitFor(() => expect(api.getTierNotice).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	test('renders nothing when the request fails', async () => {
		vi.spyOn(api, 'getTierNotice').mockRejectedValue(new Error('offline'));
		const { container } = render(<TierNoticeCard />);
		await waitFor(() => expect(api.getTierNotice).toHaveBeenCalled());
		expect(container).toBeEmptyDOMElement();
	});

	test('names each drive, what moved and how many readings', async () => {
		vi.spyOn(api, 'getTierNotice').mockResolvedValue(notice);
		render(<TierNoticeCard />);
		expect(await screen.findByText(/2 drives had power states reclassified/)).toBeInTheDocument();
		const lines = screen.getAllByRole('listitem').map(li => li.textContent);
		expect(lines).toEqual([
			'sda · STANDBY_Y: asleep → low power (1,204 readings)',
			'bay 2 · STANDBY_Y: asleep → low power (1 reading)',
		]);
	});

	test('dismissing hides the card and tells the server', async () => {
		vi.spyOn(api, 'getTierNotice').mockResolvedValue(notice);
		const dismiss = vi.spyOn(api, 'dismissTierNotice').mockResolvedValue({ ok: true });
		const { container } = render(<TierNoticeCard />);
		await userEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
		expect(dismiss).toHaveBeenCalled();
		expect(container).toBeEmptyDOMElement();
	});
});

test('a failed dismissal keeps the drive database notice visible and allows retry', async () => {
	vi.spyOn(api, 'getTierNotice').mockResolvedValue(notice);
	vi.spyOn(api, 'dismissTierNotice').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({ ok: true });
	const { container } = render(<TierNoticeCard />);
	const button = await screen.findByRole('button', { name: 'Dismiss' });
	await userEvent.click(button);
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not dismiss the drive database notice');
	expect(screen.getByText(/2 drives had power states reclassified/)).toBeInTheDocument();
	await userEvent.click(button);
	await waitFor(() => expect(container).toBeEmptyDOMElement());
});
