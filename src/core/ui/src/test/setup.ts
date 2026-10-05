import '@testing-library/jest-dom/vitest';
import { vi } from 'vitest';

// Unit tests run offline. Store/component code that calls fetch without its own
// mock (e.g. loadHistory's best-effort activity fetch) gets a fast rejection
// instead of leaking a real socket to the dev server on :3000. Tests that need
// specific responses stub fetch or mock '../api' themselves.
vi.stubGlobal(
	'fetch',
	vi.fn(() => Promise.reject(new Error('fetch is stubbed in unit tests'))),
);
