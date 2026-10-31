// A SMART self-test, which `causes/journal.ts` names from middlewared's sudo record.

import type { Guidance } from '../types';

const MW = 'https://github.com/truenas/middleware/blob/TS-25.10.7/src/middlewared/middlewared';
const SMARTCTL =
	'https://github.com/smartmontools/smartmontools/blob/0c0bada5eedb759c9d7bb50ff54959cf0809c5a9/smartmontools/smartctl.8.in';
const WEBUI = 'https://github.com/truenas/webui/blob/TS-25.10.7/src/app/pages/system/advanced/cron/cron-card';

export const smartTest: Guidance = {
	id: 'smart-test',
	label: 'SMART self-test',
	category: 'system',
	expected: true,
	advice:
		'A scheduled SMART self-test ran on the drives. A short test usually finishes in under ten minutes; a ' +
		'long test scans the whole surface and can keep a drive spinning for several hours. Since 25.04 TrueNAS ' +
		'has no SMART test screen: upgrading turned each old SMART test schedule into a cron job running ' +
		'`midclt call disk.smart_test`, listed under System → Advanced Settings → Cron Jobs. Change or disable it ' +
		'there. Running long tests less often, or at an hour the drives are already awake, costs the least sleep; ' +
		'turning them off trades sleep for catching a failing drive later.',
	sources: [
		`${MW}/alembic/versions/25.10/2025-03-20_11-52_drop_smart.py#L105-L114`,
		`${MW}/plugins/disk_/smart.py#L5-L14`,
		`${SMARTCTL}#L2119-L2120`,
		`${SMARTCTL}#L2140-L2141`,
		`${WEBUI}/cron-card.component.html#L5`,
	],
};
