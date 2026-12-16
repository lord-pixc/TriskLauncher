// Arma una distribución de PRUEBA en dev/repo/, servida por dev/local.mjs.
//
// Uso:
//   npm run distro:local                                   → Carpet más nuevo (define la versión de MC)
//   npm run distro:local -- --mc 1.21.1 --mods mods.zip    → los mods de una carpeta o .zip
//   [-- --port 8080]
//   [-- --server host:puerto]                              → servidor de Minecraft (por defecto localhost:25565)
//   [-- --url https://dominio/trisk]                       → URL pública donde se va a servir dev/repo
//   [-- --update]                                          → reemplaza cada mod por su versión más nueva
//                                                            en Modrinth que de verdad acepte esa versión de MC
//   [-- --keep litematica --keep sodium]                   → con --update, no tocar esos mods (id de Fabric)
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
        update: { type: 'boolean', default: false },
        keep: { type: 'string', multiple: true, default: [] },
    },
})
const base = (args.url ?? `http://localhost:${args.port}`).replace(/\/+$/, '')
const isLocalServer = /^(localhost|127\.)/.test(args.server)

if (args.mods && !args.mc) throw new Error('Con --mods hay que indicar la versión: --mc 1.21.1')

async function get(url, as = 'json', tries = 4) {
    try {
        const res = await fetch(url, { headers: { 'User-Agent': 'TriskLauncher-dev' } })
        if (!res.ok) throw new Error(`${res.status} al bajar ${url}`)
        return as === 'json' ? await res.json() : Buffer.from(await res.arrayBuffer())
    } catch (err) {
        if (tries <= 1) throw err
        console.log(`  (reintento: ${url})`)
        await new Promise(r => setTimeout(r, 2000))
        return get(url, as, tries - 1)
    }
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

// fabric.mod.json del jar (o null).
function modJson(data) {
    try {
        const entry = new AdmZip(data).getEntry('fabric.mod.json')
        return JSON.parse(entry.getData().toString('utf8').replace(/[\r\n\t]+/g, ' '))
    } catch {
        return null
    }
}

// id, versiones que aporta (incluye provides y jars anidados), depends y breaks.
function modInfo(data) {
    const json = modJson(data)
    if (!json?.id) return null
    const provided = new Map([[json.id, json.version], ...(json.provides ?? []).map(p => [p, json.version])])
    if (json.jars?.length) {
        const zip = new AdmZip(data)
        for (const { file } of json.jars) {
            const sub = zip.getEntry(file) && modInfo(zip.getEntry(file).getData())
            if (sub) for (const [k, v] of sub.provided) if (!provided.has(k)) provided.set(k, v)
        }
    }
    return { id: json.id, provided, depends: json.depends ?? {}, breaks: json.breaks ?? {} }
}

// Nombre legible desde fabric.mod.json (si existe).
function modName(data, fallback) {
    const json = modJson(data)
    return json?.name ? `${json.name} ${json.version ?? ''}`.trim() : fallback
}

// ¿La versión `v` cumple el predicado de Fabric (string o lista)? Cubre lo que usan los mods:
// *, 1.21, =1.21, >=1.21, <1.21.2, ~1.21, ^1.21, 1.21.x, varios separados por espacio (Y) y listas (O).
function versionMatches(v, predicate) {
    if (predicate == null) return true
    if (Array.isArray(predicate)) return predicate.some(p => versionMatches(v, p))
    const nums = s => String(s).split(/[-+]/)[0].split('.').map(n => parseInt(n, 10) || 0)
    const cmp = (a, b) => {
        const x = nums(a), y = nums(b)
        for (let i = 0; i < Math.max(x.length, y.length); i++) {
            const d = (x[i] || 0) - (y[i] || 0)
            if (d) return Math.sign(d)
        }
        return 0
    }
    return predicate.trim().split(/\s+/).every(term => {
        if (term === '*' || term === '') return true
        const [, op, ver] = term.match(/^(>=|<=|>|<|=|~|\^)?(.*)$/)
        if (/(^|\.)[xX*](\.|$)/.test(ver)) {
            const fixed = ver.split('.').filter(p => !/^[xX*]$/.test(p)).join('.')
            const parts = nums(fixed)
            return nums(v).slice(0, parts.length).every((n, i) => n === parts[i])
        }
        const c = cmp(v, ver)
        switch (op) {
            case '>=': return c >= 0
            case '<=': return c <= 0
            case '>': return c > 0
            case '<': return c < 0
            case '~': { const p = nums(ver); return c >= 0 && nums(v)[0] === p[0] && (nums(v)[1] || 0) === (p[1] || 0) }
            case '^': return c >= 0 && nums(v)[0] === nums(ver)[0]
            default: return c === 0
        }
    })
}

// Para cada mod, busca en Modrinth (por hash) la versión más nueva para `mc` y la usa solo si su
// fabric.mod.json acepta `mc`. Devuelve la lista nueva y un resumen.
async function updateMods(mods, mc, builtin) {
    const sha1 = d => createHash('sha1').update(d).digest('hex')
    const post = async (path, body) => {
        const res = await fetch(`https://api.modrinth.com/v2/${path}`, {
            method: 'POST',
            headers: { 'User-Agent': 'TriskLauncher-dev', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        })
        if (!res.ok) throw new Error(`${res.status} en Modrinth ${path}`)
        return res.json()
    }
    const hashes = mods.map(m => sha1(m.data))
    const current = await post('version_files', { hashes, algorithm: 'sha1' })
    const latest = await post('version_files/update', { hashes, algorithm: 'sha1', loaders: ['fabric'], game_versions: [mc] })
    const out = []
    const log = { updated: 0, kept: 0, unknown: 0 }
    for (const [i, mod] of mods.entries()) {
        const now = current[hashes[i]], next = latest[hashes[i]]
        if (!now) { log.unknown++; out.push(mod); continue }
        if (args.keep.includes(modJson(mod.data)?.id)) { console.log(`  · ${mod.file}: fijo por --keep`); log.kept++; out.push(mod); continue }
        if (!next || next.id === now.id) { log.kept++; out.push(mod); continue }
        const file = next.files.find(f => f.primary) ?? next.files[0]
        const data = await get(file.url, 'bin')
        if (sha1(data) !== file.hashes.sha1) throw new Error(`Hash distinto al bajar ${file.filename}`)
        const wants = modJson(data)?.depends?.minecraft
        if (!versionMatches(mc, wants)) {
            console.log(`  = ${mod.file}: la nueva (${file.filename}) pide minecraft ${JSON.stringify(wants)}, me quedo con la actual`)
            log.kept++; out.push(mod); continue
        }
        const disabled = mod.file.endsWith('.disabled')
        console.log(`  ↑ ${mod.file} → ${file.filename}`)
        log.updated++
        out.push({ file: file.filename + (disabled ? '.disabled' : ''), data, previous: mod })
    }

    // Segunda pasada: con el conjunto final, cada mod tiene que tener sus dependencias y no chocar
    // (breaks). Si un mod actualizado falla, o un mod falla por culpa de uno actualizado, ese vuelve
    // a su versión anterior. Se repite hasta que no haya más cambios.
    const infos = new Map()
    const info = m => { if (!infos.has(m)) infos.set(m, modInfo(m.data)); return infos.get(m) }
    for (let changed = true; changed;) {
        changed = false
        const env = new Map(Object.entries(builtin))
        const providers = new Map()
        // Si varios mods traen la misma librería, Fabric usa la versión más nueva.
        for (const m of out) {
            for (const [k, v] of info(m)?.provided ?? []) {
                if (env.has(k) && !versionMatches(v, `>${env.get(k)}`)) continue
                env.set(k, v); providers.set(k, m)
            }
        }
        if (env.has('fabric-api') && !env.has('fabric')) env.set('fabric', env.get('fabric-api'))
        const revert = (m, why) => {
            const i = out.indexOf(m)
            if (i < 0 || !m.previous) return
            console.log(`  ↩ ${m.file} vuelve a ${m.previous.file}: ${why}`)
            out[i] = m.previous
            log.updated--; log.kept++
            changed = true
        }
        for (const m of [...out]) {
            const mi = info(m)
            if (!mi) continue
            const problems = [
                ...Object.entries(mi.depends).filter(([id, p]) => !env.has(id) || !versionMatches(env.get(id), p))
                    .map(([id, p]) => [id, `necesita ${id} ${JSON.stringify(p)} y hay ${env.get(id) ?? 'nada'}`]),
                ...Object.entries(mi.breaks).filter(([id, p]) => env.has(id) && versionMatches(env.get(id), p))
                    .map(([id, p]) => [id, `choca con ${id} ${env.get(id)}`]),
            ]
            for (const [id, why] of problems) {
                if (m.previous) { revert(m, why); break }
                const culprit = providers.get(id)
                if (culprit?.previous) revert(culprit, `${mi.id} ${why}`)
            }
            if (changed) break
        }
    }
    console.log(`Mods: ${log.updated} actualizados, ${log.kept} ya al día o sin versión compatible, ${log.unknown} fuera de Modrinth (sin tocar)`)
    return out
}

await rm(repo, { recursive: true, force: true })
await mkdir(repo, { recursive: true })

const modules = []
let mc = args.mc
let summary
const loader = (await get('https://meta.fabricmc.net/v2/versions/loader')).find(l => l.stable).version
async function javaFor(mc) {
    const manifest = await get('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json')
    const mcEntry = manifest.versions.find(v => v.id === mc)
    if (!mcEntry) throw new Error(`Mojang no conoce la versión ${mc}`)
    return (await get(mcEntry.url)).javaVersion?.majorVersion ?? 21
}
let javaMajor = mc ? await javaFor(mc) : null

if (args.mods) {
    let mods = (await readMods(args.mods)).sort((a, b) => a.file.localeCompare(b.file))
    if (mods.length === 0) throw new Error(`No encontré mods (.jar) en ${args.mods}`)
    if (args.update) mods = (await updateMods(mods, mc, { minecraft: mc, java: String(javaMajor), fabricloader: loader })).sort((a, b) => a.file.localeCompare(b.file))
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

javaMajor ??= await javaFor(mc)
const profile = await get(`https://meta.fabricmc.net/v2/versions/loader/${mc}/${loader}/profile/json`)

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
        id: isLocalServer ? `triskcraft-dev-${mc}` : 'triskcraft',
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
