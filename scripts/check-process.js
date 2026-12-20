const { spawn } = require('node:child_process');
const net = require('node:net');
const os = require('node:os');
const { setTimeout: delay } = require('node:timers/promises');

const SLOT_PORTS = [46170, 46171];
const OWNER_SIGNATURE = 'nk-plugin-toolkit\n';
const OWNER_PROBE_TIMEOUT_MS = 2000;

function command(bin, args, { cwd, env, signal, capture = false } = {}) {
	return new Promise((resolve, reject) => {
		signal?.throwIfAborted();
		const group =
			process.platform !== 'win32' && !process.env.NK_CHECK_OWNER;
		const child = spawn(bin, args, {
			cwd,
			env,
			detached: group,
			stdio: capture ? ['ignore', 'pipe', 'ignore'] : 'inherit',
		});
		let stdout = '';
		child.stdout?.setEncoding('utf8');
		child.stdout?.on('data', (data) => {
			stdout += data;
		});
		const stop = (name) => {
			if (child.pid) {
				signalProcess(group ? -child.pid : child.pid, name);
			}
		};
		const report = (active) => {
			if (group && child.pid && process.connected) {
				process.send({ group: child.pid, active }, () => {});
			}
		};
		report(true);
		let deadline;
		const abort = () => {
			stop('SIGTERM');
			deadline = setTimeout(() => stop('SIGKILL'), 5000);
			deadline.unref();
		};
		signal?.addEventListener('abort', abort, { once: true });
		child.once('error', reject);
		child.once('close', (status, received) => {
			report(false);
			signal?.removeEventListener('abort', abort);
			clearTimeout(deadline);
			if (signal?.aborted) {
				// A shell can exit while a grandchild in its process group is still alive.
				stop('SIGKILL');
				reject(signal.reason);
				return;
			}
			resolve({
				status: status ?? 128 + (os.constants.signals[received] || 1),
				stdout,
			});
		});
	});
}

function signalProcess(pid, name) {
	try {
		process.kill(pid, name);
	} catch (error) {
		if (error.code !== 'ESRCH') {
			throw error;
		}
	}
}

async function requireSuccess(bin, args, options) {
	const { status, stdout } = await command(bin, args, options);
	if (status) {
		throw Object.assign(new Error(`${bin} exited with status ${status}.`), {
			status,
		});
	}
	return stdout.trim();
}

function listen(port) {
	return new Promise((resolve, reject) => {
		const server = net.createServer((socket) => {
			socket.on('error', () => {});
			socket.end(OWNER_SIGNATURE, () => socket.destroy());
		});
		server.once('error', reject);
		server.listen({ host: '127.0.0.1', port, exclusive: true }, () => {
			resolve(server);
		});
	});
}

async function probeCheckOwner(port, signal) {
	signal.throwIfAborted();
	const owner = await new Promise((resolve) => {
		const socket = net.createConnection({ host: '127.0.0.1', port });
		// Node 22 keeps the connection's built-in abort listener after close.
		const abort = () => socket.destroy();
		signal.addEventListener('abort', abort, { once: true });
		let signature = '';
		let connectionError;
		socket.setEncoding('utf8');
		socket.setTimeout(OWNER_PROBE_TIMEOUT_MS, () => socket.destroy());
		socket.on('data', (data) => {
			signature += data;
			if (signature.length >= OWNER_SIGNATURE.length) {
				socket.destroy();
			}
		});
		socket.once('error', (error) => {
			connectionError = error.code;
		});
		socket.once('close', () => {
			signal.removeEventListener('abort', abort);
			// The port can become free between bind and connect.
			if (
				connectionError === 'ECONNREFUSED' ||
				signature === OWNER_SIGNATURE
			) {
				resolve(true);
				return;
			}
			resolve(
				connectionError === 'ECONNRESET' &&
					OWNER_SIGNATURE.startsWith(signature)
					? null
					: false
			);
		});
	});
	signal.throwIfAborted();
	return owner;
}

async function acquire(
	ports,
	signal,
	waitMessage,
	ready = () => true,
	companion
) {
	let announced = false;
	let ownerResetSince;
	for (;;) {
		signal.throwIfAborted();
		for (const port of ports) {
			let server;
			let second;
			let pending = port;
			const release = () => {
				second?.close();
				server?.close();
			};
			try {
				server = await listen(port);
				if (companion) {
					pending = companion;
					second = await listen(companion);
				}
			} catch (error) {
				// Never wait for a busy slot while holding half a pair.
				release();
				if (error.code !== 'EADDRINUSE') {
					throw error;
				}
				if (ports.length === 1) {
					let checkOwner = await probeCheckOwner(pending, signal);
					if (checkOwner === null) {
						// Closing a listener can reset a connection before it sends its signature.
						checkOwner = await probeCheckOwner(pending, signal);
					}
					if (checkOwner === null) {
						const now = performance.now();
						ownerResetSince ??= now;
						if (now - ownerResetSince < OWNER_PROBE_TIMEOUT_MS) {
							continue;
						}
					}
					if (!checkOwner) {
						throw new Error(
							`The check coordination port ${pending} is held by another service.`
						);
					}
					ownerResetSince = undefined;
				}
				continue;
			}
			ownerResetSince = undefined;
			let admitted = false;
			try {
				signal.throwIfAborted();
				admitted = await ready(port);
				if (admitted) {
					return release;
				}
			} finally {
				if (!admitted) {
					release();
				}
			}
			break;
		}
		if (!announced) {
			console.error(waitMessage);
			announced = true;
		}
		await delay(500, undefined, { signal });
	}
}

async function availablePort() {
	const server = await listen(0);
	const { port } = server.address();
	await new Promise((resolve) => server.close(resolve));
	return port;
}

async function localSlot(signal, cwd, env, peer) {
	if (process.env.CI) {
		return () => {};
	}
	const gate = env.NK_DEVSERVER_GATE;
	return acquire(
		peer ? [SLOT_PORTS[0]] : SLOT_PORTS,
		signal,
		'Waiting for a local check slot and available memory.',
		async (port) => {
			env.NK_CHECK_SLOT = String(SLOT_PORTS.indexOf(port));
			if (peer) peer.NK_CHECK_SLOT = '1';
			if (!gate) return true;
			const { status } = await command(process.execPath, [gate, 'gate'], {
				cwd,
				signal,
			});
			if (status !== 0 && status !== 75) {
				throw new Error(
					`The devservers gate exited with status ${status}.`
				);
			}
			return status === 0;
		},
		peer && SLOT_PORTS[1]
	);
}

// A Docker bridge change can abort Chromium requests in the other slot.
// Each browser holds its own port; Docker takes the opposite port. Two
// starts or two browsers can overlap, and nobody waits holding both ports.
async function withNetworkPhase(env, phase, signal, work) {
	if (env.CI || env.NK_CHECK_SLOT === undefined) {
		return work();
	}
	const slot = Number(env.NK_CHECK_SLOT);
	const browser = phase === 'browser';
	const release = await acquire(
		[46172 + (browser ? slot : 1 - slot)],
		signal,
		browser
			? 'Waiting for Docker network changes to finish.'
			: 'Waiting for Playwright before changing Docker networks.'
	);
	try {
		return await work();
	} finally {
		release();
	}
}

async function reserveSitePort(signal) {
	// wp-env bakes this port into Apache's image. Prefer the same free
	// port on each run so Docker can reuse those layers across sites.
	for (let port = 10000; port < 16000; port++) {
		signal.throwIfAborted();
		let lease;
		try {
			// Keep the companion port bound while Docker takes the HTTP port.
			lease = await listen(port + 6000);
			const probe = await listen(port);
			await new Promise((resolve) => probe.close(resolve));
			return { port, release: () => lease.close() };
		} catch (error) {
			lease?.close();
			if (error.code !== 'EADDRINUSE') {
				throw error;
			}
		}
	}
	throw new Error('No free WordPress check port in 10000–15999.');
}

module.exports = {
	acquire,
	availablePort,
	command,
	localSlot,
	requireSuccess,
	reserveSitePort,
	signalProcess,
	withNetworkPhase,
};
