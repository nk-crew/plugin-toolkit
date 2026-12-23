#!/usr/bin/env bash
#
# Prepares a fresh checkout — normally a `git worktree` — for development.
#
# A linked worktree starts with no node_modules, no composer vendor directory
# and, in repositories that have them, no submodule contents. This installs all
# of it and brings up an isolated WordPress environment on ports that do not
# clash with any other checkout.
#
# Run it from the checkout you want to prepare:
#
#     npx nk-worktree-setup [--no-env]

set -euo pipefail

# Unlike a repo-local script, this one ships in a package, so the checkout is
# wherever it was invoked from — not where the file lives.
if ! git rev-parse --show-toplevel >/dev/null 2>&1; then
	echo "Not inside a git checkout." >&2
	exit 1
fi

cd "$(git rev-parse --show-toplevel)"

START_ENV=1
for arg in "$@"; do
	case "$arg" in
		--no-env) START_ENV=0 ;;
		*)
			echo "Unknown option: $arg" >&2
			echo "Usage: nk-worktree-setup [--no-env]" >&2
			exit 1
			;;
	esac
done

step() {
	printf '\n\033[1m==> %s\033[0m\n' "$1"
}

if [ -f .gitmodules ]; then
	step 'Initialising submodules'
	# The main checkout already has the objects. Copy them, and leave whatever
	# it cannot provide to the update below.
	modules="$(cd "$(git rev-parse --git-common-dir)" && pwd)/modules"
	{ git config -f .gitmodules --name-only --get-regexp '^submodule\..*\.path$' || true; } |
		while read -r key; do
			name="${key#submodule.}"
			name="${name%.path}"
			if [ -d "$modules/$name" ]; then
				path="$(git config -f .gitmodules "$key")"
				git submodule --quiet update --init --dissociate \
					--reference "$modules/$name" -- "$path" </dev/null 2>/dev/null || true
			fi
		done
	git submodule update --init --recursive
fi

# The checkout's lockfile names its package manager.
if [ -f pnpm-lock.yaml ]; then
	pm=pnpm
	install=(pnpm install --frozen-lockfile)
elif [ -f package-lock.json ]; then
	pm=npm
	install=(npm ci)
else
	pm=npm
	install=(npm install)
fi

step "Installing $pm dependencies"
"${install[@]}"

# `postinstall` already runs composer in most of the repos, but not every
# checkout gets there cleanly.
if [ ! -d vendor ] && [ -f composer.json ]; then
	step 'Installing composer dependencies'
	composer install --no-interaction
fi

if [ "$START_ENV" -eq 1 ]; then
	step 'Starting WordPress'
	"$pm" run env:start

	step 'Ready'
	"$pm" run env:ports
else
	step 'Ready (environment not started)'
	echo "Run \"$pm run env:start\" when you need WordPress."
fi
