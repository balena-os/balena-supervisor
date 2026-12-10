import _ from 'lodash';
import path from 'path';
import type { VolumeInspectInfo } from 'dockerode';

import { isNotFoundError } from '../lib/errors';
import { safeRename } from '../lib/fs-utils';
import { pathOnData } from '../lib/host-utils';
import { docker } from '../lib/docker-utils';
import * as LogTypes from '../lib/log-types';
import * as logger from '../logging';
import { ResourceRecreationAttemptError } from './errors';
import type { VolumeConfig } from './types';
import { Volume, VolumeNameParsingError } from './volume';

export interface VolumeNameOpts {
	name: string;
	appId: number;
}

export async function get({ name, appId }: VolumeNameOpts): Promise<Volume> {
	return Volume.fromDockerVolume(
		await docker.getVolume(Volume.generateDockerName(appId, name)).inspect(),
	);
}

export async function getAll(): Promise<Volume[]> {
	const volumes = await list();
	// Normalize inspect information to Volume types and filter any that fail
	return volumes.reduce<Volume[]>((volumesList, volumeInfo) => {
		try {
			const volume = Volume.fromDockerVolume(volumeInfo);
			volumesList.push(volume);
		} catch (err) {
			if (err instanceof VolumeNameParsingError) {
				// Ignore volume as it's an unmanaged (not part of an app that's managed by the Supervisor),
				// an anonymous volume (a volume declared via VOLUME directive in Dockerfile), or the extra firmware volume.
			} else {
				throw err;
			}
		}
		return volumesList;
	}, []);
}

export async function getAllByAppId(appId: number): Promise<Volume[]> {
	const all = await getAll();
	return all.filter((volume) => volume.appId === appId);
}

export async function create(volume: Volume): Promise<void> {
	// First we check that we're not trying to recreate a
	// volume
	try {
		const existing = await get({
			name: volume.name,
			appId: volume.appId,
		});

		if (!volume.isEqualConfig(existing)) {
			throw new ResourceRecreationAttemptError('volume', volume.name);
		}
	} catch (e: unknown) {
		if (!isNotFoundError(e)) {
			logger.logSystemEvent(LogTypes.createVolumeError, {
				volume: { name: volume.name },
				error: e,
			});
			throw e;
		}

		await volume.create();
	}
}

// We simply forward this to the volume object, but we
// add this method to provide a consistent interface
export async function remove(volume: Volume) {
	await volume.remove();
}

export async function createFromPath(
	{ name, appId, appUuid }: VolumeNameOpts & { appUuid?: string },
	config: Partial<VolumeConfig>,
	oldPath: string,
): Promise<Volume> {
	const volume = Volume.fromComposeObject(
		name,
		appId,
		// We may not have a uuid here, but we need one to create a volume
		// from a compose object. We pass uuid as undefined here so that we will
		// fallback to id comparison for apps
		appUuid as any,
		config,
	);

	await create(volume);
	const inspect = await docker
		.getVolume(Volume.generateDockerName(volume.appId, volume.name))
		.inspect();

	const volumePath = pathOnData(
		path.join(...inspect.Mountpoint.split(path.sep).slice(3)),
	);

	await safeRename(oldPath, volumePath);
	return volume;
}

export async function removeOrphanedVolumes(
	referencedVolumes: string[],
	// Optionally restrict which volumes may be removed by name
	isRemovable: (volumeName: string) => boolean = () => true,
): Promise<void> {
	// Iterate through every container, and track the
	// references to a volume
	// Note that we're not just interested in containers
	// which are part of the private state, and instead
	// *all* containers. This means we don't remove
	// something that's part of a sideloaded container
	const [dockerContainers, dockerVolumes] = await Promise.all([
		docker.listContainers({ all: true }),
		docker.listVolumes(),
	]);

	const containerVolumes = _(dockerContainers)
		.flatMap((c) => c.Mounts)
		.filter((m) => m.Type === 'volume')
		// We know that the name must be set, if the mount is
		// a volume
		.map((m) => m.Name!)
		.uniq()
		.value();
	const volumeNames = (dockerVolumes.Volumes ?? [])
		.filter((v) => v.Labels?.['io.balena.image.class'] !== 'overlay')
		.map((v) => v.Name)
		.filter(isRemovable);

	const volumesToRemove = _.difference(
		volumeNames,
		containerVolumes,
		// Don't remove any volume which is still referenced
		// in the target state
		referencedVolumes,
	);
	await Promise.all(volumesToRemove.map((v) => docker.getVolume(v).remove()));
}

async function list(): Promise<VolumeInspectInfo[]> {
	const dockerResponse = await docker.listVolumes();
	return Array.isArray(dockerResponse.Volumes) ? dockerResponse.Volumes : [];
}
