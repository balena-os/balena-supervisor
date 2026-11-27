import { EventEmitter } from 'events';
import { setTimeout } from 'timers/promises';
import type StrictEventEmitter from 'strict-event-emitter-types';
import { Agent } from 'https';

import type { TargetState } from '../types/state';
import { InternalInconsistencyError } from '../lib/errors';
import { getGotInstance } from '../lib/request';
import * as config from '../config';
import { takeGlobalLockRWDisposer } from '../lib/process-lock';
import * as constants from '../lib/constants';
import log from '../lib/supervisor-console';
import { resolveURL } from '../lib/api-helper';

export class ApiResponseError extends Error {}

interface TargetStateEvents {
	'target-state-update': (
		targetState: TargetState,
		force: boolean,
		isFromApi: boolean,
		cancel: boolean,
	) => void;
	'target-state-apply': (
		force: boolean,
		isFromApi: boolean,
		cancel: boolean,
	) => void;
}
export const emitter: StrictEventEmitter<EventEmitter, TargetStateEvents> =
	new EventEmitter();

const lockGetTarget = () => takeGlobalLockRWDisposer('getTarget');

type CachedResponse = {
	etag?: string | string[];
	body: TargetState;
	emitted?: boolean;
};

let cache: CachedResponse;

/**
 * appUpdatePollInterval is set when startPoll successfuly queries the config
 */
let appUpdatePollInterval: number;

/**
 * Emit target state event based on if the CacheResponse has/was emitted.
 *
 * Returns false if the CacheResponse is not emitted.
 *
 * @param cachedResponse the response to emit
 * @param force Emitted with the 'target-state-update' event update as necessary
 * @param isFromApi Emitted with the 'target-state-update' event update as necessary
 * @param cancel Whether to cancel the current apply operation
 * @return true if the response has been emitted or false otherwise
 */
const emitTargetState = (
	cachedResponse: CachedResponse,
	force = false,
	isFromApi = false,
	cancel = false,
): boolean => {
	if (
		!cachedResponse.emitted &&
		emitter.listenerCount('target-state-update') > 0
	) {
		// CachedResponse has not been emitted before so emit as an update
		emitter.emit(
			'target-state-update',
			structuredClone(cachedResponse.body),
			force,
			isFromApi,
			cancel,
		);
		return true;
	} else if (
		cachedResponse.emitted &&
		isFromApi &&
		emitter.listenerCount('target-state-apply') > 0
	) {
		// CachedResponse has been emitted but a client triggered the check so emit an apply
		emitter.emit('target-state-apply', force, isFromApi, cancel);
		return true;
	}
	// Return the same emitted value but normalized to be a boolean
	return !!cache.emitted;
};

/**
 * The last fetch attempt
 *
 * We set a value rather then being undeclared because having it undefined
 * adds more overhead to dealing with this value without any benefits.
 */
export let lastSuccessfulFetch: ReturnType<typeof process.hrtime> =
	process.hrtime();

/**
 * Attempts to update the target state
 * @param force Emitted with the 'target-state-update' event update as necessary
 * @param isFromApi Emitted with the 'target-state-update' event update as necessary
 * @param cancel Whether to cancel the current apply operation
 */
export const update = async (
	// TODO: Is there a better way than passing these params here just to emit them if there is an update?
	force = false,
	isFromApi = false,
	cancel = false,
): Promise<void> => {
	await config.initialized();
	// eslint-disable-next-line @typescript-eslint/no-unused-vars -- it's used for resource management..
	using _lock = await lockGetTarget();
	const {
		uuid,
		apiEndpoint,
		apiEndpointOverride,
		apiRequestTimeout,
		deviceApiKey,
	} = await config.getMany([
		'uuid',
		'apiEndpoint',
		'apiEndpointOverride',
		'apiRequestTimeout',
		'deviceApiKey',
	]);

	if (typeof apiEndpoint !== 'string') {
		throw new InternalInconsistencyError(
			'Non-string apiEndpoint passed to ApiBinder.getTargetState',
		);
	}

	const endpoint = resolveURL(
		apiEndpointOverride ?? apiEndpoint,
		`/device/v3/${uuid}/state`,
	);
	const got = await getGotInstance();

	const { statusCode, headers, body } = await got(endpoint, {
		retry: { limit: 0 },
		agent: {
			https: new Agent({
				keepAlive: true,
				timeout: apiRequestTimeout,
			}),
		},
		headers: {
			Authorization: `Bearer ${deviceApiKey}`,
			'If-None-Match': cache?.etag,
		},
		enableUnixSockets: true,
		timeout: {
			// TODO: We use the same default timeout for all of these in order to have a timeout generally
			// but it would probably make sense to tune them individually
			lookup: apiRequestTimeout,
			connect: apiRequestTimeout,
			secureConnect: apiRequestTimeout,
			socket: apiRequestTimeout,
			send: apiRequestTimeout,
			response: apiRequestTimeout,
		},
	});

	if (statusCode === 304) {
		// There's no change so no need to update the cache
		// only emit the target state if it hasn't been emitted yet.
		// The API can also return a 304 for load management on target state requests,
		// do not emit the target state in that case and wait for the next poll interval
		// rather than retrying with exponential backoff.
		if (cache?.etag != null) {
			cache.emitted = emitTargetState(cache, force, isFromApi, cancel);
		}
		return;
	}

	if (statusCode < 200 || statusCode >= 300) {
		log.error(`Error from the API: ${statusCode}`);
		throw new ApiResponseError(`Error from the API: ${statusCode}`);
	}

	cache = {
		etag: headers.etag,
		body: body as any,
	};

	// Emit the target state and update the cache, cancelling any
	// apply operations that may be in progress
	cache.emitted = emitTargetState(cache, force, isFromApi, true);
};

const poll = async (skipFirstGet = false, fetchErrors = 0): Promise<void> => {
	// Add random jitter up to `maxApiJitterDelay` to space out poll requests
	// NOTE: the jitter has as objective to reduce the load on networks that have
	// devices on the 1000s. It's not meant to ease the load on the API as the backend performs
	// other operations to deal with scaling issues
	let pollInterval =
		Math.random() * constants.maxApiJitterDelay + appUpdatePollInterval;

	// Convenience function used for delaying poll loops
	const delayedLoop = async (delayBy: number) => {
		// Wait until we want to poll again
		await setTimeout(delayBy);
		// Poll again (use void to break recursion)
		void poll(false, fetchErrors);
	};

	// Check if we want to skip first request and just loop again
	if (skipFirstGet) {
		return delayedLoop(pollInterval);
	}

	// Try to fetch latest target state
	try {
		await update();
		// Reset fetchErrors because we successfuly updated
		fetchErrors = 0;
		lastSuccessfulFetch = process.hrtime();
	} catch (e) {
		if (!(e instanceof ApiResponseError)) {
			log.error('Target state poll failed', e);
		}
		// Exponential back off if request fails
		pollInterval = Math.min(appUpdatePollInterval, 15000 * 2 ** fetchErrors);
		++fetchErrors;
	} finally {
		// Wait to poll again
		await delayedLoop(pollInterval);
	}
};

/**
 * Checks for target state changes and then returns the latest target state
 */
export const get = async (): Promise<TargetState> => {
	await update();
	if (cache == null) {
		throw new ApiResponseError('No target state available from the API');
	}
	return structuredClone(cache.body);
};

/**
 * Start polling for target state updates
 *
 * startPoll will try to query the config for all values needed
 * to being polling. If there is an issue obtaining these values
 * the function will wait 10 seconds and retry until successful.
 */
export const startPoll = async (): Promise<void> => {
	let instantUpdates;
	try {
		await config.initialized();

		/**
		 * Listen for config changes to appUpdatePollInterval
		 */
		config.on('change', (changedConfig) => {
			if (changedConfig.appUpdatePollInterval) {
				appUpdatePollInterval = changedConfig.appUpdatePollInterval;
			}
		});

		// Query and set config values we need to avoid multiple db hits
		const { instantUpdates: updates, appUpdatePollInterval: interval } =
			await config.getMany(['instantUpdates', 'appUpdatePollInterval']);
		instantUpdates = updates;
		appUpdatePollInterval = interval;
	} catch {
		// Delay 10 seconds and retry loading config
		await setTimeout(10000);
		// Attempt to start poll again
		return startPoll();
	}
	// All config values fetch, start polling!
	return poll(!instantUpdates);
};
