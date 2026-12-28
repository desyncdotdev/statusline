import assert from 'node:assert/strict'
import { test } from 'node:test'

import { render } from '../../hooks/line.ts'
import { claudeReading, contextPercent, goLimits, plans } from '../opencode.ts'

const HOUR = 3600
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 28, 10) / 1000

const response = (created: number, utilization?: number) => ({
  type: 'assistant',
  time: { created },
  tokens: { input: 2, cache: { read: 40_000, write: created } },
  native:
    utilization === undefined
      ? undefined
      : {
          rateLimit: {
            unifiedWindows: {
              five_hour: { utilization, resetsAt: NOW + 2 * HOUR },
              seven_day: { utilization: 0.4, resetsAt: NOW + 77 * HOUR },
            },
          },
        },
})

const GO = {
  rolling: { percent: 30, resetsAt: (NOW + 2 * HOUR) * 1000 },
  weekly: { percent: 100, resetsAt: (NOW + 77 * HOUR) * 1000 },
  monthly: { percent: 50, resetsAt: (NOW + 10 * DAY) * 1000 },
}

const rows = (claude: ReturnType<typeof claudeReading>, go?: typeof GO) =>
  render({ now: NOW, dir: '~', model: 'Opus', plans: plans(claude?.limits ?? [], goLimits(go), NOW) })
    .slice(2)
    .map(row => row.map(segment => segment.text).join(''))

test('the newest response with limits gives the reading, in any order', () => {
  const messages = [response(3), response(2, 0.8), response(1, 0.1)]

  assert.equal(claudeReading(messages)?.at, 2)
  assert.deepEqual(claudeReading(messages.toReversed()), claudeReading(messages))
})

test('each connected plan gets its own row', () => {
  assert.deepEqual(rows(claudeReading([response(1, 0.8)]), GO), [
    'limit Claude  5h 80% · resets 2h0m · ▲ deficit 1h0m   7d 40% · resets 3d5h · ✓ surplus 23h',
    'limit Go      5h 30% · resets 2h0m · ✓ surplus 1h30m   7d 100% · resets 3d5h · ▲ deficit 3d5h   31d 50% · resets 10d0h · ✓ surplus 5d12h',
  ])
})

test('without a plan there is no limit row', () => {
  assert.deepEqual(rows(undefined), [])
})

test('a window past its reset is left out', () => {
  const [fiveHour, sevenDay] = claudeReading([response(1, 0.8)])?.limits ?? []

  assert.deepEqual(plans([fiveHour!, sevenDay!], [], NOW + 3 * HOUR)[0]?.limits, [sevenDay])
})

test('limits in a shape this does not know are left out', () => {
  const unknown = { ...response(1), native: { rateLimit: { unifiedWindows: { five_hour: { utilization: 'high' } } } } }

  assert.equal(claudeReading([unknown]), undefined)
})

test('a month that ends on the 31st starts on the last day of a shorter one', () => {
  const resetsAt = Date.UTC(2026, 2, 31)
  const monthly = goLimits({ ...GO, monthly: { percent: 1, resetsAt } })[2]

  assert.equal(monthly?.seconds, 31 * DAY)
})

test('the context use comes from the prompt of the last request', () => {
  assert.equal(contextPercent([response(1), response(9_998)], 200_000), 25)
  assert.equal(contextPercent([], 200_000), undefined)
})
