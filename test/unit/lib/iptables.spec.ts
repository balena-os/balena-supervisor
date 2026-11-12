import { expect } from 'chai';
import { promises as fs } from 'fs';
import os from 'os';
import path from 'path';

import { detectBackend } from '~/lib/iptables';

describe('lib/iptables', () => {
	describe('detectBackend', () => {
		let hostRoot: string;
		let legacyTablesPath: string;

		const linkHostIptables = async (target: string) => {
			await fs.mkdir(path.join(hostRoot, 'usr/sbin'), { recursive: true });
			await fs.symlink(target, path.join(hostRoot, 'usr/sbin/iptables'));
		};

		beforeEach(async () => {
			hostRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'iptables-'));
			legacyTablesPath = path.join(hostRoot, 'ip_tables_names');
		});

		afterEach(async () => {
			await fs.rm(hostRoot, { recursive: true, force: true });
		});

		it('should use nft when the host OS iptables is xtables-nft-multi', async () => {
			await linkHostIptables('xtables-nft-multi');
			await fs.writeFile(legacyTablesPath, '');
			expect(await detectBackend(hostRoot, legacyTablesPath)).to.equal('nft');
		});

		it('should use legacy when the host OS iptables is xtables-legacy-multi', async () => {
			await linkHostIptables('xtables-legacy-multi');
			expect(await detectBackend(hostRoot, legacyTablesPath)).to.equal(
				'legacy',
			);
		});

		it('should use legacy when the host OS iptables cannot be read and the kernel has legacy tables', async () => {
			await fs.writeFile(legacyTablesPath, '');
			expect(await detectBackend(hostRoot, legacyTablesPath)).to.equal(
				'legacy',
			);
		});

		it('should use nft when the host OS iptables cannot be read and the kernel has no legacy tables', async () => {
			expect(await detectBackend(hostRoot, legacyTablesPath)).to.equal('nft');
		});
	});
});
