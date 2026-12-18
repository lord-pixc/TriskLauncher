#!/usr/bin/env bash
# Publica una versión nueva del launcher:  npm run release -- patch|minor|major|1.2.3
# Sube la versión en package.json, crea el commit y el tag vX.Y.Z y los empuja.
# GitHub Actions compila y publica; los launchers instalados se actualizan solos.
set -euo pipefail
cd "$(dirname "$0")/.."
bump="${1:-patch}"

if [ -n "$(git status --porcelain --untracked-files=no)" ]; then
    echo "Hay cambios sin commitear; commiteá o descartalos antes de publicar." >&2
    exit 1
fi
if [ "$(git rev-parse --abbrev-ref HEAD)" != "master" ]; then
    echo "Publicá desde master." >&2
    exit 1
fi
git pull --ff-only -q origin master

npm version "$bump" --message "Versión %s"
git push origin master --follow-tags
version="v$(node -p "require('./package.json').version")"
echo "Publicando $version: https://github.com/lord-pixc/TriskLauncher/actions"
