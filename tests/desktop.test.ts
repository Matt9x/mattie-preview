import assert from 'node:assert/strict'
import test from 'node:test'
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks'
import { useDeskStore } from '../src/core/deskStore'
import {
  installDesktopIntegration, isDesktopRuntime, notifyApprovalNeeded, setAlwaysOnTop,
  setCompactMode, setNotificationsEnabled, toggleAlwaysOnTop,
} from '../src/platform/desktop'

test('ordinary browsers can call every platform helper without loading native services', async () => {
  assert.equal(isDesktopRuntime(), false)
  await setCompactMode(true)
  await setAlwaysOnTop(true)
  await setNotificationsEnabled(true)
  await notifyApprovalNeeded('Agent', 'Review the change')
  installDesktopIntegration()()
  assert.equal(useDeskStore.getState().compactMode, false)
  assert.equal(useDeskStore.getState().notificationsEnabled, false)
})

test('native window commands use logical dimensions and only successful operations persist', async t => {
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { crypto: globalThis.crypto } })
  t.after(() => Reflect.deleteProperty(globalThis, 'window'))
  const commands: { cmd: string; args: unknown }[] = []
  let rejectSize = false
  mockWindows('main')
  mockIPC((cmd, args) => {
    if (rejectSize && cmd === 'plugin:window|set_size') throw new Error('Window closed')
    commands.push({ cmd, args: JSON.parse(JSON.stringify(args)) })
  })
  await setCompactMode(true)
  assert.equal(useDeskStore.getState().compactMode, true)
  assert.equal(useDeskStore.getState().cameraFocus, 'overview')
  assert.deepEqual(commands.at(-1)?.args, { label: 'main', value: { Logical: { width: 440, height: 320 } } })
  rejectSize = true
  await assert.rejects(setCompactMode(false), /Window closed/)
  assert.equal(useDeskStore.getState().compactMode, true)
  rejectSize = false
  await setCompactMode(false)
  assert.deepEqual(commands.at(-1)?.args, { label: 'main', value: { Logical: { width: 1120, height: 720 } } })
  await Promise.all([toggleAlwaysOnTop(), toggleAlwaysOnTop()])
  assert.equal(useDeskStore.getState().alwaysOnTop, false)
})

test('native approval notifications require permission, opt-in and a background window', async t => {
  let focused = true
  const sent: string[] = []
  class Notification {
    static permission = 'denied'
    static async requestPermission() { return this.permission }
    constructor(title: string) { sent.push(title) }
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: { __TAURI_INTERNALS__: {}, Notification } })
  Object.defineProperty(globalThis, 'document', { configurable: true, value: { hidden: false, hasFocus: () => focused } })
  t.after(() => {
    useDeskStore.getState().setNotificationsEnabled(false)
    Reflect.deleteProperty(globalThis, 'window')
    Reflect.deleteProperty(globalThis, 'document')
  })
  await assert.rejects(setNotificationsEnabled(true), /Allow Mattie notifications/)
  Notification.permission = 'granted'
  await setNotificationsEnabled(true)
  await notifyApprovalNeeded('Refactor', 'Apply migration?')
  focused = false
  await notifyApprovalNeeded('Refactor', 'Apply migration?')
  await setNotificationsEnabled(false)
  await notifyApprovalNeeded('Tests', 'Run tests?')
  assert.deepEqual(sent, ['Refactor needs approval'])
})
