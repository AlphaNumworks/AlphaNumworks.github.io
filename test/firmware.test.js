// Run with `npm test` (Node's built-in test runner, no dependency).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { detectModel, languagesOf, officialFiles, themesOf, withUsername } from '../src/lib/firmware.js'

const OMEGA_MAGIC = 0xefbeadde

/** An image with an Omega header around the username field at `at`. */
function imageWithHeader(role, at, size) {
  const data = new ArrayBuffer(size)
  const view = new DataView(data)
  view.setUint32(at - 0x14, OMEGA_MAGIC, true)
  view.setUint32(at + 0x10, OMEGA_MAGIC, true)
  return { role, data }
}

test('withUsername writes the name in a slot and in an N0100 firmware', () => {
  for (const [role, at] of [['slotA', 0x1003c], ['slotB', 0x1003c], ['internal', 0x1f8]]) {
    const image = imageWithHeader(role, at, 0x20000)
    const named = withUsername(image, 'Alpha')
    assert.equal(new TextDecoder().decode(new Uint8Array(named.data, at, 6)), 'Alpha\0')
    assert.equal(new Uint8Array(image.data)[at], 0, 'the original image is left untouched')
  }
})

test('withUsername clears a longer previous name', () => {
  const named = withUsername(withUsername(imageWithHeader('slotA', 0x1003c, 0x20000), 'A long name'), 'Bo')
  assert.deepEqual([...new Uint8Array(named.data, 0x1003c, 16)].slice(2), new Array(14).fill(0))
})

test('withUsername skips images without an Omega header', () => {
  assert.equal(withUsername({ role: 'slotA', data: new ArrayBuffer(0x20000) }, 'Alpha'), null)
  assert.equal(withUsername(imageWithHeader('bootloader', 0x1003c, 0x20000), 'Alpha'), null)
})

test('withUsername rejects names the calculator cannot store', () => {
  const image = imageWithHeader('slotA', 0x1003c, 0x20000)
  assert.throws(() => withUsername(image, 'é'))
  assert.throws(() => withUsername(image, 'x'.repeat(16)))
})

test('detectModel reads the model from file and archive names', () => {
  const empty = new ArrayBuffer(0)
  assert.equal(detectModel('binpack-n0115-bootloader-1a2b3c4.tgz', empty), '0115')
  assert.equal(detectModel('n0110/bootloader.bin', empty), '0110')
  assert.equal(detectModel('bootloader.bin', empty), null)
})

test('officialFiles picks the chosen theme or language, and falls back to the default build', () => {
  const manifest = {
    n0100: { internal: 'en.bin', languages: { en: 'en.bin', fr: 'fr.bin' } },
    n0110: { bootloader: 'boot.bin', slotA: 'A.bin' },
    themes: { dark: { n0110: { bootloader: 'boot.bin', slotA: 'dark/A.bin' } } },
  }
  assert.deepEqual(themesOf(manifest, 'n0110'), ['dark'])
  assert.deepEqual(themesOf(manifest, 'n0115'), [])
  assert.deepEqual(languagesOf(manifest, 'n0100'), ['en', 'fr'])
  assert.equal(officialFiles(manifest, 'n0110', { theme: 'dark' }).slotA, 'dark/A.bin')
  assert.equal(officialFiles(manifest, 'n0110', { theme: '' }).slotA, 'A.bin')
  assert.equal(officialFiles(manifest, 'n0110', { theme: 'gone' }).slotA, 'A.bin')
  assert.equal(officialFiles(manifest, 'n0100', { language: 'fr' }).internal, 'fr.bin')
  assert.equal(officialFiles(manifest, 'n0100', { language: 'xx' }).internal, 'en.bin')
  // The dev channel has neither, and a channel may not be published at all.
  assert.deepEqual(themesOf({ n0110: {} }, 'n0110'), [])
  assert.equal(officialFiles(null, 'n0110', {}), undefined)
})
