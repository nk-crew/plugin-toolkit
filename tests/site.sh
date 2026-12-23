#!/usr/bin/env bash
#
# Starts real sites with the packed toolkit in a small plugin. The fast start
# builds on wp-env's internals, which the stubs in the other tests hide.

set -euo pipefail

toolkit="$(cd "$(dirname "$0")/.." && pwd)"
plugin="$(mktemp -d)/fixture"
mkdir "$plugin"
cd "$plugin"
export CI=1

cat >package.json <<'JSON'
{ "private": true, "nkPluginToolkit": { "plugins": ["fixture"] } }
JSON
cat >.wp-env.json <<'JSON'
{
	"mappings": { "wp-content/plugins/fixture": "." },
	"lifecycleScripts": { "afterStart": "nk-activate-plugins" }
}
JSON
printf '<?php\n// Plugin Name: Fixture\n' >fixture.php
npm install --silent --no-audit --no-fund \
	"$(npm pack --silent --pack-destination "$plugin/.." "$toolkit" | sed "s|^|$plugin/../|")" \
	'@wordpress/env@~12.4.1'
export PATH="$plugin/node_modules/.bin:$PATH"

fast() {
	"$@" 2>&1 | tee start.log
	if grep 'Starting again with wp-env' start.log; then
		exit 1
	fi
}

trap 'nk-wp-env destroy --force' EXIT
fast nk-wp-env start
for container in cli tests-cli; do
	wp-env run "$container" wp plugin is-active fixture
done
curl -fsS -o /dev/null http://localhost:8889/wp-login.php

fast nk-check test -- nk-wp-env run tests-cli wp plugin is-active fixture
if nk-check test -- nk-wp-env run tests-cli wp plugin is-active missing; then
	echo 'A failing command passed.' >&2
	exit 1
fi
