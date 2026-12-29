import type { AgentId, CommsRoom } from '../../src/ui/comms/commsTypes'
export interface FleetTask { agent: AgentId; task: string; paths: string[]; after?: AgentId[] }
export interface FleetPlan { goal: string; tasks: FleetTask[]; mode: 'parallel' | 'serial' | 'auto' }
export function validPrerequisites(after: unknown, earlier: ReadonlySet<string>): after is AgentId[] | undefined
export function fleetOrder(plan: FleetPlan): { agent: AgentId; level: number; waits: { index: number; path?: string }[] }[]
export function executeFleet(plan: FleetPlan, signal: AbortSignal,
  turn: (task: FleetTask) => Promise<{ status: string } | undefined>): Promise<string[]>
export const privatePath: RegExp
export function containsPath(parent: string, child: string): boolean
export function validateFleet(room: CommsRoom, input: FleetPlan): {
  content: string; mentions: AgentId[]; fleet: FleetPlan; conflicts: string[]
}
