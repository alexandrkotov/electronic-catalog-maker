#!/usr/bin/env bash
# Assembles the published site (landing page + editor + viewer + composers + demo
# catalogs) into ./site, ready to be served by any static host.
#
# This is the single source of truth for "how the site is put together" —
# used by GitHub Actions (.github/workflows/ci.yml, deploy-pages job) and
# by RECOVERY.md's disaster-recovery instructions (a Cloudflare Pages
# build command pointed at a mirror of this repo, if github.com itself is
# ever unavailable). Keeping this in one script means both paths build
# the exact same site instead of two copies of the same steps drifting
# apart.
#
# Assumes `pnpm install` has already run. Usage: bash scripts/build-site.sh

set -euo pipefail
cd "$(dirname "$0")/.."

pnpm --filter @ecm/editor build
pnpm --filter @ecm/viewer build
pnpm --filter @ecm/composer build
pnpm --filter @ecm/map-composer build

rm -rf site
mkdir -p site
cp landing/index.html site/index.html
cp landing/schools.html site/schools.html
cp landing/privacy.html site/privacy.html
# Tapalog Garage: its page (en, ru/, es/), pictures and privacy policy; the Microsoft Store
# listing links here.
cp -r landing/garage site/garage
cp landing/toolset.svg site/toolset.svg
cp landing/catalog-types.svg site/catalog-types.svg
# Translated copies of the landing/schools pages (generated and committed — see site-src/README.md).
for lang in ru uk de; do
  mkdir -p "site/$lang"
  cp "landing/$lang/index.html" "site/$lang/index.html"
  cp "landing/$lang/schools.html" "site/$lang/schools.html"
  cp "landing/$lang/toolset.svg" "site/$lang/toolset.svg"
  cp "landing/$lang/catalog-types.svg" "site/$lang/catalog-types.svg"
done
cp landing/CNAME site/CNAME
cp landing/sitemap.xml site/sitemap.xml
cp landing/robots.txt site/robots.txt
cp landing/favicon-16.png site/favicon-16.png
cp landing/favicon-32.png site/favicon-32.png
cp landing/icon-192.png site/icon-192.png
cp landing/og-default.png site/og-default.png
cp landing/og-schools.png site/og-schools.png
cp landing/webmcp-demo.mp4 site/webmcp-demo.mp4
cp landing/webmcp-demo-poster.jpg site/webmcp-demo-poster.jpg
cp -r packages/editor/dist site/editor
cp -r packages/viewer/dist site/viewer
cp -r packages/composer/dist site/composer
cp -r packages/map-composer/dist site/map-composer
cp -r demo site/demo

echo "Site assembled in ./site"
