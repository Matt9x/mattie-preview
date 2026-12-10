import assert from 'node:assert/strict'
import test from 'node:test'
import { installVoiceShortcut } from '../src/platform/desktop'

test('browser voice shortcut activates only for the configured chord outside editable fields', t => {
  const browser = new EventTarget()
  Object.defineProperty(globalThis, 'window', { configurable: true, value: browser })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  let toggles = 0
  const dispose = installVoiceShortcut(() => { toggles++ }, 'Alt+Shift+V')
  const press = (options: Partial<KeyboardEvent> = {}, target?: { closest(selector: string): unknown }) => {
    const event = new Event('keydown', { cancelable: true })
    Object.assign(event, {
      code: 'KeyV', key: 'V', altKey: true, shiftKey: true,
      ctrlKey: false, metaKey: false, repeat: false, ...options,
    })
    if (target) Object.defineProperty(event, 'composedPath', { value: () => [target, browser] })
    browser.dispatchEvent(event)
    return event.defaultPrevented
  }
  assert.equal(press({ shiftKey: false }), false)
  assert.equal(press({ repeat: true }), false)
  assert.equal(press({}, { closest: selector => selector.includes('input') ? {} : null }), false)
  assert.equal(press(), true)
  assert.equal(toggles, 1)
  dispose()
  assert.equal(press(), false)
  assert.equal(toggles, 1)
})
