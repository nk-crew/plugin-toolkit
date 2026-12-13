const fs = require('node:fs');
const path = require('node:path');
const { requireSuccess } = require('./check-process.js');

const repositories = [
	['WordPress', 'https://github.com/WordPress/WordPress.git'],
	['WordPress-PHPUnit', 'https://github.com/WordPress/wordpress-develop.git'],
];

async function seedRepositories(cache, workdir, signal, env) {
	for (const [name] of repositories) {
		const reference = path.join(cache, name);
		if (!fs.existsSync(reference)) {
			continue;
		}
		const repository = path.join(workdir, name);
		try {
			fs.cpSync(reference, path.join(repository, '.git'), {
				recursive: true,
				mode: fs.constants.COPYFILE_FICLONE,
			});
			await requireSuccess('git', ['reset', '--hard', 'HEAD'], {
				cwd: repository,
				env,
				signal,
				capture: true,
			});
		} catch (error) {
			fs.rmSync(repository, { recursive: true, force: true });
			signal.throwIfAborted();
			console.error(
				`Could not use cached ${name} source: ${error.message}`
			);
		}
	}
}

async function cacheRepositories(cache, workdir, signal, env) {
	for (const [name, url] of repositories) {
		const target = path.join(cache, name);
		const repository = path.join(workdir, name);
		if (
			fs.existsSync(target) ||
			!fs.existsSync(path.join(repository, '.git'))
		) {
			continue;
		}
		let temporary;
		try {
			const origin = await requireSuccess(
				'git',
				['remote', 'get-url', 'origin'],
				{
					cwd: repository,
					env,
					signal,
					capture: true,
				}
			);
			if (origin !== url) {
				continue;
			}
			fs.mkdirSync(cache, { recursive: true });
			temporary = fs.mkdtempSync(path.join(workdir, '.incoming-'));
			// Cache Git metadata only. wp-env writes DB credentials and site
			// addresses into untracked wp-config.php and wp-tests-config.php.
			fs.cpSync(
				path.join(repository, '.git'),
				path.join(temporary, name),
				{
					recursive: true,
					mode: fs.constants.COPYFILE_FICLONE,
				}
			);
			fs.renameSync(path.join(temporary, name), target);
		} catch (error) {
			signal.throwIfAborted();
			if (!fs.existsSync(target)) {
				console.error(
					`Could not cache ${name} source: ${error.message}`
				);
			}
		} finally {
			if (temporary) {
				fs.rmSync(temporary, { recursive: true, force: true });
			}
		}
	}
}

module.exports = { cacheRepositories, seedRepositories };
