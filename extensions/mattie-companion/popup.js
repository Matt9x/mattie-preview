const byId = id => document.getElementById(id)
const origins = chrome.runtime.getManifest().optional_host_permissions
const status = text => { byId('status').textContent = text }
const sourceLabels = { 'scnu-moodle': 'SCNU Moodle', 'abdn-blackboard': 'MyAberdeen', 'web-clip': 'Web clip' }
async function message(data) {
  const result = await chrome.runtime.sendMessage(data)
  if (!result?.ok) throw new Error(result?.error || 'Cannot reach the extension.')
  return result
}
const stored = await chrome.storage.local.get({ origin: 'http://127.0.0.1:4190', token: '', auto: false })
byId('origin').value = stored.origin
byId('token').value = stored.token
byId('auto').checked = stored.auto
byId('settings').open = !stored.token
const save = () => message({ type: 'save', origin: byId('origin').value.trim(), token: byId('token').value })
const itemPicker = byId('items')
let preview
function showItem(index) {
  const item = preview.items[index]
  itemPicker.value = String(index)
  byId('source').textContent = sourceLabels[item.source] || sourceLabels['web-clip']
  byId('title').value = item.title
  byId('due').value = item.rawDueText
  byId('course').textContent = item.course || 'Not detected'
  const length = Array.from(item.body).length
  byId('brief').textContent = length.toLocaleString() + (length === 1 ? ' character' : ' characters')
}
itemPicker.addEventListener('change', () => showItem(Number(itemPicker.value)))
byId('title').addEventListener('input', event => {
  const index = Number(itemPicker.value)
  const title = event.target.value
  preview.items[index].title = title
  itemPicker.options[index].textContent = title.trim() || 'Untitled item'
})
byId('due').addEventListener('input', event => { preview.items[Number(itemPicker.value)].rawDueText = event.target.value })

async function loadPreview() {
  const state = byId('preview-state')
  try {
    preview = await message({ type: 'preview' })
    byId('debug').disabled = false
    if (!preview.items.length) { state.textContent = 'No items detected on this page.'; return }
    preview.items.forEach((item, index) => {
      const option = document.createElement('option')
      option.value = String(index)
      option.textContent = item.title
      itemPicker.append(option)
    })
    showItem(0)
    state.hidden = true
    byId('source').hidden = false
    byId('preview-fields').hidden = false
    if (preview.items.length > 1) {
      itemPicker.hidden = false
      byId('items-label').hidden = false
      byId('clip').textContent = 'Capture ' + preview.items.length + ' items to Mattie'
    }
    byId('clip').disabled = false
  } catch (error) { state.textContent = error.message }
}

function action(id, run) {
  const control = byId(id)
  control.addEventListener('click', async () => {
    control.disabled = true
    try { await run() } catch (err) { status(err.message) } finally { control.disabled = false }
  })
}
action('clip', async () => {
  const missing = preview.items.findIndex(item => !item.title.trim())
  if (missing >= 0) { showItem(missing); byId('title').focus(); throw new Error('Enter a title before capturing.') }
  status('Capturing…')
  const items = preview.items.map(item => ({ ...item, title: item.title.trim(), rawDueText: item.rawDueText.trim() }))
  const result = await message({ type: 'clip', preview: { tabId: preview.tabId, href: preview.href, items } })
  status(result.total ? 'Added ' + result.added + ' · Already clipped ' + result.duplicates : 'No course items found.')
})
action('debug', async () => {
  const { snapshot } = await message({ type: 'debug' })
  await navigator.clipboard.writeText(JSON.stringify(snapshot, null, 2))
  status('DOM debug copied.')
})
action('save', async () => { await save(); status('Connection saved.') })
action('check', async () => { await save(); await message({ type: 'check' }); status('Bridge connected.') })
byId('auto').addEventListener('change', async event => {
  const control = event.currentTarget
  const enable = control.checked
  control.disabled = true
  try {
    if (enable && !(await chrome.permissions.request({ origins }))) throw new Error('Course site access was not granted.')
    await message({ type: 'auto', enabled: enable })
    if (!enable) await chrome.permissions.remove({ origins })
    status(enable ? 'Automatic clipping enabled.' : 'Automatic clipping disabled.')
  } catch (err) {
    control.checked = (await chrome.storage.local.get({ auto: false })).auto
    status(err.message)
  } finally { control.disabled = false }
})
void loadPreview()
