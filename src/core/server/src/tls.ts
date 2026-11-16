import { createHash, createPrivateKey, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'bun';
import { log } from './log';

export type TlsFiles = { certFile: string; keyFile: string };
export type TlsPair = { cert: string; key: string; fingerprint: string; subject: string; validTo: string };

export function tlsFilesFromEnv(env: NodeJS.ProcessEnv = process.env): TlsFiles | null {
	const certFile = (env.TLS_CERT_FILE ?? '').trim();
	const keyFile = (env.TLS_KEY_FILE ?? '').trim();
	if (!certFile && !keyFile) return null;
	if (!certFile || !keyFile) {
		throw new Error(
			`TLS needs both TLS_CERT_FILE and TLS_KEY_FILE; ${certFile ? 'TLS_KEY_FILE' : 'TLS_CERT_FILE'} is unset`,
		);
	}
	return { certFile, keyFile };
}

// Throws unless the files parse and the key belongs to the certificate, so a
// half-written renewal is refused rather than served.
export async function readTlsPair(files: TlsFiles): Promise<TlsPair> {
	const [cert, key] = await Promise.all([readFile(files.certFile, 'utf8'), readFile(files.keyFile, 'utf8')]);
	const x509 = new X509Certificate(cert);
	if (!x509.checkPrivateKey(createPrivateKey(key))) {
		throw new Error(`${files.keyFile} is not the private key for ${files.certFile}`);
	}
	const fingerprint = createHash('sha256').update(cert).update('\0').update(key).digest('hex');
	return { cert, key, fingerprint, subject: x509.subject.replaceAll('\n', ', '), validTo: x509.validTo };
}

export type ServeOptions = {
	port: number;
	fetch: (req: Request, server: Server<undefined>) => Response | Promise<Response>;
	tls: TlsFiles | null;
	reloadIntervalMs?: number;
};

export type CoreServer = { scheme: 'http' | 'https'; stop: () => void };

// Bun's server.reload() ignores `tls`, so a new certificate means a new
// listener. stop(false) only closes the listening socket: open SSE streams
// keep the old certificate until they reconnect.
export async function serveCore(opts: ServeOptions): Promise<CoreServer> {
	const listen = (pair: TlsPair | null) =>
		Bun.serve({
			port: opts.port,
			fetch: opts.fetch,
			// Keeps Bun's error page, with source paths, off the wire.
			development: false,
			// Bun's defaults (10 s idle, 128 MB body) cut the 30 s-ping SSE stream and the 256 MB backup import.
			idleTimeout: 255,
			maxRequestBodySize: 300 * 1024 * 1024,
			...(pair ? { tls: { cert: pair.cert, key: pair.key } } : {}),
		});

	if (!opts.tls) {
		const server = listen(null);
		return { scheme: 'http', stop: () => server.stop(true) };
	}

	const files = opts.tls;
	let pair = await readTlsPair(files);
	let server = listen(pair);
	log.info('serving https', { cert: files.certFile, subject: pair.subject, valid_to: pair.validTo });

	let lastError = '';
	const check = async () => {
		let next: TlsPair;
		try {
			next = await readTlsPair(files);
		} catch (err) {
			const msg = String(err);
			if (msg !== lastError) log.warn('certificate files unreadable; keeping the current one', { err: msg });
			lastError = msg;
			return;
		}
		lastError = '';
		if (next.fingerprint === pair.fingerprint) return;
		server.stop(false);
		try {
			server = listen(next);
			pair = next;
			log.info('certificate reloaded', { subject: next.subject, valid_to: next.validTo });
		} catch (err) {
			log.error('new certificate refused by the server; restored the previous one', { err: String(err) });
			server = listen(pair);
		}
	};
	const timer = setInterval(check, opts.reloadIntervalMs ?? 86_400_000);
	timer.unref();

	return {
		scheme: 'https',
		stop: () => {
			clearInterval(timer);
			server.stop(true);
		},
	};
}
