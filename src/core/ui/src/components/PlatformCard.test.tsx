import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { vi, beforeEach, describe, test, expect } from 'vitest';
import { PlatformCard } from './PlatformCard';
import type { PlatformStatus } from '../api';

const { getPlatformStatus, savePlatformCredential, deletePlatformCredential, getRemedyWriteKey } = vi.hoisted(() => ({
	getPlatformStatus: vi.fn(),
	savePlatformCredential: vi.fn(),
	deletePlatformCredential: vi.fn(),
	getRemedyWriteKey: vi.fn(),
}));
vi.mock('../api', () => ({
	api: { getPlatformStatus, savePlatformCredential, deletePlatformCredential, getRemedyWriteKey },
}));

const CREDENTIAL = {
	configured: true as const,
	host: 'host.docker.internal',
	username: 'spinwatch',
	tlsSkipVerify: true,
	mechanism: 'auto' as const,
	updatedAt: 1_700_000_000,
	revision: 1,
};

const UNCONFIGURED: PlatformStatus = {
	credential: null,
	probe: { state: 'disabled', key_configured: false, capabilities: [] },
};

beforeEach(() => {
	getPlatformStatus.mockReset().mockResolvedValue(UNCONFIGURED);
	savePlatformCredential.mockReset().mockResolvedValue({ ok: true, credential: CREDENTIAL, delivered: true });
	deletePlatformCredential.mockReset().mockResolvedValue({ ok: true, delivered: true });
	getRemedyWriteKey.mockReset().mockResolvedValue({ configured: false });
});

function fill(fields: { host?: string; user?: string; key?: string }) {
	if (fields.host !== undefined) {
		fireEvent.change(screen.getByPlaceholderText('host.docker.internal'), { target: { value: fields.host } });
	}
	if (fields.user !== undefined) {
		fireEvent.change(screen.getByPlaceholderText('spinwatch'), { target: { value: fields.user } });
	}
	if (fields.key !== undefined) {
		fireEvent.change(screen.getByPlaceholderText('1-…'), { target: { value: fields.key } });
	}
}

describe('connection state', () => {
	test.each([
		['connected', 'Connected'],
		['unreachable', 'Unreachable'],
		['unauthenticated', 'Key rejected'],
		['disabled', 'No credential'],
	])('renders %s as %s', async (state, label) => {
		getPlatformStatus.mockResolvedValue({
			credential: null,
			probe: { state, key_configured: false, capabilities: [] },
		});
		render(<PlatformCard />);
		expect(await screen.findByText(label)).toBeInTheDocument();
	});

	test('a state this build does not know falls through to its own name', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: null,
			probe: { state: 'degraded', key_configured: true, capabilities: [] },
		});
		render(<PlatformCard />);
		expect(await screen.findByText('degraded')).toBeInTheDocument();
	});

	test('reports unknown before the poll loop has reported', async () => {
		getPlatformStatus.mockResolvedValue({ credential: null, probe: null });
		render(<PlatformCard />);
		expect(await screen.findByText('Unknown')).toBeInTheDocument();
	});
});

describe('saving a key', () => {
	test('sends the form and clears only the key field', async () => {
		render(<PlatformCard />);
		await screen.findByText('No credential');

		fill({ host: 'mynas', user: 'admin', key: '1-secret' });
		fireEvent.click(screen.getByText('Save and test'));

		await waitFor(() =>
			expect(savePlatformCredential).toHaveBeenCalledWith({
				host: 'mynas',
				username: 'admin',
				api_key: '1-secret',
				tls_skip_verify: true,
				auth_mechanism: 'auto',
			}),
		);
		// Host and user persist so a later rotation means typing only the key.
		expect((screen.getByPlaceholderText('1-…') as HTMLInputElement).value).toBe('');
		expect((screen.getByPlaceholderText('host.docker.internal') as HTMLInputElement).value).toBe('mynas');
	});

	test('the key field is a password input', async () => {
		render(<PlatformCard />);
		await screen.findByText('No credential');
		expect(screen.getByPlaceholderText('1-…')).toHaveAttribute('type', 'password');
	});

	test('save is disabled until every field is filled', async () => {
		render(<PlatformCard />);
		await screen.findByText('No credential');

		expect(screen.getByText('Save and test')).toBeDisabled();
		fill({ user: 'admin' });
		expect(screen.getByText('Save and test')).toBeDisabled();
		fill({ key: '1-secret' });
		expect(screen.getByText('Save and test')).toBeEnabled();
	});

	test('a probe that did not take the key still reports the save as done', async () => {
		savePlatformCredential.mockResolvedValue({
			ok: true,
			credential: CREDENTIAL,
			delivered: false,
			probe_error: 'probe /platform/credential: status 503',
		});
		render(<PlatformCard />);
		await screen.findByText('No credential');

		fill({ user: 'admin', key: '1-secret' });
		fireEvent.click(screen.getByText('Save and test'));

		// The poll loop replays it, so "not delivered" must not read as "not saved".
		expect(await screen.findByText(/Key saved\./)).toBeInTheDocument();
		expect(screen.getByText(/status 503/)).toBeInTheDocument();
	});

	test("shows the server's own refusal rather than a status code", async () => {
		savePlatformCredential.mockRejectedValue(new Error('username is required'));
		render(<PlatformCard />);
		await screen.findByText('No credential');

		fill({ user: 'admin', key: '1-secret' });
		fireEvent.click(screen.getByText('Save and test'));

		expect(await screen.findByText('username is required')).toBeInTheDocument();
	});
});

describe('an already-configured credential', () => {
	beforeEach(() => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: { state: 'connected', key_configured: true, capabilities: ['disk.query', 'app.query'] },
		});
	});

	test('prefills host and user but never the key', async () => {
		render(<PlatformCard />);
		await screen.findByText('Connected');

		expect((screen.getByPlaceholderText('host.docker.internal') as HTMLInputElement).value).toBe(
			'host.docker.internal',
		);
		expect((screen.getByPlaceholderText('spinwatch') as HTMLInputElement).value).toBe('spinwatch');
		// No route returns the key, so there is nothing to prefill and no mask
		// pretending otherwise.
		expect((screen.getByPlaceholderText('1-…') as HTMLInputElement).value).toBe('');
	});

	test('offers to replace rather than to save', async () => {
		render(<PlatformCard />);
		expect(await screen.findByText('Replace and test')).toBeInTheDocument();
	});

	test('lists the methods the NAS was observed to support', async () => {
		render(<PlatformCard />);
		expect(await screen.findByText('disk.query')).toBeInTheDocument();
		expect(screen.getByText('app.query')).toBeInTheDocument();
	});

	test('forgetting the key takes a confirmation first', async () => {
		render(<PlatformCard />);
		await screen.findByText('Connected');

		fireEvent.click(screen.getByText('Forget'));
		expect(deletePlatformCredential).not.toHaveBeenCalled();

		fireEvent.click(screen.getByText('Confirm'));
		await waitFor(() => expect(deletePlatformCredential).toHaveBeenCalled());
		expect(await screen.findByText(/told to stop using it/)).toBeInTheDocument();
	});

	test('a forget the probe never took says so, rather than claiming it was told', async () => {
		deletePlatformCredential.mockResolvedValue({
			ok: true,
			delivered: false,
			probe_error: 'probe /platform/credential: status 503',
		});
		render(<PlatformCard />);
		await screen.findByText('Connected');

		fireEvent.click(screen.getByText('Forget'));
		fireEvent.click(screen.getByText('Confirm'));

		// Nothing replays a clear, so the operator has to know the probe kept it.
		expect(await screen.findByText(/the probe was not told/)).toBeInTheDocument();
		expect(screen.getByText(/status 503/)).toBeInTheDocument();
	});
});

describe('privilege advisory (#243)', () => {
	test('a full-admin key is accepted, and advised against rather than blocked', async () => {
		savePlatformCredential.mockResolvedValue({
			ok: true,
			credential: CREDENTIAL,
			delivered: true,
			privilege: { roles: ['FULL_ADMIN'], full_admin: true },
		});
		render(<PlatformCard />);
		fill({ host: 'mynas', user: 'root', key: '1-rootkey' });
		fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));

		expect(await screen.findByRole('note')).toHaveTextContent(/write to your NAS/);
	});

	test('missing optional roles say what stops working, not that the key is bad', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: {
				state: 'connected',
				key_configured: true,
				capabilities: [],
				privilege: { roles: ['DISK_READ'], full_admin: false, missing_optional_roles: ['APPS_READ'] },
			},
		});
		render(<PlatformCard />);
		expect(await screen.findByRole('note')).toHaveTextContent(/APPS_READ/);
	});

	test('a properly scoped key says nothing at all', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: {
				state: 'connected',
				key_configured: true,
				capabilities: [],
				privilege: { roles: ['DISK_READ', 'APPS_READ'], full_admin: false },
			},
		});
		render(<PlatformCard />);
		await screen.findByText('Connected');
		expect(screen.queryByRole('note')).toBeNull();
	});

	test('tells its host whether a credential is stored, so setup knows when it can move on', async () => {
		const onCredentialChange = vi.fn();
		getPlatformStatus.mockResolvedValue({ credential: CREDENTIAL, probe: null });
		render(<PlatformCard onCredentialChange={onCredentialChange} />);
		await waitFor(() => expect(onCredentialChange).toHaveBeenCalledWith(true));
	});
});

describe('key expiry (#243)', () => {
	const inDays = (n: number) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString();

	test('shows when the key expires, and what to do about it', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: { state: 'connected', key_configured: true, capabilities: [], key: { expires_at: inDays(3) } },
		});
		render(<PlatformCard />);
		expect(await screen.findByText(/expires in 3 days/)).toBeInTheDocument();
	});

	test('a key with no expiry gets no row at all', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: { state: 'connected', key_configured: true, capabilities: [], key: {} },
		});
		render(<PlatformCard />);
		await screen.findByText('Connected');
		expect(screen.queryByText('Key expiry')).toBeNull();
	});

	// The probe's own report only catches up on the next tick, so a key pasted
	// with a week left has to warn from the save response.
	test('the save response warns before the poll loop has caught up', async () => {
		savePlatformCredential.mockResolvedValue({
			ok: true,
			credential: CREDENTIAL,
			delivered: true,
			key: { expires_at: inDays(2) },
		});
		render(<PlatformCard />);
		fill({ host: 'mynas', user: 'spinwatch', key: '1-secret' });
		fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));
		expect(await screen.findByText(/expires in 2 days/)).toBeInTheDocument();
	});
});

describe('advisory dismissal (#243)', () => {
	const overPrivileged = (revision: number) => ({
		credential: { ...CREDENTIAL, revision },
		probe: {
			state: 'connected',
			key_configured: true,
			capabilities: [],
			privilege: { roles: ['FULL_ADMIN'], full_admin: true },
		},
	});

	test('dismissing hides it and it stays hidden', async () => {
		localStorage.clear();
		getPlatformStatus.mockResolvedValue(overPrivileged(1));
		const first = render(<PlatformCard />);
		fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
		expect(screen.queryByRole('note')).toBeNull();

		first.unmount();
		render(<PlatformCard />);
		await screen.findByText('Connected');
		expect(screen.queryByRole('note')).toBeNull();
	});

	test('a replaced key gets a fresh hearing', async () => {
		localStorage.clear();
		getPlatformStatus.mockResolvedValue(overPrivileged(1));
		const first = render(<PlatformCard />);
		fireEvent.click(await screen.findByRole('button', { name: 'Dismiss' }));
		first.unmount();

		getPlatformStatus.mockResolvedValue(overPrivileged(2));
		render(<PlatformCard />);
		expect(await screen.findByRole('note')).toHaveTextContent(/write to your NAS/);
	});

	test('during setup there is nothing to pin a dismissal to, so it cannot be dismissed', async () => {
		localStorage.clear();
		savePlatformCredential.mockResolvedValue({
			ok: true,
			credential: CREDENTIAL,
			delivered: true,
			privilege: { roles: ['FULL_ADMIN'], full_admin: true },
		});
		render(<PlatformCard />);
		fill({ host: 'mynas', user: 'root', key: '1-rootkey' });
		fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));
		await screen.findByRole('note');
		expect(screen.queryByRole('button', { name: 'Dismiss' })).toBeNull();
	});
});

describe('connection state after a save (#243)', () => {
	test('keeps reading until the probe stops reporting `connecting`', async () => {
		getPlatformStatus
			.mockResolvedValueOnce(UNCONFIGURED)
			.mockResolvedValueOnce({
				credential: CREDENTIAL,
				probe: { state: 'connecting', key_configured: true, capabilities: [] },
			})
			.mockResolvedValue({
				credential: CREDENTIAL,
				probe: { state: 'connected', key_configured: true, capabilities: [] },
			});

		render(<PlatformCard />);
		fill({ host: 'mynas', user: 'spinwatch', key: '1-goodkey' });
		fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));

		// One read would have caught `connecting` and stopped there.
		expect(await screen.findByText('Connected', {}, { timeout: 4000 })).toBeInTheDocument();
	});

	test('a probe that never leaves `connecting` does not poll forever', async () => {
		getPlatformStatus.mockResolvedValue({
			credential: CREDENTIAL,
			probe: { state: 'connecting', key_configured: true, capabilities: [] },
		});
		render(<PlatformCard />);
		fill({ host: 'mynas', user: 'spinwatch', key: '1-goodkey' });
		fireEvent.click(screen.getByRole('button', { name: 'Save and test' }));

		await waitFor(() => expect(getPlatformStatus.mock.calls.length).toBeGreaterThan(1));
		expect(getPlatformStatus.mock.calls.length).toBeLessThan(14);
	});
});

describe('changing the address with a write key stored (#489)', () => {
	const CONNECTED: PlatformStatus = {
		credential: CREDENTIAL,
		probe: { state: 'connected', key_configured: true, capabilities: [] },
	};
	const WRITE_KEY = { configured: true as const, username: 'writer', updated_at: 1_700_000_000 };

	test('a new address asks before saving, and says the write key goes', async () => {
		getPlatformStatus.mockResolvedValue(CONNECTED);
		getRemedyWriteKey.mockResolvedValue(WRITE_KEY);
		render(<PlatformCard />);
		await screen.findByText('Connected');
		await waitFor(() => expect(getRemedyWriteKey).toHaveBeenCalled());
		fill({ host: 'mynas', key: 'demo-read-key' });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		expect(await screen.findByRole('alertdialog')).toHaveTextContent('deletes the stored write key');
		expect(savePlatformCredential).not.toHaveBeenCalled();
		fireEvent.click(screen.getByRole('button', { name: 'Change address and delete write key' }));
		await waitFor(() => expect(savePlatformCredential).toHaveBeenCalledTimes(1));
		expect(await screen.findByText(/The write key was deleted/)).toBeInTheDocument();
	});

	test('cancelling saves nothing', async () => {
		getPlatformStatus.mockResolvedValue(CONNECTED);
		getRemedyWriteKey.mockResolvedValue(WRITE_KEY);
		render(<PlatformCard />);
		await screen.findByText('Connected');
		await waitFor(() => expect(getRemedyWriteKey).toHaveBeenCalled());
		fill({ host: 'mynas', key: 'demo-read-key' });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		fireEvent.click(await screen.findByRole('button', { name: 'Cancel' }));
		expect(screen.queryByRole('alertdialog')).toBeNull();
		expect(savePlatformCredential).not.toHaveBeenCalled();
	});

	test('the same address, or no write key, saves without asking', async () => {
		getPlatformStatus.mockResolvedValue(CONNECTED);
		getRemedyWriteKey.mockResolvedValue(WRITE_KEY);
		const { unmount } = render(<PlatformCard />);
		await screen.findByText('Connected');
		await waitFor(() => expect(getRemedyWriteKey).toHaveBeenCalled());
		fill({ key: 'demo-read-key' });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		await waitFor(() => expect(savePlatformCredential).toHaveBeenCalledTimes(1));
		unmount();

		getRemedyWriteKey.mockResolvedValue({ configured: false });
		render(<PlatformCard />);
		await screen.findByText('Connected');
		fill({ host: 'mynas', key: 'demo-read-key' });
		fireEvent.click(screen.getByRole('button', { name: 'Replace and test' }));
		await waitFor(() => expect(savePlatformCredential).toHaveBeenCalledTimes(2));
	});
});
