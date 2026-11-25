import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import type { InspectionCheck, SleepInspection } from '@spinwatch/shared';
import Inspection from './Inspection';
import { api } from '../api';

function check(p: Partial<InspectionCheck> = {}): InspectionCheck {
	return {
		id: 'always_on',
		input: 'HDD Standby set to Always On',
		issues: [226],
		status: 'shipped',
		verdict: 'ok',
		summary: 'Configured to spin down after 30 min of quiet.',
		facts: [],
		alerts: [],
		...p,
	};
}

function inspection(): SleepInspection {
	return {
		generated_at: 1_770_000_000,
		recording: true,
		coverage_24h: 1,
		pools: [
			{
				pool: 'tank',
				checks: [
					check({ id: 'atime', input: '`atime`, snapshot tasks', issues: [77], status: 'not_built', verdict: 'none' }),
				],
				disks: [
					{
						disk_id: 1,
						name: 'tank-1',
						model: 'MODEL-A',
						tier: 'sleep',
						checks: [
							check({
								verdict: 'flag',
								facts: [{ label: 'HDD Standby', value: 'Always On' }],
								alerts: [{ title: 'Set never to spin down', severity: 'warn' }],
							}),
						],
						changes: [],
					},
				],
			},
		],
	};
}

beforeEach(() => {
	vi.restoreAllMocks();
});

describe('Sleep inspection', () => {
	test('lists unbuilt inputs beside shipped ones, with their data and alerts', async () => {
		vi.spyOn(api, 'getInspection').mockResolvedValue(inspection());
		render(<Inspection />);

		await waitFor(() => expect(screen.getByText('Pool · tank')).toBeInTheDocument());
		expect(screen.getByText('not built yet')).toBeInTheDocument();
		expect(screen.queryByText('#77')).toBeNull();
		expect(screen.getByText('Always On')).toBeInTheDocument();
		expect(screen.getByText('Alert active: Set never to spin down')).toBeInTheDocument();
		expect(screen.getAllByText('1 flagged')).toHaveLength(2);
	});

	// #356: a drive with no readable power state can neither pass nor fail a sleep check.
	test('a non-ATA drive is excluded rather than graded', async () => {
		const data = inspection();
		data.pools[0].disks.push({
			disk_id: 2,
			name: 'tank-2',
			model: 'MODEL-SAS',
			tier: 'unsupported',
			checks: [check({ id: 'always_on', verdict: 'flag', summary: 'SAS flag that must not count' })],
			changes: [],
		});
		vi.spyOn(api, 'getInspection').mockResolvedValue(data);
		render(<Inspection />);

		await waitFor(() => expect(screen.getByText('tank-2')).toBeInTheDocument());
		expect(screen.getByText('Not supported')).toBeInTheDocument();
		expect(screen.getByText(/excluded from sleep checks/)).toBeInTheDocument();
		expect(screen.queryByText('SAS flag that must not count')).not.toBeInTheDocument();
		expect(screen.getAllByText('1 flagged')).toHaveLength(2);
	});

	test('a drive links to the before/after of each recent change (#428)', async () => {
		const data = inspection();
		data.pools[0].disks[0].changes = [{ marker_id: 7, at: 1_769_000_000, label: 'HDD Standby 10 min → 30 min' }];
		vi.spyOn(api, 'getInspection').mockResolvedValue(data);
		render(
			<MemoryRouter>
				<Inspection />
			</MemoryRouter>,
		);
		const change = (await screen.findByText('HDD Standby 10 min → 30 min')).closest('li')!;
		expect(within(change).getByRole('link', { name: /Compare before and after/ })).toHaveAttribute(
			'href',
			'/markers/7',
		);
	});

	test('has no refresh button: the browser reloads the page', async () => {
		vi.spyOn(api, 'getInspection').mockResolvedValue(inspection());
		render(<Inspection />);
		await screen.findAllByText(/Observed/);
		expect(screen.queryByRole('button', { name: /refresh/i })).toBeNull();
	});

	test('pools and drives start open; a flagged check opens, the rest collapse to title and verdict', async () => {
		vi.spyOn(api, 'getInspection').mockResolvedValue(inspection());
		const { container } = render(<Inspection />);

		await waitFor(() => expect(screen.getByText('Pool · tank')).toBeInTheDocument());
		expect(container.querySelector('.sw-insp__pool')).toHaveAttribute('open');
		expect(container.querySelector('.sw-insp__disk')).toHaveAttribute('open');
		const row = container.querySelector('[data-check="always_on"] > details');
		expect(row).toHaveAttribute('open');
		expect(row?.querySelector('summary')).toHaveTextContent('HDD Standby set to Always OnWarning');
		expect(container.querySelector('[data-check="atime"] > details')).not.toHaveAttribute('open');
	});

	test('a flagged check shows what to do, linking in-app where the remedy lives (#533)', async () => {
		const data = inspection();
		data.pools[0]!.disks[0]!.checks[0]!.remedy = {
			text: 'See whether a fix is offered:',
			to: '/changes',
			link: 'System Patches',
		};
		vi.spyOn(api, 'getInspection').mockResolvedValue(data);
		render(
			<MemoryRouter>
				<Inspection />
			</MemoryRouter>,
		);

		expect(await screen.findByText(/See whether a fix is offered:/)).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'System Patches' })).toHaveAttribute('href', '/changes');
	});

	// #20: what TrueNAS was told and what the drive reports must never read as one list.
	test('grouped facts render as separate labelled columns', async () => {
		const data = inspection();
		data.pools[0].disks[0].checks.push(
			check({
				id: 'power_config',
				verdict: 'info',
				facts: [
					{ group: 'Configured in TrueNAS', label: 'APM', value: 'Level 1' },
					{ group: 'Reported by the drive', label: 'Standby Z', value: 'not exposed' },
				],
			}),
		);
		vi.spyOn(api, 'getInspection').mockResolvedValue(data);
		const { container } = render(<Inspection />);

		await waitFor(() => expect(screen.getByText('Reported by the drive')).toBeInTheDocument());
		const groups = container.querySelectorAll('[data-check="power_config"] .sw-insp__group');
		expect([...groups].map(g => g.textContent)).toEqual([
			'Configured in TrueNASAPMLevel 1',
			'Reported by the driveStandby Znot exposed',
		]);
	});
});
