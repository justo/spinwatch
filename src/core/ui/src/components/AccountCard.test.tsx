import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import { AccountCard } from './AccountCard';

const { changePassword, logout } = vi.hoisted(() => ({ changePassword: vi.fn(), logout: vi.fn() }));
vi.mock('../api', () => ({ auth: { changePassword } }));
vi.mock('../hooks/useAuth', () => ({ useAuth: () => ({ status: { user: 'admin' }, logout }) }));

function fill(current: string, next: string, again: string) {
	fireEvent.change(screen.getByLabelText('Current password'), { target: { value: current } });
	fireEvent.change(screen.getByLabelText('New password'), { target: { value: next } });
	fireEvent.change(screen.getByLabelText('Repeat new password'), { target: { value: again } });
}

beforeEach(() => {
	changePassword.mockReset().mockResolvedValue({ ok: true });
	logout.mockReset().mockResolvedValue(undefined);
});

describe('AccountCard (#492)', () => {
	test('says that signing out ends every session', () => {
		render(<AccountCard />);
		expect(screen.getByText(/ends every session/)).toBeInTheDocument();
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

	test('sign out everywhere calls logout', () => {
		render(<AccountCard />);
		fireEvent.click(screen.getByRole('button', { name: 'Sign out everywhere' }));
		expect(logout).toHaveBeenCalled();
	});
});
