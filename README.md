# Alpha website

Static website and web installer for [Alpha](https://github.com/AlphaNumworks/Alpha),
served at <https://alphanumworks.github.io>.

## Development

```sh
npm install
npm run dev      # http://localhost:5173
npm run build    # outputs to dist/
npm test         # unit tests (Node's test runner)
```

The installer uses WebUSB, so it only works in Chromium-based browsers
(Chrome, Edge, Opera, Brave) over HTTPS or `localhost`.

It works with the Alpha/Upsilon bootloader (Installer → Slots, or Installer →
Bootloader to install only the bootloader), the Omega bootloader (4 + RESET, any
USB Flash Mode) and the chip's recovery mode (6 + RESET, "Connect in recovery
mode"). It accepts Alpha, Upsilon and Omega files (`epsilon.onboarding.A.bin`,
`epsilon.A.n0110.bin`, binpacks, `.dfu`).

## Structure

- `index.html` — home page
- `releases/index.html` — release notes (from `content/releases/`)
- `install/index.html` — web installer (WebDFU, via [upsilon.js](https://github.com/UpsilonNumworks/upsilon.js))
- `storage/index.html` — calculator storage page
- `src/pages/` — one script per page
- `src/lib/` — modules shared by the pages
  - `firmware.js` — reads `.bin`, `.dfu` and binpack `.tgz` files, writes the username
  - `dfu.js` — fast DFU writes with a read-back check, and dumps
  - `records.js` — reads and writes the calculator's storage records and Alpha's exam mode lock table, makes `.zip` files
  - `ui.js` — DOM helpers
- `src/styles/` — `style.css` (every page), `install.css` (installer and storage), `releases.css`
- `vite-plugins/` — generate the feature table and the release notes from `content/`
- `test/` — unit tests of `src/lib/`

## Editing the features

The feature table of the home page is generated from `content/features/*.md`,
one file per feature, listed in file name order (`01-…`, `02-…`):

```md
---
title: alpha-py
description: One line shown in the table (inline Markdown allowed).
status: Done            # Done | Testing | In progress | To do
contributors: @user1, @user2   # GitHub handles, or leave empty
---

Detailed description shown when the row is unfolded: Markdown with
headings, lists, links, `inline code` and fenced code blocks, highlighted
at build time (```python, ```js, …). Without a description, the row does
not unfold.
```

`npm run dev` reloads the page when a file changes. The build fails with a
clear message if a file has a missing field, an unknown status or a bad handle.

## Writing release notes

The releases page (`/releases/`) is generated from `content/releases/*.md`,
one file per release. Releases are grouped by major version (newest first),
then sorted by date and version. Each release has its own link
(`/releases/#1.0.0`), and so does each series (`/releases/#1.x`).

```md
---
version: 1.0.0
date: 2026-12-18
link: https://github.com/AlphaNumworks/Alpha/releases/tag/v1.0.0
---

- [ADD] Something new.
- [CHG] Something that works differently.
- [FIX] Something that was broken.
```

`link` is optional: with it, the version number links to it (for example the
GitHub release). List items starting with `[ADD]`, `[CHG]` or `[FIX]` get a
colored label. The rest is Markdown, with the same code highlighting as the
features. Don't put `# comments` after a value: they would be part of it.

Each major version is shown under a banner. To name a series, add a file to
`content/releases/series/` (otherwise the banner just says "Alpha 2.x"):

```md
---
major: 1
name: Ixia
colors: #1fa392, #0e6f68
---
```

`colors` is optional: the two colors of the banner's gradient, from left to
right (jade by default). The text is white: pick colors dark enough for it.

## Publishing official builds

Official builds live in the
[Alpha-Binaries](https://github.com/AlphaNumworks/Alpha-Binaries) repository,
served by its GitHub Pages site (`https://alphanumworks.github.io/Alpha-Binaries/`,
the same origin as this site). The Alpha CI pushes there the latest build of
each channel: `release/` (branch `alpha-master`) and `dev/` (branch `alpha-dev`).
The installer lets the user pick one. Each channel has a `manifest.json`, written
by the CI (paths are relative to it):

```json
{
  "version": "1543f81",
  "n0110": {
    "bootloader": "n0110/bootloader/bootloader.bin",
    "slotA": "n0110/slots/epsilon.onboarding.A.bin",
    "slotB": "n0110/slots/epsilon.onboarding.B.bin"
  },
  "n0115": { "…": "same keys as n0110" },
  "n0100": {
    "internal": "n0100/firmware/epsilon.onboarding.en.internal.bin",
    "languages": { "en": "n0100/firmware/epsilon.onboarding.en.internal.bin", "fr": "…" }
  },
  "themes": {
    "omega_dark": { "n0110": { "…": "same keys as the top level n0110" }, "n0115": { "…": "…" } }
  }
}
```

`languages` and `themes` are optional. The installer lists what it finds there: a
language on the N0100, a theme on the N0110 and N0115 (the top level files are the
default theme). Nothing to change in this repository when a build is added.

Each file can have a `<file>.sha256` next to it; it is checked when present.
Each model is optional: a model missing from the manifest gets no official build.
The installer downloads only the files an install needs: the slot, plus the
bootloader when the calculator exposes it.

### N0110 and N0115

Both models have the same flash layout but need different builds. Every
bootloader and firmware that runs on an N0115 reports `0x0115` in the USB
`bcdDevice`; a calculator that doesn't is an N0110 (older bootloaders report
`0x0100`). Only the chip's recovery mode can't tell them apart (it shows 512 KB
of internal flash on both): there, the user picks the model.

A file is refused only when it is known to be built for another model: an
N0110 slot (it contains the FCC ID `2ALWP-N0110`, N0115 builds don't), or a
file whose name (or the name of the `.tgz` it comes from) names another model.
A file that names no model is trusted.

When `manifest.json` exists, the installer's "Install slot A / B" buttons use these builds.

### Bootloader

The Alpha bootloader exposes either the slots (Installer → Slots) or itself
(Installer → Bootloader), never both. The installer adds the bootloader to a
slot install only when both are exposed (first install from an older firmware,
Omega's "Slot A & B" mode). Otherwise, "Install bootloader" appears when only
the bootloader is exposed: in Installer → Bootloader, or in the chip's recovery
mode, which brings back a calculator that no longer starts.

### Username

The name typed in the installer is written in the firmware before it is
flashed, in the 16-byte field of its Omega header (15 characters, plain ASCII):
`0x1003C` in a slot, `0x1F8` in an N0100 firmware, between two `0xDEADBEEF`
magics. A firmware without that header (the official one) is installed unnamed.
The field is pre-filled with the name already on the calculator.

## Deployment

Pushing to `main` builds and deploys the site with GitHub Actions
(`.github/workflows/deploy.yml`). In the repository settings, set
**Pages → Source** to **GitHub Actions**.
