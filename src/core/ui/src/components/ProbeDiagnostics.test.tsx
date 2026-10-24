import { describe, test, expect, vi, afterEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ProbeDiagnostics } from './ProbeDiagnostics';
import type { CompatCheck, ProbeCompat } from '../api';

afterEach(() => {
	vi.restoreAllMocks();
});

const zfsTooOld: CompatCheck = {
	name: 'zfs',
	required: '>=2.3.0',
	found: '2.2.2',
	status: 'fail',
	detail: 'the host has zfs 2.2.2 but the probe needs >= 2.3.0. Upgrade the host zfs',
};

const journalctlMissing: CompatCheck = {
	name: 'journalctl',
	required: 'present',
	found: '',
	status: 'warn',
	detail: 'the host does not provide journalctl',
};

const hdparmOk: CompatCheck = {
	name: 'hdparm',
	required: 'present',
	found: '9.65',
	status: 'ok',
	detail: '',
};

function compat(checks: CompatCheck[]): ProbeCompat {
	return { ok: false, checks };
}

describe('ProbeDiagnostics', () => {
	test('renders failing checks with their required and found values', () => {
		render(<ProbeDiagnostics compat={compat([zfsTooOld])} />);

		expect(screen.getByText('zfs')).toBeTruthy();
		expect(screen.getByText('>=2.3.0')).toBeTruthy();
		expect(screen.getByText('2.2.2')).toBeTruthy();
		// The remediation is the point of the view.
		expect(screen.getByText(/Upgrade the host zfs/)).toBeTruthy();
	});

	test('groups failures separately from degradations', () => {
		render(<ProbeDiagnostics compat={compat([zfsTooOld, journalctlMissing])} />);

		expect(screen.getByText('Must fix (1)')).toBeTruthy();
		expect(screen.getByText('Degraded (1)')).toBeTruthy();
	});

	test('an empty found value reads as "not found" rather than blank', () => {
		render(<ProbeDiagnostics compat={compat([journalctlMissing])} />);
		expect(screen.getByText('not found')).toBeTruthy();
	});

	test('passing checks are summarised, not listed in full', () => {
		render(<ProbeDiagnostics compat={compat([zfsTooOld, hdparmOk])} />);
		expect(screen.getByText('Passing (1)')).toBeTruthy();
		expect(screen.getByText('hdparm')).toBeTruthy();
	});

	// A verdict with no detail must still say something useful — the operator
	// needs to be pointed somewhere, not shown a blank page.
	test('a failing verdict with no checks still explains itself', () => {
		render(<ProbeDiagnostics compat={compat([])} />);
		expect(screen.getByText(/no check detail/i)).toBeTruthy();
		expect(screen.getByText(/logs will say more/i)).toBeTruthy();
	});
});
