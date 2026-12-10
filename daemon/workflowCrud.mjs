import { randomUUID } from 'node:crypto'
import { builtInWorkflows, courseworkWorkflow } from './template.mjs'
import { validateWorkflowGraph } from './workflowValidator.mjs'

function reject(status, message, errors) {
  throw Object.assign(new Error(message), { status, errors })
}

function checked(definition) {
  if (typeof definition.name !== 'string') reject(400,'A workflow name is required.',[{code:'invalid_workflow_name',message:'Enter a workflow name.'}])
  const result = validateWorkflowGraph(definition)
  if (!result.valid) reject(400, 'Invalid workflow graph.', result.errors)
  const {id,name,description='',nodes,edges,revision}=definition
  return {id,name,description,nodes,edges,revision}
}

// All preconditions and the write share the store's serialized transaction.
export function changeWorkflow(store, method, path, body = {}) {
  const match = /^\/api\/workflows(?:\/([^/]+)(?:\/(duplicate|reset))?)?$/.exec(path)
  if (!match) reject(404, 'Unknown workflow endpoint.')
  const [, id, action] = match
  if (!body || typeof body !== 'object' || Array.isArray(body)) reject(400,'Expected a workflow object.')
  return store.update(draft => {
    const graphs = draft.workflows
    if (!id && method === 'POST') {
      const candidate = checked({ ...body, id:body.id ?? randomUUID(), revision:1 })
      if (graphs.some(w=>w.id===candidate.id)) reject(409,'A workflow with that ID already exists.')
      graphs.push(candidate)
      return candidate
    }
    if (!id) reject(405, 'Unsupported workflow operation.')
    const index = graphs.findIndex(w=>w.id===id)
    if (index < 0) reject(404, 'Workflow not found.')
    const current = graphs[index]
    const builtIn = builtInWorkflows.find(graph => graph.id === id)
    if (body.revision !== undefined && body.revision !== (current.revision ?? 0)) {
      reject(409, 'This workflow was changed in another window. Reload it before saving.')
    }
    if (action === 'duplicate' && method === 'POST') {
      const clone = checked({...current,id:randomUUID(),name:current.name.slice(0,110)+' (copy)',revision:1})
      graphs.push(structuredClone(clone))
      return clone
    }
    const nextRevision = (current.revision ?? 0) + 1
    if (action === 'reset' && method === 'POST') {
      if (!builtIn) reject(409, 'Only a built-in workflow can be reset.')
      graphs[index] = {...structuredClone(builtIn),revision:nextRevision}
      return graphs[index]
    }
    if (!action && method === 'PUT') {
      if (body.id !== undefined && body.id !== id) reject(400,'The workflow ID cannot be changed.')
      graphs[index] = checked({...body,id,revision:nextRevision})
      return graphs[index]
    }
    if (!action && method === 'DELETE') {
      if (builtIn) reject(409,'A built-in workflow cannot be deleted.')
      if (draft.runs.some(r=>r.workflowId===id && ['running','waiting_approval'].includes(r.status))) {
        reject(409,'An active run still uses this workflow.')
      }
      // Preserve the original definition for older runs that predate snapshots.
      for (const run of draft.runs) if (run.workflowId===id && !run.workflowSnapshot) run.workflowSnapshot=structuredClone(current)
      // Pending todos need a usable workflow choice the next time they are reviewed.
      for (const todo of draft.todos) if (todo.workflowId===id && !todo.activeRunId && ['failed','pending_approval'].includes(todo.status)) {
        todo.workflowId=courseworkWorkflow.id; todo.updatedAt=new Date().toISOString()
      }
      graphs.splice(index,1)
      return {id}
    }
    reject(405,'Unsupported workflow operation.')
  })
}
