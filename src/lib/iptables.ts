import _ from 'lodash';
import { spawn } from 'child_process';
import { Readable } from 'stream';
import { TypedError } from 'typed-error';

import { exec } from './fs-utils';
import log from './supervisor-console';

export class IPTablesRuleError extends TypedError {
	public constructor(
		err: string | Error,
		public ruleset: string,
	) {
		super(err);
	}
}

export enum RuleAction {
	Insert = '-I',
	Append = '-A',
	Flush = '-F',
	Delete = '-D',
}

enum RuleTarget {
	ACCEPT = 'ACCEPT',
	BLOCK = 'BLOCK',
	REJECT = 'REJECT',
}
export interface Rule {
	id?: number;
	family?: 4 | 6;
	action?: RuleAction;
	target?: RuleTarget | string;
	chain?: string;
	table?: string;
	proto?: any;
	src?: string;
	dest?: string;
	matches?: string[];
	comment?: string;
}

export type RuleAdaptor = (rules: Rule[]) => Promise<void>;
export interface RuleBuilder {
	addRule: (rules: Rule | Rule[]) => RuleBuilder;
}

export interface ChainBuilder {
	forChain: (
		chain: string,
		context: (rules: RuleBuilder) => RuleBuilder,
	) => ChainBuilder;
}

export interface TableBuilder {
	forTable: (
		table: string,
		context: (chains: ChainBuilder) => ChainBuilder,
	) => TableBuilder;
	apply: (adaptor: RuleAdaptor) => Promise<void>;
}
/**
 * Returns the default RuleAdaptor which is used to _applyRules_ later on.
 *
 * @export
 * @returns {RuleAdaptor}
 */
export function getDefaultRuleAdaptor(
	externalChains: string[] = [],
): RuleAdaptor {
	return (rules) => iptablesRestoreAdaptor(rules, externalChains);
}

/**
 * Converts the rules to `iptables-restore` format. Chains are declared in the
 * output unless they are builtin or listed in `externalChains`. Declaring an
 * existing chain empties it under `--noflush`, so chains that are not managed
 * by the caller must be passed as `externalChains`.
 */
export function convertToRestoreRulesFormat(
	rules: Rule[],
	externalChains: string[] = [],
): string {
	const undeclaredChains = ['INPUT', 'FORWARD', 'OUTPUT', ...externalChains];

	const iptablesRestore = ['# iptables-restore -- Balena Firewall'];

	// build rules for each table we have rules for...
	const tables = Object.groupBy(rules, (rule) => rule.table ?? 'filter');

	// for each table, build the rules...
	for (const table of Object.keys(tables)) {
		iptablesRestore.push(`*${table}`);

		// define our chains for this table...
		for (const chain of tables[table]!.map((rule) => rule.chain).filter(
			($chain, index, self) => {
				if ($chain === undefined || undeclaredChains.includes($chain)) {
					return false;
				}

				return self.indexOf($chain) === index;
			},
		)) {
			iptablesRestore.push(`:${chain} - [0:0]`);
		}

		// add the rules...
		iptablesRestore.push(
			...tables[table]!.map((rule) => {
				const args: string[] = [];

				if (rule.action) {
					args.push(rule.action);
				}
				if (rule.chain) {
					args.push(rule.chain);
					// Optionally push a rule to a specific position in the chain
					if (
						(rule.action === RuleAction.Insert ||
							rule.action === RuleAction.Delete) &&
						rule.id
					) {
						args.push(rule.id?.toString() ?? '1');
					}
				}
				if (rule.proto) {
					args.push(`-p ${rule.proto}`);
				}
				if (rule.matches) {
					args.push(...rule.matches);
				}
				// TODO: Enable this once the support for it can be confirmed...
				// if (rule.comment) {
				// 	args.push('-m comment');
				// 	args.push(`--comment "${rule.comment}"`);
				// }
				if (rule.target) {
					args.push(`-j ${rule.target}`);
				}

				return args.join(' ');
			}),
		);
	}

	// commit the changes...
	iptablesRestore.push('COMMIT');

	// join the rules into a single string...
	iptablesRestore.push('');
	return iptablesRestore.join('\n');
}

/**
 * Applies `iptables` rules, using `iptables-restore`, generated from a collection of Rules.
 *
 * E.g.
 *
 * ```iptables
 * # iptables-restore format
 * *<table>
 * :<chain> <policy> [<packets_count>:<bytes_count>]
 * <optional_counter><rule>
 * ... more rules ...
 * COMMIT
 * ```
 *
 *
 *
 * @param {Rule[]} rules
 * @param {string[]} externalChains chains that exist already and must not be declared
 */
const iptablesRestoreAdaptor = async (
	rules: Rule[],
	externalChains: string[],
): Promise<void> => {
	const rulesFiles = _.mapValues(
		Object.groupBy(rules, (rule) => `v${rule.family}`),
		(ruleset) => convertToRestoreRulesFormat(ruleset!, externalChains),
	);

	// run the iptables-restore command...
	for (const [family, ruleset] of Object.entries(rulesFiles)) {
		if (!['v4', 'v6'].includes(family)) {
			return;
		}

		const cmd = family === 'v6' ? 'ip6tables-restore' : 'iptables-restore';
		await new Promise<string>((resolve, reject) => {
			const args = ['--noflush', '--verbose'];

			// prepare to pipe the rules into iptables-restore...
			const stdinStream = new Readable();
			stdinStream.push(ruleset);
			stdinStream.push(null);

			// run the restore...
			const proc = spawn(cmd, args, { shell: true });

			// pipe the rules...
			stdinStream.pipe(proc.stdin);

			// grab any output from the command...
			const stdout: string[] = [];
			proc.stdout?.on('data', (data: Buffer) => {
				stdout.push(data.toString('utf8'));
			});

			const stderr: string[] = [];
			proc.stderr?.on('data', (data: Buffer) => {
				stderr.push(data.toString('utf8'));
			});

			// handle close/error with the promise...
			proc.on('error', (err) => {
				reject(err);
			});
			proc.on('close', (code) => {
				if (code && code !== 0) {
					reject(
						new IPTablesRuleError(
							`Error running iptables (${family}): ${stderr.join()} (${args.join(' ')})`,
							ruleset,
						),
					);
					return;
				}
				resolve(stdout.join());
			});
		});
	}
};

/**
 * Returns a builder structure for creating chains of `iptables` rules.
 *
 * @example
 * ```
 * build()
 *   .forTable('filter', filter => {
 *     filter.forChain('INPUT', chain => {
 *       chain.addRule({...});
 *     })
 *   })
 *   .apply(adaptor);
 * ```
 *
 * @export
 * @returns {TableBuilder}
 */
export function build(): TableBuilder {
	const rules: Rule[] = [];
	const tableBuilder: TableBuilder = {
		forTable: (table, tableCtx) => {
			const chainBuilder: ChainBuilder = {
				forChain: (chain, chainCtx) => {
					const ruleBuilder: RuleBuilder = {
						addRule: (r: Rule) => {
							const newRules = _.castArray(r);
							rules.push(
								...newRules.map((rule) => {
									return {
										...rule,
										...{
											chain,
											table,
										},
									};
								}),
							);
							return ruleBuilder;
						},
					};
					chainCtx(ruleBuilder);
					return chainBuilder;
				},
			};
			tableCtx(chainBuilder);
			return tableBuilder;
		},
		apply: async (adaptor) => {
			await applyRules(rules, adaptor);
		},
	};

	return tableBuilder;
}

/**
 * Applies the Rule(s) using the provided RuleAdaptor. You should always apply rules
 * using this method, rather than directly through an adaptor. This is where any
 * business logic will be done, as opposed to in the adaptor itself.
 *
 * @param {Rule|Rule[]} rules
 * @param {RuleAdaptor} adaptor
 * @returns
 */
async function applyRules(rules: Rule | Rule[], adaptor: RuleAdaptor) {
	const processRule = (rule: Rule, collection: Rule[]) => {
		// apply the rule to IPv6 and IPv4 unless a family is specified...
		if (!rule.family) {
			rule.family = 6;

			// copy the rule, set the family and process as normal...
			processRule(
				{
					...rule,
					...{
						family: 4,
					},
				},
				collection,
			);
		}

		collection.push(rule);
	};

	const processedRules: Rule[] = [];
	for (const rule of _.castArray(rules)) {
		processRule(rule, processedRules);
	}

	await adaptor(processedRules);
}

/**
 * Returns the position of the first rule in `chain` matching `ruleMatch`, or -1
 * if there is no such rule or the chain could not be listed.
 */
export async function getRulePosition(
	chain: string,
	ruleMatch: string,
	family: 4 | 6,
): Promise<number> {
	const cmd = `ip${
		family === 6 ? '6' : ''
	}tables -L ${chain} -n --line-numbers`;
	let result: { stdout: string; stderr: string };
	try {
		result = await exec(cmd);
	} catch (e: unknown) {
		log.error(
			`Received error querying iptables ${chain} chain:`,
			(e as Error).message ?? e ?? 'Unknown error',
		);
		return -1;
	}
	const { stdout, stderr } = result;
	if (stderr) {
		log.warn(`Received stderr querying iptables ${chain} chain:`, stderr);
	}
	const line = stdout.split('\n').find((l) => l.includes(ruleMatch));
	if (!line) {
		return -1;
	}
	return parseInt(line.split(' ')[0], 10);
}
