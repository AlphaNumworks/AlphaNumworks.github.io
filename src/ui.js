// Helpers shared by the pages that talk to the calculator.

export const $ = (id) => document.getElementById(id)

export function setStatus(kind, message, id) {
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
export function messageOf(error) {
  return typeof error === 'string' ? error : (error?.message ?? String(error))
}

export function showError(error, id) {
  const message = messageOf(error)
  let hint = ''
  if (message.includes('Unable to claim interface')) {
    hint = ' Another tab or app is using the calculator: close it and try again.'
  } else if (message.includes('transfer error')) {
    hint = ' Try another USB cable or port, then reconnect the calculator.'
  }
  setStatus('error', `Error: ${message}${hint}`, id)
}

export function saveFile(blob, fileName) {
  const url = URL.createObjectURL(blob)
  const link = document.createElement('a')
  link.href = url
  link.download = fileName
  document.body.append(link)
  link.click()
  link.remove()
  setTimeout(() => URL.revokeObjectURL(url), 10_000)
}

export function formatSize(bytes) {
  if (bytes < 1024) return `${Math.round(bytes)} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / 1024 / 1024).toFixed(2)} MB`
}
