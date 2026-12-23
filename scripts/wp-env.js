#!/usr/bin/env node

/**
 * Thin `wp-env` wrapper that pins the ports for the current checkout.
 *
 * Isolated checks already know which Compose project owns the CLI.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const { findProjectRoot, getPorts } = require('./env-ports.js');

let args = process.argv.slice(2);
let bin = 'wp-env';
const config = process.env.NK_CHECK_WP_CONFIG;
const root = process.env.NK_CHECK_ROOT;
let cwd = process.cwd();

if (config) {
	const project = fs.realpathSync(findProjectRoot());
	if (
		!fs.existsSync(config) ||
		(project !== root &&
			fs.realpathSync(cwd) !== process.env.NK_CHECK_WORKDIR)
	) {
		console.error('The isolated site is unavailable from this checkout.');
		process.exit(1);
	}
	if (args.length === 1 && args[0] === 'start') {
		process.exit(0);
	}
	if (args[0] !== 'run') {
		console.error('Only wp-env run is supported inside an isolated check.');
		process.exit(1);
	}
	const separator = args.indexOf('--');
	const options = args.slice(1, separator < 0 ? undefined : separator);
	if (options.some((arg) => /^--config(?:=|$)/.test(arg))) {
		console.error(
			'The current check already specifies a wp-env configuration.'
		);
		process.exit(1);
	}
	const container = options.findIndex((arg) =>
		/^(tests-)?(cli|wordpress)$/.test(arg)
	);
	if (container >= 0) {
		args[container + 1] = args[container + 1].replace(/^tests-/, '');
	}
	// wp-env resolves the latest WordPress release online even for a running
	// site. Leave option parsing and interactive commands to wp-env itself.
	if (
		!process.stdin.isTTY &&
		args[1] === 'cli' &&
		(args[2] === 'wp' || args[2] === 'php') &&
		!args.slice(3).some((arg) => arg.startsWith('-') && arg !== '-r')
	) {
		const { siteCommand } = require('./check-site.js');
		const [command, ...prefix] = siteCommand(process.env, bin, 'cli');
		bin = command;
		args = [...prefix, ...args.slice(2)];
	} else {
		args.unshift('--config', config);
	}
	cwd = root;
}

// A plain start is ours; options such as --xdebug need wp-env's own.
if (args.length === 1 && args[0] === 'start') {
	const local = path.join(findProjectRoot(), 'node_modules/@wordpress/env');
	if (fs.existsSync(local)) {
		bin = process.execPath;
		args = [path.join(__dirname, 'start-site.js')];
	}
}

const { port, testsPort } = getPorts({ claim: process.argv[2] === 'start' });

const child = spawn(bin, args, {
	cwd,
	stdio: 'inherit',
	shell: process.platform === 'win32',
	env: {
		...process.env,
		WP_ENV_PORT: String(port),
		WP_ENV_TESTS_PORT: String(testsPort),
	},
});

child.on('error', (error) => {
	console.error(`Failed to run ${bin}: ${error.message}`);
	process.exit(1);
});

child.on('exit', (code, signal) => {
	if (signal) {
		process.kill(process.pid, signal);
		return;
	}

	process.exit(code === null ? 1 : code);
});
