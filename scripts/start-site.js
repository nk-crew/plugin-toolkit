#!/usr/bin/env node

/**
 * `wp-env start` for the Docker runtime, with the waiting taken out.
 *
 *     node start-site.js [--config <file>] [--no-scripts]
 *
 * wp-env runs its steps one after another and polls the database every five
 * seconds. This runs the same steps from wp-env's own modules side by side.
 * The work directory, Compose project, service names and configuration
 * checksum stay wp-env's, so every other wp-env command works on the result.
 *
 * Sites that only live for a check or a CI job also get smaller images and a
 * database that never waits for the disk.
 *
 * It relies on wp-env internals. Anything it does not know goes to wp-env.
 */

const { spawn } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { extractRelease } = require('./check-sources.js');
const { localBin } = require('./check-site.js');
const { findProjectRoot } = require('./env-ports.js');

const SUPPORTED = /^12\.4\./;

const args = process.argv.slice(2);
const customConfig = args.includes('--config')
	? args[args.indexOf('--config') + 1]
	: undefined;
const SITE_IMAGE = 'nk-check-site';
const cachedSources = process.env.NK_CHECK_SOURCES;
const isolated = Boolean(process.env.NK_CHECK_WP_CONFIG);
let disposable = isolated || Boolean(process.env.CI);

const projectRoot = findProjectRoot();
const wpEnvRoot = fs.realpathSync(
	path.join(projectRoot, 'node_modules/@wordpress/env')
);
const lib = (name) => require(path.join(wpEnvRoot, 'lib', name));

const spinner = new Proxy({}, { get: () => () => {}, set: () => true });

function run(bin, binArgs) {
	return new Promise((resolve, reject) => {
		const child = spawn(bin, binArgs, {
			stdio: ['ignore', 'pipe', 'pipe'],
		});
		let stdout = '';
		let stderr = '';
		child.stdout.on('data', (data) => {
			stdout += data;
		});
		child.stderr.on('data', (data) => {
			stderr += data;
		});
		child.once('error', reject);
		child.once('close', (status) => {
			if (status === 0) {
				resolve(stdout.trim());
				return;
			}
			reject(
				new Error(
					`${bin} ${binArgs.join(' ').slice(0, 200)} exited with status ${status}.\n${(stderr || stdout).trim()}`
				)
			);
		});
	});
}

/**
 * Drops the tools only Xdebug and SPX need, and the global PHPUnit, from a
 * wp-env Dockerfile, and runs what is left in one layer.
 */
function leanDockerfile(source) {
	const instructions = source
		.replace(/^\s*#.*$/gm, '')
		.split(/(?<!\\)\n/)
		.filter((line) => line.trim());
	const result = [];
	let commands = [];
	const flush = () => {
		if (commands.length) {
			result.push(`RUN ${commands.join(' && \\\n')}`);
		}
		commands = [];
	};
	for (const instruction of instructions) {
		if (
			/^RUN (apt-get|apk) |\/etc\/sudoers|composer-setup|^RUN composer global/.test(
				instruction
			)
		) {
			continue;
		}
		if (instruction.startsWith('RUN ')) {
			commands.push(`( ${instruction.slice(4)} )`);
		} else {
			flush();
			result.push(instruction);
		}
	}
	if (/^FROM wordpress(?!:cli)/.test(result[0])) {
		// Compressing scripts for a browser on the same machine is most of
		// what Apache does during a test.
		commands.push('a2dismod --quiet --force deflate');
	}
	flush();
	result.splice(
		1,
		0,
		'ADD --chmod=755 https://getcomposer.org/download/latest-2.x/composer.phar /usr/local/bin/composer'
	);
	return `${result.join('\n')}\n`;
}

/**
 * A database image that is already initialized, so a new site starts on a copy
 * of its data directory instead of creating one.
 */
function databaseDockerfile({ image, command, environment }, databases) {
	const password = environment.MYSQL_ROOT_PASSWORD;
	const options = `--user=mysql ${command.join(' ')}`;
	// The image's entrypoint does this with two starts of the server.
	const statements = [
		"DELETE FROM mysql.global_priv WHERE User = 'root' AND Host <> 'localhost';",
		'FLUSH PRIVILEGES;',
		`ALTER USER root@localhost IDENTIFIED BY '${password}';`,
		`CREATE USER root@'%' IDENTIFIED BY '${password}';`,
		"GRANT ALL ON *.* TO root@'%' WITH GRANT OPTION;",
		...databases.map((name) => `CREATE DATABASE \\\`${name}\\\`;`),
	];
	return `FROM ${image}
RUN mariadb-install-db ${options} --skip-test-db --auth-root-authentication-method=normal > /dev/null && \\
	printf '%s\\n' ${statements.map((sql) => `"${sql}"`).join(' ')} | mariadbd ${options} --bootstrap
`;
}

/**
 * Writes wp-env's Compose file and Dockerfiles with our changes.
 *
 * @return {Map} The databases that use each image shared by sites, and the
 *               image's `docker build` options.
 */
async function writeFiles(config) {
	const directory = config.workDirectoryPath;
	const { writeDockerFiles } = lib('runtime/docker/docker-config.js');
	await writeDockerFiles(config);
	const yaml = require(require.resolve('js-yaml', { paths: [wpEnvRoot] }));
	const compose = yaml.load(
		fs.readFileSync(config.dockerComposeConfigPath, 'utf8')
	);
	const services = Object.values(compose.services);
	for (const service of services) {
		if (!service.healthcheck) {
			continue;
		}
		// wp-env looks at a starting database every five seconds.
		service.healthcheck.start_interval = '250ms';
		if (disposable) {
			service.command = [
				'--innodb-flush-log-at-trx-commit=0',
				'--innodb-flush-method=nosync',
				'--innodb-doublewrite=0',
				'--innodb-log-file-size=16M',
			];
		}
	}

	const images = new Map();
	const databases = services
		.filter(({ healthcheck }) => healthcheck)
		.map(({ environment }) => environment.MYSQL_DATABASE);
	for (const [name, service] of Object.entries(compose.services)) {
		if (!disposable || (!service.build && !service.healthcheck)) {
			continue;
		}
		const { dockerfile = 'Database.Dockerfile', args: buildArgs = {} } =
			service.build || {};
		const file = path.join(directory, dockerfile);
		const source = service.build
			? leanDockerfile(fs.readFileSync(file, 'utf8'))
			: databaseDockerfile(service, databases);
		fs.writeFileSync(file, source);
		const id = createHash('sha256')
			.update(JSON.stringify([source, buildArgs]))
			.digest('hex')
			.slice(0, 24);
		delete service.build;
		service.image = `${SITE_IMAGE}:${id}`;
		images.set(service.image, {
			databases: service.healthcheck
				? [...(images.get(service.image)?.databases || []), name]
				: [],
			options: [
				`--file=${file}`,
				...Object.entries(buildArgs).map(
					([key, value]) => `--build-arg=${key}=${value}`
				),
			],
		});
	}
	fs.writeFileSync(
		config.dockerComposeConfigPath,
		yaml.dump(compose, { forceQuotes: true })
	);
	// The sources next to the Dockerfiles are mounted, never copied.
	fs.writeFileSync(path.join(directory, '.dockerignore'), '*\n');
	return images;
}

/**
 * Builds the images that are missing. Disposable sites share theirs for a
 * week, which is also how often they pick up a new PHP or MariaDB release.
 */
async function prepareImages(config, compose, images) {
	if (!disposable) {
		await compose('build', '--quiet');
		return;
	}
	await run('docker', [
		'image',
		'prune',
		'--all',
		'--force',
		`--filter=label=${SITE_IMAGE}`,
		'--filter=until=168h',
	]).catch(() => {
		// Docker refuses a second prune while another site's still runs.
	});
	await Promise.all(
		[...images].map(async ([image, { databases, options }]) => {
			await run('docker', [
				'image',
				'inspect',
				'--format=ok',
				image,
			]).catch(() =>
				run('docker', [
					'build',
					'--quiet',
					`--tag=${image}`,
					`--label=${SITE_IMAGE}`,
					...options,
					config.workDirectoryPath,
				])
			);
			// The database can get ready while the larger images download.
			if (databases.length) {
				await compose('up', '-d', ...databases);
			}
		})
	);
}

const extracted = [];

async function extractCached(name, tag, target, subpath) {
	const found = await extractRelease(
		path.join(cachedSources, name),
		tag,
		target,
		subpath
	);
	if (found) {
		extracted.push(target);
	}
	return found;
}

/**
 * Downloads every source once. A new checkout gets the one ref it needs;
 * wp-env clones every branch and then fetches every tag.
 */
async function downloadSources(config) {
	const { downloadSource } = lib('download-sources.js');
	const sources = new Map();
	for (const env of environments(config)) {
		for (const source of [
			...env.pluginSources,
			...env.themeSources,
			...Object.values(env.mappings),
			env.coreSource,
		]) {
			// Like wp-env, which has one directory per address.
			if (source?.url && !sources.has(source.url)) {
				sources.set(source.url, source);
			}
		}
	}
	// Waits for every download, because wp-env cannot start again over a
	// directory that is still being written.
	const downloads = await Promise.allSettled(
		[...sources.values()].map(async (source) => {
			if (source.type !== 'git' || fs.existsSync(source.clonePath)) {
				await downloadSource(source, { onProgress() {}, spinner });
				return;
			}
			if (
				cachedSources &&
				source.url === 'https://github.com/WordPress/WordPress.git' &&
				(await extractCached('WordPress', source.ref, source.clonePath))
			) {
				return;
			}
			await run('git', [
				'clone',
				'--quiet',
				'--depth=1',
				// A later start of a kept environment fetches every tag.
				...(disposable ? [] : ['--filter=blob:none']),
				...(source.ref ? [`--branch=${source.ref}`] : []),
				source.url,
				source.clonePath,
			]);
			// Lets a later start switch to a branch.
			await run('git', [
				'-C',
				source.clonePath,
				'remote',
				'set-branches',
				'origin',
				'*',
			]);
		})
	);
	const failure = downloads.find(({ status }) => status === 'rejected');
	if (failure) {
		throw failure.reason;
	}
}

function environments({ env, testsEnvironment }) {
	return testsEnvironment ? [env.development, env.tests] : [env.development];
}

async function prepareSources(config) {
	const { readWordPressVersion } = lib('wordpress.js');
	const { setupWordPressDirectories } = lib('runtime/docker/wordpress.js');
	const downloadWPPHPUnit = lib('runtime/docker/download-wp-phpunit.js');
	await downloadSources(config);
	await setupWordPressDirectories(config);
	const [development, tests] = await Promise.all(
		environments(config).map((env) =>
			readWordPressVersion(env.coreSource, spinner, false)
		)
	);
	// WordPress reports 7.2, and its test suite is tagged 7.2.0.
	const tag = /^\d+\.\d+$/.test(development)
		? `${development}.0`
		: development;
	if (
		!cachedSources ||
		config.testsEnvironment ||
		!(await extractCached(
			'WordPress-PHPUnit',
			tag,
			path.join(config.workDirectoryPath, 'WordPress-PHPUnit'),
			'tests/phpunit'
		))
	) {
		await downloadWPPHPUnit(config, { development, tests }, spinner, false);
	}
}

/**
 * Runs consecutive `wp config set` commands in one WP-CLI process. wp-env
 * starts one for each of about a dozen constants.
 */
function joinConfigCommands(script) {
	return script.replace(
		/wp config set [^$`\\]*?(?= && (?!wp config set )|$)/s,
		(commands) => {
			const list = Buffer.from(
				JSON.stringify(
					commands
						.split(' && ')
						.map((command) => command.slice('wp '.length))
				)
			).toString('base64');
			return `wp eval --skip-wordpress 'foreach ( json_decode( base64_decode( "${list}" ) ) as $command ) { WP_CLI::runcommand( $command, [ "launch" => false ] ); }'`;
		}
	);
}

/**
 * Installs WordPress with wp-env's own commands, in the containers that are
 * already running instead of a new one per command.
 */
async function configure(config, compose) {
	const { v2 } = require(
		require.resolve('docker-compose', {
			paths: [fs.realpathSync(wpEnvRoot)],
		})
	);
	const exec = (service, [shell, flag, script]) =>
		compose('exec', '-T', service, shell, flag, joinConfigCommands(script));
	v2.run = exec;
	v2.exec = exec;
	const { configureWordPress, hasSameCoreSource } = lib(
		'runtime/docker/wordpress.js'
	);
	const [development, tests] = environments(config);
	const sites = { development: development.coreSource.path };
	if (tests) {
		sites.tests = hasSameCoreSource([development, tests])
			? tests.coreSource.testsPath
			: tests.coreSource.path;
	}
	await Promise.all(
		Object.entries(sites).map(async ([name, directory]) => {
			// The WordPress container writes this file when it starts.
			const file = path.join(directory, 'wp-config.php');
			const deadline = Date.now() + 30_000;
			while (
				!fs.existsSync(file) ||
				!fs.readFileSync(file, 'utf8').includes('wp-settings.php')
			) {
				if (Date.now() > deadline) {
					throw new Error(`${file} was not created.`);
				}
				await delay(50);
			}
			await configureWordPress(name, config, spinner);
		})
	);
}

async function start() {
	const { loadConfig } = lib('config');
	const { canAccessWPORG } = lib('wordpress.js');
	const { didCacheChange, setCache } = lib('cache.js');
	const { getSavedRuntime, saveRuntime } = lib('runtime');
	const config = await loadConfig(process.cwd(), customConfig, {
		resolvePorts: true,
		spinner,
	});
	// What `wp-env start` sets without options. It is part of the checksum.
	Object.assign(config, {
		debug: false,
		xdebug: undefined,
		spx: undefined,
	});
	const { workDirectoryPath } = config;
	const runtime = await getSavedRuntime(workDirectoryPath);
	if (
		!config.detectedLocalConfig ||
		(runtime && runtime !== 'docker') ||
		environments(config).some((env) => !env.coreSource) ||
		!(await canAccessWPORG())
	) {
		return false;
	}

	const cache = { workDirectoryPath };
	const checksum = lib('md5.js')(config);
	const changed = await didCacheChange('config_checksum', checksum, cache);
	const compose = (...composeArgs) =>
		run('docker', [
			'compose',
			'-f',
			config.dockerComposeConfigPath,
			...composeArgs,
		]);
	const existed = fs.existsSync(config.dockerComposeConfigPath);
	// A developer can set CI for one command on an environment with data.
	if (
		!isolated &&
		existed &&
		!fs
			.readFileSync(config.dockerComposeConfigPath, 'utf8')
			.includes(SITE_IMAGE)
	) {
		disposable = false;
	}
	const images = await writeFiles(config);

	if (changed) {
		if (existed) {
			await compose('down', '--remove-orphans');
		}
		const databases = config.testsEnvironment
			? ['mysql', 'tests-mysql']
			: ['mysql'];
		const steps = [
			prepareImages(config, compose, images),
			prepareSources(config),
		];
		if (!disposable) {
			steps.push(
				compose('pull', '--quiet', ...databases)
					// Without the registry, an image from an earlier start will do.
					.catch(() => {})
					.then(() => compose('up', '-d', ...databases))
			);
		}
		const failure = (await Promise.allSettled(steps)).find(
			({ status }) => status === 'rejected'
		);
		if (failure) {
			throw failure.reason;
		}
	}
	await compose('up', '-d');
	if (changed) {
		await configure(config, compose);
		await setCache('config_checksum', checksum, cache);
	}
	await saveRuntime('docker', workDirectoryPath);

	if (!args.includes('--no-scripts')) {
		process.env.NK_CHECK_COMPOSE = config.dockerComposeConfigPath;
		await lib('execute-lifecycle-script.js').executeLifecycleScript(
			'afterStart',
			config,
			spinner
		);
	}
	const port = async (service) =>
		(await compose('port', service, '3306')).split(':').pop();
	console.log(
		`WordPress development site started at ${config.env.development.config.WP_SITEURL}\nMySQL is listening on port ${await port('mysql')}`
	);
	if (config.testsEnvironment) {
		console.log(
			`WordPress test site started at ${config.env.tests.config.WP_SITEURL}\nMySQL for automated testing is listening on port ${await port('tests-mysql')}`
		);
	}
	return true;
}

async function main() {
	const { version } = JSON.parse(
		fs.readFileSync(path.join(wpEnvRoot, 'package.json'), 'utf8')
	);
	if (process.platform !== 'win32' && SUPPORTED.test(version)) {
		try {
			if (await start()) {
				return 0;
			}
		} catch (error) {
			if (error.constructor.name === 'LifecycleScriptError') {
				console.error(error.message);
				return 1;
			}
			console.error(
				`Starting again with wp-env, because the fast start failed: ${error.message}`
			);
			// wp-env clones into these, and Git refuses a directory with files.
			for (const directory of extracted) {
				fs.rmSync(directory, { recursive: true, force: true });
			}
		}
	}
	return new Promise((resolve, reject) => {
		const child = spawn(
			localBin(projectRoot, 'wp-env'),
			['start', ...args],
			{ stdio: 'inherit', shell: process.platform === 'win32' }
		);
		child.once('error', reject);
		child.once('close', (status) => resolve(status ?? 1));
	});
}

main().then(
	(status) => {
		process.exitCode = status;
	},
	(error) => {
		console.error(error.message);
		process.exitCode = 1;
	}
);
