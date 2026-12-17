import { expect } from 'chai';
import type { SinonStub } from 'sinon';
import { stub } from 'sinon';

import * as fsUtils from '~/lib/fs-utils';
import * as iptables from '~/lib/iptables';

describe('lib/iptables', () => {
	describe('convertToRestoreRulesFormat', () => {
		it('should not declare builtin or external chains', () => {
			const ruleset = iptables.convertToRestoreRulesFormat(
				[
					{
						table: 'filter',
						chain: 'DOCKER-USER',
						action: iptables.RuleAction.Insert,
						id: 1,
						target: 'BALENA-SUPERVISOR',
						family: 4,
					},
					{
						table: 'filter',
						chain: 'INPUT',
						action: iptables.RuleAction.Insert,
						id: 1,
						target: 'BALENA-FIREWALL',
						family: 4,
					},
					{
						table: 'filter',
						chain: 'BALENA-SUPERVISOR',
						action: iptables.RuleAction.Append,
						target: 'RETURN',
						family: 4,
					},
				],
				['DOCKER-USER'],
			);

			expect(ruleset).to.contain(':BALENA-SUPERVISOR - [0:0]');
			expect(ruleset).to.not.contain(':DOCKER-USER');
			expect(ruleset).to.not.contain(':INPUT');
			expect(ruleset).to.contain('-I DOCKER-USER 1 -j BALENA-SUPERVISOR');
		});
	});

	describe('getRulePosition', () => {
		const listing = [
			'Chain DOCKER-USER (1 references)',
			'num  target     prot opt source               destination',
			'1    BALENA-SUPERVISOR  all  --  0.0.0.0/0            0.0.0.0/0',
			'2    RETURN     all  --  0.0.0.0/0            0.0.0.0/0',
			'',
		].join('\n');

		beforeEach(() => {
			stub(fsUtils, 'exec');
		});

		afterEach(() => {
			(fsUtils.exec as SinonStub).restore();
		});

		it('should return the position of the matching rule', async () => {
			(fsUtils.exec as SinonStub).resolves({ stdout: listing, stderr: '' });
			expect(
				await iptables.getRulePosition('DOCKER-USER', 'RETURN', 4),
			).to.equal(2);
		});

		it('should return -1 if no rule matches', async () => {
			(fsUtils.exec as SinonStub).resolves({ stdout: listing, stderr: '' });
			expect(
				await iptables.getRulePosition('DOCKER-USER', 'BALENA-FIREWALL', 4),
			).to.equal(-1);
		});

		it('should use the listing if the command writes to stderr', async () => {
			(fsUtils.exec as SinonStub).resolves({
				stdout: listing,
				stderr:
					'# Warning: iptables-legacy tables present, use iptables-legacy to see them',
			});
			expect(
				await iptables.getRulePosition('DOCKER-USER', 'BALENA-SUPERVISOR', 4),
			).to.equal(1);
		});

		it('should return -1 if the chain cannot be listed', async () => {
			(fsUtils.exec as SinonStub).rejects(
				new Error('iptables: No chain/target/match by that name.'),
			);
			expect(
				await iptables.getRulePosition('DOCKER-USER', 'BALENA-SUPERVISOR', 4),
			).to.equal(-1);
		});
	});
});
