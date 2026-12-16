// DfuSe writes for NumWorks calculators: faster than webdfu's do_download(),
// and with a read-back check before the calculator is allowed to reboot.
//
// Why it is faster:
// - The NumWorks DFU handler computes the write address from the block number,
//   (wValue - 2) * 2048 + addressPointer (Alpha's
//   ion/src/device/{shared,bootloader}/usb/dfu_interface.cpp, MaxTransferSize
//   = 2048 in both endpoint0.h). So one SET_ADDRESS followed by consecutive
//   blocks is enough, instead of a SET_ADDRESS before every block.
// - The device asks for a 1 ms poll timeout and finishes its work (write or
//   erase) before answering the next request. Browsers clamp chained timers to
//   at least 4 ms, so sleeping only adds latency.

import { trimErased } from './firmware.js'

const SET_ADDRESS = 0x21
const DFU_DNLOAD_IDLE = 5
const DFU_MANIFEST = 7
const DFU_ERROR = 10
const MAX_BLOCK = 0xffff // wValue is 16 bits
// Block addressing above is only valid with the transfer size the firmware
// uses internally. With anything else, fall back to one SET_ADDRESS per block.
const NUMWORKS_TRANSFER_SIZE = 2048
// Longest a single command may keep the device busy (a 64 KB sector erase
// takes well under a second; this only catches a device that stopped answering).
const POLL_DEADLINE_MS = 20_000
const VERIFY_SAMPLES = 32

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const hex = (n) => `0x${n.toString(16)}`

/** Make status polling skip the pointless 1 ms sleeps. Call once per device. */
export function speedUpPolling(device) {
  device.poll_until = async function (predicate) {
    const deadline = performance.now() + POLL_DEADLINE_MS
    let status = await this.getStatus()
    while (!predicate(status.state) && status.state !== DFU_ERROR) {
      if (performance.now() > deadline) {
        throw new Error(`The calculator stopped responding (DFU state ${status.state}).`)
      }
      if (status.pollTimeout > 1) await sleep(status.pollTimeout)
      status = await this.getStatus()
    }
    return status
  }
}

/**
 * True if [start, start + length) is erasable and writable on the device and
 * starts on a sector boundary (otherwise the erase would also wipe the bytes
 * before `start` in that sector).
 *
 * This check is the only barrier on some bootloaders: Omega's DFU writes to any
 * flash address, including its own internal flash, even when the memory map it
 * advertises only shows one slot.
 */
export function isWritableRange(device, start, length) {
  const first = device.getSegment(start)
  if (!first || (start - first.start) % first.sectorSize !== 0) return false
  for (let address = start; address < start + length; ) {
    const segment = device.getSegment(address)
    if (!segment || !segment.erasable || !segment.writable) return false
    address = segment.end
  }
  return true
}

export class VerifyError extends Error {}

/**
 * Erase, write, check, and optionally reboot.
 *
 * @param {object} device         webdfu DFUse device
 * @param {number} transferSize   the device's DFU transfer size
 * @param {number} address        start address (must be on a sector boundary)
 * @param {ArrayBuffer} data      bytes to write
 * @param {object} [options]
 * @param {number}  [options.eraseLength]  bytes to erase from `address` (>= data length)
 * @param {'full'|'sample'|'none'} [options.verify]  read-back check before leaving
 * @param {boolean} [options.leave]        reboot the calculator once written and checked
 * @param {(done: number, total: number) => void} [options.onProgress]
 * @param {(phase: 'erase'|'write'|'verify'|'leave') => void} [options.onPhase]
 *        'leave' is reported right before the reboot command, once everything is checked.
 */
export async function flash(device, transferSize, address, data, options = {}) {
  const {
    eraseLength = data.byteLength,
    verify = 'sample',
    leave = false,
    onProgress = () => {},
    onPhase = () => {},
  } = options
  if (eraseLength < data.byteLength) throw new Error('Erase range is smaller than the data.')

  // Start from a clean state, e.g. after a previous attempt failed half-way.
  await device.abortToIdle()

  onPhase('erase')
  device.logProgress = onProgress
  await device.erase(address, eraseLength)
  device.logProgress = () => {}

  onPhase('write')
  await write(device, transferSize, address, data, onProgress)

  if (verify !== 'none') {
    onPhase('verify')
    await check(device, transferSize, address, data, verify, onProgress)
  }

  if (leave) {
    onPhase('leave')
    // The device resets as soon as it manifests, so transfer errors here are expected.
    try {
      await device.abortToIdle()
      await device.dfuseCommand(SET_ADDRESS, address, 4)
      await device.download(new ArrayBuffer(0), 2)
      await device.poll_until((state) => state === DFU_MANIFEST)
    } catch {
      /* rebooting */
    }
  }
}

async function write(device, transferSize, address, data, onProgress) {
  const blockAddressing = transferSize === NUMWORKS_TRANSFER_SIZE
  let block = MAX_BLOCK + 1 // forces a SET_ADDRESS before the first block
  onProgress(0, data.byteLength)

  for (let sent = 0; sent < data.byteLength; ) {
    if (!blockAddressing || block > MAX_BLOCK) {
      await device.dfuseCommand(SET_ADDRESS, address + sent, 4)
      block = 2
    }

    const chunk = data.slice(sent, sent + transferSize)
    await device.download(chunk, block++)
    const status = await device.poll_until_idle(DFU_DNLOAD_IDLE)
    if (status.status !== 0) {
      throw new Error(`Write failed at ${hex(address + sent)} (DFU state ${status.state}, status ${status.status}).`)
    }

    sent += chunk.byteLength
    onProgress(sent, data.byteLength)
  }
}

/** Read back what was written ('full', or evenly spaced blocks for 'sample'). */
async function check(device, transferSize, address, data, mode, onProgress) {
  const expected = new Uint8Array(data)
  const blockCount = Math.ceil(expected.length / transferSize)
  let blocks
  if (mode === 'full' || blockCount <= VERIFY_SAMPLES) {
    blocks = [...Array(blockCount).keys()]
  } else {
    // First and last blocks, plus evenly spaced ones in between.
    const set = new Set([0, blockCount - 1])
    for (let i = 1; i < VERIFY_SAMPLES - 1; i++) set.add(Math.floor((i * (blockCount - 1)) / (VERIFY_SAMPLES - 1)))
    blocks = [...set].sort((a, b) => a - b)
  }

  // Read contiguous runs of blocks in one upload each.
  const runs = []
  for (const block of blocks) {
    const last = runs.at(-1)
    if (last && last.end === block) last.end++
    else runs.push({ start: block, end: block + 1 })
  }

  const total = blocks.length
  let done = 0
  let evicted = false
  onProgress(0, total)
  for (const run of runs) {
    const offset = run.start * transferSize
    const length = Math.min(run.end * transferSize, expected.length) - offset
    const firstMismatch = async () => {
      const actual = new Uint8Array(await readBytes(device, transferSize, address + offset, length))
      for (let i = 0; i < length; i++) if (actual[i] !== expected[offset + i]) return i
      return -1
    }
    let mismatch = await firstMismatch()
    if (mismatch !== -1 && !evicted) {
      await evictDataCache(device, transferSize)
      evicted = true
      mismatch = await firstMismatch()
    }
    if (mismatch !== -1) {
      throw new VerifyError(
        `Verification failed at ${hex(address + offset + mismatch)}: the calculator did not store the expected data.`,
      )
    }
    done += run.end - run.start
    onProgress(done, total)
  }
}

// The NumWorks DFU answers reads with a memcpy through the Cortex-M7 data cache,
// and the Alpha/Upsilon bootloaders don't invalidate it after writing the external
// flash: lines read before the write (the slot headers their menu shows) come back
// with their old content. Reading 64 KB of SRAM (8× the 8 KB cache) evicts them.
const EVICT_ADDRESS = 0x20010000 // SRAM1, cached (0x20000000–0x2000FFFF is the uncached DTCM)
const EVICT_LENGTH = 0x10000

async function evictDataCache(device, transferSize) {
  await readBytes(device, transferSize, EVICT_ADDRESS, EVICT_LENGTH)
}

// ---------------------------------------------------------------------------
// Reading

// Each slot holds a userland header at +64 KB. When Alpha is built with
// external apps, its m_externalAppsFlashStart field (+0x14) is the 64 KB-aligned
// end of the firmware; otherwise it is 0xFFFFFFFF (as in Upsilon's builds) and
// the end is found by reading 64 KB chunks until two fully erased ones in a row.
const USERLAND_OFFSET = 0x10000
const USERLAND_MAGICS = [0xdec0edfe, 0xdec00df0]
const CHUNK = 0x10000

async function readBytes(device, transferSize, address, length) {
  device.startAddress = address
  return (await device.do_upload(transferSize, length)).arrayBuffer()
}

const isErased = (buffer) => new Uint8Array(buffer).every((byte) => byte === 0xff)

/** Firmware size given by the slot header, or null. */
async function sizeFromHeader(device, transferSize, region) {
  try {
    const header = new DataView(await readBytes(device, transferSize, region.start + USERLAND_OFFSET, 0x18))
    if (header.byteLength < 0x18 || !USERLAND_MAGICS.includes(header.getUint32(0, true))) return null
    const end = header.getUint32(0x14, true)
    const size = end - region.start
    return end % CHUNK === 0 && size > USERLAND_OFFSET && size <= region.size ? size : null
  } catch {
    return null
  }
}

/**
 * Read the part of a region that holds data.
 * @param {{ role: string, start: number, size: number }} region  read whole unless it is a slot
 */
export async function readRegion(device, transferSize, region, onProgress = () => {}) {
  device.logProgress = () => {}
  const isSlot = region.role === 'slotA' || region.role === 'slotB'
  const known = isSlot ? await sizeFromHeader(device, transferSize, region) : region.size
  const limit = known ?? region.size
  const chunks = []
  let erasedRun = 0

  for (let offset = 0; offset < limit; offset += CHUNK) {
    const length = Math.min(CHUNK, limit - offset)
    const chunk = await readBytes(device, transferSize, region.start + offset, length)
    if (chunk.byteLength !== length) throw new Error(`Short read at 0x${(region.start + offset).toString(16)}.`)
    chunks.push(chunk)
    onProgress(offset + length, limit)

    // Without a known size, stop after two erased chunks past the userland header.
    if (known === null && offset > USERLAND_OFFSET) {
      erasedRun = isErased(chunk) ? erasedRun + 1 : 0
      if (erasedRun === 2) break
    }
  }

  const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0))
  let position = 0
  for (const chunk of chunks) {
    all.set(new Uint8Array(chunk), position)
    position += chunk.byteLength
  }
  return trimErased(all.buffer)
}
