/**
 * Webpack minimizer for the plugins: the options of `@wordpress/scripts`, with
 * SWC in place of Terser.
 */

const TerserPlugin = require('terser-webpack-plugin');

/**
 * Builds the `optimization.minimizer` list of a webpack config.
 *
 * @param {Object}         options                   Options.
 * @param {boolean}        [options.extractComments] Move license comments into
 *                                                   a `.LICENSE.txt` file. They
 *                                                   are dropped by default.
 * @param {Function}       [options.transform]       Changes a minified script.
 *                                                   Gets the code and whether it
 *                                                   is an ES module, and returns
 *                                                   the new code. Skipped for a
 *                                                   script with a source map,
 *                                                   which it would shift.
 * @return {Array} The minimizers.
 */
function createMinimizer({ extractComments = false, transform } = {}) {
	return [
		new TerserPlugin({
			minify: transform
				? async (input, sourceMap, options, extract) => {
						const result = await TerserPlugin.swcMinify(
							input,
							sourceMap,
							options,
							extract
						);

						return result.code && !sourceMap
							? {
									...result,
									code: transform(
										result.code,
										Boolean(options.module)
									),
								}
							: result;
					}
				: TerserPlugin.swcMinify,
			// SWC runs in threads of its own.
			parallel: false,
			terserOptions: {
				// Keeps SWC from adding syntax that Babel compiled away. The
				// default follows the browserslist and turns `catch (e) {}`
				// into `catch {}`.
				ecma: 5,
				compress: { passes: 2 },
				// WordPress.org finds translatable strings by these names, and
				// the notes to translators beside them.
				format: { comments: { regex: '[Tt]ranslators:' } },
				mangle: { reserved: ['__', '_n', '_nx', '_x'] },
			},
			extractComments,
		}),
	];
}

module.exports = { createMinimizer };
