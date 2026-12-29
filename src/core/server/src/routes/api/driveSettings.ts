import { Hono } from 'hono';
import type { Database } from 'bun:sqlite';
import { log, errString } from '../../log';
import {
	type DriveSettingsProbe,
	failed,
	parseChanges,
	readDriveSettings,
	readFailure,
	saveDriveSettings,
} from '../../remedyActions/driveSettings';

const NO_PROBE = 'No probe is configured.';

export function driveSettingsRoutes(db: Database, probe?: DriveSettingsProbe | null) {
	const app = new Hono();

	app.get('/drive-settings', async c => {
		if (!probe) return c.json({ error: NO_PROBE }, 503);
		try {
			return c.json(await readDriveSettings(db, probe));
		} catch (e) {
			log.debug('drive settings not read', { err: errString(e) });
			return c.json({ error: readFailure(e) }, 503);
		}
	});

	app.post('/drive-settings', async c => {
		// No cross-origin request can set this header without a preflight, as on the remedy routes.
		if (c.req.header('x-spinwatch-confirm') !== 'drive-settings') {
			return c.json({ error: 'missing confirmation header' }, 400);
		}
		if (!probe) return c.json(failed('unavailable', NO_PROBE), 503);
		const changes = parseChanges(await c.req.json().catch(() => null));
		if (!changes) return c.json(failed('invalid', 'No valid changes were sent.'), 400);
		return c.json(await saveDriveSettings(db, probe, changes));
	});

	return app;
}
