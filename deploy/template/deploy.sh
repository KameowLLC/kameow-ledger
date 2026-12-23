#!/usr/bin/env bash
# Deploys the version of kameow-ledger that app/ is at, with the settings in wrangler.jsonc:
#
#   ./deploy.sh staging
#   ./deploy.sh production    # what main has on GitHub; asks first
#
# It also stores the API keys it finds in .secrets.staging or .secrets.production (see secrets.example).
set -euo pipefail
cd "$(dirname "$0")"
git submodule --quiet update --init app
exec node app/deploy/deploy.mjs "$@"
