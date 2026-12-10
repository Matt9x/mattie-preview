import { create } from 'zustand'

export type ShowcaseAct = 'idle' | 'noise' | 'calm' | 'intervention' | 'passage' | 'reunion'

interface ShowcasePresentation {
  act: ShowcaseAct
  shieldedCount: number
  elapsedMs: number
  skip(): void
}

export const useShowcasePresentation = create<ShowcasePresentation>(() => ({
  act: 'idle',
  shieldedCount: 0,
  elapsedMs: 0,
  skip: () => {},
}))
