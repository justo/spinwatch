import { act, render } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { beforeEach, expect, test } from 'vitest';
import { useStore } from '../store';
import { DAY } from '../components/timeline/lib/timeWindow';
import { makeDisk } from '../test/diskFixture';
import Timeline from './Timeline';

const visit = () => {
	useStore.setState({ views: {} });
	return render(
		<MemoryRouter>
			<Timeline />
		</MemoryRouter>,
	);
};
const view = () => useStore.getState().views.timeline!;
const pick = (patch: Parameters<ReturnType<typeof useStore.getState>['setView']>[1]) =>
	act(() => useStore.getState().setView('timeline', patch));

beforeEach(() => useStore.getState().setDrives([makeDisk({ pool: 'tank' })]));

test('reopens on the preset last picked, which zooming by hand does not replace', () => {
	const first = visit();
	expect(view().preset).toBe('24h');
	pick({ preset: '7d' });
	pick({ preset: null, start: 1, end: 2 });
	first.unmount();

	visit();
	expect(view().preset).toBe('7d');
	expect(view().end - view().start).toBe(7 * DAY);
});

test('ignores a stored preset this build does not have', () => {
	localStorage.setItem('spinwatch:timeline:preset', '"90d"');
	visit();
	expect(view().preset).toBe('24h');
});
