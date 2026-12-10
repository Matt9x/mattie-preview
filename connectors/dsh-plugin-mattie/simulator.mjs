import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { apply } from './index.mjs'

/** Minimal Cordis broadcast and approval waterfall for offline integration tests. */
export class HarnessSimulator extends EventEmitter {
  constructor() {
    super()
    this.session = { id: randomUUID() }
  }

  publish(type, data = {}) {
    this.emit('session/event', this.session, { type, data })
  }

  approval(toolName, callId, next = () => 'unavailable') {
    const handlers = this.listeners('approval/request')
    const req = { agent: { session: this.session }, toolName, callId }
    return handlers.reduceRight((downstream, handler) => () => handler(req, downstream), next)()
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  const ctx = new HarnessSimulator()
  const gate = process.argv.includes('--gate')
  const dispose = apply(ctx, { approvals: gate })
  process.once('beforeExit', dispose)
  ctx.publish('turn/start')
  await delay(150)
  ctx.publish('tool/call', { callId: 'edit-1', name: 'edit_file',
    arguments: JSON.stringify({ file_path: 'greeting.txt', old_string: 'hello', new_string: 'hello, Mattie' }) })
  await delay(150)
  if (gate) console.log('Harness approval outcome:', await ctx.approval('edit_file', 'edit-1'))
  ctx.publish('tool/result', { message: { callId: 'edit-1' } })
  await delay(150)
  ctx.publish('turn/end')
  console.log('DeepSeek Harness simulation finished.')
}
