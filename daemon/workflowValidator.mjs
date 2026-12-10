// Shared by the daemon and the browser's lazy-loaded Studio. No I/O or mutation.
export const workflowProviders = ['claude','codex','zcode','dsh','antigravity','mock']
export const workflowInstaBoxProviders = ['claude','codex','mock','bash']
export const conditionPresets = ['lastStep.exitCode === 0','lastStep.exitCode !== 0','specFileExists']
export const roleDefaults = {spec:'claude',scaffold:'codex',repair:'codex'}
export const defaultPrompts = {
  spec:'Write SPEC.md in this workspace. Include requirements, acceptance criteria, and a verification plan. Stop after preparing the specification.',
  scaffold:'Read SPEC.md in this workspace, implement the approved requirements, and add runnable tests.',
  repair:'Read SPEC.md and the previous step diagnostics. Repair the project and its tests in this workspace.',
}
const opsTypes = ['github_sync','email_digest','email_send','file_archive','web_patrol']
const types = ['trigger','planner','agent_run','approval_gate','condition','loop_guard',...opsTypes]
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const text = (value,max) => typeof value === 'string' && value.trim().length > 0 && value.length <= max && !value.includes('\0')
const singleLine = (value,max) => text(value,max) && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)
const id = value => typeof value === 'string' && /^[\w-]{1,80}$/.test(value) && !(value in Object.prototype)
const branches = {condition:['true','false'],loop_guard:['retry','exhausted']}

export function workflowNodeTier(type) {
  if (type === 'email_send') return 'TIER_1_ORANGE_KEY_GATE'
  if (opsTypes.includes(type)) return 'TIER_0_SILENT_AUTO'
}

const modes = {
  github_sync: ['auto','rest','cli','mock'],
  email_digest: ['live','mock'],
  email_send: ['live','mock'],
  web_patrol: ['html','rss','instabox-browser','mock'],
  planner: ['briefing'],
}
const addresses = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?\.[a-z]{2,63}$/i
export function validEmailRecipients(value) {
  if (!singleLine(value, 600)) return false
  const recipients = value.split(',').map(address => address.trim())
  return recipients.length <= 20 && recipients.every(address => addresses.test(address))
}

export function validPatrolUrl(value) {
  if (!singleLine(value, 2000)) return false
  try {
    const url = new URL(value)
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password
  } catch { return false }
}

export function edgeBranch(edge) {
  return edge?.sourceHandle ?? edge?.label ?? undefined
}

export function safeWorkingSubpath(value) {
  if (value === undefined || value === '') return true
  if (typeof value !== 'string' || value.length > 450 || /^[\\/]/.test(value) || /[\x00-\x1f:*?"<>|]/.test(value)) return false
  return value.split(/[\\/]/).every(segment => segment === '.' ||
    (segment.length > 0 && !/[. ]$/.test(segment) && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(segment)))
}

export function validateWorkflowGraph(workflow) {
  const errors = []
  const issue = (code,message,nodeId,edgeId) => errors.push({code,message,...(typeof nodeId==='string'?{nodeId}:{}),...(typeof edgeId==='string'?{edgeId}:{})})
  if (!record(workflow) || !Array.isArray(workflow.nodes) || !Array.isArray(workflow.edges) ||
      workflow.nodes.length > 100 || workflow.edges.length > 160) {
    issue('invalid_graph','A workflow needs at most 100 nodes and 160 edges.')
    return {valid:false,errors}
  }
  const nodes = new Map(), edges = new Set(), outgoing = new Map()
  if (workflow.id !== undefined && !id(workflow.id)) issue('invalid_workflow_id','Choose a safe workflow ID of up to 80 characters.')
  if (workflow.name !== undefined && !singleLine(workflow.name,160)) issue('invalid_workflow_name','Enter a workflow name of 1–160 characters.')
  if (workflow.description !== undefined && (typeof workflow.description!=='string'||workflow.description.length>2000)) {
    issue('invalid_description','Keep the workflow description under 2,001 characters.')
  }
  const triggers = []
  for (const node of workflow.nodes) {
    if (!record(node)) { issue('invalid_node','Expected a node object.'); continue }
    const key = node.id
    if (!id(key)) { issue('invalid_node_id','Use a safe node identifier.',key); continue }
    if (nodes.has(key)) { issue('duplicate_node_id','This node ID is already in use.',key); continue }
    nodes.set(key,node)
    outgoing.set(key,[])
    if (!types.includes(node.type)) issue('unknown_node_type','Unsupported node type.',key)
    if (!Number.isFinite(node.position?.x) || !Number.isFinite(node.position?.y)) issue('invalid_position','Node coordinates must be finite numbers.',key)
    if (!singleLine(node.label,160)) issue('invalid_label','A node label must be one line of 1–160 characters.',key)
    const cfg = node.config
    if (!record(cfg)) { issue('invalid_config','Expected a configuration object.',key); continue }
    const supported = Object.hasOwn(modes, node.type) ? modes[node.type] : undefined
    if (supported && cfg.mode !== undefined && !supported.includes(cfg.mode)) issue('invalid_mode','Choose a supported node mode.',key)
    if (node.type === 'agent_run' || node.type === 'web_patrol') {
      if (cfg.executionTarget !== undefined && !['local','instabox'].includes(cfg.executionTarget)) issue('invalid_target','Choose Local or InstaBox.',key)
      if (cfg.snapshotBeforeRun !== undefined && typeof cfg.snapshotBeforeRun !== 'boolean') issue('invalid_snapshot','Choose whether to capture a snapshot.',key)
    }
    if (node.type === 'trigger') triggers.push(key)
    if (node.type === 'agent_run') {
      const validProvider = workflowProviders.includes(cfg.provider) ||
        cfg.executionTarget === 'instabox' && cfg.provider === 'bash' && !cfg.useDefaultProvider
      if (!validProvider || cfg.executionTarget === 'instabox' && !cfg.useDefaultProvider && !workflowInstaBoxProviders.includes(cfg.provider)) {
        issue('invalid_provider','Choose an agent provider supported by the execution target.',key)
      }
      if (!singleLine(cfg.role,80)) issue('invalid_role','Enter a single-line agent role (1–80 characters).',key)
      if (!text(cfg.promptTemplate,16000)) issue('invalid_prompt','Enter a prompt template (1–16000 characters).',key)
      if (!safeWorkingSubpath(cfg.workingSubpath)) issue('invalid_working_subpath','Use a relative subdirectory inside the approved workspace.',key)
      if (cfg.useDefaultProvider !== undefined && (typeof cfg.useDefaultProvider !== 'boolean' ||
        (cfg.useDefaultProvider && !Object.hasOwn(roleDefaults,cfg.role)))) issue('invalid_provider_default','Only built-in roles can inherit an agent default.',key)
      if (cfg.testCommand !== undefined && (!Array.isArray(cfg.testCommand) || !cfg.testCommand.length || cfg.testCommand.length>32 ||
        cfg.testCommand.some(arg=>!text(arg,2048)))) issue('invalid_test_command','Use a nonempty literal test argument list.',key)
    }
    if (node.type === 'approval_gate' && !text(cfg.summary,1200)) issue('invalid_gate_summary','Enter an approval summary (1–1200 characters).',key)
    if (node.type === 'condition' && !conditionPresets.includes(cfg.expression)) issue('invalid_expression','Unsupported condition expression.',key)
    if (node.type === 'loop_guard' && (!Number.isInteger(cfg.maxRetries) || cfg.maxRetries<1 || cfg.maxRetries>10)) {
      issue('invalid_retry_limit','Retry limit must be an integer from 1 to 10.',key)
    }
    if (['github_sync','email_digest'].includes(node.type) && cfg.createTodos !== undefined && typeof cfg.createTodos !== 'boolean') {
      issue('invalid_create_todos','Choose whether to create Todos.',key)
    }
    if (node.type === 'github_sync' && cfg.repositories !== undefined && (!Array.isArray(cfg.repositories) || cfg.repositories.length > 20 ||
        cfg.repositories.some(value => !singleLine(value, 200) || !/^[\w.-]+\/[\w.-]+$/.test(value)))) {
      issue('invalid_repositories','Enter up to 20 GitHub repositories as owner/name.',key)
    }
    if (node.type === 'email_digest') {
      if (cfg.unreadOnly !== undefined && typeof cfg.unreadOnly !== 'boolean') issue('invalid_unread_only','Choose whether to fetch only unread messages.',key)
      if (cfg.sinceDays !== undefined && (!Number.isInteger(cfg.sinceDays) || cfg.sinceDays < 1 || cfg.sinceDays > 30)) {
        issue('invalid_since_days','Choose a mail lookback of 1 to 30 days.',key)
      }
    }
    if (node.type === 'email_send') {
      if (!validEmailRecipients(cfg.to)) issue('invalid_email_recipient','Enter up to 20 comma-separated email addresses.',key)
      if (!singleLine(cfg.subject, 200)) issue('invalid_email_subject','Enter a single-line subject of 1–200 characters.',key)
      if (!text(cfg.body, 14000)) issue('invalid_email_body','Enter a message of 1–14000 characters.',key)
    }
    if (node.type === 'file_archive') {
      if (cfg.sourceDir !== undefined && cfg.sourceDir !== '' && !singleLine(cfg.sourceDir, 4096)) issue('invalid_archive_source','Enter a source directory.',key)
      if (cfg.dryRun !== undefined && typeof cfg.dryRun !== 'boolean') issue('invalid_archive_dry_run','Choose whether to preview moves.',key)
    }
    if (node.type === 'web_patrol' && cfg.urls !== undefined && (!Array.isArray(cfg.urls) || cfg.urls.length > 20 ||
        cfg.urls.some(value => !validPatrolUrl(value)))) issue('invalid_patrol_urls','Enter up to 20 HTTP(S) URLs without credentials.',key)
  }
  if (triggers.length !== 1) issue('trigger_count','A workflow must have exactly one trigger.',triggers[1] ?? triggers[0])
  for (const edge of workflow.edges) {
    if (!record(edge)) { issue('invalid_edge','Expected an edge object.'); continue }
    if (!id(edge.id)) issue('invalid_edge_id','Use a safe edge identifier.',undefined,edge.id)
    if (edges.has(edge.id)) issue('duplicate_edge_id','This edge ID is already in use.',undefined,edge.id)
    edges.add(edge.id)
    if (!nodes.has(edge.source) || !nodes.has(edge.target)) { issue('dangling_edge','Both ends of this edge must exist.',undefined,edge.id); continue }
    if (edge.source===edge.target) issue('self_loop','A node cannot connect to itself.',edge.source,edge.id)
    const allowed = branches[nodes.get(edge.source).type]
    const branch = edgeBranch(edge)
    const existing = outgoing.get(edge.source)
    if (Array.isArray(allowed)) {
      if (!allowed.includes(branch) || (edge.label != null && edge.sourceHandle != null && edge.label!==edge.sourceHandle)) {
        issue('invalid_branch','Choose one of the named output branches: '+allowed.join(', ')+'.',edge.source,edge.id)
      } else if (existing.some(other=>edgeBranch(other)===branch)) issue('duplicate_branch','This output branch already has an edge.',edge.source,edge.id)
    } else {
      if (existing.length) issue('multiple_outputs','This node accepts only one outgoing edge.',edge.source,edge.id)
      if (branch != null && branch !== '' && branch !== 'out') issue('invalid_branch','Ordinary nodes use their single output.',edge.source,edge.id)
    }
    existing.push(edge)
  }
  if (triggers.length) {
    const reached=new Set(), queue=[...triggers]
    while(queue.length) {
      const key=queue.pop()
      if (reached.has(key)) continue
      reached.add(key)
      for(const edge of outgoing.get(key)) queue.push(edge.target)
    }
    for(const key of nodes.keys()) if(!reached.has(key)) issue('unreachable_node','Connect this node to the trigger.',key)
  }
  // Every possible cycle must consume a guard's finite retry budget. Removing
  // only retry edges also catches cycles which repeatedly take an exhausted exit.
  const color=new Map()
  function visit(key) {
    color.set(key,1)
    const node=nodes.get(key)
    for(const edge of outgoing.get(key)) {
      if(node.type==='loop_guard' && Number.isInteger(node.config?.maxRetries) && node.config.maxRetries>=1 &&
        node.config.maxRetries<=10 && edgeBranch(edge)==='retry') continue
      if(color.get(edge.target)===1) issue('unguarded_cycle','This cycle can run without consuming a bounded retry.',edge.target,edge.id)
      else if(!color.has(edge.target)) visit(edge.target)
    }
    color.set(key,2)
  }
  for(const key of nodes.keys()) if(!color.has(key)) visit(key)
  return {valid:!errors.length,errors}
}

// Applied only when loading existing 4A data. New requests go directly to the
// strict validator. Preserve custom values and leave unsafe cycles for repair.
export function upgradeLegacyWorkflow(workflow) {
  const copy = structuredClone(workflow)
  if (!Array.isArray(copy?.nodes) || !Array.isArray(copy.edges)) return copy
  const byId=new Map()
  for(const [i,node] of copy.nodes.entries()) {
    if(!record(node)) continue
    byId.set(node.id,node)
    node.position ??= {x:(i%5)*256+32,y:Math.floor(i/5)*176+96}
    node.config ??= {}
    node.label ??= node.id
    const cfg=node.config
    if(node.type==='agent_run' && record(cfg) && Object.hasOwn(roleDefaults,cfg.role)) {
      if(cfg.provider===undefined) {cfg.provider=roleDefaults[cfg.role];cfg.useDefaultProvider=true}
      cfg.promptTemplate ??= defaultPrompts[cfg.role]
    }
    if(node.type==='approval_gate' && record(cfg)) cfg.summary ??= 'Approve the specification in the selected workspace?'
  }
  const used = new Set(copy.edges.map(edge=>edge?.id))
  for(const [i,edge] of copy.edges.entries()) {
    if(!record(edge)) continue
    if(!edge.id) {
      let candidate='legacy-edge-'+(i+1)
      while(used.has(candidate)) candidate+='-'
      edge.id=candidate; used.add(candidate)
    }
    if(byId.get(edge.source)?.type==='loop_guard' && edgeBranch(edge)===undefined) edge.label='retry'
  }
  return copy
}
