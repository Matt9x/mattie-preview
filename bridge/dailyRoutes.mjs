import { RequestError } from './slotManager.mjs'

export const dailyPath = path => /^\/api\/(?:knowledge|planning|focus)(?:\/|\?|$)/.test(path)
const focusActions = new Set(['start', 'pause', 'resume', 'stop', 'adjust'])

export async function routeDaily(method, path, payload, { knowledge, workbench }) {
  const { pathname, searchParams } = new URL(path, 'http://127.0.0.1')
  const body = payload ?? {}
  if (typeof body !== 'object' || Array.isArray(body)) throw new RequestError(400, 'Expected a JSON object.')
  switch (method + ' ' + pathname) {
    case 'GET /api/knowledge/status':
      return knowledge.getKnowledgeStatus()
    case 'PUT /api/knowledge/folders':
      if (!Array.isArray(body.folders)) throw new RequestError(400, 'Provide a folders array.')
      await knowledge.setKnowledgeFolders(body.folders)
      return knowledge.reindexKnowledge()
    case 'POST /api/knowledge/reindex':
      return knowledge.reindexKnowledge()
    case 'GET /api/knowledge/search':
      return { results: await knowledge.searchKnowledge(searchParams.get('q') ?? '', {
        courseCode: searchParams.get('course') || undefined,
      }) }
    case 'GET /api/planning/today':
      return { plan: await (await workbench()).dayPlanner.getToday() }
    case 'POST /api/planning/today/generate':
      return { plan: await (await workbench()).dayPlanner.generateToday() }
    case 'POST /api/planning/timetable/import-ics':
      if (typeof body.icsText !== 'string') throw new RequestError(400, 'Provide calendar text.')
      return (await workbench()).dayPlanner.importIcs(body.icsText)
    case 'GET /api/planning/reviews':
      return (await workbench()).weeklyReview.list()
    case 'POST /api/planning/weekly-review/run':
      return (await workbench()).weeklyReview.run()
    case 'GET /api/focus/state':
      return (await workbench()).focusStore.getState()
  }
  const block = pathname.match(/^\/api\/planning\/today\/blocks\/([^/]+)$/)
  if (method === 'PATCH' && block) {
    return { plan: await (await workbench()).dayPlanner.patchTodayBlock(decodeURIComponent(block[1]), body) }
  }
  const proposal = pathname.match(/^\/api\/planning\/memory-proposals\/([^/]+)\/resolve$/)
  if (method === 'POST' && proposal) {
    if (!['accept', 'dismiss'].includes(body.action)) throw new RequestError(400, 'Choose accept or dismiss.')
    return (await workbench()).weeklyReview.resolveProposal(decodeURIComponent(proposal[1]), body.action)
  }
  const focus = pathname.match(/^\/api\/focus\/([^/]+)$/)
  if (method === 'POST' && focusActions.has(focus?.[1])) {
    const store = (await workbench()).focusStore
    return store[focus[1]](body)
  }
  throw new RequestError(404, 'Unknown daily engine endpoint.')
}
