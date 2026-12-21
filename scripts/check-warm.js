const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { requireSuccess } = require('./check-process.js');

// Only reuse the stock single-site layout. Moving branches, custom install
// scripts and arbitrary local core trees need a full wp-env start.
async function warmSite(root, input, version, env, signal) {
	const id = crypto
		.createHash('sha256')
		.update(root)
		.digest('hex')
		.slice(0, 24);
	const folder = path.join(
		fs.realpathSync(os.tmpdir()),
		`nk-warm-${process.getuid()}-${id}`
	);
	const stat = fs.lstatSync(folder, { throwIfNoEntry: false });
	if (
		stat &&
		(!stat.isDirectory() ||
			stat.uid !== process.getuid() ||
			stat.mode & 0o077)
	) {
		throw new Error(`Unsafe check site directory: ${folder}`);
	}
	const core = env.WP_ENV_CORE || input.core;
	if (
		env.NK_CHECK_FRESH === '1' ||
		!/^12\.[2-4]\./.test(version) ||
		(core && !/^WordPress\/WordPress#\d+\.\d+(?:\.\d+)?$/.test(core)) ||
		input.lifecycleScripts.afterStart !== 'nk-activate-plugins' ||
		env.WP_ENV_LIFECYCLE_SCRIPT_AFTER_START !== undefined ||
		input.multisite ||
		input.plugins?.length ||
		Object.keys(input.mappings).some(
			(name) =>
				!/^wp-content\/(?:plugins\/|themes\/|[\w-]+-repository$)/.test(
					name
				) || name.includes('..')
		) ||
		Object.keys(input.config).some((key) => key.startsWith('DB_'))
	) {
		return { folder };
	}
	const mounts = [];
	for (const source of [
		...Object.values(input.mappings),
		...(input.themes || []),
	]) {
		if (
			/^https:\/\/downloads\.wordpress\.org\/(plugin|theme)\/[\w-]+(?:\.\d+)+\.zip$/.test(
				source
			)
		)
			continue;
		if (!source.startsWith('.') && !path.isAbsolute(source))
			return { folder };
		const target = fs.realpathSync(path.resolve(root, source));
		const { dev, ino } = fs.statSync(target);
		mounts.push([target, dev, ino]);
	}
	let selected = core;
	if (!selected) {
		const response = await fetch(
			'https://api.wordpress.org/core/stable-check/1.0/',
			{ signal }
		);
		const versions = await response.json();
		const latest = Object.keys(versions).find(
			(key) => versions[key] === 'latest'
		);
		if (!response.ok || !latest)
			throw new Error(
				'Could not determine the latest WordPress version.'
			);
		selected = `WordPress/WordPress#${latest}`;
	}
	const settings = Object.entries(env)
		.filter(
			([key]) => key.startsWith('WP_ENV_') || key.startsWith('DOCKER_')
		)
		.sort();
	const key = crypto
		.createHash('sha256')
		.update(
			JSON.stringify([
				require('../package.json').version,
				version,
				input,
				mounts,
				settings,
				selected,
			])
		)
		.digest('hex');
	return { folder, key, selected };
}

async function prepareSite(env, root, signal, restore) {
	// Inspect the host tree, where checkout mounts are empty placeholders.
	// Rebuild if tests changed core, drop-ins, themes or extracted plugins.
	const files = await requireSuccess(
		'bash',
		[
			'-o',
			'pipefail',
			'-c',
			`tar --sort=name --mtime=@0 --exclude=.git \
		--exclude=./WordPress/wp-content/uploads \
		--exclude=./WordPress/wp-content/test-suite-uploads \
		--exclude=./WordPress/wp-content/cache -cf - . | sha256sum`,
		],
		{ cwd: path.dirname(env.NK_CHECK_COMPOSE), env, signal, capture: true }
	);
	const baseline = path.join(env.WP_ENV_HOME, 'install.sha256');
	if (restore && fs.readFileSync(baseline, 'utf8') !== files) {
		throw new Error('WordPress files changed.');
	}
	if (!restore) fs.writeFileSync(baseline, files);
	if (restore) {
		await exec(env, root, signal, 'cli', 'true');
		// Flush Apache workers and their PHP caches before replacing site data.
		await exec(
			env,
			root,
			signal,
			'wordpress',
			`test "$(cat /proc/1/comm)" = apache2
			trap '' HUP
			kill -HUP 1
			cd /var/www/html/wp-content
			rm -rf uploads test-suite-uploads cache`
		);
	}
	await prepareDatabase(env, root, signal, restore);
}

function exec(env, root, signal, service, script) {
	return requireSuccess(
		'docker',
		[
			'compose',
			'-f',
			env.NK_CHECK_COMPOSE,
			'exec',
			'-T',
			service,
			'sh',
			'-ec',
			script,
		],
		{ cwd: root, env, signal }
	);
}

function prepareDatabase(env, root, signal, restore) {
	// Keep the snapshot inside the disposable database container, outside the
	// WordPress mounts. DROP DATABASE also removes tables created by tests.
	return exec(
		env,
		root,
		signal,
		'mysql',
		`export MYSQL_PWD="$MYSQL_ROOT_PASSWORD"
		test "$MYSQL_DATABASE" = wordpress
		${restore ? 'test -s /tmp/nk-install.sql; mariadb -uroot < /tmp/nk-install.sql' : 'mariadb-dump -uroot --add-drop-database --databases wordpress > /tmp/nk-install.sql'}`
	);
}

module.exports = { warmSite, prepareSite, prepareDatabase };
