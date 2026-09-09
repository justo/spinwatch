import { Hono } from 'hono';
import { captureDir, readCapture } from '../../capture';

// Read-only view of a replacement capture. No start/stop route: the script needs
// `zpool events -f` on the host, which core cannot reach.
export function captureRoutes() {
	const app = new Hono();

	app.get('/capture', async c => c.json(await readCapture(captureDir())));

	return app;
}
