// Arma una distribución de PRUEBA en dev/repo/, servida por dev/local.mjs.
//
// Uso:
//   npm run distro:local                                   → Carpet más nuevo (define la versión de MC)
//   npm run distro:local -- --mc 1.21.1 --mods mods.zip    → los mods de una carpeta o .zip
//   [-- --port 8080]
//   [-- --server host:puerto]                              → servidor de Minecraft (por defecto localhost:25565)
//   [-- --url https://dominio/trisk]                       → URL pública donde se va a servir dev/repo
//
// Con --mods: cada *.jar entra como mod obligatorio y cada *.jar.disabled como mod opcional
// apagado (se puede activar desde Ajustes → Mods).
import { createHash } from 'node:crypto'
import { mkdir, writeFile, copyFile, readdir, readFile, rm, stat } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'

const require = createRequire(import.meta.url)
const AdmZip = require('adm-zip')

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, 'repo')
const { values: args } = parseArgs({
    options: {
        mc: { type: 'string' },
        mods: { type: 'string' },
        port: { type: 'string', default: '8080' },
        server: { type: 'string', default: 'localhost:25565' },
        url: { type: 'string' },
    },
})
const base = (args.url ?? `http://localhost:${args.port}`).replace(/\/+$/, '')
const isLocalServer = /^(localhost|127\.)/.test(args.server)

if (args.mods && !args.mc) throw new Error('Con --mods hay que indicar la versión: --mc 1.21.1')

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
    return { size: data.length, MD5: createHash('md5').update(data).digest('hex'), url: `${base}/${encodeURI(rel)}` }
}

// Lee los mods de una carpeta o de un .zip: [{ file, data }]
async function readMods(source) {
    const src = resolve(source)
    const isMod = name => name.endsWith('.jar') || name.endsWith('.jar.disabled')
    if ((await stat(src)).isDirectory()) {
        const names = (await readdir(src)).filter(isMod)
        return Promise.all(names.map(async file => ({ file, data: await readFile(join(src, file)) })))
    }
    return new AdmZip(src).getEntries()
        .filter(e => !e.isDirectory && isMod(e.entryName))
        .map(e => ({ file: basename(e.entryName), data: e.getData() }))
}

// Nombre legible desde fabric.mod.json (si existe).
function modName(data, fallback) {
    try {
        const entry = new AdmZip(data).getEntry('fabric.mod.json')
        const json = JSON.parse(entry.getData().toString('utf8').replace(/[\r\n\t]+/g, ' '))
        return json.name ? `${json.name} ${json.version ?? ''}`.trim() : fallback
    } catch {
        return fallback
    }
}

await rm(repo, { recursive: true, force: true })
await mkdir(repo, { recursive: true })

const modules = []
let mc = args.mc
let summary

if (args.mods) {
    const mods = (await readMods(args.mods)).sort((a, b) => a.file.localeCompare(b.file))
    if (mods.length === 0) throw new Error(`No encontré mods (.jar) en ${args.mods}`)
    const usedIds = new Set()
    for (const { file, data } of mods) {
        const disabled = file.endsWith('.disabled')
        const jarName = disabled ? file.slice(0, -'.disabled'.length) : file
        // Helios exige un id Maven válido; el archivo conserva su nombre con artifact.path.
        let slug = jarName.replace(/\.jar$/, '').toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
        while (usedIds.has(slug)) slug += '-x'
        usedIds.add(slug)
        const artifact = await store(`mods/${jarName}`, data)
        modules.push({
            id: `trisk.mods:${slug}:1@jar`,
            name: modName(data, jarName),
            type: 'FabricMod',
            required: disabled ? { value: false, def: false } : { value: true },
            artifact: { ...artifact, path: jarName },
        })
    }
    const off = modules.filter(m => !m.required.value).length
    summary = `${modules.length} mods (${off} opcionales apagados)`
} else {
    // Carpet estable más nuevo (o el de la versión pedida) define la versión de Minecraft.
    const carpetVersions = await get('https://api.modrinth.com/v2/project/carpet/version?loaders=%5B%22fabric%22%5D')
    const carpet = carpetVersions.find(v => v.version_type === 'release' && (!mc || v.game_versions.includes(mc)))
    if (!carpet) throw new Error(`No hay Carpet estable para ${mc}`)
    mc ??= carpet.game_versions[0]
    const carpetFile = carpet.files.find(f => f.primary) ?? carpet.files[0]
    modules.push({
        id: `carpet:fabric-carpet:${carpet.version_number}`,
        name: `Carpet ${carpet.version_number}`,
        type: 'FabricMod',
        required: { value: true },
        artifact: await store(`mods/${carpetFile.filename}`, await get(carpetFile.url, 'bin')),
    })
    summary = `Carpet ${carpet.version_number}`
}

const loader = (await get('https://meta.fabricmc.net/v2/versions/loader')).find(l => l.stable).version
const profile = await get(`https://meta.fabricmc.net/v2/versions/loader/${mc}/${loader}/profile/json`)

// Java que pide Mojang para esa versión.
const manifest = await get('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
const mcEntry = manifest.versions.find(v => v.id === mc)
if (!mcEntry) throw new Error(`Mojang no conoce la versión ${mc}`)
const javaMajor = (await get(mcEntry.url)).javaVersion?.majorVersion ?? 21

console.log(`Minecraft ${mc} · Fabric Loader ${loader} · ${summary} · Java ${javaMajor}`)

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

const loaderJar = await get(`https://maven.fabricmc.net/net/fabricmc/fabric-loader/${loader}/fabric-loader-${loader}.jar`, 'bin')
await copyFile(join(here, '..', 'app', 'assets', 'images', 'SealCircle.png'), join(repo, 'server-icon.png'))

const distribution = {
    version: '1.0.0',
    rss: '',
    servers: [{
        id: `triskcraft-dev-${mc}`,
        name: isLocalServer ? 'Triskcraft (pruebas locales)' : 'Triskcraft',
        description: isLocalServer ? `Servidor de prueba: Fabric ${mc} desde localhost.` : `Triskcraft · Fabric ${mc}`,
        icon: `${base}/server-icon.png`,
        version: '1.0.0',
        address: args.server,
        minecraftVersion: mc,
        mainServer: true,
        autoconnect: !isLocalServer,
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
            ...modules,
        ],
    }],
}

await writeFile(join(repo, 'distribution.json'), JSON.stringify(distribution, null, 2))
console.log(`Listo: ${join(repo, 'distribution.json')}  →  ${base}/distribution.json`)
