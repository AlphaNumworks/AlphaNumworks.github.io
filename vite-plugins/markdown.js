// Shared helpers for the content plugins: front matter parsing, Markdown with
// build-time syntax highlighting, and a placeholder-replacing Vite plugin.

import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import hljs from 'highlight.js'
import { Marked } from 'marked'
import { markedHighlight } from 'marked-highlight'

// Code blocks are highlighted at build time (```python, ```js, … ; an unknown
// or missing language is shown as plain text).
export const marked = new Marked(
  markedHighlight({
    emptyLangClass: 'hljs',
    langPrefix: 'hljs language-',
    highlight(code, lang) {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext'
      return hljs.highlight(code, { language }).value
    },
  }),
)

export const escapeHtml = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

/**
 * Read a Markdown file made of a `--- key: value ---` block and a body.
 * @returns {{ meta: Record<string, string>, body: string }}
 */
export function readContentFile(path, required = []) {
  const text = readFileSync(path, 'utf8')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error(`${path}: missing the --- front matter --- block`)

  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^(\w+):\s*(.*)$/)
    if (field) meta[field[1]] = field[2].trim()
  }
  for (const key of required) {
    if (!meta[key]) throw new Error(`${path}: missing "${key}"`)
  }
  return { meta, body: match[2].trim() }
}

/** Markdown files of a directory, in name order (none if it doesn't exist). */
export const listContentFiles = (directory) =>
  existsSync(directory)
    ? readdirSync(directory)
        .filter((name) => name.endsWith('.md'))
        .sort()
        .map((name) => join(directory, name))
    : []

/**
 * A Vite plugin replacing `placeholder` in the HTML pages that contain it with
 * `render()`, and reloading the page in `npm run dev` when `directory` changes.
 */
export function contentPlugin(name, directory, placeholder, render) {
  return {
    name,
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => (html.includes(placeholder) ? html.replace(placeholder, render()) : html),
    },
    configureServer(server) {
      server.watcher.add(directory)
      const reload = (file) => {
        if (file.startsWith(directory) && file.endsWith('.md')) server.ws.send({ type: 'full-reload' })
      }
      for (const event of ['add', 'change', 'unlink']) server.watcher.on(event, reload)
    },
  }
}
