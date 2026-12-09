import type Dockerode from 'dockerode';
import Duration from 'duration-js';
import _ from 'lodash';
import path from 'path';
import { parse as parseCommand } from 'shell-quote';

import * as constants from '../lib/constants';
import { checkTruthy } from '../lib/validation';
import type {
	ComposeHealthcheck,
	ConfigMap,
	DeviceMetadata,
	DockerDevice,
	ServiceComposeConfig,
	ServiceConfig,
	ServiceHealthcheck,
	LongDefinition,
	LongBind,
	Service,
} from './types';

import log from '../lib/supervisor-console';
import * as apiKeys from '../lib/api-keys';
import { getOSBoardRev } from '../lib/os-release';

export function camelCaseConfig(
	literalConfig: ConfigMap,
): ServiceComposeConfig {
	const config = _.mapKeys(literalConfig, (_v, k) => _.camelCase(k));

	// Networks can either be an object or array, but given _.isObject
	// returns true for an array, we check the other way
	if (!Array.isArray(config.networks)) {
		const networksTmp = structuredClone(config.networks);
		_.forEach(networksTmp, (v, k) => {
			config.networks[k] = _.mapKeys(v, (_v, key) => _.camelCase(key));
		});
	}

	if (config.healthcheck != null && typeof config.healthcheck === 'object') {
		config.healthcheck = _.mapKeys(config.healthcheck, (_v, k) =>
			_.camelCase(k),
		);
	}

	return config as ServiceComposeConfig;
}

export function parseMemoryNumber(
	valueAsString: string | null | undefined,
	defaultValue?: string,
): number {
	if (valueAsString == null) {
		if (defaultValue != null) {
			return parseMemoryNumber(defaultValue);
		}
		return 0;
	}
	const match = valueAsString.toString().match(/^([0-9]+)([bkmg]?)b?$/i);
	if (match == null) {
		if (defaultValue != null) {
			return parseMemoryNumber(defaultValue);
		}
		return 0;
	}
	const num = match[1];
	const pow: { [key: string]: number } = {
		'': 0,
		b: 0,
		B: 0,
		K: 1,
		k: 1,
		m: 2,
		M: 2,
		g: 3,
		G: 3,
	};
	return parseInt(num, 10) * 1024 ** pow[match[2]];
}

export const validRestartPolicies = [
	'no',
	'always',
	'on-failure',
	'unless-stopped',
];

export function createRestartPolicy(name?: string): string {
	if (name == null) {
		return 'always';
	}

	// Ensure that name is a string, otherwise the below could
	// throw
	if (typeof name !== 'string') {
		log.warn(`Non-string argument for restart field: ${name} - ignoring.`);
		return 'always';
	}

	name = name.toLowerCase().trim();
	if (!validRestartPolicies.includes(name)) {
		return 'always';
	}

	return name;
}

function processCommandString(command: string): string {
	return command.replace(/(\$)/g, '\\$1');
}

function processCommandParsedArrayElement(
	arg: string | { [key: string]: string },
): string {
	if (typeof arg === 'string') {
		return arg;
	}
	if (arg.op === 'glob') {
		return arg.pattern;
	}
	return arg.op;
}

function commandAsArray(command: string | string[]): string[] {
	if (typeof command === 'string') {
		return parseCommand(processCommandString(command)).map(
			processCommandParsedArrayElement,
		);
	}
	return command;
}

export function getCommand(
	composeCommand: string | string[] | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): string[] {
	if (composeCommand != null) {
		return commandAsArray(composeCommand);
	}
	const imgCommand = imageInfo?.Config?.Cmd ?? [];
	return commandAsArray(imgCommand);
}

export function getEntryPoint(
	composeEntry: string | string[] | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): string[] {
	if (composeEntry != null) {
		return commandAsArray(composeEntry);
	}
	const imgEntry = imageInfo?.Config?.Entrypoint;
	if (imgEntry == null) {
		return [];
	}
	return commandAsArray(imgEntry);
}

// Note that the typings for the compose file stop signal
// say that this can only be a string, but the yaml parser
// could pass it through as a number, so support that here
export function getStopSignal(
	composeStop: string | number | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): string {
	if (composeStop != null) {
		if (typeof composeStop !== 'string') {
			return composeStop.toString();
		}
		return composeStop;
	}
	return (
		(
			imageInfo?.Config as Dockerode.ImageInspectInfo['Config'] & {
				StopSignal?: string;
			}
		)?.StopSignal ?? 'SIGTERM'
	);
}

// TODO: Move healthcheck stuff into separate module
export function dockerHealthcheckToServiceHealthcheck(
	healthcheck?: Dockerode.HealthConfig,
): ServiceHealthcheck {
	if (healthcheck?.Test == null) {
		return { test: ['NONE'] };
	}
	const serviceHC: ServiceHealthcheck = {
		test: healthcheck.Test,
	};

	if (healthcheck.Interval != null) {
		serviceHC.interval = healthcheck.Interval;
	}

	if (healthcheck.Timeout != null) {
		serviceHC.timeout = healthcheck.Timeout;
	}

	if (healthcheck.StartPeriod != null) {
		serviceHC.startPeriod = healthcheck.StartPeriod;
	}

	if (healthcheck.Retries != null) {
		serviceHC.retries = healthcheck.Retries;
	}

	return serviceHC;
}

function buildHealthcheckTest(test: string | string[]): string[] {
	if (typeof test === 'string') {
		return ['CMD-SHELL', test];
	}
	return test;
}

function getNanoseconds(timeStr: string): number {
	return new Duration(timeStr).nanoseconds();
}

export function composeHealthcheckToServiceHealthcheck(
	healthcheck: ComposeHealthcheck | null | undefined,
): ServiceHealthcheck | EmptyObject {
	if (healthcheck == null) {
		return {};
	}

	if (healthcheck.disable) {
		return { test: ['NONE'] };
	}

	const serviceHC: ServiceHealthcheck = {
		test: buildHealthcheckTest(healthcheck.test),
	};

	if (healthcheck.interval != null) {
		serviceHC.interval = getNanoseconds(healthcheck.interval);
	}

	if (healthcheck.timeout != null) {
		serviceHC.timeout = getNanoseconds(healthcheck.timeout);
	}

	if (healthcheck.startPeriod != null) {
		serviceHC.startPeriod = getNanoseconds(healthcheck.startPeriod);
	}

	if (healthcheck.retries != null) {
		serviceHC.retries = healthcheck.retries;
	}

	return serviceHC;
}

export function getHealthcheck(
	composeHealthcheck: ComposeHealthcheck | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): ServiceHealthcheck {
	// get the image info healtcheck
	const imageServiceHealthcheck = dockerHealthcheckToServiceHealthcheck(
		imageInfo?.Config?.Healthcheck,
	);
	const composeServiceHealthcheck =
		composeHealthcheckToServiceHealthcheck(composeHealthcheck);

	// Overlay any compose healthcheck fields on the image healthchecks
	return Object.assign(
		{ test: ['NONE'] },
		imageServiceHealthcheck,
		composeServiceHealthcheck,
	);
}

export function serviceHealthcheckToDockerHealthcheck(
	healthcheck: ServiceHealthcheck,
): Dockerode.HealthConfig {
	return {
		Test: healthcheck.test,
		Interval: healthcheck.interval,
		Retries: healthcheck.retries,
		StartPeriod: healthcheck.startPeriod,
		Timeout: healthcheck.timeout,
	};
}

export function getWorkingDir(
	workingDir: string | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): string {
	return (workingDir ?? imageInfo?.Config?.WorkingDir ?? '').replace(
		/(^.+)\/$/,
		'$1',
	);
}

export function getUser(
	user: string | null | undefined,
	imageInfo?: Dockerode.ImageInspectInfo,
): string {
	return user ?? imageInfo?.Config?.User ?? '';
}

export function formatDevice(deviceStr: string): DockerDevice {
	const [pathOnHost, ...parts] = deviceStr.split(':');
	let [pathInContainer, cgroup] = parts;
	pathInContainer ??= pathOnHost;
	cgroup ??= 'rwm';
	return {
		PathOnHost: pathOnHost,
		PathInContainer: pathInContainer,
		CgroupPermissions: cgroup,
	};
}

export function dockerDeviceToStr(device: DockerDevice): string {
	return `${device.PathOnHost}:${device.PathInContainer}:${device.CgroupPermissions}`;
}

// TODO: Export these strings to a constant lib, to
// enable changing them easily
// Mutates service
export async function addFeaturesFromLabels(
	service: Service,
	options: DeviceMetadata,
): Promise<void> {
	const setEnvVariables = function (key: string, val: string) {
		service.config.environment[`RESIN_${key}`] = val;
		service.config.environment[`BALENA_${key}`] = val;
	};

	const features = {
		'io.balena.features.journal-logs': () => {
			service.config.volumes.push('/var/log/journal:/var/log/journal:ro');
			service.config.volumes.push('/run/log/journal:/run/log/journal:ro');
			service.config.volumes.push('/etc/machine-id:/etc/machine-id:ro');
		},
		'io.balena.features.dbus': () =>
			service.config.volumes.push('/run/dbus:/host/run/dbus'),
		'io.balena.features.kernel-modules': () =>
			options.hostPathExists.modules
				? service.config.volumes.push('/lib/modules:/lib/modules')
				: null,
		'io.balena.features.firmware': () =>
			options.hostPathExists.firmware
				? service.config.volumes.push('/lib/firmware:/lib/firmware')
				: null,
		'io.balena.features.balena-socket': () => {
			service.config.volumes.push({
				type: 'bind',
				source: constants.dockerSocket,
				target: constants.containerDockerSocket,
			} as LongBind);

			// Maintain the /var/run mount for backwards compatibility
			service.config.volumes.push({
				type: 'bind',
				source: constants.dockerSocket,
				target: constants.dockerSocket,
			} as LongBind);

			service.config.environment['DOCKER_HOST'] ??=
				`unix://${constants.containerDockerSocket}`;
			// We keep balena.sock for backwards compatibility
			if (constants.dockerSocket !== '/var/run/balena.sock') {
				service.config.volumes.push({
					type: 'bind',
					source: constants.dockerSocket,
					target: '/var/run/balena.sock',
				} as LongBind);
			}
		},
		'io.balena.features.balena-api': () => {
			setEnvVariables('API_KEY', options.deviceApiKey);
			setEnvVariables('API_URL', options.apiEndpoint);
		},
		'io.balena.features.supervisor-api': async () => {
			// create a app/service specific API secret
			const apiSecret = await apiKeys.generateScopedKey(
				service.appId,
				service.serviceName,
			);

			const host = (() => {
				if (service.config.networkMode === 'host') {
					return '127.0.0.1';
				} else {
					service.config.networks[constants.supervisorNetworkInterface] = {};
					return options.supervisorApiHost;
				}
			})();

			setEnvVariables('SUPERVISOR_API_KEY', apiSecret);
			setEnvVariables('SUPERVISOR_PORT', options.listenPort.toString());
			setEnvVariables('SUPERVISOR_HOST', host);
			setEnvVariables(
				'SUPERVISOR_ADDRESS',
				`http://${host}:${options.listenPort}`,
			);
		},
		'io.balena.features.sysfs': () => service.config.volumes.push('/sys:/sys'),
		'io.balena.features.procfs': () =>
			service.config.volumes.push('/proc:/proc'),
		'io.balena.features.gpu': () =>
			// TODO once the compose-spec has an implementation we
			// should probably follow that, for now we copy the
			// bahavior of docker cli
			// https://github.com/balena-os/balena-engine-cli/blob/19.03-balena/opts/gpus.go#L81-L89
			service.config.deviceRequests.push({
				Driver: '',
				Count: 1,
				DeviceIDs: [],
				Capabilities: [['gpu']],
				Options: {},
			} as Dockerode.DeviceRequest),
		'io.balena.features.host-os.board-rev': async () => {
			const osBoardRev = await getOSBoardRev(constants.hostOSVersionPath);
			if (osBoardRev) {
				setEnvVariables('HOST_OS_BOARD_REV', osBoardRev);
				setEnvVariables('HOST_OS_BUILD', osBoardRev);
			}
		},
		'io.balena.features.extra-firmware': () => {
			service.config.volumes.push({
				type: 'volume',
				source: 'extra-firmware',
				target: '/extra-firmware',
			} as LongDefinition);
		},
		'io.balena.features.ca-certificates': () => {
			// Mount the directory rather than the bundle file so the container
			// follows changes to the bundle. Propagation is left private so
			// mounts the host creates later (e.g. over /etc/ssl/certs) are not
			// propagated into the container with their read-write flags.
			service.config.volumes.push({
				type: 'bind',
				source: '/etc/ssl/certs',
				target: '/host/ssl/certs',
				readOnly: true,
			} as LongBind);
			// Entries in /etc/ssl/certs are absolute symlinks into this directory
			service.config.volumes.push({
				type: 'bind',
				source: '/usr/share/ca-certificates',
				target: '/usr/share/ca-certificates',
				readOnly: true,
			} as LongBind);
			// The host mounts a writable directory from the state partition here.
			// The read-only flag above does not cover submounts on engines without
			// recursive read-only support, so mount it read-only explicitly
			service.config.volumes.push({
				type: 'bind',
				source: '/usr/share/ca-certificates/balena',
				target: '/usr/share/ca-certificates/balena',
				readOnly: true,
			} as LongBind);
			// Long syntax binds are passed to the engine as Mounts, which fail
			// if the source does not exist rather than creating it
			service.config.volumes.push({
				type: 'bind',
				source: '/etc/ca-certificates.conf',
				target: '/host/ca-certificates.conf',
				readOnly: true,
			} as LongBind);

			// Override any user defined values so the container trusts
			// exactly the host CAs
			service.config.environment['SSL_CERT_FILE'] =
				'/host/ssl/certs/ca-certificates.crt';
			service.config.environment['SSL_CERT_DIR'] = '/host/ssl/certs';
		},
	};

	for (const feature of Object.keys(features) as [keyof typeof features]) {
		const fn = features[feature];
		if (checkTruthy(service.config.labels[feature])) {
			await fn();
		}
	}

	// This is a special case, and folding it into the
	// structure above would unnecessarily complicate things.
	// If we get more labels which would require different
	// functions to be called, switch up the above code
	if (
		!checkTruthy(service.config.labels['io.balena.features.supervisor-api'])
	) {
		// Ensure that the user hasn't added 'supervisor0' to the service's list
		// of networks
		delete service.config.networks[constants.supervisorNetworkInterface];
	}
}

export function serviceUlimitsToDockerUlimits(
	ulimits: ServiceConfig['ulimits'] | null | undefined,
): Array<{ Name: string; Soft: number; Hard: number }> {
	const ret: Array<{ Name: string; Soft: number; Hard: number }> = [];
	_.forEach(ulimits, ({ soft, hard }, name) => {
		ret.push({ Name: name, Soft: soft, Hard: hard });
	});
	return ret;
}

export function serviceRestartToDockerRestartPolicy(restart: string): {
	Name: string;
	MaximumRetryCount: number;
} {
	return {
		Name: restart,
		MaximumRetryCount: 0,
	};
}

export function serviceNetworksToDockerNetworks(
	networks: ServiceConfig['networks'],
): Dockerode.ContainerCreateOptions['NetworkingConfig'] {
	const dockerNetworks: Dockerode.ContainerCreateOptions['NetworkingConfig'] = {
		EndpointsConfig: {},
	};

	_.forEach(networks, (net, name) => {
		// WHY??? This shouldn't be necessary, as we define it above...
		if (dockerNetworks.EndpointsConfig != null) {
			dockerNetworks.EndpointsConfig[name] = {};
			const conf = dockerNetworks.EndpointsConfig[name];
			conf.IPAMConfig = {};
			conf.Aliases = [];
			_.forEach(net, (v, k) => {
				// We know that IPAMConfig is set because of the intialisation
				// above, but typescript doesn't agree, so use !
				switch (k) {
					case 'ipv4Address':
						conf.IPAMConfig!.IPv4Address = v as string;
						break;
					case 'ipv6Address':
						conf.IPAMConfig!.IPv6Address = v as string;
						break;
					case 'linkLocalIps':
						conf.IPAMConfig!.LinkLocalIPs = v as string[];
						break;
					case 'aliases':
						conf.Aliases = v as string[];
						break;
				}
			});
		}
	});

	return dockerNetworks;
}

export function dockerNetworkToServiceNetwork(
	dockerNetworks: Dockerode.ContainerInspectInfo['NetworkSettings']['Networks'],
	containerId: string,
): ServiceConfig['networks'] {
	// Take the input network object, filter out any nullish fields, extract things to
	// the correct level and return
	const networks: ServiceConfig['networks'] = {};

	_.forEach(dockerNetworks, (net, name) => {
		networks[name] = {};
		if (net.Aliases != null && !_.isEmpty(net.Aliases)) {
			networks[name].aliases = net.Aliases.filter(
				// Docker adds the container alias with the container id to the
				// list. We don't want that alias to be part of the service config
				// in case we want to re-use this service as target
				(alias: string) => !containerId.startsWith(alias),
			);
		}
		if (net.IPAMConfig != null) {
			const ipam = net.IPAMConfig;
			if (ipam.IPv4Address != null && !_.isEmpty(ipam.IPv4Address)) {
				networks[name].ipv4Address = ipam.IPv4Address;
			}
			if (ipam.IPv6Address != null && !_.isEmpty(ipam.IPv6Address)) {
				networks[name].ipv6Address = ipam.IPv6Address;
			}
			if (ipam.LinkLocalIps != null && !_.isEmpty(ipam.LinkLocalIps)) {
				networks[name].linkLocalIps = ipam.LinkLocalIps;
			}
		}
	});

	return networks;
}

// Mutates obj
export function normalizeNullValues(obj: Dictionary<any>): void {
	_.forEach(obj, (v, k) => {
		if (v == null) {
			obj[k] = undefined;
		} else if (_.isObject(v)) {
			normalizeNullValues(v);
		}
	});
}

export function normalizeLabels(labels: { [key: string]: string }): {
	[key: string]: string;
} {
	const legacyLabels = _.mapKeys(
		_.pickBy(labels, (_v, k) => k.startsWith('io.resin.')),
		(_v, k) => {
			return k.replace(/resin/g, 'balena'); // e.g. io.resin.features.resin-api -> io.balena.features.balena-api
		},
	);
	const balenaLabels = _.pickBy(labels, (_v, k) => k.startsWith('io.balena.'));
	const otherLabels = _.pickBy(
		labels,
		(_v, k) => !(k.startsWith('io.balena.') || k.startsWith('io.resin.')),
	);
	return Object.assign({}, otherLabels, legacyLabels, balenaLabels);
}

function compareArrayField(
	arr1: unknown[],
	arr2: unknown[],
	ordered: boolean,
): boolean {
	if (!ordered) {
		arr1 = _.sortBy(arr1);
		arr2 = _.sortBy(arr2);
	}
	return _.isEqual(arr1, arr2);
}

export function compareArrayFields<T extends Dictionary<unknown>>(
	obj1: T,
	obj2: T,
	nonOrderedFields: Array<keyof T>,
	orderedFields: Array<keyof T>,
): { equal: false; difference: string[] };
export function compareArrayFields<T extends Dictionary<unknown>>(
	obj1: T,
	obj2: T,
	nonOrderedFields: Array<keyof T>,
	orderedFields: Array<keyof T>,
): { equal: true };
export function compareArrayFields<T extends Dictionary<unknown>>(
	obj1: T,
	obj2: T,
	nonOrderedFields: Array<keyof T>,
	orderedFields: Array<keyof T>,
): { equal: boolean; difference?: string[] } {
	let equal = true;
	const difference: string[] = [];
	for (const { fields, ordered } of [
		{ fields: nonOrderedFields, ordered: false },
		{ fields: orderedFields, ordered: true },
	]) {
		for (const field of fields) {
			if (
				!compareArrayField(
					obj1[field] as unknown[],
					obj2[field] as unknown[],
					ordered,
				)
			) {
				equal = false;
				difference.push(field as string);
			}
		}
	}

	if (equal) {
		return { equal };
	} else {
		return { equal, difference };
	}
}

const bindRoot = '/tmp';

export const bindMountRule = `only host paths under ${bindRoot} with an optional ro/rw mode are allowed`;

// Lexical check only; symlinks are not resolved
export function isAllowedBindSource(source: string): boolean {
	const p = path.posix.normalize(source).replace(/\/$/, '');
	return p.startsWith(`${bindRoot}/`);
}

const isAllowedBind = (source: string, target?: string) =>
	path.posix.isAbsolute(target ?? '') && isAllowedBindSource(source);

// Short: `source:target[:ro|rw]`. Long: `{type: 'bind', source, target, readOnly?}`
export function isAllowedBindMount(volume: string | LongBind): boolean {
	if (typeof volume === 'string') {
		const [source, target, mode, ...rest] = volume.split(':');
		return (
			rest.length === 0 &&
			[undefined, 'ro', 'rw'].includes(mode) &&
			isAllowedBind(source, target)
		);
	}
	const extra = _.omit(volume, ['type', 'source', 'target', 'readOnly']);
	return _.isEmpty(extra) && isAllowedBind(volume.source, volume.target);
}

export function serviceMountToDockerMount(
	serviceMount: LongDefinition,
): Dockerode.MountSettings {
	const { target, type, readOnly } = serviceMount;

	const mount: Partial<Dockerode.MountSettings> = {
		Type: type,
		Target: target,
	};

	// Add optional mount settings
	if ('source' in serviceMount) {
		mount.Source = serviceMount.source;
	}
	if (readOnly) {
		mount.ReadOnly = readOnly;
	}
	if ('bind' in serviceMount && 'propagation' in serviceMount.bind!) {
		mount.BindOptions = {
			Propagation: serviceMount.bind.propagation as Dockerode.MountPropagation,
		};
	}
	// Although Dockerode.MountSettings type includes some additional options
	// under VolumeOptions and TmpfsOptions, compose does not allow setting
	// those additional options with volume long syntax.
	// Therefore we need to typecast here to satisfy the TS compiler.
	if ('volume' in serviceMount && 'nocopy' in serviceMount.volume!) {
		mount.VolumeOptions = {
			NoCopy: serviceMount.volume.nocopy,
		} as Dockerode.MountSettings['VolumeOptions'];
	}
	if ('tmpfs' in serviceMount && 'size' in serviceMount.tmpfs!) {
		mount.TmpfsOptions = {
			SizeBytes: serviceMount.tmpfs.size,
		} as Dockerode.MountSettings['TmpfsOptions'];
	}

	return mount as Dockerode.MountSettings;
}

export function dockerMountToServiceMount(
	dockerMount: Dockerode.MountSettings,
): LongDefinition {
	const {
		Source,
		Target,
		Type,
		ReadOnly,
		BindOptions,
		VolumeOptions,
		TmpfsOptions,
	} = dockerMount;

	const mount: any = {
		type: Type,
		target: Target,
	};

	// Add optional mount settings
	if (Source) {
		mount.source = Source;
	}
	if (ReadOnly) {
		mount.readOnly = ReadOnly;
	}
	if (BindOptions?.Propagation) {
		mount.bind = { propagation: BindOptions.Propagation };
	}
	if (VolumeOptions?.NoCopy) {
		mount.volume = { nocopy: VolumeOptions.NoCopy };
	}
	if (TmpfsOptions?.SizeBytes) {
		mount.tmpfs = { size: TmpfsOptions.SizeBytes };
	}

	return mount as LongDefinition;
}
