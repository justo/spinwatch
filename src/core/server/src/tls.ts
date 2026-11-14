import { createPrivateKey, X509Certificate } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { Server } from 'bun';
import { log } from './log';

export type TlsFiles = { certFile: string; keyFile: string };
export type TlsPair = { cert: string; key: string; subject: string; validTo: string };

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

// Fails the boot on a key that does not belong to the certificate, rather
// than leaving Bun to refuse every handshake.
export async function readTlsPair(files: TlsFiles): Promise<TlsPair> {
	const [cert, key] = await Promise.all([readFile(files.certFile, 'utf8'), readFile(files.keyFile, 'utf8')]);
	const x509 = new X509Certificate(cert);
	if (!x509.checkPrivateKey(createPrivateKey(key))) {
		throw new Error(`${files.keyFile} is not the private key for ${files.certFile}`);
	}
	return { cert, key, subject: x509.subject, validTo: x509.validTo };
}

export type ServeOptions = {
	port: number;
	fetch: (req: Request, server: Server<undefined>) => Response | Promise<Response>;
	tls: TlsFiles | null;
};

// The pair is read once: a renewed certificate takes effect on the next restart.
export async function serveCore(opts: ServeOptions): Promise<'http' | 'https'> {
	const pair = opts.tls ? await readTlsPair(opts.tls) : null;
	Bun.serve({
		port: opts.port,
		fetch: opts.fetch,
		// Keeps Bun's error page, with source paths, off the wire.
		development: false,
		...(pair ? { tls: { cert: pair.cert, key: pair.key } } : {}),
	});
	if (pair) log.info('serving https', { cert: opts.tls?.certFile, subject: pair.subject, valid_to: pair.validTo });
	return pair ? 'https' : 'http';
}
