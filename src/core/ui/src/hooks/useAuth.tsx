import { createContext, useCallback, useContext, useEffect, useState, type ReactNode } from 'react';
import { auth as authApi, AUTH_EXPIRED_EVENT, SessionExpiredError, type AuthStatus } from '../api';

interface AuthState {
	/** null while the initial status check is in flight. */
	status: AuthStatus | null;
	statusFailed: boolean;
	statusPending: boolean;
	logoutFailed: boolean;
	login: (username: string, password: string) => Promise<void>;
	logout: () => Promise<void>;
	refresh: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
	const [status, setStatus] = useState<AuthStatus | null>(null);
	const [statusFailed, setStatusFailed] = useState(false);
	const [statusPending, setStatusPending] = useState(true);
	const [logoutFailed, setLogoutFailed] = useState(false);

	const refresh = useCallback(async () => {
		setStatusPending(true);
		try {
			setStatus(await authApi.status());
			setStatusFailed(false);
		} catch {
			// Never "unclaimed" on an error: that would offer setup for an instance that has an admin.
			setStatusFailed(true);
		} finally {
			setStatusPending(false);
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
			setLogoutFailed(false);
			await authApi.login(username, password);
			await refresh();
		},
		[refresh],
	);

	const logout = useCallback(async () => {
		try {
			await authApi.logout();
		} catch (error) {
			setLogoutFailed(!(error instanceof SessionExpiredError));
		} finally {
			setStatus(s => (s ? { ...s, authenticated: false, user: null } : s));
		}
	}, []);

	return (
		<AuthContext.Provider value={{ status, statusFailed, statusPending, logoutFailed, login, logout, refresh }}>
			{children}
		</AuthContext.Provider>
	);
}

export function useAuth(): AuthState {
	const ctx = useContext(AuthContext);
	if (!ctx) throw new Error('useAuth must be used within AuthProvider');
	return ctx;
}
