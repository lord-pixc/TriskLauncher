// Arma una distribución de PRUEBA en dev/repo/, servida por dev/local.mjs.
//
// Uso:
//   npm run distro:local                                   → Carpet más nuevo (define la versión de MC)
//   npm run distro:local -- --mc 1.21.1 --mods mods.zip    → los mods de una carpeta o .zip
//   [-- --port 8080]
//   [-- --server host:puerto]                              → servidor de Minecraft (por defecto localhost:25565)
//   [-- --url https://dominio/trisk]                       → URL pública donde se va a servir dev/repo
//   [-- --update]                                          → reemplaza cada mod por su versión más nueva
//                                                            en Modrinth que de verdad acepte esa versión de MC.
//                                                            Sirve para cambiar de versión (--mc 26.1.2): agrega
//                                                            dependencias nuevas, baja de versión si dos mods
//                                                            chocan y saca los que no tienen versión para esa MC
//   [-- --keep litematica --keep sodium]                   → con --update, no tocar esos mods (id de Fabric)
//   [-- --optional carpet] [-- --required sodium]          → fuerza si un mod es opcional u obligatorio
//                                                            (por defecto todo opcional menos librerías y SERVER_COMPANIONS)
//
// Con --mods: los mods entran opcionales (prendidos) salvo librerías y los que acompañan al servidor;
// cada *.jar.disabled, opcional apagado. Se eligen desde Ajustes → Mods (ver modModules).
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
        optional: { type: 'string', multiple: true, default: [] },
        required: { type: 'string', multiple: true, default: [] },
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
    const api = 'https://api.modrinth.com/v2'
    const post = async (path, body) => {
        const res = await fetch(`${api}/${path}`, {
            method: 'POST',
            headers: { 'User-Agent': 'TriskLauncher-dev', 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        })
        if (!res.ok) throw new Error(`${res.status} en Modrinth ${path}`)
        return res.json()
    }
    const fits = data => versionMatches(mc, modJson(data)?.depends?.minecraft)
    // Versiones de un proyecto para `mc`, de la más nueva a la más vieja.
    const versionsCache = new Map()
    const versionsOf = async project => {
        if (!versionsCache.has(project)) {
            const q = `loaders=${encodeURIComponent('["fabric"]')}&game_versions=${encodeURIComponent(JSON.stringify([mc]))}`
            versionsCache.set(project, await get(`${api}/project/${project}/version?${q}`))
        }
        return versionsCache.get(project)
    }
    // Baja una versión de Modrinth como mod. null si su fabric.mod.json no acepta `mc`.
    const download = async (version, extra) => {
        const file = version.files.find(f => f.primary) ?? version.files[0]
        const data = await get(file.url, 'bin')
        if (sha1(data) !== file.hashes.sha1) throw new Error(`Hash distinto al bajar ${file.filename}`)
        if (!fits(data)) return null
        return { file: file.filename, data, project: version.project_id, version, ...extra }
    }

    const hashes = mods.map(m => sha1(m.data))
    const current = await post('version_files', { hashes, algorithm: 'sha1' })
    const latest = await post('version_files/update', { hashes, algorithm: 'sha1', loaders: ['fabric'], game_versions: [mc] })
    // previous: undefined = mod original sin cambios; un mod = actualizado (puede volver a ese);
    // null = actualizado sin versión anterior que sirva para `mc`.
    const out = []
    let dropped = 0
    const drop = (file, why) => { console.log(`  ✗ ${file}: ${why}, lo saco`); dropped++ }
    for (const [i, mod] of mods.entries()) {
        const now = current[hashes[i]], next = latest[hashes[i]]
        if (!now) {
            // Fuera de Modrinth no se puede verificar: tiene que nombrar la serie de `mc` (ej. 26.1)
            // en su fabric.mod.json o en el nombre; un ">=1.21" no garantiza que ande en otra versión.
            const wants = JSON.stringify(modJson(mod.data)?.depends?.minecraft ?? '*')
            const series = mc.split('.').slice(0, 2).join('.')
            if (!fits(mod.data) || !(wants.includes(series) || mod.file.includes(series))) { drop(mod.file, `fuera de Modrinth y pide minecraft ${wants}`); continue }
            out.push({ ...mod, unknown: true }); continue
        }
        mod.project = now.project_id
        if (args.keep.includes(modJson(mod.data)?.id)) { console.log(`  · ${mod.file}: fijo por --keep`); out.push(mod); continue }
        // Si la versión actual no es para `mc` y no hay otra que lo sea, no sirve.
        const nowFits = now.game_versions.includes(mc) && fits(mod.data)
        if (!next || next.id === now.id) {
            if (!nowFits) { drop(mod.file, `no tiene versión para ${mc} en Modrinth`); continue }
            out.push(mod); continue
        }
        const disabled = mod.file.endsWith('.disabled')
        const up = await download(next, { previous: nowFits ? mod : null, disabled })
        if (!up) {
            const wants = JSON.stringify(modJson((await get((next.files.find(f => f.primary) ?? next.files[0]).url, 'bin')))?.depends?.minecraft)
            if (!nowFits) { drop(mod.file, `la nueva pide minecraft ${wants}`); continue }
            console.log(`  = ${mod.file}: la nueva pide minecraft ${wants}, me quedo con la actual`)
            out.push(mod); continue
        }
        console.log(`  ↑ ${mod.file} → ${up.file}`)
        out.push(up)
    }

    // Dependencias obligatorias nuevas (según Modrinth) que no estén en el paquete.
    for (let i = 0; i < out.length; i++) {
        for (const dep of out[i].version?.dependencies ?? []) {
            if (dep.dependency_type !== 'required' || !dep.project_id) continue
            if (out.some(m => m.project === dep.project_id)) continue
            const v = (await versionsOf(dep.project_id)).find(v => v.version_type === 'release') ?? (await versionsOf(dep.project_id))[0]
            const added = v && await download(v, { previous: null, added: true })
            if (!added) { console.log(`  ! ${out[i].file} pide un proyecto sin versión para ${mc} (${dep.project_id})`); continue }
            console.log(`  + ${added.file} (lo necesita ${out[i].file})`)
            out.push(added)
        }
    }

    // Segunda pasada: con el conjunto final, cada mod tiene que tener sus dependencias y no chocar
    // (breaks). Si falla un mod actualizado, o falla por culpa de uno actualizado, ese vuelve a su
    // versión anterior; si no hay anterior, prueba versiones más viejas para `mc` en Modrinth; si
    // nada sirve, se saca. Se repite hasta que no haya más cambios.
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
        const replace = (m, by, why) => {
            console.log(`  ↩ ${m.file} → ${by.file}: ${why}`)
            out[out.indexOf(m)] = by
            changed = true
        }
        const remove = (m, why) => { out.splice(out.indexOf(m), 1); drop(m.file, why); changed = true }
        // Prueba la versión más vieja siguiente de `m` en Modrinth.
        const older = async m => {
            if (!m.version) return null
            const list = (await versionsOf(m.project)).filter(v => v.version_type === 'release')
            const from = list.findIndex(v => v.id === m.version.id)
            for (const v of list.slice(from + 1)) {
                const o = await download(v, { previous: null, disabled: m.disabled, added: m.added })
                if (o) return o
            }
            return null
        }
        const fix = async (m, why) => {
            if (m.previous) { replace(m, m.previous, why); return true }
            const o = await older(m)
            if (o) { replace(m, o, why); return true }
            return false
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
                const culprit = providers.get(id)
                if (!env.has(id)) { remove(m, why); break }
                if (m.previous !== undefined && await fix(m, why)) break
                if (culprit && culprit.previous !== undefined && await fix(culprit, `${mi.id} ${why}`)) break
                remove(m, why); break
            }
            if (changed) break
        }
    }
    const n = f => out.filter(f).length
    console.log(`Mods: ${n(m => m.previous !== undefined && !m.added)} actualizados, ${n(m => m.added)} agregados como dependencia, ` +
        `${n(m => m.previous === undefined && !m.unknown)} sin cambios, ${n(m => m.unknown)} fuera de Modrinth, ${dropped} sacados`)
    return out.map(m => ({ file: m.file + (m.disabled ? '.disabled' : ''), data: m.data }))
}

// Mods que acompañan a los del servidor: obligatorios para todos (sumar con --required <id>).
const SERVER_COMPANIONS = ['carpet', 'carpet-tis-addition', 'carpet-shadow-legacy', 'syncmatica', 'yet-another-minecraft-bingo']

// Módulos FabricMod para Helios. Todo mod es opcional (prendido por defecto, se apaga en Ajustes →
// Mods) salvo las librerías y SERVER_COMPANIONS. Librería: en Modrinth es solo "library", o algún
// mod del paquete la necesita y es librería o no es solo de cliente (Sodium, que Iris necesita, sigue
// opcional). Un opcional que depende de otro opcional va anidado adentro (Iris dentro de Sodium): si
// se apaga el de arriba, se apagan los de adentro. Un *.jar.disabled queda opcional y apagado.
// --optional / --required <id de Fabric> fuerzan la clasificación.
async function modModules(mods) {
    const sha1 = d => createHash('sha1').update(d).digest('hex')
    const H = { 'User-Agent': 'TriskLauncher-dev', 'Content-Type': 'application/json' }
    const byHash = await (await fetch('https://api.modrinth.com/v2/version_files', { method: 'POST', headers: H, body: JSON.stringify({ hashes: mods.map(m => sha1(m.data)), algorithm: 'sha1' }) })).json()
    const pids = [...new Set(Object.values(byHash).map(v => v.project_id))]
    const projects = new Map((pids.length ? await get(`https://api.modrinth.com/v2/projects?ids=${encodeURIComponent(JSON.stringify(pids))}`) : []).map(p => [p.id, p]))

    const items = mods.map(({ file, data }) => {
        const json = modJson(data) ?? {}
        const disabled = file.endsWith('.disabled')
        const jarName = disabled ? file.slice(0, -'.disabled'.length) : file
        const project = projects.get(byHash[sha1(data)]?.project_id)
        return { file, data, json, disabled, jarName, project, id: json.id ?? jarName.replace(/\.jar$/, '') }
    })
    const ids = new Set(items.map(i => i.id))
    const needed = new Set(items.flatMap(i => Object.keys(i.json.depends ?? {})).filter(d => ids.has(d)))
    // Modrinth también declara dependencias obligatorias que el fabric.mod.json no (Bingo → YACL).
    const requiredProjects = new Set(Object.values(byHash).flatMap(v => v.dependencies ?? [])
        .filter(d => d.dependency_type === 'required').map(d => d.project_id))
    for (const it of items) if (it.project && requiredProjects.has(it.project.id)) needed.add(it.id)
    const required = [...SERVER_COMPANIONS, ...args.required]
    for (const it of items) {
        const clientOnly = it.json.environment === 'client' || it.project?.server_side === 'unsupported'
        const cats = it.project?.categories ?? []
        const library = cats.length > 0 && cats.every(c => c === 'library') ||
            needed.has(it.id) && (cats.includes('library') || !clientOnly)
        it.optional = it.disabled || args.optional.includes(it.id) || (!library && !required.includes(it.id) && it.json.environment !== 'server')
    }
    // Lo que necesita un mod obligatorio también es obligatorio (si no, apagarlo rompería el juego).
    for (let changed = true; changed;) {
        changed = false
        for (const it of items.filter(i => !i.optional)) {
            for (const dep of Object.keys(it.json.depends ?? {})) {
                const d = items.find(i => i.id === dep)
                if (d?.optional && !d.disabled) { d.optional = false; changed = true; console.log(`  ● ${d.id}: obligatorio porque lo necesita ${it.id}`) }
            }
        }
    }

    const usedIds = new Set()
    const module = async it => {
        // Id estable (id de Fabric, no el nombre del archivo) para que la elección del jugador
        // sobreviva a las actualizaciones. Helios exige un id Maven válido.
        let slug = it.id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')
        while (usedIds.has(slug)) slug += '-x'
        usedIds.add(slug)
        // La versión va en el id para que Ajustes → Mods la muestre; Helios guarda la elección sin ella.
        const version = String(it.json.version ?? '1').replace(/[^A-Za-z0-9._-]+/g, '-')
        return {
            id: `trisk.mods:${slug}:${version}@jar`,
            name: it.json.name ?? it.jarName,
            type: 'FabricMod',
            required: it.optional ? { value: false, def: !it.disabled } : { value: true },
            artifact: { ...await store(`mods/${it.jarName}`, it.data), path: it.jarName },
        }
    }
    // Padre de cada opcional: el primer opcional del que depende (si hay).
    const byId = new Map(items.map(i => [i.id, i]))
    const parentOf = it => it.optional ? Object.keys(it.json.depends ?? {}).map(d => byId.get(d)).find(p => p?.optional && p !== it) : undefined
    const built = new Map()
    for (const it of items) built.set(it, await module(it))
    const top = []
    for (const it of items) {
        const p = parentOf(it)
        if (p && parentOf(p) !== it) (built.get(p).subModules ??= []).push(built.get(it))
        else top.push(built.get(it))
    }
    for (const it of items) if (it.optional) console.log(`  ○ ${it.id}${parentOf(it) ? ` (dentro de ${parentOf(it).id})` : ''}${it.disabled ? ' (apagado)' : ''}`)
    return top
}
const flat = ms => ms.flatMap(m => [m, ...flat(m.subModules ?? [])])

await rm(repo, { recursive: true, force: true })
await mkdir(repo, { recursive: true })

const modules = []
let mc = args.mc
let summary
const loader = (await get('https://meta.fabricmc.net/v2/versions/loader')).find(l => l.stable).version
const loaderJar = await get(`https://maven.fabricmc.net/net/fabricmc/fabric-loader/${loader}/fabric-loader-${loader}.jar`, 'bin')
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
    if (args.update) mods = (await updateMods(mods, mc, { ...Object.fromEntries(modInfo(loaderJar)?.provided ?? []), minecraft: mc, java: String(javaMajor), fabricloader: loader })).sort((a, b) => a.file.localeCompare(b.file))
    modules.push(...await modModules(mods))
    const all = flat(modules)
    const opt = all.filter(m => !m.required.value)
    summary = `${all.length} mods (${opt.length} opcionales, ${opt.filter(m => !m.required.def).length} de ellos apagados)`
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

await copyFile(join(here, '..', 'app', 'assets', 'images', 'SealCircle.png'), join(repo, 'server-icon.png'))

const distribution = {
    version: '1.0.0',
    rss: `${base}/news/news.xml`,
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
