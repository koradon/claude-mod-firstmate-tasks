export type GroupId = 'decide' | 'ready' | 'inflight' | 'blocked' | 'done'

export type Task = {
  id: string
  title: string
  repo: string
  group: GroupId
  desc: string
  attn: boolean
  status: string
  who: string
  /** What the worker is doing now: pracuje, walidacja, wstrzymane, czeka na Ciebie, gotowe. */
  phase: string
  /** Full URL of the task's PR or MR, empty while it has none. */
  pr: string
}

declare module 'claude-code' {
  interface PluginState {
    'firstmate-tasks': {
      tasks: Task[]
      open: string[]
      hidden: boolean
      tick: number
    }
  }
}
