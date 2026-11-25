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
				<span title="zpool: DEGRADED">DEGRADED</span>
			</>,
		);
		tap(screen.getByText('DEGRADED'));
		expect(screen.getByTestId('touch-title')).toHaveTextContent('zpool: DEGRADED');
		tap(screen.getByText('DEGRADED'));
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
