// Arma una distribución de PRUEBA (Fabric + Carpet) en dev/repo/, servida por dev/local.mjs.
// Uso: npm run distro:local [-- --mc 26.4] [-- --port 8080]
import { createHash } from 'node:crypto'
import { mkdir, writeFile, copyFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, 'repo')
const { values: args } = parseArgs({ options: { mc: { type: 'string' }, port: { type: 'string', default: '8080' } } })
const base = `http://localhost:${args.port}`

async function get(url, as = 'json') {
    const res = await fetch(url, { headers: { 'User-Agent': 'TriskLauncher-dev' } })
    if (!res.ok) throw new Error(`${res.status} al bajar ${url}`)
    return as === 'json' ? res.json() : Buffer.from(await res.arrayBuffer())
}

// Guarda el archivo en dev/repo/<rel> y devuelve el artifact para el distribution.json.
async function store(rel, data) {
    const file = join(repo, rel)
    await mkdir(dirname(file), { recursive: true })
    await writeFile(file, data)
    return { size: data.length, MD5: createHash('md5').update(data).digest('hex'), url: `${base}/${rel}` }
}

// Carpet estable más nuevo (o el de la versión pedida) define la versión de Minecraft.
const carpetVersions = await get('https://api.modrinth.com/v2/project/carpet/version?loaders=%5B%22fabric%22%5D')
const carpet = carpetVersions.find(v => v.version_type === 'release' && (!args.mc || v.game_versions.includes(args.mc)))
if (!carpet) throw new Error(`No hay Carpet estable para ${args.mc}`)
const mc = args.mc ?? carpet.game_versions[0]

const loader = (await get('https://meta.fabricmc.net/v2/versions/loader')).find(l => l.stable).version
const profile = await get(`https://meta.fabricmc.net/v2/versions/loader/${mc}/${loader}/profile/json`)

// Java que pide Mojang para esa versión.
const manifest = await get('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
const mcEntry = manifest.versions.find(v => v.id === mc)
if (!mcEntry) throw new Error(`Mojang no conoce la versión ${mc}`)
const javaMajor = (await get(mcEntry.url)).javaVersion?.majorVersion ?? 21

console.log(`Minecraft ${mc} · Fabric Loader ${loader} · Carpet ${carpet.version_number} · Java ${javaMajor}`)

const loaderJar = await get(`https://maven.fabricmc.net/net/fabricmc/fabric-loader/${loader}/fabric-loader-${loader}.jar`, 'bin')
const carpetFile = carpet.files.find(f => f.primary) ?? carpet.files[0]
const carpetJar = await get(carpetFile.url, 'bin')

// Helios no baja las librerías del version.json de Fabric: hay que declararlas como submódulos
// Library (ASM, mixin, intermediary...). El fabric-loader ya es el módulo principal.
const mavenPath = name => {
    const [group, artifact, version] = name.split(':')
    return `${group.replaceAll('.', '/')}/${artifact}/${version}/${artifact}-${version}.jar`
}
const fabricLibraries = []
for (const lib of profile.libraries.filter(l => !l.name.startsWith('net.fabricmc:fabric-loader:'))) {
    const rel = mavenPath(lib.name)
    const jar = await get(`${lib.url.replace(/\/?$/, '/')}${rel}`, 'bin')
    fabricLibraries.push({ id: lib.name, name: lib.name, type: 'Library', artifact: await store(`lib/${rel}`, jar) })
}

await mkdir(repo, { recursive: true })
await copyFile(join(here, '..', 'app', 'assets', 'images', 'SealCircle.png'), join(repo, 'server-icon.png'))

const distribution = {
    version: '1.0.0',
    rss: '',
    servers: [{
        id: `triskcraft-dev-${mc}`,
        name: 'Triskcraft (pruebas locales)',
        description: 'Servidor de prueba: Fabric + Carpet desde localhost.',
        icon: `${base}/server-icon.png`,
        version: '1.0.0',
        address: 'localhost:25565',
        minecraftVersion: mc,
        mainServer: true,
        autoconnect: false,
        javaOptions: { supported: `>=${javaMajor}`, suggestedMajor: javaMajor },
        modules: [
            {
                id: `net.fabricmc:fabric-loader:${loader}`,
                name: `Fabric (fabric-loader ${loader})`,
                type: 'Fabric',
                artifact: await store(`lib/net/fabricmc/fabric-loader/${loader}/fabric-loader-${loader}.jar`, loaderJar),
                subModules: [{
                    id: profile.id,
                    name: 'Fabric (version.json)',
                    type: 'VersionManifest',
                    artifact: await store(`versions/${profile.id}/${profile.id}.json`, Buffer.from(JSON.stringify(profile, null, 2))),
                }, ...fabricLibraries],
            },
            {
                id: `carpet:fabric-carpet:${carpet.version_number}`,
                name: `Carpet ${carpet.version_number}`,
                type: 'FabricMod',
                required: { value: true },
                artifact: await store(`mods/${carpetFile.filename}`, carpetJar),
            },
        ],
    }],
}

await writeFile(join(repo, 'distribution.json'), JSON.stringify(distribution, null, 2))
console.log(`Listo: ${join(repo, 'distribution.json')}  →  ${base}/distribution.json`)
