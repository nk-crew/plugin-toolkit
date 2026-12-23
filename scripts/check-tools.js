const fs = require('node:fs');
const path = require('node:path');
const {
	availablePort,
	command,
	requireSuccess,
	withNetworkPhase,
} = require('./check-process.js');
const {
	localBin,
	localSource,
	readJson,
	siteCommand,
	siteConfig,
} = require('./check-site.js');

// What tells one site of a Playwright run from another.
const SITE_VARIABLES = [
	'COMPOSE_PROJECT_NAME',
	'NK_CHECK_COMPOSE',
	'NK_CHECK_WP_CONFIG',
	'PLAYWRIGHT_TEST_BASE_URL',
	'WP_BASE_URL',
	'WP_ENV_HOME',
	'WP_ENV_PORT',
	'WP_ENV_TESTS_PORT',
];

function pluginDirectory(toolkit) {
	const slug = toolkit.plugins?.[0];
	if (!slug || !/^[\w-]+$/.test(slug)) {
		throw new Error(
			'Configure the main plugin in nkPluginToolkit.plugins.'
		);
	}
	return `wp-content/plugins/${slug}`;
}

function runPHPUnit({ root, toolkit, signal }, env, args) {
	const [bin, ...prefix] = siteCommand(
		env,
		localBin(root, 'wp-env'),
		'wordpress',
		pluginDirectory(toolkit)
	);
	return requireSuccess(
		bin,
		[...prefix, 'vendor/bin/phpunit', '-c', 'phpunit.xml.dist', ...args],
		{ cwd: root, env, signal }
	);
}

function composerMatchesLock(root) {
	const locked = readJson(path.join(root, 'composer.lock'), {});
	const installed = readJson(
		path.join(root, 'vendor/composer/installed.json'),
		{}
	);
	if (!locked.packages || !installed.packages || installed.dev === false) {
		return false;
	}
	const key = (pkg) =>
		JSON.stringify([
			pkg.name,
			pkg.version,
			pkg.source?.reference,
			pkg.dist?.reference,
		]);
	const actual = new Set(installed.packages.map(key));
	const expected = [...locked.packages, ...locked['packages-dev']];
	return (
		actual.size === expected.length &&
		expected.every((pkg) => actual.has(key(pkg)))
	);
}

async function canRunHostPHPCS({ root, toolkit, signal, env }, config) {
	const wanted =
		env.WP_ENV_PHP_VERSION || config.phpVersion || toolkit.hostPhp;
	if (!wanted || !fs.existsSync(path.join(root, 'vendor/bin/phpcs'))) {
		return false;
	}
	if (!composerMatchesLock(root)) {
		return false;
	}
	try {
		const options = { cwd: root, env, signal, capture: true };
		const php = await requireSuccess(
			'php',
			['-r', 'echo PHP_MAJOR_VERSION, ".", PHP_MINOR_VERSION;'],
			options
		);
		if (php !== wanted) {
			return false;
		}
		await requireSuccess(
			'composer',
			['validate', '--no-check-publish', '--no-check-all'],
			options
		);
		await requireSuccess('composer', ['check-platform-reqs'], options);
		return true;
	} catch (error) {
		signal.throwIfAborted();
		if (error.status || error.code === 'ENOENT') {
			return false;
		}
		throw error;
	}
}

async function runPHPCS(context, args, withSite) {
	const { root, toolkit, env, signal } = context;
	const script = toolkit.phpcsScript || 'lint';
	const target = toolkit.plugins?.[0] ? pluginDirectory(toolkit) : null;
	const config = siteConfig(root);
	const source = target && config.mappings[target];
	const hostRoot = source ? localSource(source, root) : root;
	if (
		args.host &&
		hostRoot &&
		(await canRunHostPHPCS({ ...context, root: hostRoot }, config))
	) {
		console.error(
			'Running PHPCS with compatible host PHP and locked dependencies.'
		);
		return requireSuccess(
			'composer',
			['run-script', script, '--', ...args.forward],
			{
				cwd: hostRoot,
				env,
				signal,
			}
		);
	}
	const directory = target || pluginDirectory(toolkit);
	console.error('Running PHPCS in Docker.');
	return withSite(async (siteEnv) => {
		const [bin, ...commandArgs] = siteCommand(
			siteEnv,
			localBin(root, 'wp-env'),
			'cli',
			directory
		);
		const options = { cwd: root, env: siteEnv, signal };
		await requireSuccess(
			bin,
			[...commandArgs, 'composer', 'install', '--no-interaction'],
			options
		);
		await requireSuccess(
			bin,
			[
				...commandArgs,
				'composer',
				'run-script',
				script,
				'--',
				...args.forward,
			],
			options
		);
	});
}

function playgroundPlugins(root, toolkit) {
	const explicit = toolkit.playgroundPlugins;
	if (explicit && Object.keys(explicit).length > 0) {
		return Object.entries(explicit).map(([file, source]) => {
			if (!/^[\w-]+\/[\w.-]+\.php$/.test(file)) {
				throw new Error(`Invalid Playground plugin entry: ${file}.`);
			}
			const directory = path.resolve(root, source);
			if (
				!fs.statSync(path.join(directory, path.basename(file))).isFile()
			) {
				throw new Error(`Missing Playground plugin entry: ${file}.`);
			}
			return [file, directory];
		});
	}
	const target = pluginDirectory(toolkit);
	const directory =
		localSource(siteConfig(root).mappings[target], root) || root;
	const entries = fs.readdirSync(directory).filter((file) => {
		if (
			!file.endsWith('.php') ||
			!fs.statSync(path.join(directory, file)).isFile()
		) {
			return false;
		}
		const fd = fs.openSync(path.join(directory, file), 'r');
		try {
			const header = Buffer.alloc(8192);
			fs.readSync(fd, header);
			return /^[ \t/*#@]*Plugin Name:/im.test(header.toString());
		} finally {
			fs.closeSync(fd);
		}
	});
	if (entries.length !== 1) {
		throw new Error(
			'Configure nkPluginToolkit.playgroundPlugins with each main PHP file.'
		);
	}
	return [[`${path.basename(target)}/${entries[0]}`, directory]];
}

async function runPlayground({ root, toolkit, signal, env }, args) {
	const plugins = playgroundPlugins(root, toolkit);
	const directory = fs.mkdtempSync(path.join(env.NK_CHECK_TEMP, 'play-'));
	try {
		const mounts = new Map(
			plugins.map(([file, source]) => [path.dirname(file), source])
		);
		const blueprint = path.join(directory, 'blueprint.json');
		fs.writeFileSync(
			blueprint,
			JSON.stringify({
				landingPage: '/wp-admin/',
				login: true,
				steps: plugins.map(([file]) => ({
					step: 'activatePlugin',
					pluginPath: `/wordpress/wp-content/plugins/${file}`,
				})),
			})
		);
		const port = args.port || (await availablePort());
		await requireSuccess(
			localBin(root, 'wp-playground-cli'),
			[
				'server',
				'--port',
				String(port),
				'--workers',
				'1',
				'--blueprint',
				blueprint,
				...Array.from(mounts, ([slug, source]) => [
					'--mount-dir',
					source,
					`/wordpress/wp-content/plugins/${slug}`,
				]).flat(),
				...args.forward,
			],
			{
				cwd: root,
				env: {
					...env,
					NODE_OPTIONS: [
						env.NODE_OPTIONS,
						`--require ${JSON.stringify(path.join(__dirname, 'playground-loopback.js'))}`,
					]
						.filter(Boolean)
						.join(' '),
					TMPDIR: directory,
					TMP: directory,
					TEMP: directory,
				},
				signal,
			}
		);
	} finally {
		fs.rmSync(directory, { force: true, recursive: true });
	}
}

/**
 * @param {Object[]} [sites] The environment of each worker's site, when the
 *                           run has several workers.
 */
async function runPlaywright(context, env, args, shard, temporary, sites) {
	const { root, signal } = context;
	const bin = localBin(root, 'playwright');
	const config = path.resolve(
		root,
		args.config || 'tests/e2e/playwright.config.js'
	);
	if (args.forward.includes('--list')) {
		const listEnv =
			args.shards === 2
				? reportEnvironment(env, createArtifacts(root))
				: env;
		return requireSuccess(
			bin,
			['test', '--config', config, ...args.forward, ...shard],
			{ cwd: root, env: listEnv, signal }
		);
	}

	const artifacts = createArtifacts(root);
	const workdir = fs.realpathSync(
		fs.mkdtempSync(path.join(temporary, 'playwright-'))
	);
	const auth = path.join(workdir, 'auth');
	fs.mkdirSync(auth);

	// Keep relative fixture reads working while hard-coded reporter outputs get their own cwd.
	for (const entry of fs.readdirSync(root)) {
		if (
			[
				'auth',
				'artifacts',
				'flaky-tests',
				'playwright-report',
				'blob-report',
				'test-results',
			].includes(entry)
		) {
			continue;
		}
		fs.symlinkSync(path.join(root, entry), path.join(workdir, entry));
	}
	fs.symlinkSync(artifacts, path.join(workdir, 'artifacts'));
	fs.mkdirSync(path.join(artifacts, 'flaky-tests'));
	fs.symlinkSync(
		path.join(artifacts, 'flaky-tests'),
		path.join(workdir, 'flaky-tests')
	);

	const playwrightEnv = {
		...reportEnvironment(env, artifacts),
		NK_CHECK_WORKDIR: workdir,
		STORAGE_STATE_PATH: path.join(auth, 'admin.json'),
	};
	const used = path.join(auth, 'sites-used');
	if (sites) {
		playwrightEnv.NK_CHECK_SITES_USED = used;
		playwrightEnv.NK_CHECK_SITES = JSON.stringify(
			sites.map((site, index) => ({
				...Object.fromEntries(
					SITE_VARIABLES.map((name) => [name, site[name]])
				),
				STORAGE_STATE_PATH: path.join(auth, `admin-${index}.json`),
			}))
		);
	}
	const { status } = await withNetworkPhase(env, 'browser', signal, () =>
		command(
			bin,
			[
				'test',
				'--config',
				config,
				`--workers=${args.workers}`,
				...args.forward,
				...shard,
				'--output',
				path.join(artifacts, 'test-results'),
			],
			{ cwd: workdir, env: playwrightEnv, signal }
		)
	);
	// A config that throws before the call leaves no mark either, so a failed
	// run keeps its own status and only gets the hint.
	const hint =
		sites && !fs.existsSync(used)
			? ' The config did not call createPlaywrightConfig, which several workers need to get a site each.'
			: '';
	if (status || hint) {
		throw Object.assign(
			new Error(`Playwright exited with status ${status}.${hint}`),
			{ status: status || 1 }
		);
	}
}

function createArtifacts(root) {
	const directory = path.join(root, 'artifacts');
	fs.mkdirSync(directory, { recursive: true });
	const artifacts = fs.mkdtempSync(path.join(directory, 'toolkit-'));
	console.error(`Playwright artifacts: ${artifacts}`);
	return artifacts;
}

function reportEnvironment(env, artifacts) {
	const scoped = {
		...env,
		NK_CHECK_ARTIFACTS: artifacts,
		PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(artifacts, 'playwright-report'),
	};
	for (const kind of ['JSON', 'JUNIT', 'BLOB']) {
		const file = `PLAYWRIGHT_${kind}_OUTPUT_FILE`;
		const directory = `PLAYWRIGHT_${kind}_OUTPUT_DIR`;
		const name = `PLAYWRIGHT_${kind}_OUTPUT_NAME`;
		scoped[directory] = path.join(artifacts, kind.toLowerCase());
		if (env[file]) {
			scoped[file] = path.join(
				scoped[directory],
				path.basename(env[file])
			);
		}
		if (env[name]) {
			scoped[name] = path.basename(env[name]);
		}
	}
	return scoped;
}

module.exports = { runPHPCS, runPHPUnit, runPlayground, runPlaywright };
