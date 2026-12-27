import { expect, mock, test } from 'claude-code/testing'

import type { Run } from '../types'
import { isApproved, parseQuestions, readEnding, readEvent, reportPrompt } from './team'
import { leftOf, readBudget, shareOf } from './usage'

const PANE = {
  plugin: 'mistral-team',
  component: 'Pane',
  requestId: 'mistral-team',
  props: {
    title: 'Mistral team',
    isFocused: false,
    bodyColumns: 60,
    placement: 'dock',
    scroll: { offset: 0, bodyRows: 30 },
    view: {},
  },
} as const

const RUN: Run = {
  id: 'r1',
  task: 'maak new.txt',
  phase: 'ready',
  round: 2,
  members: [{ id: 'reviewer', status: 'done', note: 'Ziet er goed uit' }],
  summary: 'Alles klaar.',
  worktree: '/data/runs/r1',
  root: '/project',
  folder: '/data/runs',
  session: 's1',
  isForClaude: true,
  isReported: false,
  resumes: 0,
}

test('only a clear OK is an approval', async () => {
  expect(isApproved('Goed.\nVERDICT: OK')).toBe(true)
  expect(isApproved('**VERDICT:** OK')).toBe(true)
  expect(isApproved('VERDICT: NOT OK')).toBe(false)
  expect(isApproved('VERDICT: OK\nToch niet.\nVERDICT: NOT OK')).toBe(false)
  expect(isApproved('Ziet er OK uit')).toBe(false)
})

test('questions are read from the plan, with a fallback', async () => {
  expect(parseQuestions('plan\nSUB1: waar?\n**SUB2:** hoe?')).toEqual(['waar?', 'hoe?'])
  expect(parseQuestions('geen vragen')[0]).toMatch(/Which files/)
})

test('a line that is not JSON is skipped', async () => {
  expect(readEvent('Warning: x')).toEqual({})
})

test('the pane shows a run, and its button applies the patch', async ($, on) => {
  let stored: unknown = { shape: 'run-2', value: RUN }
  const ran: string[] = []
  on('state.get', (_, e: any) => ({ value: { value: e.key === 'run' ? stored : null, version: 1 } }) as any)
  on('state.set', (_, e: any) => {
    stored = e.value
    return { value: { isSet: true, version: 2 } } as any
  })
  on('process.run', (_, e: any) => {
    ran.push(e.argv.join(' '))
    return { value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })

  for (const surface of ['terminal', 'desktop', 'vscode', 'mobile'] as const) {
    const ui = await $.ui.mount({ ...PANE, surface })
    expect((await ui.find({ type: 'Text', text: /Reviewer/ }))?.text).toBe(
      '✓ Reviewer: Ziet er goed uit',
    )
    await ui.unmount()
  }

  const ui = await $.ui.mount({ ...PANE, surface: 'desktop' })
  await ui.press({ key: 'apply' })
  expect(ran).toEqual([
    'git apply --check /data/runs/r1.patch',
    'git apply /data/runs/r1.patch',
    'git worktree remove --force /data/runs/r1',
  ])
  await ui.unmount()
})

test('the report to Claude never calls a rejected change accepted', async () => {
  expect(reportPrompt(RUN)).toMatch(/accepted the change/)
  expect(reportPrompt({ ...RUN, phase: 'rejected' })).toMatch(/did NOT both accept/)
  expect(reportPrompt({ ...RUN, phase: 'failed' })).not.toMatch(/patch/)
})

test('the system prompt keeps its sections and gains the guidance last', async ($, on) => {
  on('prompt.compose', () => ({ sections: [{ id: 'intro', text: 'x', scope: 'shared' }] }))
  const facts = { model: 'm', promptModel: 'm', surfaces: [], outputStyle: null, traits: [] }
  const ids = async (tools: string[]) =>
    (await $.prompt.compose({ ...facts, tools })).sections.map(section => section.id)
  expect(await ids(['mcp__mistral-team__delegate'])).toEqual(['intro', 'mistral-team:guidance'])
  expect(await ids(['Read'])).toEqual(['intro'])
})

test('how an agent ended decides what happens next', async () => {
  expect(readEnding(0, '', 'klaar')).toBe('done')
  expect(readEnding(0, '', '')).toBe('retry')
  expect(readEnding(3, 'Stopped: deadline', 'half')).toBe('limit')
  expect(readEnding(2, "Error: Server error '500 Internal Server Error'", '')).toBe('retry')
  expect(readEnding(null, '', 'half')).toBe('retry')
  expect(readEnding(1, 'Error: Session not found: x', '')).toBe('lost')
  expect(readEnding(1, 'Error: Invalid API key (from env var MISTRAL_API_KEY).', '')).toBe('blocked')
  expect(readEnding(2, 'Error: 403 Forbidden (agent proxy: no rule or network setting allows this host)', '')).toBe('blocked')
})

type Reply = { code: number; answer?: string; error?: string }
const ROLE_OF: [RegExp, string][] = [
  [/You are a research subagent/, 'sub'],
  [/You are the implementer/, 'implementer'],
  [/You are the reviewer/, 'reviewer'],
  [/You are the tester/, 'tester'],
  [/Tell the person/, 'summary'],
  [/write a short plan/, 'plan'],
]

// A world with git, files and Vibe in memory. `script` answers each agent's
// attempts in order; past its end every agent does its job.
const world = (on: any, script: Record<string, Reply[]>, stored?: unknown) => {
  const clock = mock.clock(on)
  const w = {
    clock,
    files: new Map<string, string>(),
    stored,
    calls: [] as { role: string; argv: string[] }[],
    submitted: [] as string[],
  }
  const roles = new Map<string, string>()
  const children = new Map<string, { argv: string[]; text: string; pieces?: any[] }>()
  let next = 0
  // The engine hands out tokens of its own, so a child is known by its command.
  const keyOf = (argv: readonly string[]) => argv.join(' ')

  on('state.get', () => ({ value: { value: w.stored, version: 1 } }))
  on('state.set', (_: any, e: any) => {
    w.stored = e.value
    return { value: { isSet: true, version: 2 } }
  })
  on('env.get', (_: any, e: any) => ({ value: e.name === 'HOME' ? '/home/x' : undefined }))
  on('fs.exists', (_: any, e: any) => ({ value: w.files.has(e.path) }))
  on('fs.read', (_: any, e: any) => ({ value: w.files.get(e.path) }))
  on('fs.write', (_: any, e: any) => {
    w.files.set(e.path, e.data ?? e.text ?? e.content)
    return { value: undefined }
  })
  on('session.id', () => ({ value: 's1' }))
  on('session.root', () => ({ value: '/project' }))
  on('process.hookEnv', () => ({ value: { CLAUDE_PLUGIN_DATA: '/data' } }))
  on('command.register', () => ({ value: { command: 'mistral' } }))
  on('tool.register', () => ({ value: { tool: TASK.tool } }))
  on('session.start', (_: any, e: any) => ({ cwd: e.cwd }))
  on('ui.log', () => ({ value: undefined }))
  on('ui.toast', () => ({ value: undefined }))
  on('ui.open', () => ({ value: { isPlaced: true } }))
  on('prompt.submit', (_: any, e: any) => {
    w.submitted.push(e.text)
    return { text: e.text }
  })
  on('process.run', (_: any, e: any) => {
    const line = e.argv.join(' ')
    let stdout = ''
    if (/show-toplevel/.test(line)) stdout = '/project'
    if (/worktree add/.test(line)) w.files.set(e.argv[4], '')
    if (/write-tree/.test(line)) stdout = 'tree-new'
    if (/HEAD\^\{tree\}/.test(line)) stdout = 'tree-old'
    if (/index\.lock/.test(line)) stdout = '/no-lock'
    return { value: { exitCode: 0, stdout, stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }
  })
  on('process.open', (_: any, e: any) => {
    const token = { id: `child-${(next += 1)}` }
    children.set(keyOf(e.argv), { argv: [...e.argv], text: '' })
    return { value: { token } }
  })
  on('process.send', (_: any, e: any) => {
    children.get(keyOf(e.subject.argv))!.text += e.text
    return { value: undefined }
  })
  on('process.end', () => ({ value: undefined }))
  on('process.close', () => ({ value: undefined }))
  on('process.read', (_: any, e: any) => {
    const child = children.get(keyOf(e.subject.argv))!
    if (child.pieces === undefined) {
      const session = child.argv[3]!
      const role = roles.get(session) ?? ROLE_OF.find(([match]) => match.test(child.text))![1]
      roles.set(session, role)
      w.calls.push({ role, argv: child.argv })
      const reply = script[role]?.shift() ?? { code: 0, answer: `${role} klaar\nVERDICT: OK` }
      child.pieces = [
        ...(reply.answer === undefined
          ? []
          : [{
              stream: 'stdout',
              text: `${JSON.stringify({ type: 'message', role: 'assistant', content: [{ type: 'text', text: reply.answer }] })}\n`,
            }]),
        ...(reply.error === undefined ? [] : [{ stream: 'stderr', text: reply.error }]),
        { exit: { code: reply.code, signal: null } },
      ]
    }
    return { value: child.pieces.shift() }
  })

  return w
}

const TASK = { tool: 'mcp__mistral-team__delegate', task: 'maak new.txt' } as any
const runOf = (w: { stored: any }): Run => w.stored.value
const drain = async (w: ReturnType<typeof world>) => {
  for (let i = 0; i < 40; i += 1) await w.clock.advance(20_000)
}

test('errors, limits and a missing verdict do not stop the team', async ($, on) => {
  const w = world(on, {
    plan: [{ code: 2, error: "Error: Server error '500'" }],
    implementer: [{ code: 3, answer: 'half', error: 'Stopped: turn_limit' }],
    reviewer: [{ code: 0, answer: 'Ziet er goed uit.' }],
    summary: Array(4).fill({ code: 2, error: 'Error: 500' }),
  })
  await $.tool.run(TASK)
  await drain(w)

  expect(runOf(w).phase).toBe('ready')
  const implementer = w.calls.filter(call => call.role === 'implementer')
  expect(implementer.map(call => call.argv[2])).toEqual(['--session-id', '--resume'])
  expect(implementer[1]!.argv[3]).toBe(implementer[0]!.argv[3])
  expect(w.submitted.length).toBe(1)
  expect(w.submitted[0]).toMatch(/accepted the change/)
})

test('a refusal is not tried again, and says what to do', async ($, on) => {
  const w = world(on, {
    plan: [{ code: 2, error: 'Error: 403 Forbidden (agent proxy: no rule allows this host)' }],
  })
  await $.tool.run(TASK)
  await drain(w)

  expect(w.calls.length).toBe(1)
  expect(runOf(w).phase).toBe('failed')
  expect(runOf(w).summary).toMatch(/api\.mistral\.ai/)
  expect(w.submitted.length).toBe(1)
})

test('a tester that keeps failing leaves the patch, not approved', async ($, on) => {
  const w = world(on, { tester: Array(4).fill({ code: 2, error: 'Error: 500' }) })
  await $.tool.run(TASK)
  await drain(w)

  expect(runOf(w).phase).toBe('rejected')
  expect(w.calls.filter(call => call.role === 'implementer').length).toBe(1)
})

test('a restart goes on from the last finished step', async ($, on) => {
  const job: Run = { ...RUN, phase: 'running', round: 1, members: [], isForClaude: true }
  const w = world(on, {}, { shape: 'run-2', value: job })
  w.files.set('/data/runs/r1', '')
  w.files.set('/data/runs/r1.json', JSON.stringify(job))
  for (const step of ['plan', 'sub1', 'sub2', 'implementer-1', 'tree-1']) {
    w.files.set(`/data/runs/r1-${step}.md`, step)
  }
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false } as any)
  await drain(w)

  expect(w.calls.map(call => call.role).sort()).toEqual(['reviewer', 'summary', 'tester'])
  expect(runOf(w).phase).toBe('ready')
  expect(runOf(w).resumes).toBe(1)
  expect(w.submitted.length).toBe(1)
})

test('a new container starts the task over', async ($, on) => {
  const job: Run = { ...RUN, phase: 'running', isForClaude: true }
  const w = world(on, {}, { shape: 'run-2', value: job })
  await $.session.start({ cwd: '/project', surface: null, isInteractive: false } as any)
  await drain(w)

  expect(runOf(w).id).not.toBe('r1')
  expect(runOf(w).phase).toBe('ready')
  expect(runOf(w).resumes).toBe(1)
})

const side = (left: number | null, isRefused = false) => ({ left, isRefused })

test('who has the most left gets the most work', async () => {
  expect(shareOf(side(20), side(80))).toBe(80)
  expect(shareOf(side(80), side(20))).toBe(20)
  expect(shareOf(side(0), side(60))).toBe(100)
  expect(shareOf(side(0), side(0))).toBe(50)
  expect(shareOf(side(null), side(5))).toBe(10)
  expect(shareOf(side(5), side(null, true))).toBe(0)
})

test('the tightest window counts, unless it has reset', async () => {
  const now = Date.parse('2026-12-27T12:00:00Z')
  const past = '2026-12-27T11:00:00Z'
  const later = '2026-12-28T00:00:00Z'
  expect(leftOf([{ percentUsed: 90, resetsAt: later }, { percentUsed: 30 }], now)).toBe(10)
  expect(leftOf([{ percentUsed: 90, resetsAt: past }, { percentUsed: 30 }], now)).toBe(70)
  expect(leftOf([{ percentUsed: 130 }], now)).toBe(0)
  expect(leftOf([], now)).toBe(null)
})

test("Mistral's budget is read, with its week", async () => {
  const budget = { included: true, usage_percentage: 12.5, reset_at: null, windows: [{ name: 'week', usage_percentage: 40, resets_at: null }] }
  expect(readBudget(JSON.stringify({ vibe_budget: budget })).map(w => w.percentUsed)).toEqual([12.5, 40])
  expect(readBudget(JSON.stringify({ vibe_budget: { ...budget, included: false } }))).toEqual([])
  expect(readBudget('<html>')).toEqual([])
})

test('every message is measured anew, and never held up by a failure', async ($, on) => {
  mock.clock(on)
  mock.store(on)
  let used = 80
  let answer: any = { value: { status: 200, ok: true, headers: {}, text: '{"vibe_budget":{"included":true,"usage_percentage":20}}' } }
  const contexts: string[] = []
  on('env.get', (_: any, e: any) => ({ value: e.name === 'MISTRAL_API_KEY' ? 'k' : undefined }) as any)
  on('state.get', () => ({ value: { value: null, version: 1 } }) as any)
  on('state.set', () => ({ value: { isSet: true, version: 2 } }) as any)
  on('session.usage', () => ({ value: { startedAt: 0, context: {}, rateLimits: [{ kind: 'five_hour', percentUsed: used }] } }) as any)
  on('http.fetch', () => answer)
  on('prompt.submit', (_: any, e: any) => {
    contexts.push((e.context ?? []).join())
    return { text: e.text } as any
  })
  const say = async () => {
    await $.prompt.submit({ text: 'hoi' } as any)
    return contexts.at(-1)
  }

  expect(await say()).toMatch(/Claude 20%, Mistral 80%[^]*about 80% for the Mistral team/)
  used = 20
  expect(await say()).toMatch(/about 50% for the Mistral team/)
  answer = { value: { status: 401, ok: false, headers: {}, text: '' } }
  expect(await say()).toMatch(/do not delegate/)
  answer = { deny: 'offline' }
  expect(await say()).toMatch(/Mistral unknown/)
})
