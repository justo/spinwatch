import { describe, test, expect, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Segmented } from './Segmented';

describe('Segmented', () => {
	test('reports a new choice but not the one already selected', async () => {
		const onChange = vi.fn();
		const options = [
			{ key: '24h', label: '24h' },
			{ key: '7d', label: '7d' },
		];
		render(<Segmented label="Window" options={options} value="24h" onChange={onChange} />);

		await userEvent.click(screen.getByRole('radio', { name: '24h' }));
		expect(onChange).not.toHaveBeenCalled();
		await userEvent.click(screen.getByRole('radio', { name: '7d' }));
		expect(onChange).toHaveBeenCalledExactlyOnceWith('7d');
	});
});
