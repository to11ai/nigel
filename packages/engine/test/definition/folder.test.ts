import { describe, expect, test } from 'vitest'
import { parseDefinition } from '../../src/definition/parse.ts'
import { fixture } from '../helpers/fixtures.ts'

// The fixture with the text of some files replaced, added or removed.
async function example(changes: Record<string, string | undefined> = {}) {
  const files: Record<string, string | undefined> = {
    ...(await fixture('issue-to-pr')),
    ...changes,
  }
  return Object.fromEntries(
    Object.entries(files).filter(
      (entry): entry is [string, string] => entry[1] !== undefined,
    ),
  )
}

const megabyte = 1024 * 1024

describe('the limits on the files', () => {
  test('refuse more than 1,000 files', async () => {
    const files = await example()
    const skill: Record<string, string> = {}
    for (let i = Object.keys(files).length; i <= 1_000; i++) {
      skill[`skills/many/${i}.md`] = 'x'
    }
    const { definition, problems } = parseDefinition({ ...files, ...skill })
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'limit',
        path: '/',
        message: 'a definition holds at most 1,000 files',
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('take 1,000 files', async () => {
    const files = await example()
    const skill: Record<string, string> = {}
    for (let i = Object.keys(files).length; i < 1_000; i++) {
      skill[`skills/many/${i}.md`] = 'x'
    }
    const { problems } = parseDefinition({ ...files, ...skill })
    expect(problems).toEqual([])
  })

  test('refuse a file of more than 1 MB, counted in bytes', async () => {
    const { definition, problems } = parseDefinition(
      await example({
        'skills/big/SKILL.md': 'x'.repeat(megabyte),
        'skills/big/notes.md': 'é'.repeat(megabyte / 2 + 1),
      }),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'limit',
        file: 'skills/big/notes.md',
        path: '/',
        line: 1,
        column: 1,
        message: 'a file of a definition is at most 1 MB',
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('refuse files of more than 16 MB together', async () => {
    const skill: Record<string, string> = {}
    for (let i = 0; i < 16; i++)
      skill[`skills/big/${i}.md`] = 'x'.repeat(megabyte)
    const { definition, problems } = parseDefinition(await example(skill))
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'limit',
        path: '/',
        message: 'the files of a definition are at most 16 MB together',
      },
    ])
    expect(definition).toBeUndefined()
  })

  // Why up to 450: loops nested 300 deep and more made the reading run out
  // of stack, after a few files had been read.
  test('refuse loops nested past 64 levels of maps with one problem, and the file is not checked, also when they are nested 450 deep', () => {
    // The top map, process and stages are three levels, and each loop adds
    // three more: the stage, loop and stages. The 65th level is the map
    // under loop of s20.
    const path = ['process', 'stages']
    for (let level = 0; level <= 20; level++) {
      path.push(`s${level}`, 'loop', ...(level < 20 ? ['stages'] : []))
    }
    for (const loops of [25, 100, 200, 300, 350, 400, 450]) {
      let text = 'schema: v0\nname: deep\nprocess:\n  start: s0\n  stages:\n'
      for (let level = 0; level < loops; level++) {
        const indent = ' '.repeat(4 + 3 * level)
        text += `${indent}s${level}:\n${indent} loop:\n${indent}  stages:\n`
      }
      text += `${' '.repeat(4 + 3 * loops)}x: { run: a, environment: e }\n`
      const { definition, problems } = parseDefinition({ 'project.yaml': text })
      expect(problems).toEqual([
        {
          level: 'error',
          code: 'limit',
          file: 'project.yaml',
          path: `/${path.join('/')}`,
          line: 7 + 3 * 20,
          column: 6 + 3 * 20,
          message:
            'a file of a definition nests maps and lists at most 64 deep',
        },
        expect.objectContaining({
          level: 'unchecked',
          code: 'file_unchecked',
          file: 'project.yaml',
          path: '/',
        }),
      ])
      expect(definition).toBeUndefined()
    }
  })

  test('refuse front matter nested past 64 levels, and the file is not checked', async () => {
    const levels = Array.from(
      { length: 70 },
      (_, index) => `${' '.repeat(index)}k:`,
    )
    const { problems } = parseDefinition(
      await example({
        'agents/deep.md': `---\n${levels.join('\n')}\n${' '.repeat(70)}x\n---\nbody\n`,
      }),
    )
    expect(problems).toEqual([
      expect.objectContaining({
        code: 'limit',
        file: 'agents/deep.md',
        line: 65,
      }),
      expect.objectContaining({
        code: 'file_unchecked',
        file: 'agents/deep.md',
      }),
    ])
  })
})

describe('a missing project.yaml', () => {
  test('names a project.yml that is there', async () => {
    const files = await example({ 'project.yaml': undefined })
    const { problems } = parseDefinition({
      ...files,
      'project.yml': (await fixture('issue-to-pr'))['project.yaml'] ?? '',
    })
    expect(problems).toMatchObject([
      { code: 'project_missing', file: 'project.yaml', path: '/' },
    ])
    expect(problems[0]?.message).toContain('project.yml')
    expect(problems[0]?.hint).toBe('Rename project.yml to project.yaml.')
  })

  test('names no project.yml when none is there', async () => {
    const { problems } = parseDefinition(
      await example({ 'project.yaml': undefined }),
    )
    expect(problems[0]?.message).not.toContain('project.yml')
    expect(problems[0]).not.toHaveProperty('hint')
  })
})

describe('a file with an ending that its folder does not take', () => {
  test.each([
    ['agents/reviewer.yaml', 'agents/reviewer.md'],
    ['environments/bun.yml', 'environments/bun.yaml'],
    ['signals/merged.json', 'signals/merged.yaml'],
    ['schemas/review.yml', 'schemas/review.yaml'],
    ['agents/reviewer', 'agents/reviewer.md'],
  ])('%s is reported with a hint to rename it', async (file, renamed) => {
    const { definition, problems } = parseDefinition(
      await example({ [file]: 'a: 1\n' }),
    )
    expect(problems).toEqual([
      {
        level: 'error',
        code: 'unexpected_file',
        file,
        path: '/',
        line: 1,
        column: 1,
        message: expect.any(String),
        hint: `Rename it to ${renamed}.`,
      },
    ])
    expect(definition).toBeUndefined()
  })

  test('in a folder inside one of the four is reported too', async () => {
    const { problems } = parseDefinition(
      await example({ 'agents/drafts/reviewer.md': '---\na: 1\n---\n' }),
    )
    expect(problems).toMatchObject([
      {
        code: 'unexpected_file',
        file: 'agents/drafts/reviewer.md',
        path: '/',
        hint: 'Rename it to agents/reviewer.md.',
      },
    ])
  })

  test('at the top of the folder, or in a skill, is left alone', async () => {
    const { problems } = parseDefinition(
      await example({
        'README.md': 'A definition.\n',
        'notes.txt': 'Later.\n',
        'skills/grilling/SKILL.md': 'Ask.\n',
        'skills/grilling/questions.json': '[]\n',
      }),
    )
    expect(problems).toEqual([])
  })
})
