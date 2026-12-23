#!/usr/bin/env node

const { fork } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
	acquire,
	localSlot,
	requireSuccess,
	signalProcess,
} = require('./check-process.js');
const { cleanupChecks, readJson, withSite } = require('./check-site.js');
const {
	runPHPCS,
	runPHPUnit,
	runPlayground,
	runPlaywright,
} = require('./check-tools.js');
const { findProjectRoot } = require('./env-ports.js');

const HELP = `Usage:
  nk-check run -- <command> [args...]
  nk-check test -- <command> [args...]
  nk-check phpunit -- [PHPUnit args...]
  nk-check playwright [--config <file>] [--workers=<2-8> | --shards=2] [--php] -- [Playwright args...]
  nk-check phpcs [--host] -- [PHPCS args...]
  nk-check play [--port <port>] -- [--wp <version>] [--php <version>]`;

function parse([name, ...args]) {
	const allowed = {
		run: [],
		test: [],
		phpunit: [],
		playwright: ['config', 'workers', 'shards', 'php'],
		phpcs: ['host'],
		play: ['port'],
	};
	if (!Object.hasOwn(allowed, name)) {
		throw new Error(HELP);
	}
	const options = { name, shards: 1, workers: 1, forward: [] };
	for (let index = 0; index < args.length; index++) {
		const arg = args[index];
		if (arg === '--') {
			options.forward = args.slice(index + 1);
			break;
		}
		const [, key, inline] = /^--([a-z]+)(?:=(.*))?$/.exec(arg) || [];
		if (!allowed[name].includes(key)) {
			throw new Error(`Unexpected argument "${arg}".\n${HELP}`);
		}
		if (key === 'php' && inline !== undefined) throw new Error(HELP);
		if ((key === 'php' || key === 'host') && inline === undefined) {
			options[key] = true;
			continue;
		}
		const value = inline ?? args[++index];
		if (!value || value.startsWith('--')) {
			throw new Error(`Missing value for --${key}.`);
		}
		options[key] = value;
	}
	if (options.shards === '2') {
		options.shards = 2;
	} else if (options.shards !== '1' && options.shards !== 1) {
		throw new Error('Use one or two Playwright shards.');
	} else {
		options.shards = 1;
	}

	if (!/^[1-8]$/.test(options.workers)) {
		throw new Error('Use one to eight Playwright workers.');
	}
	options.workers = Number(options.workers);
	if (options.workers > 1 && options.shards > 1) {
		throw new Error('Use either Playwright workers or shards.');
	}
	const sites = Math.max(options.workers, options.shards);

	if (options.php && (sites === 1 || options.forward.includes('--list'))) {
		throw new Error(
			'Use --php with several Playwright workers or two shards.'
		);
	}
	if (name === 'play') {
		if (
			options.port &&
			(!/^\d+$/.test(options.port) ||
				Number(options.port) > 65535 ||
				Number(options.port) < 1)
		) {
			throw new Error('Choose a Playground port from 1 to 65535.');
		}
		for (let index = 0; index < options.forward.length; index += 2) {
			const key = options.forward[index];
			const value = options.forward[index + 1];
			if (
				!['--wp', '--php'].includes(key) ||
				!value ||
				value.startsWith('-')
			) {
				throw new Error('Playground accepts --wp and --php after --.');
			}
		}
	}
	if (['run', 'test'].includes(name) && options.forward.length === 0) {
		throw new Error(HELP);
	}
	if (
		name === 'playwright' &&
		options.forward.some(
			(arg) =>
				/^--(config|output|workers|fully-parallel)(=|$)|^-[cjo]($|.)/.test(
					arg
				) ||
				(sites > 1 &&
					/^--(shard|ui|debug|update-snapshots)(=|$)|^-u/.test(arg))
		)
	) {
		throw new Error(
			'Use the toolkit config, worker and shard options, which give each worker its own site.'
		);
	}
	return options;
}

function checkoutContext() {
	const env = { ...process.env };
	const root = fs.realpathSync(findProjectRoot());
	if (env.NK_CHECK_OWNER) {
		if (
			env.NK_CHECK_ROOT !== root &&
			env.NK_CHECK_WORKDIR !== fs.realpathSync(process.cwd())
		) {
			throw new Error(
				'Run checks for another checkout from a separate terminal.'
			);
		}
		process.kill(Number(env.NK_CHECK_OWNER), 0);
		if (env.NK_CHECK_WP_CONFIG && !fs.existsSync(env.NK_CHECK_WP_CONFIG)) {
			throw new Error('The parent check site is unavailable.');
		}
	}
	const checkout = env.NK_CHECK_ROOT || root;
	const toolkit =
		readJson(path.join(checkout, 'package.json'), {}).nkPluginToolkit || {};
	const gate = path.join(os.homedir(), 'work/oner/bin/devservers.mjs');
	if (!env.NK_DEVSERVER_GATE && fs.existsSync(gate)) {
		env.NK_DEVSERVER_GATE = gate;
	}
	return { root: checkout, toolkit, env };
}

async function run(options, signal) {
	const context = { ...checkoutContext(), signal };
	const { root, env } = context;
	const nested = Boolean(env.NK_CHECK_OWNER);

	if (options.name === 'playwright' && options.forward.includes('--list')) {
		const listEnv = {
			...env,
			WP_ENV_PORT: env.WP_ENV_PORT || '8888',
			WP_ENV_TESTS_PORT: env.WP_ENV_TESTS_PORT || '8889',
		};
		await Promise.all(
			Array.from({ length: options.shards }, (_, index) =>
				runPlaywright(
					context,
					listEnv,
					options,
					options.shards === 2 ? [`--shard=${index + 1}/2`] : []
				)
			)
		);
		return;
	}

	if (
		nested &&
		(options.shards > 1 || options.workers > 1 || options.name === 'play')
	) {
		throw new Error(
			'Run Playground and parallel Playwright as top-level commands.'
		);
	}
	const scoped = nested
		? env
		: {
				...env,
				NK_CHECK_ROOT: root,
				NK_CHECK_OWNER: String(process.pid),
			};
	const releaseCheckout =
		nested || options.name === 'play'
			? () => {}
			: await acquire(
					[
						32000 +
							(createHash('sha256')
								.update(root)
								.digest()
								.readUInt16BE() %
								6000),
					],
					signal,
					'Waiting for checks in this checkout to finish.'
				);
	try {
		if (options.shards === 2) {
			const pair = [{ ...scoped }, { ...scoped }];
			const release = await localSlot(signal, root, ...pair);
			// Even with both slots, slow source preparation can let one browser
			// block the other site's Docker start. Wait outside the network locks.
			let ready = 0;
			let resume;
			const prepared = new Promise((resolve) => {
				resume = resolve;
			});
			function runShard(env, index) {
				// Release the barrier even if one site fails before its callback.
				return withSite(
					{ root, signal, env, php: options.php && index === 0 },
					async (siteEnv, folder) => {
						ready++;
						if ((env.CI && !options.php) || ready === pair.length)
							resume();
						await prepared;
						if (options.php && ready !== pair.length) return;
						return runPlaywright(
							context,
							siteEnv,
							options,
							[`--shard=${index + 1}/2`],
							folder
						);
					}
				).finally(resume);
			}
			try {
				const shards = await Promise.allSettled(pair.map(runShard));
				const failure = shards.find(
					(shard) => shard.status === 'rejected'
				);
				if (failure) throw failure.reason;
				return;
			} finally {
				release();
			}
		}
		if (options.workers > 1) {
			return await runWorkers();
		}
		await admit(async (site) => {
			const [bin, ...args] = options.forward;
			switch (options.name) {
				case 'run':
					return requireSuccess(bin, args, {
						cwd: root,
						env: scoped,
						signal,
					});
				case 'test':
					return site((siteEnv) =>
						requireSuccess(bin, args, {
							cwd: root,
							env: siteEnv,
							signal,
						})
					);
				case 'phpunit':
					return site(
						(siteEnv) =>
							runPHPUnit(context, siteEnv, options.forward),
						true
					);
				case 'playwright':
					return site(
						(siteEnv, folder) =>
							runPlaywright(
								context,
								siteEnv,
								options,
								[],
								folder
							),
						true
					);
				case 'phpcs':
					return runPHPCS(
						{ ...context, env: scoped },
						options,
						(work) => site(work, true)
					);
				case 'play':
					return runPlayground({ ...context, env: scoped }, options);
			}
		});
	} finally {
		releaseCheckout();
	}

	// One Playwright run hands spec files to workers with a site each, so a
	// slow file holds up one worker instead of a fixed half of the suite.
	async function runWorkers() {
		const sites = Array.from({ length: options.workers }, () => ({
			...scoped,
		}));
		const release = await localSlot(signal, root, {}, {});
		const ready = [];
		let finish;
		const finished = new Promise((resolve) => {
			finish = resolve;
		});
		try {
			const results = await Promise.allSettled(
				sites.map((env, index) =>
					withSite(
						{ root, signal, env, php: options.php && index === 0 },
						async (siteEnv, folder) => {
							ready.push(siteEnv);
							if (ready.length < sites.length) return finished;
							return runPlaywright(
								context,
								siteEnv,
								options,
								[],
								folder,
								ready
							).finally(finish);
						}
					).catch((error) => {
						// The other sites wait for a run that will not start.
						finish();
						throw error;
					})
				)
			);
			const failure = results.find(({ status }) => status === 'rejected');
			if (failure) throw failure.reason;
		} finally {
			release();
		}
	}

	async function admit(work) {
		const siteEnv = { ...scoped };
		const release = nested
			? () => {}
			: await localSlot(signal, root, siteEnv);
		try {
			return await work(async (use, exclusive = false) => {
				if (scoped.NK_CHECK_WP_CONFIG) {
					const folder = path.dirname(scoped.NK_CHECK_WP_CONFIG);
					if (!exclusive) {
						return use(scoped, folder);
					}
					const port =
						22000 +
						(createHash('sha256')
							.update(folder)
							.digest()
							.readUInt16BE() %
							10000);
					const free = await acquire(
						[port],
						signal,
						'Waiting for the current test site to finish its check.'
					);
					try {
						return await use(scoped, folder);
					} finally {
						free();
					}
				}
				if (nested) {
					throw new Error(
						'Use nk-check test to provide a site for nested checks.'
					);
				}
				const focused = ['phpunit', 'playwright'].includes(
					options.name
				);
				return withSite({ root, signal, env: siteEnv, focused }, use);
			});
		} finally {
			release();
		}
	}
}

function supervise() {
	const root = fs.realpathSync(findProjectRoot());
	const directory = fs.realpathSync(
		fs.mkdtempSync(path.join(os.tmpdir(), 'nk-check-'))
	);
	const activeGroups = new Set();
	const child = fork(__filename, process.argv.slice(2), {
		stdio: ['inherit', 'inherit', 'inherit', 'ipc'],
		env: { ...process.env, NK_CHECK_TEMP: directory },
	});
	child.on('message', ({ group, active }) => {
		if (active) {
			activeGroups.add(group);
		} else {
			activeGroups.delete(group);
		}
	});
	for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(name, () => {
			if (child.connected) {
				child.send(name, () => {});
			}
		});
	}
	child.once('error', (error) => {
		console.error(error.message);
		process.exitCode = 1;
	});
	child.once('close', async (code, signal) => {
		process.exitCode = code ?? 128 + (os.constants.signals[signal] || 1);
		try {
			for (const pid of activeGroups) {
				signalProcess(-pid, 'SIGKILL');
			}
			await cleanupChecks(directory, root);
		} catch (error) {
			console.error(error.message);
			process.exitCode ||= 1;
		}
	});
}

async function worker(options) {
	const controller = new AbortController();
	let received;
	function abort(signal) {
		received ||= signal;
		controller.abort(new Error(`Check interrupted by ${signal}.`));
	}
	for (const name of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
		process.on(name, () => abort(name));
	}
	if (process.connected) {
		process.on('message', abort);
		process.once('disconnect', () => abort('SIGTERM'));
	}
	try {
		await run(options, controller.signal);
	} catch (error) {
		console.error(error.message);
		if (error.cause) {
			console.error(error.cause.message);
		}
		process.exitCode = error.status || 1;
	} finally {
		if (received) {
			process.exitCode = 128 + os.constants.signals[received];
		}
		if (process.connected) {
			process.disconnect();
		}
	}
}

try {
	const args = process.argv.slice(2);
	if (args.length === 1 && args[0] === '--help') {
		console.log(HELP);
	} else {
		const options = parse(args);
		if (process.connected || process.env.NK_CHECK_OWNER) {
			worker(options);
		} else {
			supervise();
		}
	}
} catch (error) {
	console.error(error.message);
	process.exitCode = 1;
}
