const assert = require('node:assert');
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const script = path.join(__dirname, '..', 'scripts', 'worktree-setup.sh');

// Runs nk-worktree-setup in a checkout holding `lockfile`, with npm and pnpm
// replaced by stubs that log their arguments, and returns the logged calls.
function setup(t, lockfile) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-worktree-'));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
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
