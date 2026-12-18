// Builds the releases page from content/releases/*.md, newest first.
//
// Each file has a front matter block, then the changelog in Markdown. List
// items starting with [ADD], [CHG] or [FIX] get a colored label:
//
//   ---
//   version: 1.0.0
//   date: 2026-11-20
//   link: https://github.com/AlphaNumworks/Alpha/releases/tag/v1.0.0   (optional)
//   ---
//
//   - [ADD] Something new.
//   - [CHG] Something that works differently.
//   - [FIX] Something that was broken.
//
// Releases are grouped by major version (1.x.x, 2.x.x…), each group under a
// banner. A series is named by a file in content/releases/series/:
//
//   ---
//   major: 1
//   name: Ixia
//   colors: #1fa392, #0e6f68   (optional: the banner's gradient, from left to right)
//   ---
//
// A major version without such a file gets a plain "Alpha 1.x" banner.

import { join } from 'node:path'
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

// Jade, like Ixia viridiflora, dark enough for the white text.
const DEFAULT_COLORS = ['#1fa392', '#0e6f68']

function parseSeries(path) {
  const { meta } = readContentFile(path, ['major', 'name'])
  if (!/^\d+$/.test(meta.major)) throw new Error(`${path}: "${meta.major}" is not a major version like 1`)
  const colors = meta.colors ? meta.colors.split(',').map((color) => color.trim()) : DEFAULT_COLORS
  if (colors.length !== 2 || !colors.every((color) => /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.test(color))) {
    throw new Error(`${path}: "${meta.colors}" is not two colors like #1fa392, #0e6f68`)
  }
  return { ...meta, major: Number(meta.major), colors }
}

/** The series by major version, from content/releases/series/*.md. */
function readSeries(directory) {
  const series = new Map()
  for (const path of listContentFiles(join(directory, 'series'))) {
    const entry = parseSeries(path)
    if (series.has(entry.major)) throw new Error(`${path}: series ${entry.major} is already named "${series.get(entry.major).name}"`)
    series.set(entry.major, entry)
  }
  return series
}

const majorOf = (release) => Number(release.version.split('.')[0])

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
  // With a link (e.g. the GitHub release), the version points to it;
  // otherwise it links to its own anchor on this page.
  const name = `Alpha ${escapeHtml(release.version)}`
  const heading = release.link
    ? `<a href="${escapeHtml(release.link)}" target="_blank" rel="noopener">${name}</a>`
    : `<a href="#${id}">${name}</a>`
  return `
        <article class="release" id="${id}">
          <h3>${heading}</h3>
          <p class="release-meta"><time datetime="${release.date}">${formatDate(release.date)}</time></p>
          <div class="release-notes prose">${renderLabels(marked.parse(release.body))}</div>
        </article>`
}

// A one-line banner naming the series, then its releases. Its anchor is "#1.x".
function renderSeries(major, series, releases) {
  const version = `Alpha ${major}.x`
  const banner = series
    ? `<h2 class="series-name">${escapeHtml(series.name)}</h2><span class="series-version">${version}</span>`
    : `<h2 class="series-name">${version}</h2>`
  return `
      <section class="series" id="${major}.x">
        <header class="series-banner${series ? '' : ' series-plain'}"${
          series ? ` style="--from: ${series.colors[0]}; --to: ${series.colors[1]}"` : ''
        }>${banner}</header>${releases.map(renderRelease).join('')}
      </section>`
}

export default function releasesPlugin(directory) {
  return contentPlugin('alpha-releases', directory, '<!-- releases -->', () => {
    const releases = listContentFiles(directory).map(parseRelease).sort(compare)
    if (releases.length === 0) return '<p class="release-empty">No release yet</p>'
    const series = readSeries(directory)
    const majors = [...new Set(releases.map(majorOf))].sort((a, b) => b - a)
    return majors
      .map((major) => renderSeries(major, series.get(major), releases.filter((r) => majorOf(r) === major)))
      .join('')
  })
}
