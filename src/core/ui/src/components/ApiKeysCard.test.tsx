import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import { ApiKeysCard } from './ApiKeysCard';
import type { ApiKey } from '../api';

// Mock the API so we can assert the card's create/list/revoke wiring.
const { getApiKeys, createApiKey, deleteApiKey } = vi.hoisted(() => ({
	getApiKeys: vi.fn(),
	createApiKey: vi.fn(),
	deleteApiKey: vi.fn(),
}));
vi.mock('../api', () => ({ api: { getApiKeys, createApiKey, deleteApiKey } }));

const KEY: ApiKey = {
	id: 1,
	name: 'backup',
	access: 'read',
	prefix: 'sw_abc1234',
	created_at: 1_700_000_000,
	last_used_at: null,
};

beforeEach(() => {
	getApiKeys.mockReset().mockResolvedValue([]);
	createApiKey.mockReset();
	deleteApiKey.mockReset().mockResolvedValue({ ok: true });
});

describe('ApiKeysCard', () => {
	test('lists existing keys with their prefix and never-used marker', async () => {
		getApiKeys.mockResolvedValue([KEY]);
		render(<ApiKeysCard />);
		expect(await screen.findByText('backup')).toBeInTheDocument();
		expect(screen.getByText(/sw_abc1234…/)).toBeInTheDocument();
		expect(screen.getByText(/last used never/)).toBeInTheDocument();
	});

	test('shows an empty state when there are no keys', async () => {
		render(<ApiKeysCard />);
		expect(await screen.findByText('No API keys yet.')).toBeInTheDocument();
	});

	test('generating a key reveals the one-time token and refreshes the list', async () => {
		createApiKey.mockResolvedValue({ ...KEY, id: 2, name: 'ci', token: 'sw_PLAINTEXT_ONCE' });
		render(<ApiKeysCard />);
		await screen.findByText('No API keys yet.');

		fireEvent.change(screen.getByPlaceholderText(/Key name/), { target: { value: 'ci' } });
		fireEvent.click(screen.getByText('Generate key'));

		await waitFor(() => expect(createApiKey).toHaveBeenCalledWith('ci', 'read'));
		const field = (await screen.findByDisplayValue('sw_PLAINTEXT_ONCE')) as HTMLInputElement;
		expect(field.readOnly).toBe(true);
		// List reloads after creation (initial load + post-create load).
		expect(getApiKeys).toHaveBeenCalledTimes(2);
	});

	test('revoking requires a confirm click before calling the API', async () => {
		getApiKeys.mockResolvedValue([KEY]);
		render(<ApiKeysCard />);
		fireEvent.click(await screen.findByText('Revoke'));
		expect(deleteApiKey).not.toHaveBeenCalled();

		fireEvent.click(screen.getByText('Confirm'));
		await waitFor(() => expect(deleteApiKey).toHaveBeenCalledWith(1));
	});

	test('a failed load can be retried', async () => {
		getApiKeys.mockRejectedValueOnce(new Error('offline')).mockResolvedValue([KEY]);
		render(<ApiKeysCard />);
		expect(await screen.findByRole('alert')).toHaveTextContent('Could not load API keys');
		fireEvent.click(screen.getByText('Retry'));
		expect(await screen.findByText('backup')).toBeInTheDocument();
	});

	test('generate is disabled until a name is entered', async () => {
		render(<ApiKeysCard />);
		await screen.findByText('No API keys yet.');
		const btn = screen.getByText('Generate key') as HTMLButtonElement;
		expect(btn.disabled).toBe(true);
		fireEvent.change(screen.getByPlaceholderText(/Key name/), { target: { value: 'x' } });
		expect(btn.disabled).toBe(false);
	});

	test('each key says whether it may write, and a write key is asked for explicitly (#496)', async () => {
		getApiKeys.mockResolvedValue([KEY, { ...KEY, id: 2, name: 'ops', access: 'write' }]);
		createApiKey.mockResolvedValue({ ...KEY, id: 3, name: 'ci', access: 'write', token: 'sw_ONCE' });
		render(<ApiKeysCard />);
		expect(await screen.findByText('read-only')).toBeInTheDocument();
		expect(screen.getByText('read & write')).toBeInTheDocument();

		fireEvent.change(screen.getByPlaceholderText(/Key name/), { target: { value: 'ci' } });
		fireEvent.click(screen.getByLabelText('Allow writes'));
		fireEvent.click(screen.getByRole('button', { name: /Generate key/i }));
		await waitFor(() => expect(createApiKey).toHaveBeenCalledWith('ci', 'write'));
	});
});
