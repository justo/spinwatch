import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, test, expect } from 'vitest';
import { PlatformExpiryBanner } from './PlatformExpiryBanner';
import type { PlatformStatus } from '../api';

const inDays = (n: number) => new Date(Date.now() + n * 24 * 60 * 60 * 1000).toISOString();

function show(platform: PlatformStatus | null) {
	render(
		<MemoryRouter>
			<PlatformExpiryBanner platform={platform} />
		</MemoryRouter>,
	);
}

const connected = (key?: { expires_at?: string }): PlatformStatus => ({
	credential: null,
	probe: { state: 'connected', key_configured: true, capabilities: [], key },
});

describe('PlatformExpiryBanner (#243)', () => {
	test('warns a week out', () => {
		show(connected({ expires_at: inDays(4) }));
		expect(screen.getByText(/expires in 4 days/)).toBeInTheDocument();
	});

	test('an already-expired key says the reading has stopped', () => {
		show(connected({ expires_at: inDays(-1) }));
		expect(screen.getByText(/has expired/)).toBeInTheDocument();
		expect(screen.getByText(/stopped reading/)).toBeInTheDocument();
	});

	// The common case: a key created without an expiry must never show a banner.
	test('says nothing for a key with no expiry, no probe, or no status yet', () => {
		show(connected({}));
		show(connected(undefined));
		show({ credential: null, probe: null });
		show(null);
		expect(screen.queryByRole('link')).toBeNull();
	});

	test('stays quiet well ahead of the window', () => {
		show(connected({ expires_at: inDays(60) }));
		expect(screen.queryByRole('link')).toBeNull();
	});
});
