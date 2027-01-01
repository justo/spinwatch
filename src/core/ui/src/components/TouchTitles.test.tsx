import { describe, expect, it } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { TouchTitles } from './TouchTitles';

function tap(el: Element, pointerType = 'touch') {
	fireEvent.pointerDown(el, { pointerType });
	fireEvent.click(el);
}

describe('TouchTitles', () => {
	it('shows a passive element’s title on a touch tap, and hides it on a second', () => {
		render(
			<>
				<TouchTitles />
				<span title="Role and vdev in zpool status">raidz2-0</span>
			</>,
		);
		tap(screen.getByText('raidz2-0'));
		expect(screen.getByTestId('touch-title')).toHaveTextContent('Role and vdev in zpool status');
		tap(screen.getByText('raidz2-0'));
		expect(screen.queryByTestId('touch-title')).toBeNull();
	});

	it('leaves mouse clicks and interactive elements alone', () => {
		render(
			<>
				<TouchTitles />
				<span title="tip">passive</span>
				<button type="button" title="Sleep pool">
					sleep
				</button>
			</>,
		);
		tap(screen.getByText('passive'), 'mouse');
		tap(screen.getByText('sleep'));
		expect(screen.queryByTestId('touch-title')).toBeNull();
	});
});
