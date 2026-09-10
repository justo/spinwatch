import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import Samplers from './Samplers';
import { api } from '../api';

vi.mock('../api', async () => {
	const actual = await vi.importActual<typeof import('../api')>('../api');
	return { ...actual, api: { ...actual.api, getSamplers: vi.fn(), runSampler: vi.fn() } };
});

const getSamplers = api.getSamplers as ReturnType<typeof vi.fn>;
const runSampler = api.runSampler as ReturnType<typeof vi.fn>;

const EPC = {
	id: 'openseachest-epc',
	group: 'pending' as const,
	title: 'openSeaChest EPC settings',
	issue: 270,
	wakes_drives: false,
	why: 'the parser has never seen real output',
};
const SMART = { ...EPC, id: 'smart-full', title: 'Full SMART read', issue: 272, wakes_drives: true };

beforeEach(() => {
	vi.clearAllMocks();
});

describe('Samplers page', () => {
	// With no devtools service deployed the endpoint 404s, which reaches the page
	// as a rejection. It must read as "no such page", never as a broken feature
	// or an invitation to enable it.
	it('renders not-found when the devtools service is absent', async () => {
		getSamplers.mockRejectedValue(new Error('404'));

		render(<Samplers />);

		expect(await screen.findByText('Not found.')).toBeInTheDocument();
		expect(screen.queryByText('PENDING')).not.toBeInTheDocument();
	});

	it('lists pending samplers with their issue', async () => {
		getSamplers.mockResolvedValue([EPC]);

		render(<Samplers />);

		expect(await screen.findByText('openSeaChest EPC settings')).toBeInTheDocument();
		expect(screen.getByText('#270')).toHaveAttribute('href', 'https://github.com/justo/spinwatch/issues/270');
	});

	it('runs a harmless sampler without confirmation and shows the output', async () => {
		getSamplers.mockResolvedValue([EPC]);
		runSampler.mockResolvedValue({ ...EPC, output: 'EPC Feature: Enabled', duration_ms: 42 });

		render(<Samplers />);
		await userEvent.click(await screen.findByRole('button', { name: 'Run' }));

		expect(runSampler).toHaveBeenCalledWith('openseachest-epc');
		expect(await screen.findByTestId('sampler-output')).toHaveTextContent('EPC Feature: Enabled');
	});

	// The one interlock that matters on a disk-sleep monitor: a script that wakes
	// drives must not run from a single click.
	it('confirms before running a sampler that wakes drives', async () => {
		getSamplers.mockResolvedValue([SMART]);
		runSampler.mockResolvedValue({ ...SMART, output: 'ok', duration_ms: 1 });

		render(<Samplers />);
		await userEvent.click(await screen.findByRole('button', { name: 'Run' }));

		expect(screen.getByText('This will spin drives up')).toBeInTheDocument();
		expect(runSampler).not.toHaveBeenCalled();

		await userEvent.click(screen.getByRole('button', { name: 'Run anyway' }));
		await waitFor(() => expect(runSampler).toHaveBeenCalledWith('smart-full'));
	});

	it('cancelling the confirmation runs nothing', async () => {
		getSamplers.mockResolvedValue([SMART]);

		render(<Samplers />);
		await userEvent.click(await screen.findByRole('button', { name: 'Run' }));
		await userEvent.click(screen.getByRole('button', { name: 'Cancel' }));

		expect(runSampler).not.toHaveBeenCalled();
		expect(screen.queryByText('This will spin drives up')).not.toBeInTheDocument();
	});

	it('shows the WAKES DRIVES tag only where the script declares it', async () => {
		getSamplers.mockResolvedValue([EPC, SMART]);

		render(<Samplers />);
		await screen.findByText('openSeaChest EPC settings');

		expect(screen.getAllByText('WAKES DRIVES')).toHaveLength(1);
	});

	it('reports a failed run against the row rather than opening the output', async () => {
		getSamplers.mockResolvedValue([EPC]);
		runSampler.mockRejectedValue(new Error('probe unreachable'));

		render(<Samplers />);
		await userEvent.click(await screen.findByRole('button', { name: 'Run' }));

		expect(await screen.findByText('probe unreachable')).toBeInTheDocument();
		expect(screen.queryByTestId('sampler-output')).not.toBeInTheDocument();
	});
});
