const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { test } = require('node:test');
const { promisify } = require('node:util');
const webpack = require('webpack');
const { createMinimizer } = require('../minimizer.js');

const SOURCE = `/*! Some License */
import { __, _n, _nx, _x } from '@wordpress/i18n';

export function describe( total ) {
	let label = _x( 'Images', 'noun' );
	try {
		label = JSON.parse( total );
	} catch ( error ) {}
	return [
		label,
		__( 'Gallery' ),
		/* translators: %d: number of images. */
		_n( '%d image', '%d images', total ),
		_nx( '%d photo', '%d photos', total, 'noun' ),
	];
}
window.describe = describe;
`;

async function build(t, minimizer, { isModule = false, ...options } = {}) {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nk-minimizer-'));
	t.after(() => fs.rmSync(dir, { recursive: true }));
	fs.writeFileSync(path.join(dir, 'entry.js'), SOURCE);
	fs.writeFileSync(
		path.join(dir, 'i18n.js'),
		'export const { __, _n, _nx, _x } = window.wp.i18n;'
	);

	const stats = await promisify(webpack)({
		mode: 'production',
		context: dir,
		entry: './entry.js',
		output: {
			path: path.join(dir, 'build'),
			filename: 'main.js',
			module: isModule,
		},
		experiments: { outputModule: isModule },
		resolve: { alias: { '@wordpress/i18n': path.join(dir, 'i18n.js') } },
		optimization: { minimizer },
		...options,
	});
	assert.deepEqual(stats.toJson({ all: false, errors: true }).errors, []);

	return {
		code: fs.readFileSync(path.join(dir, 'build/main.js'), 'utf8'),
		files: fs.readdirSync(path.join(dir, 'build')),
	};
}

test('a minified script keeps what WordPress.org needs to translate it', async (t) => {
	const { code, files } = await build(t, createMinimizer());

	for (const call of [
		/\b__\("Gallery"\)/,
		/\b_x\("Images","noun"\)/,
		/\/\* translators: %d: number of images\. \*\/\s*_n\("%d image"/,
		/\b_nx\("%d photo"/,
	]) {
		assert.match(code, call);
	}
	assert.doesNotMatch(code, /Some License/);
	assert.deepEqual(files, ['main.js']);
});

test('a minified script gets no syntax newer than its source', async (t) => {
	const { code } = await build(t, createMinimizer());

	assert.match(code, /catch\(\w+\)\{\}/);
});

test('extractComments moves licenses into a file', async (t) => {
	const { files } = await build(
		t,
		createMinimizer({ extractComments: true })
	);

	assert.deepEqual(files.sort(), ['main.js', 'main.js.LICENSE.txt']);
});

test('transform changes a script, but not one with a source map', async (t) => {
	const minimizer = createMinimizer({
		transform: (code, isModule) => `/* ${isModule} */${code}`,
	});

	const script = await build(t, minimizer);
	const module = await build(t, minimizer, { isModule: true });
	const mapped = await build(t, minimizer, { devtool: 'source-map' });

	assert.match(script.code, /^\/\* false \*\//);
	assert.match(module.code, /^\/\* true \*\//);
	assert.doesNotMatch(mapped.code, /^\/\*/);
});
