import { describe, expect, test } from 'vitest';
import { topLevelDatasets } from './PoolAccessList';

const d = (dataset: string) => ({ dataset, mountpoint: `/x/${dataset}`, grantable: false });

describe('topLevelDatasets', () => {
	test('folds children into the nearest listed ancestor', () => {
		const got = topLevelDatasets([
			d('pool1/.system'),
			d('pool1/.system/nfs'),
			d('pool1/.system/samba4'),
			d('pool1/.system/samba4/deeper'),
			d('pool1/other'),
		]);
		expect(got.map(g => [g.dataset.dataset, g.nested])).toEqual([
			['pool1/.system', 3],
			['pool1/other', 0],
		]);
	});

	test('a child whose parent is reachable stays its own row', () => {
		const got = topLevelDatasets([d('pool1/a/b'), d('pool1/c')]);
		expect(got.map(g => g.dataset.dataset)).toEqual(['pool1/a/b', 'pool1/c']);
	});
});
