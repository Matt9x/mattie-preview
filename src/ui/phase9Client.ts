import { bridgeHttpOrigin } from './phase7Client'

export type PlanStatus = 'draft' | 'confirmed' | 'in_progress' | 'completed'
export type BlockStatus = 'planned' | 'in_progress' | 'completed' | 'skipped'
export type PlanBlock = {
  id: string
  type: 'fixed' | 'deep_work' | 'study' | 'review' | 'break'
  title: string
  startAt: string
  endAt: string
  todoId?: string
  courseCode?: string
  priority?: 'high' | 'medium' | 'low'
  status: BlockStatus
}
export type DailyPlan = { date: string; timeZone?: string; status: PlanStatus; blocks: PlanBlock[] }

export type KnowledgeFolder = { id: string; path: string; label: string; courseCode?: string; enabled: boolean }
export type KnowledgeStatus = {
  folders: KnowledgeFolder[]
  fileCount: number
  chunkCount: number
  warnings: { filePath: string; message: string }[]
  lastIndexedAt?: string | null
}
export type KnowledgeResult = {
  filePath: string
  fileName: string
  citation: string
  snippet: string
  score: number
  lineStart?: number
  page?: number
}

export type MemoryProposal = { id: string; section: string; content: string; status: 'pending' | 'accepted' | 'dismissed' }
export type WeeklyReview = { id: string; week: string; filePath: string; markdown: string; proposals: MemoryProposal[] }
export type ReviewList = { reviewDir: string; reviews: WeeklyReview[] }

export async function getTodayPlan(endpoint: string): Promise<DailyPlan | null> {
  const origin = bridgeHttpOrigin(endpoint)
  if (!origin) throw new Error('Connect to Mattie’s local bridge to read today’s plan.')
  const response = await fetch(origin + '/api/planning/today', {
    credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(4000),
  })
  if (!response.ok) throw new Error('Could not read today’s plan.')
  const { plan } = await response.json() as { plan: DailyPlan | null }
  return plan
}
