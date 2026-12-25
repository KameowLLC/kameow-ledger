# The two commands CI runs (.github/workflows/ci.yml). Green here means green there.

.PHONY: check e2e hooks

# Installs dependencies when package-lock.json is newer than the last install.
node_modules: package-lock.json
	npm ci
	@touch node_modules

# Lint (mistakes only, not style), types, the unit tests (inside the Workers runtime, on a database built from migrations/;
# those of deploy/, the texts and the translations on plain Node) and the dependency audit. The audit knows htmx only as an
# npm package, so the copy in public/ must be that version.
check: node_modules
	npm run lint
	npm run typecheck
	npm test
	cmp node_modules/htmx.org/dist/htmx.min.js public/htmx.min.js
	npm audit --omit=dev --audit-level=high

# Playwright starts `npm run e2e:serve` itself (the real Worker under wrangler dev, on an
# empty local database) and stops it when the tests end.
e2e: node_modules
	npx playwright test

# Once per clone: makes git run .githooks/ (the gitleaks pre-commit scan).
hooks:
	git config core.hooksPath .githooks
