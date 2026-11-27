import Numworks from 'upsilon.js'
import { flash, isWritableRange, readRegion, speedUpPolling } from './dfu.js'
import {
  ROLES,
  addressOf,
  downloadOfficial,
  loadManifest,
  readFirmwareFile,
  validateImage,
} from './firmware.js'

const $ = (id) => document.getElementById(id)

const INTERNAL_FLASH = 0x08000000
const MODEL_NAMES = { '0100': 'N0100', '0110': 'N0110', '0115': 'N0115', '0120': 'N0120' }

// Regions that can be dumped, per model.
const DUMPS = {
  '0110': [
    { key: 'A', label: 'Dump slot A', start: 0x90000000, size: 0x400000, suffix: 'A' },
    { key: 'B', label: 'Dump slot B', start: 0x90400000, size: 0x400000, suffix: 'B' },
  ],
  '0100': [{ key: 'internal', label: 'Dump firmware', start: 0x08000000, size: 0x100000, suffix: 'internal' }],
}

// Each section of the page has its own buttons, hint, progress bar and status.
const SECTIONS = ['auto', 'custom', 'dump']
const ui = (section) => ({
  actions: $(`${section}-actions`),
  hint: $(`${section}-hint`),
  progress: $(`${section}-progress`),
  bar: $(`${section}-progress-bar`),
  status: `${section}-status`,
})

const calculator = new Numworks()

const state = {
  connected: false,
  model: null, // "0100" | "0110" | "0115" | "0120" | "????"
  internalAvailable: false,
  slots: { slotA: false, slotB: false }, // which slots the current USB mode exposes
  osLabel: '',
  busy: false,
  rebooting: null, // section that started an install ending with a reboot
  manifest: null,
  images: [],
}

// ---------------------------------------------------------------------------
// Setup

async function init() {
  bindUi()
  state.manifest = await loadManifest()

  if (!('usb' in navigator)) {
    $('unsupported').hidden = false
    $('btn-connect').disabled = true
    render()
    return
  }

  navigator.usb.addEventListener('disconnect', (event) => {
    calculator.onUnexpectedDisconnect(event, onDisconnected)
  })
  calculator.autoConnect(onConnected)
  render()
}

function bindUi() {
  $('btn-connect').addEventListener('click', connect)

  const input = $('file-input')
  input.addEventListener('change', () => {
    // Copy first: clearing the input empties its live FileList while addFiles() awaits.
    addFiles([...input.files])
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
    addFiles([...event.dataTransfer.files])
  })
}

// ---------------------------------------------------------------------------
// Connection

async function connect() {
  calculator.stopAutoConnect()
  await calculator.detect(onConnected, (error) => {
    calculator.autoConnect(onConnected)
    // The user closed the browser prompt without picking a device.
    if (error?.name === 'NotFoundError') return
    showError(error, 'auto-status')
  })
}

async function onConnected() {
  calculator.stopAutoConnect()
  const device = calculator.device
  device.logDebug = () => {}
  device.logInfo = () => {}
  speedUpPolling(device)

  state.connected = true
  state.model = device.memoryInfo ? calculator.getModel() : '????'
  const exposes = (address) => Boolean(device.memoryInfo && device.getSegment(address))
  state.internalAvailable = exposes(INTERNAL_FLASH)
  state.slots = { slotA: exposes(ROLES.slotA.address), slotB: exposes(ROLES.slotB.address) }
  // The Omega bootloader can expose a single slot (USB Flash Mode "Slot A" or
  // "Slot B"): with only 4 MB of external flash, upsilon.js can't name the model.
  if (state.model === '????' && !state.internalAvailable && (state.slots.slotA || state.slots.slotB)) {
    state.model = '0110'
  }
  state.osLabel = ''
  clearStatuses()

  // Reading platform info talks to the device: block other actions meanwhile,
  // otherwise its SET_ADDRESS commands could interleave with a write.
  state.busy = true
  render()
  try {
    state.osLabel = describeOs(await calculator.getPlatformInfo())
  } catch {
    // Not fatal: some firmwares/bootloaders don't expose platform info.
  } finally {
    state.busy = false
  }
  render()
}

function onDisconnected() {
  const rebootedFrom = state.rebooting
  state.connected = false
  state.model = null
  state.rebooting = null

  if (rebootedFrom) {
    ui(rebootedFrom).progress.hidden = true
    setStatus('success', 'Done! Alpha is installed and your calculator is restarting.', ui(rebootedFrom).status)
  } else if (!state.busy) {
    clearStatuses()
  }

  calculator.autoConnect(onConnected)
  render()
}

function describeOs(info) {
  if (!info || info.magik === false) return ''
  let label = ''
  if (info.upsilon?.installed) label = `Upsilon ${info.upsilon.version}`
  else if (info.omega?.installed) label = `Omega ${info.omega.version}`
  else if (info.version) label = `Epsilon ${info.version}`
  if (info.slot?.name) label += ` · slot ${info.slot.name}`
  return label
}

// ---------------------------------------------------------------------------
// Custom files

async function addFiles(fileList) {
  for (const file of fileList) {
    try {
      state.images.push(...(await readFirmwareFile(file)))
    } catch (error) {
      showError(error, 'custom-status')
    }
  }
  render()
}

function removeImage(id) {
  state.images = state.images.filter((image) => image.id !== id)
  render()
}

// ---------------------------------------------------------------------------
// Install

/** Targets offered for the connected model. */
function targetsForModel() {
  return state.model === '0100'
    ? [{ role: 'internal', label: 'Install Alpha' }]
    : [
        { role: 'slotA', label: 'Install slot A' },
        { role: 'slotB', label: 'Install slot B' },
      ]
}

const officialModel = () => (state.model === '0100' ? 'n0100' : 'n0110')

/**
 * Build and check the list of writes for a target ("slotA" | "slotB" | "internal").
 * @returns {{ writes: object[], warnings: string[] }}
 */
function buildPlan(images, target) {
  const allowed = state.model === '0100' ? ['internal'] : ['slotA', 'slotB']
  if (!allowed.includes(target)) throw new Error(`${ROLES[target].label} does not apply to this calculator.`)

  const writes = images.filter((image) => image.role === target)
  if (writes.length === 0) throw new Error(`No file selected for ${ROLES[target].label}.`)
  if (writes.length > 1) throw new Error(`Several files are selected for ${ROLES[target].label}: keep only one.`)

  // On N0110, the bootloader goes in internal flash. It is written last, only
  // once the slot is written and checked, and the calculator reboots after it.
  if (target !== 'internal' && state.internalAvailable) {
    const bootloaders = images.filter((image) => image.role === 'bootloader')
    if (bootloaders.length > 1) throw new Error('Several bootloader files are selected: keep only one.')
    writes.push(...bootloaders)
  }

  const device = calculator.device
  const warnings = []
  for (const image of writes) {
    const { error, warning } = validateImage(image)
    if (error) throw new Error(`${image.name} ${error}`)
    if (warning) warnings.push(`${image.name} ${warning}`)

    const start = addressOf(image)
    if (!isWritableRange(device, start, image.eraseLength)) {
      const end = start + image.eraseLength - 1
      throw new Error(
        `The calculator does not allow writing 0x${start.toString(16)}–0x${end.toString(16)}. ` +
          'Check the connection mode: Installer → Slots on the Alpha/Upsilon bootloader, or the USB Flash Mode on the Omega bootloader.',
      )
    }
  }
  return { writes, warnings }
}

/** @param {'auto'|'custom'} section  'auto' installs the official build, 'custom' the user's files. */
async function install(target, section) {
  if (state.busy || !state.connected) return
  state.busy = true
  render()

  const { progress, bar, status } = ui(section)
  const device = calculator.device
  progress.hidden = false
  bar.style.width = '0%'
  const onProgress = (done, total) => {
    bar.style.width = `${Math.min(100, (done / total) * 100)}%`
  }
  let current = null

  try {
    let images = state.images
    if (section === 'auto') {
      setStatus('info', 'Downloading Alpha…', status)
      images = await downloadOfficial(state.manifest, officialModel())
    }

    const { writes, warnings } = buildPlan(images, target)
    if (warnings.length && !window.confirm(`${warnings.join('\n\n')}\n\nInstall anyway?`)) {
      progress.hidden = true
      setStatus(null, '', status)
      return
    }

    const rebootsAtEnd = addressOf(writes.at(-1)) === INTERNAL_FLASH
    const startedAt = performance.now()
    const labels = { erase: 'Erasing', write: 'Writing', verify: 'Checking', leave: 'Restarting after' }

    for (const [index, image] of writes.entries()) {
      current = image
      const leave = index === writes.length - 1 && rebootsAtEnd
      const step = `${image.name} (${index + 1}/${writes.length}, ${formatSize(image.data.byteLength)})`
      await flash(device, calculator.transferSize, addressOf(image), image.data, {
        eraseLength: image.eraseLength,
        // The bootloader is small and critical: check all of it before rebooting.
        verify: image.role === 'bootloader' ? 'full' : 'sample',
        leave,
        onProgress,
        onPhase: (phase) => {
          // Set before the reboot command: the disconnect event can arrive before flash() returns.
          if (phase === 'leave') state.rebooting = section
          bar.style.width = '0%'
          setStatus('info', `${labels[phase]} ${step}…`, status)
        },
      })
    }
    current = null
    const total = writes.reduce((sum, image) => sum + image.data.byteLength, 0)
    const timing = formatTiming(total, performance.now() - startedAt)

    if (rebootsAtEnd) {
      // onDisconnected() clears `rebooting` and shows the success message.
      if (state.rebooting) {
        setStatus('info', `Written and checked (${timing}). Waiting for the calculator to restart… (press RESET if nothing happens)`, status)
      }
    } else {
      progress.hidden = true
      setStatus(
        'success',
        `Done, written and checked (${timing}). Press the RESET button on the back of your calculator to start Alpha.`,
        status,
      )
    }
  } catch (error) {
    state.rebooting = null
    progress.hidden = true
    if (current?.role === 'bootloader') {
      // The internal flash may be half written: rebooting now would start a broken bootloader.
      showError(
        `${messageOf(error)} The bootloader is not fully written: do NOT reset or unplug the calculator, and press Install again.`,
        status,
      )
    } else if (current) {
      showError(`${messageOf(error)} Nothing else was changed. Press Install to try again.`, status)
    } else {
      showError(error, status)
    }
  } finally {
    state.busy = false
    render()
  }
}

// ---------------------------------------------------------------------------
// Dump

/** Read a slot (or the N0100 firmware) and save it as a .bin file. */
async function dump(region) {
  if (state.busy || !state.connected) return
  const { progress, bar, status } = ui('dump')
  const device = calculator.device
  const end = region.start + region.size - 1
  if (!device.getSegment(region.start) || !device.getSegment(end)) {
    showError(`This calculator does not expose 0x${region.start.toString(16)}–0x${end.toString(16)} for reading.`, status)
    return
  }

  state.busy = true
  render()
  progress.hidden = false
  bar.style.width = '0%'
  const startedAt = performance.now()

  try {
    setStatus('info', 'Reading the calculator… (USB reads top out around 60 KB/s)', status)
    const data = await readRegion(device, calculator.transferSize, region, (done, total) => {
      bar.style.width = `${Math.min(100, (done / total) * 100)}%`
      setStatus('info', `Reading… ${formatSize(done)}`, status)
    })

    // Only save something the installer would accept back.
    const role = region.key === 'internal' ? 'internal' : `slot${region.key}`
    const { error } = validateImage({ name: 'dump', data, eraseLength: data.byteLength, role, fixedAddress: null })
    if (error) {
      const where = region.key === 'internal' ? 'The calculator' : `Slot ${region.key}`
      throw new Error(`${where} does not contain a firmware that can be reinstalled (${error}). Nothing was saved.`)
    }

    // Named so the file is recognised again when added to "Install your own files".
    const date = new Date().toISOString().slice(0, 10)
    const model = (MODEL_NAMES[state.model] ?? 'numworks').toLowerCase()
    const fileName = `${model}-dump-${date}.${region.suffix}.bin`
    saveFile(new Blob([data]), fileName)
    const timing = formatTiming(data.byteLength, performance.now() - startedAt)
    setStatus('success', `Saved ${fileName} (${formatSize(data.byteLength)}, ${timing}).`, status)
  } catch (error) {
    showError(error, status)
  } finally {
    progress.hidden = true
    state.busy = false
    render()
  }
}

function saveFile(blob, fileName) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  renderDevice()
  renderFiles()
  renderInstall('auto')
  renderInstall('custom')
  renderDump()
}

function renderDevice() {
  const title = $('panel-title')
  const info = $('device-text')
  const button = $('btn-connect')

  if (!state.connected) {
    title.textContent = 'Connect your calculator to install Alpha.'
    info.textContent = 'No calculator connected.'
    button.textContent = 'Connect'
    button.disabled = !('usb' in navigator)
    return
  }

  title.textContent = state.model === '0100' ? 'Install Alpha on your N0100.' : 'Choose a slot to install Alpha.'
  const parts = [`Model: ${MODEL_NAMES[state.model] ?? 'unknown'}`]
  if (state.osLabel) parts.push(state.osLabel)
  if (state.model === '0110') parts.push(`Access: ${slotAccessLabel()}`)
  info.textContent = parts.join(' | ')
  button.textContent = 'Connected'
  button.disabled = true
}

function renderFiles() {
  const table = $('files')
  const body = $('files-body')
  table.hidden = state.images.length === 0
  body.replaceChildren(
    ...state.images.map((image) => {
      const row = document.createElement('tr')

      const name = document.createElement('td')
      name.textContent = image.name

      const size = document.createElement('td')
      size.textContent = formatSize(image.data.byteLength)

      const roleCell = document.createElement('td')
      const select = document.createElement('select')
      select.setAttribute('aria-label', `Use ${image.name} as`)
      // .dfu elements keep their own address: they can only be used or ignored.
      const choices =
        image.fixedAddress !== null ? [...new Set([image.detectedRole, 'ignore'])] : Object.keys(ROLES)
      for (const value of choices) {
        select.add(new Option(ROLES[value].label, value, false, value === image.role))
      }
      select.addEventListener('change', () => {
        image.role = select.value
        renderInstall('custom')
      })
      roleCell.append(select)

      const removeCell = document.createElement('td')
      const remove = document.createElement('button')
      remove.type = 'button'
      remove.className = 'remove'
      remove.textContent = '×'
      remove.setAttribute('aria-label', `Remove ${image.name}`)
      remove.addEventListener('click', () => removeImage(image.id))
      removeCell.append(remove)

      row.append(name, size, roleCell, removeCell)
      return row
    }),
  )
}

function slotAccessLabel() {
  const { slotA, slotB } = state.slots
  const slots = slotA && slotB ? 'slots A and B' : slotA ? 'slot A only' : slotB ? 'slot B only' : 'no slot'
  return state.internalAvailable ? `${slots} + bootloader` : slots
}

/** Hint shown when the current USB mode doesn't expose a slot. */
function slotModeHint(missing) {
  const list = missing.map((role) => `slot ${role.slice(-1)}`).join(' and ')
  return (
    `${list[0].toUpperCase()}${list.slice(1)} ${missing.length > 1 ? 'are' : 'is'} not accessible in the current USB mode. ` +
    'Alpha/Upsilon bootloader: use Installer → Slots. ' +
    'Omega bootloader: press Back, press + until “USB Flash Mode” shows the slot you want (or “Slot A & B”), then plug in again.'
  )
}

/** Buttons and hint of the "auto" (official build) or "custom" (own files) section. */
function renderInstall(section) {
  const { actions, hint } = ui(section)
  actions.replaceChildren()
  hint.hidden = false

  if (!state.connected) {
    // The panel title already asks to connect.
    hint.textContent = section === 'auto' ? '' : 'Connect your calculator above first.'
    hint.hidden = section === 'auto'
    return
  }
  if (state.model === '0115' || state.model === '0120') {
    hint.textContent = `The ${MODEL_NAMES[state.model]} is not supported yet. Alpha runs on the N0100 and N0110.`
    return
  }

  const targets = targetsForModel()
  const official = state.manifest?.[officialModel()]
  const has = (role) =>
    section === 'auto' ? Boolean(official?.[role]) : state.images.some((image) => image.role === role)
  const reachable = (role) => role === 'internal' || state.slots[role]

  for (const { role, label } of targets) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = section === 'auto' ? 'btn btn-primary' : 'btn btn-outline'
    button.textContent = label
    button.disabled = state.busy || !has(role) || !reachable(role)
    button.addEventListener('click', () => install(role, section))
    actions.append(button)
  }

  const missing = targets.map(({ role }) => role).filter((role) => !reachable(role))
  hint.textContent = !state.busy && missing.length ? slotModeHint(missing) : installHint(section, targets, has)
}

function installHint(section, targets, has) {
  if (state.busy) return 'Busy — keep the calculator plugged in.'
  if (!targets.some(({ role }) => has(role))) {
    return section === 'auto'
      ? 'No official Alpha build is published yet: use “Custom” below to install your own files.'
      : `Add a file for ${targets.map(({ role }) => ROLES[role].label).join(' or ')}.`
  }
  if (section === 'auto' && state.manifest?.version) {
    return `Alpha ${state.manifest.version}. ${slotHint(has)}`
  }
  return slotHint(has)
}

function slotHint(has) {
  if (state.model === '0100') return 'Alpha will replace the current firmware.'
  if (!state.internalAvailable) return 'Only the selected slot is written; the other slot and the bootloader are kept.'
  if (!has('bootloader')) {
    return 'Only the selected slot is written. Your calculator must already have an Alpha, Upsilon or Omega bootloader.'
  }
  return 'The bootloader and the selected slot are written; the other slot is kept.'
}

function renderDump() {
  const { actions, hint } = ui('dump')
  actions.replaceChildren()

  if (!state.connected) {
    hint.textContent = 'Connect your calculator above first.'
    return
  }

  // Unknown models with external flash are handled like an N0110 elsewhere.
  const regions = DUMPS[state.model] ?? (state.model === '????' ? DUMPS['0110'] : null)
  if (!regions) {
    hint.textContent = `Dumping is not available on the ${MODEL_NAMES[state.model] ?? 'connected model'}.`
    return
  }

  const device = calculator.device
  const reachable = (region) =>
    Boolean(device?.memoryInfo && device.getSegment(region.start) && device.getSegment(region.start + region.size - 1))

  for (const region of regions) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn btn-outline'
    button.textContent = region.label
    button.disabled = state.busy || !reachable(region)
    button.addEventListener('click', () => dump(region))
    actions.append(button)
  }

  const missing = regions.filter((region) => !reachable(region))
  if (state.model !== '0100' && missing.length) {
    hint.textContent = slotModeHint(missing.map((region) => `slot${region.key}`))
  } else {
    hint.textContent =
      state.model === '0100'
        ? 'Save the current firmware as a .bin file.'
        : 'Save the firmware of a slot as a .bin file you can reinstall later.'
  }
}

// ---------------------------------------------------------------------------
// Status

function setStatus(kind, message, id) {
  const status = $(id)
  if (!kind) {
    status.hidden = true
    return
  }
  status.hidden = false
  status.className = `status ${kind === 'info' ? '' : kind}`
  status.textContent = message
}

function clearStatuses() {
  for (const section of SECTIONS) setStatus(null, '', ui(section).status)
}

/** webdfu often rejects with plain strings rather than Error objects. */
function messageOf(error) {
  return typeof error === 'string' ? error : (error?.message ?? String(error))
}

function showError(error, id) {
  const message = messageOf(error)
  let hint = ''
  if (message.includes('Unable to claim interface')) {
    hint = ' Another tab or app is using the calculator: close it and try again.'
  } else if (message.includes('transfer error')) {
    hint = ' Try another USB cable or port, then reconnect the calculator.'
  }
  setStatus('error', `Error: ${message}${hint}`, id)
}

function formatTiming(bytes, ms) {
  const seconds = ms / 1000
  return `${seconds.toFixed(1)} s, ${formatSize(bytes / seconds)}/s`
}

function formatSize(bytes) {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}

init()
