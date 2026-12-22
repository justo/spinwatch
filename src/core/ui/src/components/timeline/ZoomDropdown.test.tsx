import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, test, vi } from 'vitest';
import { ZoomDropdown } from './ZoomDropdown';

afterEach(() => vi.restoreAllMocks());

const open = () => fireEvent.click(screen.getByRole('button', { name: /zoom/ }));

test('portals the preset list to the body, out of the clipped panel', () => {
	const { container } = render(<ZoomDropdown value="24h" onChange={() => {}} />);
	open();
	const list = screen.getByRole('menu');
	expect(container.contains(list)).toBe(false);
	expect(list.parentElement?.parentElement).toBe(document.body);
	expect(list.style.position).toBe('fixed');
	expect(screen.getByRole('button', { name: /zoom/ })).toHaveAttribute('aria-expanded', 'true');
});

test('right-aligns the list to the button and keeps it inside the viewport', () => {
	vi.spyOn(HTMLElement.prototype, 'offsetWidth', 'get').mockReturnValue(92);
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	button.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 240, right: 300 }) as DOMRect;
	open();
	const list = screen.getByRole('menu');
	expect(list.style.left).toBe('208px');
	expect(list.style.top).toBe('124px');
});

test('picking a preset commits it and closes the list', () => {
	const onChange = vi.fn();
	render(<ZoomDropdown value="24h" onChange={onChange} />);
	open();
	fireEvent.click(screen.getByRole('menuitemradio', { name: '7D' }));
	expect(onChange).toHaveBeenCalledWith('7d');
	expect(screen.queryByRole('menu')).toBeNull();
});

test('a click away or Escape closes it', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	open();
	fireEvent.click(screen.getByRole('menu').previousElementSibling as Element);
	expect(screen.queryByRole('menu')).toBeNull();
	open();
	fireEvent.keyDown(document, { key: 'Escape' });
	expect(screen.queryByRole('menu')).toBeNull();
});

test('clicks and pointer movement in the list do not reach the timeline behind it', () => {
	const clicks = vi.fn();
	const moves = vi.fn();
	render(
		<div onClick={clicks} onPointerMove={moves}>
			<ZoomDropdown value="24h" onChange={() => {}} />
		</div>,
	);
	open();
	fireEvent.pointerMove(screen.getByRole('menu'));
	fireEvent.click(screen.getByRole('menuitemradio', { name: '1H' }));
	expect(moves).not.toHaveBeenCalled();
	expect(clicks).not.toHaveBeenCalled();
});

test('Tab walks from the button into the list and back out', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	button.focus();
	open();
	fireEvent.keyDown(button, { key: 'Tab' });
	const first = screen.getByRole('menuitemradio', { name: '30D' });
	expect(document.activeElement).toBe(first);
	fireEvent.keyDown(first, { key: 'Tab', shiftKey: true });
	expect(document.activeElement).toBe(button);
	fireEvent.keyDown(button, { key: 'Tab' });
	const last = screen.getByRole('menuitemradio', { name: '1H' });
	last.focus();
	fireEvent.keyDown(last, { key: 'Tab' });
	// Back on the button, so the browser's own Tab carries on past it.
	expect(document.activeElement).toBe(button);
	fireEvent.focusOut(button, { relatedTarget: document.body });
	expect(screen.queryByRole('menu')).toBeNull();
});

test('focus going nowhere, as when switching windows, leaves the menu open', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	open();
	const item = screen.getByRole('menuitemradio', { name: '6H' });
	item.focus();
	fireEvent.focusOut(item, { relatedTarget: null });
	expect(screen.getByRole('menu')).toBeTruthy();
});

test('Escape from inside the list hands focus back to the button', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	open();
	const item = screen.getByRole('menuitemradio', { name: '6H' });
	item.focus();
	fireEvent.keyDown(item, { key: 'Escape' });
	expect(screen.queryByRole('menu')).toBeNull();
	expect(document.activeElement).toBe(button);
});

test('the trigger names the menu it controls and the menu marks the active preset', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	expect(button).toHaveAttribute('aria-haspopup', 'menu');
	expect(button).not.toHaveAttribute('aria-controls');
	open();
	expect(button.getAttribute('aria-controls')).toBe(screen.getByRole('menu').id);
	expect(screen.getByRole('menuitemradio', { name: '24H' })).toHaveAttribute('aria-checked', 'true');
	expect(screen.getByRole('menuitemradio', { name: '7D' })).toHaveAttribute('aria-checked', 'false');
});

test('arrow keys move between the presets', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	open();
	const first = screen.getByRole('menuitemradio', { name: '30D' });
	first.focus();
	fireEvent.keyDown(first, { key: 'ArrowDown' });
	expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: '7D' }));
	fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' });
	fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' });
	expect(document.activeElement).toBe(screen.getByRole('menuitemradio', { name: '1H' }));
});

test('follows the button when the layout moves it without a scroll', async () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	button.getBoundingClientRect = () => ({ top: 100, bottom: 120, left: 240, right: 300 }) as DOMRect;
	open();
	expect(screen.getByRole('menu').style.top).toBe('124px');
	button.getBoundingClientRect = () => ({ top: 230, bottom: 250, left: 240, right: 300 }) as DOMRect;
	await waitFor(() => expect(screen.getByRole('menu').style.top).toBe('254px'));
});

test('closes once the button scrolls out of view', async () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	open();
	button.getBoundingClientRect = () => ({ top: -60, bottom: -40, left: 240, right: 300 }) as DOMRect;
	await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
});

test('focus moving elsewhere closes it', () => {
	render(
		<>
			<button type="button">elsewhere</button>
			<ZoomDropdown value="24h" onChange={() => {}} />
		</>,
	);
	const button = screen.getByRole('button', { name: /zoom/ });
	button.focus();
	open();
	act(() => screen.getByRole('button', { name: 'elsewhere', hidden: true }).focus());
	expect(screen.queryByRole('menu')).toBeNull();
});

test('a click away hands focus back to the button', () => {
	render(<ZoomDropdown value="24h" onChange={() => {}} />);
	const button = screen.getByRole('button', { name: /zoom/ });
	open();
	screen.getByRole('menuitemradio', { name: '6H' }).focus();
	const backdrop = screen.getByRole('menu').previousElementSibling as Element;
	// The default would move focus to the body before the close could restore it.
	expect(fireEvent.mouseDown(backdrop)).toBe(false);
	fireEvent.click(backdrop);
	expect(screen.queryByRole('menu')).toBeNull();
	expect(document.activeElement).toBe(button);
});
