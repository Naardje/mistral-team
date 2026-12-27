import type { Balance, Side } from '../types'

export type Window = { percentUsed: number; resetsAt?: string | null }

/** What is left of the tightest window; one that has reset since is full again. */
export const leftOf = (windows: readonly Window[], now: number): number | null => {
  const left = windows
    .filter(window => Number.isFinite(window.percentUsed))
    .map(({ percentUsed, resetsAt }) =>
      resetsAt && Date.parse(resetsAt) <= now ? 100 : Math.min(100, Math.max(0, 100 - percentUsed)),
    )

  return left.length === 0 ? null : Math.round(Math.min(...left))
}

/** Mistral's `/v1/billing/budget`: the month, and shorter windows inside it. */
export const readBudget = (text: string): Window[] => {
  let budget: any
  try {
    budget = JSON.parse(text)?.vibe_budget
  } catch {
    return []
  }
  const hasAllowance = budget?.included ?? budget?.initial_budget > 0
  if (!hasAllowance) return []
  const windows = Array.isArray(budget.windows) ? budget.windows : []

  return [
    { percentUsed: budget.usage_percentage, resetsAt: budget.reset_at },
    ...windows.map((window: any) => ({
      percentUsed: window?.usage_percentage,
      resetsAt: window?.resets_at,
    })),
  ].filter(window => typeof window.percentUsed === 'number')
}

/** The team's share of the work, 0 to 100 in steps of 5: its part of all that is left. */
export const shareOf = (claude: Side, mistral: Side): number => {
  if (mistral.isRefused) return 0
  // A side that gives no figure counts as half full.
  const c = claude.left ?? 50
  const m = mistral.left ?? 50
  if (c + m === 0) return 50

  return Math.round((m / (c + m)) * 20) * 5
}

const figure = (side: Side) => (side.left === null ? 'unknown (counted as 50%)' : `${side.left}%`)

export const balanceNote = ({ claude, mistral, share }: Balance): string => {
  if (mistral.isRefused) {
    return `<mistral_team_balance>
Mistral refuses the key, so the team cannot work now. Do the work yourself and do not delegate.
</mistral_team_balance>`
  }

  return `<mistral_team_balance>
Usage left, read for this message: Claude ${figure(claude)}, Mistral ${figure(mistral)}.
Split the coding work of this message: about ${share}% for the Mistral team, ${100 - share}% for you. This replaces the split of earlier messages.
</mistral_team_balance>`
}

export const balanceLine = ({ claude, mistral, share }: Balance): string => {
  if (mistral.isRefused) return 'Mistral weigert de sleutel: Claude doet al het werk.'
  const over = (side: Side) => (side.left === null ? 'onbekend' : `${side.left}%`)

  return `Verbruik over: Claude ${over(claude)} · Mistral ${over(mistral)}. Werk: Claude ${100 - share}% · Mistral ${share}%`
}
