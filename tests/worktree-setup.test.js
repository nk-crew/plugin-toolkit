const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const script = path.join(__dirname, '..', 'scripts', 'worktree-setup.sh');

function temporary(t) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-worktree-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

// Runs nk-worktree-setup in a checkout holding `lockfile`, with npm and pnpm
// replaced by stubs that log their arguments, and returns the logged calls.
function setup(t, lockfile) {
	const dir = temporary(t);
	const checkout = path.join(dir, 'checkout');
	const bin = path.join(dir, 'bin');
	const log = path.join(dir, 'calls.log');
	fs.mkdirSync(checkout);
	fs.mkdirSync(bin);
	spawnSync('git', ['init', '-q'], { cwd: checkout });
	fs.writeFileSync(path.join(checkout, lockfile), '');
	for (const name of ['npm', 'pnpm']) {
		const stub = path.join(bin, name);
		fs.writeFileSync(stub, `#!/bin/sh\necho "${name} $*" >> "${log}"\n`);
		fs.chmodSync(stub, 0o755);
	}
	const result = spawnSync('bash', [script, '--no-env'], {
		cwd: checkout,
		env: { ...process.env, PATH: `${bin}:${process.env.PATH}` },
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
	return {
		calls: fs.readFileSync(log, 'utf8').trim().split('\n'),
		output: result.stdout,
	};
}

test('a pnpm checkout installs with pnpm from its lockfile', (t) => {
	const { calls, output } = setup(t, 'pnpm-lock.yaml');
	assert.deepEqual(calls, ['pnpm install --frozen-lockfile']);
	assert.match(output, /Run "pnpm run env:start"/);
});

test('an npm checkout still installs with npm ci', (t) => {
	const { calls, output } = setup(t, 'package-lock.json');
	assert.deepEqual(calls, ['npm ci']);
	assert.match(output, /Run "npm run env:start"/);
});

test('a worktree takes submodules from the main checkout, not the network', (t) => {
	const dir = temporary(t);
	const git = (cwd, ...args) => {
		const result = spawnSync(
			'git',
			[
				'-c',
				'user.email=test@example.org',
				'-c',
				'user.name=Test',
				'-c',
				'protocol.file.allow=always',
				...args,
			],
			{ cwd, encoding: 'utf8' }
		);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	const core = path.join(dir, 'core');
	const main = path.join(dir, 'main');
	const worktree = path.join(dir, 'worktree');
	for (const [folder, file] of [
		[core, 'core.php'],
		[main, 'package-lock.json'],
	]) {
		git(dir, 'init', '-q', folder);
		fs.writeFileSync(path.join(folder, file), '');
		git(folder, 'add', '.');
		git(folder, 'commit', '-qm', file);
	}
	git(main, 'submodule', '--quiet', 'add', '--name', 'my core', core, 'core');
	git(main, 'commit', '-qm', 'submodule');
	git(main, 'worktree', 'add', '-q', '--detach', worktree);

	const bin = path.join(dir, 'bin');
	fs.mkdirSync(bin);
	fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\n', { mode: 0o755 });
	const trace = path.join(dir, 'trace');
	const result = spawnSync('bash', [script, '--no-env'], {
		cwd: worktree,
		env: {
			...process.env,
			PATH: `${bin}:${process.env.PATH}`,
			GIT_CONFIG_COUNT: '1',
			GIT_CONFIG_KEY_0: 'protocol.file.allow',
			GIT_CONFIG_VALUE_0: 'always',
			GIT_TRACE: trace,
		},
		encoding: 'utf8',
	});
	assert.equal(result.status, 0, result.stderr);
	assert.ok(fs.existsSync(path.join(worktree, 'core/core.php')));
	assert.match(
		fs.readFileSync(trace, 'utf8'),
		/clone .*--reference '?\S*modules\/my core/
	);
	// The copy must survive the main checkout.
	fs.rmSync(path.join(main, '.git/modules'), { recursive: true });
	git(path.join(worktree, 'core'), 'fsck', '--connectivity-only');
});
