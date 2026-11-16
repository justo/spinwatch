// Container healthcheck: busybox wget cannot reach /health once core serves HTTPS.
import { tlsFilesFromEnv } from './tls';

const scheme = tlsFilesFromEnv() ? 'https' : 'http';
const url = `${scheme}://localhost:${process.env.PORT ?? '3000'}/health`;
try {
	const res = await fetch(url, { tls: { rejectUnauthorized: false }, signal: AbortSignal.timeout(4000) });
	process.exit(res.ok ? 0 : 1);
} catch {
	process.exit(1);
}
