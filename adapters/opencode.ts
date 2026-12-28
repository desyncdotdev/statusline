// Turns what OpenCode knows about a session into the values of the rows.
// `opencode-tui.tsx` collects the data and draws them.
import { FIVE_HOURS, type Limit, type Plan, SEVEN_DAYS } from '../hooks/line.ts'

type Tokens = { input: number; cache: { read: number; write: number } }

export type Message = {
  type: string
  time: { created: number }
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

export function claudeReading(messages: readonly Message[]): Reading | undefined {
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

// The prompt of the last request, which is what fills the context window.
export function contextPercent(messages: readonly Message[], window: number | undefined): number | undefined {
  if (!window) return undefined

  let last: { at: number; tokens: Tokens } | undefined
  for (const { type, tokens, time } of messages) {
    if (type === 'assistant' && tokens && (!last || time.created > last.at)) last = { at: time.created, tokens }
  }
  if (!last) return undefined
  const { input, cache } = last.tokens

  return ((input + cache.read + cache.write) / window) * 100
}
