import { afterEach, beforeEach, describe, expect, test, vi, type MockInstance } from 'vitest';
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router';
import type { ChangeMarker } from '@spinwatch/shared';
import ChangeMarkers from './ChangeMarkers';
import { api } from '../api';
import { improvementComparison, FIXTURE_AT } from '../components/changes/fixtures';
import { fromLocalInput, toLocalInput } from '../components/changes/ChangeMarkerForm';

const marker = (p: Partial<ChangeMarker>): ChangeMarker => ({
	id: 1,
	at: FIXTURE_AT,
	kind: 'hdd_standby_changed',
	source: 'detected',
	scope: { type: 'drive', disk_id: 4, pool: 'backup' },
	label: 'HDD Standby 10 min → 30 min',
	detail: null,
	created_at: FIXTURE_AT,
	...p,
});

function page(path = '/markers') {
	return render(
		<MemoryRouter initialEntries={[path]}>
			<Routes>
				<Route path="/markers" element={<ChangeMarkers />} />
				<Route path="/markers/:id" element={<ChangeMarkers />} />
			</Routes>
		</MemoryRouter>,
	);
}

beforeEach(() => {
	vi.restoreAllMocks();
});
afterEach(() => {
	vi.useRealTimers();
});

describe('Change markers page', () => {
	test('lists markers newest first, with their source, and only an operator marker can be deleted', async () => {
		vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([
			marker({}),
			marker({ id: 2, at: FIXTURE_AT + 100, kind: 'operator', source: 'operator', label: 'Moved a dataset' }),
		]);
		page();
		await waitFor(() => expect(screen.getByText('Moved a dataset')).toBeInTheDocument());
		const labels = [...document.querySelectorAll('.sw-cmk-label')].map(e => e.textContent);
		expect(labels).toEqual(['Moved a dataset', 'HDD Standby 10 min → 30 min']);
		expect(screen.getByText('detected')).toBeInTheDocument();
		expect(screen.getAllByRole('button', { name: /Delete marker/ })).toHaveLength(1);
	});

	test('the X asks before deleting, and Cancel keeps the marker', async () => {
		HTMLDialogElement.prototype.showModal = vi.fn(function (this: HTMLDialogElement) {
			this.open = true;
		});
		vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([
			marker({ id: 2, kind: 'operator', source: 'operator', label: 'Moved a dataset' }),
		]);
		const del = vi.spyOn(api, 'deleteChangeMarker').mockResolvedValue(undefined);
		page();
		fireEvent.click(await screen.findByRole('button', { name: 'Delete marker Moved a dataset' }));
		const dialog = document.querySelector('dialog') as HTMLElement;
		expect(dialog).toHaveTextContent('Delete this marker?');
		expect(del).not.toHaveBeenCalled();
		fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
		expect(del).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Delete marker Moved a dataset' }));
		fireEvent.click(within(document.querySelector('dialog') as HTMLElement).getByRole('button', { name: 'Delete' }));
		await waitFor(() => expect(del).toHaveBeenCalledWith(2));
	});

	test('opens the before/after for the marker in the URL', async () => {
		vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([marker({ id: 2 })]);
		const cmp = vi.spyOn(api, 'getChangeComparison').mockResolvedValue(improvementComparison());
		page('/markers/2');
		await waitFor(() => expect(screen.getByTestId('change-comparison')).toBeInTheDocument());
		expect(cmp).toHaveBeenCalledWith(2, undefined, expect.anything());
	});

	test('lists app versions separately and links them to their comparisons', async () => {
		vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([
			marker({}),
			marker({ id: 2, kind: 'app_version_changed', scope: { type: 'system' }, label: 'SpinWatch 1.0.0 → 1.1.0' }),
		]);
		page();
		const versions = await screen.findByRole('region', { name: 'App version changes' });
		expect(within(versions).getByRole('link', { name: /SpinWatch 1.0.0 → 1.1.0/ })).toHaveAttribute(
			'href',
			'/markers/2',
		);
		expect(screen.getByRole('region', { name: 'Markers' })).not.toHaveTextContent('SpinWatch 1.0.0');
		expect(within(versions).queryByRole('button', { name: /Delete marker/ })).toBeNull();
	});

	test('marks a change and opens it', async () => {
		vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([]);
		vi.spyOn(api, 'getChangeComparison').mockResolvedValue(improvementComparison());
		const create = vi
			.spyOn(api, 'createChangeMarker')
			.mockResolvedValue(marker({ id: 9, kind: 'operator', source: 'operator' }));
		page();
		await waitFor(() => expect(screen.getByText(/No changes yet/)).toBeInTheDocument());
		fireEvent.change(screen.getByPlaceholderText(/Moved the app dataset/), { target: { value: ' Swapped a cable ' } });
		fireEvent.change(screen.getByLabelText('When'), { target: { value: toLocalInput(FIXTURE_AT) } });
		fireEvent.click(screen.getByRole('button', { name: 'Add marker' }));
		await waitFor(() => expect(create).toHaveBeenCalled());
		expect(create.mock.calls[0]![0]).toEqual({
			at: Math.floor(FIXTURE_AT / 60) * 60,
			label: 'Swapped a cable',
			scope: { type: 'system' },
		});
		await waitFor(() => expect(screen.getByTestId('change-comparison')).toBeInTheDocument());
	});

	describe('the time of a new marker', () => {
		const MINUTE = Math.floor(FIXTURE_AT / 60) * 60;
		const when = () => screen.getByLabelText<HTMLInputElement>('When').value;
		const flush = () => act(() => vi.advanceTimersByTimeAsync(0));
		async function add(label: string) {
			fireEvent.change(screen.getByPlaceholderText(/Moved the app dataset/), { target: { value: label } });
			fireEvent.click(screen.getByRole('button', { name: 'Add marker' }));
			await flush();
		}
		let create: MockInstance<typeof api.createChangeMarker>;
		beforeEach(async () => {
			vi.useFakeTimers({ now: MINUTE * 1000 });
			vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([]);
			vi.spyOn(api, 'getChangeComparison').mockResolvedValue(improvementComparison());
			create = vi
				.spyOn(api, 'createChangeMarker')
				.mockResolvedValue(marker({ id: 9, kind: 'operator', source: 'operator' }));
			page();
			await flush();
		});

		test('follows the clock, so a later marker on the same page gets a later time', async () => {
			await add('First');
			await act(() => vi.advanceTimersByTimeAsync(600_000));
			expect(when()).toBe(toLocalInput(MINUTE + 600));
			await add('Second');
			expect(create.mock.calls.map(c => c[0].at)).toEqual([MINUTE, MINUTE + 600]);
		});

		test('uses the current time when a background tab has not ticked', async () => {
			vi.setSystemTime((MINUTE + 600) * 1000);
			await add('Back on this tab');
			expect(create.mock.calls[0]![0].at).toBe(MINUTE + 600);
		});

		test('keeps a picked time, then returns to the clock once the marker is added', async () => {
			fireEvent.change(screen.getByLabelText('When'), { target: { value: toLocalInput(MINUTE - 3600) } });
			await act(() => vi.advanceTimersByTimeAsync(120_000));
			expect(when()).toBe(toLocalInput(MINUTE - 3600));
			await add('An hour ago');
			expect(create.mock.calls[0]![0].at).toBe(MINUTE - 3600);
			expect(when()).toBe(toLocalInput(MINUTE + 120));
		});

		test('keeps a label and time entered while the last marker was saving', async () => {
			let saved = (_: ChangeMarker) => {};
			create.mockReturnValueOnce(new Promise(resolve => (saved = resolve)));
			await add('First');
			const label = screen.getByPlaceholderText<HTMLInputElement>(/Moved the app dataset/);
			fireEvent.change(label, { target: { value: 'Second' } });
			fireEvent.change(screen.getByLabelText('When'), { target: { value: toLocalInput(MINUTE - 3600) } });
			saved(marker({ id: 9, kind: 'operator', source: 'operator' }));
			await flush();
			expect(label.value).toBe('Second');
			expect(when()).toBe(toLocalInput(MINUTE - 3600));
		});

		test('uses the real time in the hour that repeats when clocks go back', async () => {
			vi.stubEnv('TZ', 'America/New_York');
			try {
				const secondPass = Date.UTC(2026, 10, 1, 6, 30) / 1000;
				vi.setSystemTime(secondPass * 1000);
				expect(new Date().getTimezoneOffset()).toBe(300);
				await add('After the clocks changed');
				expect(create.mock.calls[0]![0].at).toBe(secondPass);
			} finally {
				vi.unstubAllEnvs();
			}
		});
	});

	test('the time field round-trips local time to the minute', () => {
		expect(fromLocalInput(toLocalInput(FIXTURE_AT))).toBe(Math.floor(FIXTURE_AT / 60) * 60);
		expect(fromLocalInput('')).toBeNull();
	});
});

test('shows a failed marker list and retries it', async () => {
	vi.spyOn(api, 'getChangeMarkers')
		.mockRejectedValueOnce(new Error('offline'))
		.mockResolvedValue([marker({})]);
	page();
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load change markers');
	expect(screen.queryByText(/No changes yet/)).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('HDD Standby 10 min → 30 min')).toBeInTheDocument();
});

test('retries a failed before and after comparison', async () => {
	vi.spyOn(api, 'getChangeMarkers').mockResolvedValue([marker({})]);
	const comparison = vi
		.spyOn(api, 'getChangeComparison')
		.mockRejectedValueOnce(new Error('offline'))
		.mockResolvedValue(improvementComparison());
	page('/markers/1');
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load the comparison');
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	await waitFor(() => expect(screen.queryByRole('alert')).toBeNull());
	expect(comparison).toHaveBeenCalledTimes(2);
});
