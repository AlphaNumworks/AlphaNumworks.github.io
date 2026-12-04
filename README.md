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
- `src/firmware.js` — reads `.bin`, `.dfu` and binpack `.tgz` files, writes the username
- `src/dfu.js` — fast DFU writes with a read-back check, and dumps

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
one file per release, shown newest first (by date, then version). Each release
has its own link (`/releases/#v0.3.0`).

```md
---
version: 0.3.0
date: 2026-11-23
title: Sprites preview      # optional
link: https://github.com/AlphaNumworks/Alpha/releases/tag/0.3.0   # optional
---

- [ADD] Something new.
- [CHG] Something that works differently.
- [FIX] Something that was broken.
```

List items starting with `[ADD]`, `[CHG]` or `[FIX]` get a colored label. The
rest is Markdown, with the same code highlighting as the features.
With a `link`, the version number links to it (for example the GitHub release).

## Publishing official builds

Official builds live in the
[Alpha-Binaries](https://github.com/AlphaNumworks/Alpha-Binaries) repository,
served by its GitHub Pages site (`https://alphanumworks.github.io/Alpha-Binaries/`,
the same origin as this site). It holds the latest build only, with a
`manifest.json` at its root (paths are relative to it):

```json
{
  "version": "1.0.0",
  "n0110": {
    "bootloader": "n0110/bootloader.bin",
    "slotA": "n0110/epsilon.onboarding.A.bin",
    "slotB": "n0110/epsilon.onboarding.B.bin"
  },
  "n0115": {
    "bootloader": "n0115/bootloader.bin",
    "slotA": "n0115/epsilon.onboarding.A.bin",
    "slotB": "n0115/epsilon.onboarding.B.bin"
  },
  "n0100": { "internal": "n0100/epsilon.onboarding.en.internal.bin" }
}
```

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

Files are checked against the model they are built for:

- **Slots**: N0110 builds contain the FCC ID `2ALWP-N0110`, N0115 builds don't.
- **Bootloaders**: nothing in their content tells them apart, so on an N0115
  the file name (or the name of the `.tgz` it comes from) must contain `n0115`
  (`bootloader.n0115.bin`, `n0115/bootloader.bin`, `binpack-n0115-bootloader-….tgz`).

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
