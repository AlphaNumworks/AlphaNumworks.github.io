// Firmware file handling: turns user-provided files (.bin, .dfu, .tgz/.tar)
// into a flat list of images, each with a role and a flash address.

/** Where each role is written on the calculator. The N0110 and N0115 share the same layout. */
export const ROLES = {
  bootloader: { label: 'Bootloader', address: 0x08000000 },
  slotA: { label: 'Slot A', address: 0x90000000 },
  slotB: { label: 'Slot B', address: 0x90400000 },
  internal: { label: 'Firmware (N0100)', address: 0x08000000 },
  ignore: { label: 'Ignore', address: null },
}

// A model in a file or folder name: "epsilon.A.n0115.bin", "n0115/bootloader.bin".
const MODEL_IN_NAME = /(?:^|[^a-z0-9])n01(00|10|15|20)(?![0-9])/
// FCC ID compiled into N0110 firmwares (Epsilon, Upsilon, Omega, Alpha). N0115
// builds return "NA" instead, so a slot holding this string is an N0110 build.
const N0110_FCC_ID = '2ALWP-N0110'

const INTERNAL_START = 0x08000000
const INTERNAL_END = 0x08100000 // 1 MB covers both N0100 (1 MB) and N0110 (64 KB)
const SLOT_A_START = 0x90000000
const SLOT_B_START = 0x90400000
const EXTERNAL_END = 0x90800000

let nextId = 1

/**
 * @typedef {Object} Image
 * @property {number} id
 * @property {string} name          Display name
 * @property {ArrayBuffer} data
 * @property {keyof ROLES} role
 * @property {keyof ROLES} detectedRole  Role guessed when the file was loaded
 * @property {'0100'|'0110'|'0115'|'0120'|null} model  Model the image is built
 *                                  for, when its name or content tells
 * @property {number|null} fixedAddress  Set for images extracted from a .dfu
 * @property {number} eraseLength   Length of the original file. Trailing 0xFF
 *                                  bytes are not sent, but this whole range is
 *                                  still erased, so the result is identical.
 */

/** Effective flash address of an image. */
export function addressOf(image) {
  return image.fixedAddress ?? ROLES[image.role].address
}

/**
 * Guess an image role from its file name. Handles Alpha/Upsilon names
 * (epsilon.onboarding.A.bin) and Omega release names (epsilon.A.n0110.bin).
 */
export function guessRole(fileName) {
  const name = fileName.split('/').pop().toLowerCase()
  if (name.endsWith('.sha256') || !name.endsWith('.bin')) return 'ignore'
  if (name.includes('flasher')) return 'ignore'
  if (/n0120/.test(name)) return 'ignore' // model Alpha doesn't support
  const base = name.replace(/[._-]n01(00|10|15)(?=\.bin$)/, '') // drop a ".n0110" / ".n0115" suffix
  if (base.includes('bootloader')) return 'bootloader'
  if (/(^|[._-])a\.bin$/.test(base)) return 'slotA'
  if (/(^|[._-])b\.bin$/.test(base)) return 'slotB'
  if (base.includes('internal')) return 'internal'
  return 'ignore'
}

/**
 * Model an image is built for, or null when nothing tells. The N0110 FCC ID
 * in a slot wins over the file name; a bootloader has no such marker (the
 * N0110 and N0115 ones only differ in code), so only its name tells.
 * @param {string} fileName  Full path, folders included (tar entries)
 */
export function detectModel(fileName, data) {
  const bytes = new Uint8Array(data)
  // A 64 KB image is a bootloader or a tiny file: no FCC ID to look for.
  if (bytes.length > 0x10000 && new TextDecoder('latin1').decode(bytes).includes(N0110_FCC_ID)) return '0110'
  const match = fileName.toLowerCase().match(MODEL_IN_NAME)
  return match ? `01${match[1]}` : null
}

/** Guess a role from a flash address (used for .dfu elements). */
function roleForAddress(address, fileName) {
  if (address >= INTERNAL_START && address < INTERNAL_END) {
    return fileName.toLowerCase().includes('bootloader') ? 'bootloader' : 'internal'
  }
  if (address >= SLOT_A_START && address < SLOT_B_START) return 'slotA'
  if (address >= SLOT_B_START && address < EXTERNAL_END) return 'slotB'
  return 'ignore'
}

/**
 * Read any supported file and return the images it contains.
 * @param {File} file
 * @returns {Promise<Image[]>}
 */
export async function readFirmwareFile(file) {
  const name = file.name.toLowerCase()

  if (name.endsWith('.tgz') || name.endsWith('.tar.gz')) {
    const tar = await gunzip(file)
    return expandTar(tar, file.name)
  }
  if (name.endsWith('.tar')) {
    return expandTar(await file.arrayBuffer(), file.name)
  }
  if (name.endsWith('.dfu')) {
    return parseDfu(await file.arrayBuffer(), file.name)
  }

  return [makeImage(file.name, await file.arrayBuffer())]
}

function makeImage(name, data, role = guessRole(name), fixedAddress = null, model = detectModel(name, data)) {
  return {
    id: nextId++,
    name,
    data: trimErased(data),
    eraseLength: data.byteLength,
    role,
    detectedRole: role,
    model,
    fixedAddress,
  }
}

/**
 * Drop trailing 0xFF bytes (erased flash). Writing them is pointless and slow:
 * a full 4 MB slot dump shrinks to the size of the firmware it contains.
 * The result keeps a 4-byte aligned length.
 */
export function trimErased(buffer) {
  const bytes = new Uint8Array(buffer)
  let end = bytes.length
  while (end > 0 && bytes[end - 1] === 0xff) end--
  end = Math.max(4, Math.ceil(end / 4) * 4)
  return end >= bytes.length ? buffer : buffer.slice(0, end)
}

// ---------------------------------------------------------------------------
// Validation: refuse anything that doesn't look like what its role expects.
// Offsets checked against real Upsilon builds (same layout as Alpha).

const SLOT_SIZE = 0x400000
const KERNEL_MAGIC = 0xdec00df0 // kernel header at +0x08 of a slot image
const USERLAND_MAGICS = [0xdec0edfe, 0xdec00df0] // userland header at +0x10000
const OMEGA_MAGIC = 0xefbeadde
const UPSILON_MAGIC = 0x55707369
const SRAM_START = 0x20000000
const SRAM_END = 0x20040000

/**
 * Check an image against the role it will be written as.
 * @returns {{ error?: string, warning?: string }}
 */
export function validateImage(image) {
  const view = new DataView(image.data)
  const u32 = (offset) => (offset + 4 <= view.byteLength ? view.getUint32(offset, true) : null)
  const text = (offset, length) =>
    new TextDecoder('latin1').decode(new Uint8Array(image.data, offset, Math.max(0, Math.min(length, view.byteLength - offset)))).replace(/\0.*$/s, '')
  const hex = (n) => `0x${n.toString(16)}`
  const address = addressOf(image)
  const role = image.role
  const expected = ROLES[role]?.address

  if (expected === null || expected === undefined) return { error: 'This file is not used.' }
  if (address !== expected) {
    return { error: `must start at ${hex(expected)} but starts at ${hex(address)}.` }
  }

  if (role === 'slotA' || role === 'slotB') {
    if (image.eraseLength > SLOT_SIZE) return { error: 'is larger than a slot (4 MB): it would overwrite the next slot.' }
    if (u32(0x08) !== KERNEL_MAGIC || !USERLAND_MAGICS.includes(u32(0x10000))) {
      return { error: 'is not a slot firmware (no kernel or userland header).' }
    }
    // The reset handler of the vector table (at +0x24) points inside the slot the firmware was built for.
    const reset = ((u32(0x24) ?? 0) & ~1) >>> 0
    const inSlot = (base) => reset >= base && reset < base + SLOT_SIZE
    if (!inSlot(expected)) {
      const other = role === 'slotA' ? 'B' : 'A'
      const otherBase = role === 'slotA' ? ROLES.slotB.address : ROLES.slotA.address
      return {
        error: inSlot(otherBase)
          ? `is built for slot ${other}, not slot ${role.slice(-1)}.`
          : 'is not a firmware built for this slot.',
      }
    }
    const header = 0x10000
    const isOmega = u32(header + 0x28) === OMEGA_MAGIC && u32(header + 0x4c) === OMEGA_MAGIC
    const isUpsilon = u32(header + 0x50) === UPSILON_MAGIC
    if (!isOmega && !isUpsilon) {
      return {
        warning:
          `contains the official firmware (Epsilon ${text(header + 4, 8) || '?'}), not Alpha. ` +
          'Recent official versions can lock your calculator.',
      }
    }
    return {}
  }

  // Internal flash images start with a Cortex-M vector table: stack pointer, reset handler.
  const sp = u32(0x00) ?? 0
  const reset = ((u32(0x04) ?? 0) & ~1) >>> 0
  const validStack = sp > SRAM_START && sp <= SRAM_END

  if (role === 'bootloader') {
    if (image.eraseLength > 0x10000) return { error: 'is larger than the internal flash of the N0110 and N0115 (64 KB).' }
    // The bootloader runs from the ITCM alias of internal flash (0x00200000).
    if (!validStack || reset < 0x00200000 || reset >= 0x00210000) return { error: 'is not a bootloader.' }
    // Never write another bootloader (e.g. the official one): it could lock the calculator.
    const strings = new TextDecoder('latin1').decode(new Uint8Array(image.data))
    const isUpsilon = strings.includes('Flash Bootloader') && /Upsilon|Alpha/.test(strings)
    const isOmega = strings.includes('USB Flash Mode') && strings.includes('getomega.dev')
    if (!isUpsilon && !isOmega) {
      return {
        error: 'is not an Alpha, Upsilon or Omega bootloader. Installing another bootloader could lock your calculator.',
      }
    }
    return {}
  }

  if (role === 'internal') {
    if (image.eraseLength > 0x100000) return { error: 'is larger than the N0100 flash (1 MB).' }
    if (!validStack || reset < 0x08000000 || reset >= 0x08100000) return { error: 'is not an N0100 firmware.' }
    return {}
  }

  return { error: 'has an unknown role.' }
}

async function expandTar(buffer, archiveName) {
  // Binpack entries ("binpack/bootloader.bin") don't name the model, but the
  // archive does ("binpack-n0115-bootloader-1a2b3c4.tgz").
  const archiveModel = detectModel(archiveName, new ArrayBuffer(0))
  const images = []
  for (const entry of untar(buffer)) {
    if (entry.name.toLowerCase().endsWith('.sha256')) continue
    for (const image of await readFirmwareFile(new File([entry.data], entry.name))) {
      image.model ??= archiveModel
      images.push(image)
    }
  }
  return images
}

// ---------------------------------------------------------------------------
// gzip / tar

async function gunzip(blob) {
  const stream = blob.stream().pipeThrough(new DecompressionStream('gzip'))
  return new Response(stream).arrayBuffer()
}

/** Minimal ustar reader: yields regular files only. */
function* untar(buffer) {
  const bytes = new Uint8Array(buffer)
  const decoder = new TextDecoder()
  const str = (offset, length) =>
    decoder.decode(bytes.subarray(offset, offset + length)).replace(/\0.*$/s, '')

  let offset = 0
  while (offset + 512 <= bytes.length) {
    const name = str(offset, 100)
    if (!name) break // two empty blocks mark the end of the archive

    const size = parseInt(str(offset + 124, 12).trim() || '0', 8)
    const type = String.fromCharCode(bytes[offset + 156] || 0x30)
    const prefix = str(offset + 345, 155)
    const dataStart = offset + 512

    if (type === '0' || type === '\0') {
      yield {
        name: prefix ? `${prefix}/${name}` : name,
        data: buffer.slice(dataStart, dataStart + size),
      }
    }
    offset = dataStart + Math.ceil(size / 512) * 512
  }
}

// ---------------------------------------------------------------------------
// DfuSe (.dfu) — see ST UM0391. Each element keeps its own address.

function parseDfu(buffer, fileName) {
  const view = new DataView(buffer)
  const decoder = new TextDecoder()
  const text = (offset, length) => decoder.decode(new Uint8Array(buffer, offset, length))

  if (text(0, 5) !== 'DfuSe') throw new Error(`${fileName}: not a DfuSe file`)
  if (view.getUint8(5) !== 1) throw new Error(`${fileName}: unsupported DfuSe version`)

  const targetCount = view.getUint8(10)
  const images = []
  let offset = 11

  for (let t = 0; t < targetCount; t++) {
    if (text(offset, 6) !== 'Target') throw new Error(`${fileName}: corrupted target prefix`)
    const elementCount = view.getUint32(offset + 270, true)
    offset += 274

    for (let e = 0; e < elementCount; e++) {
      const address = view.getUint32(offset, true)
      const size = view.getUint32(offset + 4, true)
      const data = buffer.slice(offset + 8, offset + 8 + size)
      offset += 8 + size

      const label = `${fileName} @ 0x${address.toString(16)}`
      images.push(makeImage(label, data, roleForAddress(address, fileName), address))
    }
  }
  return images
}

// ---------------------------------------------------------------------------
// Username

// The Omega header of a firmware holds a 16-byte, NUL-terminated username,
// between two Omega magics (0x14 bytes before it, 0x10 bytes after it). It sits
// in the userland header of a slot (+64 KB) and in the N0100 platform info,
// right after the vector table. See ion/src/device/*/platform_info.cpp.
const USERNAME_OFFSETS = { slotA: 0x1003c, slotB: 0x1003c, internal: 0x1f8 }
export const USERNAME_LENGTH = 15

/**
 * Copy of `image` with `username` written in its Omega header, or null when the
 * image has no such header (e.g. the official firmware).
 */
export function withUsername(image, username) {
  if (!/^[\x20-\x7e]*$/.test(username) || username.length > USERNAME_LENGTH) {
    throw new Error(`The name must be at most ${USERNAME_LENGTH} letters, digits or symbols, without accents.`)
  }
  const at = USERNAME_OFFSETS[image.role]
  const view = new DataView(image.data)
  if (at === undefined || at + 0x14 > view.byteLength) return null
  if (view.getUint32(at - 0x14, true) !== OMEGA_MAGIC || view.getUint32(at + 0x10, true) !== OMEGA_MAGIC) return null

  const data = image.data.slice(0)
  const field = new Uint8Array(data, at, 16)
  field.fill(0)
  field.set(new TextEncoder().encode(username))
  return { ...image, data }
}

// ---------------------------------------------------------------------------
// Official builds, published in the AlphaNumworks/Alpha-Binaries repository.
// Its GitHub Pages site shares the origin of this one: no CORS needed.

const BINARIES_URL = 'https://alphanumworks.github.io/Alpha-Binaries/'

/**
 * Each channel ("release" | "dev") has its own <channel>/manifest.json, written
 * by the Alpha CI. Paths are relative to the manifest:
 * {
 *   "version": "1543f81",
 *   "n0110": { "bootloader": "n0110/bootloader/bootloader.bin",
 *              "slotA": "n0110/slots/epsilon.onboarding.A.bin",
 *              "slotB": "n0110/slots/epsilon.onboarding.B.bin" },
 *   "n0115": { …same keys as "n0110"… },
 *   "n0100": { "internal": "n0100/firmware/epsilon.onboarding.en.internal.bin",
 *              "languages": { "en": "…", "fr": "…" } },
 *   "themes": { "omega_dark": { "n0110": { …same keys as "n0110"… } } }
 * }
 * "languages" and "themes" are optional. The default theme is the top level one.
 * Every file may have a sibling "<file>.sha256" that is checked if present.
 * Each model is optional: the installer only offers the ones listed.
 * @returns the manifest, with `base` set to its URL, or null
 */
export async function loadManifest(channel) {
  const url = `${BINARIES_URL}${channel}/manifest.json`
  try {
    const response = await fetch(url, { cache: 'no-cache' })
    if (!response.ok) return null
    return { ...(await response.json()), base: url }
  } catch {
    return null
  }
}

/** Themes of the manifest built for a model, besides the default one. */
export const themesOf = (manifest, model) =>
  Object.keys(manifest?.themes ?? {}).filter((theme) => manifest.themes[theme][model])

/** Languages of the manifest for a model (only the N0100 has one build per language). */
export const languagesOf = (manifest, model) => Object.keys(manifest?.[model]?.languages ?? {})

/**
 * Files of a model, by role, for the chosen build. A theme or language the
 * manifest doesn't have gives the default build.
 * @param {{ theme?: string, language?: string }} choice
 */
export function officialFiles(manifest, model, { theme, language } = {}) {
  const files = manifest?.themes?.[theme]?.[model] ?? manifest?.[model]
  const internal = files?.languages?.[language]
  return internal ? { ...files, internal } : files
}

/**
 * Download the official images of a model ("n0100" | "n0110" | "n0115").
 * @param {string[]} roles  Only these files (those the manifest lists)
 * @param {{ theme?: string, language?: string }} choice  See officialFiles()
 */
export async function downloadOfficial(manifest, model, roles, choice) {
  const files = officialFiles(manifest, model, choice)
  if (!files) throw new Error(`No official build for ${model.toUpperCase()}`)

  const images = []
  for (const role of roles.filter((role) => files[role])) {
    const path = files[role]
    const url = new URL(path, manifest.base).href
    const response = await fetch(url)
    if (!response.ok) throw new Error(`Download failed: ${url} (${response.status})`)
    const data = await response.arrayBuffer()
    await verifyChecksum(url, data)
    // The manifest key says which model the files are for. The content check
    // still runs: an N0110 slot listed under "n0115" by mistake is caught.
    const detected = detectModel(path, data)
    images.push(makeImage(path.split('/').pop(), data, role, null, detected === '0110' ? '0110' : model.slice(1)))
  }
  return images
}

async function verifyChecksum(url, data) {
  const response = await fetch(`${url}.sha256`)
  if (!response.ok) return // checksum is optional
  const expected = (await response.text()).trim().slice(0, 64).toLowerCase()
  const digest = await crypto.subtle.digest('SHA-256', data)
  const actual = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('')
  if (actual !== expected) throw new Error(`Checksum mismatch for ${url}`)
}
