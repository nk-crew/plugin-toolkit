const assert = require('node:assert/strict');
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { getEventListeners, once } = require('node:events');
const fs = require('node:fs');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { suite, test: run } = require('node:test');
const { setTimeout: delay } = require('node:timers/promises');
const { acquire } = require('../scripts/check-process.js');

const scripts = path.join(__dirname, '../scripts');
const node = process.execPath;

// The tests mostly wait for processes, and each has a fixture of its own.
const tests = [];
const test = (...args) => tests.push(args);

async function fixture(t) {
	const root = fs.mkdtempSync(path.join(os.tmpdir(), 'toolkit-check-test-'));
	const bin = path.join(root, 'node_modules/.bin');
	const log = path.join(root, 'log.jsonl');
	const wpEnv = path.join(root, 'node_modules/@wordpress/env');
	const tmp = path.join(root, 'tmp');
	fs.mkdirSync(bin, { recursive: true });
	fs.mkdirSync(wpEnv, { recursive: true });
	fs.mkdirSync(tmp);
	const alias = path.join(root, 'tmp-alias');
	fs.symlinkSync(tmp, alias);
	fs.writeFileSync(path.join(wpEnv, 'package.json'), '{"version":"12.2.0"}');
	fs.writeFileSync(path.join(root, 'package.json'), '{}');
	fs.writeFileSync(log, '');
	const listeners = await Promise.all(
		[0, 0, 0, 0].map(
			() =>
				new Promise((resolve) => {
					const server = net.createServer();
					server.listen(0, '127.0.0.1', () => resolve(server));
				})
		)
	);
	const ports = listeners.map((server) => server.address().port);
	await Promise.all(
		listeners.map(
			(server) => new Promise((resolve) => server.close(resolve))
		)
	);
	const preload = path.join(root, 'test-slots.cjs');
	fs.writeFileSync(
		preload,
		`
		const { Server } = require('node:net');
		const listen = Server.prototype.listen;
		Server.prototype.listen = function(options, ...args) {
			const port = ${JSON.stringify(ports)}[options?.port - 46170];
			return listen.call(this, port ? { ...options, port } : options, ...args);
		};
		const net = require('node:net');
		const connect = net.createConnection;
		net.createConnection = function(options, ...args) {
			const port = ${JSON.stringify(ports)}[options?.port - 46170];
			return connect.call(this, port ? { ...options, port } : options, ...args);
		};
	`
	);
	const env = {
		...process.env,
		CI: '',
		NODE_OPTIONS: `--require=${preload}`,
		PATH: `${bin}${path.delimiter}${process.env.PATH}`,
		TMPDIR: alias,
		WP_ENV_HOME: path.join(root, 'manual-site'),
		NK_DEVSERVER_GATE: path.join(root, 'gate.cjs'),
		FIXTURE_LOG: log,
	};
	const write = (target, source) =>
		fs.writeFileSync(path.join(root, target), source);
	write('gate.cjs', '');
	const children = new Set();

	function binary(name, source) {
		fs.writeFileSync(path.join(bin, name), `#!${node}\n${source}\n`, {
			mode: 0o755,
		});
	}

	function start(args, extraEnv, cwd = root) {
		const child = spawn(node, [path.join(scripts, 'check.js'), ...args], {
			cwd,
			env: { ...env, ...extraEnv },
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		children.add(child);
		let output = '';
		for (const stream of [child.stdout, child.stderr]) {
			stream.setEncoding('utf8');
			stream.on('data', (text) => {
				output += text;
			});
		}
		const closed = new Promise((resolve) => {
			child.once('close', (status, signal) => {
				children.delete(child);
				resolve({ status, signal, output });
			});
		});
		return { child, closed, output: () => output };
	}

	t.after(async () => {
		const pending = [...children].map(
			(child) =>
				new Promise((resolve) => {
					child.once('close', resolve);
					child.kill('SIGTERM');
				})
		);
		await Promise.all(pending);
		fs.rmSync(root, { recursive: true, force: true });
	});

	const events = () =>
		fs
			.readFileSync(log, 'utf8')
			.trim()
			.split('\n')
			.filter(Boolean)
			.map(JSON.parse);
	return { root, tmp, log, bin, binary, start, events, write, ports };
}

async function until(predicate) {
	for (let attempt = 0; attempt < 200; attempt++) {
		if (predicate()) {
			return;
		}
		await delay(25);
	}
	assert.fail('Timed out waiting for the fixture');
}

const workload = `
	const fs = require('node:fs');
	const log = process.env.FIXTURE_LOG;
	const enter = process.argv[1];
	fs.appendFileSync(log, JSON.stringify(['enter', enter]) + '\\n');
	const finish = () => {
		fs.appendFileSync(log, JSON.stringify(['exit', enter]) + '\\n');
		process.exit();
	};
	process.on('SIGTERM', finish);
	setInterval(() => {}, 30_000);
`;

test('local slots admit two processes and recover after their owner is killed', async (t) => {
	const fixtureDir = await fixture(t);
	const run = (id) => {
		const cwd = path.join(fixtureDir.root, id);
		fs.mkdirSync(cwd);
		fs.writeFileSync(path.join(cwd, 'package.json'), '{}');
		return fixtureDir.start(
			['run', '--', node, '-e', workload, id],
			{},
			cwd
		);
	};
	const first = run('a');
	const second = run('b');
	await until(() => fixtureDir.events().length === 2);
	const queued = run('c');
	await delay(600);
	assert.equal(fixtureDir.events().length, 2);
	assert.ok(first.child.kill('SIGKILL'));
	await until(() =>
		fixtureDir
			.events()
			.some(([event, id]) => id === 'c' && event === 'enter')
	);
	const events = fixtureDir.events();
	assert.ok(
		events.findIndex((event) => event[0] === 'exit' && event[1] === 'a') <
			events.findIndex(
				(event) => event[0] === 'enter' && event[1] === 'c'
			)
	);
	for (const { child } of [second, queued]) {
		child.kill('SIGTERM');
	}
	assert.equal((await second.closed).status, 143);
	assert.equal((await queued.closed).status, 143);
});

test('one checkout cannot overlap an install with another check', async (t) => {
	const f = await fixture(t);
	const first = f.start(['run', '--', node, '-e', workload, 'install']);
	await until(() => f.events().length === 1);
	const second = f.start(['run', '--', node, '-e', workload, 'check']);
	await delay(600);
	assert.deepEqual(f.events(), [['enter', 'install']]);
	first.child.kill('SIGTERM');
	await until(() =>
		f
			.events()
			.some(([event, name]) => event === 'enter' && name === 'check')
	);
	second.child.kill('SIGTERM');
	await second.closed;
});

test('a different service on the coordination port fails with a diagnostic', async (t) => {
	const f = await fixture(t);
	const root = fs.realpathSync(f.root);
	const port =
		32000 +
		(createHash('sha256').update(root).digest().readUInt16BE() % 6000);
	const server = net.createServer((socket) =>
		socket.end('unrelated service')
	);
	await new Promise((resolve) => server.listen(port, '127.0.0.1', resolve));
	t.after(() => server.close());
	const outcome = await f.start(['run', '--', node, '-e', '']).closed;
	assert.equal(outcome.status, 1, outcome.output);
	assert.match(
		outcome.output,
		new RegExp(`coordination port ${port} is held by another service`)
	);
});

test('a checkout waiter survives rapid handoffs and releases abort listeners', async (t) => {
	let handoffs = 5;
	function departingOwner(port) {
		const server = net.createServer((socket) => {
			const address = server.address();
			server.close();
			if (--handoffs === 0) {
				socket.resetAndDestroy();
				return;
			}
			departingOwner(address.port).once('listening', () => {
				socket.resetAndDestroy();
			});
		});
		t.after(() => server.close());
		server.listen(port, '127.0.0.1');
		return server;
	}

	const owner = departingOwner(0);
	await once(owner, 'listening');
	const { port } = owner.address();
	const signal = AbortSignal.timeout(5000);
	const release = await acquire(
		[port],
		signal,
		'Waiting for checks in this checkout to finish.'
	);
	t.after(release);
	assert.equal(getEventListeners(signal, 'abort').length, 0);
});

test('a different service that keeps resetting connections is rejected', async (t) => {
	const server = net.createServer((socket) => socket.resetAndDestroy());
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { port } = server.address();
	await assert.rejects(
		acquire(
			[port],
			AbortSignal.timeout(5000),
			'Waiting for checks in this checkout to finish.'
		),
		new RegExp(`coordination port ${port} is held by another service`)
	);
});

test('cancelling during a handoff probe reports the cancellation', async (t) => {
	const controller = new AbortController();
	let reset = false;
	const server = net.createServer((socket) => {
		if (!reset) {
			reset = true;
			socket.resetAndDestroy();
			return;
		}
		controller.abort(new Error('Checkout wait cancelled.'));
	});
	await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
	t.after(() => server.close());
	const { port } = server.address();
	await assert.rejects(
		acquire([port], controller.signal, 'Waiting for the check to finish.'),
		{ message: 'Checkout wait cancelled.' }
	);
});

test('a half-open observer cannot keep a finished check running', async (t) => {
	const f = await fixture(t);
	const root = fs.realpathSync(f.root);
	const port =
		32000 +
		(createHash('sha256').update(root).digest().readUInt16BE() % 6000);
	const check = f.start(['run', '--', node, '-e', workload, 'lease']);
	await until(() => f.events().length === 1);
	const peer = net.createConnection({
		host: '127.0.0.1',
		port,
		allowHalfOpen: true,
	});
	try {
		peer.resume();
		await once(peer, 'end');
		check.child.kill('SIGTERM');
		const result = await Promise.race([
			check.closed,
			delay(1500, {}, { ref: false }),
		]);
		assert.equal(result.status, 143, result.output);
	} finally {
		peer.destroy();
	}
});

function wordpress(f) {
	f.write(
		'.wp-env.json',
		JSON.stringify({
			phpVersion: '8.3',
			config: { WP_DEBUG: true, SCRIPT_DEBUG: true },
			mappings: { 'wp-content/plugins/main-plugin': '.' },
			env: {
				tests: {
					multisite: true,
					mappings: {
						'wp-content/plugins/test-helper': './tests/helper',
					},
				},
			},
		})
	);
	f.write('manual-site', 'external');
	f.binary(
		'wp-env',
		`
		const fs = require('node:fs');
		const path = require('node:path');
		const { spawn, spawnSync } = require('node:child_process');
		const { createHash } = require('node:crypto');
		const env = process.env;
		const log = (event) => fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify(event) + '\\n');
		const args = process.argv.slice(2);
		if (!args.includes('start')) {
			log(['wp-env', env.COMPOSE_PROJECT_NAME, args]);
			process.exit(0);
		}
		const config = JSON.parse(fs.readFileSync(env.NK_CHECK_WP_CONFIG, 'utf8'));
		const compose = path.join(env.WP_ENV_HOME, createHash('md5').update(env.NK_CHECK_WP_CONFIG).digest('hex'), 'docker-compose.yml');
		fs.mkdirSync(path.dirname(compose), { recursive: true });
		fs.writeFileSync(compose, '');
		const cache = Boolean(env.NK_CHECK_SOURCES && fs.existsSync(path.join(env.NK_CHECK_SOURCES, 'WordPress')));
		if (env.CLONE_CORE) {
			const repository = path.join(path.dirname(compose), 'WordPress');
			spawnSync('git', ['init', repository]);
			spawnSync('git', ['remote', 'add', 'origin', 'https://github.com/WordPress/WordPress.git'], { cwd: repository });
		}
		log(['start', env.COMPOSE_PROJECT_NAME, env.WP_ENV_PORT, config, {
			owner: Number(env.NK_CHECK_OWNER), cache, gitDir: env.GIT_DIR,
			wpConfig: config.core && fs.existsSync(path.join(config.core, 'wp-config.php')),
			wpIncludes: config.core && fs.existsSync(path.join(config.core, 'wp-includes/index.php')),
		}]);
		if (env.FAIL_STARTUP || (env.FAIL_SLOT && env.FAIL_SLOT === env.NK_CHECK_SLOT)) process.exit(19);
		const child = spawn(process.execPath, ['-e',
			'require("node:http").createServer((req, res) => res.end("WordPress")).listen(Number(process.env.WP_ENV_PORT), () => process.send("ready"));'
		], { detached: true, stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
		child.once('message', () => {
			fs.writeFileSync(path.join(env.WP_ENV_HOME, 'pid'), String(child.pid));
			child.disconnect();
			child.unref();
		});
	`
	);
	f.binary(
		'docker',
		`
		const fs = require('node:fs');
		const path = require('node:path');
		const env = process.env;
		const pidFile = path.join(env.WP_ENV_HOME, 'pid');
		if (process.argv[5] === 'exec') {
			fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify(['exec', env.COMPOSE_PROJECT_NAME, process.argv.slice(6)]) + '\\n');
			if (process.argv.includes('list')) console.log('["main-plugin"]');
			process.exit(process.argv.includes('vendor/bin/phpunit') ? 17 : 0);
		}
		if (fs.existsSync(pidFile)) process.kill(Number(fs.readFileSync(pidFile)), 'SIGTERM');
		fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify(['down', env.COMPOSE_PROJECT_NAME, process.argv.slice(2), env.NK_CHECK_SLOT]) + '\\n');
	`
	);
	fs.symlinkSync(
		path.join(scripts, 'wp-env.js'),
		path.join(f.bin, 'nk-wp-env')
	);
}

test('PHPUnit runs in the prepared site and preserves arguments and failure status', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.write(
		'package.json',
		JSON.stringify({ nkPluginToolkit: { plugins: ['main-plugin'] } })
	);
	const result = await f.start([
		'phpunit',
		'--',
		'--filter',
		'name with spaces',
	]).closed;
	assert.equal(result.status, 17, result.output);
	const [start, exec, down] = f.events();
	assert.deepEqual(exec, [
		'exec',
		start[1],
		[
			'-w',
			'/var/www/html/wp-content/plugins/main-plugin',
			'--user',
			`${process.getuid()}:${process.getgid()}`,
			'-T',
			'wordpress',
			'vendor/bin/phpunit',
			'-c',
			'phpunit.xml.dist',
			'--filter',
			'name with spaces',
		],
	]);
	assert.equal(down[0], 'down');
	assert.equal(down[1], start[1]);
});

test('orb checks restore before activation and do not retry a failed suite', {
	skip: process.platform !== 'linux',
}, async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.write(
		'package.json',
		JSON.stringify({ nkPluginToolkit: { plugins: ['main-plugin'] } })
	);
	f.write(
		'.wp-env.json',
		JSON.stringify({
			core: 'WordPress/WordPress#6.8',
			mappings: { 'wp-content/plugins/main-plugin': '.' },
			lifecycleScripts: { afterStart: 'nk-activate-plugins' },
		})
	);
	async function run(extra) {
		const offset = f.events().length;
		const result = await f.start(['phpunit', '--', '--filter', 'Example'], {
			AMP_ORB: '1',
			...extra,
		}).closed;
		assert.equal(result.status, 17, result.output);
		return f
			.events()
			.slice(offset)
			.map(([event, , args]) => {
				if (event !== 'exec') return event;
				if (args.at(-1) === 'true') return 'probe';
				if (args.includes('mysql'))
					return args.at(-1).includes('mariadb-dump')
						? 'dump'
						: 'restore';
				return (
					[
						'activate',
						'list',
						'update-db',
						'vendor/bin/phpunit',
					].find((name) => args.includes(name)) || 'reset'
				);
			});
	}
	const checks = ['update-db', 'activate', 'list', 'vendor/bin/phpunit'];
	assert.deepEqual(await run(), ['start', 'dump', ...checks]);
	assert.deepEqual(await run(), ['probe', 'reset', 'restore', ...checks]);
	const folder = path.join(f.tmp, fs.readdirSync(f.tmp)[0]);
	const home = path.join(folder, 'wp-env');
	const workdir = fs
		.readdirSync(home)
		.find((name) => /^[a-f0-9]{32}$/.test(name));
	fs.writeFileSync(path.join(home, workdir, 'object-cache.php'), 'dirty');
	assert.deepEqual(await run(), ['down', 'start', 'dump', ...checks]);
	assert.notEqual(
		f.events().filter(([event]) => event === 'start')[1][1],
		f.events()[0][1]
	);
	assert.deepEqual(await run({ WP_ENV_PHP_VERSION: '8.3' }), [
		'down',
		'start',
		'dump',
		...checks,
	]);
	fs.writeFileSync(path.join(folder, 'ready.json'), '{');
	assert.deepEqual(await run({ NK_CHECK_FRESH: '1' }), [
		'down',
		'start',
		'vendor/bin/phpunit',
		'down',
	]);
	assert.deepEqual(
		await run({ WP_ENV_LIFECYCLE_SCRIPT_AFTER_START: 'custom' }),
		['start', 'vendor/bin/phpunit', 'down']
	);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('nested checks reuse one test site and keep the external site untouched', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	const { closed } = f.start([
		'test',
		'--',
		'sh',
		'-ec',
		`nk-wp-env start && "${node}" "${path.join(scripts, 'check.js')}" run -- nk-wp-env run tests-cli -- wp db check`,
	]);
	const result = await closed;
	assert.equal(result.status, 0, result.output);
	const [start, cli, down] = f.events();
	assert.deepEqual(
		f.events().map(([action]) => action),
		['start', 'wp-env', 'down']
	);
	assert.equal(start[3].testsEnvironment, false);
	assert.equal(start[3].multisite, true);
	assert.equal(start[3].config.WP_DEBUG, false);
	assert.equal(start[3].config.SCRIPT_DEBUG, false);
	assert.equal(
		start[3].mappings['wp-content/plugins/test-helper'],
		'./tests/helper'
	);
	assert.deepEqual(cli[2].slice(2), [
		'run',
		'cli',
		'--',
		'wp',
		'db',
		'check',
	]);
	assert.equal(down[1], start[1]);
	assert.ok(down[2].includes('--volumes'));
	assert.equal(
		fs.readFileSync(path.join(f.root, 'manual-site'), 'utf8'),
		'external'
	);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('failed startup and interrupted work both clean the owned site', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	const failed = await f.start(
		['test', '--', node, '-e', 'throw Error("must not run")'],
		{ FAIL_STARTUP: '1' }
	).closed;
	assert.equal(failed.status, 19, failed.output);
	assert.deepEqual(
		f.events().map(([action]) => action),
		['start', 'down']
	);

	const active = f.start(['test', '--', node, '-e', workload, 'test']);
	await until(() => f.events().some(([action]) => action === 'enter'));
	active.child.kill('SIGTERM');
	assert.equal((await active.closed).status, 143);
	assert.deepEqual(
		f.events().map(([action]) => action),
		['start', 'down', 'start', 'enter', 'exit', 'down']
	);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('a killed worker leaves its parent enough information to clean the site', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	const active = f.start([
		'test',
		'--',
		node,
		'-e',
		workload,
		'killed-worker',
	]);
	await until(() => f.events().some(([action]) => action === 'enter'));
	const [site] = f.events();
	process.kill(site[4].owner, 'SIGKILL');
	const result = await active.closed;
	assert.equal(result.status, 137, result.output);
	assert.deepEqual(
		f.events().map(([action]) => action),
		['start', 'enter', 'down']
	);
	assert.equal(f.events().at(-1)[1], site[1]);
	assert.ok(['0', '1'].includes(f.events().at(-1)[3]));
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('cleanup continues when one Compose project fails to stop', async (t) => {
	const f = await fixture(t);
	for (const site of ['site-failed', 'site-healthy']) {
		const folder = path.join(f.tmp, site, 'wp-env/compose');
		fs.mkdirSync(folder, { recursive: true });
		fs.writeFileSync(path.join(folder, 'docker-compose.yml'), '');
	}
	f.binary(
		'docker',
		`
		if (process.argv.some((arg) => arg.includes('site-failed'))) process.exit(19);
	`
	);
	const result = await f.start([
		'run',
		'--',
		node,
		'-e',
		`require(${JSON.stringify(path.join(scripts, 'check-site.js'))}).cleanupChecks(${JSON.stringify(f.tmp)}, process.cwd()).catch((error) => { console.error(error.message); process.exitCode = 1; });`,
	]).closed;
	assert.equal(result.status, 1, result.output);
	assert.match(result.output, /Could not clean up.*site-failed/);
	assert.deepEqual(fs.readdirSync(f.tmp), ['site-failed']);
});

test('a checkout keeps the WordPress source where npm does not delete it', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	assert.equal(spawnSync('git', ['init'], { cwd: f.root }).status, 0);
	const first = await f.start(['test', '--', node, '-e', ''], {
		CLONE_CORE: '1',
	}).closed;
	assert.equal(first.status, 0, first.output);
	assert.equal(f.events()[0][4].cache, false);
	assert.equal(
		fs.existsSync(path.join(f.root, 'node_modules/.cache')),
		false
	);
	const second = await f.start(['test', '--', node, '-e', '']).closed;
	assert.equal(second.status, 0, second.output);
	assert.equal(f.events().at(-2)[4].cache, true);
});

function cachedCore(f) {
	fs.mkdirSync(
		path.join(
			f.root,
			'node_modules/.cache/nk-plugin-toolkit/12.2.0/WordPress'
		),
		{ recursive: true }
	);
}

test('plugin archives do not disable the core cache or collide with it', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	cachedCore(f);
	for (const [archive, reuse] of [
		['wordpress-importer.0.9.7.zip', true],
		['wordpress.6.8.zip', false],
		['wordpress-phpunit.zip', false],
	]) {
		const source = `https://downloads.wordpress.org/plugin/${archive}`;
		f.write(
			'.wp-env.override.json',
			JSON.stringify({
				mappings: { 'wp-content/plugins/helper': source },
			})
		);
		const result = await f.start(['test', '--', node, '-e', '']).closed;
		assert.equal(result.status, 0, result.output);
		const start = f.events().at(-2);
		assert.equal(start[4].cache, reuse, archive);
		assert.equal(start[3].mappings['wp-content/plugins/helper'], source);
	}
});

test('a custom core uses its own source and drops inherited site and Git settings', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	cachedCore(f);
	const fork = await f.start(['test', '--', node, '-e', ''], {
		WP_ENV_CORE: 'OtherOrg/WordPress#main',
		GIT_DIR: path.join(f.root, 'invalid-caller-repository'),
	}).closed;
	assert.equal(fork.status, 0, fork.output);
	assert.equal(f.events()[0][4].cache, false);
	assert.equal(f.events()[0][4].gitDir, undefined);

	fs.mkdirSync(path.join(f.root, 'local-core'));
	f.write('local-core/wp-config.php', '<?php /* synthetic site config */');
	fs.mkdirSync(path.join(f.root, 'local-core/linked-includes'));
	f.write('local-core/linked-includes/index.php', '<?php');
	fs.symlinkSync(
		'linked-includes',
		path.join(f.root, 'local-core/wp-includes')
	);

	const local = await f.start(['test', '--', node, '-e', ''], {
		WP_ENV_CORE: './local-core',
	}).closed;
	assert.equal(local.status, 0, local.output);
	assert.equal(f.events()[2][4].wpConfig, false);
	assert.equal(f.events()[2][4].wpIncludes, true);
	assert.equal(
		fs.existsSync(path.join(f.root, 'local-core/wp-config.php')),
		true
	);
});

test('Playground listens on loopback', () => {
	const result = spawnSync(
		node,
		[
			'--require',
			path.join(scripts, 'playground-loopback.js'),
			'-e',
			'const server = require("node:net").createServer(); server.listen(0, () => { console.log(server.address().address); server.close(); });',
		],
		{ encoding: 'utf8' }
	);
	assert.equal(result.status, 0, result.stderr);
	assert.equal(result.stdout.trim(), '127.0.0.1');
});

test('paired PHP checks restore a clean site before either browser starts', {
	timeout: 20000,
}, async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.write('.wp-env.json', '{}');
	f.binary(
		'npm',
		`
		const env = process.env;
		if (!env.NK_CHECK_WP_CONFIG || env.NK_CHECK_ROOT !== process.cwd()) process.exit(9);
		const script = process.argv[3];
		require('node:fs').appendFileSync(env.FIXTURE_LOG, JSON.stringify([script, env.COMPOSE_PROJECT_NAME]) + '\\n');
		if (env.FAIL_PHP && script === 'check:phpunit') process.exit(17);
	`
	);
	f.binary(
		'playwright',
		`
		const env = process.env;
		require('node:fs').appendFileSync(env.FIXTURE_LOG, JSON.stringify(['browser', env.COMPOSE_PROJECT_NAME, process.argv.slice(2)]) + '\\n');
		if (process.argv.includes('--shard=2/2')) process.exit(23);
	`
	);
	const args = ['playwright', '--shards=2', '--php', '--', '--retries=2'];
	const failed = await f.start(args, { FAIL_PHP: '1' }).closed;
	assert.equal(failed.status, 17, failed.output);
	assert.equal(
		f.events().some(([event]) => event === 'browser'),
		false
	);
	assert.equal(f.events().filter(([event]) => event === 'down').length, 2);
	const offset = f.events().length;
	const result = await f.start(args).closed;
	assert.equal(result.status, 23, result.output);
	const events = f.events().slice(offset);
	const php = events.filter(([event]) => event.startsWith('check:'));
	assert.deepEqual(
		php.map(([event]) => event),
		['check:phpcs', 'check:phpunit']
	);
	const site = php[0][1];
	assert.equal(php[1][1], site);
	const browsers = events.filter(([event]) => event === 'browser');
	assert.equal(new Set(browsers.map(([, project]) => project)).size, 2);
	assert.ok(browsers.some(([, project]) => project === site));
	assert.ok(browsers.every(([, , flags]) => flags.includes('--retries=2')));
	const steps = events
		.filter(([event]) => !['start', 'down'].includes(event))
		.map(([event, project, flags]) => {
			if (event !== 'exec') return event;
			assert.equal(project, site);
			if (flags.includes('mysql'))
				return flags.at(-1).includes('mariadb-dump')
					? 'snapshot'
					: 'restore';
			return 'reset';
		});
	assert.deepEqual(steps, [
		'snapshot',
		'check:phpcs',
		'check:phpunit',
		'restore',
		'browser',
		'browser',
	]);
	for (const action of ['start', 'down'])
		assert.equal(events.filter(([event]) => event === action).length, 2);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('Playwright workers share one run and own a site each', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.binary(
		'npm',
		`process.exit(process.env.FAIL_PHP && process.argv[3] === 'check:phpunit' ? 17 : 0);`
	);
	f.binary(
		'playwright',
		`
		const env = process.env;
		require('node:fs').appendFileSync(env.FIXTURE_LOG, JSON.stringify(['browser', process.argv.slice(2), JSON.parse(env.NK_CHECK_SITES)]) + '\\n');
		if (!env.OWN_CONFIG) require('node:fs').writeFileSync(env.NK_CHECK_SITES_USED, '');
		process.exit(Number(env.OWN_CONFIG || 23));
	`
	);
	const args = ['playwright', '--workers=3', '--php', '--', '--retries=2'];
	const failed = await f.start(args, { FAIL_PHP: '1' }).closed;
	assert.equal(failed.status, 17, failed.output);
	assert.equal(
		f.events().some(([event]) => event === 'browser'),
		false
	);
	assert.equal(f.events().filter(([event]) => event === 'down').length, 3);

	const offset = f.events().length;
	const result = await f.start(args).closed;
	assert.equal(result.status, 23, result.output);
	const events = f.events().slice(offset);
	const starts = events.filter(([event]) => event === 'start');
	const browsers = events.filter(([event]) => event === 'browser');
	assert.equal(browsers.length, 1);
	const [[, flags, sites]] = browsers;
	assert.ok(flags.includes('--workers=3') && flags.includes('--retries=2'));
	assert.deepEqual(
		sites
			.map((site) => [site.COMPOSE_PROJECT_NAME, site.WP_BASE_URL])
			.sort(),
		starts
			.map(([, project, port]) => [project, `http://localhost:${port}`])
			.sort()
	);
	for (const name of Object.keys(sites[0])) {
		assert.equal(new Set(sites.map((site) => site[name])).size, 3, name);
	}
	assert.equal(events.filter(([event]) => event === 'down').length, 3);

	// The second status is a config that throws before it is made.
	for (const [own, status] of [
		['0', 1],
		['24', 24],
	]) {
		const shared = await f.start(['playwright', '--workers=2'], {
			OWN_CONFIG: own,
		}).closed;
		assert.equal(shared.status, status, shared.output);
		assert.match(shared.output, /did not call createPlaywrightConfig/);
	}
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('a global setup runs for the site of every worker', async (t) => {
	const f = await fixture(t);
	// Like `@wordpress/e2e-test-utils-playwright`, which reads it once.
	f.write('utils.js', 'exports.url = process.env.WP_BASE_URL;');
	f.write(
		'setup.js',
		`
		const { url } = require('./utils.js');
		exports.default = async ({ projects: [{ use }] }) => {
			await null;
			console.log(JSON.stringify([url, process.env.WP_BASE_URL, use.baseURL, use.storageState, use.locale]));
			return () => console.log(JSON.stringify(['teardown', process.env.WP_BASE_URL]));
		};
	`
	);
	const sites = [1, 2, 3].map((id) => ({
		WP_BASE_URL: `http://localhost:${id}`,
		STORAGE_STATE_PATH: `/auth/${id}.json`,
	}));
	const result = spawnSync(
		node,
		[
			'-e',
			`require(${JSON.stringify(path.join(scripts, 'global-setup.js'))})({ projects: [{ use: { locale: 'en-US' } }] }).then((teardown) => teardown());`,
		],
		{
			encoding: 'utf8',
			env: {
				...process.env,
				NK_CHECK_SITES: JSON.stringify(sites),
				NK_CHECK_GLOBAL_SETUP: path.join(f.root, 'setup.js'),
			},
		}
	);
	assert.equal(result.status, 0, result.stderr);
	assert.deepEqual(result.stdout.trim().split('\n').map(JSON.parse), [
		...sites.map(({ WP_BASE_URL: url, STORAGE_STATE_PATH: state }) => [
			url,
			url,
			url,
			state,
			'en-US',
		]),
		...sites.map(({ WP_BASE_URL: url }) => ['teardown', url]),
	]);
});

test('a foreign listener on the second slot fails a pair instead of waiting forever', {
	timeout: 5000,
}, async (t) => {
	const f = await fixture(t);
	const server = net.createServer((socket) =>
		socket.end('unrelated service')
	);
	server.listen(f.ports[1], '127.0.0.1');
	await once(server, 'listening');
	t.after(() => server.close());
	const result = await f.start(['playwright', '--shards=2']).closed;
	assert.equal(result.status, 1, result.output);
	assert.match(
		result.output,
		/coordination port 46171 is held by another service/
	);
});

test('a failed site releases its sibling and fails the pair', {
	timeout: 10000,
}, async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.binary(
		'playwright',
		`require('node:fs').appendFileSync(process.env.FIXTURE_LOG, '["ran"]\\n');`
	);
	const result = await f.start(['playwright', '--shards=2'], {
		FAIL_SLOT: '1',
	}).closed;
	assert.equal(result.status, 19, result.output);
	assert.equal(f.events().filter(([event]) => event === 'ran').length, 1);
	assert.equal(f.events().filter(([event]) => event === 'down').length, 2);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

test('parallel Playwright shards own different ports, reports, auth and results', async (t) => {
	const f = await fixture(t);
	wordpress(f);
	f.binary(
		'playwright',
		`
		const fs = require('node:fs');
		const env = process.env;
		const args = process.argv.slice(2);
		const output = args[args.indexOf('--output') + 1];
		require('node:child_process').execFileSync('nk-wp-env', ['run', 'tests-cli', 'wp', 'core', 'version']);
		fs.mkdirSync(output, { recursive: true });
		fs.writeFileSync(env.STORAGE_STATE_PATH, '{}');
		fs.writeFileSync('flaky-tests/fixture.json', '{}');
		fs.appendFileSync(env.FIXTURE_LOG, JSON.stringify([
			'shard', env.COMPOSE_PROJECT_NAME, args.find(arg => arg.startsWith('--shard=')),
			output, env.STORAGE_STATE_PATH, env.NK_CHECK_ARTIFACTS
		]) + '\\n');
		const deadline = Date.now() + 5000;
		const barrier = setInterval(() => {
			if (Date.now() > deadline) process.exit(2);
			if (fs.readFileSync(env.FIXTURE_LOG, 'utf8').split('"shard"').length < 3) return;
			clearInterval(barrier);
			setTimeout(() => fs.appendFileSync(env.FIXTURE_LOG, '["finished"]\\n'), args.includes('--shard=1/2') ? 600 : 0);
		}, 20);
	`
	);
	const other = path.join(f.root, 'other');
	fs.mkdirSync(other);
	f.write('other/package.json', '{}');
	const held = f.start(
		['run', '--', node, '-e', workload, 'other'],
		{},
		other
	);
	await until(() => f.events().length === 1);
	const pair = f.start(['playwright', '--shards=2']);
	await until(() => pair.output().includes('Waiting for a local check slot'));
	await delay(600);
	const early = f.events().filter(([event]) => event === 'start');
	held.child.kill('SIGTERM');
	await held.closed;
	const result = await pair.closed;
	assert.equal(early.length, 0, result.output);
	assert.equal(result.status, 0, result.output);
	const phases = f.events().map(([event]) => event);
	assert.ok(
		phases.lastIndexOf('finished') < phases.indexOf('down'),
		phases.join(', ')
	);
	const starts = f.events().filter(([action]) => action === 'start');
	const shards = f.events().filter(([action]) => action === 'shard');
	const commands = f.events().filter(([action]) => action === 'exec');
	assert.deepEqual(
		commands.map(([, project]) => project).sort(),
		starts.map(([, project]) => project).sort()
	);
	for (const [, , args] of commands) {
		assert.deepEqual(args.slice(-4), ['cli', 'wp', 'core', 'version']);
	}
	const stopped = f.events().filter(([action]) => action === 'down');
	assert.equal(new Set(starts.map((entry) => entry[2])).size, 2);
	assert.deepEqual(shards.map((entry) => entry[2]).sort(), [
		'--shard=1/2',
		'--shard=2/2',
	]);
	for (const index of [1, 3, 4, 5]) {
		assert.equal(new Set(shards.map((entry) => entry[index])).size, 2);
	}
	for (const shard of shards) {
		assert.ok(
			fs.existsSync(path.join(shard[5], 'flaky-tests/fixture.json'))
		);
		assert.equal(fs.existsSync(shard[4]), false);
	}
	assert.deepEqual(
		stopped.map((entry) => entry[1]).sort(),
		starts.map((entry) => entry[1]).sort()
	);
	assert.deepEqual(fs.readdirSync(f.tmp), []);
});

suite('nk-check', { concurrency: 4 }, () => {
	for (const args of tests) {
		run(...args);
	}
});
