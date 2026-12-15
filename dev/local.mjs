// Sirve dev/repo/ en localhost y abre el launcher apuntando a ese distribution.json.
// Uso: npm run start:local [-- --port 8080]
import { createServer } from 'node:http'
import { createReadStream, existsSync, statSync } from 'node:fs'
import { spawn } from 'node:child_process'
import { dirname, join, normalize, extname } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import electron from 'electron'

const here = dirname(fileURLToPath(import.meta.url))
const repo = join(here, 'repo')
// Los argumentos que no son --port se pasan a Electron (ej: --remote-debugging-port=9333).
const { values: args, tokens } = parseArgs({ options: { port: { type: 'string', default: '8080' } }, strict: false, tokens: true })
const electronArgs = tokens.filter(t => t.kind === 'option' && t.name !== 'port').map(t => t.rawName + (t.value !== undefined ? `=${t.value}` : ''))
const port = Number(args.port)

if (!existsSync(join(repo, 'distribution.json'))) {
    console.error('Falta dev/repo/distribution.json. Corré primero: npm run distro:local')
    process.exit(1)
}

const types = { '.json': 'application/json', '.png': 'image/png', '.jar': 'application/java-archive' }

const server = createServer((req, res) => {
    const rel = normalize(decodeURIComponent(new URL(req.url, 'http://x').pathname)).replace(/^([/\\]|\.\.)+/, '')
    const file = join(repo, rel)
    if (!file.startsWith(repo) || !existsSync(file) || !statSync(file).isFile()) {
        res.writeHead(404).end('No encontrado')
        console.log(`404 ${req.url}`)
        return
    }
    res.writeHead(200, { 'Content-Type': types[extname(file)] ?? 'application/octet-stream', 'Content-Length': statSync(file).size })
    createReadStream(file).pipe(res)
})

server.listen(port, '127.0.0.1', () => {
    const url = `http://localhost:${port}/distribution.json`
    console.log(`Distribución de prueba en ${url}`)
    const app = spawn(electron, ['.', ...electronArgs], {
        cwd: join(here, '..'),
        stdio: 'inherit',
        env: { ...process.env, TRISK_DISTRO_URL: url },
    })
    app.on('exit', code => { server.close(); process.exit(code ?? 0) })
})
