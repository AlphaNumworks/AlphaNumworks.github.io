// Run with `npm test` (Node's built-in test runner, no dependency).
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flash, VerifyError } from '../src/lib/dfu.js'

/**
 * A DFU device whose flash is written correctly, but whose reads of `stale`
 * return the old content until SRAM is read (the bootloader's data cache).
 * Set `stale` to null for a device that really failed to store the data.
 */
function fakeDevice({ stale, broken = false }) {
  const memory = new Map() // address → byte
  let address = 0
  let cached = stale
  return {
    uploads: [],
    abortToIdle: async () => {},
    erase: async () => {},
    dfuseCommand: async (command, value) => {
      address = value
    },
    download: async (chunk, block) => {
      const bytes = new Uint8Array(chunk)
      const at = address + (block - 2) * 2048
      bytes.forEach((byte, i) => memory.set(at + i, broken ? 0 : byte))
    },
    poll_until_idle: async () => ({ status: 0, state: 5 }),
    do_upload: async function (transferSize, length) {
      const start = this.startAddress
      this.uploads.push(start)
      if (start === 0x20010000) cached = null // evicts every line
      const bytes = new Uint8Array(length)
      for (let i = 0; i < length; i++) {
        const at = start + i
        bytes[i] = cached && at >= cached.start && at < cached.end ? 0xee : (memory.get(at) ?? 0xff)
      }
      return new Blob([bytes])
    },
  }
}

const data = new Uint8Array(0x4000).map((_, i) => i & 0xff).buffer

test('flash checks again after evicting a stale cache line', async () => {
  const device = fakeDevice({ stale: { start: 0x90000000, end: 0x90000020 } })
  await flash(device, 2048, 0x90000000, data, { verify: 'full' })
  assert.ok(device.uploads.includes(0x20010000))
})

test('flash still fails when the data is really wrong', async () => {
  const device = fakeDevice({ stale: null, broken: true })
  await assert.rejects(flash(device, 2048, 0x90000000, data, { verify: 'full' }), VerifyError)
})

test('flash does not evict when the data reads back right', async () => {
  const device = fakeDevice({ stale: null })
  await flash(device, 2048, 0x90000000, data, { verify: 'sample' })
  assert.ok(!device.uploads.includes(0x20010000))
})
