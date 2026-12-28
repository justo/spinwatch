import { defineConfig } from 'vitest/config';
import type { Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { readFileSync } from 'node:fs';

// The OFL requires each font's licence to travel with its files, and dist is what the image ships.
const fontLicences = {
	name: 'font-licences',
	generateBundle() {
		for (const font of ['exo-2', 'jetbrains-mono'])
			this.emitFile({
				type: 'asset',
				fileName: `licenses/${font}-OFL.txt`,
				source: readFileSync(new URL(`node_modules/@fontsource/${font}/LICENSE`, import.meta.url)),
			});
	},
} satisfies Plugin;

export default defineConfig(({ mode }) => ({
	plugins: [react(), fontLicences],
	// Vite would inline the smallest fonts as data: URIs, which the CSP's font-src blocks.
	build: { assetsInlineLimit: file => (file.endsWith('.woff2') ? false : undefined) },
	define: mode === 'development' ? { 'process.env.NODE_ENV': JSON.stringify('development') } : {},
	server: {
		proxy: {
			'/api': 'http://localhost:3000',
			'/ingest': 'http://localhost:3000',
		},
	},
	test: {
		environment: 'happy-dom',
		globals: true,
		setupFiles: ['./src/test/setup.ts'],
	},
}));
