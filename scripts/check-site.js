const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requireSuccess, reserveSitePort } = require('./check-process.js');
const { cacheRepositories, seedRepositories } = require('./check-sources.js');

function readJson(file, fallback) {
	try {
		return JSON.parse(fs.readFileSync(file, 'utf8'));
	} catch (error) {
		if (fallback !== undefined && error.code === 'ENOENT') {
			return fallback;
		}
		throw error;
	}
}

function localBin(root, name) {
	return path.join(
		root,
		'node_modules',
		'.bin',
		process.platform === 'win32' ? `${name}.cmd` : name
	);
}

function siteConfig(root) {
	const load = (name) => readJson(path.join(root, name), {});
	const base = load('.wp-env.json');
	const override = load('.wp-env.override.json');
	const tests = base.env?.tests;
	const testsOverride = override.env?.tests;
	const config = {
		...base,
		...override,
		...tests,
		...testsOverride,
		config: {
			WP_DEBUG: false,
			SCRIPT_DEBUG: false,
			...base.config,
			...override.config,
			...tests?.config,
			...testsOverride?.config,
		},
		mappings: {
			...base.mappings,
			...override.mappings,
			...tests?.mappings,
			...testsOverride?.mappings,
		},
		lifecycleScripts: {
			...base.lifecycleScripts,
			...override.lifecycleScripts,
		},
	};
	delete config.env;
	delete config.testsPort;
	return config;
}

function localSource(value, cwd) {
	if (value?.startsWith(`~${path.sep}`)) {
		return path.resolve(os.homedir(), value.slice(2));
	}
	if (value?.startsWith('.') || path.isAbsolute(value || '')) {
		return path.resolve(cwd, value);
	}
	return null;
}

function ensureIsolatedUploads(config) {
	for (const target of Object.keys(config.mappings)) {
		const name = path.posix
			.normalize(target.replaceAll('\\', '/'))
			.replace(/^\/|\/$/g, '');
		if (
			['', '.', 'wp-content'].includes(name) ||
			name === 'wp-content/uploads' ||
			name.startsWith('wp-content/uploads/') ||
			name.startsWith('..')
		) {
			throw new Error(
				`The mapping "${target}" would share test-site storage.`
			);
		}
	}
	for (const key of ['UPLOADS', 'WP_CONTENT_DIR']) {
		if (config.config[key] !== undefined) {
			throw new Error(
				`Remove ${key} from the isolated test configuration.`
			);
		}
	}
}

function isolatedConfig(root, folder, input) {
	const config = {
		...input,
		phpmyadmin: false,
		autoPort: false,
		testsEnvironment: false,
	};
	delete config.mysqlPort;
	delete config.phpmyadminPort;
	ensureIsolatedUploads(config);
	const core = localSource(process.env.WP_ENV_CORE || config.core, root);
	if (core) {
		const copy = path.join(folder, 'core');
		fs.cpSync(core, copy, { recursive: true, dereference: true });
		config.core = copy;
	}
	return config;
}

async function withSite({ root, signal, env }, work) {
	const wpEnv = localBin(root, 'wp-env');
	const { version } = readJson(
		path.join(root, 'node_modules/@wordpress/env/package.json'),
		{}
	);
	if (
		!version ||
		Number(version.split('.')[0]) < 12 ||
		/^12\.[01]\./.test(version)
	) {
		throw new Error(
			'Isolated checks require @wordpress/env 12.2 or later.'
		);
	}

	const input = siteConfig(root);
	const { port, release } = await reserveSitePort(signal);
	try {
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-check-'));
		return await startSite(
			{ root, signal, env, folder, wpEnv, input, version, port },
			work
		);
	} finally {
		release();
	}
}

async function startSite(
	{ root, signal, env, folder, wpEnv, input, version, port },
	work
) {
	const wpHome = path.join(folder, 'wp-env');
	const configPath = path.join(folder, '.wp-env.check.json');
	const baseURL = `http://localhost:${port}`;
	const siteEnv = {
		...env,
		NK_CHECK_WP_CONFIG: configPath,
		COMPOSE_PROJECT_NAME: `nk-check-${crypto.randomUUID()}`,
		COMPOSE_DISABLE_ENV_FILE: '1',
		WP_ENV_HOME: wpHome,
		WP_ENV_PORT: String(port),
		WP_ENV_TESTS_PORT: String(port),
		WP_BASE_URL: baseURL,
		PLAYWRIGHT_TEST_BASE_URL: baseURL,
	};
	for (const name of Object.keys(siteEnv)) {
		if (/^WP_ENV_(TESTS_)?(MYSQL|PHPMYADMIN)_PORT$/.test(name)) {
			delete siteEnv[name];
		}
	}

	try {
		const config = isolatedConfig(root, folder, input);
		config.config = {
			...config.config,
			WP_HOME: baseURL,
			WP_SITEURL: baseURL,
			WP_TESTS_DOMAIN: `localhost:${port}`,
		};
		if (config.core !== input.core) {
			delete siteEnv.WP_ENV_CORE;
		}
		fs.writeFileSync(configPath, JSON.stringify(config));
		const cache = path.join(
			root,
			'node_modules/.cache/nk-plugin-toolkit',
			version
		);
		// wp-env honors its legacy hashed work directory when it already exists.
		const digest = crypto
			.createHash('md5')
			.update(configPath)
			.digest('hex');
		const workdir = path.join(wpHome, digest);
		if (!process.env.CI) {
			fs.mkdirSync(workdir, { recursive: true });
			await seedRepositories(cache, workdir, signal);
		}
		await requireSuccess(wpEnv, ['start', '--config', configPath], {
			cwd: root,
			env: siteEnv,
			signal,
		});
		const result = await fetch(`${baseURL}/wp-login.php`, {
			signal: AbortSignal.any
				? AbortSignal.any([signal, AbortSignal.timeout(10_000)])
				: signal,
		});
		if (!result.ok) {
			await result.body?.cancel();
			throw new Error(
				`WordPress readiness returned HTTP ${result.status}.`
			);
		}
		await result.body?.cancel();
		if (!process.env.CI) {
			await cacheRepositories(cache, workdir, signal);
		}
		return await work(siteEnv, folder);
	} finally {
		await cleanupSite({ folder, root, wpHome, siteEnv });
	}
}

async function cleanupSite({ folder, root, wpHome, siteEnv }) {
	// Avoid wp-env destroy, which also removes shared base images.
	const entries = fs.existsSync(wpHome) ? fs.readdirSync(wpHome) : [];
	for (const entry of entries) {
		const compose = path.join(wpHome, entry, 'docker-compose.yml');
		if (fs.existsSync(compose)) {
			try {
				await requireSuccess(
					'docker',
					[
						'compose',
						'-f',
						compose,
						'down',
						'--volumes',
						'--remove-orphans',
						'--rmi',
						'local',
					],
					{ cwd: root, env: siteEnv }
				);
			} catch (error) {
				throw new Error(
					`Could not clean up ${siteEnv.COMPOSE_PROJECT_NAME}. Its Compose file is ${compose}.`,
					{ cause: error }
				);
			}
		}
	}
	fs.rmSync(folder, { recursive: true, force: true });
}

module.exports = { localBin, localSource, readJson, siteConfig, withSite };
