import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../../api';
import { StoredWriteKey } from './StoredWriteKey';

beforeEach(() => vi.restoreAllMocks());

describe('StoredWriteKey on Settings', () => {
	test('shows the root warning and deletes the key after one confirm', async () => {
		vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue({ configured: true, username: 'swremedy', updated_at: 1 });
		const del = vi.spyOn(api, 'deleteRemedyWriteKey').mockResolvedValue({ configured: false });
		const { container } = render(<StoredWriteKey />);
		expect(await screen.findByText(/as root on your NAS/)).toBeInTheDocument();
		await userEvent.click(screen.getByRole('button', { name: 'Delete key' }));
		await userEvent.click(screen.getByRole('button', { name: 'Delete it now' }));
		expect(del).toHaveBeenCalledOnce();
		await waitFor(() => expect(container.querySelector('[data-section="stored-write-key"]')).toBeNull());
	});

	test('renders nothing without a key or when it cannot be read', async () => {
		vi.spyOn(api, 'getRemedyWriteKey').mockRejectedValue(new Error('nope'));
		const { container } = render(<StoredWriteKey />);
		await new Promise(r => setTimeout(r, 0));
		expect(container.innerHTML).toBe('');
	});
});
