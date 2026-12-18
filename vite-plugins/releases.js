// Builds the releases page from content/releases/*.md, newest first.
//
// Each file has a front matter block, then the changelog in Markdown. List
// items starting with [ADD], [CHG] or [FIX] get a colored label:
//
//   ---
//   version: 0.3.0
//   date: 2026-11-20
//   title: Ixia                 # optional, shown as a badge by the version
//   link: https://github.com/AlphaNumworks/Alpha/releases/tag/0.3.0   # optional
//   ---
//
//   - [ADD] Something new.
//   - [CHG] Something that works differently.
//   - [FIX] Something that was broken.

import { contentPlugin, escapeHtml, listContentFiles, marked, readContentFile } from './markdown.js'

function parseRelease(path) {
  const { meta, body } = readContentFile(path, ['version', 'date'])
  if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(meta.version)) {
    throw new Error(`${path}: "${meta.version}" is not a version like 1.2.3`)
  }
  if (!/^\d{4}-\d{2}-\d{2}$/.test(meta.date) || Number.isNaN(Date.parse(meta.date))) {
    throw new Error(`${path}: "${meta.date}" is not a date like 2026-11-20`)
  }
  if (meta.link && !/^https?:\/\/\S+$/.test(meta.link)) {
    throw new Error(`${path}: "${meta.link}" is not a link starting with https://`)
  }
  return { ...meta, body }
}

// Newest first: by date, then by version number.
function compare(a, b) {
  if (a.date !== b.date) return a.date < b.date ? 1 : -1
  const parts = (version) => version.split(/[.-]/).map((part) => Number(part) || 0)
  const [pa, pb] = [parts(a.version), parts(b.version)]
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pb[i] ?? 0) - (pa[i] ?? 0)
  }
  return 0
}

const LABELS = { ADD: 'add', CHG: 'chg', FIX: 'fix' }
const LABEL_TITLES = { ADD: 'Added', CHG: 'Changed', FIX: 'Fixed' }

/** Turn "<li>[ADD] …" into a labelled list item. */
const renderLabels = (html) =>
  html.replace(
    /<li>\s*\[(ADD|CHG|FIX)\]\s*/g,
    (_, label) =>
      `<li class="change"><span class="label label-${LABELS[label]}" title="${LABEL_TITLES[label]}">${label}</span> `,
  )

const formatDate = (date) =>
  new Date(`${date}T00:00:00Z`).toLocaleDateString('en-US', {
    year: 'numeric',
    month: 'long',
    day: 'numeric',
    timeZone: 'UTC',
  })

function renderRelease(release) {
  const id = release.version
  const title = release.title ? `<span class="release-title">${escapeHtml(release.title)}</span>` : ''
  // With a link (e.g. the GitHub release), the version points to it;
  // otherwise it links to its own anchor on this page.
  const name = `Alpha ${escapeHtml(release.version)}`
  const heading = release.link
    ? `<a href="${escapeHtml(release.link)}" target="_blank" rel="noopener">${name}</a>`
    : `<a href="#${id}">${name}</a>`
  return `
        <article class="release" id="${id}">
          <h2>${heading}${title}</h2>
          <p class="release-meta"><time datetime="${release.date}">${formatDate(release.date)}</time></p>
          <div class="release-notes prose">${renderLabels(marked.parse(release.body))}</div>
        </article>`
}

export default function releasesPlugin(directory) {
  return contentPlugin('alpha-releases', directory, '<!-- releases -->', () => {
    const releases = listContentFiles(directory).map(parseRelease).sort(compare)
    if (releases.length === 0) return '<p class="release-empty">No release yet</p>'
    return releases.map(renderRelease).join('')
  })
}
