import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import featuresPlugin from './vite-plugins/features.js'
import releasesPlugin from './vite-plugins/releases.js'

// Multi-page static site: every HTML entry below becomes a page in dist/.
// The site is served from the root of https://alphanumworks.github.io/,
// so `base` stays '/'. Change it if the site moves to a project sub-path.
export default defineConfig({
  base: '/',
  // The feature table and the releases page are generated from content/*/*.md.
  plugins: [
    featuresPlugin(resolve(import.meta.dirname, 'content/features')),
    releasesPlugin(resolve(import.meta.dirname, 'content/releases')),
  ],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        install: resolve(import.meta.dirname, 'install/index.html'),
        releases: resolve(import.meta.dirname, 'releases/index.html'),
        storage: resolve(import.meta.dirname, 'storage/index.html'),
      },
    },
  },
})
