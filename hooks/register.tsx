import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Balance, Member, RoleId, Run, Side } from '../types'
import {
  CONTINUE_PROMPT,
  MAX_RESUMES,
  MAX_ROUNDS,
  RETRY_WAITS,
  TIME_LIMIT_SECONDS,
  VERDICT_PROMPT,
  againPrompt,
  blockedAdvice,
  ORDER,
  ROLES,
  checkPrompt,
  fixPrompt,
  implementPrompt,
  hasVerdict,
  isApproved,
  GUIDANCE,
  TOOL_DESCRIPTION,
  reportPrompt,
  oneLine,
  parseQuestions,
  planPrompt,
  readEnding,
  readEvent,
  readReason,
  researchPrompt,
  summaryPrompt,
  vibeArgs,
} from './team'
import { balanceLine, balanceNote, leftOf, readBudget, shareOf } from './usage'
import type { Window } from './usage'

const PANE = 'mistral-team'
const TITLE = 'Mistral team'
const TOOL = 'mcp__mistral-team__delegate'
const run = atom({ plugin: 'mistral-team', key: 'run' } as const, null, { shape: 'run-2' })
const balance = atom({ plugin: 'mistral-team', key: 'balance' } as const, null)
const BUDGET_URL = 'https://api.mistral.ai/v1/billing/budget'

const PHASES: Record<Run['phase'], string> = {
  running: 'Bezig',
  ready: 'Klaar: review en test akkoord',
  rejected: 'Klaar, maar niet goedgekeurd',
  empty: 'Klaar: geen bestanden gewijzigd',
  failed: 'Mislukt',
  stopped: 'Gestopt',
  applied: 'Overgenomen in het project',
}
const MARKS: Record<Member['status'], string> = { idle: '○', busy: '●', done: '✓', failed: '✗' }

type Engine = EngineInterface
type Child = Awaited<ReturnType<Engine['process']['open']>>['token']

class Stopped extends Error {}
/** Mistral refused in a way that trying again does not solve. */
class Blocked extends Error {}

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error))

const children = new Set<Child>()
// The run this copy of the module works on; any other id has been stopped.
let activeId: string | null = null

// Kept with the conversation, so a restarted session still knows its run.
const save = ($: Engine, change: (now: Run | null) => Run | null) =>
  update($, run, change, { lasts: 'transcript' })

// The conversation is stored once per turn and a run ends between turns, so the
// file beside the patch has the last word on how a run stands.
const patch = async ($: Engine, change: Partial<Run>) => {
  await save($, now => (now === null ? now : { ...now, ...change }))
  const now = await read($, run)
  if (now !== null) await $.fs.write(`${now.folder}/${now.id}.json`, JSON.stringify(now))
}

const patchMember = ($: Engine, id: RoleId, change: Partial<Member>) =>
  save($, now =>
    now === null
      ? now
      : { ...now, members: now.members.map(m => (m.id === id ? { ...m, ...change } : m)) },
  )

const git = async ($: Engine, cwd: string, ...args: string[]): Promise<string> => {
  const { exitCode, stdout, stderr } = await $.process.run(['git', ...args], {
    cwd,
    timeoutMs: 120_000,
  })
  if (exitCode !== 0) throw new Error(`git ${args[0]}: ${oneLine(stderr, 300)}`)

  return stdout.trim()
}

const findVibe = async ($: Engine): Promise<string | null> => {
  const home = (await $.env.get('HOME')) ?? ''
  for (const path of ['vibe', `${home}/.local/bin/vibe`]) {
    const found = await $.process.run([path, '--version']).catch(() => null)
    if (found?.exitCode === 0) return path
  }

  return null
}

// A cloud container starts without the CLI and is thrown away afterwards. On a
// person's own computer nothing is installed for them.
const installVibe = async ($: Engine): Promise<string | null> => {
  if ((await $.env.get('CLAUDE_CODE_REMOTE')) !== 'true') return null
  $.ui.toast('Mistral-CLI wordt geïnstalleerd…')
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const done = await $.process
      .run(['uv', 'tool', 'install', 'mistral-vibe'], { timeoutMs: 300_000 })
      .catch(() => null)
    if (done?.exitCode === 0) return findVibe($)
  }

  return null
}

// In a cloud session the network proxy puts the real key on the request, and
// the CLI only needs some value to start. Elsewhere its own login is used.
const keyEnv = async ($: Engine): Promise<Record<string, string>> => {
  const isCloud = (await $.env.get('CLAUDE_CODE_REMOTE')) === 'true'
  const hasKey = Boolean(await $.env.get('MISTRAL_API_KEY'))
  const home = (await $.env.get('VIBE_HOME')) ?? `${await $.env.get('HOME')}/.vibe`
  const hasLogin =
    (await $.fs.exists(`${home}/.env`)) || (await $.fs.exists(`${home}/auth_mechanism.json`))

  return isCloud && !hasKey && !hasLogin ? { MISTRAL_API_KEY: 'set-by-the-network-proxy' } : {}
}

// The engine knows Claude's limits from its last answer, so a new session has
// none yet: the last reading of an earlier one stands in.
const readClaude = async ($: Engine, now: number): Promise<Side> => {
  const { rateLimits } = await $.session.usage()
  let windows: Window[] = rateLimits.map(({ percentUsed, resetsAt }) => ({
    percentUsed,
    ...(resetsAt === undefined ? {} : { resetsAt }),
  }))
  if (windows.length > 0) await $.store.set('claude-limits', windows)
  else windows = ((await $.store.get('claude-limits')) as Window[] | undefined) ?? []

  return { left: leftOf(windows, now), isRefused: false }
}

// The key goes to Mistral alone. In a cloud session the proxy puts it on.
const readKey = async ($: Engine): Promise<string | null> => {
  const own = (await $.env.get('MISTRAL_API_KEY')) || (await keyEnv($))['MISTRAL_API_KEY']
  if (own) return own
  const file = `${(await $.env.get('VIBE_HOME')) ?? `${await $.env.get('HOME')}/.vibe`}/.env`
  if (!(await $.fs.exists(file))) return null

  return (await $.fs.read(file)).match(/^\s*MISTRAL_API_KEY\s*=\s*['"]?([^'"\s]+)/m)?.[1] ?? null
}

const readMistral = async ($: Engine, now: number): Promise<Side> => {
  const key = await readKey($)
  if (key === null) return { left: null, isRefused: false }
  const { status, ok, text } = await $.http.fetch(BUDGET_URL, {
    headers: { Authorization: `Bearer ${key}` },
    timeoutMs: 3000,
  })

  return { left: ok ? leftOf(readBudget(text), now) : null, isRefused: status === 401 }
}

const measure = async ($: Engine): Promise<Balance> => {
  const now = await $.clock.now()
  const unknown = (): Side => ({ left: null, isRefused: false })
  const [claude, mistral] = await Promise.all([
    readClaude($, now).catch(unknown),
    readMistral($, now).catch(unknown),
  ])
  const measured = { claude, mistral, share: shareOf(claude, mistral) }
  await update($, balance, () => measured)

  return measured
}

const stop = async ($: Engine, phase: Run['phase'], summary: string) => {
  activeId = null
  const open = [...children]
  children.clear()
  await Promise.all(open.map(token => $.process.close({ token }).catch(() => undefined)))
  const now = await read($, run)
  if (now === null) return
  await patch($, {
    phase,
    summary,
    // A person who stops the team needs no report of it.
    isReported: phase === 'stopped' || now.isReported,
    members: now.members.map(m => (m.status === 'busy' ? { ...m, status: 'failed' } : m)),
  })
}

const work = async ($: Engine, job: Run, vibe: string) => {
  const env = await keyEnv($)
  const assertActive = () => {
    if (activeId !== job.id) throw new Stopped()
  }

  const runVibe = async (id: RoleId, args: string[], prompt: string) => {
    let answer = ''
    let errors = ''
    let rest = ''
    let code: number | null = null
    const take = async (line: string) => {
      const event = readEvent(line)
      if (event.answer !== undefined) answer = event.answer
      if (event.note !== undefined) await patchMember($, id, { note: event.note })
    }

    const { token } = await $.process.open({ argv: [vibe, ...args], cwd: job.worktree, env })
    children.add(token)
    // Vibe keeps its own time limit. This is for a child that hangs past it.
    const guard = $.clock.after((TIME_LIMIT_SECONDS + 120) * 1000, () => {
      void $.process.signal({ token, signal: 'SIGKILL' }).catch(() => undefined)
    })

    try {
      assertActive()
      await $.process.send({ token, text: prompt })
      await $.process.end({ token })
    } catch (error) {
      // A child that ends before it read its prompt says why on stderr, below.
      errors = `Error: ${messageOf(error)}\n`
    }
    try {
      for (;;) {
        const piece = await $.process.read({ token })
        if ('exit' in piece) {
          code = piece.exit.code
          break
        }
        if (!('text' in piece)) continue
        if (piece.stream === 'stderr') {
          errors = (errors + piece.text).slice(-4000)
          continue
        }
        const lines = (rest + piece.text).split('\n')
        rest = lines.pop() ?? ''
        for (const line of lines) await take(line)
      }
      await take(rest)
    } catch (error) {
      errors += `\nError: ${messageOf(error)}`
    } finally {
      guard.cancel()
      children.delete(token)
      await $.process.close({ token }).catch(() => undefined)
    }
    assertActive()

    return { answer, errors, code }
  }

  // One agent's job, through errors and limits: Vibe keeps the conversation, so
  // a next attempt goes on where the last one stopped.
  const ask = async (id: RoleId, prompt: string): Promise<string> => {
    const needsVerdict = id === 'reviewer' || id === 'tester'
    let session = crypto.randomUUID()
    let isResume = false
    let text = prompt
    let reason = ''
    let unclear = ''

    for (let attempt = 0; attempt <= RETRY_WAITS.length; attempt += 1) {
      assertActive()
      await patchMember($, id, {
        status: 'busy',
        note: attempt === 0 ? 'start…' : `poging ${attempt + 1}: ${reason}`,
      })
      const { answer, errors, code } = await runVibe(id, vibeArgs(id, session, isResume), text).catch(
        error => {
          assertActive()
          return { answer: '', errors: `Error: ${messageOf(error)}`, code: null }
        },
      )
      const ending = readEnding(code, errors, answer)

      if (ending === 'done' && (!needsVerdict || hasVerdict(answer))) {
        await patchMember($, id, { status: 'done', note: oneLine(answer.split('\n')[0] ?? '') })
        return answer
      }
      if (ending === 'done') {
        unclear = answer
        reason = 'geen oordeel in het verslag'
        text = VERDICT_PROMPT
        isResume = true
        continue
      }

      reason = readReason(errors, code)
      if (ending === 'blocked') {
        await patchMember($, id, { status: 'failed', note: reason })
        throw new Blocked(blockedAdvice(reason))
      }
      if (ending === 'lost') {
        session = crypto.randomUUID()
        isResume = false
        text = againPrompt(prompt)
      } else {
        isResume = true
        text = CONTINUE_PROMPT
      }
      const wait = RETRY_WAITS[attempt]
      if (ending !== 'limit' && wait !== undefined) {
        await patchMember($, id, { note: `wacht ${wait / 1000} s: ${reason}` })
        await $.clock.sleep(wait)
      }
    }

    // A report without a verdict is still a report. It approves nothing.
    if (unclear !== '') {
      await patchMember($, id, { status: 'done', note: reason })
      return unclear
    }
    await patchMember($, id, { status: 'failed', note: reason })
    throw new Error(`${ROLES[id].label}: ${reason}`)
  }

  // Each finished step is a file, so a restarted run skips what was done.
  const pathOf = (step: string) => `${job.folder}/${job.id}-${step}.md`
  const readStep = async (step: string): Promise<string | null> =>
    (await $.fs.exists(pathOf(step))) ? String(await $.fs.read(pathOf(step))) : null
  const askOnce = async (step: string, id: RoleId, prompt: string): Promise<string> => {
    const saved = await readStep(step)
    if (saved !== null) {
      await patchMember($, id, { status: 'done', note: oneLine(saved.split('\n')[0] ?? '') })
      return saved
    }
    const answer = await ask(id, prompt)
    await $.fs.write(pathOf(step), answer)

    return answer
  }
  // For a step the run can do without.
  const askOr = async (fallback: string, step: string, id: RoleId, prompt: string) =>
    askOnce(step, id, prompt).catch(error => {
      if (error instanceof Stopped || error instanceof Blocked) throw error
      return fallback
    })

  // A killed agent can leave a lock behind; no agent runs when this is called.
  const unlock = async () => {
    const lock = await git($, job.worktree, 'rev-parse', '--path-format=absolute', '--git-path', 'index.lock')
    if (await $.fs.exists(lock)) await $.fs.remove(lock)
  }
  const reset = async (tree: string) => {
    await unlock()
    await git($, job.worktree, 'read-tree', '--reset', '-u', tree)
    await git($, job.worktree, 'clean', '-fd')
  }

  const plan = await askOr('(no plan: work from the task)', 'plan', 'assistant', planPrompt(job.task))
  const [first, second] = parseQuestions(plan)
  const research = await Promise.all([
    askOr('(no answer)', 'sub1', 'sub1', researchPrompt('sub1', job.task, first)),
    askOr('(no answer)', 'sub2', 'sub2', researchPrompt('sub2', job.task, second)),
  ])

  let prompt = implementPrompt(job.task, plan, research)
  let tree = ''
  let done = ''
  let review = ''
  let tests = ''
  let problem = ''
  let isAccepted = false

  for (let round = 1; round <= MAX_ROUNDS && !isAccepted && problem === ''; round += 1) {
    await patch($, { round })
    const step = `implementer-${round}`
    // A half-finished attempt from before a restart is cleared first.
    if ((await readStep(step)) === null) await reset(tree === '' ? 'HEAD' : tree)
    try {
      done = await askOnce(step, 'implementer', prompt)
    } catch (error) {
      if (error instanceof Stopped || tree === '') throw error
      // An earlier round's change is worth more than nothing.
      problem = messageOf(error)
      break
    }

    const savedTree = await readStep(`tree-${round}`)
    if (savedTree === null) {
      await unlock()
      await git($, job.worktree, 'add', '-A')
      tree = await git($, job.worktree, 'write-tree')
      await $.fs.write(pathOf(`tree-${round}`), tree)
    } else {
      tree = savedTree.trim()
      await reset(tree)
    }
    if (tree === (await git($, job.worktree, 'rev-parse', 'HEAD^{tree}'))) {
      await patch($, { phase: 'empty', summary: done })
      return
    }

    const failures: string[] = []
    const check = (id: 'reviewer' | 'tester') =>
      askOnce(`${id}-${round}`, id, checkPrompt(id, job.task)).catch(error => {
        if (error instanceof Stopped) throw error
        failures.push(messageOf(error))
        return `This check could not be carried out: ${messageOf(error)}`
      })
    ;[review, tests] = await Promise.all([check('reviewer'), check('tester')])

    // The tester has a free shell. What it left behind or changed is put back,
    // so the patch holds the implementer's work and nothing else.
    await reset(tree)

    isAccepted = isApproved(review) && isApproved(tests)
    // Without a real objection there is nothing for the implementer to mend.
    const hasObjection = [review, tests].some(text => hasVerdict(text) && !isApproved(text))
    if (failures.length > 0 && !hasObjection) problem = failures.join(' ')
    prompt = fixPrompt(job.task, review, tests)
  }

  await git(
    $,
    job.worktree,
    'diff',
    '--binary',
    `--output=${job.folder}/${job.id}.patch`,
    'HEAD',
    tree,
  )
  const own = `${done}\n\nReview:\n${review}\n\nTest:\n${tests}`
  const summary =
    problem === ''
      ? await askOnce(
          'summary',
          'assistant',
          summaryPrompt(job.task, isAccepted, done, review, tests),
        ).catch(error => {
          if (error instanceof Stopped) throw error
          return own
        })
      : `Niet alles is gelukt: ${problem}\n\n${own}`
  assertActive()
  await patch($, { phase: isAccepted ? 'ready' : 'rejected', summary })
}

// Claude is told how it ended in a turn of its own; the person sees the pane.
const report = async ($: Engine) => {
  const ended = await read($, run)
  if (ended === null || !ended.isForClaude || ended.isReported) return
  for (const wait of [5_000, 30_000, null]) {
    try {
      await $.prompt.submit({ text: reportPrompt(ended) })
      break
    } catch (error) {
      if (wait === null) throw error
      await $.clock.sleep(wait)
    }
  }
  if ((await read($, run))?.id === ended.id) await patch($, { isReported: true })
}

const log = ($: Engine) => (error: unknown) =>
  $.ui.log(`mistral-team: ${messageOf(error)}`, { to: 'debug' })

const launch = ($: Engine, job: Run, vibe: string) => {
  void work($, job, vibe)
    .then(async () => {
      if (activeId !== job.id) return
      activeId = null
      $.ui.toast('Mistral team is klaar.')
      await report($)
    })
    .catch(async error => {
      if (activeId !== job.id) return
      await stop($, 'failed', messageOf(error))
      $.ui.toast('Mistral team is mislukt.')
      await report($)
    })
    .catch(log($))
}

const NO_VIBE = 'De Mistral-CLI is niet gevonden. Installeer hem met: uv tool install mistral-vibe'

const start = async (
  $: Engine,
  task: string,
  isForClaude = false,
  folder?: string,
  resumes = 0,
): Promise<{ isStarted: boolean; text: string }> => {
  if (activeId !== null) {
    return { isStarted: false, text: 'Er loopt al een opdracht. Stop die eerst met /mistral stop.' }
  }
  const id = (await $.clock.now()).toString(36)
  activeId = id

  try {
    const vibe = (await findVibe($)) ?? (await installVibe($))
    if (vibe === null) throw new Error(NO_VIBE)
    const root = await git($, folder ?? (await $.session.root()), 'rev-parse', '--show-toplevel')
    const isDirty = (await git($, root, 'status', '--porcelain')) !== ''
    const runs = `${(await $.process.hookEnv())['CLAUDE_PLUGIN_DATA']}/runs`
    const worktree = `${runs}/${id}`
    await git($, root, 'worktree', 'add', '--detach', worktree, 'HEAD')

    const job: Run = {
      id,
      task,
      phase: 'running',
      round: 0,
      members: ORDER.map(member => ({ id: member, status: 'idle', note: '' })),
      summary: '',
      worktree,
      root,
      folder: runs,
      session: await $.session.id(),
      isForClaude,
      isReported: false,
      resumes,
    }
    await save($, () => job)
    await patch($, {})
    launch($, job, vibe)

    return {
      isStarted: true,
      text: `Mistral team gestart in een aparte git-worktree van ${root}.${
        isDirty ? ' Let op: je niet-gecommitte wijzigingen ziet het team niet.' : ''
      }`,
    }
  } catch (error) {
    activeId = null
    return { isStarted: false, text: `Starten mislukt: ${messageOf(error)}` }
  }
}

// A restart of the session or a reload of the mod ends the agents. The run goes
// on from its last finished step.
const recover = async ($: Engine) => {
  const held = await read($, run)
  if (held === null || activeId !== null) return
  if (held.session !== (await $.session.id())) {
    if (held.phase === 'running') {
      await save($, () => ({ ...held, phase: 'stopped', summary: 'Hoort bij een andere sessie.' }))
    }
    return
  }

  const file = `${held.folder}/${held.id}.json`
  const job: Run = (await $.fs.exists(file)) ? JSON.parse(String(await $.fs.read(file))) : held
  await save($, () => job)
  if (job.phase !== 'running') return report($)

  const fail = async (reason: string) => {
    await stop($, 'failed', reason)
    await report($)
  }
  if (job.resumes >= MAX_RESUMES) return fail('De sessie herstartte te vaak tijdens deze opdracht.')

  // A new container has the conversation and not the files: start the task over.
  if (!(await $.fs.exists(job.worktree))) {
    const again = await start($, job.task, job.isForClaude, job.root, job.resumes + 1)
    return again.isStarted ? undefined : fail(again.text)
  }

  activeId = job.id
  const vibe = (await findVibe($)) ?? (await installVibe($))
  if (activeId !== job.id) return
  if (vibe === null) return fail(NO_VIBE)
  await patch($, { resumes: job.resumes + 1 })
  $.ui.toast('Mistral team gaat verder waar het was.')
  launch($, job, vibe)
}

const apply = async ($: Engine, job: Run) => {
  try {
    await git($, job.root, 'apply', '--check', `${job.folder}/${job.id}.patch`)
    await git($, job.root, 'apply', `${job.folder}/${job.id}.patch`)
    await git($, job.root, 'worktree', 'remove', '--force', job.worktree)
    await patch($, { phase: 'applied' })
  } catch (error) {
    $.ui.toast(`Overnemen mislukt: ${messageOf(error)}`)
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command.register({
      name: 'mistral',
      description: 'Laat het Mistral-team een opdracht uitvoeren',
      argumentHint: '<opdracht> | stop',
      immediate: true,
    })
    await $.tool.register({
      name: 'delegate',
      title: 'Mistral team',
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          task: {
            type: 'string',
            description:
              'The whole task: what to change, where, how it is checked. The team sees nothing of this conversation.',
          },
          folder: {
            type: 'string',
            description:
              "Absolute path of the git repository to work in. Left out, the session's own project.",
          },
        },
        required: ['task'],
      },
      isDeferred: false,
      runsCode: true,
    })
    void recover($).catch(log($))
    void $.ui.open({ id: PANE, title: TITLE })

    return next(e)
  })

  on('command.run', { command: 'mistral' }, async ($, e) => {
    const args = e.args.trim()
    await $.ui.open({ id: PANE, title: TITLE })
    if (args === '') return { text: 'Gebruik: /mistral <opdracht>, of /mistral stop.' }
    if (args === 'stop') {
      if (activeId === null) return { text: 'Er loopt geen opdracht.' }
      await stop($, 'stopped', '')
      return { text: 'Mistral team gestopt.' }
    }

    return { text: (await start($, args)).text }
  })

  // At `tool.run`, so the session's own permission check comes first.
  on('tool.run', { tool: TOOL }, async ($, e) => {
    const task = String((e as { task?: unknown }).task ?? '').trim()
    if (task === '') return { deny: 'task is empty' }
    const folder = String((e as { folder?: unknown }).folder ?? '').trim()
    if (folder !== '' && !folder.startsWith('/')) return { deny: 'folder must be an absolute path' }
    const { text } = await start($, task, true, folder === '' ? undefined : folder)

    return { result: text, content: [{ type: 'text', text }] }
  })

  // Every message is split by what each side has left at that moment.
  on('prompt.submit', async ($, e, next) => {
    const note = await measure($).then(balanceNote, () => null)

    return next(note === null ? e : { ...e, context: [...(e.context ?? []), note] })
  })

  on('prompt.compose', async ($, e, next) => {
    const { sections } = await next(e)
    // Only a model that has the tool is told to use it.
    if (!e.tools.includes(TOOL)) return { sections }

    return {
      sections: [...sections, { id: 'mistral-team:guidance', text: GUIDANCE, scope: 'session' }],
    }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Button, Text } = $.ui.resolve(e)
    const job = await read($, run)
    const measured = await read($, balance)
    const usage = measured !== null && <Text dimColor>{balanceLine(measured)}</Text>

    if (job === null) {
      return (
        <Box flexDirection="column" gap={1}>
          <Text>Typ /mistral en je opdracht.</Text>
          {usage}
          <Text dimColor>{ORDER.map(id => ROLES[id].label).join(' · ')}</Text>
        </Box>
      )
    }

    const canApply = job.phase === 'ready' || job.phase === 'rejected'

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{oneLine(job.task, 200)}</Text>
        {usage}
        <Text dimColor>
          {PHASES[job.phase]}
          {job.round > 0 ? ` · ronde ${job.round} van ${MAX_ROUNDS}` : ''}
        </Text>
        <Box flexDirection="column">
          {job.members.map(m => (
            <Text dimColor={m.status === 'idle'}>
              {MARKS[m.status]} {ROLES[m.id].label}
              {m.note === '' ? '' : `: ${m.note}`}
            </Text>
          ))}
        </Box>
        {job.summary !== '' && <Text>{job.summary}</Text>}
        <Box gap={1}>
          {job.phase === 'running' && (
            <Button key="stop" label="Stop" onPress={() => stop($, 'stopped', '')} />
          )}
          {canApply && (
            <Button key="apply" label="Overnemen in project" onPress={() => apply($, job)} />
          )}
        </Box>
        {canApply && <Text dimColor>Patch: {`${job.folder}/${job.id}.patch`}</Text>}
      </Box>
    )
  })
}
