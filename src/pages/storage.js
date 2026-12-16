import Numworks from 'upsilon.js'
import { speedUpPolling } from '../lib/dfu.js'
import { encodeStorage, fileOf, parseStorage, recordOf, usedSpace, zip } from '../lib/records.js'
import { $, formatSize, saveFile, setStatus, showError } from '../lib/ui.js'

const calculator = new Numworks()

const state = {
  connected: false,
  busy: false,
  storage: null, // { address, size } from the platform info
  records: null, // what the calculator holds, once read
}

function init() {
  $('btn-connect').addEventListener('click', connect)
  $('btn-refresh').addEventListener('click', () => run('Reading the calculator…', read))
  $('btn-zip').addEventListener('click', downloadAll)

  const input = $('file-input')
  input.addEventListener('change', () => {
    // Copy first: clearing the input empties its live FileList.
    upload([...input.files])
    input.value = ''
  })
  const dropzone = $('dropzone')
  dropzone.addEventListener('dragover', (event) => {
    event.preventDefault()
    dropzone.classList.add('active')
  })
  dropzone.addEventListener('dragleave', () => dropzone.classList.remove('active'))
  dropzone.addEventListener('drop', (event) => {
    event.preventDefault()
    dropzone.classList.remove('active')
    upload([...event.dataTransfer.files])
  })

  if (!('usb' in navigator)) {
    $('unsupported').hidden = false
    $('btn-connect').disabled = true
    return
  }
  navigator.usb.addEventListener('disconnect', (event) => calculator.onUnexpectedDisconnect(event, onDisconnected))
  calculator.autoConnect(onConnected)
  render()
}

// ---------------------------------------------------------------------------
// Connection

async function connect() {
  calculator.stopAutoConnect()
  await calculator.detect(onConnected, (error) => {
    calculator.autoConnect(onConnected)
    // The user closed the browser prompt without picking a device.
    if (error?.name !== 'NotFoundError') showError(error, 'status')
  })
}

async function onConnected() {
  calculator.stopAutoConnect()
  const device = calculator.device
  device.logDebug = device.logInfo = device.logProgress = () => {}
  speedUpPolling(device)
  state.connected = true
  setStatus(null, '', 'status')

  await run('Reading the calculator…', async () => {
    const info = await calculator.getPlatformInfo().catch(() => null)
    // Bootloaders and recovery mode have no file storage.
    if (!info?.magik || !info.storage?.size) {
      throw new Error('No file storage found. Turn the calculator on, stay on the home screen, then reconnect it.')
    }
    state.storage = info.storage
    await read()
  })
}

function onDisconnected() {
  Object.assign(state, { connected: false, busy: false, storage: null, records: null })
  setStatus(null, '', 'status')
  calculator.autoConnect(onConnected)
  render()
}

// ---------------------------------------------------------------------------
// Storage

async function read() {
  const { address, size } = state.storage
  // The dump goes 8 bytes past the storage, over its end magic.
  const blob = await calculator.__retrieveStorage(address, size)
  state.records = parseStorage(new Uint8Array(await blob.arrayBuffer()))
  setStatus(null, '', 'status')
}

/** Replace the calculator's files with `records`. Nothing is sent if they don't fit. */
async function write(records) {
  const bytes = encodeStorage(records, state.storage.size)
  await calculator.__flashStorage(state.storage.address, bytes.buffer)
  state.records = records
}

/** Run one calculator operation at a time, showing its progress and errors. */
async function run(message, action) {
  if (state.busy) return
  state.busy = true
  setStatus('info', message, 'status')
  render()
  try {
    await action()
  } catch (error) {
    showError(error, 'status')
  } finally {
    state.busy = false
    render()
  }
}

async function upload(files) {
  if (state.busy || !state.records || !files.length) return
  const bad = files.find((file) => !/.\.[^.]+$/.test(file.name))
  if (bad) return showError(`${bad.name} has no extension: the calculator needs one (script.py).`, 'status')

  const replaced = files.filter((file) => state.records.some((record) => record.name === file.name))
  if (replaced.length && !confirm(`Replace ${replaced.map((file) => file.name).join(', ')} on the calculator?`)) return

  await run('Sending…', async () => {
    const added = await Promise.all(files.map(async (file) => recordOf(file.name, new Uint8Array(await file.arrayBuffer()))))
    const names = new Set(files.map((file) => file.name))
    await write([...state.records.filter((record) => !names.has(record.name)), ...added])
    setStatus('success', `Sent ${files.map((file) => file.name).join(', ')}.`, 'status')
  })
}

async function remove(record) {
  if (!confirm(`Delete ${record.name} from the calculator?`)) return
  await run(`Deleting ${record.name}…`, async () => {
    await write(state.records.filter((other) => other !== record))
    setStatus('success', `Deleted ${record.name}.`, 'status')
  })
}

function downloadAll() {
  const files = state.records.map((record) => ({ name: record.name, data: fileOf(record) }))
  saveFile(new Blob([zip(files)]), 'calculator.zip')
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  const { connected, busy, records, storage } = state
  $('btn-connect').hidden = connected
  $('browser').hidden = !records
  $('btn-refresh').disabled = $('btn-zip').disabled = busy
  $('btn-zip').disabled ||= !records?.length
  $('file-input').disabled = busy
  $('dropzone').classList.toggle('disabled', busy)

  $('panel-title').textContent = !connected
    ? 'Connect your calculator to see its files.'
    : records
      ? `${records.length} file${records.length === 1 ? '' : 's'} on your calculator.`
      : 'Calculator connected.'
  $('device-text').textContent = !connected
    ? 'No calculator connected.'
    : records
      ? `${formatSize(usedSpace(records))} used of ${formatSize(storage.size)}.`
      : ''

  $('files-body').replaceChildren(...(records ?? []).map((record) => renderRow(record, busy)))
}

function renderRow(record, busy) {
  const row = document.createElement('tr')
  const name = document.createElement('td')
  name.textContent = record.name
  const size = document.createElement('td')
  size.textContent = formatSize(fileOf(record).length)

  const actions = document.createElement('td')
  actions.className = 'file-actions'
  const download = button('download', '↓', `Download ${record.name}`, () => saveFile(new Blob([fileOf(record)]), record.name))
  const del = button('remove', '×', `Delete ${record.name}`, () => remove(record))
  del.disabled = busy
  actions.append(download, del)

  row.append(name, size, actions)
  return row
}

function button(className, text, label, onClick) {
  const element = document.createElement('button')
  element.type = 'button'
  element.className = `remove ${className}`
  element.textContent = text
  element.title = label
  element.setAttribute('aria-label', label)
  element.addEventListener('click', onClick)
  return element
}

init()
