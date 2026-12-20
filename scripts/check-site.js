const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const {
	command,
	localSlot,
	requireSuccess,
	reserveSitePort,
	withNetworkPhase,
} = require('./check-process.js');
const { cacheRepositories, seedRepositories } = require('./check-sources.js');
const { warmSite, prepareSite, prepareDatabase } = require('./check-warm.js');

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
			...base.config,
			...override.config,
			WP_DEBUG: false,
			SCRIPT_DEBUG: false,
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

function canSeedAlongside(source, root) {
	if (localSource(source, root)) {
		return true;
	}
	// wp-env extracts versioned archives into the unversioned slug directory.
	// Avoid both Git directories even on case-insensitive filesystems.
	const archive =
		/^https:\/\/downloads\.wordpress\.org\/(?:plugin|theme)\/([a-z0-9_-]+)(?:\.\d+)*\.zip$/.exec(
			source
		);
	return archive && !['wordpress', 'wordpress-phpunit'].includes(archive[1]);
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
		const source = fs.realpathSync(core);
		const excluded = new Set(['.git', 'node_modules', 'wp-config.php']);
		function included(entry) {
			const relative = path.relative(source, entry);
			const parts = relative.split(path.sep);
			return (
				!path.isAbsolute(relative) &&
				parts[0] !== '..' &&
				!parts.some((part) => excluded.has(part)) &&
				!['wp-content/uploads', 'wp-content/db.php'].includes(
					parts.join('/')
				)
			);
		}
		fs.cpSync(source, copy, {
			recursive: true,
			dereference: true,
			filter: (entry) => {
				if (!included(entry) || !fs.existsSync(entry)) {
					return false;
				}
				const resolved = fs.realpathSync(entry);
				if (!included(resolved)) {
					return false;
				}
				if (fs.lstatSync(entry).isSymbolicLink()) {
					for (
						let ancestor = path.dirname(entry);
						included(ancestor);
						ancestor = path.dirname(ancestor)
					) {
						if (fs.realpathSync(ancestor) === resolved) {
							return false;
						}
					}
				}
				return true;
			},
		});
		config.core = copy;
	}
	return config;
}

// wp-env run resolves the latest WordPress version over HTTP on every call.
// For our own commands the site is already running and the cwd is known.
function siteCommand(env, wpEnv, container, directory = '') {
	const compose = env.NK_CHECK_COMPOSE;
	if (env.NK_CHECK_WP_CONFIG && compose && fs.existsSync(compose)) {
		return [
			'docker',
			'compose',
			'-f',
			compose,
			'exec',
			'-w',
			path.posix.join('/var/www/html', directory),
			'--user',
			`${process.getuid()}:${process.getgid()}`,
			...(!process.stdin.isTTY || !process.stdout.isTTY || !directory
				? ['-T']
				: []),
			container,
		];
	}
	return [
		wpEnv,
		...(env.NK_CHECK_WP_CONFIG ? ['--config', env.NK_CHECK_WP_CONFIG] : []),
		'run',
		...(directory ? [`--env-cwd=${directory}`] : []),
		container,
		...(directory ? ['--'] : []),
	];
}

const rebuild = Symbol('rebuild');

async function withSite({ root, signal, env, focused, php }, work) {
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
	if (
		php &&
		(process.platform === 'win32' ||
			!version.startsWith('12.') ||
			Object.keys(input.config).some((key) => key.startsWith('DB_')))
	) {
		throw new Error(
			'Paired PHP checks require the wp-env 12 Compose database on macOS or Linux.'
		);
	}
	const context = { root, signal, env, wpEnv, input, version, php };
	if (
		focused &&
		!env.CI &&
		env.AMP_ORB === '1' &&
		process.platform === 'linux'
	) {
		ensureIsolatedUploads(input);
		const warm = await warmSite(root, input, version, env, signal);
		const { folder, key } = warm;
		if (fs.existsSync(folder)) {
			let state;
			try {
				if (key) state = readJson(path.join(folder, 'ready.json'), {});
			} catch (error) {
				if (!(error instanceof SyntaxError)) throw error;
			}
			if (key && state?.key === key && Number.isInteger(state.port)) {
				fs.unlinkSync(path.join(folder, 'ready.json'));
				const result = await startSite(
					{
						...context,
						folder,
						warm,
						port: state.port,
						restore: true,
					},
					work
				);
				if (result !== rebuild) return result;
			} else {
				await cleanupSite(folder, root, env);
			}
		}
		if (key) context.warm = warm;
	}
	const { port, release } = await reserveSitePort(signal);
	try {
		const folder =
			context.warm?.folder ||
			fs.mkdtempSync(path.join(env.NK_CHECK_TEMP, 'site-'));
		if (context.warm) {
			fs.mkdirSync(folder, { mode: 0o700 });
			// Docker volumes can outlive the temporary directory.
			fs.writeFileSync(path.join(folder, 'project'), crypto.randomUUID());
		}
		return await startSite({ ...context, folder, port }, work);
	} finally {
		release();
	}
}

async function startSite(
	{
		root,
		signal,
		env,
		folder,
		wpEnv,
		input,
		version,
		port,
		warm,
		restore,
		php,
	},
	work
) {
	const wpHome = path.join(folder, 'wp-env');
	const configPath = path.join(folder, '.wp-env.check.json');
	const baseURL = `http://localhost:${port}`;
	const siteEnv = {
		...composeEnv(folder, env),
		NK_CHECK_WP_CONFIG: configPath,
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

	let failure;
	let keep = false;
	try {
		const config = isolatedConfig(root, folder, input);
		if (warm) config.core = warm.selected;
		config.config = {
			...config.config,
			WP_HOME: baseURL,
			WP_SITEURL: baseURL,
			WP_TESTS_DOMAIN: `localhost:${port}`,
		};
		if (config.core !== input.core) {
			delete siteEnv.WP_ENV_CORE;
		}
		const gitLocals = await requireSuccess(
			'git',
			['rev-parse', '--local-env-vars'],
			{
				cwd: root,
				env: siteEnv,
				signal,
				capture: true,
			}
		);
		for (const variable of gitLocals.split('\n')) {
			delete siteEnv[variable];
		}
		fs.writeFileSync(configPath, JSON.stringify(config));
		const npmCache = path.join(
			root,
			'node_modules/.cache/nk-plugin-toolkit',
			version
		);
		// Keep Git objects checkout-local, but out of npm ci's deletion path.
		const gitDir = path.join(root, '.git');
		const cache = fs
			.lstatSync(gitDir, { throwIfNoEntry: false })
			?.isDirectory()
			? path.join(gitDir, 'nk-plugin-toolkit', version)
			: npmCache;
		// wp-env honors its legacy hashed work directory when it already exists.
		const digest = crypto
			.createHash('md5')
			.update(configPath)
			.digest('hex');
		const workdir = path.join(wpHome, digest);
		if (process.platform !== 'win32' && version.startsWith('12.')) {
			siteEnv.NK_CHECK_COMPOSE = path.join(workdir, 'docker-compose.yml');
		}
		if (restore) {
			try {
				await prepareSite(siteEnv, root, signal, true);
			} catch (error) {
				signal.throwIfAborted();
				console.error(
					`Rebuilding unavailable WordPress site: ${error.message}`
				);
				return rebuild;
			}
			console.error(`Restored isolated WordPress on port ${port}.`);
		} else {
			// wp-env bind-mounts both trees at runtime. The classic Docker builder
			// otherwise sends them to the daemon twice, even on cache hits.
			fs.mkdirSync(workdir, { recursive: true });
			fs.writeFileSync(
				path.join(workdir, '.dockerignore'),
				'WordPress\nWordPress-PHPUnit\n'
			);
			const selectedCore = env.WP_ENV_CORE || input.core;
			const sources = [
				...(input.plugins || []),
				...(input.themes || []),
				...Object.values(input.mappings),
			];
			// Different repos can have the same wp-env basename.
			const reuseSources =
				!env.CI &&
				(!selectedCore ||
					/^WordPress\/WordPress(?:#.+)?$/.test(selectedCore)) &&
				sources.every((source) => canSeedAlongside(source, root));
			if (reuseSources) {
				await seedRepositories(
					fs.existsSync(cache) ? cache : npmCache,
					workdir,
					signal,
					siteEnv
				);
			}
			const start = performance.now();
			const elapsed = () =>
				((performance.now() - start) / 1000).toFixed(1);
			console.error(
				`Starting isolated WordPress on port ${port} with wp-env.`
			);
			const progress = setInterval(() => {
				console.error(
					`Waiting for wp-env on port ${port} (${elapsed()}s).`
				);
			}, 30000);
			try {
				await withNetworkPhase(env, 'docker', signal, () =>
					requireSuccess(
						wpEnv,
						[
							'start',
							'--config',
							configPath,
							...(warm ? ['--no-scripts'] : []),
						],
						{
							cwd: root,
							env: siteEnv,
							signal,
						}
					)
				);
				if (warm) await prepareSite(siteEnv, root, signal, false);
				else await waitForSite(baseURL, signal);
			} finally {
				clearInterval(progress);
			}
			console.error(`WordPress ready on port ${port} (${elapsed()}s).`);
			if (reuseSources) {
				await cacheRepositories(cache, workdir, signal, siteEnv);
			}
		}
		if (warm) {
			await requireSuccess(
				process.execPath,
				[path.join(__dirname, 'activate-plugin.js')],
				{ cwd: root, env: siteEnv, signal }
			);
			await waitForSite(baseURL, signal);
			keep = true;
		}
		if (php) {
			// Keep the activation and fixtures installed by the afterStart hook.
			await prepareDatabase(siteEnv, root, signal, false);
			for (const script of ['check:phpcs', 'check:phpunit']) {
				await requireSuccess('npm', ['run', script], {
					cwd: root,
					env: siteEnv,
					signal,
				});
			}
			await prepareDatabase(siteEnv, root, signal, true);
			console.error(
				`Restored the WordPress database on port ${port} after PHP checks.`
			);
		}
		return await work(siteEnv, warm ? env.NK_CHECK_TEMP : folder);
	} catch (error) {
		failure = error;
		throw error;
	} finally {
		if (keep && !signal.aborted) {
			const pending = path.join(folder, 'pending.json');
			fs.writeFileSync(pending, JSON.stringify({ key: warm.key, port }));
			fs.renameSync(pending, path.join(folder, 'ready.json'));
		} else {
			await cleanupSite(folder, root, env).catch((error) => {
				if (!failure) {
					throw error;
				}
				console.error(error.message);
			});
		}
	}
}

async function waitForSite(url, signal) {
	const timeout = AbortSignal.timeout(10_000);
	const ready = AbortSignal.any
		? AbortSignal.any([signal, timeout])
		: timeout;
	let last;
	while (!ready.aborted && !signal.aborted) {
		try {
			const response = await fetch(`${url}/wp-login.php`, {
				signal: ready,
			});
			await response.body?.cancel();
			if (response.ok) {
				return;
			}
			last = new Error(
				`WordPress readiness returned HTTP ${response.status}.`
			);
		} catch (error) {
			last = error;
		}
		await delay(250, undefined, { signal: ready }).catch(() => {});
	}
	signal.throwIfAborted();
	throw new Error('The isolated WordPress site did not become ready.', {
		cause: last,
	});
}

function composeEnv(folder, env) {
	const project = path.join(folder, 'project');
	const id = crypto
		.createHash('sha256')
		.update(folder)
		.update(fs.existsSync(project) ? fs.readFileSync(project) : '')
		.digest('hex')
		.slice(0, 24);
	const result = {
		...env,
		COMPOSE_PROJECT_NAME: `nk-check-${id}`,
		COMPOSE_DISABLE_ENV_FILE: '1',
	};
	delete result.COMPOSE_FILE;
	delete result.COMPOSE_ENV_FILES;
	return result;
}

async function cleanupSite(folder, root, env) {
	const wpHome = path.join(folder, 'wp-env');
	const siteEnv = { ...composeEnv(folder, env), WP_ENV_HOME: wpHome };
	// Avoid wp-env destroy, which also removes shared base images.
	const entries = fs.existsSync(wpHome) ? fs.readdirSync(wpHome) : [];
	for (const entry of entries) {
		const compose = path.join(wpHome, entry, 'docker-compose.yml');
		if (fs.existsSync(compose)) {
			await withNetworkPhase(
				env,
				'docker',
				new AbortController().signal,
				async () => {
					try {
						const args = ['compose', '-f', compose];
						const options = { cwd: root, env: siteEnv };
						// wp-env keeps cli alive with a sleep loop that ignores SIGTERM.
						// Always run down, with the normal grace period for Apache and MariaDB.
						await command(
							'docker',
							[...args, 'stop', '--timeout', '0', 'cli'],
							options
						).catch((error) => console.error(error.message));
						await requireSuccess(
							'docker',
							[
								...args,
								'down',
								'--volumes',
								'--remove-orphans',
								'--rmi',
								'local',
							],
							options
						);
					} catch (error) {
						throw new Error(
							`Could not clean up ${siteEnv.COMPOSE_PROJECT_NAME}. Its Compose file is ${compose}.`,
							{ cause: error }
						);
					}
				}
			);
		}
	}
	// Keep answering checkout lease probes while removing both source trees.
	await fs.promises.rm(folder, { recursive: true, force: true });
}

async function cleanupChecks(directory, root) {
	const entries = fs
		.readdirSync(directory, { withFileTypes: true })
		.filter(
			(entry) => entry.isDirectory() && entry.name.startsWith('site-')
		);
	const cleanups = await Promise.allSettled(
		entries.map(async (entry) => {
			// A dead worker no longer owns its slot. Rejoin before touching
			// Docker, without waiting for memory to free up to remove a site.
			const env = { ...process.env };
			delete env.NK_DEVSERVER_GATE;
			const release = await localSlot(
				new AbortController().signal,
				root,
				env
			);
			try {
				await cleanupSite(path.join(directory, entry.name), root, env);
			} finally {
				release();
			}
		})
	);
	const failures = cleanups.filter((result) => result.status === 'rejected');
	if (failures.length) {
		const errors = failures.map((result) => result.reason);
		throw new AggregateError(
			errors,
			errors.map((error) => error.message).join('\n')
		);
	}
	fs.rmSync(directory, { recursive: true, force: true });
}

module.exports = {
	cleanupChecks,
	localBin,
	localSource,
	readJson,
	siteCommand,
	siteConfig,
	withSite,
};
