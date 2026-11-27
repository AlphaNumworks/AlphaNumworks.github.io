# Alpha website

Static website and web installer for [Alpha](https://github.com/AlphaNumworks/Alpha),
served at <https://alphanumworks.github.io>.

## Development

```sh
npm install
npm run dev      # http://localhost:5173
npm run build    # outputs to dist/
```

The installer uses WebUSB, so it only works in Chromium-based browsers
(Chrome, Edge, Opera, Brave) over HTTPS or `localhost`.

It works with the Alpha/Upsilon bootloader (Installer → Slots) and the Omega
bootloader (4 + RESET, any USB Flash Mode), and accepts Alpha, Upsilon and
Omega files (`epsilon.onboarding.A.bin`, `epsilon.A.n0110.bin`, binpacks, `.dfu`).

## Structure

- `index.html` — home page
- `install/index.html` — web installer (WebDFU, via [upsilon.js](https://github.com/UpsilonNumworks/upsilon.js))
- `src/firmware.js` — reads `.bin`, `.dfu` and binpack `.tgz` files
- `public/binaries/` — official builds served by the site (empty for now)

## Publishing official builds

Put the files in `public/binaries/` with a `manifest.json`:

```json
{
  "version": "1.0.0",
  "n0110": {
    "bootloader": "n0110/bootloader.bin",
    "slotA": "n0110/epsilon.onboarding.A.bin",
    "slotB": "n0110/epsilon.onboarding.B.bin"
  },
  "n0100": { "internal": "n0100/epsilon.onboarding.en.internal.bin" }
}
```

Each file can have a `<file>.sha256` next to it; it is checked when present.
When `manifest.json` exists, the installer offers "Latest Alpha" by default.

## Deployment

Pushing to `main` builds and deploys the site with GitHub Actions
(`.github/workflows/deploy.yml`). In the repository settings, set
**Pages → Source** to **GitHub Actions**.
