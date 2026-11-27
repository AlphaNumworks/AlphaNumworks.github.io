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

const calculator = new Numworks()

const state = {
  connected: false,
  model: null, // "0100" | "0110" | "0115" | "0120" | "????"
  internalAvailable: false,
  slots: { slotA: false, slotB: false }, // which slots the current USB mode exposes
  osLabel: '',
  busy: false,
  rebooting: false,
  manifest: null,
  source: 'custom', // "official" | "custom"
  images: [],
}

// ---------------------------------------------------------------------------
// Setup

async function init() {
  bindUi()

  state.manifest = await loadManifest()
  const official = $('source-official')
  if (state.manifest) {
    $('official-note').textContent = state.manifest.version
      ? `Version ${state.manifest.version}`
      : 'Official build'
    official.checked = true
    state.source = 'official'
  } else {
    $('official-note').textContent = 'No official build published yet'
    official.disabled = true
    $('source-custom').checked = true
    state.source = 'custom'
  }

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

  for (const radio of document.querySelectorAll('input[name="source"]')) {
    radio.addEventListener('change', () => {
      state.source = radio.value
      render()
    })
  }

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
    showError(error)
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
  setStatus(null)
  setStatus(null, '', 'dump-status')
  render()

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
  const wasRebooting = state.rebooting
  state.connected = false
  state.model = null
  state.rebooting = false

  if (wasRebooting) {
    setStatus('success', 'Done! Alpha is installed and your calculator is restarting.')
    $('progress').hidden = true
  } else if (!state.busy) {
    setStatus(null)
    setStatus(null, '', 'dump-status')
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
      showError(error)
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

async function install(target) {
  if (state.busy || !state.connected) return
  state.busy = true
  render()

  const device = calculator.device
  const bar = $('progress-bar')
  $('progress').hidden = false
  bar.style.width = '0%'
  const onProgress = (done, total) => {
    bar.style.width = `${Math.min(100, (done / total) * 100)}%`
  }
  let current = null

  try {
    let images = state.images
    if (state.source === 'official') {
      setStatus('info', 'Downloading Alpha…')
      images = await downloadOfficial(state.manifest, state.model === '0100' ? 'n0100' : 'n0110')
    }

    const { writes, warnings } = buildPlan(images, target)
    if (warnings.length && !window.confirm(`${warnings.join('\n\n')}\n\nInstall anyway?`)) {
      $('progress').hidden = true
      setStatus(null)
      return
    }

    const rebootsAtEnd = addressOf(writes.at(-1)) === INTERNAL_FLASH
    const startedAt = performance.now()

    for (const [index, image] of writes.entries()) {
      current = image
      const isLast = index === writes.length - 1
      const leave = isLast && rebootsAtEnd
      const step = `${image.name} (${index + 1}/${writes.length}, ${formatSize(image.data.byteLength)})`
      const labels = { erase: 'Erasing', write: 'Writing', verify: 'Checking', leave: 'Restarting after' }
      await flash(device, calculator.transferSize, addressOf(image), image.data, {
        eraseLength: image.eraseLength,
        // The bootloader is small and critical: check all of it before rebooting.
        verify: image.role === 'bootloader' ? 'full' : 'sample',
        leave,
        onProgress,
        onPhase: (phase) => {
          // Set before the reboot command: the disconnect event can arrive before flash() returns.
          if (phase === 'leave') state.rebooting = true
          bar.style.width = '0%'
          setStatus('info', `${labels[phase]} ${step}…`)
        },
      })
    }
    current = null
    const total = writes.reduce((sum, image) => sum + image.data.byteLength, 0)
    const timing = formatTiming(total, performance.now() - startedAt)

    if (rebootsAtEnd) {
      // onDisconnected() clears `rebooting` and shows the success message.
      if (state.rebooting) {
        setStatus('info', `Written and checked (${timing}). Waiting for the calculator to restart… (press RESET if nothing happens)`)
      }
    } else {
      $('progress').hidden = true
      setStatus(
        'success',
        `Done, written and checked (${timing}). Press the RESET button on the back of your calculator to start Alpha.`,
      )
    }
  } catch (error) {
    state.rebooting = false
    $('progress').hidden = true
    if (current?.role === 'bootloader') {
      // The internal flash may be half written: rebooting now would start a broken bootloader.
      showError(
        new Error(
          `${messageOf(error)} The bootloader is not fully written: do NOT reset or unplug the calculator, and press Install again.`,
        ),
      )
    } else if (current) {
      showError(new Error(`${messageOf(error)} Nothing else was changed. Press Install to try again.`))
    } else {
      showError(error)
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
  const device = calculator.device
  const end = region.start + region.size - 1
  if (!device.getSegment(region.start) || !device.getSegment(end)) {
    showError(
      new Error(
        `This calculator does not expose 0x${region.start.toString(16)}–0x${end.toString(16)} for reading.`,
      ),
      'dump-status',
    )
    return
  }

  state.busy = true
  render()
  const bar = $('dump-progress-bar')
  $('dump-progress').hidden = false
  bar.style.width = '0%'
  device.logProgress = () => {}
  const startedAt = performance.now()

  try {
    setStatus('info', 'Reading the calculator… (USB reads top out around 60 KB/s)', 'dump-status')
    const data = await readRegion(device, calculator.transferSize, region, (done, total) => {
      bar.style.width = `${Math.min(100, (done / total) * 100)}%`
      setStatus('info', `Reading… ${formatSize(done)}`, 'dump-status')
    })

    // Only save something the installer would accept back.
    const role = region.key === 'internal' ? 'internal' : `slot${region.key}`
    const { error } = validateImage({ name: 'dump', data, eraseLength: data.byteLength, role, fixedAddress: null })
    if (error) {
      const where = region.key === 'internal' ? 'The calculator' : `Slot ${region.key}`
      throw new Error(`${where} does not contain a firmware that can be reinstalled (${error}). Nothing was saved.`)
    }

    // Named so the file is recognised again when dropped in step 2.
    const date = new Date().toISOString().slice(0, 10)
    const model = (MODEL_NAMES[state.model] ?? 'numworks').toLowerCase()
    const fileName = `${model}-dump-${date}.${region.suffix}.bin`
    saveFile(new Blob([data]), fileName)
    const timing = formatTiming(data.byteLength, performance.now() - startedAt)
    setStatus('success', `Saved ${fileName} (${formatSize(data.byteLength)}, ${timing}).`, 'dump-status')
  } catch (error) {
    showError(error, 'dump-status')
  } finally {
    $('dump-progress').hidden = true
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

function renderDump() {
  const actions = $('dump-actions')
  const hint = $('dump-hint')
  actions.replaceChildren()

  if (!state.connected) {
    hint.textContent = 'Connect your calculator to continue.'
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
    button.className = 'btn btn-secondary'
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
        : 'Save the firmware of a slot as a .bin file you can reinstall later. Use the same bootloader mode as for installing.'
  }
}

// ---------------------------------------------------------------------------
// Rendering

function render() {
  renderDevice()
  renderFiles()
  renderActions()
  renderDump()
}

function renderDevice() {
  const box = $('device')
  const text = $('device-text')
  box.classList.toggle('connected', state.connected)

  if (!state.connected) {
    text.textContent = 'No calculator connected'
  } else {
    const name = MODEL_NAMES[state.model] ?? 'Unknown model'
    const parts = [`NumWorks ${name}`]
    if (state.osLabel) parts.push(state.osLabel)
    if (state.model === '0110') parts.push(`access: ${slotAccessLabel()}`)
    text.textContent = parts.join(' — ')
  }
  $('btn-connect').hidden = state.connected
}

function renderFiles() {
  const isCustom = state.source === 'custom'
  $('custom-panel').hidden = !isCustom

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
        renderActions()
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

function renderActions() {
  const actions = $('install-actions')
  const hint = $('install-hint')
  actions.replaceChildren()

  if (!state.connected) {
    hint.textContent = 'Connect your calculator to continue.'
    return
  }

  if (state.model === '0115' || state.model === '0120') {
    hint.textContent = `The ${MODEL_NAMES[state.model]} is not supported yet. Alpha runs on the N0100 and N0110.`
    return
  }

  const targets =
    state.model === '0100'
      ? [{ role: 'internal', label: 'Install Alpha' }]
      : [
          { role: 'slotA', label: 'Install to slot A' },
          { role: 'slotB', label: 'Install to slot B' },
        ]

  const has = (role) => state.source === 'official' || state.images.some((i) => i.role === role)

  const reachable = (role) => role === 'internal' || state.slots[role]

  for (const { role, label } of targets) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn btn-primary'
    button.textContent = label
    button.disabled = state.busy || !has(role) || !reachable(role)
    button.addEventListener('click', () => install(role))
    actions.append(button)
  }

  const missing = targets.map(({ role }) => role).filter((role) => !reachable(role))
  hint.textContent =
    !state.busy && missing.length ? slotModeHint(missing) : installHint(targets, has)
}

function installHint(targets, has) {
  if (state.busy) return 'Installing — keep the calculator plugged in.'
  if (!targets.some(({ role }) => has(role))) {
    return state.source === 'custom'
      ? `Add a file for ${targets.map(({ role }) => ROLES[role].label).join(' or ')} in step 2.`
      : 'No official build is available for this model.'
  }
  if (state.model === '0100') return 'Alpha will replace the current firmware.'
  if (!state.internalAvailable) {
    return 'Only the selected slot will be written (the bootloader is kept). Press RESET afterwards.'
  }
  if (state.source === 'custom' && !has('bootloader')) {
    return 'No bootloader file selected: only the slot will be written. Your calculator must already have an Alpha, Upsilon or Omega bootloader.'
  }
  return 'The bootloader and the selected slot will be written. The other slot is left untouched.'
}

// ---------------------------------------------------------------------------
// Status

function setStatus(kind, message, id = 'status') {
  const status = $(id)
  if (!kind) {
    status.hidden = true
    return
  }
  status.hidden = false
  status.className = `status ${kind === 'info' ? '' : kind}`
  status.textContent = message
}

/** webdfu often rejects with plain strings rather than Error objects. */
function messageOf(error) {
  return typeof error === 'string' ? error : (error?.message ?? String(error))
}

function showError(error, id = 'status') {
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
