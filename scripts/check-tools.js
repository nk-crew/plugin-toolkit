const fs = require('node:fs');
const path = require('node:path');
const {
	availablePort,
	command,
	requireSuccess,
} = require('./check-process.js');
const {
	localBin,
	localSource,
	readJson,
	siteConfig,
} = require('./check-site.js');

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
	return requireSuccess(
		localBin(root, 'wp-env'),
		[
			'--config',
			env.NK_CHECK_WP_CONFIG,
			'run',
			`--env-cwd=${pluginDirectory(toolkit)}`,
			'wordpress',
			'--',
			'vendor/bin/phpunit',
			'-c',
			'phpunit.xml.dist',
			...args,
		],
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

async function canRunHostPHPCS({ root, toolkit, signal, env }) {
	const wanted =
		env.WP_ENV_PHP_VERSION ||
		siteConfig(root).phpVersion ||
		toolkit.hostPhp;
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
	if (args.host && (await canRunHostPHPCS(context))) {
		console.error(
			'Running PHPCS with compatible host PHP and locked dependencies.'
		);
		return requireSuccess(
			'composer',
			['run-script', script, '--', ...args.forward],
			{
				cwd: root,
				env,
				signal,
			}
		);
	}
	console.error('Running PHPCS in Docker.');
	return withSite(async (siteEnv) => {
		const commandArgs = [
			'--config',
			siteEnv.NK_CHECK_WP_CONFIG,
			'run',
			`--env-cwd=${pluginDirectory(toolkit)}`,
			'cli',
			'--',
			'composer',
		];
		const wpEnv = localBin(root, 'wp-env');
		const options = { cwd: root, env: siteEnv, signal };
		if (
			fs.existsSync(path.join(root, 'vendor/bin/phpcs')) &&
			composerMatchesLock(root)
		) {
			await requireSuccess(
				wpEnv,
				[
					...commandArgs,
					'validate',
					'--no-check-publish',
					'--no-check-all',
				],
				options
			);
			await requireSuccess(
				wpEnv,
				[...commandArgs, 'check-platform-reqs'],
				options
			);
		} else {
			await requireSuccess(
				wpEnv,
				[...commandArgs, 'install', '--no-interaction'],
				options
			);
		}
		await requireSuccess(
			wpEnv,
			[...commandArgs, 'run-script', script, '--', ...args.forward],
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
			process.execPath,
			[
				'--require',
				path.join(__dirname, 'playground-loopback.js'),
				localBin(root, 'wp-playground-cli'),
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

async function runPlaywright(context, env, args, shard, temporary) {
	const { root, signal } = context;
	const bin = localBin(root, 'playwright');
	const config = path.resolve(
		root,
		args.config || 'tests/e2e/playwright.config.js'
	);
	if (args.forward.includes('--list')) {
		const listEnv = { ...env };
		if (args.shards === 2) {
			const suffix = shard[0].startsWith('--shard=1/')
				? 'shard-1'
				: 'shard-2';
			for (const kind of ['JSON', 'JUNIT', 'BLOB']) {
				for (const option of ['FILE', 'NAME', 'DIR']) {
					const key = `PLAYWRIGHT_${kind}_OUTPUT_${option}`;
					if (env[key]) {
						listEnv[key] = `${env[key]}.${suffix}`;
					}
				}
			}
		}
		return requireSuccess(
			bin,
			['test', '--config', config, ...args.forward, ...shard],
			{ cwd: root, env: listEnv, signal }
		);
	}

	const parent = path.join(root, 'artifacts');
	fs.mkdirSync(parent, { recursive: true });
	const artifacts = fs.mkdtempSync(path.join(parent, 'toolkit-'));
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
		...env,
		NK_CHECK_WORKDIR: workdir,
		NK_CHECK_ARTIFACTS: artifacts,
		STORAGE_STATE_PATH: path.join(auth, 'admin.json'),
		PLAYWRIGHT_HTML_OUTPUT_DIR: path.join(artifacts, 'playwright-report'),
		PLAYWRIGHT_BLOB_OUTPUT_DIR: path.join(artifacts, 'blob-report'),
	};
	for (const kind of ['JSON', 'JUNIT', 'BLOB']) {
		const file = `PLAYWRIGHT_${kind}_OUTPUT_FILE`;
		const directory = `PLAYWRIGHT_${kind}_OUTPUT_DIR`;
		const name = `PLAYWRIGHT_${kind}_OUTPUT_NAME`;
		if (env[file]) {
			playwrightEnv[file] = path.join(
				artifacts,
				path.basename(env[file])
			);
		}
		if (kind !== 'BLOB') {
			playwrightEnv[directory] = artifacts;
		}
		if (env[name]) {
			playwrightEnv[name] = path.basename(env[name]);
		}
	}

	console.error(`Playwright artifacts: ${artifacts}`);
	const { status } = await command(
		bin,
		[
			'test',
			'--config',
			config,
			'--workers=1',
			...args.forward,
			...shard,
			'--output',
			path.join(artifacts, 'test-results'),
		],
		{ cwd: workdir, env: playwrightEnv, signal }
	);
	if (status) {
		throw Object.assign(
			new Error(`Playwright exited with status ${status}.`),
			{ status }
		);
	}
}

module.exports = { runPHPCS, runPHPUnit, runPlayground, runPlaywright };
