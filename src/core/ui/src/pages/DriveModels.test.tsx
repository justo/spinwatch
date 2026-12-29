import { act, render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { api } from '../api';
import { modelPath } from '../components/drives/profile';
import { useStore } from '../store';
import { makeDisk } from '../test/diskFixture';
import { GENERIC_PROFILE } from '../test/profileFixture';
import DriveModels from './DriveModels';

const show = (at = '/models') =>
	render(
		<MemoryRouter initialEntries={[at]}>
			<DriveModels />
		</MemoryRouter>,
	);

beforeEach(() => {
	useStore.setState({ drives: {}, lastUpdated: null, drivesError: null, drivesPending: false });
	vi.spyOn(api, 'getDriveSettings').mockResolvedValue({ drives: [], locked: null });
	vi.spyOn(api, 'getWattEstimates').mockResolvedValue({ 'EXAMPLE-1': { IDLE_C: { watts: 3.94, basis: 'x' } } });
});
afterEach(() => vi.restoreAllMocks());

test('groups drives into one entry per model, unknown models last', () => {
	useStore
		.getState()
		.setDrives([
			makeDisk({ id: 1, model: null, label: 'mystery', profile: GENERIC_PROFILE }),
			makeDisk({ id: 2, model: 'UNLISTED-9', profile: GENERIC_PROFILE }),
			makeDisk({ id: 3, label: 'tank-10' }),
			makeDisk({ id: 4, label: 'tank-2' }),
		]);
	show();
	expect(screen.getAllByRole('heading', { level: 2 }).map(h => h.textContent)).toEqual([
		'Example NAS',
		'UNLISTED-9',
		'Model not reported',
	]);
	expect(screen.getAllByRole('link').map(a => a.textContent)).toEqual(['tank-2', 'tank-10', 'sda', 'mystery']);
});

test('a link to a model scrolls to its entry once the drives load', () => {
	const scrolled: string[] = [];
	vi.spyOn(Element.prototype, 'scrollIntoView').mockImplementation(function (this: Element) {
		scrolled.push(this.id);
	});
	show(modelPath('WDC WD80/X'));
	expect(scrolled).toEqual([]);
	act(() => useStore.getState().setDrives([makeDisk(), makeDisk({ id: 2, model: 'WDC WD80/X' })]));
	expect(scrolled).toEqual(['model-wdc-wd80-x']);
});

test('each model gets its own wattage estimates, and a failure to load them is said', async () => {
	useStore.getState().setDrives([makeDisk(), makeDisk({ id: 2, model: 'OTHER-1' })]);
	const { unmount } = show();
	expect(await screen.findAllByText('~3.9 W')).toHaveLength(1);
	unmount();
	vi.mocked(api.getWattEstimates).mockRejectedValue(new Error('x'));
	show();
	expect(await screen.findByText('Could not load wattage estimates.')).toBeInTheDocument();
	expect(screen.getAllByRole('region')).toHaveLength(2);
});

test('refreshes estimates only when the models change', async () => {
	useStore.getState().setDrives([makeDisk()]);
	show();
	await screen.findByText('~3.9 W');
	act(() => useStore.getState().updateDrive({ id: 1, current_raw_state: 'ACTIVE' }));
	expect(api.getWattEstimates).toHaveBeenCalledTimes(1);
	vi.mocked(api.getWattEstimates).mockResolvedValue({ OTHER: { IDLE_C: { watts: 3.2, basis: 'x' } } });
	act(() => useStore.getState().setDrives([makeDisk({ model: 'OTHER' })]));
	expect(await screen.findByText('~3.2 W')).toBeInTheDocument();
	expect(api.getWattEstimates).toHaveBeenCalledTimes(2);
});

test('loading, failure and no drives each say which', () => {
	show();
	expect(screen.getByText('Loading…')).toBeInTheDocument();
	act(() => useStore.setState({ drivesError: 'x' }));
	expect(screen.getByRole('alert')).toHaveTextContent('Could not load drives.');
	act(() => useStore.getState().setDrives([]));
	expect(screen.getByText('No monitored drives yet.')).toBeInTheDocument();
});
