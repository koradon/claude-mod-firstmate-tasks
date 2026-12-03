import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { GroupId, Task } from '../types'

const PANE = 'tasks'
const POLL_MS = 3000
const DONE_SHOWN = 5
const TITLE_MAX = 60
const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'

const GROUPS: { id: GroupId; label: string }[] = [
  { id: 'inflight', label: 'W toku' },
  { id: 'decide', label: 'Do decyzji' },
  { id: 'ready', label: 'Do wdrożenia' },
  { id: 'blocked', label: 'Zablokowane' },
  { id: 'done', label: 'Zrobione' },
]

const tasksRef = { plugin: 'firstmate-tasks', key: 'tasks' } as const
const tasks = atom(tasksRef, [] as Task[])
const open = atom({ plugin: 'firstmate-tasks', key: 'open' } as const, [] as string[])
const hidden = atom({ plugin: 'firstmate-tasks', key: 'hidden' } as const, false)
// Bumped whenever the pane opens or closes, so the band redraws after the engine's record changed.
const tick = atom({ plugin: 'firstmate-tasks', key: 'tick' } as const, 0)

// A module has no atob or TextDecoder: decode the base64 hold reason by hand.
const decode = (b64: string): string => {
  const bytes: number[] = []
  let bits = 0
  let acc = 0
  for (const c of b64.replace(/=+$/, '')) {
    const v = B64.indexOf(c)
    if (v < 0) continue
    acc = (acc << 6) | v
    bits += 6
    if (bits >= 8) {
      bits -= 8
      bytes.push((acc >> bits) & 0xff)
      acc &= (1 << bits) - 1
    }
  }
  let out = ''
  for (let i = 0; i < bytes.length; ) {
    const b = bytes[i++]
    const next = () => (bytes[i++] ?? 0) & 0x3f
    if (b < 0x80) out += String.fromCharCode(b)
    else if (b < 0xe0) out += String.fromCharCode(((b & 0x1f) << 6) | next())
    else if (b < 0xf0) out += String.fromCharCode(((b & 0x0f) << 12) | (next() << 6) | next())
    else out += String.fromCodePoint(((b & 0x07) << 18) | (next() << 12) | (next() << 6) | next())
  }

  return out
}

const holdReason = (line: string): string => {
  const encoded = /\(hold: fm-hold-v1:([A-Za-z0-9+/]*={0,2})\)/.exec(line)?.[1]
  if (encoded !== undefined) return decode(encoded)

  return /\(hold: (.*?)\)(?= \(hold-kind|$)/.exec(line)?.[1] ?? ''
}

const PR_URL = /https?:\/\/[^\s)]+\/(?:pull|merge_requests)\/\d+/g

// The task line's own PR wins; else the newest one its body names.
const prFrom = (line: string, body: string): string =>
  line.match(PR_URL)?.[0] ?? body.match(PR_URL)?.at(-1) ?? ''

const prLabel = (url: string): string => {
  const pull = /\/pull\/(\d+)/.exec(url)?.[1]
  if (pull !== undefined) return `PR #${pull}`
  const mr = /\/merge_requests\/(\d+)/.exec(url)?.[1]

  return mr !== undefined ? `MR !${mr}` : 'PR'
}

const parse = (text: string): Task[] => {
  const out: Task[] = []
  const lines = text.split('\n')
  let section = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('## ')) {
      section = line.slice(3).trim()
      continue
    }
    const m = /^- \[[ x]\] (\S+) - (.*)$/.exec(line)
    if (!m || section === '') continue

    const rest = m[2]
    const title = rest.split(/ \((?:repo|kind|since|hold|reported): | blocked-by: /)[0]
    const repo = /\(repo: ([^)]+)\)/.exec(rest)?.[1] ?? ''
    const kind = /\(kind: ([^)]+)\)/.exec(rest)?.[1] ?? ''
    const isHeld = rest.includes('(hold: ')
    const isBlocked = rest.includes(' blocked-by: ')

    const body: string[] = []
    for (let j = i + 1; j < lines.length && /^\s/.test(lines[j]); j++) {
      if (!/^\s*(Captain hold |Origin: )/.test(lines[j])) body.push(lines[j].trim())
    }
    const desc = [holdReason(rest), body.join('\n').trim()].filter(Boolean).join('\n\n')

    let group: GroupId
    if (section === 'In flight') group = 'inflight'
    else if (section === 'Done') group = 'done'
    else if (isHeld || kind === 'captain') group = 'decide'
    else if (isBlocked) group = 'blocked'
    else group = 'ready'
    const pr = prFrom(rest, body.join('\n'))
    out.push({ id: m[1], title, repo, group, desc: desc || 'Brak opisu.', attn: false, status: '', who: '', phase: '', pr })
  }

  return out
}

// A worker's last status line says whether it needs the captain: these prefixes do.
const ATTENTION = ['needs-decision', 'blocked', 'failed', 'done', 'ready']

const lastStatus = (text: string): string => {
  const lines = text.split('\n').filter(l => l.trim() !== '')

  return lines.length > 0 ? lines[lines.length - 1].trim() : ''
}

const needsAttention = (status: string): boolean =>
  ATTENTION.includes(status.split(/[\s[:]/)[0])

// What the worker is doing right now, from its last status line. A worker parked on `paused` while
// its no-mistakes pipeline (review, tests, CI) runs is validating, not idle.
const VALIDATING = /no-mistakes|validation|pipeline|\bCI\b/i
const phaseOf = (status: string): string => {
  const state = status.split(/[\s[:]/)[0]
  if (state === 'needs-decision' || state === 'blocked' || state === 'failed') return 'czeka na Ciebie'
  if (state === 'done') return 'gotowe, PR czeka na merge'
  if (state === 'paused') return VALIDATING.test(status) ? 'walidacja' : 'wstrzymane'
  if (state === '') return ''

  return 'pracuje'
}

// Named agents: an explicit `agent=` line in the task's meta wins, else the id prefix of a routine.
const AGENT_BY_PREFIX: [string, string][] = [['dq-', 'data']]

const metaValue = (meta: string, key: string): string =>
  new RegExp(`^${key}=(.*)$`, 'm').exec(meta)?.[1].trim() ?? ''

const real = (value: string): string => (value === 'default' ? '' : value)

// Provider, model and effort of the worker (a `default` model or effort is left out), then the agent.
const who = (id: string, meta: string): string => {
  const provider = metaValue(meta, 'harness')
  const model = real(metaValue(meta, 'model'))
  const effort = real(metaValue(meta, 'effort'))
  const agent =
    metaValue(meta, 'agent') || AGENT_BY_PREFIX.find(([prefix]) => id.startsWith(prefix))?.[1] || ''

  return [provider, model, effort, agent].filter(Boolean).join(' · ')
}

// A persistent second mate keeps its own state, so its workers never reach this home's backlog:
// read each mate's live task records (a record exists only while the task is) and show them as work in flight.
const mateTasks = async ($: EngineInterface, cwd: string): Promise<Task[]> => {
  const out: Task[] = []
  for (const entry of await $.fs.list(`${cwd}/state`)) {
    if (!entry.name.endsWith('.meta')) continue
    const mateMeta = await $.fs.read(`${cwd}/state/${entry.name}`).catch(() => '')
    const home = metaValue(mateMeta, 'home')
    if (metaValue(mateMeta, 'kind') !== 'secondmate' || home === '') continue
    const mate = entry.name.slice(0, -'.meta'.length)

    let records: { name: string }[]
    try {
      records = await $.fs.list(`${home}/state`)
    } catch {
      continue
    }
    for (const rec of records) {
      if (!rec.name.endsWith('.meta')) continue
      const id = rec.name.slice(0, -'.meta'.length)
      const meta = await $.fs.read(`${home}/state/${rec.name}`).catch(() => '')
      const kind = metaValue(meta, 'kind')
      if (kind !== 'ship' && kind !== 'scout') continue
      const status = lastStatus(await $.fs.read(`${home}/state/${id}.status`).catch(() => ''))
      const project = metaValue(meta, 'project').split('/').pop() || ''
      out.push({
        id: `${mate}:${id}`,
        title: id,
        repo: project,
        group: 'inflight',
        desc: status || 'Brak statusu.',
        attn: needsAttention(status),
        status,
        who: who(id, `${meta}\nagent=${mate}`),
        phase: phaseOf(status),
        pr: metaValue(meta, 'pr') || (status.match(PR_URL)?.at(-1) ?? ''),
      })
    }
  }

  return out
}

const short = (title: string) =>
  title.length > TITLE_MAX ? title.slice(0, TITLE_MAX - 1) + '…' : title

async function show($: EngineInterface) {
  await update($, hidden, () => false)
  await $.store.set('hidden', false)
  await $.ui.open({ id: PANE, title: 'Zadania' })
  await update($, tick, n => n + 1)
}

async function hide($: EngineInterface) {
  await update($, hidden, () => true)
  await $.store.set('hidden', true)
  await $.ui.close({ id: PANE })
  await update($, tick, n => n + 1)
}

let poll: { cancel: () => void } | undefined
// When the poll last ran (or was last set up): a poll the engine dropped stops beating.
let beat = 0
// The session the state, command and pane were last set up for. A `/clear` fires no `session.start`
// and the managed `classic.SessionStart` hook above this module may never pass its event on, so the
// session id is the one signal that always changes: whatever notices it differ sets everything up afresh.
let setUpFor = ''
let starting = false

const sessionId = ($: EngineInterface, fallback: string): Promise<string> =>
  $.session.id().catch(() => fallback)

// Runs at session start and again whenever the session was replaced (`/clear`): the new session
// has none of the old one's state, command or pane, and the old poll may still be ticking.
async function start($: EngineInterface) {
  poll?.cancel()
  beat = await $.clock.now()
  setUpFor = await sessionId($, '')
  const cwd = await $.session.cwd()
  const file = `${cwd}/data/backlog.md`
  const isHome =
    (await $.fs.exists(`${cwd}/bin/fm-session-start.sh`)) &&
    (await $.fs.exists(file))
  if (!isHome) return

  await $.command.register({
    name: 'zadania',
    description: 'Pokaż panel zadań firstmate',
  })

  const refresh = async () => {
    try {
      beat = await $.clock.now()
      // The session was replaced under this timer: hand over to a fresh set-up instead of
      // feeding a state the new session does not draw from.
      if ((await sessionId($, setUpFor)) !== setUpFor) {
        void restart($)

        return
      }
      const text = await $.fs.read(file)
      const list = parse(text)
      // In-flight work is coloured by its worker's last status line, so each poll reads those too.
      for (const t of list) {
        if (t.group !== 'inflight') continue
        try {
          t.status = lastStatus(await $.fs.read(`${cwd}/state/${t.id}.status`))
        } catch {
          // no status line yet: the worker has said nothing, so nothing needs the captain
        }
        try {
          const meta = await $.fs.read(`${cwd}/state/${t.id}.meta`)
          t.who = who(t.id, meta)
          // the worker's recorded PR is the live truth, the backlog prose may lag behind it
          t.pr = metaValue(meta, 'pr') || t.pr
        } catch {
          // no meta yet: the provider is not known, so none is shown
        }
        // a worker reports its PR in the status line before the meta records it
        t.pr ||= t.status.match(PR_URL)?.at(-1) ?? ''
        t.attn = needsAttention(t.status)
        t.phase = phaseOf(t.status)
        if (t.status) t.desc = `${t.status}\n\n${t.desc}`
      }
      try {
        list.push(...(await mateTasks($, cwd)))
      } catch {
        // a mate's home unreadable for a moment: show the rest
      }
      // Compare with what the session's state holds now, never with a copy kept here: a state that
      // was emptied or replaced reads back as different, so the next poll fills it again.
      const { value } = await $.state.get(tasksRef)
      if (value !== undefined && JSON.stringify(value) === JSON.stringify(list)) return
      await update($, tasks, () => list)
    } catch {
      // backlog briefly missing or mid-write: keep what is drawn
    }
  }
  await refresh()
  poll = $.clock.every(POLL_MS, refresh)

  const isHidden = (await $.store.get('hidden')) === true
  await update($, hidden, () => isHidden)
  if (!isHidden) void $.ui.open({ id: PANE, title: 'Zadania' })
}

async function restart($: EngineInterface) {
  if (starting) return
  starting = true
  try {
    await start($)
  } catch {
    // retried by the next event or poll
  } finally {
    starting = false
  }
}

// Any event that reaches this module checks the set-up still belongs to the live session and the
// poll is still beating, and sets the mod up again when either is not so.
async function ensure($: EngineInterface) {
  if (starting) return
  try {
    const now = await $.clock.now()
    const id = await sessionId($, setUpFor)
    if (id === setUpFor && beat !== 0 && now - beat < POLL_MS * 4) return
  } catch {
    // checked again by the next event
    return
  }
  await restart($)
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await start($)

    return next(e)
  })

  on('classic.SessionStart', async ($, e, next) => {
    if (e.source === 'clear') {
      await restart($)
    }

    return next(e)
  })

  // The end of the old session: forget what was set up for it, so the next poll or event of the new one starts afresh.
  on('session.end', async ($, e, next) => {
    if (e.reason === 'clear') setUpFor = ''

    return next(e)
  })

  on('prompt.submit', async ($, e, next) => {
    await ensure($)

    return next(e)
  })

  on('session.measure', async ($, e, next) => {
    await ensure($)

    return next(e)
  })

  on('command.run', { command: 'zadania' }, async $ => {
    await show($)

    return { text: 'Panel zadań otwarty.' }
  })

  // The person closing the pane with its own mark counts as hiding it.
  on('ui.close', async ($, e, next) => {
    if (e.id !== PANE) return next(e)
    try {
      if (e.origin.kind === 'person') {
        await update($, hidden, () => true)
        await $.store.set('hidden', true)
      }
    } catch {
      // never keep the pane open over a failed bookkeeping write
    }
    const closed = await next(e)
    try {
      await update($, tick, n => n + 1)
    } catch {
      // the band redraws on its next change instead
    }

    return closed
  })

  on('ui.render', { component: 'AbovePrompt' }, async ($, e, next) => {
    void ensure($)
    await read($, hidden)
    await read($, tick)
    const list = await read($, tasks)
    if (list.length === 0 || e.props.hasSurvey) return next(e)

    // The engine's own record says whether the pane is drawn right now.
    const panes = await $.ui.panes()
    if (panes.some(p => p.id === PANE && p.isPlaced)) return next(e)

    const { Box, Text, Button } = $.ui.resolve(e)
    const pending = list.filter(t => t.group === 'decide').length
    const running = list.filter(t => t.group === 'inflight')
    const waiting = running.filter(t => t.attn).length
    const validating = running.filter(t => t.phase === 'walidacja').length

    return (
      <Box>
        <Button key="show" plain onPress={() => void show($)}>
          {'< '}
          <Text dimColor>
            Zadania · {running.length} w toku · {pending} do decyzji
          </Text>
          {validating > 0 && <Text color="suggestion"> · {validating} waliduje</Text>}
          {waiting > 0 && <Text color="warning"> · {waiting} czeka na Ciebie</Text>}
        </Button>
      </Box>
    )
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    const list = await read($, tasks)
    const expanded = await read($, open)

    const toggle = (id: string) =>
      update($, open, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))

    const row = (t: Task) => {
      const isOpen = expanded.includes(t.id)

      return (
        <Box key={t.id} flexDirection="column">
          <Box flexDirection="row">
            <Button
              key={`add:${t.id}`}
              plain
              onPress={() =>
                void $.prompt.fill({ text: `zadanie ${t.id} `, mode: 'insert' })
              }
            >
              +
            </Button>
            <Text> </Text>
            <Button key={t.id} plain onPress={() => void toggle(t.id)}>
              {t.attn ? (
                <Text color="warning" bold>
                  {isOpen ? '▾ ' : '▸ '}
                  {isOpen ? t.title : short(t.title)} !
                </Text>
              ) : (
                <Text>
                  {isOpen ? '▾ ' : '▸ '}
                  {isOpen ? t.title : short(t.title)}
                </Text>
              )}
              {t.who !== '' && <Text dimColor> [{t.who}]</Text>}
              {t.phase !== '' && (
                <Text color={t.phase === 'walidacja' ? 'suggestion' : undefined} dimColor={t.phase !== 'walidacja'}>
                  {' '}
                  · {t.phase}
                </Text>
              )}
            </Button>
          </Box>
          {t.pr !== '' && (
            <Box paddingLeft={4}>
              {/* Terminal.app draws no OSC 8 hyperlinks, so a button opens the URL itself. */}
              <Button key={`pr:${t.id}`} plain onPress={() => void $.process.run(['open', t.pr])}>
                <Text color="suggestion">{prLabel(t.pr)} ↗</Text>
              </Button>
            </Box>
          )}
          {isOpen && (
            <Box paddingLeft={4} marginBottom={1}>
              <Text dimColor>{t.desc}</Text>
            </Box>
          )}
        </Box>
      )
    }

    return (
      <Box flexDirection="column">
        <Box flexDirection="row">
          <Button key="hide" plain onPress={() => void hide($)}>
            {'> '}
            <Text dimColor>schowaj</Text>
          </Button>
        </Box>
        {GROUPS.map(g => {
          const all = list.filter(t => t.group === g.id)
          if (all.length === 0 && g.id !== 'inflight') return null
          if (all.length === 0) {
            return (
              <Box key={g.id} flexDirection="column" marginTop={1}>
                <Text bold>{g.label} (0)</Text>
                <Text dimColor>nic teraz nie leci</Text>
              </Box>
            )
          }
          const items = g.id === 'done' ? all.slice(0, DONE_SHOWN) : all
          const projects = [...new Set(items.map(t => t.repo || 'inne'))].sort()

          return (
            <Box key={g.id} flexDirection="column" marginTop={1}>
              <Text bold color={all.some(t => t.attn) ? 'warning' : undefined}>
                {g.label} ({all.length})
              </Text>
              {projects.map(p => (
                <Box key={`${g.id}:${p}`} flexDirection="column">
                  <Text dimColor>{p}</Text>
                  {items.filter(t => (t.repo || 'inne') === p).map(t => row(t))}
                </Box>
              ))}
            </Box>
          )
        })}
      </Box>
    )
  })
}
