import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, fireEvent, render, renderHook, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import App from '../App';
import { AuthProvider, useAuth } from '../hooks/useAuth';
import { api, auth, AUTH_EXPIRED_EVENT } from '../api';
import { useStore } from '../store';
import Dashboard from './Dashboard';
import Debug from './Debug';
import Timeline from './Timeline';

const initial = useStore.getState();
const stats = {
	drives_spinning: 0,
	drives_low_power: 0,
	drives_sleeping: 0,
	wakes_24h: 5,
	wakes_7d: 8,
	wakes_30d: 10,
	top_waker_7d: null,
};

beforeEach(() => {
	useStore.setState(initial);
	vi.spyOn(api, 'getStats').mockResolvedValue(stats);
	vi.spyOn(api, 'getPools').mockResolvedValue([]);
	vi.spyOn(api, 'getAlerts').mockResolvedValue({ alerts: [], counts: { total: 0, unacked: 0 } });
});

afterEach(() => {
	vi.restoreAllMocks();
	useStore.setState(initial);
});

test.each([
	['dashboard', Dashboard],
	['timeline', Timeline],
])('%s offers retry after the shared drive read fails', async (_name, Page) => {
	vi.spyOn(api, 'getDisks').mockRejectedValueOnce(new Error('offline')).mockResolvedValue([]);
	render(
		<MemoryRouter>
			<Page />
		</MemoryRouter>,
	);
	const error = await screen.findByText('Could not load drives.');
	expect(error).toHaveAttribute('role', 'alert');
	expect(screen.queryByText('Waiting for drives…')).toBeNull();
	fireEvent.click(within(error.parentElement!).getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('Waiting for drives…')).toBeInTheDocument();
});

test('a failed dashboard poll reports the action and retains the last statistics', async () => {
	vi.spyOn(api, 'getDisks').mockResolvedValue([]);
	vi.mocked(api.getStats).mockResolvedValueOnce(stats).mockRejectedValueOnce(new Error('offline'));
	render(
		<MemoryRouter>
			<Dashboard />
		</MemoryRouter>,
	);
	expect(await screen.findByText('5', { exact: true })).toBeInTheDocument();
	const poll = screen.getByRole('button', { name: /poll now/i });
	await waitFor(() => expect(poll).toBeEnabled());
	fireEvent.click(poll);
	expect(await screen.findByText(/Poll now failed/)).toHaveAttribute('role', 'alert');
	expect(screen.getByText(/Showing last loaded data/)).toBeInTheDocument();
	expect(screen.getByText('5', { exact: true })).toBeInTheDocument();
});

test('debug offers retry after the tables fail to load', async () => {
	vi.stubGlobal(
		'EventSource',
		class {
			addEventListener() {}
			removeEventListener() {}
			close() {}
		},
	);
	vi.spyOn(api, 'getDebug').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({});
	render(<Debug />);
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not load debug data');
	expect(screen.queryByText('Raw tables')).toBeNull();
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByText('Raw tables')).toBeInTheDocument();
});

test('401 uses the existing session-expiry event', async () => {
	const expired = vi.fn();
	window.addEventListener(AUTH_EXPIRED_EVENT, expired);
	try {
		const fetch = vi.mocked(globalThis.fetch);
		fetch.mockResolvedValueOnce(new Response(null, { status: 500 }));
		await expect(auth.logout()).rejects.toThrow('500');
		expect(expired).not.toHaveBeenCalled();
		fetch.mockResolvedValueOnce(new Response(null, { status: 401 }));
		await expect(api.getDebug()).rejects.toThrow('Your session expired');
		expect(expired).toHaveBeenCalledOnce();
	} finally {
		window.removeEventListener(AUTH_EXPIRED_EVENT, expired);
	}
});

test('startup offers retry when sign-in status cannot be read', async () => {
	vi.spyOn(auth, 'status').mockRejectedValueOnce(new Error('offline')).mockResolvedValue({
		setup_required: false,
		authenticated: false,
		user: null,
	});
	render(<App />);
	expect(await screen.findByRole('alert')).toHaveTextContent('Could not check sign-in status');
	fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
	expect(await screen.findByRole('button', { name: 'Sign in' })).toBeInTheDocument();
});

test('a failed server sign-out locks the tab and reports the failure', async () => {
	vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: true, user: 'demo' });
	vi.spyOn(auth, 'logout').mockRejectedValue(new Error('offline'));
	const { result } = renderHook(useAuth, { wrapper: AuthProvider });
	await waitFor(() => expect(result.current.status?.authenticated).toBe(true));
	await act(() => result.current.logout());
	expect(result.current.status?.authenticated).toBe(false);
	expect(result.current.logoutFailed).toBe(true);
});

test.each([
	[401, 'Invalid username or password.'],
	[500, 'Could not sign in. Try again.'],
])('a %i sign-in response is reported as "%s"', async (status, message) => {
	vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: false, user: null });
	vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response(null, { status }));
	render(<App />);
	fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'demo' } });
	fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
	fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
	expect(await screen.findByRole('alert')).toHaveTextContent(message);
});

test('a sign-in lockout keeps the server reason', async () => {
	vi.spyOn(auth, 'status').mockResolvedValue({ setup_required: false, authenticated: false, user: null });
	vi.mocked(globalThis.fetch).mockResolvedValueOnce(
		new Response(JSON.stringify({ error: 'too many login attempts, try again later' }), { status: 429 }),
	);
	render(<App />);
	fireEvent.change(await screen.findByLabelText('Username'), { target: { value: 'demo' } });
	fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'wrong' } });
	fireEvent.click(screen.getByRole('button', { name: 'Sign in' }));
	expect(await screen.findByRole('alert')).toHaveTextContent('too many login attempts, try again later');
});
