import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { SleepDriveButton } from './SleepDriveButton';

const sleepDrive = vi.fn();
vi.mock('../../api', () => ({ api: { sleepDrive: (id: number) => sleepDrive(id) } }));

describe('SleepDriveButton', () => {
	beforeEach(() => {
		sleepDrive.mockReset().mockResolvedValue({ ok: true });
	});
	afterEach(() => vi.useRealTimers());

	it('does not call the API until the action is confirmed', () => {
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		expect(sleepDrive).not.toHaveBeenCalled();
		expect(screen.getByText('Sleep disk?')).toBeInTheDocument();
	});

	it('parks the drive once confirmed', async () => {
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		fireEvent.click(screen.getByRole('button', { name: 'Confirm sleep disk' }));
		await waitFor(() => expect(sleepDrive).toHaveBeenCalledWith(3));
		expect(sleepDrive).toHaveBeenCalledTimes(1);
	});

	it('parks every member when given a pool', async () => {
		render(<SleepDriveButton diskIds={[1, 2, 4]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep pool' }));
		fireEvent.click(screen.getByRole('button', { name: 'Confirm sleep pool' }));
		await waitFor(() => expect(sleepDrive).toHaveBeenCalledTimes(3));
		expect(sleepDrive.mock.calls.map(c => c[0]).sort()).toEqual([1, 2, 4]);
	});

	it('cancelling leaves the drive alone', () => {
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
		expect(sleepDrive).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Sleep disk' })).toBeInTheDocument();
	});

	it('Escape cancels the confirm', () => {
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		fireEvent.keyDown(document, { key: 'Escape' });
		expect(sleepDrive).not.toHaveBeenCalled();
		expect(screen.getByRole('button', { name: 'Sleep disk' })).toBeInTheDocument();
	});

	it('surfaces a failure instead of reporting success', async () => {
		sleepDrive.mockRejectedValue(new Error('probe unreachable'));
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		fireEvent.click(screen.getByRole('button', { name: 'Confirm sleep disk' }));
		await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Failed'));
	});

	it('returns to idle after the result window', async () => {
		vi.useFakeTimers({ shouldAdvanceTime: true });
		render(<SleepDriveButton diskIds={[3]} />);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		fireEvent.click(screen.getByRole('button', { name: 'Confirm sleep disk' }));
		await waitFor(() => expect(screen.getByRole('status')).toHaveTextContent('Sleeping'));
		await vi.advanceTimersByTimeAsync(3100);
		await waitFor(() => expect(screen.getByRole('button', { name: 'Sleep disk' })).toBeInTheDocument());
	});

	it('does not bubble the click into the row toggle', () => {
		const rowClick = vi.fn();
		render(
			// biome-ignore lint/a11y/useKeyWithClickEvents: stand-in for the expandable row
			<div onClick={rowClick}>
				<SleepDriveButton diskIds={[3]} />
			</div>,
		);
		fireEvent.click(screen.getByRole('button', { name: 'Sleep disk' }));
		expect(rowClick).not.toHaveBeenCalled();
	});
});
