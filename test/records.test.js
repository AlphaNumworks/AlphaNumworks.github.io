import assert from 'node:assert/strict'
import { test } from 'node:test'
import { crc32, encodeStorage, fileOf, parseStorage, recordOf, usedSpace, zip } from '../src/lib/records.js'

const bytes = (string) => new TextEncoder().encode(string)

test('storage round-trips records, non-ASCII included', () => {
  const records = [recordOf('café.py', bytes('print("é")\r\n')), recordOf('graph.func', new Uint8Array([0, 1, 2]))]
  const encoded = encodeStorage(records, 1000)
  assert.equal(encoded.length, usedSpace(records))
  // A real dump goes on past the end marker.
  const dump = new Uint8Array(1008)
  dump.set(encoded)
  const parsed = parseStorage(dump)
  assert.deepEqual(parsed, records)
  assert.equal(new TextDecoder().decode(fileOf(parsed[0])), 'print("é")\n')
  assert.deepEqual(fileOf(parsed[1]), new Uint8Array([0, 1, 2]))
})

test('storage refuses what it cannot hold or read', () => {
  assert.throws(() => encodeStorage([recordOf('a.py', new Uint8Array(100))], 50), /Not enough space/)
  assert.throws(() => parseStorage(new Uint8Array(16)), /No file storage/)
  assert.throws(() => parseStorage(new Uint8Array([0xba, 0xdd, 0x0b, 0xee, 0xff, 0x00])), /corrupted/)
})

test('crc32 matches the standard check value', () => {
  assert.equal(crc32(bytes('123456789')), 0xcbf43926)
})

test('zip ends with a directory pointing at its files', () => {
  const archive = zip([{ name: 'a.py', data: bytes('x') }])
  const view = new DataView(archive.buffer)
  assert.equal(view.getUint32(0, true), 0x04034b50)
  const end = archive.length - 22
  assert.equal(view.getUint32(end, true), 0x06054b50)
  assert.equal(view.getUint32(view.getUint32(end + 16, true), true), 0x02014b50)
})
