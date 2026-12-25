import { beforeEach, describe, expect, test, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { api } from '../api';
import { NotificationsCard } from './NotificationsCard';

const TOPIC = 'http://192.0.2.10:8080/demo';
const button = (name: string) => screen.getByRole('button', { name });

beforeEach(() => vi.restoreAllMocks());

async function card(configured: boolean) {
	vi.spyOn(api, 'getNotifications').mockResolvedValue({ configured, min_severity: 'warn' });
	render(<NotificationsCard />);
	return (await screen.findByLabelText('Topic URL')) as HTMLInputElement;
}

describe('NotificationsCard (#38)', () => {
	test('is off until a topic is saved, then clears the field and offers a test', async () => {
		const save = vi.spyOn(api, 'saveNotifications').mockResolvedValue({ configured: true, min_severity: 'critical' });
		const input = await card(false);
		expect(button('Save notifications')).toBeDisabled();
		expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();

		await userEvent.type(input, ` ${TOPIC} `);
		await userEvent.selectOptions(screen.getByLabelText('Send'), 'critical');
		await userEvent.click(button('Save notifications'));

		expect(await screen.findByText('Saved')).toHaveAttribute('role', 'status');
		expect(save).toHaveBeenCalledExactlyOnceWith({ url: TOPIC, min_severity: 'critical' });
		expect(input).toHaveValue('');
		expect(input).toHaveAttribute('type', 'password');
		expect(button('Send test')).toBeEnabled();
	});

	test('changing only the severity keeps the stored URL, and a test waits for the save', async () => {
		const save = vi.spyOn(api, 'saveNotifications').mockResolvedValue({ configured: true, min_severity: 'info' });
		await card(true);
		await userEvent.selectOptions(screen.getByLabelText('Send'), 'info');
		expect(button('Send test')).toBeDisabled();
		await userEvent.click(button('Save notifications'));
		expect(save).toHaveBeenCalledExactlyOnceWith({ min_severity: 'info' });
	});

	test('a refused save shows the reason and keeps what was typed', async () => {
		vi.spyOn(api, 'saveNotifications').mockRejectedValue(new Error('The topic URL needs a topic.'));
		const input = await card(false);
		await userEvent.type(input, 'https://ntfy.example');
		await userEvent.click(button('Save notifications'));
		expect(await screen.findByRole('alert')).toHaveTextContent('The topic URL needs a topic.');
		expect(input).toHaveValue('https://ntfy.example');
	});

	test('Send test reports a failure, then a success', async () => {
		vi.spyOn(api, 'testNotification')
			.mockRejectedValueOnce(new Error('The server name could not be found.'))
			.mockResolvedValueOnce({ ok: true });
		await card(true);
		await userEvent.click(button('Send test'));
		expect(await screen.findByRole('alert')).toHaveTextContent('The server name could not be found.');
		await userEvent.click(button('Send test'));
		expect(await screen.findByText('Test sent')).toBeInTheDocument();
		expect(screen.queryByRole('alert')).toBeNull();
	});

	test('turning off asks first', async () => {
		const off = vi.spyOn(api, 'deleteNotifications').mockResolvedValue({ configured: false, min_severity: 'warn' });
		await card(true);
		await userEvent.click(button('Turn off'));
		expect(off).not.toHaveBeenCalled();
		await userEvent.click(button('Confirm'));
		expect(await screen.findByText('Notifications are off')).toBeInTheDocument();
		expect(screen.queryByRole('button', { name: 'Send test' })).toBeNull();
	});

	test('a failed load can be retried', async () => {
		vi.spyOn(api, 'getNotifications')
			.mockRejectedValueOnce(new Error('GET /api/notifications: 502'))
			.mockResolvedValueOnce({ configured: false, min_severity: 'warn' });
		render(<NotificationsCard />);
		expect(await screen.findByRole('alert')).toHaveTextContent('502');
		await userEvent.click(button('Retry'));
		expect(await screen.findByLabelText('Topic URL')).toBeInTheDocument();
	});
});
