import type { Program } from '../../types';

// Keep matching historical captures from the retired -dev packages.
const SPINWATCH_IMAGE = /(?:^|\/)spinwatch[/-](?:core|probe)(?:-dev)?(?:[:@]|$)/;

export const spinwatch: Program = {
	id: 'spinwatch',
	label: 'SpinWatch',
	displayName: 'spinwatch',
	category: 'system',
	expected: true,
	advice:
		'SpinWatch itself: its core writes the database and logs, and its probe reads pool status. They wake a pool only when the SpinWatch app storage is on it. Keep the app storage on a pool that does not need to sleep.',
	// Anything in SpinWatch's containers is SpinWatch, including the host tools the
	// probe runs there (zpool, zfs, journalctl), which would otherwise tie on their name.
	priority: 1,
	signatures: [{ id: 'image', containerImage: SPINWATCH_IMAGE }],
	fixtures: {
		match: [
			{ process: 'bun', containerImage: 'ghcr.io/justo/spinwatch/core:latest' },
			{ process: 'probe', containerImage: 'ghcr.io/justo/spinwatch/probe:sha-0123abc' },
			{ process: 'zpool', containerImage: 'ghcr.io/justo/spinwatch/probe:1.2.0' },
			{ process: 'bun', containerImage: 'ghcr.io/justo/spinwatch/core:dev' },
			{ process: 'probe', containerImage: 'ghcr.io/justo/spinwatch/probe-dev:dev' },
			{ process: 'bun', containerImage: 'spinwatch-core:latest' },
			{ process: 'probe', containerImage: 'ghcr.io/justo/spinwatch/probe@sha256:0123' },
		],
		noMatch: [
			{ process: 'bun', commandLine: 'bun run server/src/index.ts' },
			{ process: 'probe', commandLine: '/usr/local/bin/probe' },
			{ process: 'bun', containerImage: 'oven/bun:1-alpine' },
			{ process: 'node', containerImage: 'example/spinwatcher:latest' },
			{ process: 'nginx', containerImage: 'example/spinwatch-core-proxy:1' },
		],
	},
};
