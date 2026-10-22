import { describe, test, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { ErrorBoundary } from './ErrorBoundary';

function Boom({ when }: { when: boolean }) {
	if (when) throw new Error('kaboom');
	return <p>fine</p>;
}

describe('ErrorBoundary', () => {
	test('renders the fallback in place of a subtree that throws, keeping its siblings', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		render(
			<>
				<nav>still here</nav>
				<ErrorBoundary fallback={e => <p>failed: {e.message}</p>}>
					<Boom when />
				</ErrorBoundary>
			</>,
		);
		expect(screen.getByText('failed: kaboom')).toBeInTheDocument();
		expect(screen.getByText('still here')).toBeInTheDocument();
	});

	test('a new resetKey clears the error', () => {
		vi.spyOn(console, 'error').mockImplementation(() => {});
		const fallback = (e: Error) => <p>failed: {e.message}</p>;
		const { rerender } = render(
			<ErrorBoundary resetKey="/a" fallback={fallback}>
				<Boom when />
			</ErrorBoundary>,
		);
		expect(screen.getByText('failed: kaboom')).toBeInTheDocument();

		rerender(
			<ErrorBoundary resetKey="/b" fallback={fallback}>
				<Boom when={false} />
			</ErrorBoundary>,
		);
		expect(screen.getByText('fine')).toBeInTheDocument();
	});
});
