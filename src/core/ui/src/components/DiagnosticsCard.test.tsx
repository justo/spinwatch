import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { api } from '../api';
import { DiagnosticsCard } from './DiagnosticsCard';

afterEach(() => vi.restoreAllMocks());

test('discards an outdated preview when the selection changes', async () => {
	let resolve!: (report: Record<string, unknown>) => void;
	const request = vi.spyOn(api, 'createDiagnosticReport').mockReturnValue(
		new Promise(r => {
			resolve = r;
		}),
	);
	render(<DiagnosticsCard />);
	fireEvent.click(screen.getByRole('button', { name: 'Preview report' }));
	expect(request).toHaveBeenCalledWith({ reason: 'bug', sections: [], identifiers: 'labelled' });
	fireEvent.click(screen.getByRole('checkbox', { name: 'Drives' }));
	await act(async () => resolve({ stale: true }));
	expect(screen.queryByLabelText('Diagnostic report preview')).not.toBeInTheDocument();
	expect(screen.getByRole('button', { name: 'Download report' })).toBeDisabled();
});

test('downloads the exact displayed JSON', async () => {
	const request = vi.spyOn(api, 'createDiagnosticReport').mockResolvedValue({ sections: { logs: { entries: [] } } });
	const createUrl = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:report');
	vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
	vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
	render(<DiagnosticsCard />);
	const logs = screen.getByRole('checkbox', { name: 'Logs' });
	expect(logs).not.toBeChecked();
	fireEvent.click(logs);
	fireEvent.click(screen.getByRole('button', { name: 'Preview report' }));
	expect(request).toHaveBeenCalledWith({ reason: 'bug', sections: ['logs'], identifiers: 'labelled' });
	const preview = await screen.findByLabelText('Diagnostic report preview');
	fireEvent.click(screen.getByRole('button', { name: 'Download report' }));
	const blob = createUrl.mock.calls[0]![0] as Blob;
	expect(await blob.text()).toBe(preview.textContent);
	fireEvent.change(screen.getByLabelText('Reason'), { target: { value: 'drive-recognition' } });
	expect(screen.getByRole('button', { name: 'Download report' })).toBeDisabled();
});

test('asks for real names only when they are switched on', async () => {
	const request = vi.spyOn(api, 'createDiagnosticReport').mockResolvedValue({});
	render(<DiagnosticsCard />);
	expect(screen.queryByRole('note')).not.toBeInTheDocument();
	fireEvent.click(screen.getByRole('checkbox', { name: 'Real names' }));
	expect(screen.getByRole('note')).toHaveTextContent('password');
	fireEvent.click(screen.getByRole('button', { name: 'Preview report' }));
	expect(request).toHaveBeenCalledWith({ reason: 'bug', sections: [], identifiers: 'included' });
	await screen.findByLabelText('Diagnostic report preview');
});
