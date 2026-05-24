#!/usr/bin/env bash
set -o errexit

npm install

# Diretório de cache do Puppeteer (Render)
PUPPETEER_CACHE_DIR=/opt/render/.cache/puppeteer
mkdir -p $PUPPETEER_CACHE_DIR
export PUPPETEER_CACHE_DIR

# Instala o Chrome via Puppeteer
npx puppeteer browsers install chrome