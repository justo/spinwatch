// Read-only research tally from source YAML; no generated database or network needed.
import { loadSources } from './lib/load';
import { countResearchCoverage } from './lib/research-coverage';

const USAGE =
	'Usage: bun scripts/coverage.ts [--json]\nPrint researched model coverage from the checked-out YAML files.';
const args = process.argv.slice(2);
if (args.includes('--help')) {
	console.log(USAGE);
	process.exit(0);
}
if (args.some(arg => arg !== '--json')) {
	console.error(USAGE);
	process.exit(2);
}
const { upstream, overlays, matches } = loadSources();
const report = countResearchCoverage(upstream, overlays, matches);

if (args.includes('--json')) console.log(JSON.stringify(report, null, 2));
else {
	const { individual, groups, families, diagnostics } = report;
	console.log(
		[
			'# HDD research coverage',
			'',
			'| Coverage | Count |',
			'| --- | ---: |',
			`| Individual models with real data | ${individual.total} |`,
			`| Minimum-complete individual models | ${individual.complete} |`,
			`| Partial individual models | ${individual.partial} |`,
			`| Reachable model groups | ${groups.total} (${groups.complete} minimum-complete, ${groups.partial} partial) |`,
			`| Upstream HDD family names with researched models | ${families.withData}/${families.total} |`,
			'',
			'Minimum-complete: RPM, known APM/EPC capability, IDLE/STANDBY watts, and own ACTIVE/IDLE/STANDBY/SLEEP mappings.',
			'Family reach means some models have data. There is no known total-model denominator or US market-share estimate.',
			'Prefixes, part/firmware tails and documented Toshiba packaging aliases are deduplicated.',
			'',
			'| Researched family | Models | Minimum-complete | Partial |',
			'| --- | ---: | ---: | ---: |',
			...families.rows
				.filter(family => family.models > 0)
				.map(
					family =>
						`| ${family.name.replaceAll('|', '\\|')} | ${family.models} | ${family.complete} | ${family.partial} |`,
				),
			'',
			`Diagnostics: ${diagnostics.unsupportedPatterns.length} unsupported patterns, ${diagnostics.unreachable.length} unreachable candidate inputs, ${diagnostics.shadowed.length} shadowed candidate inputs.`,
			'Unreachable candidates are excluded. JSON output includes individual model inputs and diagnostic details.',
		].join('\n'),
	);
}
// An unsupported expression or shadowed profile makes the tally incomplete.
if (report.diagnostics.unsupportedPatterns.length || report.diagnostics.shadowed.length) process.exitCode = 1;
