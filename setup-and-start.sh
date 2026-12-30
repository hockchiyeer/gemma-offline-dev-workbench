#!/bin/sh
# One-click macOS / Linux launcher. Install Ollama first; setup prints the command if it is missing.
set -e
cd "$(dirname "$0")"
[ -d node_modules ] || npm install
npm run setup:models
npm run build
npm start
