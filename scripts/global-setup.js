/**
 * Runs a plugin's global setup once for the site of every Playwright worker.
 */
module.exports = async (config) => {
	const file = process.env.NK_CHECK_GLOBAL_SETUP;
	const teardowns = [];
	const loaded = new Set(Object.keys(require.cache));
	for (const site of JSON.parse(process.env.NK_CHECK_SITES)) {
		Object.assign(process.env, site);
		// `@wordpress/e2e-test-utils-playwright` reads the site address once,
		// when it loads.
		for (const name of Object.keys(require.cache)) {
			if (!loaded.has(name)) {
				delete require.cache[name];
			}
		}
		const setup = require(file);
		const teardown = await (setup.default || setup)({
			...config,
			projects: config.projects.map((project) => ({
				...project,
				use: {
					...project.use,
					baseURL: site.WP_BASE_URL,
					storageState: site.STORAGE_STATE_PATH,
				},
			})),
		});
		if (typeof teardown === 'function') {
			teardowns.push([site, teardown]);
		}
	}
	return async () => {
		for (const [site, teardown] of teardowns) {
			Object.assign(process.env, site);
			await teardown();
		}
	};
};
