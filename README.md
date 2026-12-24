# @nk-crew/plugin-toolkit

Shared development tooling for the nk-crew WordPress plugins. One place for the
configuration and scripts that were previously copied into every repository.

## Install

```bash
npm install --save-dev @nk-crew/plugin-toolkit
```

## Biome

```json
{
	"extends": ["@nk-crew/plugin-toolkit/biome"]
}
```

The base config sets the formatting style, enables the recommended rules, and
turns off two of them for every plugin:

- `complexity/useOptionalChain` — its fix is not behaviour preserving. It
  rewrites `x && x.f()` into `x?.f()`, but `&&` short-circuits on any falsy
  value while `?.` short-circuits only on `null` and `undefined`.
- `correctness/noUnusedFunctionParameters` — WordPress hook callbacks routinely
  ignore trailing parameters.

Add anything repository-specific in the extending file; rules and excludes are
merged, not replaced.

Note that `.claude` is excluded. A `git worktree` created under
`.claude/worktrees/` carries its own `biome.json`, and Biome refuses to run when
it finds a nested root configuration.

## Stylelint

```js
module.exports = require('@nk-crew/plugin-toolkit/stylelint');
```

Provide `stylelint` and `@wordpress/stylelint-config` yourself — stylelint
resolves the `extends` target from your project, so this package deliberately
does not pin either of them. The rules assume stylelint 16.

Stylelint still owns SCSS because Biome does not parse it yet. Both this file
and stylelint itself can go once that lands.

## lint-staged

```js
const { createLintStagedConfig } = require('@nk-crew/plugin-toolkit/lint-staged');

module.exports = createLintStagedConfig();
```

## Webpack minimizer

```js
const { createMinimizer } = require('@nk-crew/plugin-toolkit/minimizer');

module.exports = {
	...defaultConfig,
	optimization: { ...defaultConfig.optimization, minimizer: createMinimizer() },
};
```

It minifies scripts with SWC under the options of `@wordpress/scripts`, which
keep the names of the translation functions and the notes to translators.
`terser-webpack-plugin` and `@swc/core` come with the toolkit. Add
`"@swc/core": false` to `allowBuilds` in `pnpm-workspace.yaml`, because pnpm
stops on a package with an install script that it was not told about.

- `extractComments: true` moves license comments into a `.LICENSE.txt` file.
  They are dropped by default.
- `transform: (code, isModule) => code` changes each minified script, except
  one with a source map, which the change would shift.

## Playwright

```js
const { createPlaywrightConfig } = require('@nk-crew/plugin-toolkit/playwright');

module.exports = createPlaywrightConfig({
	testDir: …,
	globalSetup: …,
});
```

The web server is configured with `port`, never `url`. Playwright only exports
`PLAYWRIGHT_TEST_BASE_URL` for the `port` form, and specs build their expected
URLs from it.

### Reporters

The default is `github` under CI and `list` everywhere else. `reporters` appends
to that default, so a plugin can add its own without restating the split:

```js
module.exports = createPlaywrightConfig({
	testDir: …,
	globalSetup: …,
	reporters: ['./config/flaky-tests-reporter.js'],
});
```

Entries are either a name or a `[name, options]` pair, and they apply to both
branches — appended reporters run locally as well as under CI.

`overrides.reporter` replaces the defaults outright and still takes precedence
over `reporters`. Reach for it only when a plugin genuinely wants full control;
otherwise the CI/local split ends up duplicated in every repository.

## Environment scripts

```json
{
	"scripts": {
		"wp-env": "nk-wp-env",
		"env:start": "nk-wp-env start",
		"env:stop": "nk-wp-env stop",
		"env:destroy": "nk-wp-env destroy",
		"env:ports": "nk-env-ports"
	},
	"nkPluginToolkit": {
		"plugins": ["my-plugin", "my-test-helper"]
	}
}
```

`nk-wp-env` wraps `wp-env` and pins the ports for the current checkout: the main
checkout keeps 8888/8889, linked worktrees get their own pair from 8900–8979,
and explicit `WP_ENV_PORT` / `WP_ENV_TESTS_PORT` always win. Several branches
can run their own WordPress at the same time.

With `@wordpress/env` 12.4 on macOS or Linux, a plain `nk-wp-env start` runs
wp-env's own steps side by side instead of one after another. The result is a
normal wp-env environment, so every other `wp-env` command works on it. A start
with options, another wp-env version or a failed step goes to `wp-env start`.
Under `CI`, and for the sites of `nk-check`, the containers also leave out the
compiler, Git, sudo and global PHPUnit that wp-env installs, Apache does not
compress responses, and the database does not wait for the disk.

Unpacking the images is most of a first start on a hosted GitHub runner. A step
before it can keep Docker's storage in memory, which saves about ten seconds:

```bash
sudo systemctl stop docker.socket docker containerd
sudo mount -t tmpfs tmpfs /var/lib/containerd
sudo mount -t tmpfs tmpfs /var/lib/docker
sudo systemctl start containerd docker
```

A worktree's first `nk-wp-env start`, or Playwright run, which starts it,
picks the pair derived from its path, or
the next one when another worktree holds it or something already listens on
it. The pick is recorded in `~/.nk-plugin-toolkit/env-ports/`, shared by every
plugin, and the worktree keeps it on later runs. A pair is released once its
worktree is removed with `git worktree remove`. When every pair is held, a
start takes over the pair of a stopped worktree, the one started longest ago,
and that worktree picks a new pair on its next start. Before the first start,
`nk-env-ports` shows the pair a start would pick right now.

A worktree whose environment is already running on its old pair moves to a
new pair on its first start after upgrading to 0.6.1, because its own
containers hold the old one. A site that moves keeps the old port in absolute
URLs stored in its content, such as image blocks.

`nk-activate-plugins` runs `wp core update-db`, then activates the list in
`nkPluginToolkit.plugins`, in order, in both environments, or in the only one
when `.wp-env.json` sets `"testsEnvironment": false`. It retries while the site
is still coming up. The database upgrade matters after a switch of the
WordPress core version, when wp-admin redirects to `upgrade.php`. Wire it into
`.wp-env.json`:

```json
{
	"mappings": { "wp-content/plugins/my-plugin": "." },
	"lifecycleScripts": { "afterStart": "nk-activate-plugins" }
}
```

Mount plugins through `mappings` rather than `plugins` so the directory inside
WordPress keeps a fixed name regardless of what the checkout is called. Order in
`nkPluginToolkit.plugins` matters — the plugin itself first, then any test
helper that inspects it.

`nk-worktree-setup` prepares a fresh checkout: submodules, copied from the main
checkout when it has them, dependencies with
pnpm or npm (whichever lockfile the plugin has), composer, and a running
environment.

## Local checks

Use Node 22 on macOS or Linux. The checks that start WordPress use the
consumer's `@wordpress/env` 12.2 or later with Docker and MariaDB.

```bash
npx nk-check phpunit -- --filter Test_Example
npx nk-check playwright -- --project chromium gallery.spec.js
npx nk-check playwright --workers=3
npx nk-check playwright --shards=2
npx nk-check phpcs --host
npx nk-check run -- npm run lint:js
```

Add the commands you use to the plugin's npm scripts. PHPUnit runs the
configured main plugin's `vendor/bin/phpunit -c phpunit.xml.dist`. Playwright
uses `tests/e2e/playwright.config.js` by default. Give `--config <file>` before
the separator to select another config. Put test paths and runner options
after `--`. `--list` collects tests without starting WordPress. With two shards, each
list has its own report directory. Playwright uses one worker per site, with
one site by default. `--shards=2` assigns tests
using Playwright's own sharding and starts a different site for each shard.
Keep the existing full CI and release commands.

`--workers=<2-8>` starts that many sites and hands spec files to one worker per
site in a single Playwright run, with one report. The global setup runs once
for each site. The config must come from `createPlaywrightConfig`, which picks
the site of each worker, and the specs must take its address from `baseURL` or
`WP_BASE_URL`, not from a fixed port. A machine with four cores is busy with two or three workers.

For local CI that already runs `check:phpcs` and `check:phpunit`, add `--php` to
`--workers` or `--shards=2`, such as `nk-check playwright --shards=2 --php --`,
after build and lint. All sites start normally. The first saves its MariaDB database after `afterStart`, runs
the two npm scripts in order, then replaces the entire database with that
snapshot before any browser starts. PHP failures stop the whole run. The
snapshot covers the database only: PHP tests must clean up files they write.
This mode requires the standard wp-env 12 Compose database on macOS or Linux.
Pass browser options such as `--retries=2` after `--`. For test discovery,
leave out `--php` and use `--list` as usual.

Group sequential commands under `nk-check test` to share startup and the
test database within that invocation:

```bash
npx nk-check test -- sh -ec 'nk-check phpunit && nk-check playwright'
```

The check takes the root and `env.tests` settings from `.wp-env.json` and
`.wp-env.override.json`. Core and PHP selections from `WP_ENV_CORE` and
`WP_ENV_PHP_VERSION` still apply. The test site starts on an allocated port
with its own database, uploads and WordPress state. Lifecycle scripts run
from the checkout. Use `nk-wp-env run … tests-cli -- wp …` in helpers that
need the active site's container. Direct Docker lookups of a service named
`tests-cli` are specific to the two-site manual environment.

Local checks in a regular Git clone keep WordPress and PHPUnit Git metadata
in `.git/nk-plugin-toolkit/` by wp-env version. A clean install leaves it in place.
Linked worktrees, non-Git copies and older releases use
`node_modules/.cache/nk-plugin-toolkit/`. A site takes a WordPress release it
finds there without a request, and downloads any other revision. Each site gets
fresh files and a new database. Its Docker images are shared by all checks on
the machine and rebuilt after a week.

In a Linux Amp orb, standalone `nk-check phpunit` and `nk-check playwright`
keep one site running per checkout between calls, even after a failed test.
Before the next run the toolkit checks the installed files, clears uploads
and caches, restores the database from before plugin activation, then
activates the current checkout again. Changes to WordPress, PHP, mappings,
site settings or installed files trigger a rebuild. Checkout files remain
live mounts: tests must undo any writes to the repository itself.

Use `NK_CHECK_FRESH=1 npm run check:phpunit` to discard the saved site and
run once on a new site that gets removed afterwards. Reuse requires wp-env
12.2 to 12.4, a standard single site and `nk-activate-plugins` as the start
hook. CI, `nk-check test`, runs with several sites and custom setups still create
disposable sites.

In a test command group, `nk-wp-env start` reuses the already started site.
Nested PHPUnit, Playwright and Docker PHPCS commands take turns on the
shared database. Separate groups use separate sites. Playwright puts
results and reports under `artifacts/toolkit-*`. It runs from a private
working directory with links to checkout files, so relative fixture reads
still work and reporters with relative paths can write independently.
The temporary auth state and site are removed when the group ends, including
on failure and interruption. Manual `env:start` and its data belong to
their own environment.

Local commands wait for one of two machine-wide slots. A run with several
sites waits for both slots together and starts the browsers after all sites are
ready, so the first browser cannot block Docker from starting another site.
The slots listen on
loopback ports 46170 and 46171 for the lifetime of the check. Nested commands
share the parent's slot. CI jobs manage their own capacity. If Oner is
installed at `~/work/oner`, the runner also honors its memory gate. Set
`NK_DEVSERVER_GATE` to the path to `devservers.mjs` for another installation.

Docker network changes can interrupt Chromium requests. Local checks use
loopback ports 46172 and 46173 to keep site startup and teardown out of
the other slot's Playwright run. Two sites can still start together, and
both browsers can run at once. A late start waits for the active browser.

Each checkout runs one check group at a time. A run with several sites
shares that checkout's turn and takes both machine slots. This keeps dependency
installs from racing with another check in the same checkout. Playground
runs independently and binds its browser endpoint to loopback.

Host PHPCS is opt-in. Set `nkPluginToolkit.hostPhp` to the Docker PHP minor
version, for example `"8.3"`, when `.wp-env.json` leaves it implicit. The
host PHP minor and installed Composer packages must match, and Composer must
confirm the lock file and platform requirements. Otherwise the command uses
Docker, using Composer install before lint. The Composer script defaults to
`lint`.
Set `nkPluginToolkit.phpcsScript` if the plugin uses a different script.

## Playground

Install `@wp-playground/cli` as a development dependency, then use
`"play": "nk-check play"` as an npm script. Build the plugin assets and
prepare bundled dependencies before starting it. Playground mounts the
actual checkout and activates the main plugin. When a plugin has a separate
dependency, a nonstandard source directory, or multiple PHP entry points,
give its mount and activation order explicitly in `package.json`:

```json
{
  "nkPluginToolkit": {
    "playgroundPlugins": {
      "my-core/core.php": "./core-plugin",
      "my-plugin/main.php": "./src"
    }
  }
}
```

For Pro plugins that load a bundled core themselves, mount the Pro plugin's
directory containing that core and list just the Pro entry point. Use
`npm run play -- --port 9400 -- --wp 7.0` to choose a port and WordPress
version. Press Ctrl-C to stop the server. Playground uses SQLite for visual
QA. Run MariaDB checks for database behavior and the full test suite.
