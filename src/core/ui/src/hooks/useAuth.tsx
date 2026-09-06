import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { auth as authApi, AUTH_EXPIRED_EVENT, type AuthStatus } from '../api';

interface AuthState {
	/** null while the initial status check is in flight. */
	status: AuthStatus | null;
	login: (username: string, password: string) => Promise<void>;
	logout: () => Promise<void>;
	refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<AuthStatus | null>(null);

	const refresh = useCallback(async () => {
		try {
			setStatus(await authApi.status());
		} catch {
			// Network/server error — treat as "not authenticated, not unclaimed" so
			// the user lands on the login page rather than a blank app or, worse, a
			// setup form for an instance that already has an admin.
			setStatus({ setup_required: false, authenticated: false, user: null });
		}
	}, []);

	useEffect(() => {
		refresh();
	}, [refresh]);

	// A 401 from any API call means the session lapsed — drop to login.
	useEffect(() => {
		const onExpired = () => setStatus(s => (s ? { ...s, authenticated: false } : s));
		window.addEventListener(AUTH_EXPIRED_EVENT, onExpired);
		return () => window.removeEventListener(AUTH_EXPIRED_EVENT, onExpired);
	}, []);

	const login = useCallback(
		async (username: string, password: string) => {
			await authApi.login(username, password);
			await refresh();
		},
		[refresh],
	);

	const logout = useCallback(async () => {
		try {
			await authApi.logout();
		} finally {
			setStatus(s => (s ? { ...s, authenticated: false, user: null } : s));
		}
	}, []);

	return <AuthContext.Provider value={{ status, login, logout, refresh }}>{children}</AuthContext.Provider>;
}

export function useAuth(): AuthState {
	const ctx = useContext(AuthContext);
	if (!ctx) throw new Error('useAuth must be used within AuthProvider');
	return ctx;
}
