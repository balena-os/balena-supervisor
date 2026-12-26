import { expect } from 'chai';

import logMonitor from '~/src/logging/monitor';
import type { BaseLogMessage, SystemLogMessage } from '~/src/logging/types';

describe('logging/monitor', () => {
	const containerId = 'test-container-id-utf8';

	afterEach(() => {
		logMonitor.detach(containerId);
	});

	it('decodes UTF-8 byte-array MESSAGE with emoji in container logs', async () => {
		const received: BaseLogMessage[] = [];
		logMonitor.attach(containerId, (msg) => {
			received.push(msg);
			return Promise.resolve();
		});

		const text = 'sent to: 🚀\r';
		await (logMonitor as any).handleRow({
			CONTAINER_ID_FULL: containerId,
			CONTAINER_NAME: 'app',
			MESSAGE: Array.from(Buffer.from(text, 'utf8')),
			PRIORITY: '6',
			__REALTIME_TIMESTAMP: '1684488299969000',
			_SYSTEMD_UNIT: 'balena.service',
		});

		expect(received).to.have.lengthOf(1);
		expect(received[0].message).to.equal(text);
	});

	it('decodes UTF-8 byte-array MESSAGE with emoji in host service logs', () => {
		const received: SystemLogMessage[] = [];
		logMonitor.attachSystemLogger((msg) => {
			received.push(msg);
			return Promise.resolve();
		});

		const text = 'host status: 🚀 café';
		(logMonitor as any).handleHostServiceRow({
			MESSAGE: Array.from(Buffer.from(text, 'utf8')),
			PRIORITY: '6',
			__REALTIME_TIMESTAMP: '1684488299969000',
			_SYSTEMD_UNIT: 'os-update.service',
		});

		expect(received).to.have.lengthOf(1);
		expect(received[0].message).to.equal(text);
	});

	it('preserves string MESSAGE and empty byte-array MESSAGE', async () => {
		const received: BaseLogMessage[] = [];
		logMonitor.attach(containerId, (msg) => {
			received.push(msg);
			return Promise.resolve();
		});

		await (logMonitor as any).handleRow({
			CONTAINER_ID_FULL: containerId,
			CONTAINER_NAME: 'app',
			MESSAGE: 'plain string 🚀',
			PRIORITY: '6',
			__REALTIME_TIMESTAMP: '1684488299969000',
			_SYSTEMD_UNIT: 'balena.service',
		});

		await (logMonitor as any).handleRow({
			CONTAINER_ID_FULL: containerId,
			CONTAINER_NAME: 'app',
			MESSAGE: [],
			PRIORITY: '6',
			__REALTIME_TIMESTAMP: '1684488299970000',
			_SYSTEMD_UNIT: 'balena.service',
		});

		expect(received).to.have.lengthOf(2);
		expect(received[0].message).to.equal('plain string 🚀');
		expect(received[1].message).to.equal('');
	});

	it('drops logs with invalid MESSAGE type', async () => {
		const received: BaseLogMessage[] = [];
		logMonitor.attach(containerId, (msg) => {
			received.push(msg);
			return Promise.resolve();
		});

		await (logMonitor as any).handleRow({
			CONTAINER_ID_FULL: containerId,
			CONTAINER_NAME: 'app',
			MESSAGE: null,
			PRIORITY: '6',
			__REALTIME_TIMESTAMP: '1684488299969000',
			_SYSTEMD_UNIT: 'balena.service',
		});

		expect(received).to.have.lengthOf(0);
	});
});
