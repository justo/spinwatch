import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import { AccountCard } from './AccountCard';

const { changePassword } = vi.hoisted(() => ({ changePassword: vi.fn() }));
vi.mock('../api', () => ({ auth: { changePassword } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ status: { user: 'admin' } }) }));

function fill(current: string, next: string, again: string) {
	fireEvent.change(screen.getByLabelText('Current password'), { target: { value: current } });
	fireEvent.change(screen.getByLabelText('New password'), { target: { value: next } });
	fireEvent.change(screen.getByLabelText('Repeat new password'), { target: { value: again } });
}

beforeEach(() => {
	changePassword.mockReset().mockResolvedValue({ ok: true });
});

describe('AccountCard (#492)', () => {
	test('says that a new password signs out every other session, and offers no sign-out of its own', () => {
		render(<AccountCard />);
		expect(screen.getByText(/signs out every other session/)).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: /sign out/i })).toBeNull();
	});

	test('will not submit until the new passwords match', () => {
		render(<AccountCard />);
		fill('old-password', 'new-password', 'new-passwore');
		expect(screen.getByText('The new passwords do not match')).toBeInTheDocument();
		expect(screen.getByRole('button', { name: 'Change password' })).toBeDisabled();
	});

	test('sends the current and new password, then clears the form', async () => {
		render(<AccountCard />);
		fill('old-password', 'new-password', 'new-password');
		fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
		await waitFor(() => expect(changePassword).toHaveBeenCalledWith('old-password', 'new-password'));
		expect(await screen.findByText(/Password changed/)).toBeInTheDocument();
		expect((screen.getByLabelText('Current password') as HTMLInputElement).value).toBe('');
	});

	test("shows the server's reason when it refuses", async () => {
		changePassword.mockRejectedValue(new Error('wrong password'));
		render(<AccountCard />);
		fill('bad', 'new-password', 'new-password');
		fireEvent.click(screen.getByRole('button', { name: 'Change password' }));
		expect(await screen.findByText('wrong password')).toBeInTheDocument();
	});
});
