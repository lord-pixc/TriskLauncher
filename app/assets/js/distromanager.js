const { DistributionAPI } = require('helios-core/common')

const ConfigManager = require('./configmanager')

// Old WesterosCraft url.
// exports.REMOTE_DISTRO_URL = 'http://mc.westeroscraft.com/WesterosCraftLauncher/distribution.json'
// Distribución publicada en el VPS de Triskcraft (nginx sirve /srv/trisk). Se publica con
// `npm run distro:publish`. Cuando haya dominio, pasar a https://<dominio>/trisk/distribution.json.
const PROD_DISTRO_URL = 'http://51.222.244.183/trisk/distribution.json'

// TRISK_DISTRO_URL permite apuntar a otra distribución (npm run start:local usa localhost).
exports.REMOTE_DISTRO_URL = process.env.TRISK_DISTRO_URL || PROD_DISTRO_URL

const api = new DistributionAPI(
    ConfigManager.getLauncherDirectory(),
    null, // Injected forcefully by the preloader.
    null, // Injected forcefully by the preloader.
    exports.REMOTE_DISTRO_URL,
    false
)

exports.DistroAPI = api