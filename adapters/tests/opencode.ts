import assert from 'node:assert/strict'
import { test } from 'node:test'

import { render } from '../../hooks/line.ts'
import { claudeCache, claudeReading, contextPercent, goLimits, lastResponse, plans } from '../opencode.ts'

const HOUR = 3600
const DAY = 24 * HOUR
const NOW = Date.UTC(2026, 11, 28, 10) / 1000

const response = (created: number, utilization?: number) => ({
  id: `msg_${created}`,
  type: 'assistant',
  time: { created },
  tokens: { input: 2, output: 1, reasoning: 1, cache: { read: 40_000, write: created } },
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
    'limit Claude 5h 80% · resets 2h0m · ▲ deficit 1h0m   7d 40% · resets 3d5h · ✓ surplus 23h',
    'limit Go     5h 30% · resets 2h0m · ✓ surplus 1h30m   7d 100% · resets 3d5h · ▲ deficit 3d5h   31d 50% · resets 10d0h · ✓ surplus 5d12h',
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

test('one plan on its own has one space after its name', () => {
  assert.match(rows(claudeReading([response(1, 0.8)]))[0] ?? '', /^limit Claude 5h /)
  assert.match(rows(undefined, GO)[0] ?? '', /^limit Go 5h /)
})

const compaction = (created: number, status: string) => ({
  id: `msg_${created}`,
  type: 'compaction',
  status,
  time: { created },
})

test('the context use comes from all tokens of the last response', () => {
  const last = lastResponse([response(9_996), response(1)])

  assert.equal(last?.id, 'msg_9996')
  assert.equal(contextPercent(last?.tokens, 200_000), 25)
  assert.equal(contextPercent(undefined, 200_000), undefined)
  assert.equal(contextPercent(last?.tokens, undefined), undefined)
})

test('responses from before a completed compaction do not count', () => {
  assert.equal(lastResponse([response(1), compaction(2, 'completed')]), undefined)
  assert.equal(lastResponse([response(1), compaction(2, 'failed')])?.id, 'msg_1')
  assert.equal(lastResponse([response(1), compaction(2, 'completed'), response(3)])?.id, 'msg_3')
})

test('responses from the point of a revert onwards do not count', () => {
  assert.equal(lastResponse([response(1), response(2), response(3)], 'msg_2')?.id, 'msg_1')
  assert.equal(lastResponse([response(3)], 'msg_2'), undefined)
})

const OPUS = { id: 'opus', providerID: 'claude-agent', name: 'Claude Opus 5.6' }
const cached = {
  ...response(NOW * 1000),
  model: OPUS,
  tokens: { input: 0, output: 500, reasoning: 0, cache: { read: 90_000, write: 10_000 } },
}
const cacheRow = (cache: ReturnType<typeof claudeCache>, now: number) =>
  render({ now, dir: '~', model: 'Opus', cache })[2]?.map(segment => segment.text).join('')

test('the cache lasts an hour from the last request to Claude', () => {
  const cache = claudeCache(cached, OPUS)

  assert.equal(cacheRow(cache, NOW + 8 * 60), 'cache ✓ warm · expires 52m · cold costs +$0.78')
  assert.equal(cacheRow(cache, NOW + 52 * 60), 'cache ▲ expires 8m · cold costs +$0.78')
  assert.equal(cacheRow(cache, NOW + HOUR), 'cache ✕ cold · next request +$0.78')
})

test('after switching to another Claude model the cache is cold', () => {
  const cache = claudeCache(cached, { id: 'sonnet', providerID: 'claude-agent', name: 'Claude Sonnet 5.6' })

  assert.equal(cacheRow(cache, NOW), 'cache ✕ cold · next request +$0.39')
})

test('without a cache of a known lifetime there is no cache row', () => {
  const uncached = { ...cached, tokens: { ...cached.tokens, cache: { read: 0, write: 0 } } }

  assert.equal(claudeCache(cached, { id: 'glm-5.4', providerID: 'opencode-go', name: 'GLM-5.4' }), undefined)
  assert.equal(claudeCache(uncached, OPUS), undefined)
  assert.equal(claudeCache(undefined, OPUS), undefined)
})
