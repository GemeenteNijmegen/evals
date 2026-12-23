#!/bin/sh
# Builds the three Lambda packages into dist/aws/ (see docs/deploy-aws.md) and THIRD-PARTY-NOTICES.md. Needs no AWS
# access. `npm pack` and `npm publish` run it first (`prepack`).
#   dist/aws/web/     Web Function: dist/web/index.mjs, web/ (the UI) and examples/content (seed for an empty store)
#   dist/aws/worker/  Event Function, handler index.handler
#   dist/aws/dead-letter/  Event Function, handler index.handler
# The web bundle sits two levels below its package root because the store seeding finds examples/content relative to it.
set -eu
cd "$(dirname "$0")/.."

rm -rf dist/aws dist/meta
npm run build:ui -- --metafile=dist/meta/ui.json
# The banner gives bundled CommonJS dependencies (express, yaml) a `require` inside an ES module.
BANNER='import{createRequire}from"node:module";const require=createRequire(import.meta.url);'
bundle() { npx esbuild "$1" --bundle --platform=node --format=esm --target=node22 --log-level=warning "--banner:js=$BANNER" --metafile="dist/meta/$3.json" --outfile="$2"; }

bundle src/server/web-function.ts dist/aws/web/dist/web/index.mjs web
mkdir -p dist/aws/web/web
cp -R web/index.html web/styles.css web/dist dist/aws/web/web/
cp -R examples dist/aws/web/examples

bundle src/queue/worker.ts dist/aws/worker/index.mjs worker
bundle src/queue/dead-letter.ts dist/aws/dead-letter/index.mjs dead-letter

# Licence notices for the third-party code in the four bundles, shipped in the npm package.
node scripts/third-party-notices.mjs THIRD-PARTY-NOTICES.md dist/meta/*.json

for f in web worker dead-letter; do
  (cd "dist/aws/$f" && rm -f "../$f.zip" && zip -qr "../$f.zip" .)
done
ls -l dist/aws/*.zip
