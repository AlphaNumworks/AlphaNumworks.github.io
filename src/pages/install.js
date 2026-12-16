import Numworks from 'upsilon.js'
import { flash, isWritableRange, readRegion, speedUpPolling } from '../lib/dfu.js'
import {
  ROLES,
  addressOf,
  downloadOfficial,
  languagesOf,
  loadManifest,
  officialFiles,
  readFirmwareFile,
  themesOf,
  USERNAME_LENGTH,
  validateImage,
  withUsername,
} from '../lib/firmware.js'

import { $, formatSize, messageOf, saveFile, setStatus, showError } from '../lib/ui.js'

const INTERNAL_FLASH = 0x08000000
const MODEL_NAMES = { '0100': 'N0100', '0110': 'N0110', '0115': 'N0115', '0120': 'N0120' }
// Key of each model in the Alpha-Binaries manifest.json.
const OFFICIAL_KEYS = { '0100': 'n0100', '0110': 'n0110', '0115': 'n0115' }
// USB bcdDevice → model. Every bootloader and firmware that runs on an N0115
// reports 0x0115; older N0110 bootloaders (Omega, Upsilon, Alpha) report 0x0100.
const BCD_MODELS = { '110': '0110', '115': '0115', '120': '0120' }

// Regions that can be dumped, per model. The N0115 has the same layout as the N0110.
const N0110_DUMPS = [
  { role: 'slotA', label: 'Dump slot A', start: 0x90000000, size: 0x400000, suffix: 'A' },
  { role: 'slotB', label: 'Dump slot B', start: 0x90400000, size: 0x400000, suffix: 'B' },
  { role: 'bootloader', label: 'Dump bootloader', start: 0x08000000, size: 0x10000, suffix: 'bootloader' },
]
const DUMPS = {
  '0110': N0110_DUMPS,
  '0115': N0110_DUMPS,
  '0100': [{ role: 'internal', label: 'Dump firmware', start: 0x08000000, size: 0x100000, suffix: 'internal' }],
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
// The chip's own DFU mode (6 + RESET): it only exposes the internal flash.
const recovery = new Numworks.Recovery()
let usb = calculator // whichever of the two is connected

const state = {
  connected: false,
  recovery: false, // connected through the chip's recovery mode
  // "0100" | "0110" | "0115" | "0120" | "????", or null while connected in
  // recovery mode, which can't tell an N0110 from an N0115: the user chooses.
  model: null,
  modelChosen: false, // true when the model comes from the user, not the calculator
  username: '', // written in the installed firmware when set
  internalAvailable: false,
  slots: { slotA: false, slotB: false }, // which slots the current USB mode exposes
  osLabel: '',
  busy: false,
  rebooting: null, // { section, message } of an install ending with a reboot
  channel: 'release', // official builds: "release" (alpha-master) or "dev" (alpha-dev)
  manifest: null,
  language: 'en', // of the official N0100 build
  theme: '', // of the official N0110/N0115 build, '' for the default one
  images: [],
}

// ---------------------------------------------------------------------------
// Setup

async function init() {
  bindUi()
  loadChannel(state.channel)

  if (!('usb' in navigator)) {
    $('unsupported').hidden = false
    $('btn-connect').disabled = true
    render()
    return
  }

  navigator.usb.addEventListener('disconnect', (event) => {
    calculator.onUnexpectedDisconnect(event, onDisconnected)
    recovery.onUnexpectedDisconnect(event, onDisconnected)
  })
  autoConnect()
  render()
}

function bindUi() {
  $('btn-connect').addEventListener('click', () => connect(calculator))
  $('btn-recovery').addEventListener('click', () => connect(recovery))
  $('btn-change-model').addEventListener('click', () => chooseModel(null))
  $('channel').addEventListener('change', (event) => loadChannel(event.target.value))
  for (const choice of ['language', 'theme']) {
    $(choice).addEventListener('change', (event) => {
      state[choice] = event.target.value
      render()
    })
  }
  $('username').maxLength = USERNAME_LENGTH
  $('username').addEventListener('input', (event) => {
    state.username = event.target.value
  })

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

/** Load the manifest of an official build channel ("release" | "dev"). */
async function loadChannel(channel) {
  state.channel = channel
  state.manifest = null
  render()
  const manifest = await loadManifest(channel)
  if (state.channel !== channel) return // switched again meanwhile
  state.manifest = manifest
  render()
}

// ---------------------------------------------------------------------------
// Connection

function autoConnect() {
  calculator.autoConnect(() => onConnected(calculator))
  recovery.autoConnect(() => onConnected(recovery))
}

function stopAutoConnect() {
  calculator.stopAutoConnect()
  recovery.stopAutoConnect()
}

/** @param source  calculator, or recovery for the chip's recovery mode */
async function connect(source) {
  stopAutoConnect()
  await source.detect(
    () => onConnected(source),
    (error) => {
      autoConnect()
      // The user closed the browser prompt without picking a device.
      if (error?.name === 'NotFoundError') return
      showError(error, 'auto-status')
    },
  )
}

async function onConnected(source) {
  stopAutoConnect()
  usb = source
  const device = usb.device
  device.logDebug = () => {}
  device.logInfo = () => {}
  device.logProgress = () => {}
  speedUpPolling(device)

  state.connected = true
  state.recovery = usb === recovery
  const exposes = (address) => Boolean(device.memoryInfo && device.getSegment(address))
  state.internalAvailable = exposes(INTERNAL_FLASH)
  state.slots = { slotA: exposes(ROLES.slotA.address), slotB: exposes(ROLES.slotB.address) }
  state.model = state.recovery ? recoveryModel() : detectDeviceModel(device)
  state.modelChosen = state.model === null
  state.osLabel = ''
  clearStatuses()

  if (state.recovery) {
    // The chip's DFU starts in an error state, and has no platform info to read.
    await device.clearStatus().catch(() => {})
    render()
    return
  }

  // Reading platform info talks to the device: block other actions meanwhile,
  // otherwise its SET_ADDRESS commands could interleave with a write.
  state.busy = true
  render()
  try {
    const info = await calculator.getPlatformInfo()
    state.osLabel = describeOs(info)
    const username = info?.omega?.user?.trim()
    if (username && !$('username').value) $('username').value = state.username = username
  } catch {
    // Not fatal: some firmwares/bootloaders don't expose platform info.
  } finally {
    state.busy = false
  }
  render()
}

/** Model of a calculator connected normally (not in recovery mode). */
function detectDeviceModel(device) {
  if (!device.memoryInfo) return '????'
  // Checked before getModel(): for an "Upsilon Bootloader", it answers "0110"
  // without looking at the USB version.
  const { deviceVersionMajor, deviceVersionMinor, deviceVersionSubminor } = device.device_
  const bcd = `${deviceVersionMajor}${deviceVersionMinor}${deviceVersionSubminor}`
  if (BCD_MODELS[bcd]) return BCD_MODELS[bcd]

  const model = calculator.getModel()
  // The Omega bootloader can expose a single slot (USB Flash Mode "Slot A" or
  // "Slot B"), and bootloader update modes only the 64 KB internal flash: upsilon.js
  // can't name the model. An N0115 would have reported itself above.
  if (model === '????' && (state.internalAvailable || state.slots.slotA || state.slots.slotB)) return '0110'
  return model
}

/** Model in recovery mode: the chip shows 512 KB on both the N0110 and the N0115. */
function recoveryModel() {
  const model = recovery.getModel()
  return model === '0110' ? null : model
}

/** Set the model the user picked in recovery mode ("0110" | "0115"), or null to ask again. */
function chooseModel(model) {
  if (state.busy || !state.modelChosen) return
  state.model = model
  clearStatuses()
  render()
}

function onDisconnected() {
  const rebootedFrom = state.rebooting
  state.connected = false
  state.recovery = false
  state.model = null
  state.modelChosen = false
  state.rebooting = null

  if (rebootedFrom) {
    ui(rebootedFrom.section).progress.hidden = true
    setStatus('success', rebootedFrom.message, ui(rebootedFrom.section).status)
  } else if (!state.busy) {
    clearStatuses()
  }

  autoConnect()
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
  if (state.model === '0100') return [{ role: 'internal', label: 'Install Alpha' }]
  // The bootloader update mode and the recovery mode only expose the internal flash.
  if (bootloaderOnly()) return [{ role: 'bootloader', label: 'Install bootloader' }]
  return [
    { role: 'slotA', label: 'Install slot A' },
    { role: 'slotB', label: 'Install slot B' },
  ]
}

const bootloaderOnly = () =>
  state.model !== '0100' && state.internalAvailable && !state.slots.slotA && !state.slots.slotB

// Unknown models with external flash are handled like an N0110 elsewhere.
const officialModel = () => OFFICIAL_KEYS[state.model] ?? 'n0110'
// The N0100 has a build per language, the other models a build per theme.
const officialChoice = () => (state.model === '0100' ? { language: state.language } : { theme: state.theme })

/**
 * Refuse an image known to be built for another model (N0110 FCC ID in a slot,
 * or another model named in the file name). A file that names no model is trusted.
 * @returns {{ error?: string }}
 */
function checkModel(image) {
  const model = state.model
  if (!MODEL_NAMES[model] || !image.model || image.model === model) return {}
  return { error: `is built for the ${MODEL_NAMES[image.model]}, not the ${MODEL_NAMES[model]}.` }
}

/**
 * Build and check the list of writes for a target ("slotA" | "slotB" | "internal").
 * @returns {{ writes: object[], warnings: string[] }}
 */
function buildPlan(images, target) {
  if (!state.model) throw new Error('Choose the model of your calculator first.')
  if (!targetsForModel().some(({ role }) => role === target)) {
    throw new Error(`${ROLES[target].label} does not apply to this calculator in this mode.`)
  }

  const writes = images.filter((image) => image.role === target)
  if (writes.length === 0) throw new Error(`No file selected for ${ROLES[target].label}.`)
  if (writes.length > 1) throw new Error(`Several files are selected for ${ROLES[target].label}: keep only one.`)

  // On N0110/N0115, the bootloader goes in internal flash. It is written last, only
  // once the slot is written and checked, and the calculator reboots after it.
  if ((target === 'slotA' || target === 'slotB') && state.internalAvailable) {
    const bootloaders = images.filter((image) => image.role === 'bootloader')
    if (bootloaders.length > 1) throw new Error('Several bootloader files are selected: keep only one.')
    writes.push(...bootloaders)
  }

  const device = usb.device
  const warnings = []
  for (const image of writes) {
    for (const { error, warning } of [validateImage(image), checkModel(image)]) {
      if (error) throw new Error(`${image.name} ${error}`)
      if (warning) warnings.push(`${image.name} ${warning}`)
    }

    const start = addressOf(image)
    if (!isWritableRange(device, start, image.eraseLength)) {
      const end = start + image.eraseLength - 1
      throw new Error(
        `The calculator does not allow writing 0x${start.toString(16)}–0x${end.toString(16)}. ` +
          'Check the connection mode: Installer → Slots on the Alpha/Upsilon bootloader, or the USB Flash Mode on the Omega bootloader.',
      )
    }
  }

  if (state.username) {
    for (const [index, image] of writes.entries()) {
      if (image.role === 'bootloader') continue
      const named = withUsername(image, state.username)
      if (named) writes[index] = named
      else warnings.push(`${image.name} has no place for a name: “${state.username}” will not be shown.`)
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
  const device = usb.device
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
      // The bootloader comes with a slot only when the calculator exposes both.
      const withBootloader = (target === 'slotA' || target === 'slotB') && state.internalAvailable
      const roles = withBootloader ? [target, 'bootloader'] : [target]
      images = await downloadOfficial(state.manifest, officialModel(), roles, officialChoice())
    }

    const { writes, warnings } = buildPlan(images, target)
    if (warnings.length && !window.confirm(`${warnings.join('\n\n')}\n\nInstall anyway?`)) {
      progress.hidden = true
      setStatus(null, '', status)
      return
    }

    const rebootsAtEnd = addressOf(writes.at(-1)) === INTERNAL_FLASH
    const doneMessage =
      target === 'bootloader'
        ? 'Done! The bootloader is installed and your calculator is restarting. ' +
          'To install Alpha, open Installer → Slots on the calculator and connect it again.'
        : 'Done! Alpha is installed and your calculator is restarting.'
    const startedAt = performance.now()
    const labels = { erase: 'Erasing', write: 'Writing', verify: 'Checking', leave: 'Restarting after' }

    for (const [index, image] of writes.entries()) {
      current = image
      const leave = index === writes.length - 1 && rebootsAtEnd
      const step = `${image.name} (${index + 1}/${writes.length}, ${formatSize(image.data.byteLength)})`
      await flash(device, usb.transferSize, addressOf(image), image.data, {
        eraseLength: image.eraseLength,
        // The bootloader is small and critical: check all of it before rebooting.
        verify: image.role === 'bootloader' ? 'full' : 'sample',
        leave,
        onProgress,
        onPhase: (phase) => {
          // Set before the reboot command: the disconnect event can arrive before flash() returns.
          if (phase === 'leave') state.rebooting = { section, message: doneMessage }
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
  const device = usb.device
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
    const data = await readRegion(device, usb.transferSize, region, (done, total) => {
      bar.style.width = `${Math.min(100, (done / total) * 100)}%`
      setStatus('info', `Reading… ${formatSize(done)}`, status)
    })

    // Only save something the installer would accept back.
    const { role } = region
    const { error } = validateImage({ name: 'dump', data, eraseLength: data.byteLength, role, fixedAddress: null })
    if (error) {
      throw new Error(`Nothing was saved: what ${ROLES[role].label} holds ${error.replace(/\.$/, '')} and could not be reinstalled.`)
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

  const change = $('model-change')
  change.hidden = !state.connected || !state.modelChosen || !state.model
  $('btn-change-model').disabled = state.busy
  $('recovery-link').hidden = state.connected || !('usb' in navigator)
  // The name goes in Alpha itself, not in the bootloader.
  $('username-field').hidden = !state.connected || !state.model || bootloaderOnly() || state.model === '0120'
  $('username').disabled = state.busy
  $('channel-field').hidden = !state.connected || !state.model || state.model === '0120'
  $('channel').disabled = state.busy
  renderBuildChoices()

  if (!state.connected) {
    title.textContent = 'Connect your calculator to install Alpha.'
    info.textContent = 'No calculator connected.'
    button.textContent = 'Connect'
    button.disabled = !('usb' in navigator)
    return
  }

  title.textContent = !state.model
    ? 'Is your calculator an N0110 or an N0115?'
    : state.model === '0100'
      ? 'Install Alpha on your N0100.'
      : bootloaderOnly()
        ? 'Install the Alpha bootloader.'
        : 'Choose a slot to install Alpha.'
  const modelLabel = state.model ? (MODEL_NAMES[state.model] ?? 'unknown') : 'N0110 or N0115'
  const parts = [`Model: ${modelLabel}${state.model && state.modelChosen ? ' (your choice)' : ''}`]
  if (state.recovery) parts.push('Recovery mode')
  if (state.osLabel) parts.push(state.osLabel)
  if (!state.model || state.model === '0110' || state.model === '0115') parts.push(`Access: ${slotAccessLabel()}`)
  info.textContent = parts.join(' | ')
  button.textContent = 'Connected'
  button.disabled = true
}

/** Language (N0100) and theme (N0110, N0115) lists, filled with what the channel has. */
function renderBuildChoices() {
  const languages = state.model === '0100' ? languagesOf(state.manifest, 'n0100') : []
  const themed = state.model && state.model !== '0100' && state.model !== '0120' && !bootloaderOnly()
  const themes = themed ? themesOf(state.manifest, officialModel()) : []
  const languageNames = new Intl.DisplayNames('en', { type: 'language' })
  const themeName = (theme) => theme[0].toUpperCase() + theme.slice(1).replaceAll('_', ' ')

  fillChoice('language', 'en', languages.map((code) => [code, languageNames.of(code)]))
  fillChoice('theme', '', themes.length ? [['', 'Default'], ...themes.map((theme) => [theme, themeName(theme)])] : [])
}

/** @param {[string, string][]} options  [value, label] pairs; hidden when there is nothing to choose */
function fillChoice(id, fallback, options) {
  const select = $(id)
  $(`${id}-field`).hidden = options.length < 2
  select.disabled = state.busy
  select.replaceChildren(...options.map(([value, label]) => new Option(label, value)))
  // Like officialFiles(): a choice missing from this channel means the default build.
  select.value = options.some(([value]) => value === state[id]) ? state[id] : fallback
}

/** Buttons to pick the model, shown when the calculator doesn't tell. */
function renderModelChoice(actions, hint) {
  for (const model of ['0110', '0115']) {
    const button = document.createElement('button')
    button.type = 'button'
    button.className = 'btn btn-outline'
    button.textContent = `It's an ${MODEL_NAMES[model]}`
    button.disabled = state.busy
    button.addEventListener('click', () => chooseModel(model))
    actions.append(button)
  }
  hint.textContent =
    'In recovery mode, both models look the same, and they need different bootloaders. ' +
    'The model is written on the back of your calculator, at the bottom.'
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
      if (image.model) {
        const model = document.createElement('small')
        model.className = 'file-model'
        model.textContent = MODEL_NAMES[image.model]
        model.title = `Built for the ${MODEL_NAMES[image.model]}`
        name.append(' ', model)
      }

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
  if (!slotA && !slotB && state.internalAvailable) return 'bootloader only'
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
  if (!state.model) {
    if (section === 'auto') renderModelChoice(actions, hint)
    else hint.textContent = 'Choose the model of your calculator above first.'
    return
  }
  if (state.model === '0120') {
    hint.textContent = 'The N0120 is not supported yet. Alpha runs on the N0100, N0110 and N0115.'
    return
  }

  const targets = targetsForModel()
  const official = officialFiles(state.manifest, officialModel(), officialChoice())
  const has = (role) =>
    section === 'auto' ? Boolean(official?.[role]) : state.images.some((image) => image.role === role)
  const reachable = (role) => role === 'internal' || role === 'bootloader' || state.slots[role]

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
    if (section === 'custom') return `Add a file for ${targets.map(({ role }) => ROLES[role].label).join(' or ')}.`
    const model = MODEL_NAMES[state.model]
    return `No ${state.channel} build of Alpha${state.manifest && model ? ` for the ${model}` : ''} is published yet: ` +
      'use “Custom” below to install your own files.'
  }
  if (section === 'auto' && state.manifest?.version) {
    return `Alpha ${state.channel} ${state.manifest.version}. ${slotHint(has)}`
  }
  return slotHint(has)
}

function slotHint(has) {
  if (state.model === '0100') return 'Alpha will replace the current firmware.'
  if (bootloaderOnly()) return 'Only the bootloader is written: both slots are kept.'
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
  if (!state.model) {
    // The dump is named after the model, so that it can't be reinstalled on the wrong one.
    hint.textContent = 'Choose the model of your calculator above first.'
    return
  }

  // Unknown models with external flash are handled like an N0110 elsewhere.
  const regions = DUMPS[state.model] ?? (state.model === '????' ? DUMPS['0110'] : null)
  if (!regions) {
    hint.textContent = `Dumping is not available on the ${MODEL_NAMES[state.model] ?? 'connected model'}.`
    return
  }

  const device = usb.device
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

  const missingSlots = regions
    .filter((region) => !reachable(region) && (region.role === 'slotA' || region.role === 'slotB'))
    .map((region) => region.role)
  if (state.model === '0100') {
    hint.textContent = 'Save the current firmware as a .bin file.'
  } else if (missingSlots.length) {
    hint.textContent = slotModeHint(missingSlots)
  } else {
    hint.textContent =
      'Save the firmware of a slot as a .bin file you can reinstall later. ' +
      'To dump the bootloader, use Installer → Bootloader on the Alpha/Upsilon bootloader.'
  }
}

// ---------------------------------------------------------------------------
// Status

function clearStatuses() {
  for (const section of SECTIONS) setStatus(null, '', ui(section).status)
}

function formatTiming(bytes, ms) {
  const seconds = ms / 1000
  return `${seconds.toFixed(1)} s, ${formatSize(bytes / seconds)}/s`
}

init()
