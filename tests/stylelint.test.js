const assert = require('node:assert');
const path = require('node:path');
const test = require('node:test');

// Stylelint fails every file on a rule its plugins no longer define, even one
// set to null, so a rule removed upstream breaks each plugin's lint at once.
test('the shared stylelint config loads with current stylelint', async () => {
	const stylelint = require('stylelint');
	const { results } = await stylelint.lint({
		code: '.a {\n\tcolor: #f00;\n}\n',
		codeFilename: 'a.scss',
		config: require(path.join(__dirname, '..', 'stylelint.js')),
		customSyntax: 'postcss-scss',
	});
	assert.deepEqual(
		results[0].warnings.map((warning) => warning.text),
		[]
	);
});
