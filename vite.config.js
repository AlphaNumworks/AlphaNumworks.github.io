import { resolve } from 'node:path'
import { defineConfig } from 'vite'
import featuresPlugin from './vite-plugins/features.js'

// Multi-page static site: every HTML entry below becomes a page in dist/.
// The site is served from the root of https://alphanumworks.github.io/,
// so `base` stays '/'. Change it if the site moves to a project sub-path.
export default defineConfig({
  base: '/',
  // The home page feature table is generated from content/features/*.md.
  plugins: [featuresPlugin(resolve(import.meta.dirname, 'content/features'))],
  build: {
    rollupOptions: {
      input: {
        main: resolve(import.meta.dirname, 'index.html'),
        install: resolve(import.meta.dirname, 'install/index.html'),
      },
    },
  },
})
