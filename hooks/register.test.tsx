import { expect, test } from 'claude-code/testing'

import type { Run } from '../types'
import { isApproved, parseQuestions, readEvent, reportPrompt } from './team'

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
  let stored: unknown = { shape: 'run-1', value: RUN }
  const ran: string[] = []
  on('state.get', () => ({ value: { value: stored, version: 1 } }) as any)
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
