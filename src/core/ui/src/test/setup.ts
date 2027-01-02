import '@testing-library/jest-dom/vitest';
import { beforeEach, vi } from 'vitest';

// View choices are remembered in localStorage, which one file's tests share.
beforeEach(() => localStorage.clear());

// Unit tests run offline. Store/component code that calls fetch without its own
// mock gets a fast rejection
// instead of leaking a real socket to the dev server on :3000. Tests that need
// specific responses stub fetch or mock '../api' themselves.
vi.stubGlobal(
	'fetch',
	vi.fn(() => Promise.reject(new Error('fetch is stubbed in unit tests'))),
);
