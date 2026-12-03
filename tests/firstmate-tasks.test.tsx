import { test, expect, mock } from 'claude-code/testing'

const ROOT = '/fm'
const empty = ($: any, e: any) => {
  const { Box } = $.ui.resolve(e)

  return <Box />
}

const backlog = `# Backlog

## In flight
- [ ] fs-a - sample-service: first task (repo: sample-service) (kind: ship)
- [ ] fs-b - sample-service: second task (repo: sample-service) (kind: ship)
- [ ] fs-c - llm-home-lab: third task (repo: llm-home-lab) (kind: ship)

## Queued

## Done
`

const files: Record<string, string> = {
  'data/backlog.md': backlog,
  'state/fs-a.status': 'working [at=1]: coding\npaused [at=2]: no-mistakes run in progress; resumes on gate/outcome',
  'state/fs-a.meta': 'harness=codex\nmodel=default\neffort=medium\n',
  'state/fs-b.status': 'working [at=1]: coding',
  'state/fs-b.meta': 'harness=cursor\nmodel=grok-4.7-high\neffort=default\n',
  'state/fs-c.status': 'needs-decision [at=1]: pick one',
  'state/fs-c.meta': 'harness=claude\nmodel=default\neffort=low\n',
}

// Files outside the home (a second mate's), keyed by absolute path.
const elsewhere: Record<string, string> = {}

const calls = { registered: 0, opened: 0 }
let liveSession = 's1'

const setup = ($: any, on: any) => {
  calls.registered = 0
  calls.opened = 0
  liveSession = 's1'
  mock.store(on)
  const clock = mock.clock(on, { now: Date.parse('2026-10-23T12:00:00Z') })
  on('session.id', () => ({ value: liveSession }) as never)
  on('session.end', () => ({ sessionId: liveSession }) as never)
  on('prompt.submit', (_$: any, e: any) => e as never)
  on('ui.render', empty)
  on('command.register', () => (calls.registered++, { value: undefined }) as never)
  on('ui.open', () => (calls.opened++, { value: { isPlaced: false } }) as never)
  on('ui.panes', () => ({ value: [] }) as never)
  on('session.start', () => ({ cwd: ROOT }) as never)
  on('classic.SessionStart', () => ({}) as never)
  on('session.cwd', () => ({ value: ROOT }) as never)
  on('fs.exists', () => ({ value: true }) as never)
  on('fs.read', (_$: any, e: any) => {
    const text = files[e.path.slice(ROOT.length + 1)] ?? elsewhere[e.path]

    return text === undefined ? { deny: 'ENOENT' } : ({ value: text } as never)
  })

  return clock
}

const start = { cwd: ROOT, surface: 'terminal', isInteractive: true } as never

test('the band counts the tasks whose no-mistakes validation is running', async ($, on) => {
  setup($, on)
  await $.session.start(start)

  const ui = await $.ui.mount({
    plugin: 'firstmate-tasks',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false } as never,
  })

  expect(await ui.find({ type: 'Text', text: /1 waliduje/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /1 czeka na Ciebie/ })).toBeDefined()
  await ui.unmount()
})

test('the pane shows each in-flight task with provider, model, effort and what it is doing', async ($, on) => {
  setup($, on)
  await $.session.start(start)

  const ui = await $.ui.mount({
    plugin: 'firstmate-tasks',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'tasks',
    props: {} as never,
  })

  expect(await ui.find({ type: 'Text', text: /\[codex · medium\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\[cursor · grok-4\.7-high\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /walidacja/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /pracuje/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /czeka na Ciebie/ })).toBeDefined()
  await ui.unmount()
})

test("the pane lists a second mate's live workers, named by the mate", async ($, on) => {
  const mate: Record<string, string> = {
    'fq-bench.meta': 'harness=codex\nkind=ship\nmodel=default\neffort=medium\nproject=/h/projects/sample-service\n',
    'fq-bench.status': 'working [at=1]: building the benchmark',
    'fq-recon.meta': 'harness=claude\nkind=scout\nmodel=default\neffort=high\nproject=/h/projects/llm-home-lab\n',
    'fq-recon.status': 'done [at=2]: report ready',
    'fq.meta': 'harness=claude\nkind=secondmate\n',
  }
  setup($, on)
  elsewhere['/fm/state/fq.meta'] = 'harness=claude\nkind=secondmate\nhome=/h\n'
  for (const [name, text] of Object.entries(mate)) elsewhere[`/h/state/${name}`] = text
  on('fs.list', (_$: any, e: any) => {
    const entries = e.path === '/fm/state' ? ['fq.meta'] : e.path === '/h/state' ? Object.keys(mate) : []

    return {
      value: entries.map(name => ({ name, kind: 'file', size: 1, mtimeMs: 0, isLink: false })),
    } as never
  })
  await $.session.start(start)

  const ui = await $.ui.mount({
    plugin: 'firstmate-tasks',
    surface: 'terminal',
    component: 'Pane',
    requestId: 'tasks',
    props: {} as never,
  })

  expect(await ui.find({ type: 'Text', text: /fq-bench/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\[codex · medium · fq\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\[claude · high · fq\]/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /gotowe, PR czeka na merge/ })).toBeDefined()
  await ui.unmount()
})

test('a /clear sets the command, the polling and the pane up again, because no session.start follows it', async ($, on) => {
  setup($, on)
  await $.session.start(start)

  await $.classic.SessionStart({ source: 'clear' } as never)

  expect([calls.registered, calls.opened]).toEqual([2, 2])
})

test('a startup SessionStart does not set the mod up a second time', async ($, on) => {
  setup($, on)
  await $.session.start(start)

  await $.classic.SessionStart({ source: 'startup' } as never)

  expect(calls.registered).toBe(1)
})

test('the band draws the tasks again after a /clear', async ($, on) => {
  setup($, on)
  await $.session.start(start)

  await $.classic.SessionStart({ source: 'clear' } as never)

  const ui = await $.ui.mount({
    plugin: 'firstmate-tasks',
    surface: 'terminal',
    component: 'AbovePrompt',
    props: { hasSurvey: false } as never,
  })
  expect(await ui.find({ type: 'Text', text: /1 waliduje/ })).toBeDefined()
  await ui.unmount()
})

// What a real `/clear` does here: no session.start, the managed classic.SessionStart hook above the mod
// passes nothing on, and only the session id changes. The old timer may keep ticking meanwhile.
test('a poll that survives a /clear hands over to a fresh set-up as soon as the session id changes', async ($, on) => {
  const clock = setup($, on)
  await $.session.start(start)

  liveSession = 's2'
  await clock.advance(3000)

  expect([calls.registered, calls.opened]).toEqual([2, 2])
})

test('a session end by /clear makes the next event of the new session set the mod up again', async ($, on) => {
  const clock = setup($, on)
  await $.session.start(start)
  await clock.advance(3000)

  await $.session.end({ reason: 'clear' } as never)
  liveSession = 's2'
  await $.prompt.submit({ text: 'hi' } as never)

  expect([calls.registered, calls.opened]).toEqual([2, 2])
})

test('an unchanged session is not set up again by the polls or by events', async ($, on) => {
  const clock = setup($, on)
  await $.session.start(start)

  await clock.advance(3000 * 5)
  await $.prompt.submit({ text: 'hi' } as never)

  expect([calls.registered, calls.opened]).toEqual([1, 1])
})
