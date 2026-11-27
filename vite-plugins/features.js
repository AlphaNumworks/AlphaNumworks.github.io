// Builds the feature table of the home page from content/features/*.md.
//
// Each file has a small front matter block, then a Markdown body shown when
// the row is unfolded (headings, lists, links, `code` and ``` code blocks):
//
//   ---
//   title: alpha-py
//   description: One line shown in the table (inline Markdown allowed).
//   status: Done            # Done | Testing | In progress | To do
//   contributors: @user1, @user2   # GitHub handles, or empty
//   ---
//
//   Detailed description in Markdown… (optional: without it, the row
//   doesn't unfold)
//
// Files are listed in name order: prefix them with a number (01-, 02-…).

import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import hljs from 'highlight.js'
import { Marked } from 'marked'
import { markedHighlight } from 'marked-highlight'

const PLACEHOLDER = '<!-- features -->'

// Code blocks are highlighted at build time (```python, ```js, … ; an unknown
// or missing language is shown as plain text).
const marked = new Marked(
  markedHighlight({
    emptyLangClass: 'hljs',
    langPrefix: 'hljs language-',
    highlight(code, lang) {
      const language = hljs.getLanguage(lang) ? lang : 'plaintext'
      return hljs.highlight(code, { language }).value
    },
  }),
)
const STATUSES = {
  done: { label: 'Done', className: 'done' },
  testing: { label: 'Testing', className: 'testing' },
  'in progress': { label: 'In progress', className: 'progress' },
  'to do': { label: 'To do', className: 'todo' },
}

const escapeHtml = (text) =>
  text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')

function parseFile(path) {
  const text = readFileSync(path, 'utf8')
  const match = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/)
  if (!match) throw new Error(`${path}: missing the --- front matter --- block`)

  const meta = {}
  for (const line of match[1].split(/\r?\n/)) {
    const field = line.match(/^(\w+):\s*(.*)$/)
    if (field) meta[field[1]] = field[2].trim()
  }
  for (const key of ['title', 'description', 'status']) {
    if (!meta[key]) throw new Error(`${path}: missing "${key}"`)
  }

  const status = STATUSES[meta.status.toLowerCase()]
  if (!status) {
    const allowed = Object.values(STATUSES).map((s) => s.label).join(', ')
    throw new Error(`${path}: unknown status "${meta.status}" (use ${allowed})`)
  }

  const contributors = (meta.contributors ?? '')
    .split(',')
    .map((name) => name.trim().replace(/^@/, ''))
    .filter(Boolean)
  for (const name of contributors) {
    if (!/^[A-Za-z0-9-]+$/.test(name)) throw new Error(`${path}: "${name}" is not a GitHub handle`)
  }

  return { ...meta, status, contributors, body: match[2].trim() }
}

function renderRow(feature, index) {
  const id = `feature-${index + 1}`
  const hasDetails = feature.body.length > 0
  const who = feature.contributors.length
    ? `<td>${feature.contributors
        .map((name) => `<a href="https://github.com/${name}" target="_blank" rel="noopener">@${name}</a>`)
        .join(', ')}</td>`
    : '<td class="nobody">awoo</td>'

  // A feature without a detailed description has nothing to unfold.
  const title = hasDetails
    ? `<button class="feature-toggle" type="button" aria-expanded="false" aria-controls="${id}">${escapeHtml(feature.title)}</button>`
    : `<span class="feature-name">${escapeHtml(feature.title)}</span>`
  const details = hasDetails
    ? `
                <tr class="feature-details" id="${id}">
                  <td colspan="4"><div class="feature-about">${marked.parse(feature.body)}</div></td>
                </tr>`
    : ''

  return `
                <tr class="feature-row">
                  <td>${title}</td>
                  <td>${marked.parseInline(feature.description)}</td>
                  <td class="status-${feature.status.className}">${feature.status.label}</td>
                  ${who}
                </tr>${details}`
}

export default function featuresPlugin(directory) {
  const render = () =>
    readdirSync(directory)
      .filter((name) => name.endsWith('.md'))
      .sort()
      .map((name) => parseFile(join(directory, name)))
      .map(renderRow)
      .join('')

  return {
    name: 'alpha-features',
    transformIndexHtml: {
      order: 'pre',
      handler: (html) => (html.includes(PLACEHOLDER) ? html.replace(PLACEHOLDER, render()) : html),
    },
    // Reload the page in `npm run dev` when a feature file changes.
    configureServer(server) {
      server.watcher.add(directory)
      const reload = (file) => {
        if (file.startsWith(directory) && file.endsWith('.md')) server.ws.send({ type: 'full-reload' })
      }
      for (const event of ['add', 'change', 'unlink']) server.watcher.on(event, reload)
    },
  }
}
