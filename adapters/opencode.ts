// Turns what OpenCode knows about a session into the values of the rows.
// `opencode-tui.tsx` collects the data and draws them.
import { FIVE_HOURS, type Limit, type Plan, SEVEN_DAYS } from '../hooks/line.ts'

type Tokens = { input: number; output: number; reasoning: number; cache: { read: number; write: number } }
type ModelRef = { id: string; providerID: string }

export type Message = {
  id: string
  type: string
  status?: string
  time: { created: number }
  model?: ModelRef
  tokens?: Tokens
  native?: Record<string, unknown>
}

export type Reading = { at: number; limits: Limit[] }

type Meter = { percent: number; resetsAt: number }
export type GoUsage = { rolling: Meter; weekly: Meter; monthly: Meter }

const CLAUDE_WINDOWS = { five_hour: FIVE_HOURS, seven_day: SEVEN_DAYS } as const

// The Claude Agent provider passes on the subscription's windows with some of
// its responses, as `native.rateLimit.unifiedWindows`.
function claudeLimits(native: Message['native']): Limit[] {
  const rateLimit = native?.rateLimit as { unifiedWindows?: Record<string, unknown> } | undefined
  const windows = rateLimit?.unifiedWindows

  return Object.entries(CLAUDE_WINDOWS).flatMap(([kind, seconds]) => {
    const found = windows?.[kind] as { utilization?: unknown; resetsAt?: unknown } | undefined
    if (typeof found?.utilization !== 'number' || typeof found.resetsAt !== 'number') return []

    return [{ percentUsed: found.utilization * 100, resetsAt: found.resetsAt, seconds }]
  })
}

export function claudeReading(messages: readonly Pick<Message, 'time' | 'native'>[]): Reading | undefined {
  let newest: Reading | undefined
  for (const { native, time } of messages) {
    if (newest && time.created <= newest.at) continue
    const limits = claudeLimits(native)
    if (limits.length > 0) newest = { at: time.created, limits }
  }

  return newest
}

// The monthly allowance runs from the same day a month earlier, or from that
// month's last day when it is shorter.
function monthBefore(resetsAt: number): number {
  const end = new Date(resetsAt)
  const start = new Date(resetsAt)
  start.setUTCDate(1)
  start.setUTCMonth(start.getUTCMonth() - 1)
  const lastDay = new Date(Date.UTC(start.getUTCFullYear(), start.getUTCMonth() + 1, 0)).getUTCDate()
  start.setUTCDate(Math.min(end.getUTCDate(), lastDay))

  return start.getTime()
}

export function goLimits(go: GoUsage | undefined): Limit[] {
  if (!go) return []
  const limit = ({ percent, resetsAt }: Meter, seconds: number): Limit => ({
    percentUsed: percent,
    resetsAt: resetsAt / 1000,
    seconds,
  })

  return [
    limit(go.rolling, FIVE_HOURS),
    limit(go.weekly, SEVEN_DAYS),
    limit(go.monthly, (go.monthly.resetsAt - monthBefore(go.monthly.resetsAt)) / 1000),
  ]
}

// A window past its reset does not say how much is used, so it is left out.
export function plans(claude: Limit[], go: Limit[], now: number): Plan[] {
  const current = (limits: Limit[]) => limits.filter(limit => limit.resetsAt > now)

  return [
    { name: 'Claude', limits: current(claude) },
    { name: 'Go', limits: current(go) },
  ]
}

// The response whose tokens fill the context window: the latest one since the
// last compaction and before the point the session is reverted to. OpenCode
// picks the same one for its own context figure, so the two agree.
export function lastResponse(messages: readonly Message[], revertedTo?: string) {
  const sorted = messages.toSorted((a, b) => a.time.created - b.time.created)
  const boundary = sorted.findIndex(({ id }) => id === revertedTo)
  if (revertedTo !== undefined && boundary < 0) return undefined
  const kept = boundary < 0 ? sorted : sorted.slice(0, boundary)
  const compaction = kept.findLastIndex(({ type, status }) => type === 'compaction' && status === 'completed')

  return kept.slice(compaction + 1).findLast(({ type, tokens }) => type === 'assistant' && tokens)
}

export function contextPercent(tokens: Tokens | undefined, window: number | undefined): number | undefined {
  if (!tokens || !window) return undefined
  const { input, output, reasoning, cache } = tokens

  return ((input + output + reasoning + cache.read + cache.write) / window) * 100
}
