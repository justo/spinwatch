import { Component, type ReactNode } from 'react';

interface Props {
	// A change clears a caught error, so navigating away recovers without a reload.
	resetKey?: unknown;
	fallback: (error: Error) => ReactNode;
	children: ReactNode;
}

interface State {
	error: Error | null;
	resetKey: unknown;
}

// React 19 already reports a caught error to the console (createRoot's onCaughtError).
export class ErrorBoundary extends Component<Props, State> {
	state: State = { error: null, resetKey: this.props.resetKey };

	static getDerivedStateFromError(error: unknown): Partial<State> {
		return { error: error instanceof Error ? error : new Error(String(error)) };
	}

	static getDerivedStateFromProps(props: Props, state: State): Partial<State> | null {
		return Object.is(props.resetKey, state.resetKey) ? null : { error: null, resetKey: props.resetKey };
	}

	render() {
		return this.state.error ? this.props.fallback(this.state.error) : this.props.children;
	}
}
