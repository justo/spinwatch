import { vi, beforeEach } from 'vitest';
import { render, screen, within, act } from '@testing-library/react';
import { Link, MemoryRouter, Route, Routes } from 'react-router';
import Settings from '../pages/Settings';
import { api } from '../api';
import { useStore } from '../store';
import { TimeFormatProvider } from '../hooks/useTimeFormat';
import { resetSystemChangesEnabledForTests } from '../hooks/useSystemChangesEnabled';

// Needs the auth context; covered on its own in AccountCard.test.tsx.
vi.mock('../components/AccountCard', () => ({ AccountCard: () => null }));

const TRACING_OFF = { requested: false, effective: { state: 'off' as const, since_ms: null } };
const AT_BOOT = { stored: null, current: 'info' as const, boot: 'info' as const, applied: true };

beforeEach(() => {
	vi.restoreAllMocks();
	resetSystemChangesEnabledForTests();
	useStore.getState().dropSettingsEdits();
	useStore.setState({ settingsReplaced: false });
	Element.prototype.scrollIntoView = vi.fn();
	vi.spyOn(api, 'getConfig').mockResolvedValue({
		poll_interval_seconds: '30',
		retention_days: '0',
		continuous_attribution_enabled: 'true',
	});
	vi.spyOn(api, 'getPoolMonitoring').mockResolvedValue([]);
	vi.spyOn(api, 'getEnhancedTracing').mockResolvedValue(TRACING_OFF);
	vi.spyOn(api, 'getLogLevels').mockResolvedValue({ core: AT_BOOT, probe: AT_BOOT });
	vi.spyOn(api, 'getNotifications').mockResolvedValue({ configured: false, min_severity: 'warn' });
	vi.spyOn(api, 'getApiKeys').mockResolvedValue([]);
	vi.spyOn(api, 'getPlatformStatus').mockResolvedValue({ credential: null, probe: null });
	vi.spyOn(api, 'getRemedyWriteKey').mockResolvedValue({ configured: false });
});

export function page(hash = '') {
	return render(
		<TimeFormatProvider>
			<MemoryRouter initialEntries={[`/settings${hash}`]}>
				<Link to="/elsewhere">Elsewhere</Link>
				<Link to="/settings">Back to Settings</Link>
				<Routes>
					<Route path="/settings" element={<Settings />} />
					<Route path="/elsewhere" element={<p>Another page</p>} />
				</Routes>
			</MemoryRouter>
		</TimeFormatProvider>,
	);
}

export const panel = () => screen.getByRole('region', { name: 'Changes' });
export const list = (name: string) => within(panel()).queryByRole('list', { name })?.textContent ?? null;

export async function saveChange() {
	await act(async () => screen.getByRole('button', { name: 'Save 1 change' }).click());
}
