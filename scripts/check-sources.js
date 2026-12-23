const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { requireSuccess } = require('./check-process.js');

const repositories = [
	['WordPress', 'https://github.com/WordPress/WordPress.git'],
	['WordPress-PHPUnit', 'https://github.com/WordPress/wordpress-develop.git'],
];

/**
 * Writes the files of a cached release tag to a directory, without a request.
 *
 * @param {string} repository The cached Git directory.
 * @param {string} tag        The release tag. Other refs move, so they are
 *                            never taken from a cache.
 * @param {string} target     The directory to create.
 * @param {string} [subpath]  The part of the tree to write, all by default.
 * @return {Promise<boolean>} Whether the cache had the tag.
 */
async function extractRelease(repository, tag, target, subpath = '.') {
	if (!/^\d+\.\d+(\.\d+)?$/.test(tag || '') || !fs.existsSync(repository)) {
		return false;
	}
	fs.mkdirSync(target);
	// Two sites can read one cache, so each checkout has an index of its own.
	const index = `${target}.index`;
	const status = await new Promise((resolve) => {
		const child = spawn(
			'git',
			[
				`--git-dir=${repository}`,
				`--work-tree=${target}`,
				'checkout',
				'--quiet',
				`refs/tags/${tag}`,
				'--',
				subpath,
			],
			{
				cwd: target,
				stdio: 'ignore',
				// A partial clone would fetch what it lacks one file at a time.
				env: {
					...process.env,
					GIT_INDEX_FILE: index,
					GIT_NO_LAZY_FETCH: '1',
				},
			}
		);
		child.once('error', () => resolve(1));
		child.once('close', resolve);
	});
	fs.rmSync(index, { force: true });
	if (status !== 0) {
		fs.rmSync(target, { recursive: true, force: true });
		return false;
	}
	return true;
}

/**
 * Keeps the Git directories a site had to clone for the next site.
 */
async function cacheRepositories(cache, workdir, signal, env) {
	for (const [name, url] of repositories) {
		const target = path.join(cache, name);
		const repository = path.join(workdir, name);
		// A site that took its files from the cache has no Git directory.
		if (!fs.existsSync(path.join(repository, '.git'))) {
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
			temporary = fs.mkdtempSync(path.join(cache, '.incoming-'));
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
			if (fs.existsSync(target)) {
				fs.renameSync(target, path.join(temporary, 'previous'));
			}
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

module.exports = { cacheRepositories, extractRelease };
