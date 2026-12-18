// Noticias del launcher: convierte news/*.md en un feed RSS y lo sube al VPS (o solo lo arma).
//
// Uso:
//   npm run news               → arma dev/news-out/news.xml y lo sube a /srv/trisk/news/
//   npm run news -- --local    → solo lo arma (para mirarlo antes)
//
// Cada noticia es un archivo news/AAAA-MM-DD-algo.md:
//
//   ---
//   titulo: Triskcraft pasa a 26.1.2
//   autor: Staff de Triskcraft
//   fecha: 2026-12-18 20:00        (opcional: si falta, la del nombre del archivo a las 12:00)
//   enlace: https://…              (opcional: adónde lleva el título)
//   ---
//   Texto en Markdown: párrafos, # títulos, **negrita**, *cursiva*, `código`, [enlaces](url),
//   ![imágenes](img/foto.png) (las imágenes van en news/img/) y listas con "- ".
//
// Se muestran de la más nueva a la más vieja; el launcher avisa con un punto cuando hay una nueva.
// Borrar o editar un archivo y volver a correr el comando actualiza el feed.
import { execFileSync } from 'node:child_process'
import { cp, mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { existsSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const src = join(root, 'news')
const out = join(root, 'dev', 'news-out')
const HOST = process.env.TRISK_HOST ?? 'ubuntu@51.222.244.183'
const URL = (process.env.TRISK_URL ?? 'http://51.222.244.183/trisk').replace(/\/+$/, '') + '/news'
const local = process.argv.includes('--local')

const esc = s => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
const abs = u => /^[a-z]+:\/\//i.test(u) ? u : `${URL}/${u.replace(/^\.?\//, '')}`

// Markdown mínimo → HTML.
function inline(t) {
    return esc(t)
        .replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_, alt, u) => `<img src="${abs(u)}" alt="${alt}" style="max-width:100%">`)
        .replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_, txt, u) => `<a href="${abs(u)}">${txt}</a>`)
        .replace(/`([^`]+)`/g, '<code>$1</code>')
        .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
        .replace(/\*([^*]+)\*/g, '<em>$1</em>')
}
function markdown(md) {
    const html = []
    // Los títulos (# …) son bloque propio aunque no tengan línea en blanco alrededor.
    const blocks = md.trim().replace(/^(#{1,3}\s+.*)$/gm, '\n$1\n').split(/\n\s*\n/).map(b => b.trim()).filter(Boolean)
    for (const block of blocks) {
        const lines = block.split('\n')
        const h = block.match(/^(#{1,3})\s+(.*)$/)
        if (h && lines.length === 1) html.push(`<h${h[1].length + 1}>${inline(h[2])}</h${h[1].length + 1}>`)
        else if (lines.every(l => /^\s*[-*]\s+/.test(l))) html.push(`<ul>${lines.map(l => `<li>${inline(l.replace(/^\s*[-*]\s+/, ''))}</li>`).join('')}</ul>`)
        else html.push(`<p>${lines.map(inline).join('<br>')}</p>`)
    }
    return html.join('\n')
}

const posts = []
for (const file of (await readdir(src)).filter(f => f.endsWith('.md')).sort()) {
    const text = await readFile(join(src, file), 'utf8')
    const m = text.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/)
    if (!m) throw new Error(`${file}: falta el encabezado --- titulo/autor ---`)
    const meta = Object.fromEntries(m[1].split('\n').map(l => l.match(/^(\w+):\s*(.*)$/)).filter(Boolean).map(x => [x[1], x[2].trim()]))
    if (!meta.titulo) throw new Error(`${file}: falta "titulo:"`)
    const fecha = meta.fecha ?? `${file.slice(0, 10)} 12:00`
    const date = new Date(fecha.replace(' ', 'T'))
    if (isNaN(date)) throw new Error(`${file}: fecha inválida "${fecha}" (usá AAAA-MM-DD HH:MM)`)
    posts.push({ file, title: meta.titulo, author: meta.autor ?? '', link: meta.enlace ?? '', date, html: markdown(m[2]) })
}
posts.sort((a, b) => b.date - a.date)

const items = posts.map(p => `    <item>
      <title>${esc(p.title)}</title>
      <link>${esc(p.link)}</link>
      <guid isPermaLink="false">${esc(p.file)}</guid>
      <pubDate>${p.date.toUTCString()}</pubDate>
      <dc:creator>${esc(p.author)}</dc:creator>
      <content:encoded><![CDATA[${p.html.replaceAll(']]>', ']]]]><![CDATA[>')}]]></content:encoded>
    </item>`).join('\n')
const xml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:content="http://purl.org/rss/1.0/modules/content/" xmlns:dc="http://purl.org/dc/elements/1.1/">
  <channel>
    <title>Noticias de Triskcraft</title>
    <link>${URL}/</link>
    <description>Noticias del launcher de Triskcraft</description>
${items}
  </channel>
</rss>
`
await rm(out, { recursive: true, force: true })
await mkdir(out, { recursive: true })
await writeFile(join(out, 'news.xml'), xml)
if (existsSync(join(src, 'img'))) await cp(join(src, 'img'), join(out, 'img'), { recursive: true })
console.log(`${posts.length} noticia(s): ${posts.map(p => p.title).join(' · ') || '(ninguna)'}`)

if (local) {
    console.log(`Armado en ${join(out, 'news.xml')} (sin subir)`)
} else {
    execFileSync('rsync', ['-az', '--delete', `${out}/`, `${HOST}:/srv/trisk/news/`], { stdio: 'inherit' })
    console.log(`Publicado: ${URL}/news.xml`)
}
