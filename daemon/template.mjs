import { defaultPrompts, roleDefaults } from './workflowValidator.mjs'

function agent(role) {
  return {role,provider:roleDefaults[role],useDefaultProvider:true,promptTemplate:defaultPrompts[role]}
}

function node(id, type, label, x, y, config = {}) {
  return { id, type, label, position: { x, y }, config }
}

function edge(source, target, label) {
  return { id: source + '-' + target, source, target, ...(label ? { label } : {}) }
}

export const courseworkWorkflow = {
  id: 'coursework-lab-pipeline',
  name: 'Coursework Lab Pipeline',
  description: 'Prepare a specification, review it at the desk, implement and verify the coursework.',
  nodes: [
    node('trigger', 'trigger', 'Approved assignment', 32, 120),
    node('spec_agent', 'agent_run', 'Write SPEC.md', 304, 120, agent('spec')),
    node('spec_gate', 'approval_gate', 'Review specification', 576, 120, {summary:'Approve the specification in the selected workspace?'}),
    node('scaffold_agent', 'agent_run', 'Implement coursework', 848, 120, agent('scaffold')),
    node('test_check', 'condition', 'Tests passed?', 1120, 120, { expression: 'lastStep.exitCode === 0' }),
    node('loop_guard', 'loop_guard', 'Retry budget', 1120, 328, { maxRetries: 3 }),
    node('repair_agent', 'agent_run', 'Repair and retest', 848, 328, agent('repair')),
  ],
  edges: [
    edge('trigger', 'spec_agent'), edge('spec_agent', 'spec_gate'), edge('spec_gate', 'scaffold_agent'),
    edge('scaffold_agent', 'test_check'), edge('test_check', 'loop_guard', 'false'),
    edge('loop_guard', 'repair_agent', 'retry'), edge('repair_agent', 'test_check'),
  ],
}

export const dailyBriefingWorkflow = {
  id: 'daily-briefing-pipeline',
  name: 'Daily Briefing Pipeline',
  description: 'Read GitHub and mail, check followed pages, and deliver a morning digest to Inbox and Mattie Lead.',
  nodes: [
    node('trigger', 'trigger', 'Morning briefing', 32, 120),
    node('github', 'github_sync', 'GitHub activity', 304, 120),
    node('email', 'email_digest', 'Important mail', 576, 120),
    node('patrol', 'web_patrol', 'Web patrol', 848, 120),
    node('digest', 'planner', 'Morning Digest', 1120, 120, {mode:'briefing'}),
  ],
  edges: [edge('trigger','github'), edge('github','email'), edge('email','patrol'), edge('patrol','digest')],
}

export const builtInWorkflows = [courseworkWorkflow, dailyBriefingWorkflow]
