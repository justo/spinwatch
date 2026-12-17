import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import { CreateAdmin, ConnectPlatform } from './Setup';
import { AuthProvider } from '../hooks/useAuth';

const { createAccount, authStatus, getPlatformStatus } = vi.hoisted(() => ({
	createAccount: vi.fn(),
	authStatus: vi.fn(),
	getPlatformStatus: vi.fn(),
}));

vi.mock('../api', async () => {
	const actual = await vi.importActual<typeof import('../api')>('../api');
	return {
		...actual,
		setup: { createAccount },
		auth: { status: authStatus, login: vi.fn(), logout: vi.fn() },
		api: {
			getPlatformStatus,
			savePlatformCredential: vi.fn(),
			deletePlatformCredential: vi.fn(),
			getRemedyWriteKey: vi.fn().mockResolvedValue({ configured: false }),
		},
	};
});

beforeEach(() => {
	createAccount.mockReset().mockResolvedValue({ ok: true, user: 'admin' });
	authStatus.mockReset().mockResolvedValue({ setup_required: true, authenticated: false, user: null });
	getPlatformStatus.mockReset().mockResolvedValue({ credential: null, probe: null });
});

function typeInto(label: RegExp, value: string) {
	fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

describe('step 1 — claiming the instance', () => {
	test('creates the account and re-reads auth status', async () => {
		render(
			<AuthProvider>
				<CreateAdmin />
			</AuthProvider>,
		);
		typeInto(/^Username$/, 'admin');
		typeInto(/^Password$/, 'hunter22');
		typeInto(/Confirm password/, 'hunter22');
		fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

		await waitFor(() => expect(createAccount).toHaveBeenCalledWith('admin', 'hunter22'));
		await waitFor(() => expect(authStatus).toHaveBeenCalledTimes(2));
	});

	test('mismatched passwords never reach the server', async () => {
		render(
			<AuthProvider>
				<CreateAdmin />
			</AuthProvider>,
		);
		typeInto(/^Username$/, 'admin');
		typeInto(/^Password$/, 'hunter22');
		typeInto(/Confirm password/, 'hunter23');
		fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(/do not match/);
		expect(createAccount).not.toHaveBeenCalled();
	});

	test("the server's reason is shown, not a generic failure", async () => {
		createAccount.mockRejectedValue(new Error('password must be at least 8 characters'));
		render(
			<AuthProvider>
				<CreateAdmin />
			</AuthProvider>,
		);
		typeInto(/^Username$/, 'admin');
		typeInto(/^Password$/, 'shortish');
		typeInto(/Confirm password/, 'shortish');
		fireEvent.click(screen.getByRole('button', { name: 'Create account' }));

		expect(await screen.findByRole('alert')).toHaveTextContent(/at least 8 characters/);
	});
});

describe('step 2 — connecting to TrueNAS', () => {
	test('cannot be finished until a key is stored', async () => {
		render(<ConnectPlatform onDone={vi.fn()} />);
		const button = await screen.findByRole('button', { name: 'Continue' });
		expect((button as HTMLButtonElement).disabled).toBe(true);
	});

	test('the read-only key is recommended and leads; the admin key is a tab away', async () => {
		render(<ConnectPlatform onDone={vi.fn()} />);
		const readOnly = await screen.findByRole('tab', { name: 'Read-only key (recommended)' });
		expect(readOnly).toHaveAttribute('aria-selected', 'true');
		expect(screen.getByRole('tabpanel', { name: 'Read-only key' })).toHaveTextContent(
			'To apply a fix later, you’ll add an admin key.',
		);
		expect(screen.queryByRole('tabpanel', { name: 'Admin key' })).toBeNull();
		expect(screen.getByText(/Readonly Admin/)).toBeInTheDocument();

		fireEvent.click(screen.getByRole('tab', { name: 'Admin key' }));
		const admin = await screen.findByRole('tabpanel', { name: 'Admin key' });
		expect(admin).toHaveTextContent('SpinWatch uses it for everything, including applying fixes');
		expect(screen.queryByRole('tabpanel', { name: 'Read-only key' })).toBeNull();
	});

	test('the read-only path no longer walks through Groups and Privileges', async () => {
		render(<ConnectPlatform onDone={vi.fn()} />);
		const steps = await screen.findByRole('tabpanel', { name: 'Read-only key' });
		expect(steps.querySelectorAll('li')).toHaveLength(2);
		// TrueNAS refuses Disable Password for an SMB user.
		expect(steps).toHaveTextContent('untick SMB Access, tick Disable Password');
		expect(steps.textContent).not.toMatch(/Privileges/);
	});

	test('25.04, whose Add User has no TrueNAS Access, is told to use Auxiliary Groups', async () => {
		render(<ConnectPlatform onDone={vi.fn()} />);
		await screen.findByRole('tabpanel', { name: 'Read-only key' });
		expect(screen.getByText(/TrueNAS 25\.04 has no/).textContent).toMatch(/Auxiliary Groups/);
	});

	test('a stored key unlocks the finish button', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: {
				configured: true,
				host: 'mynas',
				username: 'spinwatch',
				tlsSkipVerify: true,
				mechanism: 'auto',
				updatedAt: 1,
				revision: 1,
			},
			probe: null,
		});
		const onDone = vi.fn();
		render(<ConnectPlatform onDone={onDone} />);

		const button = await screen.findByRole('button', { name: 'Continue' });
		await waitFor(() => expect((button as HTMLButtonElement).disabled).toBe(false));
		fireEvent.click(button);
		expect(onDone).toHaveBeenCalled();
	});
});
