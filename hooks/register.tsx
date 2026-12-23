import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { Member, RoleId, Run } from '../types'
import {
  MAX_ROUNDS,
  ORDER,
  ROLES,
  checkPrompt,
  fixPrompt,
  implementPrompt,
  isApproved,
  GUIDANCE,
  TOOL_DESCRIPTION,
  reportPrompt,
  oneLine,
  parseQuestions,
  planPrompt,
  readEvent,
  researchPrompt,
  summaryPrompt,
  vibeArgs,
} from './team'

const PANE = 'mistral-team'
const TITLE = 'Mistral team'
const TOOL = 'mcp__mistral-team__delegate'
const run = atom({ plugin: 'mistral-team', key: 'run' } as const, null, { shape: 'run-1' })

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

const children = new Set<Child>()
// The run this copy of the module works on; any other id has been stopped.
let activeId: string | null = null

const patch = ($: Engine, change: Partial<Run>) =>
  update($, run, now => (now === null ? now : { ...now, ...change }))

const patchMember = ($: Engine, id: RoleId, change: Partial<Member>) =>
  update($, run, now =>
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
  const done = await $.process
    .run(['uv', 'tool', 'install', 'mistral-vibe'], { timeoutMs: 300_000 })
    .catch(() => null)

  return done?.exitCode === 0 ? findVibe($) : null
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

const stop = async ($: Engine, phase: Run['phase'], summary: string) => {
  activeId = null
  const open = [...children]
  children.clear()
  await Promise.all(open.map(token => $.process.close({ token }).catch(() => undefined)))
  await update($, run, now =>
    now === null
      ? now
      : {
          ...now,
          phase,
          summary,
          members: now.members.map(m => (m.status === 'busy' ? { ...m, status: 'failed' as const } : m)),
        },
  )
}

const work = async ($: Engine, job: Run, vibe: string) => {
  const env = await keyEnv($)
  const assertActive = () => {
    if (activeId !== job.id) throw new Stopped()
  }

  const ask = async (id: RoleId, prompt: string): Promise<string> => {
    assertActive()
    await patchMember($, id, { status: 'busy', note: 'start…' })
    const { token } = await $.process.open({
      argv: [vibe, ...vibeArgs(id)],
      cwd: job.worktree,
      env,
    })
    children.add(token)

    let answer = ''
    let errors = ''
    let rest = ''
    let code: number | null = null
    const take = async (line: string) => {
      const event = readEvent(line)
      if (event.answer !== undefined) answer = event.answer
      if (event.note !== undefined) await patchMember($, id, { note: event.note })
    }

    try {
      assertActive()
      await $.process.send({ token, text: prompt })
      await $.process.end({ token })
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
      assertActive()
      // A child that ends before it read its prompt says why on stderr.
      if (errors === '') throw error
    } finally {
      children.delete(token)
      await $.process.close({ token }).catch(() => undefined)
    }

    assertActive()
    if (code !== 0 || answer === '') {
      const reason = oneLine(errors.trim().split('\n').at(-1) || `exit ${code}`, 300)
      await patchMember($, id, { status: 'failed', note: reason })
      throw new Error(`${ROLES[id].label}: ${reason}`)
    }
    await patchMember($, id, { status: 'done', note: oneLine(answer.split('\n')[0] ?? '') })
    await $.fs.write(`${job.folder}/${job.id}-${id}.md`, answer)

    return answer
  }

  const plan = await ask('assistant', planPrompt(job.task))
  const [first, second] = parseQuestions(plan)
  const research = await Promise.all([
    ask('sub1', researchPrompt('sub1', job.task, first)),
    ask('sub2', researchPrompt('sub2', job.task, second)),
  ])

  let prompt = implementPrompt(job.task, plan, research)
  let done = ''
  let review = ''
  let tests = ''
  let isAccepted = false

  for (let round = 1; round <= MAX_ROUNDS && !isAccepted; round += 1) {
    await patch($, { round })
    done = await ask('implementer', prompt)
    await git($, job.worktree, 'add', '-A')
    const tree = await git($, job.worktree, 'write-tree')
    if (tree === (await git($, job.worktree, 'rev-parse', 'HEAD^{tree}'))) {
      await patch($, { phase: 'empty', summary: done })
      return
    }

    ;[review, tests] = await Promise.all([
      ask('reviewer', checkPrompt('reviewer', job.task)),
      ask('tester', checkPrompt('tester', job.task)),
    ])

    // The tester has a free shell. What it left behind or changed is put back,
    // so the patch holds the implementer's work and nothing else.
    await git($, job.worktree, 'read-tree', '--reset', '-u', tree)
    await git($, job.worktree, 'clean', '-fd')

    isAccepted = isApproved(review) && isApproved(tests)
    prompt = fixPrompt(job.task, review, tests)
  }

  await git(
    $,
    job.worktree,
    'diff',
    '--cached',
    '--binary',
    `--output=${job.folder}/${job.id}.patch`,
    'HEAD',
  )
  const summary = await ask('assistant', summaryPrompt(job.task, isAccepted, done, review, tests))
  await patch($, { phase: isAccepted ? 'ready' : 'rejected', summary })
}

const start = async ($: Engine, task: string, isForClaude = false, folder?: string): Promise<string> => {
  if (activeId !== null) return 'Er loopt al een opdracht. Stop die eerst met /mistral stop.'
  const id = (await $.clock.now()).toString(36)
  activeId = id

  try {
    const vibe = (await findVibe($)) ?? (await installVibe($))
    if (vibe === null) {
      activeId = null
      return 'De Mistral-CLI is niet gevonden. Installeer hem met: uv tool install mistral-vibe'
    }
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
    }
    await update($, run, () => job)

    // Claude is told how it ended in a turn of its own; the person sees the pane.
    const finish = async (toast: string) => {
      $.ui.toast(toast)
      const ended = await read($, run)
      if (isForClaude && ended !== null) await $.prompt.submit({ text: reportPrompt(ended) })
    }

    void work($, job, vibe)
      .then(async () => {
        if (activeId !== id) return
        activeId = null
        await finish('Mistral team is klaar.')
      })
      .catch(async error => {
        if (activeId !== id) return
        await stop($, 'failed', String(error?.message ?? error))
        await finish('Mistral team is mislukt.')
      })
      .catch(error => $.ui.log(`mistral-team: ${String(error)}`, { to: 'debug' }))

    return `Mistral team gestart in een aparte git-worktree van ${root}.${
      isDirty ? ' Let op: je niet-gecommitte wijzigingen ziet het team niet.' : ''
    }`
  } catch (error) {
    activeId = null
    return `Starten mislukt: ${error instanceof Error ? error.message : String(error)}`
  }
}

const apply = async ($: Engine, job: Run) => {
  try {
    await git($, job.root, 'apply', '--check', `${job.folder}/${job.id}.patch`)
    await git($, job.root, 'apply', `${job.folder}/${job.id}.patch`)
    await git($, job.root, 'worktree', 'remove', '--force', job.worktree)
    await patch($, { phase: 'applied' })
  } catch (error) {
    $.ui.toast(`Overnemen mislukt: ${error instanceof Error ? error.message : String(error)}`)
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
    // A reload ends the children, so a run it finds "running" is over.
    if ((await read($, run))?.phase === 'running' && activeId === null) {
      await stop($, 'stopped', 'Afgebroken doordat de mod of sessie herstartte.')
    }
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

    return { text: await start($, args) }
  })

  // At `tool.run`, so the session's own permission check comes first.
  on('tool.run', { tool: TOOL }, async ($, e) => {
    const task = String((e as { task?: unknown }).task ?? '').trim()
    if (task === '') return { deny: 'task is empty' }
    const folder = String((e as { folder?: unknown }).folder ?? '').trim()
    if (folder !== '' && !folder.startsWith('/')) return { deny: 'folder must be an absolute path' }
    const text = await start($, task, true, folder === '' ? undefined : folder)

    return { result: text, content: [{ type: 'text', text }] }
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

    if (job === null) {
      return (
        <Box flexDirection="column" gap={1}>
          <Text>Typ /mistral en je opdracht.</Text>
          <Text dimColor>{ORDER.map(id => ROLES[id].label).join(' · ')}</Text>
        </Box>
      )
    }

    const canApply = job.phase === 'ready' || job.phase === 'rejected'

    return (
      <Box flexDirection="column" gap={1}>
        <Text bold>{oneLine(job.task, 200)}</Text>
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
