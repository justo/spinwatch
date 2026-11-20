import { describe, test, expect, vi, beforeEach } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router';
import type { RemedyView } from '@spinwatch/shared';
import { RemedyCard } from './RemedyCard';
import { remedyFixture } from '../test/remedyFixture';

function show(remedy: RemedyView) {
	return render(
		<MemoryRouter>
			<RemedyCard remedy={remedy} />
		</MemoryRouter>,
	);
}

let writeText: ReturnType<typeof vi.fn>;
beforeEach(() => {
	writeText = vi.fn(() => Promise.resolve());
	Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });
	Object.defineProperty(window, 'isSecureContext', { value: true, configurable: true });
});

describe('RemedyCard', () => {
	test('says why it is offered, what it changes and what it costs', () => {
		const { container } = show(remedyFixture());
		expect(screen.getByText('Offered')).toBeInTheDocument();
		const why = container.querySelector('[data-section="why"]') as HTMLElement;
		expect(within(why).getByText(/backup-1/)).toBeInTheDocument();
		expect(within(why).getByText(/beyond the expected standby window for its 30 min timer/)).toBeInTheDocument();
		expect(within(why).getByRole('link', { name: 'See the Sleep inspection' })).toHaveAttribute('href', '/inspection');
		expect(screen.getByText(/Unloads the drivetemp/)).toBeInTheDocument();
		expect(screen.getByText('No SATA disk temperatures in TrueNAS.')).toBeInTheDocument();
		expect(screen.getByRole('link', { name: 'NAS-137887 (upstream bug)' })).toHaveAttribute(
			'href',
			'https://ixsystems.atlassian.net/browse/NAS-137887',
		);
	});

	test('copies the script exactly as served', async () => {
		const { container } = show(remedyFixture());
		const script = container.querySelector('[data-artefact="script"]') as HTMLElement;
		await userEvent.click(within(script).getByRole('button', { name: /^Copy/ }));
		expect(writeText).toHaveBeenCalledWith('#!/bin/sh\nlogger -t spindown "ran"\n');
		expect(await within(script).findByText('Copied')).toBeInTheDocument();
	});

	test('copies a single step value, such as the init command', async () => {
		const { container } = show(remedyFixture());
		const init = container.querySelector('[data-artefact="init"]') as HTMLElement;
		const row = within(init).getByText('/bin/sh /mnt/fast/spinwatch/spindown.sh').closest('li') as HTMLElement;
		await userEvent.click(within(row).getByRole('button'));
		expect(writeText).toHaveBeenCalledWith('/bin/sh /mnt/fast/spinwatch/spindown.sh');
		expect(within(init).getByText('60')).toBeInTheDocument();
	});

	test('a failed copy says so instead of claiming success', async () => {
		writeText.mockImplementation(() => Promise.reject(new Error('denied')));
		const { container } = show(remedyFixture());
		const script = container.querySelector('[data-artefact="script"]') as HTMLElement;
		await userEvent.click(within(script).getByRole('button', { name: /^Copy/ }));
		expect(await within(script).findByText('Select and copy')).toBeInTheDocument();
	});

	test('picking another pool re-renders every path for it', async () => {
		const { container } = show(remedyFixture());
		expect(screen.getByText('/mnt/fast/spinwatch/spindown.sh')).toBeInTheDocument();
		await userEvent.selectOptions(screen.getByRole('combobox'), 'pool2');
		expect(screen.getByText('/mnt/pool2/spinwatch/spindown.sh')).toBeInTheDocument();
		expect(container.textContent).not.toContain('/mnt/fast/');
	});

	test('a single host needs no picker', () => {
		const r = remedyFixture();
		r.diy!.variants = r.diy!.variants.slice(0, 1);
		show(r);
		expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
		expect(screen.getByText('Script location')).toBeInTheDocument();
	});

	test('the two paths are tabs, do-it-yourself first', async () => {
		show(remedyFixture());
		expect(screen.getByRole('tab', { name: 'Do it yourself' })).toHaveAttribute('aria-selected', 'true');
		expect(screen.queryByRole('button', { name: 'Preview the change' })).toBeNull();
		await userEvent.click(screen.getByRole('tab', { name: 'SpinWatch managed' }));
		expect(screen.getByRole('button', { name: 'Preview the change' })).toBeInTheDocument();
		expect(screen.queryByRole('combobox')).toBeNull();
	});

	test('a fix SpinWatch applied opens on the managed tab', () => {
		show(
			remedyFixture({
				status: { state: 'applied_by_spinwatch', summary: 's', facts: [], in_effect: true, confirmed: true },
			}),
		);
		expect(screen.getByRole('tab', { name: 'SpinWatch managed' })).toHaveAttribute('aria-selected', 'true');
	});

	test('the managed path shows, disabled, with its reason', async () => {
		const { container } = show(remedyFixture());
		await userEvent.click(screen.getByRole('tab', { name: 'SpinWatch managed' }));
		const managed = container.querySelector('[data-path="managed"]') as HTMLElement;
		expect(within(managed).getByRole('button', { name: 'Preview the change' })).toBeDisabled();
		expect(within(managed).getByText(/SYSTEM_CRON_WRITE role, entered below/)).toBeInTheDocument();
	});

	test('undo sits behind a disclosure and carries the reload command', () => {
		const { container } = show(remedyFixture());
		const undo = container.querySelector('.sw-remedy__undo') as HTMLDetailsElement;
		expect(undo.open).toBe(false);
		expect(within(undo).getByText('sudo modprobe drivetemp')).toBeInTheDocument();
	});

	test('not offered: no script, no steps and no managed path, only the reason', () => {
		const { container } = show(
			remedyFixture({
				offered: false,
				not_offered: 'No drive shows its idle timer being reset.',
				evidence: [],
				diy: null,
			}),
		);
		expect(screen.getByText('Not offered')).toBeInTheDocument();
		expect(screen.getByText('No drive shows its idle timer being reset.')).toBeInTheDocument();
		expect(container.querySelector('[data-artefact]')).toBeNull();
		expect(container.querySelector('[data-path]')).toBeNull();
		expect(container.querySelector('[data-section="why"]')).toBeNull();
	});

	test('a version note is shown when the release is not the one targeted', () => {
		const r = remedyFixture({
			version: {
				targets: ['25.10'],
				verified_in: 'TS-25.10.7',
				nas: '26.0.0',
				gate: 'untargeted',
				note: 'Verified on TrueNAS 25.10 (TS-25.10.7); this NAS runs 26.0.0.',
			},
		});
		const { container } = show(r);
		expect(container.querySelector('[data-section="version"]')).toHaveTextContent('this NAS runs 26.0.0');
	});

	test('names the status', () => {
		show(remedyFixture());
		expect(screen.getByText('Status unknown')).toBeInTheDocument();
	});

	test('a fix with tagged entries says they outlive the app (#485)', () => {
		const { container } = show(
			remedyFixture({
				status: { state: 'applied_by_hand', summary: 'In effect.', facts: [], in_effect: true, confirmed: true },
			}),
		);
		const note = container.querySelector('[data-section="outlives"]') as HTMLElement;
		expect(note).toHaveTextContent(/Removing the app leaves this fix's entries in TrueNAS/);
		expect(note).toHaveTextContent('SpinWatch:truenas-spindown');
	});

	test('no tagged entries, no removal note', () => {
		for (const [state, confirmed] of [
			['not_applied', false],
			['applied_by_hand', false],
		] as const) {
			const { container, unmount } = show(
				remedyFixture({ status: { state, summary: '', facts: [], in_effect: true, confirmed } }),
			);
			expect(container.querySelector('[data-section="outlives"]')).toBeNull();
			unmount();
		}
	});

	test('shows a recorded status with the facts it was judged on', () => {
		const { container } = show(
			remedyFixture({
				status: {
					state: 'lapsed',
					summary: 'It was in effect, but the temperature driver is loaded again.',
					facts: [
						{ label: 'Temperature driver (drivetemp)', value: 'loaded' },
						{ label: 'Cron job', value: '1 in place' },
					],
					in_effect: false,
					confirmed: true,
				},
			}),
		);
		expect(screen.getByText('Lapsed')).toBeInTheDocument();
		const status = container.querySelector('[data-section="status"]') as HTMLElement;
		expect(status).toHaveAttribute('data-state', 'lapsed');
		expect(within(status).getByText('Temperature driver (drivetemp)')).toBeInTheDocument();
		expect(within(status).getByText('loaded')).toBeInTheDocument();
		expect(within(status).getByText(/loaded again/)).toBeInTheDocument();
	});

	for (const [state, label] of [
		['not_applied', 'Not applied'],
		['applied_by_hand', 'Applied by hand'],
		['applied_by_spinwatch', 'Applied by SpinWatch'],
		['partial', 'Partly in effect'],
		['drifted', 'Drifted'],
	] as const) {
		test(`labels ${state}`, () => {
			show(remedyFixture({ status: { state, summary: 's', facts: [], in_effect: true, confirmed: true } }));
			expect(screen.getByText(label)).toBeInTheDocument();
		});
	}

	for (const state of ['applied_by_hand', 'applied_by_spinwatch'] as const) {
		test(`${state} without both entries in place says only what was seen`, () => {
			show(remedyFixture({ status: { state, summary: 's', facts: [], in_effect: true, confirmed: false } }));
			expect(screen.getByText('Temperature checks disabled')).toBeInTheDocument();
			expect(screen.queryByText(/Applied by/)).toBeNull();
		});

		test(`${state} with the driver loaded again waits for the hourly run`, () => {
			show(remedyFixture({ status: { state, summary: 's', facts: [], in_effect: false, confirmed: true } }));
			expect(screen.getByText('Awaiting hourly run')).toBeInTheDocument();
			expect(screen.queryByText(/Applied by|Temperature checks disabled/)).toBeNull();
		});
	}

	test('an active fix whose evidence went away does not read as not offered', () => {
		show(
			remedyFixture({
				offered: false,
				not_offered: 'No drive shows its idle timer being reset.',
				evidence: [],
				status: { state: 'applied_by_hand', summary: 'In effect.', facts: [], in_effect: null, confirmed: false },
			}),
		);
		expect(screen.queryByText('No drive shows its idle timer being reset.')).toBeNull();
	});

	test('a state this bundle does not know reads as unknown instead of breaking the page', () => {
		const status = { state: 'from_a_newer_server', summary: 's', facts: [] } as unknown as RemedyView['status'];
		show(remedyFixture({ status }));
		expect(screen.getByText('Status unknown')).toBeInTheDocument();
	});
});
