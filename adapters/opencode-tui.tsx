/** @jsxImportSource @opentui/solid */
// The TUI plugin for OpenCode: draws the rows under the prompt.
// https://opencode.ai/docs/build/plugins/cli
import { execFile } from 'node:child_process'
import { homedir } from 'node:os'

import { Plugin } from '@opencode/plugin/tui'
import { createEffect, createMemo, createSignal, For, on, onCleanup } from 'solid-js'

import { render } from '../hooks/line.ts'
import { gitCommand, parsePlace, type Place } from '../hooks/place.ts'
import type { Tone } from '../types/index.d.ts'
import { claudeReading, contextPercent, goLimits, type GoUsage, plans, type Reading } from './opencode.ts'

const REFRESH_MS = 30_000

function locate(cwd: string): Promise<Place> {
  const [git = 'git', ...args] = gitCommand(cwd)

  return new Promise(resolve => {
    execFile(git, args, { encoding: 'utf8', timeout: 1000 }, (error, stdout) =>
      resolve(parsePlace(error ? undefined : stdout, cwd, homedir())),
    )
  })
}

function tones({ theme }: Plugin.Context) {
  const { text, diff } = theme

  return {
    label: { fg: text.muted },
    place: { fg: text.base, bold: true },
    worktree: { fg: text.feedback.warning.base },
    branch: { fg: text.feedback.info.base },
    model: { fg: theme.hue.accent[200], bold: true },
    muted: { fg: text.muted },
    faint: { fg: text.faint },
    added: { fg: diff.text.added },
    removed: { fg: diff.text.removed },
    good: { fg: text.feedback.success.base },
    warn: { fg: text.feedback.warning.base },
    bad: { fg: text.feedback.error.base },
  } satisfies Record<Tone, object>
}

export default Plugin.define({
  id: 'desyncdotdev.statusline',
  setup(context) {
    const { client, data, ui } = context
    // Goes up with each refresh, so the times and the git branch keep up.
    const [tick, setTick] = createSignal(0)
    const [go, setGo] = createSignal<GoUsage>()
    // Shared by all sessions and kept on disk, so a new session shows the
    // latest reading before its own first response.
    const [saved, save] = context.storage.store<{ claude?: Reading }>('limits', { initial: {} })

    // Null when no OpenCode account is connected. A failed request keeps the last reading.
    async function refresh() {
      setTick(n => n + 1)
      const location = context.location ?? data.location.default()
      const usage = await client.experimental.usage.limits({ location }).catch(() => undefined)
      if (usage) setGo(usage.data?.go)
    }

    function StatusLine() {
      const sessionID = createMemo(() => {
        const route = ui.router.current()

        return route.type === 'session' ? route.sessionID : undefined
      })
      const session = () => {
        const id = sessionID()

        return id ? data.session.get(id) : undefined
      }
      const location = () => session()?.location ?? context.location ?? data.location.default()
      const messages = createMemo(() => {
        const id = sessionID()

        return id ? data.session.message.list(id) : []
      })
      const model = createMemo(() => {
        const ref = ui.model.current()
        const info = data.location.model
          .list(location())
          ?.find(({ id, providerID }) => id === ref?.modelID && providerID === ref?.providerID)

        return { ref, info }
      })

      const cwd = createMemo(() => location().directory)
      const [place, setPlace] = createSignal<Place>()
      createEffect(
        on([cwd, tick], ([directory]) => {
          let isStale = false
          onCleanup(() => (isStale = true))
          void locate(directory).then(found => !isStale && setPlace(found))
        }),
      )

      createEffect(() => {
        const reading = claudeReading(messages())
        if (reading && reading.at > (saved.claude?.at ?? 0)) {
          void save(draft => {
            draft.claude = reading
          })
        }
      })

      const rows = createMemo(() => {
        tick()
        const now = Date.now() / 1000
        const { ref, info } = model()
        const id = sessionID()
        const cost = id ? data.session.cost(id) : 0

        return render({
          ...(place() ?? { dir: ui.format.path(cwd()) }),
          now,
          model: info?.name ?? ref?.modelID ?? 'no model',
          effort: ref?.variant ?? info?.experimental?.defaultVariant,
          contextPercent: contextPercent(messages(), info?.limit.context),
          plans: plans(saved.claude?.limits ?? [], goLimits(go()), now),
          // A subscription's models have no prices, so there is no cost to show.
          costUsd: cost > 0 || info?.cost.length ? cost : undefined,
        })
      })
      const tone = createMemo(() => tones(context))

      return (
        <box flexDirection="column" flexShrink={0} paddingLeft={2} paddingRight={2}>
          <For each={rows()}>
            {row => (
              <text wrapMode="none" height={1} overflow="hidden">
                <For each={row}>
                  {({ text, tone: name }) => <span style={name ? tone()[name] : { fg: context.theme.text.base }}>{text}</span>}
                </For>
              </text>
            )}
          </For>
        </box>
      )
    }

    const timer = setInterval(() => void refresh(), REFRESH_MS)
    const stop = data.on('session.execution.succeeded', () => void refresh())
    // The footer slots of the prompt are a single line, so the rows go under the whole app.
    const remove = ui.slot({ append: 'app', render: () => <StatusLine /> })
    void refresh()

    return () => {
      clearInterval(timer)
      stop()
      remove()
    }
  },
})
