import { it, expect } from 'vitest';
import { render, screen } from '@testing-library/react';
import { useStore } from '../../store';
import { makeDisk } from '../../test/diskFixture';
import { seriesFromSegments } from './lib/stateSeries';
import { HOUR } from './lib/timeWindow';
import { PoolTimelinePanel } from './PoolTimelinePanel';
import { paletteFor } from './tracks/powerStatePalette';

it('colours only the affected drive and keeps roles and SSD counts without health labels or tooltips', () => {
	const now = 1000 * HOUR;
	const active = seriesFromSegments([{ startedAt: now - 24 * HOUR, endedAt: null, state: 'active' }]);
	useStore.setState({
		stateSeries: { 'SER-A': active, 'SER-B': active },
		poolStatus: { tank: { name: 'tank', unmonitored_ssds: [{ class: 'cache', count: 2 }] } },
	});
	const drives = [
		makeDisk({ serial: 'SER-A', vdev_state: 'FAULTED', vdev_class: 'data', vdev_group: 'raidz2-0' }),
		makeDisk({ id: 2, serial: 'SER-B', device: '/dev/sdb', vdev_state: 'ONLINE', vdev_class: 'spare' }),
	];
	const { container } = render(<PoolTimelinePanel pool="tank" group="g" now={now} drives={drives} defaultOpen />);

	const band = (id: string) => container.querySelector(`[data-track-id="${id}"] [data-state="active"]`);
	expect(band('disk:SER-A')).toHaveStyle({ background: paletteFor('active', 'critical').fill });
	expect(band('disk:SER-B')).toHaveStyle({ background: paletteFor('active').fill });
	expect(band('power')).toHaveStyle({ background: paletteFor('active').fill });
	expect(container).not.toHaveTextContent(/FAULTED|ONLINE/);
	expect(screen.queryByTitle(/FAULTED|ONLINE/)).toBeNull();
	expect(screen.getByText(/raidz2-0/)).toBeInTheDocument();
	expect(screen.getByText(/spare/)).toBeInTheDocument();
	expect(screen.getByText('+2 cache SSDs · not monitored')).toBeInTheDocument();
});
