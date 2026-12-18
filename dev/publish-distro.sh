#!/usr/bin/env bash
# Arma la distribución apuntando al VPS y la sube a /srv/trisk (nginx la sirve en /trisk/).
# Los argumentos van directo a build-distro, por ejemplo:
#   npm run distro:publish -- --mc 1.21 --mods ~/Descargas/mods.zip --update --keep litematica --keep lithium
set -euo pipefail
HOST="${TRISK_HOST:-ubuntu@51.222.244.183}"
URL="${TRISK_URL:-http://51.222.244.183/trisk}"
MC_SERVER="${TRISK_SERVER:-51.222.244.183:25565}"
cd "$(dirname "$0")/.."

node dev/build-distro.mjs --server "$MC_SERVER" --url "$URL" "$@"
# news/ lo maneja `npm run news` (no se borra acá).
# Primero los mods y librerías, al final el distribution.json: así nadie lee una lista que apunta
# a archivos que todavía no subieron.
rsync -az --delete --exclude distribution.json --exclude /news/ dev/repo/ "$HOST:/srv/trisk/"
rsync -az dev/repo/distribution.json "$HOST:/srv/trisk/distribution.json"
echo "Publicado: $URL/distribution.json"
