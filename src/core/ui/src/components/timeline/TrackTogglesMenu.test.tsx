import { fireEvent, render, screen } from '@testing-library/react';
import { expect, test, vi } from 'vitest';
import type { TrackConfig } from '../../store/timelineSlice';
import { TrackConfigProvider } from './TrackConfigContext';
import { TrackTogglesMenu } from './TrackTogglesMenu';

test('portals the menu to the body and toggles a track', () => {
	const setTrackConfig = vi.fn();
	const tracks = { showProcessEvents: true, showPlatterIo: false, nowMarkerStyle: 'line' } as TrackConfig;
	const { container } = render(
		<TrackConfigProvider value={{ tracks, setTrackConfig }}>
			<TrackTogglesMenu />
		</TrackConfigProvider>,
	);
	fireEvent.click(screen.getByRole('button', { name: 'Track options' }));
	const menu = screen.getByRole('menu');
	expect(container.contains(menu)).toBe(false);
	expect(menu.style.position).toBe('fixed');
	fireEvent.click(screen.getByRole('menuitemcheckbox', { name: /platter/ }));
	expect(setTrackConfig).toHaveBeenCalledWith({ showPlatterIo: true });
});

test('items say what they are and whether they are on', () => {
	const tracks = { showProcessEvents: true, showPlatterIo: false, nowMarkerStyle: 'caret' } as TrackConfig;
	render(
		<TrackConfigProvider value={{ tracks, setTrackConfig: () => {} }}>
			<TrackTogglesMenu />
		</TrackConfigProvider>,
	);
	const button = screen.getByRole('button', { name: 'Track options' });
	fireEvent.click(button);
	expect(button).toHaveAttribute('aria-haspopup', 'menu');
	expect(button.getAttribute('aria-controls')).toBe(screen.getByRole('menu').id);
	expect(screen.getByRole('menuitemcheckbox', { name: 'process' })).toHaveAttribute('aria-checked', 'true');
	expect(screen.getByRole('menuitemcheckbox', { name: 'platter i/o' })).toHaveAttribute('aria-checked', 'false');
	const marker = screen.getByRole('group', { name: 'NOW MARKER' });
	expect(marker).toContainElement(screen.getByRole('menuitemradio', { name: 'caret' }));
	expect(screen.getByRole('menuitemradio', { name: 'caret' })).toHaveAttribute('aria-checked', 'true');
	expect(screen.getByRole('menuitemradio', { name: 'line' })).toHaveAttribute('aria-checked', 'false');
});
