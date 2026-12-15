#!/usr/bin/env bash
# Abre Trisk Launcher con la distribución local de pruebas (para el acceso directo del menú).
cd "$(dirname "$(readlink -f "$0")")/.." || exit 1
[ -f dev/repo/distribution.json ] || node dev/build-distro.mjs
exec node dev/local.mjs
