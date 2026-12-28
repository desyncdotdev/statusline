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
import { claudeCache, claudeReading, contextPercent, goLimits, type GoUsage, lastResponse, plans, type Reading } from './opencode.ts'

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

    // Another window may have saved a newer reading, so the times are compared
    // inside the update, which runs on the latest saved state.
    function keep(reading: Reading | undefined) {
      if (!reading || reading.at <= (saved.claude?.at ?? 0)) return
      save(draft => {
        if (reading.at > (draft.claude?.at ?? 0)) draft.claude = reading
      }).catch(() => undefined)
    }

    function currentLocation() {
      const route = ui.router.current()
      const session = route.type === 'session' ? data.session.get(route.sessionID) : undefined

      return session?.location ?? context.location ?? data.location.default()
    }

    // The limits are null when no OpenCode account is connected. A failed
    // request keeps the last reading, and a superseded one is ignored.
    let latest = 0
    async function refresh() {
      const ticket = ++latest
      setTick(n => n + 1)
      try {
        const usage = await client.experimental.usage.limits({ location: currentLocation() })
        if (ticket === latest) setGo(usage.data?.go)
      } catch {}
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
      const messages = createMemo(() => {
        const id = sessionID()

        return id ? data.session.message.list(id) : []
      })
      const modelInfo = (providerID?: string, modelID?: string) =>
        data.location.model
          .list(currentLocation())
          ?.find(model => model.id === modelID && model.providerID === providerID)
      const model = createMemo(() => {
        // A subagent has a model of its own, not the one selected in the prompt.
        const own = session()?.parentID ? session()?.model : undefined
        const ref = own ? { ...own, modelID: own.id } : ui.model.current()

        return { ref, info: modelInfo(ref?.providerID, ref?.modelID) }
      })
      const last = createMemo(() => lastResponse(messages(), session()?.revert?.messageID))
      const usedPercent = createMemo(() => {
        const response = last()

        return contextPercent(
          response?.tokens,
          modelInfo(response?.model?.providerID, response?.model?.id)?.limit.context,
        )
      })

      const cwd = createMemo(() => currentLocation().directory)
      createEffect(on(cwd, () => void refresh(), { defer: true }))
      const [place, setPlace] = createSignal<{ cwd: string; found: Place }>()
      createEffect(
        on([cwd, tick], ([directory]) => {
          let isStale = false
          onCleanup(() => (isStale = true))
          void locate(directory).then(found => !isStale && setPlace({ cwd: directory, found }))
        }),
      )

      // Connected to a remote server, git cannot find the directory on this
      // machine, but the server still knows the branch.
      const where = (): Place => {
        const current = place()
        const { dir, worktree, branch } =
          current?.cwd === cwd() ? current.found : { dir: ui.format.path(cwd()), worktree: undefined, branch: undefined }

        return { dir, worktree, branch: branch ?? data.location.vcs.info(currentLocation())?.branch.current }
      }

      createEffect(() => keep(claudeReading(messages())))

      const rows = createMemo(() => {
        tick()
        const now = Date.now() / 1000
        const { ref, info } = model()
        const id = sessionID()
        const cost = id ? data.session.cost(id) : 0

        return render({
          ...where(),
          now,
          model: info?.name ?? ref?.modelID ?? 'no model',
          effort: ref?.variant ?? info?.experimental?.defaultVariant,
          contextPercent: usedPercent(),
          plans: plans(saved.claude?.limits ?? [], goLimits(go()), now),
          // Free models and subscriptions report no cost, so there is none to show.
          costUsd: cost > 0 ? cost : undefined,
          cache: claudeCache(last(), info),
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
    const stops = [
      data.on('session.execution.succeeded', () => void refresh()),
      // Comes from every session, so subagents and other tabs count too.
      data.on('session.step.ended', ({ created, data: { native } }) => keep(claudeReading([{ time: { created }, native }]))),
    ]
    // The footer slots of the prompt are a single line, so the rows go under the whole app.
    const remove = ui.slot({ append: 'app', render: () => <StatusLine /> })
    void refresh()

    return () => {
      clearInterval(timer)
      latest++
      for (const stop of stops) stop()
      remove()
    }
  },
})
