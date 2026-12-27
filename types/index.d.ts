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
  /** The session that started it: a fork of the conversation leaves it alone. */
  session: string
  isForClaude: boolean
  /** Whether Claude has been told how it ended. */
  isReported: boolean
  /** How often a restart of the session or the mod picked it up again. */
  resumes: number
}

export type Side = {
  /** Percent left of its tightest limit; null when it gives no figure. */
  left: number | null
  /** Whether it turned the request down, so it cannot do any work. */
  isRefused: boolean
}

export type Balance = {
  claude: Side
  mistral: Side
  /** Mistral's share of the work, in percent. */
  share: number
}

declare module 'claude-code' {
  interface PluginState {
    'mistral-team': { run: Shaped<Run | null>; balance: Balance | null }
  }
}
