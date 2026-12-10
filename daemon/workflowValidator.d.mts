export interface WorkflowIssue {code:string;message:string;nodeId?:string;edgeId?:string}
export function validateWorkflowGraph(workflow:unknown): { valid:boolean;errors:WorkflowIssue[] }
export function edgeBranch(edge:{sourceHandle?:string|null;label?:string}):string|undefined
export function workflowNodeTier(type:string):'TIER_0_SILENT_AUTO'|'TIER_1_ORANGE_KEY_GATE'|undefined
export const workflowProviders: string[]
export const workflowInstaBoxProviders: string[]
export const conditionPresets: string[]
export const roleDefaults: Record<string,string>
export const defaultPrompts: Record<string,string>
