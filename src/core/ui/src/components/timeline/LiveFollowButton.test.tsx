import { describe, it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { LiveFollowButton } from './LiveFollowButton';
import { HOUR } from './lib/timeWindow';

const NOW = 1_000 * HOUR;
const at = (end: number) => ({ start: end - HOUR, end });
const renderBtn = (end: number, follow = false) =>
	render(<LiveFollowButton follow={follow} window={at(end)} now={NOW} onToggle={() => {}} />);

describe('LiveFollowButton', () => {
	it('points right when the live edge is past the window', () => {
		renderBtn(NOW - 3 * HOUR);
		expect(screen.getByTestId('arrow-right')).toBeInTheDocument();
	});

	it('points left when the window is past the live edge', () => {
		renderBtn(NOW + 3 * HOUR);
		expect(screen.getByTestId('arrow-left')).toBeInTheDocument();
	});

	it('shows no arrow at the live edge or while following', () => {
		renderBtn(NOW);
		expect(screen.queryByTestId(/arrow-/)).toBeNull();
		renderBtn(NOW - 3 * HOUR, true);
		expect(screen.queryByTestId(/arrow-/)).toBeNull();
	});
});
