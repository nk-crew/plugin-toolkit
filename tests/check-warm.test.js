const assert = require('node:assert');
const path = require('node:path');
const test = require('node:test');

const { warmSite } = require(
	path.join(__dirname, '..', 'scripts', 'check-warm.js')
);

// A stock single-site config, the only layout warm reuse accepts.
const input = {
	core: 'WordPress/WordPress#6.9',
	lifecycleScripts: { afterStart: 'nk-activate-plugins' },
	mappings: {},
	config: {},
};

// A key means the site is reused; without one every check starts WordPress again.
test('warm sites are reused on the wp-env releases whose layout is known', async () => {
	for (const version of ['12.2.0', '12.3.0', '12.4.0', '12.4.1']) {
		const site = await warmSite(__dirname, input, version, {});
		assert.ok(site.key, `wp-env ${version} is not reused`);
	}
	for (const version of ['12.1.0', '12.5.0', '13.0.0']) {
		const site = await warmSite(__dirname, input, version, {});
		assert.equal(site.key, undefined, `wp-env ${version} is reused`);
	}
});
