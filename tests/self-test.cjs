#!/usr/bin/env node

/**
 * Checks that the package is internally consistent before it is published.
 *
 * Everything here is cheap and dependency-free: the point is to catch a broken
 * `exports` map, a missing bin, an undeclared dependency or a config that no
 * longer parses — the kinds of mistake that only surface once a consumer
 * installs the package.
 */

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const root = path.resolve(__dirname, '..');
const pkg = require(path.join(root, 'package.json'));

let failures = 0;

/**
 * Runs a single named check.
 *
 * @param {string}   name The check description.
 * @param {Function} fn   The check itself; throws on failure.
 */
function check(name, fn) {
	try {
		fn();
		console.log(`ok    ${name}`);
	} catch (error) {
		failures++;
		console.error(`FAIL  ${name}\n      ${error.message}`);
	}
}

check('every exports target exists', () => {
	for (const target of Object.values(pkg.exports)) {
		assert.ok(
			fs.existsSync(path.join(root, target)),
			`missing export target ${target}`
		);
	}
});

check('every bin target exists and is executable', () => {
	for (const target of Object.values(pkg.bin)) {
		const file = path.join(root, target);
		assert.ok(fs.existsSync(file), `missing bin target ${target}`);
		// eslint-disable-next-line no-bitwise
		assert.ok(
			fs.statSync(file).mode & 0o111,
			`bin target ${target} is not executable`
		);
	}
});

check('every published path is listed in files', () => {
	const listed = new Set(pkg.files);

	for (const target of [
		...Object.values(pkg.exports),
		...Object.values(pkg.bin),
	]) {
		const top = target.replace(/^\.\//, '').split('/')[0];
		assert.ok(
			listed.has(top) || top === 'package.json',
			`${top} is not in the files array`
		);
	}
});

check('biome config parses and pins the shared decisions', () => {
	const biome = JSON.parse(
		fs.readFileSync(path.join(root, 'biome.json'), 'utf-8')
	);
	const rules = biome.linter.rules;

	assert.equal(
		rules.complexity.useOptionalChain,
		'off',
		'useOptionalChain must stay off: its fix is not behaviour preserving'
	);
	assert.ok(
		biome.files.includes.includes('!.claude'),
		'.claude must be excluded, anchored to the root — a worktree there carries its own config'
	);
	assert.ok(
		!biome.files.includes.includes('!**/.claude'),
		'the .claude exclude must not be prefixed with **/, which also matches ancestors'
	);
});

check('stylelint config loads', () => {
	const config = require(path.join(root, 'stylelint.js'));
	assert.ok(config.extends, 'stylelint config has no extends');
});

check('lint-staged factory filters generated paths', () => {
	const { createLintStagedConfig } = require(
		path.join(root, 'lint-staged.js')
	);
	const config = createLintStagedConfig();
	const result = config['**/*.{js,jsx,json,jsonc,yml,yaml}']([
		'assets/a.js',
		'build/b.js',
		'core-plugin/c.js',
	]);

	assert.ok(result.includes('assets/a.js'), 'source file was filtered out');
	assert.ok(!result.includes('build/b.js'), 'build output was not filtered');
	assert.ok(
		!result.includes('core-plugin/c.js'),
		'submodule was not filtered'
	);
});

check(
	'lint-staged hands staged YAML to Biome, which checks it since 2.6',
	() => {
		const micromatch = require('micromatch');
		const { createLintStagedConfig } = require(
			path.join(root, 'lint-staged.js')
		);
		const config = createLintStagedConfig();
		const file = '.github/workflows/ci.yml';
		const globs = Object.keys(config).filter((glob) =>
			micromatch.isMatch(file, glob, { dot: true })
		);
		assert.equal(globs.length, 1, `no task picks up ${file}`);
		const command = config[globs[0]]([file]);
		assert.match(String(command), /^biome check .*ci\.yml$/);
	}
);

check(
	'lint-staged ignores match inside the checkout, not its ancestors',
	() => {
		const os = require('node:os');
		const { createLintStagedConfig } = require(
			path.join(root, 'lint-staged.js')
		);
		// T3 Code keeps worktrees under ~/.t3, and a checkout can also sit below a
		// directory that shares its name with an ignored one.
		const base = fs.realpathSync(
			fs.mkdtempSync(path.join(os.tmpdir(), 'nk-'))
		);
		const previous = process.cwd();

		try {
			for (const checkout of [
				path.join(base, '.t3', 'worktrees', 'plugin'),
				path.join(base, 'build', 'plugin'),
			]) {
				fs.mkdirSync(checkout, { recursive: true });
				process.chdir(checkout);

				const result = createLintStagedConfig()['**/*.{css,scss}']([
					path.join(checkout, 'assets', 'a.scss'),
					path.join(checkout, 'build', 'b.css'),
				]);

				assert.equal(
					result,
					`stylelint --custom-syntax postcss-scss ${path.join(checkout, 'assets', 'a.scss')}`,
					`wrong files linted in ${checkout}`
				);
			}
		} finally {
			process.chdir(previous);
			fs.rmSync(base, { recursive: true, force: true });
		}
	}
);

check('worktrees whose paths collide still get their own ports', () => {
	const os = require('node:os');
	const { selectPorts } = require(
		path.join(root, 'scripts', 'port-claims.js')
	);
	const base = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-ports-'));
	const claimsDir = path.join(base, 'claims');
	const owner = (name) => {
		const dir = path.join(base, 'git', name);
		fs.mkdirSync(dir, { recursive: true });
		return dir;
	};
	const firstChoice = (projectRoot) =>
		selectPorts({
			projectRoot,
			owner: 'none',
			claimsDir,
			isFree: () => true,
		}).port;

	// Two checkout paths that hash to the same pair.
	const seen = new Map();
	let a;
	let b;
	let shared;
	for (let i = 0; !b; i++) {
		const candidate = `/worktrees/wt-${i}`;
		shared = firstChoice(candidate);
		[a, b] = seen.has(shared) ? [seen.get(shared), candidate] : [];
		seen.set(shared, candidate);
	}

	try {
		const claim = (projectRoot, gitDir, isFree = () => true) =>
			selectPorts({
				projectRoot,
				owner: gitDir,
				claimsDir,
				claim: true,
				isFree,
			});
		const gitA = owner('a');
		const gitB = owner('b');
		const first = claim(a, gitA);
		const second = claim(b, gitB);

		assert.equal(first.port, shared, 'the first claim moved');
		assert.notEqual(second.port, first.port, 'two worktrees share a pair');
		assert.equal(second.testsPort, second.port + 1);
		assert.deepEqual(claim(a, gitA), first, 'a rerun changed the pair');

		const busy = firstChoice('/worktrees/c');
		const third = claim(
			'/worktrees/c',
			owner('c'),
			({ port }) => port !== busy
		);
		assert.notEqual(third.port, busy, 'a pair in use was handed out');

		fs.rmSync(gitA, { recursive: true });
		assert.equal(
			claim(a, owner('d')).port,
			first.port,
			'the pair of a removed worktree was not released'
		);

		// Fill every pair, then start one more worktree while only one of
		// the holders is stopped. The worktrees above are removed first:
		// claims made within one tick of the file clock share a start time,
		// so a fast machine could not tell which of them started first.
		for (const name of ['b', 'c', 'd']) {
			fs.rmSync(path.join(base, 'git', name), { recursive: true });
		}
		const holders = Array.from({ length: 40 }, (_, i) =>
			claim(`/worktrees/full-${i}`, owner(`full-${i}`))
		);
		// Every holder but one starts again, so that one is the stopped
		// worktree started longest ago.
		const old = new Date(Date.now() - 60_000);
		for (const { port } of holders) {
			fs.utimesSync(path.join(claimsDir, String(port)), old, old);
		}
		holders.forEach((pair, i) => {
			if (i !== 3) {
				claim(
					`/worktrees/full-${i}`,
					path.join(base, 'git', `full-${i}`)
				);
			}
		});
		assert.equal(
			claim('/worktrees/next', owner('next')).port,
			holders[3].port,
			'a full pool did not hand over the pair started longest ago'
		);

		const stopped = holders[7];
		assert.equal(
			claim('/worktrees/late', owner('late'), (pair) => {
				return pair.port === stopped.port;
			}).port,
			stopped.port,
			'a full pool did not hand over a stopped worktree pair'
		);
		assert.throws(
			() => claim('/worktrees/later', owner('later'), () => false),
			/in use/,
			'a pool with every pair in use handed one out'
		);
		assert.ok(
			selectPorts({
				projectRoot: '/worktrees/later',
				owner: 'x',
				claimsDir,
				isFree: () => true,
			}).port,
			'reading from a full pool threw'
		);
	} finally {
		fs.rmSync(base, { recursive: true, force: true });
	}
});

check('env ports fall back to the defaults outside a worktree', () => {
	const { getPorts } = require(path.join(root, 'scripts', 'env-ports.js'));
	const previous = process.env.CI;

	process.env.CI = '1';
	const { port, testsPort } = getPorts();
	process.env.CI = previous;

	assert.equal(port, 8888);
	assert.equal(testsPort, 8889);
});

/**
 * Builds a Playwright config with `CI` forced on or off.
 *
 * `createPlaywrightConfig` reads `CI` and writes `WP_BASE_URL`; both are put
 * back so the checks stay independent of each other and of the caller's shell.
 *
 * @param {boolean} ci      Whether to build the config as CI would.
 * @param {Object}  options Options passed through to the factory.
 * @return {Object} The resulting Playwright configuration.
 */
function buildPlaywrightConfig(ci, options = {}) {
	const { createPlaywrightConfig } = requireWithoutPlaywright(
		path.join(root, 'playwright.js')
	);
	const previousCI = process.env.CI;
	const previousBaseURL = process.env.WP_BASE_URL;
	const previousPorts = [
		process.env.WP_ENV_PORT,
		process.env.WP_ENV_TESTS_PORT,
	];

	// Outside CI the config claims a pair, which must not reach the real
	// claims folder when this runs from a linked worktree.
	process.env.WP_ENV_PORT = '8888';
	process.env.WP_ENV_TESTS_PORT = '8889';

	if (ci) {
		process.env.CI = '1';
	} else {
		delete process.env.CI;
	}

	try {
		return createPlaywrightConfig({
			testDir: '/specs',
			globalSetup: '/global-setup.js',
			...options,
		});
	} finally {
		if (previousCI === undefined) {
			delete process.env.CI;
		} else {
			process.env.CI = previousCI;
		}

		if (previousBaseURL === undefined) {
			delete process.env.WP_BASE_URL;
		} else {
			process.env.WP_BASE_URL = previousBaseURL;
		}

		for (const [name, value] of [
			['WP_ENV_PORT', previousPorts[0]],
			['WP_ENV_TESTS_PORT', previousPorts[1]],
		]) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
}

/**
 * Requires a module with `@playwright/test` stubbed out.
 *
 * It is an optional peer dependency and is not installed here. The config
 * factory only reads `devices` from it. These checks need no device presets.
 *
 * @param {string} id The module to load.
 * @return {Object} The module exports.
 */
function requireWithoutPlaywright(id) {
	const Module = require('node:module');
	const load = Module._load;

	Module._load = function (request, ...rest) {
		return request === '@playwright/test'
			? { devices: {} }
			: load.call(this, request, ...rest);
	};

	try {
		return require(id);
	} finally {
		Module._load = load;
	}
}

/**
 * Flattens a `reporter` value to the reporter names it resolves to.
 *
 * @param {string|Array} reporter A Playwright `reporter` value.
 * @return {Array<string>} The reporter names, in order.
 */
function reporterNames(reporter) {
	return typeof reporter === 'string'
		? [reporter]
		: reporter.map((entry) =>
				typeof entry === 'string' ? entry : entry[0]
			);
}

check('WebKit only requests a window on Linux with a display', () => {
	const previous = process.env.DISPLAY;
	const webkit = () =>
		buildPlaywrightConfig(false).projects.find(
			(project) => project.name === 'webkit'
		).use;
	try {
		delete process.env.DISPLAY;
		assert.equal(webkit().headless, true);
		process.env.DISPLAY = ':99';
		assert.equal(webkit().headless, process.platform !== 'linux');
	} finally {
		if (previous === undefined) {
			delete process.env.DISPLAY;
		} else {
			process.env.DISPLAY = previous;
		}
	}
});

check('extra reporters are appended to the defaults, not swapped in', () => {
	const flaky = './config/flaky-tests-reporter.js';

	assert.deepEqual(
		reporterNames(buildPlaywrightConfig(true).reporter),
		['github'],
		'the CI default changed'
	);
	assert.deepEqual(
		reporterNames(buildPlaywrightConfig(false).reporter),
		['list'],
		'the local default changed'
	);

	assert.deepEqual(
		reporterNames(
			buildPlaywrightConfig(true, { reporters: [flaky] }).reporter
		),
		['github', flaky],
		'the CI default was lost when a reporter was appended'
	);
	assert.deepEqual(
		reporterNames(
			buildPlaywrightConfig(false, { reporters: [flaky] }).reporter
		),
		['list', flaky],
		'the local default was lost when a reporter was appended'
	);
});

check('appended reporters keep their options', () => {
	const { reporter } = buildPlaywrightConfig(true, {
		reporters: [['json', { outputFile: 'results.json' }]],
	});

	assert.deepEqual(reporter, [
		['github'],
		['json', { outputFile: 'results.json' }],
	]);
});

check('an explicit overrides.reporter still wins', () => {
	const { reporter } = buildPlaywrightConfig(true, {
		reporters: ['./config/flaky-tests-reporter.js'],
		overrides: { reporter: 'dot' },
	});

	assert.equal(
		reporter,
		'dot',
		'overrides.reporter must keep full control of the reporter list'
	);
});

check('explicit Playwright paths stay separate inside runs and lists', () => {
	const key = 'NK_CHECK_ARTIFACTS';
	const before = process.env[key];
	process.env[key] = '/isolated/shard-1';
	try {
		const config = buildPlaywrightConfig(false, {
			overrides: {
				reporter: [
					['json', { outputFile: 'json/results.xml' }],
					['junit', { outputFile: 'junit/results.xml' }],
					['html', { outputFolder: '/checkout/external' }],
				],
			},
		});
		assert.deepEqual(config.reporter, [
			[
				'json',
				{
					outputFile:
						'/isolated/shard-1/reports/json/0/json/results.xml',
				},
			],
			[
				'junit',
				{
					outputFile:
						'/isolated/shard-1/reports/junit/1/junit/results.xml',
				},
			],
			[
				'html',
				{ outputFolder: '/isolated/shard-1/reports/html/2/external' },
			],
		]);
	} finally {
		if (before === undefined) {
			delete process.env[key];
		} else {
			process.env[key] = before;
		}
	}
});

check('an owned WordPress site disables Playwright webServer', () => {
	const previous = process.env.NK_CHECK_WP_CONFIG;
	process.env.NK_CHECK_WP_CONFIG = '/isolated/wp-env.json';
	try {
		assert.equal(buildPlaywrightConfig(false).webServer, undefined);
	} finally {
		if (previous === undefined) {
			delete process.env.NK_CHECK_WP_CONFIG;
		} else {
			process.env.NK_CHECK_WP_CONFIG = previous;
		}
	}
});

check('each Playwright worker uses its own site', () => {
	const { NK_CHECK_SITES, TEST_PARALLEL_INDEX, STORAGE_STATE_PATH } =
		process.env;
	const sites = ['a', 'b'].map((name) => ({
		WP_BASE_URL: `http://${name}`,
		STORAGE_STATE_PATH: `/${name}.json`,
	}));
	try {
		process.env.NK_CHECK_SITES = JSON.stringify(sites);
		process.env.NK_CHECK_SITES_USED = require('node:os').devNull;
		const main = buildPlaywrightConfig(false);
		assert.match(main.globalSetup, /scripts.global-setup\.js$/);
		assert.equal(process.env.NK_CHECK_GLOBAL_SETUP, '/global-setup.js');
		process.env.TEST_PARALLEL_INDEX = '1';
		const { use } = buildPlaywrightConfig(false);
		assert.equal(use.baseURL, 'http://b');
		assert.equal(use.storageState, '/b.json');
	} finally {
		delete process.env.NK_CHECK_GLOBAL_SETUP;
		delete process.env.NK_CHECK_SITES_USED;
		for (const [name, value] of Object.entries({
			NK_CHECK_SITES,
			TEST_PARALLEL_INDEX,
			STORAGE_STATE_PATH,
		})) {
			if (value === undefined) {
				delete process.env[name];
			} else {
				process.env[name] = value;
			}
		}
	}
});

check('navigations are bounded, not left to the per-test budget', () => {
	const { use } = buildPlaywrightConfig(true);

	assert.equal(
		typeof use.navigationTimeout,
		'number',
		'without an explicit navigationTimeout Playwright uses 0, and a stuck page load eats the whole test timeout on every attempt'
	);
	assert.ok(
		use.navigationTimeout > 0,
		'0 means "no timeout", which is the bug this guards against'
	);
});

check('tracing is not paid for on the happy path', () => {
	const { use, retries } = buildPlaywrightConfig(true);

	assert.equal(
		use.trace,
		'on-first-retry',
		'`retain-on-failure` traces every test and discards it on success, so a green suite pays the tracing cost in full'
	);
	assert.ok(
		retries > 0,
		'on-first-retry only yields artefacts if a failing test is actually retried under CI'
	);
});

check('slow tests are reported', () => {
	const { reportSlowTests } = buildPlaywrightConfig(true);

	assert.notEqual(
		reportSlowTests,
		null,
		'null silences the one report that would surface an expensive beforeEach'
	);
	assert.ok(
		reportSlowTests && reportSlowTests.threshold > 0,
		'a threshold of 0 flags every test and so says nothing'
	);
});

check('activation upgrades the database first, in both sites', () => {
	const os = require('node:os');
	const { spawnSync } = require('node:child_process');
	const project = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-activate-'));
	const bin = path.join(project, 'node_modules', '.bin');
	const log = path.join(project, 'calls.log');

	fs.mkdirSync(bin, { recursive: true });
	fs.writeFileSync(
		path.join(project, 'package.json'),
		JSON.stringify({ nkPluginToolkit: { plugins: ['my-plugin'] } })
	);
	// Records each call; `plugin list` answers with the plugin active.
	fs.writeFileSync(
		path.join(bin, 'wp-env'),
		`#!/bin/sh\necho "$*" >> "${log}"\ncase "$*" in *"plugin list"*) echo '["my-plugin"]';; esac\n`,
		{ mode: 0o755 }
	);

	const activate = () => {
		fs.writeFileSync(log, '');
		const result = spawnSync(
			process.execPath,
			[path.join(root, 'scripts', 'activate-plugin.js')],
			{
				cwd: project,
				encoding: 'utf-8',
				env: { ...process.env, CI: '' },
			}
		);

		assert.equal(result.status, 0, result.stderr);

		// The sites do not wait for each other; the sort keeps each one's order.
		return fs
			.readFileSync(log, 'utf-8')
			.trim()
			.split('\n')
			.filter((line) => !line.includes('plugin list'))
			.sort((a, b) => a.split(' ')[1].localeCompare(b.split(' ')[1]));
	};

	try {
		const development = [
			'run cli wp core update-db --quiet',
			'run cli wp plugin activate my-plugin',
		];
		assert.deepEqual(activate(), [
			...development,
			'run tests-cli wp core update-db --quiet',
			'run tests-cli wp plugin activate my-plugin',
		]);

		fs.writeFileSync(
			path.join(project, '.wp-env.json'),
			'{"testsEnvironment":false}'
		);
		assert.deepEqual(activate(), development);
	} finally {
		fs.rmSync(project, { recursive: true, force: true });
	}
});

check('every runtime require is a declared dependency', () => {
	const declared = new Set([
		...Object.keys(pkg.dependencies || {}),
		...Object.keys(pkg.peerDependencies || {}),
	]);
	const files = [
		'lint-staged.js',
		'playwright.js',
		'stylelint.js',
		'scripts/env-ports.js',
		'scripts/port-claims.js',
		'scripts/wp-env.js',
		'scripts/activate-plugin.js',
	];

	for (const file of files) {
		const source = fs.readFileSync(path.join(root, file), 'utf-8');

		for (const [, id] of source.matchAll(/require\(\s*'([^']+)'/g)) {
			if (id.startsWith('.') || id.startsWith('node:')) {
				continue;
			}

			const name = id.startsWith('@')
				? id.split('/').slice(0, 2).join('/')
				: id.split('/')[0];

			assert.ok(
				declared.has(name),
				`${file} requires "${name}", which is not declared`
			);
		}
	}
});

if (failures) {
	console.error(`\n${failures} check(s) failed.`);
	process.exit(1);
}

console.log('\nAll checks passed.');
