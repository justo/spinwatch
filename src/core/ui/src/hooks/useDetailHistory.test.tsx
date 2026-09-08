import { describe, test, expect, beforeEach } from 'vitest';
import { render, screen, act, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Routes, Route, useNavigate, useLocation } from 'react-router';
import { useDetailHistory } from './useDetailHistory';
import { useStore } from '../store';
import type { SessionSpan } from '../components/timeline/lib/processSelection';

const span = (): SessionSpan => ({
	count: 1,
	startedAt: 1_770_000_000_000,
	endedAt: 1_770_000_600_000,
	activeSeconds: 240,
	readCount: 18,
	writeCount: 2,
	wokeDisk: false,
	pool: 'tank',
	dataset: 'tank/apps',
});

function Harness() {
	useDetailHistory();
	const navigate = useNavigate();
	const { pathname } = useLocation();
	return (
		<>
			<button type="button" data-testid="back" onClick={() => navigate(-1)}>
				back
			</button>
			<button type="button" data-testid="forward" onClick={() => navigate(1)}>
				forward
			</button>
			<button type="button" data-testid="to-drives" onClick={() => navigate('/drives')}>
				drives
			</button>
			<span data-testid="path">{pathname}</span>
		</>
	);
}

function mount() {
	render(
		<MemoryRouter initialEntries={['/timeline']}>
			<Routes>
				<Route path="*" element={<Harness />} />
			</Routes>
		</MemoryRouter>,
	);
}

const openBar = (id = 1) => act(() => useStore.getState().openIdentity(id, { session: span() }));
const detail = () => useStore.getState().selectedDetail;

beforeEach(() => {
	act(() => useStore.getState().closeIdentity());
});

describe('useDetailHistory', () => {
	test('Back undoes the open', async () => {
		mount();
		openBar();
		await waitFor(() => expect(detail()).not.toBeNull());

		await userEvent.click(screen.getByTestId('back'));
		await waitFor(() => expect(detail()).toBeNull());
	});

	test('Forward redoes it, run and all, with the selection intact', async () => {
		mount();
		openBar(7);
		await waitFor(() => expect(detail()).not.toBeNull());

		await userEvent.click(screen.getByTestId('back'));
		await waitFor(() => expect(detail()).toBeNull());

		await userEvent.click(screen.getByTestId('forward'));
		// The run's figures came off a timeline bar, so a restored entry that lost
		// them would reopen the panel showing the wrong scale.
		await waitFor(() => expect(detail()).toMatchObject({ kind: 'identity', id: 7 }));
		expect(useStore.getState().detailView).toBe('event');
		const sel = detail();
		expect(sel?.kind === 'identity' ? sel.session?.readCount : null).toBe(18);
	});

	test('Back steps between the two views before closing the panel', async () => {
		mount();
		openBar();
		await waitFor(() => expect(useStore.getState().detailView).toBe('event'));

		act(() => useStore.getState().setDetailView('all'));
		await waitFor(() => expect(useStore.getState().detailView).toBe('all'));

		await userEvent.click(screen.getByTestId('back'));
		await waitFor(() => expect(useStore.getState().detailView).toBe('event'));
		expect(detail()).not.toBeNull();

		await userEvent.click(screen.getByTestId('back'));
		await waitFor(() => expect(detail()).toBeNull());
	});

	test('closing rewinds every panel step, so Back leaves the page', async () => {
		// Otherwise the × would push a third entry and Back would reopen what the
		// user had just dismissed.
		mount();
		openBar();
		await waitFor(() => expect(detail()).not.toBeNull());
		act(() => useStore.getState().setDetailView('all'));
		await waitFor(() => expect(useStore.getState().detailView).toBe('all'));

		act(() => useStore.getState().closeIdentity());
		await waitFor(() => expect(detail()).toBeNull());

		await userEvent.click(screen.getByTestId('forward'));
		// Forward is still available — the close rewound rather than replacing.
		await waitFor(() => expect(detail()).not.toBeNull());
	});

	test('navigating to another page closes the panel', async () => {
		mount();
		openBar();
		await waitFor(() => expect(detail()).not.toBeNull());

		await userEvent.click(screen.getByTestId('to-drives'));
		await waitFor(() => expect(screen.getByTestId('path')).toHaveTextContent('/drives'));
		expect(detail()).toBeNull();
	});
});
