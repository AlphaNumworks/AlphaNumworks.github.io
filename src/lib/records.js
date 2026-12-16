// The calculator's file storage (Epsilon's Ion::Storage), and a zip writer for it.
// upsilon.js has a codec too, but it decodes text byte by byte and re-encodes it
// as UTF-8: non-ASCII names and scripts would be mangled on every write.

const MAGIC = [0xba, 0xdd, 0x0b, 0xee]
const utf8 = new TextEncoder()
const text = new TextDecoder()

/**
 * Records of a storage dump.
 * @param {Uint8Array} bytes
 * @returns {{ name: string, data: Uint8Array }[]}  name with its extension
 */
export function parseStorage(bytes) {
  if (MAGIC.some((byte, i) => bytes[i] !== byte)) throw new Error('No file storage found on the calculator.')
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const records = []
  let offset = 4
  while (offset + 2 <= bytes.length) {
    const size = view.getUint16(offset, true)
    if (size === 0) return records
    const nameEnd = bytes.indexOf(0, offset + 2)
    if (size < 3 || offset + size > bytes.length || nameEnd < 0 || nameEnd >= offset + size) break
    records.push({ name: text.decode(bytes.subarray(offset + 2, nameEnd)), data: bytes.slice(nameEnd + 1, offset + size) })
    offset += size
  }
  throw new Error('The file storage looks corrupted: nothing was changed.')
}

/**
 * Storage bytes holding `records`.
 * @param {number} capacity  storage size given by the platform info
 */
export function encodeStorage(records, capacity) {
  const parts = [new Uint8Array(MAGIC)]
  let length = 4 + 2 // magic and end marker
  for (const { name, data } of records) {
    const size = 2 + utf8.encode(name).length + 1 + data.length
    if (size > 0xffff) throw new Error(`${name} is too big for the calculator.`)
    const record = new Uint8Array(size)
    new DataView(record.buffer).setUint16(0, size, true)
    utf8.encodeInto(name, record.subarray(2))
    record.set(data, size - data.length)
    parts.push(record)
    length += size
  }
  if (length > capacity) throw new Error('Not enough space on the calculator.')
  return concat([...parts, new Uint8Array(2)])
}

/** Bytes used in the storage. */
export function usedSpace(records) {
  return encodeStorage(records, Infinity).length
}

// A Python record is one "auto import" byte, then the script, then a NUL.

/** Contents of the file a record is downloaded as. */
export function fileOf({ name, data }) {
  if (!name.endsWith('.py')) return data
  const end = data.indexOf(0, 1)
  return data.subarray(1, end < 0 ? data.length : end)
}

/** Record for an uploaded file. */
export function recordOf(name, bytes) {
  if (!name.endsWith('.py')) return { name, data: bytes }
  // The calculator's editor shows \r as a glyph: keep plain \n line endings.
  const script = utf8.encode(text.decode(bytes).replace(/\r\n?/g, '\n'))
  return { name, data: concat([new Uint8Array([1]), script, new Uint8Array(1)]) }
}

// ---------------------------------------------------------------------------
// Zip, stored without compression: scripts are tiny.

const CRC_TABLE = Array.from({ length: 256 }, (_, n) => {
  for (let k = 0; k < 8; k++) n = n & 1 ? 0xedb88320 ^ (n >>> 1) : n >>> 1
  return n >>> 0
})

export function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) crc = CRC_TABLE[(crc ^ byte) & 0xff] ^ (crc >>> 8)
  return (crc ^ 0xffffffff) >>> 0
}

/** @param {{ name: string, data: Uint8Array }[]} files */
export function zip(files) {
  const locals = []
  const centrals = []
  let offset = 0
  for (const { name, data } of files) {
    const nameBytes = utf8.encode(name)
    // Fields shared by the local and the central header, from "version needed" to the name length.
    const common = new Uint8Array(26)
    const view = new DataView(common.buffer)
    view.setUint16(0, 20, true) // version needed
    view.setUint16(2, 0x0800, true) // flags: UTF-8 names
    view.setUint16(8, 0x21, true) // date: 1980-01-01
    view.setUint32(10, crc32(data), true)
    view.setUint32(14, data.length, true)
    view.setUint32(18, data.length, true)
    view.setUint16(22, nameBytes.length, true)
    const local = concat([u32(0x04034b50), common, nameBytes, data])
    const central = concat([u32(0x02014b50), new Uint8Array([20, 0]), common, new Uint8Array(10), u32(offset), nameBytes])
    locals.push(local)
    centrals.push(central)
    offset += local.length
  }
  const directory = concat(centrals)
  const end = new Uint8Array(22)
  const view = new DataView(end.buffer)
  view.setUint32(0, 0x06054b50, true)
  view.setUint16(8, files.length, true)
  view.setUint16(10, files.length, true)
  view.setUint32(12, directory.length, true)
  view.setUint32(16, offset, true)
  return concat([...locals, directory, end])
}

function u32(value) {
  const bytes = new Uint8Array(4)
  new DataView(bytes.buffer).setUint32(0, value, true)
  return bytes
}

function concat(parts) {
  const out = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0))
  let at = 0
  for (const part of parts) {
    out.set(part, at)
    at += part.length
  }
  return out
}
