// Shared by the Bridge and the offline sandbox. Scopes are coordination hints,
// never filesystem capabilities. No path from this module is opened by Mattie.
export const privatePath = /(?:^|\/)(?:\.git|\.env[^/]*|\.aws|\.ssh|\.gnupg|\.secrets?|secrets?|credentials?|\.npmrc|\.pypirc|\.netrc|\.git-credentials|id_rsa[^/]*|id_ed25519[^/]*|[^/]+\.(?:pem|key|p12|pfx))(?=\/|$)/i

function check(condition, message, status = 400) {
  if (!condition) throw Object.assign(new Error(message), { status })
}

function clean(value, limit, field) {
  check(typeof value === 'string' && value.trim() && value.length <= limit && !value.includes('\0'),
    'Enter ' + field + ' (up to ' + limit + ' characters).')
  return value.trim()
}

function normalizedPath(value) {
  return value.trim().replaceAll('\\', '/').replace(/\/$/, '')
}

function scope(value) {
  const name = normalizedPath(clean(value, 240, 'a file or directory'))
  check(!privatePath.test(name) && !/[\x00-\x1f\x7f:*?"<>|[\]]/.test(name) &&
    name.split('/').every(part => part && !/[. ]$/.test(part) && !part.startsWith(' ')),
  'Use project-relative files or folders without wildcards, private paths or parent references.')
  return name
}

export function containsPath(parent, child) {
  const a = parent.normalize('NFC').toLowerCase()
  const b = child.replaceAll('\\', '/').normalize('NFC').toLowerCase()
  return a === b || b.startsWith(a + '/')
}

export function validPrerequisites(after, earlier) {
  return after === undefined || (Array.isArray(after) && after.length <= earlier.size &&
    new Set(after).size === after.length && after.every(agent => earlier.has(agent)))
}

// Only earlier tasks may be prerequisites. An unrelated turn can run even
// while another chain waits for its approval. Edges express order, not latency.
export function fleetOrder({ mode, tasks }) {
  const order = []
  // Include partially edited paths in the planner using the same spelling as dispatch.
  const paths = tasks.map(task => task.paths.map(normalizedPath).filter(Boolean))
  for (const [index, task] of tasks.entries()) {
    const waits = []
    for (let i = 0; i < index; i++) {
      const path = paths[i].find(a => paths[index].some(b => containsPath(a, b) || containsPath(b, a)))
      const explicit = mode === 'auto' && task.after?.includes(tasks[i].agent)
      if (path || explicit || (mode === 'serial' && i === index - 1)) waits.push({ index: i, path })
    }
    const level = Math.max(0, ...waits.map(wait => order[wait.index].level + 1))
    order.push({ agent: task.agent, level, waits })
  }
  return order
}

export async function executeFleet(plan, signal, turn) {
  const jobs = []
  for (const [index, step] of fleetOrder(plan).entries()) {
    const ready = Promise.all(step.waits.map(wait => jobs[wait.index]))
    jobs.push(ready.then(async previous => {
      if (signal.aborted || previous.some(status => status !== 'done')) return 'skipped'
      const result = await turn(plan.tasks[index])
      return result?.status ?? 'aborted'
    }))
  }
  // Keep the checkout lease until independent work has also settled.
  const results = await Promise.allSettled(jobs)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
  return results.map(result => result.value)
}

export function validateFleet(room, input) {
  check(room.roomType === 'workspace' && room.executionTarget !== 'instabox' && room.workspaceDir,
    'Choose a local workspace with a project directory.', 409)
  check(!room.leadEnabled, 'Turn off Lead Mode before assigning work directly.', 409)
  const goal = clean(input?.goal, 500, 'a goal')
  const mode = input.mode
  check(['parallel', 'serial', 'auto'].includes(mode), 'Choose a schedule.')
  check(Array.isArray(input.tasks) && input.tasks.length >= 1 && input.tasks.length <= 4, 'Assign one to four agents.')
  const seen = new Set()
  const tasks = input.tasks.map(item => {
    const agent = item?.agent
    check(room.members.includes(agent) && agent !== 'lead' && !seen.has(agent), 'Choose distinct CLI members of this workspace.')
    check(validPrerequisites(item.after, seen), 'Choose distinct earlier assignments for @' + agent + ' to wait for.')
    check(!item.after?.length || mode === 'auto', 'Choose Auto to use explicit dependencies.')
    seen.add(agent)
    const task = clean(item.task, 1200, 'an assignment for @' + agent)
    check(Array.isArray(item.paths) && item.paths.length > 0 && item.paths.length <= 8, 'Give @' + agent + ' one to eight file or folder paths.')
    const paths = [...new Set(item.paths.map(scope))]
    return { agent, task, paths, ...(item.after?.length && { after: [...item.after] }) }
  })
  const conflicts = []
  for (const step of fleetOrder({ mode, tasks })) {
    for (const wait of step.waits) {
      if (wait.path) conflicts.push('@' + tasks[wait.index].agent + ' and @' + step.agent + ' overlap at ' + wait.path)
    }
  }
  check(!conflicts.length || mode !== 'parallel', conflicts.join('. ') + '. Split the paths or choose Auto.', 409)
  const content = [goal, ...tasks.map(({ agent, task, paths, after }) =>
    '@' + agent + (after ? ' · after @' + after.join(', @') : '') + ' · ' + paths.join(', ') + '\n' + task)].join('\n\n')
  check(content.length <= 12000, 'Shorten the plan to 12,000 characters.')
  return { content, mentions: [...seen], fleet: { goal, tasks, mode }, conflicts }
}
