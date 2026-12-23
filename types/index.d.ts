export type RoleId =
  | 'assistant'
  | 'sub1'
  | 'sub2'
  | 'implementer'
  | 'reviewer'
  | 'tester'

export type Member = {
  id: RoleId
  status: 'idle' | 'busy' | 'done' | 'failed'
  /** The last thing it did or said, on one line. */
  note: string
}

export type Run = {
  id: string
  task: string
  phase: 'running' | 'ready' | 'rejected' | 'empty' | 'failed' | 'stopped' | 'applied'
  round: number
  members: Member[]
  summary: string
  /** The team's own git worktree, outside the project. */
  worktree: string
  root: string
  folder: string
}

declare module 'claude-code' {
  interface PluginState {
    'mistral-team': { run: Shaped<Run | null> }
  }
}
